import type { FileSource } from '../artifacts/types.ts';
import type { LimitsConfig } from '../config/env.ts';
import { isLoupeError } from '../core/errors.ts';
import type { Loggers } from '../core/logger.ts';
import { forEachParallel } from '../core/parallel.ts';
import { Semaphore } from '../core/semaphore.ts';
import { sleep } from '../core/sleep.ts';
import { detectType } from '../documents/detect.ts';
import { paths } from '../store/paths.ts';
import { putJson, type Store } from '../store/store.ts';
import type { JobLease } from './lease.ts';
import { endUnread, type JobRecord, type JobState } from './model.ts';
import type { StateFile } from './state-file.ts';
import { INTERRUPTED, OUT_OF_TIME, Stop } from './stop.ts';

/**
 * Copies a submitted job's documents into the store before the job is read (concept §6.4). The replica
 * that took the submit does it, because only its memory holds the link, and it holds the lease on the
 * job's queue entry meanwhile. When everything is copied, it gives up the lease and any replica reads
 * the job. All documents belong together: when one cannot be copied, the job fails and nothing is read.
 */

const FILES_PER_JOB = 4;
const FILES_PER_REPLICA = 8;
const CHECK_INTERVAL_MS = 1000;

export interface CopyTask {
    job: JobRecord;
    state: JobState;
    stateFile: StateFile;
    lease: JobLease;
    source: FileSource;
}

export class JobCopier {
    readonly #store: Store;
    readonly #limits: LimitsConfig;
    readonly #loggers: Loggers;
    readonly #wake: () => void;
    readonly #slots = new Semaphore(FILES_PER_REPLICA);
    readonly #running = new Map<AbortController, Promise<void>>();
    #stopping = false;

    constructor(options: {
        store: Store;
        limits: LimitsConfig;
        loggers: Loggers;
        /** Tells the local runner that a job is ready to be read. */
        wake: () => void;
    }) {
        this.#store = options.store;
        this.#limits = options.limits;
        this.#loggers = options.loggers;
        this.#wake = options.wake;
    }

    /** Starts copying in the background; the task's lease is held from here on. */
    start(task: CopyTask): void {
        const stop = new AbortController();
        if (this.#stopping) stop.abort(new Stop('shutdown'));
        const { jobId } = task.job;
        const done = this.#run(task, stop)
            .catch((error: unknown) => {
                if (task.lease.lost.aborted) this.#loggers.log.warn({ jobId }, 'job lease lost while copying');
                else this.#loggers.log.error({ err: error, jobId }, 'copying ended without a state');
            })
            .finally(() => {
                task.lease.stop();
                this.#running.delete(stop);
            });
        this.#running.set(stop, done);
    }

    /** Ends every copy; its job fails as interrupted. */
    async shutdown(): Promise<void> {
        this.#stopping = true;
        const running = [...this.#running];
        for (const [stop] of running) stop.abort(new Stop('shutdown'));
        await Promise.all(running.map(([, done]) => done));
    }

    async #run(task: CopyTask, stop: AbortController): Promise<void> {
        const { lease } = task;
        const stopped = AbortSignal.any([stop.signal, lease.lost]);
        const copied = new AbortController();
        const watching = this.#watch(task, stop, AbortSignal.any([stopped, copied.signal]));
        let failure: unknown;
        try {
            await this.#copyAll(task, stopped);
        } catch (error) {
            failure = error;
        }
        copied.abort();
        await watching;
        // after a long pause of this process another replica may have ended the job already
        await lease.renew();
        lease.lost.throwIfAborted();
        if (stop.signal.aborted) failure = stop.signal.reason;
        await (failure === undefined ? this.#release(task) : this.#end(task, failure));
    }

    /** Follows a cancellation and the job's deadline, and reports progress, until copying has ended. */
    async #watch(task: CopyTask, stop: AbortController, ended: AbortSignal): Promise<void> {
        const { job, state } = task;
        let reported = state.copied;
        while (!ended.aborted) {
            await sleep(CHECK_INTERVAL_MS, ended).catch(() => undefined);
            if (ended.aborted) return;
            try {
                if (await this.#store.head(paths.cancel(job.jobId))) stop.abort(new Stop('cancel'));
                if (Date.now() > Date.parse(job.createdAt) + this.#limits.maxJobDurationMs) {
                    stop.abort(new Stop('deadline'));
                }
                if (state.copied !== reported && !ended.aborted) {
                    reported = state.copied;
                    state.updatedAt = new Date().toISOString();
                    await task.stateFile.write(state);
                }
            } catch (error) {
                this.#loggers.log.warn({ err: error, jobId: job.jobId }, 'checking a copy failed');
            }
        }
    }

    async #copyAll(task: CopyTask, signal: AbortSignal): Promise<void> {
        const { job, state, source } = task;
        const sources = new Map(source.files.map((file) => [file.path, file]));
        await forEachParallel(job.files, FILES_PER_JOB, signal, (file, index, either) =>
            this.#slots.run(async () => {
                either.throwIfAborted();
                const from = sources.get(file.name);
                if (!from) throw new Error(`the source has no file '${file.name}'`);
                const path = paths.source(job.jobId, index);
                file.sha256 = await source.copy(
                    from,
                    (body) => this.#store.putStream(path, body, 'application/octet-stream'),
                    either
                );
                const type = await detectType(
                    (offset, length) => this.#store.getRange(path, offset, length),
                    file.bytes
                );
                if (type) {
                    file.type = type;
                } else {
                    await this.#store.delete(path);
                    state.documents[index] = {
                        status: 'failed',
                        error: {
                            code: 'unsupported_type',
                            message:
                                'No accepted type (PDF, JPEG, PNG, BMP, TIFF, HEIC/HEIF, DOCX, DOCM, XLSX, PPTX, HTML)',
                        },
                    };
                }
                state.copied = (state.copied ?? 0) + 1;
                this.#loggers.audit.info(
                    {
                        jobId: job.jobId,
                        document: file.name,
                        bytes: file.bytes,
                        sha256: file.sha256,
                        type: type ?? null,
                    },
                    'document copied'
                );
            })
        );
    }

    /** Hands the copied job to the queue. */
    async #release(task: CopyTask): Promise<void> {
        const { job, state, stateFile, lease } = task;
        await putJson(this.#store, paths.job(job.jobId), job);
        state.status = 'queued';
        state.updatedAt = new Date().toISOString();
        delete state.copied;
        await stateFile.write(state);
        await lease.release();
        this.#wake();
    }

    async #end(task: CopyTask, failure: unknown): Promise<void> {
        const { job, state, stateFile, lease } = task;
        const { jobId } = job;
        const stopped = failure instanceof Stop ? failure.reason : undefined;
        endUnread(state, this.#errorOf(failure, stopped, jobId));
        await stateFile.write(state);
        await lease.deleteEntry();
        this.#loggers.log.info({ jobId, status: state.status, error: state.error?.code }, 'job ended while copying');
    }

    #errorOf(failure: unknown, stopped: Stop['reason'] | undefined, jobId: string): JobState['error'] {
        if (stopped === 'cancel') return undefined;
        if (stopped === 'deadline') return OUT_OF_TIME;
        if (stopped === 'shutdown') return INTERRUPTED;
        if (isLoupeError(failure)) return { code: failure.code, message: failure.message };
        this.#loggers.log.error({ err: failure, jobId }, 'copying failed');
        return { code: 'internal', message: 'Copying the documents failed unexpectedly' };
    }
}
