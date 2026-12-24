import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { LoupeError } from '../../src/core/errors.ts';
import type { Caller, JobState } from '../../src/jobs/model.ts';
import { DocumentError } from '../../src/reading/errors.ts';
import type { ReadRequest, ReadResult } from '../../src/reading/types.ts';
import { paths } from '../../src/store/paths.ts';
import { getJson, putJson } from '../../src/store/store.ts';
import { createJobsHarness, type JobsHarness } from '../helpers/jobs.ts';
import { FakeLighttable } from '../helpers/lighttable.ts';
import { makePdf } from '../helpers/pdf.ts';

const caller: Caller = { oid: 'user-1', name: 'ada@example.com' };
const PDF = makePdf(['page']);

const pagesOf = (name: string, count = 2): ReadResult => ({
    format: 'html',
    pages: Array.from({ length: count }, (_, i) => ({
        number: i + 1,
        method: 'vision',
        content: `<p>${name} ${i + 1}</p>`,
    })),
});

/** A reader that answers at once, or after the given time, and records the order of documents. */
const fakeReader = (options: { delayMs?: number; fail?: (name: string) => Error | undefined } = {}) => {
    const order: string[] = [];
    return {
        order,
        read: async (request: ReadRequest): Promise<ReadResult> => {
            order.push(request.name);
            request.progress(1, 2);
            if (options.delayMs) await delay(options.delayMs, undefined, { signal: request.signal });
            const failure = options.fail?.(request.name);
            if (failure) throw failure;
            return pagesOf(request.name);
        },
    };
};

const isCode = (code: string) => (error: unknown) => error instanceof LoupeError && error.code === code;

const until = async (check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!(await check())) {
        if (Date.now() > deadline) throw new Error('timed out waiting');
        await delay(20);
    }
};

const finished = (harness: JobsHarness, jobId: string) => async () =>
    ['completed', 'failed', 'cancelled'].includes((await harness.jobs.snapshot(jobId)).status);

const listed = async (harness: JobsHarness, prefix: string): Promise<string[]> => {
    const found: string[] = [];
    for await (const { path } of harness.store.list(prefix)) found.push(path);
    return found;
};

const everything = async (harness: JobsHarness): Promise<string[]> => [
    ...(await listed(harness, paths.jobs)),
    ...(await listed(harness, paths.queue)),
];

describe('copying documents', () => {
    const lighttable = new FakeLighttable();
    let harness: JobsHarness;
    before(() => lighttable.start());
    beforeEach(() => lighttable.reset());
    afterEach(() => harness.dispose());
    after(() => lighttable.stop());

    const holdFiles = () => {
        let release = () => undefined as void;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        lighttable.intercept = async ({ path }) => {
            if (path.startsWith('files/')) await held;
            return undefined;
        };
        return release;
    };

    it('copies the chosen files of an artifact and reads them, whatever their names say', async () => {
        const reader = fakeReader();
        harness = await createJobsHarness(reader, { lighttable });
        harness.runner.start();
        const { link, id, token } = lighttable.readLink({
            'scans/März.bin': PDF,
            'notes.pdf': 'plain text',
            'skipped.pdf': PDF,
        });
        const job = await harness.submit({ link }, { files: ['scans/März.bin', 'notes.pdf', 'notes.pdf'] });
        assert.deepEqual(job.source, { artifact: id, version: 3 });
        await until(finished(harness, job.jobId));
        const { state, status, job: stored } = await harness.jobs.snapshot(job.jobId);
        assert.equal(status, 'completed');
        assert.deepEqual(
            state.documents.map((d) => [d.status, d.error?.code]),
            [
                ['succeeded', undefined],
                ['failed', 'unsupported_type'],
            ]
        );
        assert.deepEqual(
            stored.files.map((file) => [file.name, file.type, file.bytes]),
            [
                ['scans/März.bin', 'application/pdf', PDF.length],
                ['notes.pdf', undefined, 10],
            ]
        );
        assert.deepEqual(reader.order, ['scans/März.bin']);
        assert.ok(!lighttable.requests.some(({ path }) => path.includes('skipped')));
        // the link is a secret and gives access: it is stored nowhere
        for (const path of await listed(harness, paths.jobs)) {
            assert.ok(!(await harness.store.get(path))?.includes(token), path);
        }
    });

    it('answers a submit before the files are copied, and reports progress', async () => {
        harness = await createJobsHarness(fakeReader(), { lighttable });
        harness.runner.start();
        const release = holdFiles();
        const job = await harness.submit({ link: lighttable.readLink({ 'a.pdf': PDF }).link });
        const waiting = await harness.jobs.snapshot(job.jobId);
        assert.equal(waiting.status, 'copying');
        assert.equal(waiting.state.copied, 0);
        // a runner leaves the job alone while it is copied
        await delay(2500);
        assert.equal((await harness.jobs.snapshot(job.jobId)).status, 'copying');
        release();
        await until(finished(harness, job.jobId));
        const done = await harness.jobs.snapshot(job.jobId);
        assert.deepEqual([done.status, done.state.copied], ['completed', undefined]);
    });

    it('fails the job as a whole when a file cannot be copied', async () => {
        const reader = fakeReader();
        harness = await createJobsHarness(reader, { lighttable });
        harness.runner.start();
        for (const [answer, code, message] of [
            [{ status: 404, message: 'The link is unknown or has expired.' }, 'not_found', /has expired/],
            [{ status: 403, message: 'The right is gone.' }, 'forbidden', /right is gone/],
            [{ status: 200, body: 'something else' }, 'invalid_response', /size and checksum/],
        ] as const) {
            lighttable.intercept = ({ path }) => (path === 'files/b.pdf' ? answer : undefined);
            const { link, token } = lighttable.readLink({ 'a.pdf': PDF, 'b.pdf': PDF, 'c.pdf': PDF });
            const job = await harness.submit({ link });
            await until(finished(harness, job.jobId));
            const { status, state } = await harness.jobs.snapshot(job.jobId);
            assert.equal(status, 'failed');
            assert.equal(state.error?.code, code);
            assert.match(state.error?.message ?? '', message);
            assert.ok(!JSON.stringify(state).includes(token));
            assert.ok(state.completedAt);
            assert.deepEqual(new Set(state.documents.map((d) => d.status)), new Set(['cancelled']));
        }
        await until(async () => (await listed(harness, paths.queue)).length === 0);
        assert.deepEqual(reader.order, []);
    });

    it('checks the limits of a job before it creates one', async () => {
        harness = await createJobsHarness(fakeReader(), {
            lighttable,
            limits: { maxFileBytes: 2000, jobMaxBytes: 3000, jobMaxFiles: 3 },
        });
        const { link } = lighttable.readLink({
            'a.pdf': Buffer.alloc(1500),
            'b.pdf': Buffer.alloc(1500),
            'c.pdf': Buffer.alloc(1500),
            'large.pdf': Buffer.alloc(2001),
        });
        await assert.rejects(harness.submit({ link }), isCode('limit_exceeded'));
        await assert.rejects(harness.submit({ link }, { files: ['a.pdf', 'large.pdf'] }), isCode('too_large'));
        await assert.rejects(
            harness.submit({ link }, { files: ['a.pdf', 'b.pdf', 'c.pdf'] }),
            isCode('limit_exceeded')
        );
        await assert.rejects(harness.submit({ link }, { files: ['../a.pdf'] }), isCode('not_found'));
        await assert.rejects(harness.submit({ link: 'https://evil.example.com/l/abc' }), isCode('invalid_argument'));
        await assert.rejects(harness.submit({ link: lighttable.readLink({}).link }), isCode('invalid_argument'));
        assert.deepEqual(await everything(harness), []);
        assert.ok(!lighttable.requests.some(({ path }) => path.startsWith('files/')));
    });

    it('cancels a job that is copying', async () => {
        harness = await createJobsHarness(fakeReader(), { lighttable });
        const release = holdFiles();
        const job = await harness.submit({ link: lighttable.readLink({ 'a.pdf': PDF }).link });
        const { status, state } = await harness.jobs.cancel(job.jobId, caller);
        release();
        assert.equal(status, 'cancelled');
        assert.equal(state.documents[0]?.status, 'cancelled');
        assert.deepEqual(await listed(harness, paths.queue), []);
    });

    it('ends copying at the maximum duration of the job', async () => {
        harness = await createJobsHarness(fakeReader(), { lighttable, limits: { maxJobDurationMs: 300 } });
        const release = holdFiles();
        const job = await harness.submit({ link: lighttable.readLink({ 'a.pdf': PDF }).link });
        await until(finished(harness, job.jobId));
        release();
        const { status, state } = await harness.jobs.snapshot(job.jobId);
        assert.deepEqual([status, state.error?.code], ['failed', 'timeout']);
    });

    it('reports a copy as interrupted when its replica shuts down', async () => {
        harness = await createJobsHarness(fakeReader(), { lighttable });
        const release = holdFiles();
        const job = await harness.submit({ link: lighttable.readLink({ 'a.pdf': PDF }).link });
        await harness.copier.shutdown();
        release();
        const { status, state } = await harness.jobs.snapshot(job.jobId);
        assert.deepEqual([status, state.error?.code], ['failed', 'interrupted']);
        assert.deepEqual(await listed(harness, paths.queue), []);
    });

    it('writes nothing more once another replica has ended the job', async () => {
        harness = await createJobsHarness(fakeReader(), { lighttable });
        const release = holdFiles();
        const job = await harness.submit({ link: lighttable.readLink({ 'a.pdf': PDF }).link });
        await harness.store.delete(job.queueEntry);
        const ended = { ...(await harness.jobs.snapshot(job.jobId)).state, status: 'failed' as const };
        await putJson(harness.store, paths.state(job.jobId), ended);
        release();
        await delay(300);
        assert.equal((await harness.jobs.snapshot(job.jobId)).status, 'failed');
        assert.deepEqual(await listed(harness, paths.queue), []);
    });

    it('reports a copy as interrupted when its replica is gone without a word', async () => {
        const reader = fakeReader();
        harness = await createJobsHarness(reader, { lighttable });
        const release = holdFiles();
        const job = await harness.submit({ link: lighttable.readLink({ 'a.pdf': PDF }).link });
        // what a killed replica leaves: the state as it was, and a lease that lapses
        const state = await getJson<JobState>(harness.store, paths.state(job.jobId));
        await harness.copier.shutdown();
        release();
        await putJson(harness.store, paths.state(job.jobId), state);
        await harness.store.put(job.queueEntry, job.jobId, 'text/plain');
        assert.equal((await harness.jobs.snapshot(job.jobId)).status, 'copying');
        harness.replica(reader).start();
        await until(finished(harness, job.jobId));
        const ended = await harness.jobs.snapshot(job.jobId);
        assert.deepEqual([ended.status, ended.state.error?.code], ['failed', 'interrupted']);
        assert.deepEqual(reader.order, []);
        assert.deepEqual(await listed(harness, paths.queue), []);
    });

    it('keeps the end of a job whose replica died before it took the job off the queue', async () => {
        const reader = fakeReader();
        harness = await createJobsHarness(reader, { lighttable });
        const release = holdFiles();
        const job = await harness.submit({ link: lighttable.readLink({ 'a.pdf': PDF }).link });
        await harness.copier.shutdown();
        release();
        const ended = await harness.jobs.snapshot(job.jobId);
        assert.equal(ended.status, 'failed');
        await harness.store.put(job.queueEntry, job.jobId, 'text/plain');
        harness.replica(reader).start();
        await until(async () => (await listed(harness, paths.queue)).length === 0);
        assert.deepEqual(await harness.jobs.snapshot(job.jobId), ended);
        assert.deepEqual(reader.order, []);
    });

    it('writes nothing after a cancellation when the lease was lost meanwhile', async () => {
        harness = await createJobsHarness(fakeReader(), { lighttable });
        const { store } = harness;
        const putStream = store.putStream.bind(store);
        const held = Promise.withResolvers<void>();
        // a copy that goes on for a while after it was stopped
        store.putStream = async (...args) => {
            await held.promise;
            await putStream(...args);
        };
        const stopped = mock.method(store, 'head');
        const job = await harness.submit({ link: lighttable.readLink({ 'a.pdf': PDF }).link });
        await putJson(store, paths.cancel(job.jobId), {});
        await until(async () => stopped.mock.calls.some(({ arguments: [path] }) => path === paths.cancel(job.jobId)));
        await store.delete(job.queueEntry);
        const { state } = await harness.jobs.snapshot(job.jobId);
        assert.equal(state.status, 'copying');
        const ended = { ...state, status: 'failed' as const };
        await putJson(store, paths.state(job.jobId), ended);
        held.resolve();
        await harness.copier.shutdown();
        assert.deepEqual((await harness.jobs.snapshot(job.jobId)).state, ended);
    });

    it('changes nothing with a write that arrives after another replica took over', async () => {
        harness = await createJobsHarness(fakeReader(), { lighttable });
        const { store } = harness;
        const replace = store.replace.bind(store);
        const late = Promise.withResolvers<void>();
        const writing = Promise.withResolvers<void>();
        let isHeld = true;
        store.replace = async (...args) => {
            if (isHeld) {
                isHeld = false;
                writing.resolve();
                await late.promise;
            }
            return replace(...args);
        };
        const job = await harness.submit({ link: lighttable.readLink({ 'a.pdf': PDF }).link });
        await writing.promise;
        // the lease lapses, and the next holder ends the job
        await store.delete(job.queueEntry);
        await store.put(job.queueEntry, job.jobId, 'text/plain');
        harness.replica(fakeReader()).start();
        await until(finished(harness, job.jobId));
        const ended = await harness.jobs.snapshot(job.jobId);
        late.resolve();
        await harness.copier.shutdown();
        assert.deepEqual(await harness.jobs.snapshot(job.jobId), ended);
    });

    it('writes over what the holder before it wrote late', async () => {
        harness = await createJobsHarness(fakeReader());
        const { store } = harness;
        const replace = store.replace.bind(store);
        let isFirst = true;
        store.replace = async (path, ...args) => {
            if (isFirst) {
                isFirst = false;
                await store.put(path, '{"status": "running", "documents": []}  ', 'application/json');
            }
            return replace(path, ...args);
        };
        const job = await harness.submit({ path: await harness.directory(['a.pdf']) });
        harness.runner.start();
        await until(finished(harness, job.jobId));
        assert.equal((await harness.jobs.snapshot(job.jobId)).status, 'completed');
    });

    it('renews the lease while the first state is written', async () => {
        harness = await createJobsHarness(fakeReader(), { lighttable });
        const { store } = harness;
        const put = store.put.bind(store);
        const writing = Promise.withResolvers<void>();
        const held = Promise.withResolvers<void>();
        store.put = async (path, body, contentType) => {
            if (path.endsWith('/state.json')) {
                writing.resolve();
                await held.promise;
            }
            await put(path, body, contentType);
        };
        const renewals = mock.method(store, 'renewLease');
        mock.timers.enable({ apis: ['setInterval'] });
        try {
            const submitted = harness.submit({ link: lighttable.readLink({ 'a.pdf': PDF }).link });
            await writing.promise;
            mock.timers.tick(45_000);
            assert.equal(renewals.mock.callCount(), 3);
            held.resolve();
            await submitted;
        } finally {
            mock.timers.reset();
        }
    });

    it('creates the job again when another replica dropped its entry before the state was written', async () => {
        harness = await createJobsHarness(fakeReader(), { lighttable });
        harness.runner.start();
        const { store } = harness;
        const put = store.put.bind(store);
        const dropped: string[] = [];
        store.put = async (path, body, contentType) => {
            if (path.endsWith('/state.json') && dropped.length === 0) {
                for (const entry of await listed(harness, paths.queue)) {
                    dropped.push(entry);
                    await store.delete(entry);
                }
            }
            await put(path, body, contentType);
        };
        const job = await harness.submit({ link: lighttable.readLink({ 'a.pdf': PDF }).link });
        assert.equal(dropped.length, 1);
        assert.notEqual(job.queueEntry, dropped[0]);
        await until(finished(harness, job.jobId));
        assert.equal((await harness.jobs.snapshot(job.jobId)).status, 'completed');
        const files = await listed(harness, paths.jobs);
        assert.ok(files.every((path) => path.startsWith(paths.jobPrefix(job.jobId))));
    });
});

describe('exporting results', () => {
    const lighttable = new FakeLighttable();
    let harness: JobsHarness;
    before(() => lighttable.start());
    beforeEach(() => lighttable.reset());
    afterEach(() => harness.dispose());
    after(() => lighttable.stop());

    const exportTo = (jobId: string, target: Parameters<JobsHarness['jobs']['export']>[1]) =>
        harness.jobs.export(jobId, target, new AbortController().signal);

    it('writes every result and an overview that names what was not read', async () => {
        const long = `${'x'.repeat(250)}.pdf`;
        harness = await createJobsHarness(
            fakeReader({
                fail: (name) => (name === 'bad.pdf' ? new DocumentError('unreadable', 'It is damaged') : undefined),
            }),
            { lighttable }
        );
        harness.runner.start();
        const { link, id } = lighttable.readLink({ 'scans/März.pdf': PDF, 'bad.pdf': PDF, [long]: PDF });
        const job = await harness.submit({ link });
        await until(finished(harness, job.jobId));

        const target = lighttable.uploadLink();
        const { publication, succeeded, documents } = await exportTo(job.jobId, { link: target.link });
        assert.deepEqual([succeeded, documents], [2, 3]);
        const { files, complete } = lighttable.uploaded(target);
        assert.ok(complete);
        assert.deepEqual([...files.keys()].sort(), [
            'documents-by-number/3.html',
            'documents/scans/März.pdf.html',
            'manifest.json',
        ]);
        assert.deepEqual(publication, {
            id: target.id,
            title: 'Post in November',
            version: 3,
            address: `https://lighttable.example.com/a/${target.id}`,
            files: 3,
            bytes: [...files.values()].reduce((sum, file) => sum + file.length, 0),
        });
        const overview = JSON.parse(files.get('manifest.json')?.toString() ?? '') as {
            source: unknown;
            status: string;
            documents: { name: string; path?: string; error?: unknown; pages?: { byteOffset: number }[] }[];
        };
        assert.deepEqual(overview.source, { artifact: id, version: 3 });
        assert.equal(overview.status, 'completed');
        assert.deepEqual(
            overview.documents.map(({ name, path, error }) => ({ name, path, error })),
            [
                { name: 'scans/März.pdf', path: 'documents/scans/März.pdf.html', error: undefined },
                { name: 'bad.pdf', path: undefined, error: { code: 'unreadable', message: 'It is damaged' } },
                { name: long, path: 'documents-by-number/3.html', error: undefined },
            ]
        );
        const second = overview.documents[0]?.pages?.[1]?.byteOffset;
        assert.equal(
            files.get('documents/scans/März.pdf.html')?.subarray(second).toString(),
            '<page number="2">\n<p>scans/März.pdf 2</p>\n</page>\n\n'
        );
    });

    it('answers within one deadline, also when the store stalls, and continues with the next call', async () => {
        harness = await createJobsHarness(fakeReader(), { lighttable, exportDeadlineMs: 400 });
        harness.runner.start();
        const job = await harness.submit({ path: await harness.directory(['a.pdf']) });
        await until(finished(harness, job.jobId));
        const { store } = harness;
        const get = store.get.bind(store);
        const target = lighttable.uploadLink();
        for (const stalled of ['state.json', 'documents/0.html']) {
            store.get = async (path, signal) => {
                if (path.endsWith(stalled)) await delay(20_000, undefined, { signal });
                return get(path, signal);
            };
            const started = Date.now();
            await assert.rejects(exportTo(job.jobId, { link: target.link }), (error: unknown) => {
                assert.ok(isCode('unavailable')(error));
                assert.match(String(error), /call export_result again with the same link/);
                return true;
            });
            assert.ok(Date.now() - started < 5000);
        }
        store.get = get;
        assert.equal(lighttable.uploaded(target).complete, false);
        lighttable.intercept = async ({ path, count }) => {
            if (path.endsWith('.html') && count === 1) await delay(1000);
            return undefined;
        };
        await assert.rejects(exportTo(job.jobId, { link: target.link }), isCode('unavailable'));
        await exportTo(job.jobId, { link: target.link });
        assert.ok(lighttable.uploaded(target).complete);
        const overviews = lighttable.requests.filter(
            ({ method, path }) => method === 'PUT' && path === 'files/manifest.json'
        );
        assert.equal(overviews.length, 1);
    });

    it('exports documents whose results would be a file and a folder at once', async () => {
        harness = await createJobsHarness(fakeReader(), { lighttable });
        harness.runner.start();
        const { link } = lighttable.readLink({ 'report.pdf': PDF, 'report.pdf.html/page.pdf': PDF });
        const job = await harness.submit({ link });
        await until(finished(harness, job.jobId));
        const directory = join(harness.dir, 'results');
        await exportTo(job.jobId, { directory });
        const overview = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) as {
            documents: { path: string }[];
        };
        assert.deepEqual(
            overview.documents.map(({ path }) => path),
            ['documents-by-number/1.html', 'documents/report.pdf.html/page.pdf.html']
        );
        for (const { path } of overview.documents) assert.match(await readFile(join(directory, path), 'utf8'), /<p>/);
    });

    it('writes into a directory in place of a link', async () => {
        harness = await createJobsHarness(fakeReader());
        harness.runner.start();
        const job = await harness.submit({ path: await harness.directory(['scans/a.pdf']) });
        await until(finished(harness, job.jobId));
        const directory = join(harness.dir, 'results');
        const { publication } = await exportTo(job.jobId, { directory });
        assert.equal('directory' in publication && publication.directory, directory);
        assert.match(await readFile(join(directory, 'documents/scans/a.pdf.html'), 'utf8'), /<p>scans\/a\.pdf 1<\/p>/);
        await assert.rejects(exportTo(job.jobId, { directory }), isCode('conflict'));
    });

    it('refuses jobs without results', async () => {
        harness = await createJobsHarness(fakeReader({ fail: () => new DocumentError('unreadable', 'Damaged') }), {
            lighttable,
        });
        const { link } = lighttable.uploadLink();
        const job = await harness.submit({ path: await harness.directory(['a.pdf']) });
        await assert.rejects(exportTo(job.jobId, { link }), isCode('conflict'));
        harness.runner.start();
        await until(finished(harness, job.jobId));
        await assert.rejects(exportTo(job.jobId, { link }), isCode('not_found'));
        await assert.rejects(exportTo('j_unknown', { link }), isCode('not_found'));
        assert.deepEqual(lighttable.requests, []);
    });
});

describe('jobs', () => {
    let harness: JobsHarness;
    afterEach(() => harness.dispose());

    const submit = async (names: string[], request: Parameters<JobsHarness['submit']>[1] = {}) =>
        harness.submit({ path: await harness.directory(names) }, request);

    it('validates a submit before it creates a job', async () => {
        harness = await createJobsHarness(fakeReader());
        await assert.rejects(submit(['.hidden']), isCode('invalid_argument'));
        await assert.rejects(submit(['a.pdf'], { files: ['missing.pdf'] }), isCode('not_found'));
        await assert.rejects(submit(['a.pdf'], { files: [] }), isCode('invalid_argument'));
        await assert.rejects(submit(['a.pdf'], { language: 'not a tag' }), isCode('invalid_argument'));
        await assert.rejects(submit(['a.pdf'], { pages: '3-1' }), isCode('invalid_argument'));
        await assert.rejects(harness.submit({ path: join(harness.dir, 'missing') }), isCode('not_found'));
        assert.deepEqual(await everything(harness), []);
    });

    it('reads every document, writes results with a page index, and pages through them', async () => {
        harness = await createJobsHarness(fakeReader(), { limits: { readMaxBytes: 1024 } });
        harness.runner.start();
        const job = await submit(['a.pdf', 'b.pdf'], {
            files: ['b.pdf'],
            quality: 'accurate',
            language: 'de',
            pages: '1-2',
        });
        await until(finished(harness, job.jobId));
        const { state, status } = await harness.jobs.snapshot(job.jobId);
        assert.equal(status, 'completed');
        assert.equal(state.documents.length, 1);
        assert.equal(state.documents[0]?.status, 'succeeded');
        assert.equal(state.documents[0]?.pages?.length, 2);

        const window = await harness.jobs.readWindow(job.jobId, 'b.pdf', undefined, 1);
        assert.deepEqual(window.pages, [{ number: 1, method: 'vision', content: '<p>b.pdf 1</p>' }]);
        assert.equal(window.nextPage, 2);
        const rest = await harness.jobs.readWindow(job.jobId, 'b.pdf', 2, undefined);
        assert.deepEqual(
            rest.pages.map((page) => page.content),
            ['<p>b.pdf 2</p>']
        );
        assert.equal(rest.nextPage, null);
        await assert.rejects(harness.jobs.readWindow(job.jobId, 'a.pdf', undefined, undefined), isCode('not_found'));

        await until(async () => (await listed(harness, paths.queue)).length === 0);
    });

    it('cuts a page larger than a window and marks it truncated', async () => {
        const reader = {
            read: async (): Promise<ReadResult> => ({
                format: 'markdown',
                pages: [{ number: 1, method: 'layout', content: 'ü'.repeat(3000) }],
            }),
        };
        harness = await createJobsHarness(reader, { limits: { readMaxBytes: 1024 } });
        harness.runner.start();
        const job = await submit(['a.pdf']);
        await until(finished(harness, job.jobId));
        const window = await harness.jobs.readWindow(job.jobId, 'a.pdf', undefined, undefined);
        assert.equal(window.pages[0]?.truncated, true);
        assert.ok(!window.pages[0]?.content.includes('�'));
        assert.ok(Buffer.byteLength(window.pages[0]?.content ?? '') <= 1024);
    });

    it('records failures per document', async () => {
        harness = await createJobsHarness(
            fakeReader({
                fail: (name) =>
                    name === 'bad.pdf'
                        ? new DocumentError('unreadable', 'The file is damaged')
                        : name === 'bug.pdf'
                          ? new Error('unexpected')
                          : undefined,
            })
        );
        harness.runner.start();
        const job = await submit(['bad.pdf', 'bug.pdf', 'ok.pdf']);
        await until(finished(harness, job.jobId));
        const { state, status } = await harness.jobs.snapshot(job.jobId);
        assert.equal(status, 'completed');
        assert.deepEqual(
            state.documents.map((d) => [d.status, d.error?.code]),
            [
                ['failed', 'unreadable'],
                ['failed', 'internal'],
                ['succeeded', undefined],
            ]
        );
    });

    it('cancels a running job; documents already read stay', async () => {
        const reader = fakeReader({ delayMs: 60_000 });
        harness = await createJobsHarness(
            {
                read: (request) =>
                    request.name === 'fast.pdf' ? Promise.resolve(pagesOf('fast.pdf')) : reader.read(request),
            },
            { limits: { analysisConcurrency: 1 } }
        );
        harness.runner.start();
        const job = await submit(['fast.pdf', 'slow.pdf', 'never.pdf']);
        await until(async () => (await harness.jobs.snapshot(job.jobId)).state.documents[1]?.status === 'running');
        const snapshot = await harness.jobs.cancel(job.jobId, caller);
        assert.equal(snapshot.status, 'cancelled');
        assert.deepEqual(
            snapshot.state.documents.map((d) => d.status),
            ['succeeded', 'cancelled', 'cancelled']
        );
        assert.equal((await harness.jobs.readWindow(job.jobId, 'fast.pdf', undefined, undefined)).pages.length, 2);
    });

    it('takes jobs in turn, so a small job is not held back by a large one', async () => {
        const reader = fakeReader({ delayMs: 30 });
        harness = await createJobsHarness(reader, { limits: { analysisConcurrency: 1 } });
        const large = await submit(['l1.pdf', 'l2.pdf', 'l3.pdf', 'l4.pdf', 'l5.pdf']);
        const small = await submit(['s1.pdf']);
        harness.runner.start();
        await until(finished(harness, small.jobId));
        await until(finished(harness, large.jobId));
        assert.ok(reader.order.indexOf('s1.pdf') <= 2, reader.order.join(','));
    });

    it('fails what is open when the job reaches its maximum duration', async () => {
        harness = await createJobsHarness(fakeReader({ delayMs: 60_000 }), {
            limits: { maxJobDurationMs: 300, analysisConcurrency: 1 },
        });
        harness.runner.start();
        const job = await submit(['a.pdf', 'b.pdf']);
        await until(finished(harness, job.jobId), 15_000);
        const { state } = await harness.jobs.snapshot(job.jobId);
        assert.deepEqual(
            state.documents.map((d) => [d.status, d.error?.code]),
            [
                ['failed', 'timeout'],
                ['failed', 'timeout'],
            ]
        );
    });

    it('continues a job on another replica after a shutdown, keeping what succeeded', async () => {
        const first = fakeReader({ delayMs: 60_000 });
        harness = await createJobsHarness(
            { read: (request) => (request.name === 'a.pdf' ? Promise.resolve(pagesOf('a.pdf')) : first.read(request)) },
            { limits: { analysisConcurrency: 1 } }
        );
        harness.runner.start();
        const job = await submit(['a.pdf', 'b.pdf', 'c.pdf']);
        await until(async () => (await harness.jobs.snapshot(job.jobId)).state.documents[1]?.status === 'running');
        await harness.runner.shutdown();
        const stopped = await harness.jobs.snapshot(job.jobId);
        assert.deepEqual(
            stopped.state.documents.map((d) => d.status),
            ['succeeded', 'queued', 'queued']
        );

        const second = fakeReader();
        harness.replica(second).start();
        await until(finished(harness, job.jobId));
        assert.deepEqual(second.order, ['b.pdf', 'c.pdf']);
        assert.equal((await harness.jobs.snapshot(job.jobId)).status, 'completed');
    });

    it('leaves a job on the queue while its end is not written', async () => {
        harness = await createJobsHarness(fakeReader());
        const { store } = harness;
        const put = store.put.bind(store);
        let refused = false;
        store.put = async (path, body, contentType) => {
            if (!refused && path.endsWith('/state.json') && body.includes('"status": "completed"')) {
                refused = true;
                throw new Error('the store is not available');
            }
            await put(path, body, contentType);
        };
        harness.runner.start();
        const job = await submit(['a.pdf']);
        await until(async () => refused);
        await delay(100);
        assert.deepEqual(await listed(harness, paths.queue), [job.queueEntry]);
        // the lease lapses
        await store.delete(job.queueEntry);
        await store.put(job.queueEntry, job.jobId, 'text/plain');
        await until(finished(harness, job.jobId));
        await until(async () => (await listed(harness, paths.queue)).length === 0);
    });

    it('waits for a change and reports expired jobs; the sweep deletes them', async () => {
        harness = await createJobsHarness(fakeReader({ delayMs: 100 }), {
            retentionMs: 1500,
            limits: { maxJobDurationMs: 100 },
        });
        const job = await submit(['a.pdf']);
        harness.runner.start();
        const started = Date.now();
        const changed = await harness.jobs.wait(job.jobId, 5000);
        assert.ok(Date.now() - started < 4000);
        assert.notEqual(changed.state.updatedAt, job.createdAt);
        await until(finished(harness, job.jobId));
        await delay(1600);
        assert.equal((await harness.jobs.snapshot(job.jobId)).status, 'expired');
        await harness.jobs.sweep();
        await assert.rejects(harness.jobs.snapshot(job.jobId), isCode('not_found'));
        assert.deepEqual(await everything(harness), []);
    });
});
