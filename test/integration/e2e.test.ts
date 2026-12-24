import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { type CryptoKey, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { type Azurite, startAzurite } from '../helpers/azurite.ts';
import { FakeLighttable, type TestLink } from '../helpers/lighttable.ts';
import { MockServices } from '../helpers/mock-services.ts';
import { makePdf } from '../helpers/pdf.ts';

const TENANT = '11111111-2222-3333-4444-555555555555';
const APP_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const freePort = (): Promise<number> =>
    new Promise((resolve) => {
        const server = createServer();
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address() as AddressInfo;
            server.close(() => resolve(port));
        });
    });

const text = (result: unknown): Record<string, unknown> => {
    const content = (result as { content: { type: string; text?: string }[] }).content;
    return JSON.parse(content.find((c) => c.type === 'text')?.text ?? '{}') as Record<string, unknown>;
};

describe('end to end (two http replicas on Azurite, Entra auth, artifacts; stdio)', () => {
    let azurite: Azurite;
    let mock: MockServices;
    const lighttable = new FakeLighttable();
    let jwks: Server;
    let privateKey: CryptoKey;
    let dir: string;
    let storeEnv: Record<string, string>;
    const replicas: { process: ChildProcess; base: string }[] = [];

    const mint = (claims: Record<string, unknown> = {}): Promise<string> =>
        new SignJWT({
            scp: 'Loupe.Access',
            roles: ['Loupe.User'],
            tid: TENANT,
            oid: 'user-1',
            preferred_username: 'ada@example.com',
            ver: '2.0',
            ...claims,
        })
            .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
            .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
            .setAudience(APP_ID)
            .setIssuedAt()
            .setExpirationTime('10m')
            .sign(privateKey);

    const connect = async (base: string): Promise<Client> => {
        const client = new Client({ name: 'e2e', version: '1.0.0' });
        await client.connect(
            new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
                requestInit: { headers: { Authorization: `Bearer ${await mint()}` } },
            })
        );
        return client;
    };

    /** The link as an agent gets it: with the public address, which only the setting leads to the stand-in. */
    const publicLink = ({ token }: TestLink): string => `https://lighttable.example.com/l/${token}`;

    /** Asks for the job until the check holds, at most 60 times. */
    const waitFor = async (client: Client, jobId: unknown, check: (job: Record<string, unknown>) => boolean) => {
        let job: Record<string, unknown> = {};
        for (let i = 0; i < 60; i++) {
            job = text(await client.callTool({ name: 'get_job', arguments: { jobId, wait: 2 } }));
            if (check(job)) return job;
        }
        assert.fail(`the job is still ${job.status}`);
    };
    const completed = (job: Record<string, unknown>) => job.status === 'completed';

    const startReplica = async (name: string): Promise<{ process: ChildProcess; base: string }> => {
        const port = await freePort();
        const base = `http://127.0.0.1:${port}`;
        const child = spawn(process.execPath, ['src/index.ts'], {
            env: {
                PATH: process.env.PATH,
                ...storeEnv,
                LOUPE_TRANSPORT: 'http',
                LOUPE_HOST: '127.0.0.1',
                LOUPE_PORT: String(port),
                LOUPE_PUBLIC_URL: base,
                LOUPE_AUTH_TENANT_ID: TENANT,
                LOUPE_AUTH_CLIENT_ID: APP_ID,
                LOUPE_AUTH_JWKS_URI: `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/keys`,
                LOUPE_ARTIFACT_HOSTS: `https://lighttable.example.com=${lighttable.url}`,
                LOUPE_DOCUMENT_INTELLIGENCE_ENDPOINT: mock.url,
                LOUPE_DOCUMENT_INTELLIGENCE_KEY: 'di-key',
                LOUPE_OPENAI_ENDPOINT: mock.url,
                LOUPE_OPENAI_KEY: 'openai-key',
                LOUPE_ANALYSIS_CONCURRENCY: '1',
                LOUPE_AUDIT_LOG: join(dir, `audit-${name}.log`),
                LOUPE_LOG_LEVEL: 'warn',
            },
            stdio: ['ignore', 'inherit', 'inherit'],
        });
        for (let i = 0; i < 100; i++) {
            const ok = await fetch(`${base}/healthz`).then(
                (r) => r.ok,
                () => false
            );
            if (ok) break;
            await delay(200);
        }
        const replica = { process: child, base };
        replicas.push(replica);
        return replica;
    };

    before(async () => {
        azurite = await startAzurite();
        mock = new MockServices();
        await mock.start();
        await lighttable.start();
        const keys = await generateKeyPair('RS256', { extractable: true });
        privateKey = keys.privateKey;
        const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
        jwks = createServer((_req, res) => res.end(JSON.stringify({ keys: [jwk] })));
        await new Promise<void>((resolve) => jwks.listen(0, '127.0.0.1', resolve));
        dir = await mkdtemp(join(tmpdir(), 'loupe-e2e-'));
        storeEnv = {
            LOUPE_STORE: 'azureblob',
            LOUPE_STORE_CONNECTION_STRING: azurite.connectionString,
            LOUPE_STORE_CONTAINER: await azurite.createContainer(),
        };
    });

    after(async () => {
        for (const replica of replicas) replica.process.kill('SIGKILL');
        jwks?.close();
        await mock?.stop();
        await lighttable.stop();
        await azurite?.container.stop();
        await rm(dir, { recursive: true, force: true });
    });

    it('publishes resource metadata and refuses callers without token or role', async () => {
        const { base } = await startReplica('a');
        const metadata = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<
            string,
            unknown
        >;
        assert.deepEqual(metadata.scopes_supported, [`${base}/mcp/Loupe.Access`]);
        const unauthenticated = await fetch(`${base}/mcp`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
        });
        assert.equal(unauthenticated.status, 401);
        const noRole = await fetch(`${base}/mcp`, {
            method: 'POST',
            headers: { authorization: `Bearer ${await mint({ roles: [] })}`, 'content-type': 'application/json' },
            body: '{}',
        });
        assert.equal(noRole.status, 403);
    });

    it('lets an application in by its app role, and takes no other token without a scope', async () => {
        const [a] = replicas;
        assert.ok(a);
        const status = async (claims: Record<string, unknown>): Promise<number> => {
            const response = await fetch(`${a.base}/mcp`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${await mint({ scp: undefined, preferred_username: undefined, ...claims })}`,
                    'content-type': 'application/json',
                    accept: 'application/json, text/event-stream',
                },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
            });
            await response.body?.cancel();
            return response.status;
        };
        const application = { oid: 'app-1', sub: 'app-1', azp: 'client-1' };
        assert.equal(await status(application), 200);
        assert.equal(await status({ ...application, idtyp: 'app' }), 200);
        assert.equal(await status({ ...application, roles: undefined }), 403);
        assert.equal(await status({ ...application, idtyp: 'user' }), 403);
        // a user's ID token has the same audience and roles
        assert.equal(await status({ sub: 'pairwise-1', name: 'Ada' }), 403);
        assert.equal(await status({ ...application, sub: 'pairwise-1' }), 403);
        assert.equal(await status({ ...application, scp: 'Other.Scope' }), 403);
    });

    it('reads an artifact at both levels and exports the results into another', async () => {
        const [a] = replicas;
        assert.ok(a);
        const client = await connect(a.base);
        const name = 'scans/Vertrag Müller.pdf';
        const source = lighttable.readLink({ [name]: makePdf(['One', 'Two']), 'notes.txt': 'plain text' });
        const targets: TestLink[] = [];
        for (const quality of ['fast', 'accurate']) {
            mock.reset();
            const { jobId } = text(
                await client.callTool({ name: 'submit', arguments: { link: publicLink(source), quality } })
            );
            const job = await waitFor(client, jobId, completed);
            const [document, notes] = job.documents as { methods?: Record<string, number>; error?: { code: string } }[];
            assert.deepEqual(document?.methods, quality === 'fast' ? { layout: 2 } : { vision: 2 });
            assert.equal(notes?.error?.code, 'unsupported_type');
            const window = text(await client.callTool({ name: 'read_result', arguments: { jobId, document: name } }));
            assert.equal((window.pages as unknown[]).length, 2);

            const target = lighttable.uploadLink();
            targets.push(target);
            const exported = text(
                await client.callTool({ name: 'export_result', arguments: { jobId, link: publicLink(target) } })
            );
            assert.deepEqual([exported.id, exported.files], [target.id, 2]);
            const { files, complete } = lighttable.uploaded(target);
            assert.ok(complete);
            const result = files.get(`documents/${name}.${quality === 'fast' ? 'md' : 'html'}`)?.toString() ?? '';
            assert.match(result, quality === 'fast' ? /OCR text of page 2/ : /Vision page 2/);
        }
        await client.close();
        const audit = await readFile(join(dir, 'audit-a.log'), 'utf8');
        assert.match(audit, /"event":"document copied"/);
        assert.match(audit, new RegExp(`"tool":"export_result".*"artifact":"${targets[0]?.id}"`));
        assert.doesNotMatch(audit, /Vision page|OCR text/);
        for (const { token } of [source, ...targets]) assert.ok(!audit.includes(token));
    });

    it('refuses the wrong kind of link, and keeps results apart whose names collide', async () => {
        const [a] = replicas;
        assert.ok(a);
        mock.reset();
        const client = await connect(a.base);
        const call = async (name: string, args: Record<string, unknown>) =>
            text(await client.callTool({ name, arguments: args }));
        const source = lighttable.readLink({
            'report.pdf': makePdf(['One']),
            'report.pdf.md/page.pdf': makePdf(['Two']),
        });
        const target = lighttable.uploadLink();
        const refusal = (answer: Record<string, unknown>) => answer.error as { code: string; message: string };

        const submitted = refusal(await call('submit', { link: publicLink(target), quality: 'fast' }));
        assert.equal(submitted.code, 'invalid_argument');
        assert.match(submitted.message, /needs a read link/);
        const { jobId } = await call('submit', { link: publicLink(source), quality: 'fast' });
        await waitFor(client, jobId, completed);
        const exported = refusal(await call('export_result', { jobId, link: publicLink(source) }));
        assert.equal(exported.code, 'invalid_argument');
        assert.match(exported.message, /needs an upload link/);

        await call('export_result', { jobId, link: publicLink(target) });
        const { files, complete } = lighttable.uploaded(target);
        assert.ok(complete);
        assert.deepEqual([...files.keys()].sort(), [
            'documents-by-number/1.md',
            'documents/report.pdf.md/page.pdf.md',
            'manifest.json',
        ]);
        // a completed upload link is still none to read from
        const again = refusal(await call('submit', { link: publicLink(target), quality: 'fast' }));
        assert.match(again.message, /needs a read link/);
        await client.close();
    });

    it('continues a job on another replica after one is killed', { timeout: 180_000 }, async () => {
        const [a] = replicas;
        assert.ok(a);
        const b = await startReplica('b');
        mock.reset();
        mock.behavior.visionDelayMs = 1500;
        const client = await connect(a.base);
        const source = lighttable.readLink({
            '1.pdf': makePdf(['1']),
            '2.pdf': makePdf(['2']),
            '3.pdf': makePdf(['3']),
        });
        // replica b must not take the job first: it is stopped until a holds the lease
        b.process.kill('SIGSTOP');
        const { jobId } = text(
            await client.callTool({ name: 'submit', arguments: { link: publicLink(source), quality: 'accurate' } })
        );
        const running = await waitFor(client, jobId, (job) => (job.progress as { succeeded: number }).succeeded >= 1);
        assert.equal(running.status, 'running');

        // a second job is still copying when the replica dies
        lighttable.intercept = async ({ path }) => {
            if (path === 'files/slow.pdf') await delay(120_000, undefined, { ref: false });
            return undefined;
        };
        const slow = lighttable.readLink({ 'slow.pdf': makePdf(['slow']) });
        const copying = text(
            await client.callTool({ name: 'submit', arguments: { link: publicLink(slow), quality: 'fast' } })
        );
        a.process.kill('SIGKILL');
        b.process.kill('SIGCONT');

        const other = await connect(b.base);
        const job = await waitFor(other, jobId, completed);
        assert.equal((job.progress as { succeeded: number }).succeeded, 3);
        const lost = await waitFor(other, copying.jobId, (answer) => answer.status === 'failed');
        assert.equal((lost.error as { code: string }).code, 'interrupted');
        lighttable.reset();
        await other.close();
    });

    it('runs in stdio mode with a local store, reading and writing local files', async () => {
        const client = new Client({ name: 'stdio', version: '1.0.0' });
        await client.connect(
            new StdioClientTransport({
                command: process.execPath,
                args: ['src/index.ts'],
                env: {
                    PATH: process.env.PATH ?? '',
                    LOUPE_STORE_DIR: join(dir, 'stdio'),
                    LOUPE_DOCUMENT_INTELLIGENCE_ENDPOINT: mock.url,
                    LOUPE_DOCUMENT_INTELLIGENCE_KEY: 'k',
                    LOUPE_OPENAI_ENDPOINT: mock.url,
                    LOUPE_OPENAI_KEY: 'k',
                    LOUPE_LOG_LEVEL: 'warn',
                },
                stderr: 'ignore',
            })
        );
        mock.reset();
        const documents = join(dir, 'documents');
        await mkdir(join(documents, 'scans'), { recursive: true });
        await writeFile(join(documents, 'scans/a.pdf'), makePdf(['x']));
        const { jobId } = text(
            await client.callTool({ name: 'submit', arguments: { path: documents, quality: 'fast' } })
        );
        await waitFor(client, jobId, completed);
        const directory = join(dir, 'results');
        const exported = text(await client.callTool({ name: 'export_result', arguments: { jobId, directory } }));
        assert.equal(exported.directory, directory);
        assert.match(await readFile(join(directory, 'documents/scans/a.pdf.md'), 'utf8'), /OCR text of page 1/);
        await client.close();
    });
});
