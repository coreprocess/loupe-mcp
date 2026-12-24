import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Artifacts } from '../../src/artifacts/artifacts.ts';
import { type ArtifactHost, parseArtifactHosts } from '../../src/artifacts/hosts.ts';
import type { LimitsConfig } from '../../src/config/env.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import { JobCopier } from '../../src/jobs/copier.ts';
import type { JobRecord } from '../../src/jobs/model.ts';
import { JobRunner, type Reader } from '../../src/jobs/runner.ts';
import { JobService, type SubmitRequest } from '../../src/jobs/service.ts';
import { FilesystemStore } from '../../src/store/filesystem.ts';
import type { Store } from '../../src/store/store.ts';
import type { FakeLighttable } from './lighttable.ts';
import { makePdf } from './pdf.ts';

export const LIMITS: LimitsConfig = {
    maxFileBytes: 1024 * 1024,
    jobMaxFiles: 10,
    jobMaxBytes: 4 * 1024 * 1024,
    maxPages: 2000,
    accurateMaxPages: 100,
    maxJobDurationMs: 3_600_000,
    analysisConcurrency: 2,
    visionConcurrency: 2,
    maxActiveJobs: 4,
    readMaxBytes: 65_536,
};

export const RETENTION_MS = 2 * 86_400_000;

const PDF = makePdf(['page']);

export interface JobsHarness {
    store: Store;
    jobs: JobService;
    copier: JobCopier;
    runner: JobRunner;
    dir: string;
    /** Submits the files as user-1, at quality `fast` unless the request says otherwise. */
    submit(source: SubmitRequest['source'], request?: Partial<SubmitRequest>): Promise<JobRecord>;
    /** A new directory with these files, to submit as a path. */
    directory(files: string[] | Record<string, Buffer | string>): Promise<string>;
    /** Another runner on the same store, as a second replica would be. */
    replica(reader: Reader): JobRunner;
    dispose(): Promise<void>;
}

export const createJobsHarness = async (
    reader: Reader,
    options: {
        limits?: Partial<LimitsConfig>;
        retentionMs?: number;
        store?: Store;
        lighttable?: FakeLighttable;
        exportDeadlineMs?: number;
    } = {}
): Promise<JobsHarness> => {
    const dir = await mkdtemp(join(tmpdir(), 'loupe-jobs-'));
    const store = options.store ?? new FilesystemStore(join(dir, 'store'));
    await store.init();
    const limits = { ...LIMITS, ...options.limits };
    const loggers = nullLoggers();
    const retentionMs = options.retentionMs ?? RETENTION_MS;
    const runners: JobRunner[] = [];
    const replica = (replicaReader: Reader) => {
        const runner = new JobRunner({ store, reader: replicaReader, limits, loggers });
        runners.push(runner);
        return runner;
    };
    const runner = replica(reader);
    const wake = () => runner.wake();
    const copier = new JobCopier({ store, limits, loggers, wake });
    const hosts: ArtifactHost[] = options.lighttable ? parseArtifactHosts(options.lighttable.url) : [];
    const artifacts = new Artifacts(hosts);
    const jobs = new JobService({
        store,
        artifacts,
        copier,
        limits,
        retentionMs,
        loggers,
        wake,
        exportDeadlineMs: options.exportDeadlineMs,
    });
    let directories = 0;
    return {
        store,
        jobs,
        copier,
        runner,
        dir,
        replica,
        submit: (source, request = {}) =>
            jobs.submit(
                { oid: 'user-1', name: 'ada@example.com' },
                { source, quality: 'fast', files: undefined, language: undefined, pages: undefined, ...request },
                new AbortController().signal
            ),
        directory: async (files) => {
            const root = join(dir, `documents-${++directories}`);
            const entries = Array.isArray(files)
                ? files.map((name): [string, Buffer] => [name, PDF])
                : Object.entries(files);
            for (const [name, data] of entries) {
                await mkdir(dirname(join(root, name)), { recursive: true });
                await writeFile(join(root, name), data);
            }
            return root;
        },
        dispose: async () => {
            await copier.shutdown();
            for (const r of runners) await r.shutdown();
            await rm(dir, { recursive: true, force: true });
        },
    };
};
