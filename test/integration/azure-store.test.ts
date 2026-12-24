import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { writeChecked } from '../../src/artifacts/content.ts';
import type { ReadRequest, ReadResult } from '../../src/reading/types.ts';
import { AzureBlobStore } from '../../src/store/azureblob.ts';
import { type Azurite, startAzurite } from '../helpers/azurite.ts';
import { createJobsHarness } from '../helpers/jobs.ts';

const collect = async (iterable: AsyncIterable<{ path: string }>): Promise<string[]> => {
    const out: string[] = [];
    for await (const item of iterable) out.push(item.path);
    return out;
};

describe('azure blob store', () => {
    let azurite: Azurite;
    let store: AzureBlobStore;

    before(async () => {
        azurite = await startAzurite();
        store = new AzureBlobStore({
            connectionString: azurite.connectionString,
            container: await azurite.createContainer(),
        });
    });
    after(() => azurite.container.stop());

    it('writes, reads, ranges, lists and deletes', async () => {
        await store.put('a/1.json', '{"x":1}', 'application/json');
        await store.put('a/b/2.txt', 'hello world', 'text/plain');
        await store.put('c/3.txt', 'other', 'text/plain');
        const listed: { path: string; size: number }[] = [];
        for await (const item of store.list('a/')) listed.push(item);
        assert.deepEqual(listed, [
            { path: 'a/1.json', size: 7 },
            { path: 'a/b/2.txt', size: 11 },
        ]);
        assert.equal((await store.get('a/1.json'))?.toString(), '{"x":1}');
        assert.equal((await store.getRange('a/b/2.txt', 6, 5)).toString(), 'world');
        assert.equal((await store.head('a/b/2.txt'))?.size, 11);
        assert.equal(await store.get('missing'), undefined);
        assert.deepEqual(await collect(store.list('a/')), ['a/1.json', 'a/b/2.txt']);
        await store.deletePrefix('a/');
        assert.deepEqual(await collect(store.list('a/')), []);
        await store.delete('missing');
    });

    it('replaces only the version it is told', async () => {
        await store.put('state', 'one', 'text/plain');
        const etag = (await store.head('state'))?.etag ?? '';
        const next = await store.replace('state', 'two', 'text/plain', etag);
        assert.equal(next, (await store.head('state'))?.etag);
        assert.equal(await store.replace('state', 'late', 'text/plain', etag), undefined);
        assert.equal((await store.get('state'))?.toString(), 'two');
        assert.equal(await store.replace('missing', 'x', 'text/plain', etag), undefined);
    });

    it('streams objects, and nothing when the body fails', async () => {
        await store.putStream('stream', Readable.from([Buffer.alloc(5_000_000), Buffer.from('end')]), 'x');
        assert.equal((await store.head('stream'))?.size, 5_000_003);
        assert.equal((await store.getRange('stream', 5_000_000, 3)).toString(), 'end');

        const failing = new Readable({
            read() {
                this.push(Buffer.alloc(5_000_000));
                this.destroy(new Error('the source went away'));
            },
        });
        await assert.rejects(store.putStream('broken', failing, 'x'), /the source went away/);
        assert.equal(await store.head('broken'), undefined);
    });

    it('commits only what arrives as it was announced', async () => {
        const expected = { size: 5_000_000, mismatch: 'not what was announced' };
        const write = (body: Readable) => store.putStream('checked', body, 'x');
        for (const size of [4_999_999, 5_000_001]) {
            const body = Readable.from([Buffer.alloc(size)]);
            await assert.rejects(writeChecked(body, expected, write), /not what was announced/);
        }
        const wrong = { ...expected, sha256: '0'.repeat(64) };
        await assert.rejects(writeChecked(Readable.from([Buffer.alloc(5_000_000)]), wrong, write), /announced/);
        assert.equal(await store.head('checked'), undefined);
        const sha256 = await writeChecked(Readable.from([Buffer.alloc(5_000_000)]), expected, write);
        assert.match(sha256, /^[0-9a-f]{64}$/);
        assert.equal((await store.head('checked'))?.size, 5_000_000);
    });

    it('reads an object as one version while it is overwritten', async () => {
        const versions = ['short', 'long'.repeat(5000)];
        let writing = true;
        await store.put('jobs/j_x/state.json', 'short', 'application/json');
        const writer = (async () => {
            for (let i = 0; writing; i++) {
                await store.put('jobs/j_x/state.json', versions[i % 2] ?? '', 'application/json');
            }
        })();
        try {
            for (let i = 0; i < 300; i++) {
                const body = (await store.get('jobs/j_x/state.json'))?.toString('utf8') ?? '';
                assert.ok(versions.includes(body), `read ${body.length} bytes of no version`);
            }
        } finally {
            writing = false;
            await writer;
        }
    });

    it('stops a read that stalls, before or within its body, when it is aborted', async () => {
        for (const sendsHeaders of [false, true]) {
            const stalling = createServer((_req, res) => {
                if (sendsHeaders) res.writeHead(200, { 'content-length': '10', etag: '"1"' }).write('start');
            });
            await new Promise<void>((resolve) => stalling.listen(0, '127.0.0.1', resolve));
            const { port } = stalling.address() as AddressInfo;
            const connectionString = azurite.connectionString.replace(
                /BlobEndpoint=http:\/\/[^/]+/,
                `BlobEndpoint=http://127.0.0.1:${port}`
            );
            try {
                const started = Date.now();
                const stalled = new AzureBlobStore({ connectionString, container: 'store' });
                await assert.rejects(stalled.get('a', AbortSignal.timeout(500)), { name: 'AbortError' });
                assert.ok(Date.now() - started < 3000);
            } finally {
                stalling.closeAllConnections();
                stalling.close();
            }
        }
    });

    it('leases objects to one holder at a time', async () => {
        await store.put('queue/1-j_x', 'j_x', 'text/plain');
        const lease = await store.acquireLease('queue/1-j_x', 15);
        assert.ok(lease);
        assert.equal(await store.acquireLease('queue/1-j_x', 15), undefined);
        assert.equal(await store.renewLease('queue/1-j_x', lease), true);
        assert.equal(await store.renewLease('queue/1-j_x', '00000000-0000-0000-0000-000000000000'), false);
        await store.releaseLease('queue/1-j_x', lease);
        const second = await store.acquireLease('queue/1-j_x', 15);
        assert.ok(second);
        await assert.rejects(store.delete('queue/1-j_x'));
        await store.deleteLeased('queue/1-j_x', second);
        assert.equal(await store.head('queue/1-j_x'), undefined);
        assert.equal(await store.acquireLease('queue/1-j_x', 15), undefined);
    });

    it('runs a job across two replicas sharing the store', async () => {
        const slow = {
            read: async (request: ReadRequest): Promise<ReadResult> => {
                if (request.name !== 'a.pdf') await delay(60_000, undefined, { signal: request.signal });
                return { format: 'markdown', pages: [{ number: 1, method: 'layout', content: request.name }] };
            },
        };
        const shared = new AzureBlobStore({
            connectionString: azurite.connectionString,
            container: await azurite.createContainer(),
        });
        const harness = await createJobsHarness(slow, { store: shared, limits: { analysisConcurrency: 1 } });
        try {
            const job = await harness.submit({ path: await harness.directory(['a.pdf', 'b.pdf', 'c.pdf']) });

            const first = harness.runner;
            first.start();
            // a started document shows as running with the next state write, at most 5 s later
            for (
                let i = 0;
                i < 300 && (await harness.jobs.snapshot(job.jobId)).state.documents[1]?.status !== 'running';
                i++
            ) {
                await delay(50);
            }
            // the second replica polls too, but the lease keeps the job with the first one
            const second = harness.replica({
                read: async (request) => ({
                    format: 'markdown',
                    pages: [{ number: 1, method: 'layout', content: `second ${request.name}` }],
                }),
            });
            second.start();
            await delay(500);
            assert.deepEqual(
                (await harness.jobs.snapshot(job.jobId)).state.documents.map((d) => d.status),
                ['succeeded', 'running', 'queued']
            );
            await first.shutdown();
            for (let i = 0; i < 200 && (await harness.jobs.snapshot(job.jobId)).status !== 'completed'; i++)
                await delay(50);
            const done = await harness.jobs.snapshot(job.jobId);
            assert.equal(done.status, 'completed');
            const window = await harness.jobs.readWindow(job.jobId, 'b.pdf', undefined, undefined);
            assert.equal(window.pages[0]?.content, 'second b.pdf');
            assert.equal(
                (await harness.jobs.readWindow(job.jobId, 'a.pdf', undefined, undefined)).pages[0]?.content,
                'a.pdf'
            );
            assert.deepEqual(await collect(shared.list('queue/')), []);
        } finally {
            await harness.dispose();
        }
    });
});
