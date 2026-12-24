import assert from 'node:assert/strict';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../../src/config/env.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import type { ReadResult } from '../../src/reading/types.ts';
import { createHttpApp } from '../../src/server/http.ts';
import { createMcpServer } from '../../src/tools/tools.ts';
import { createJobsHarness, type JobsHarness } from '../helpers/jobs.ts';
import { FakeLighttable } from '../helpers/lighttable.ts';
import { makePdf } from '../helpers/pdf.ts';

const PDF = makePdf(['page']);

const reader = {
    read: async (): Promise<ReadResult> => ({
        format: 'html',
        pages: [
            { number: 1, method: 'vision', content: '<p>One</p>' },
            { number: 2, method: 'layout', content: '<p>Two</p>' },
        ],
    }),
};

const text = (result: unknown): Record<string, unknown> => {
    const content = (result as { content: { type: string; text?: string }[] }).content;
    return JSON.parse(content.find((c) => c.type === 'text')?.text ?? '{}') as Record<string, unknown>;
};

/** Raw request, so the Host and Origin headers can be set like a DNS-rebinding page would send them. */
const status = (port: number, headers: Record<string, string>): Promise<number> =>
    new Promise((resolve, reject) => {
        request({ host: '127.0.0.1', port, path: '/healthz', headers }, (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
        })
            .on('error', reject)
            .end();
    });

const SERVICES = {
    LOUPE_DOCUMENT_INTELLIGENCE_ENDPOINT: 'http://127.0.0.1:9',
    LOUPE_OPENAI_ENDPOINT: 'http://127.0.0.1:9',
};

describe('http app and tools (without authorization on localhost)', () => {
    const lighttable = new FakeLighttable();
    let harness: JobsHarness;
    let server: Server;
    let port: number;
    let client: Client;

    const call = async (name: string, args: Record<string, unknown>) =>
        text(await client.callTool({ name, arguments: args }));

    const errorOf = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args });
        assert.equal(result.isError, true);
        return text(result).error as { code: string; message: string };
    };

    before(async () => {
        await lighttable.start();
        harness = await createJobsHarness(reader, { lighttable });
        harness.runner.start();
        const config = loadConfig({
            ...SERVICES,
            LOUPE_TRANSPORT: 'http',
            LOUPE_HOST: '127.0.0.1',
            LOUPE_PORT: '0',
            LOUPE_AUTH: 'none',
            LOUPE_STORE: 'filesystem',
            LOUPE_ARTIFACT_HOSTS: lighttable.url,
        });
        const app = createHttpApp(config, { config, jobs: harness.jobs, loggers: nullLoggers() });
        server = app.listen(0, '127.0.0.1');
        await new Promise((resolve) => server.once('listening', resolve));
        port = (server.address() as AddressInfo).port;
        client = new Client({ name: 'test', version: '1.0.0' });
        await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    });
    beforeEach(() => lighttable.reset());

    after(async () => {
        await client.close();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await harness.dispose();
        await lighttable.stop();
    });

    it('rejects DNS rebinding and cross-site requests', async () => {
        assert.equal(await status(port, { host: `127.0.0.1:${port}` }), 200);
        assert.equal(await status(port, { host: `rebind.example.com:${port}` }), 403);
        assert.equal(await status(port, { host: `127.0.0.1:${port}`, origin: 'https://evil.example.com' }), 403);
    });

    it('explains the way through artifacts and takes links only', async () => {
        assert.match(client.getInstructions() ?? '', new RegExp(`artifact service \\(${lighttable.url}\\)`));
        assert.doesNotMatch(client.getInstructions() ?? '', /path|directory/);
        const { tools } = await client.listTools();
        assert.deepEqual(tools.map((tool) => tool.name).sort(), [
            'cancel_job',
            'export_result',
            'get_job',
            'read_result',
            'submit',
        ]);
        const schema = (name: string) => tools.find((tool) => tool.name === name)?.inputSchema;
        assert.deepEqual(schema('submit')?.required, ['link', 'quality']);
        assert.deepEqual(Object.keys(schema('submit')?.properties ?? {}), [
            'link',
            'quality',
            'files',
            'language',
            'pages',
        ]);
        assert.deepEqual(schema('export_result')?.required, ['jobId', 'link']);
    });

    it('submits, reports, reads and exports a job end to end', async () => {
        const name = 'scans/Müller 01.pdf';
        const source = lighttable.readLink({ [name]: PDF });
        const submitted = await call('submit', { link: source.link, quality: 'accurate' });
        assert.deepEqual([submitted.status, submitted.documents], ['copying', 1]);
        const { jobId } = submitted;
        let job = await call('get_job', { jobId, wait: 10 });
        for (let i = 0; i < 20 && job.status !== 'completed'; i++) job = await call('get_job', { jobId, wait: 10 });
        assert.equal(job.status, 'completed');
        assert.deepEqual(job.source, { artifact: source.id, version: 3 });
        assert.equal('download' in job, false);
        assert.deepEqual(job.progress, { documents: 1, succeeded: 1, failed: 0, cancelled: 0, pages: 2, pagesDone: 2 });
        assert.deepEqual((job.documents as Record<string, unknown>[])[0], {
            name,
            status: 'succeeded',
            type: 'application/pdf',
            pages: 2,
            methods: { vision: 1, layout: 1 },
            bytes: 76,
        });

        const window = await call('read_result', { jobId, document: name, pageStart: 2 });
        assert.deepEqual(window.pages, [{ number: 2, method: 'layout', content: '<p>Two</p>' }]);

        const target = lighttable.uploadLink();
        const exported = await call('export_result', { jobId, link: target.link });
        const { files } = lighttable.uploaded(target);
        assert.deepEqual(exported, {
            id: target.id,
            title: 'Post in November',
            version: 3,
            address: `https://lighttable.example.com/a/${target.id}`,
            files: 2,
            bytes: 76 + (files.get('manifest.json')?.length ?? 0),
            documents: { total: 1, exported: 1 },
        });
        assert.equal(
            files.get(`documents/${name}.html`)?.toString(),
            '<page number="1">\n<p>One</p>\n</page>\n\n<page number="2">\n<p>Two</p>\n</page>\n\n'
        );

        const cancelled = await call('cancel_job', { jobId });
        assert.equal(cancelled.status, 'completed');
    });

    it('says why a job failed whose documents could not be copied', async () => {
        lighttable.intercept = ({ path }) =>
            path.startsWith('files/') ? { status: 403, message: 'The right is gone.' } : undefined;
        const { link } = lighttable.readLink({ 'a.pdf': PDF });
        const { jobId } = await call('submit', { link, quality: 'fast' });
        let job = await call('get_job', { jobId });
        for (let i = 0; i < 20 && job.status !== 'failed'; i++) job = await call('get_job', { jobId, wait: 1 });
        assert.deepEqual(job.error, {
            code: 'forbidden',
            message: 'The artifact service refused the request (HTTP 403): The right is gone.',
        });
    });

    it('reports tool errors with stable codes', async () => {
        assert.equal((await errorOf('get_job', { jobId: 'j_unknown' })).code, 'not_found');
        const secret = 'https://evil.example.com/l/S3cret';
        for (const [tool, args] of [
            ['submit', { link: secret, quality: 'fast' }],
            ['submit', { link: `${lighttable.url}/l/`, quality: 'fast' }],
        ] as const) {
            const error = await errorOf(tool, args);
            assert.equal(error.code, 'invalid_argument');
            assert.doesNotMatch(error.message, /S3cret/);
        }
        const expired = await errorOf('submit', { link: `${lighttable.url}/l/0123`, quality: 'fast' });
        assert.deepEqual([expired.code, /has expired/.test(expired.message)], ['not_found', true]);
        // a path of the server is no input of a deployment
        for (const args of [
            { path: '/etc/passwd', quality: 'fast' },
            { link: secret, quality: 'best' },
        ]) {
            const refused = await client.callTool({ name: 'submit', arguments: args });
            assert.equal(refused.isError, true);
            assert.doesNotMatch(JSON.stringify(refused), /S3cret/);
        }
    });

    it('serves nothing but the MCP endpoint and the health check', async () => {
        for (const path of ['/u/x/a.pdf', '/r/x/manifest.json', '/'])
            assert.equal((await fetch(`http://127.0.0.1:${port}${path}`)).status, 404);
    });
});

describe('tools in stdio mode', () => {
    const connect = async (harness: JobsHarness, env: Record<string, string> = {}): Promise<Client> => {
        const config = loadConfig({ ...SERVICES, ...env });
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        await createMcpServer({ config, jobs: harness.jobs, loggers: nullLoggers() }).connect(serverSide);
        const client = new Client({ name: 'test', version: '1.0.0' });
        await client.connect(clientSide);
        return client;
    };

    it('takes paths, and links as well once artifact services are configured', async () => {
        const harness = await createJobsHarness(reader);
        try {
            const local = await connect(harness);
            const both = await connect(harness, { LOUPE_ARTIFACT_HOSTS: 'https://lighttable.example.com' });
            const inputs = async (client: Client, name: string) => {
                const schema = (await client.listTools()).tools.find((tool) => tool.name === name)?.inputSchema;
                return [Object.keys(schema?.properties ?? {}).slice(0, 3), schema?.required];
            };
            assert.deepEqual(await inputs(local, 'submit'), [
                ['path', 'quality', 'files'],
                ['path', 'quality'],
            ]);
            assert.deepEqual(await inputs(local, 'export_result'), [
                ['jobId', 'directory'],
                ['jobId', 'directory'],
            ]);
            assert.deepEqual(await inputs(both, 'submit'), [['link', 'path', 'quality'], ['quality']]);
            assert.deepEqual(await inputs(both, 'export_result'), [['jobId', 'link', 'directory'], ['jobId']]);
            assert.doesNotMatch(local.getInstructions() ?? '', /link|artifact/);
            assert.match(both.getInstructions() ?? '', /submit takes a path and export_result a directory/);

            const link = 'https://lighttable.example.com/l/Tok3n';
            for (const args of [{}, { link, path: '/tmp' }]) {
                const refused = await both.callTool({ name: 'submit', arguments: { ...args, quality: 'fast' } });
                assert.match(JSON.stringify(refused), /Pass either link or path/);
            }
            const path = await harness.directory(['a.pdf']);
            const { jobId } = text(await both.callTool({ name: 'submit', arguments: { path, quality: 'fast' } }));
            assert.match(String(jobId), /^j_/);
            await both.close();
            await local.close();
        } finally {
            await harness.dispose();
        }
    });
});
