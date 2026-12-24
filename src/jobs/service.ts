import { createHash } from 'node:crypto';
import type { Artifacts, SourceReference, TargetReference } from '../artifacts/artifacts.ts';
import type { OutputFile, Publication, SourceFile } from '../artifacts/types.ts';
import type { LimitsConfig } from '../config/env.ts';
import { withinDeadline } from '../core/deadline.ts';
import { LoupeError } from '../core/errors.ts';
import { isJobId, newJobId } from '../core/ids.ts';
import type { Loggers } from '../core/logger.ts';
import { sleep } from '../core/sleep.ts';
import { parsePageSelection } from '../reading/pages.ts';
import type { Quality } from '../reading/types.ts';
import { jobIdOfQueueEntry, paths } from '../store/paths.ts';
import { getJson, putJson, type Store } from '../store/store.ts';
import type { JobCopier } from './copier.ts';
import { JobLease } from './lease.ts';
import type { Caller, DocumentState, JobRecord, JobState, JobStatus } from './model.ts';
import { isFinalJobStatus } from './model.ts';
import { extensionOf, jobStatusOf, OVERVIEW_PATH, overviewOf, pageContent, resultPaths } from './results.ts';
import { StateFile } from './state-file.ts';

/** `get_job` waits at most this long for a change (concept §5.3). */
export const MAX_WAIT_MS = 10_000;
const WAIT_POLL_MS = 500;
const CANCEL_WAIT_MS = 5000;
/** How long an export through a link works in one call, so it answers before clients and proxies give up. */
const EXPORT_DEADLINE_MS = 45_000;

const LANGUAGE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;

const sha256Of = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

export interface JobSnapshot {
    job: JobRecord;
    state: JobState;
    status: JobStatus;
}

export interface SubmitRequest {
    source: SourceReference;
    quality: Quality;
    files: string[] | undefined;
    language: string | undefined;
    pages: string | undefined;
}

/** What an export wrote, and how many of the job's documents it holds. */
export interface ExportResult {
    publication: Publication;
    succeeded: number;
    documents: number;
}

export interface PageWindow {
    document: string;
    format: string;
    pageCount: number;
    pages: { number: number; method: string; content: string; truncated?: true }[];
    nextPage: number | null;
}

/** A job whose entry another replica took before its state was written gets a new ID, at most this often. */
const MAX_ENQUEUE_ATTEMPTS = 5;

/**
 * Jobs as the tools see them (concept §5): submitting, status, page windows, export, cancellation, and
 * the deletion of expired jobs. Copying their documents and reading them is the copier's and the
 * runner's business.
 */
export class JobService {
    readonly #store: Store;
    readonly #artifacts: Artifacts;
    readonly #copier: JobCopier;
    readonly #limits: LimitsConfig;
    readonly #retentionMs: number;
    readonly #loggers: Loggers;
    readonly #wake: () => void;
    readonly #exportDeadlineMs: number;

    constructor(options: {
        store: Store;
        artifacts: Artifacts;
        copier: JobCopier;
        limits: LimitsConfig;
        retentionMs: number;
        loggers: Loggers;
        /** Tells the local runner that the queue changed. */
        wake: () => void;
        exportDeadlineMs?: number;
    }) {
        this.#store = options.store;
        this.#artifacts = options.artifacts;
        this.#copier = options.copier;
        this.#limits = options.limits;
        this.#retentionMs = options.retentionMs;
        this.#loggers = options.loggers;
        this.#wake = options.wake;
        this.#exportDeadlineMs = options.exportDeadlineMs ?? EXPORT_DEADLINE_MS;
    }

    /** Checks the request, looks up the files, and creates a job that copies them in the background. */
    async submit(caller: Caller, request: SubmitRequest, signal: AbortSignal): Promise<JobRecord> {
        if (request.language !== undefined && !LANGUAGE.test(request.language)) {
            throw new LoupeError('invalid_argument', `Invalid language '${request.language}'; expected a BCP 47 tag`);
        }
        if (request.pages !== undefined) parsePageSelection(request.pages);
        const source = await this.#artifacts.open(request.source, signal);
        const files = this.#pick(source.files, request.files);

        for (let attempt = 0; attempt < MAX_ENQUEUE_ATTEMPTS; attempt++) {
            const now = Date.now();
            const jobId = newJobId();
            const createdAt = new Date(now).toISOString();
            const job: JobRecord = {
                jobId,
                source: source.origin,
                quality: request.quality,
                ...(request.language ? { language: request.language } : {}),
                ...(request.pages ? { pages: request.pages.replace(/\s+/g, '') } : {}),
                createdAt,
                expiresAt: new Date(now + this.#retentionMs).toISOString(),
                createdBy: caller.oid,
                queueEntry: paths.queueEntry(createdAt, jobId),
                files: files.map((file) => ({ name: file.path, bytes: file.size })),
            };
            const state: JobState = {
                jobId,
                status: 'copying',
                updatedAt: createdAt,
                copied: 0,
                documents: files.map(() => ({ status: 'queued' })),
            };
            const queued = await this.#enqueue(job, state);
            if (!queued) continue;
            this.#copier.start({ job, state, ...queued, source });
            return job;
        }
        throw new LoupeError('unavailable', 'The job could not be queued; try again in a moment');
    }

    /**
     * Writes the job and its queue entry, leases the entry for copying and writes the state. A runner that
     * takes the entry before the state is there drops it; then nothing of the job is kept, and it is
     * created again.
     */
    async #enqueue(job: JobRecord, state: JobState): Promise<{ lease: JobLease; stateFile: StateFile } | undefined> {
        await putJson(this.#store, paths.job(job.jobId), job);
        await this.#store.put(job.queueEntry, job.jobId, 'text/plain');
        const lease = await JobLease.acquire(this.#store, job.queueEntry);
        if (lease) {
            let stateFile: StateFile;
            try {
                stateFile = await StateFile.create(this.#store, lease, state);
            } catch (error) {
                lease.stop();
                throw error;
            }
            if (await lease.renew()) return { lease, stateFile };
        }
        await this.#store.deletePrefix(paths.jobPrefix(job.jobId));
        return undefined;
    }

    /** The files to read, within the limits of a job. */
    #pick(available: readonly SourceFile[], names: string[] | undefined): readonly SourceFile[] {
        const files = names ? this.#named(available, names) : available;
        if (files.length === 0) throw new LoupeError('invalid_argument', 'There are no files to read');
        const { jobMaxFiles, jobMaxBytes, maxFileBytes } = this.#limits;
        if (files.length > jobMaxFiles) {
            throw new LoupeError(
                'limit_exceeded',
                `These are ${files.length} files; a job takes ${jobMaxFiles}. Name the documents in 'files', in several jobs if needed`
            );
        }
        const large = files.find((file) => file.size > maxFileBytes);
        if (large) {
            throw new LoupeError(
                'too_large',
                `'${large.path}' has ${large.size} bytes; a document may have ${maxFileBytes}. Name the others in 'files' to leave it out`
            );
        }
        const total = files.reduce((sum, file) => sum + file.size, 0);
        if (total > jobMaxBytes) {
            throw new LoupeError(
                'limit_exceeded',
                `These files have ${total} bytes together; a job takes ${jobMaxBytes}. Name some of them in 'files'`
            );
        }
        return files;
    }

    #named(available: readonly SourceFile[], names: string[]): SourceFile[] {
        const byPath = new Map(available.map((file) => [file.path, file]));
        return [...new Set(names)].map((name) => {
            const file = byPath.get(name);
            if (!file) throw new LoupeError('not_found', `There is no file '${name}'; name files by their full path`);
            return file;
        });
    }

    /** The job as stored; `not_found` for an unknown job or one already deleted after its retention. */
    async snapshot(jobId: string, signal?: AbortSignal): Promise<JobSnapshot> {
        if (!isJobId(jobId)) throw new LoupeError('not_found', `Unknown job '${jobId}'`);
        const [job, state] = await Promise.all([
            getJson<JobRecord>(this.#store, paths.job(jobId), signal),
            getJson<JobState>(this.#store, paths.state(jobId), signal),
        ]);
        if (!job || !state) throw new LoupeError('not_found', `Unknown job '${jobId}'`);
        return { job, state, status: jobStatusOf(job, state) };
    }

    /** The job once its status or progress changed, or after `waitMs`. */
    async wait(jobId: string, waitMs: number): Promise<JobSnapshot> {
        const first = await this.snapshot(jobId);
        const deadline = Date.now() + Math.min(waitMs, MAX_WAIT_MS);
        let current = first;
        while (!isFinalJobStatus(current.status) && Date.now() < deadline) {
            await sleep(Math.min(WAIT_POLL_MS, Math.max(deadline - Date.now(), 0)));
            current = await this.snapshot(jobId);
            if (current.state.updatedAt !== first.state.updatedAt) break;
        }
        return current;
    }

    /** Asks the lease holder to stop the job, and waits a little for it to do so. */
    async cancel(jobId: string, caller: Caller): Promise<JobSnapshot> {
        const snapshot = await this.snapshot(jobId);
        if (isFinalJobStatus(snapshot.status)) return snapshot;
        await putJson(this.#store, paths.cancel(jobId), { requestedAt: new Date().toISOString(), by: caller.oid });
        this.#wake();
        const deadline = Date.now() + CANCEL_WAIT_MS;
        let current = snapshot;
        while (!isFinalJobStatus(current.status) && Date.now() < deadline) {
            await sleep(WAIT_POLL_MS);
            current = await this.snapshot(jobId);
        }
        return current;
    }

    /** A window of whole pages of one document's result, as many as fit into the byte limit (concept §5.4). */
    async readWindow(
        jobId: string,
        name: string,
        pageStart: number | undefined,
        pageCount: number | undefined
    ): Promise<PageWindow> {
        const { job, state, status } = await this.snapshot(jobId);
        if (status === 'expired') throw new LoupeError('expired', `Job '${jobId}' expired`);
        const index = job.files.findIndex((file) => file.name === name);
        const document = state.documents[index];
        if (index < 0 || !document) throw new LoupeError('not_found', `The job has no document '${name}'`);
        if (document.status !== 'succeeded' || !document.pages || !document.format) {
            throw new LoupeError(
                'not_found',
                `Document '${name}' is ${document.status}; it is readable once it succeeded`
            );
        }
        const all = document.pages;
        const first = pageStart === undefined ? 0 : all.findIndex((page) => page.number >= pageStart);
        const maxBytes = this.#limits.readMaxBytes;
        const selected: typeof all = [];
        let bytes = 0;
        for (let i = Math.max(first, 0); first >= 0 && i < all.length; i++) {
            const page = all[i] as (typeof all)[number];
            if (pageCount !== undefined && selected.length >= pageCount) break;
            if (selected.length > 0 && bytes + page.byteLength > maxBytes) break;
            selected.push(page);
            bytes += page.byteLength;
        }
        const window: PageWindow = {
            document: name,
            format: document.format,
            pageCount: all.length,
            pages: [],
            nextPage: null,
        };
        const lastSelected = selected.at(-1);
        if (!lastSelected) return window;
        const firstPage = selected[0] as (typeof all)[number];
        const length = Math.min(lastSelected.byteOffset + lastSelected.byteLength - firstPage.byteOffset, maxBytes);
        const data = await this.#store.getRange(
            paths.result(jobId, index, extensionOf(document.format)),
            firstPage.byteOffset,
            length
        );
        for (const page of selected) {
            const start = page.byteOffset - firstPage.byteOffset;
            const element = data.subarray(start, start + page.byteLength);
            const truncated = element.length < page.byteLength;
            // a page cut at the limit may end inside a character; the decoder drops the partial one
            const content = new TextDecoder('utf-8', { fatal: false }).decode(element).replace(/�$/, '');
            window.pages.push({
                number: page.number,
                method: page.method,
                content: truncated ? content.replace(/^<page number="\d+">\n/, '') : pageContent(content),
                ...(truncated ? { truncated: true as const } : {}),
            });
        }
        window.nextPage = all[all.indexOf(lastSelected) + 1]?.number ?? null;
        return window;
    }

    /**
     * Writes the results of a finished job and an overview into a new version of an artifact, or into a
     * directory. Documents that were not read are named in the overview. Only an export through a link has
     * a deadline: a repeated call continues it, while one into a directory would start again.
     */
    export(jobId: string, target: TargetReference, signal: AbortSignal): Promise<ExportResult> {
        if ('directory' in target) return this.#export(jobId, target, signal);
        return withinDeadline(
            signal,
            this.#exportDeadlineMs,
            'The export is not finished yet; call export_result again with the same link, and it continues where it stopped',
            (either) => this.#export(jobId, target, either)
        );
    }

    async #export(jobId: string, target: TargetReference, signal: AbortSignal): Promise<ExportResult> {
        const { job, state, status } = await this.snapshot(jobId, signal);
        if (status === 'expired') throw new LoupeError('expired', `Job '${jobId}' expired`);
        if (!isFinalJobStatus(status)) {
            throw new LoupeError(
                'conflict',
                `Job '${jobId}' is ${status}; its results can be exported once it is completed`
            );
        }
        const outputPaths = resultPaths(job, state);
        const results = state.documents.flatMap(
            (document, index) => this.#resultFile(job, document, index, outputPaths[index]) ?? []
        );
        if (results.length === 0) throw new LoupeError('not_found', `Job '${jobId}' has no results: nothing was read`);
        const overview = Buffer.from(`${JSON.stringify(overviewOf(job, state, outputPaths), null, 1)}\n`);
        const files: OutputFile[] = [
            { path: OVERVIEW_PATH, size: overview.length, sha256: sha256Of(overview), read: async () => overview },
            ...results,
        ];
        const publication = await this.#artifacts.publish(target, files, signal);
        return { publication, succeeded: results.length, documents: state.documents.length };
    }

    #resultFile(
        job: JobRecord,
        { format, bytes, sha256 }: DocumentState,
        index: number,
        path: string | undefined
    ): OutputFile | undefined {
        if (!path || !format || bytes === undefined || !sha256) return undefined;
        return {
            path,
            size: bytes,
            sha256,
            read: async (signal) => {
                const content = await this.#store.get(paths.result(job.jobId, index, extensionOf(format)), signal);
                if (!content || sha256Of(content) !== sha256) {
                    throw new LoupeError('internal', `The result '${path}' is no longer available`);
                }
                return content;
            },
        };
    }

    /** Deletes jobs whose retention has passed (concept §6.4). */
    async sweep(): Promise<void> {
        const now = Date.now();
        for await (const { path } of this.#store.list(paths.jobs)) {
            if (!path.endsWith('/job.json')) continue;
            const job = await getJson<JobRecord>(this.#store, path);
            if (job && now > Date.parse(job.expiresAt)) {
                await this.#store.delete(job.queueEntry).catch(() => undefined);
                await this.#store.deletePrefix(paths.jobPrefix(job.jobId));
                this.#loggers.log.info({ jobId: job.jobId }, 'expired job deleted');
            }
        }
        for await (const { path } of this.#store.list(paths.queue)) {
            if (!(await this.#store.head(paths.job(jobIdOfQueueEntry(path)))))
                await this.#store.delete(path).catch(() => undefined);
        }
    }
}
