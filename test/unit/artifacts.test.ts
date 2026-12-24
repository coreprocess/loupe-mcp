import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Artifacts } from '../../src/artifacts/artifacts.ts';
import { ArtifactClient } from '../../src/artifacts/client.ts';
import { parseArtifactHosts, resolveLink } from '../../src/artifacts/hosts.ts';
import { plainText } from '../../src/artifacts/http.ts';
import { openLocal, writeLocal } from '../../src/artifacts/local.ts';
import { encodePath, isArtifactPath } from '../../src/artifacts/paths.ts';
import type { FileSource, OutputFile } from '../../src/artifacts/types.ts';
import { type ErrorCode, LoupeError } from '../../src/core/errors.ts';
import { FakeLighttable, type TestLink } from '../helpers/lighttable.ts';

const fails = (code: ErrorCode, message: RegExp) => (error: unknown) => {
    assert.ok(error instanceof LoupeError, String(error));
    assert.equal(error.code, code, error.message);
    assert.match(error.message, message);
    return true;
};

const never = () => new AbortController().signal;

const output = (path: string, text: string): OutputFile => {
    const data = Buffer.from(text);
    const sha256 = createHash('sha256').update(data).digest('hex');
    return { path, size: data.length, sha256, read: async () => data };
};

/** A destination that keeps what a complete stream delivered. */
const collector = () => {
    const committed: string[] = [];
    let calls = 0;
    return {
        committed,
        calls: () => calls,
        write: async (body: Readable): Promise<void> => {
            calls++;
            const chunks: Buffer[] = [];
            for await (const chunk of body) chunks.push(Buffer.from(chunk));
            committed.push(Buffer.concat(chunks).toString());
        },
    };
};

const copyFirst = (source: FileSource, write: (body: Readable) => Promise<void>, signal = never()) => {
    const [file] = source.files;
    assert.ok(file);
    return source.copy(file, write, signal);
};

describe('artifact hosts', () => {
    it('parses public and internal addresses', () => {
        assert.deepEqual(
            parseArtifactHosts(
                'https://Lighttable.example.com/, https://files.example.com:8443=http://files.internal:8080,http://localhost:3000'
            ),
            [
                { origin: 'https://lighttable.example.com', address: 'https://lighttable.example.com' },
                { origin: 'https://files.example.com:8443', address: 'http://files.internal:8080' },
                { origin: 'http://localhost:3000', address: 'http://localhost:3000' },
            ]
        );
    });

    it('refuses everything else', () => {
        for (const raw of [
            'lighttable.example.com',
            'http://lighttable.example.com',
            'http://localhost.example.com',
            'ftp://lighttable.example.com',
            'https://user:secret@lighttable.example.com',
            'https://lighttable.example.com/l',
            'https://lighttable.example.com?x',
            'https://lighttable.example.com#x',
            'https://lighttable.example.com=',
            'https://lighttable.example.com=files.internal',
            'https://lighttable.example.com=http://a.internal=http://b.internal',
            'https://lighttable.example.com,',
            'https://lighttable.example.com,https://lighttable.example.com=http://other.internal',
        ]) {
            assert.throws(() => parseArtifactHosts(raw), Error, raw);
        }
    });
});

describe('links', () => {
    const hosts = parseArtifactHosts('https://lighttable.example.com=http://lighttable.internal:8080');

    it('resolves a link to the internal address', () => {
        const expected = { base: 'http://lighttable.internal:8080/l/Tok3n', token: 'Tok3n' };
        assert.deepEqual(resolveLink(hosts, 'https://lighttable.example.com/l/Tok3n'), expected);
        assert.deepEqual(resolveLink(hosts, ' https://lighttable.example.com:443/l/Tok3n/\n'), expected);
    });

    it('refuses other hosts and anything that is no link, without repeating it', () => {
        for (const link of [
            'https://evil.example.com/l/Tok3n',
            'http://lighttable.example.com/l/Tok3n',
            'https://lighttable.example.com:8443/l/Tok3n',
            'http://lighttable.internal:8080/l/Tok3n',
            'https://lighttable.example.com.evil.example.com/l/Tok3n',
            'https://lighttable.example.com@evil.example.com/l/Tok3n',
            'https://user@lighttable.example.com/l/Tok3n',
            'https://lighttable.example.com/l/Tok3n?x=1',
            'https://lighttable.example.com/l/Tok3n#x',
            'https://lighttable.example.com/l/Tok3n/files/a',
            'https://lighttable.example.com/l/Tok3n//',
            'https://lighttable.example.com/x/../l/Tok3n',
            'https://lighttable.example.com/l/Tok3n%2F..',
            'https://lighttable.example.com\\@evil.example.com/l/Tok3n',
            'https://lighttable.example.com/a/Tok3n',
            'Tok3n',
            '',
        ]) {
            assert.throws(
                () => resolveLink(hosts, link),
                (error: unknown) => fails('invalid_argument', /expected https:/)(error) && !/Tok3n/.test(String(error)),
                link
            );
        }
    });
});

describe('artifact paths', () => {
    it('takes relative paths with folders', () => {
        for (const path of ['a.pdf', 'scans/März 2026/a b.pdf', '..a/b..', 'x'.repeat(255)])
            assert.ok(isArtifactPath(path));
        assert.equal(encodePath('scans/März #1?.pdf'), 'scans/M%C3%A4rz%20%231%3F.pdf');
    });

    it('refuses paths that could leave their place', () => {
        for (const path of [
            '',
            '/a',
            'a/',
            'a//b',
            '.',
            '../a',
            'a/../b',
            'a/./b',
            'a\\b',
            'a\nb',
            'a\u0000',
            '\ud800',
            'x'.repeat(256),
            'x/'.repeat(600).concat('x'),
        ]) {
            assert.ok(!isArtifactPath(path), JSON.stringify(path));
        }
    });
});

describe('artifact client', () => {
    const lighttable = new FakeLighttable();
    let client: ArtifactClient;

    before(async () => {
        await lighttable.start();
        client = new ArtifactClient(parseArtifactHosts(lighttable.url));
    });
    beforeEach(() => lighttable.reset());
    after(() => lighttable.stop());

    const open = (link: TestLink) => client.open(link.link, never());

    it('lists and copies files, also those in folders', async () => {
        const link = lighttable.readLink({ 'scans/März #1.pdf': 'content', empty: '' });
        const source = await open(link);
        assert.deepEqual(source.origin, { artifact: link.id, version: 3 });
        assert.deepEqual(source.files, [
            { path: 'scans/März #1.pdf', size: 7 },
            { path: 'empty', size: 0 },
        ]);
        const target = collector();
        for (const file of source.files) await source.copy(file, target.write, never());
        assert.deepEqual(target.committed, ['content', '']);
        assert.equal(await copyFirst(source, target.write), createHash('sha256').update('content').digest('hex'));
    });

    it('passes on why the service refuses, and does not ask again', async () => {
        for (const [status, code] of [
            [400, 'invalid_argument'],
            [403, 'forbidden'],
            [404, 'not_found'],
            [409, 'conflict'],
            [413, 'too_large'],
        ] as const) {
            lighttable.reset();
            const link = lighttable.readLink({ 'a.pdf': 'x' });
            lighttable.intercept = () => ({ status, message: `No:\n  ${link.token}\u0007 lost the right.` });
            await assert.rejects(open(link), (error: unknown) => {
                fails(code, new RegExp(`HTTP ${status}\\): No: … lost the right\\.`))(error);
                assert.ok(!String(error).includes(link.token));
                return true;
            });
            assert.equal(lighttable.requests.length, 1);
        }
        const unknown = { ...lighttable.readLink({}), link: `${lighttable.url}/l/0123456789` };
        lighttable.reset();
        await assert.rejects(open(unknown), fails('not_found', /unknown or has expired/));
    });

    it('follows no redirect', async () => {
        let reached = false;
        const other = new FakeLighttable();
        await other.start();
        other.intercept = () => {
            reached = true;
            return undefined;
        };
        try {
            const link = lighttable.readLink({ 'a.pdf': 'x' });
            const elsewhere = other.readLink({ 'a.pdf': 'y' });
            for (const status of [301, 302, 303, 307, 308]) {
                lighttable.intercept = () => ({ status, headers: { location: `${elsewhere.link}/manifest.json` } });
                await assert.rejects(open(link), fails('invalid_response', /redirect/));
            }
            assert.equal(reached, false);
        } finally {
            await other.stop();
        }
    });

    it('tries again after 429, 5xx and broken connections', async () => {
        const link = lighttable.readLink({ 'a.pdf': 'the whole content' });
        lighttable.intercept = ({ path, count }) => {
            if (path === 'manifest.json') {
                if (count === 1) return { status: 503, headers: { 'retry-after': '1' } };
                if (count === 2) return { status: 429, headers: { 'retry-after': '1' } };
                return undefined;
            }
            if (count === 1) return 'drop';
            return count === 2 ? 'cut' : undefined;
        };
        const source = await open(link);
        const target = collector();
        await copyFirst(source, target.write);
        assert.equal(target.calls(), 2);
        assert.deepEqual(target.committed, ['the whole content']);
        assert.equal(lighttable.requests.length, 6);
    });

    it('gives up after four attempts', async () => {
        lighttable.intercept = () => ({ status: 503, message: 'Down for maintenance.' });
        await assert.rejects(
            open(lighttable.readLink({})),
            fails('unavailable', /not available: Down for maintenance\. \(HTTP 503\)/)
        );
        assert.equal(lighttable.requests.length, 4);
    });

    it('names no address when the service cannot be reached', async () => {
        const nobody = new FakeLighttable();
        await nobody.start();
        const { link, token } = nobody.readLink({});
        await nobody.stop();
        await assert.rejects(new ArtifactClient(parseArtifactHosts(nobody.url)).open(link, never()), (error) => {
            fails('unavailable', /connection failed \(ECONNREFUSED\)/)(error);
            assert.ok(!String(error).includes(token) && !String(error).includes('127.0.0.1'));
            return true;
        });
    });

    it('commits nothing of a file with another checksum or size', async () => {
        const link = lighttable.readLink({ 'a.pdf': 'expected' });
        const source = await open(link);
        for (const body of ['Expected', 'longer than expected', 'short']) {
            lighttable.intercept = () => ({ status: 200, body });
            const target = collector();
            await assert.rejects(copyFirst(source, target.write), fails('invalid_response', /size and checksum/));
            assert.deepEqual([target.calls(), target.committed], [1, []], body);
        }
    });

    it('refuses manifests that break the rules', async () => {
        const link = lighttable.readLink({ 'a.pdf': 'x' });
        const [file] = (await open(link)).files;
        const entry = { path: file?.path, size: file?.size, media_type: 'x', sha256: 'a'.repeat(64) };
        const base = { id: 'art_1', title: 't', version: 1 };
        for (const manifest of [
            'nonsense',
            { ...base },
            { ...base, id: '../x', files: [] },
            { ...base, files: [{ ...entry, path: '../../etc/passwd' }] },
            { ...base, files: [{ ...entry, path: '/etc/passwd' }] },
            { ...base, files: [{ ...entry, size: -1 }] },
            { ...base, files: [{ ...entry, sha256: 'short' }] },
            { ...base, files: [entry, entry] },
        ]) {
            lighttable.manifest = () => manifest;
            await assert.rejects(open(link), fails('invalid_response', /unexpected answer/), JSON.stringify(manifest));
        }
        lighttable.intercept = () => ({ status: 200, body: '<html>' });
        await assert.rejects(open(link), fails('invalid_response', /unexpected answer/));
        lighttable.intercept = () => ({ status: 200, body: ' '.repeat(16 * 1024 * 1024 + 1) });
        await assert.rejects(open(link), fails('invalid_response', /unexpected answer/));
    });

    it('stops at once when it is aborted', async () => {
        const source = await open(lighttable.readLink({ 'a.pdf': 'x' }));
        lighttable.intercept = () => ({ status: 503 });
        const controller = new AbortController();
        setTimeout(() => controller.abort(new Error('enough')), 100);
        const started = Date.now();
        await assert.rejects(copyFirst(source, collector().write, controller.signal), /enough/);
        assert.ok(Date.now() - started < 400);
    });

    const results = [output('manifest.json', '{}'), output('documents/scans/März.pdf.html', '<p>Hi</p>')];
    const publish = (link: TestLink, files = results) => client.publish(link.link, files, never());

    it('uploads files and completes the version', async () => {
        const link = lighttable.uploadLink();
        lighttable.intercept = ({ method, count }) =>
            method !== 'GET' && count === 1 ? { status: 503, headers: { 'retry-after': '1' } } : undefined;
        assert.deepEqual(await publish(link), {
            id: link.id,
            title: 'Post in November',
            version: 3,
            address: `https://lighttable.example.com/a/${link.id}`,
            files: 2,
            bytes: 11,
        });
        const { files, complete } = lighttable.uploaded(link);
        assert.ok(complete);
        assert.equal(files.get('documents/scans/März.pdf.html')?.toString(), '<p>Hi</p>');
    });

    it('sends only what is missing when it is repeated, and gives the same answer again', async () => {
        const link = lighttable.uploadLink({ 'manifest.json': '{}' });
        const first = await publish(link);
        const puts = () => lighttable.requests.filter((request) => request.method === 'PUT').length;
        assert.equal(puts(), 1);
        assert.deepEqual(await publish(link), first);
        assert.equal(puts(), 1);
    });

    it('checks the limits and foreign files before it uploads anything', async () => {
        lighttable.limits = { file_bytes: 100, artifact_bytes: 100, files: 1 };
        await assert.rejects(publish(lighttable.uploadLink()), fails('too_large', /2 files; an artifact takes 1/));
        lighttable.limits = { file_bytes: 100, artifact_bytes: 10, files: 5 };
        await assert.rejects(publish(lighttable.uploadLink()), fails('too_large', /11 bytes; an artifact takes 10/));
        lighttable.limits = { file_bytes: 5, artifact_bytes: 100, files: 5 };
        await assert.rejects(publish(lighttable.uploadLink()), fails('too_large', /März\.pdf\.html' has 9 bytes/));
        lighttable.reset();
        const taken = lighttable.uploadLink({ 'index.html': 'other' });
        await assert.rejects(publish(taken), fails('conflict', /already holds 'index\.html'.*for this export alone/));
        // the names alone do not tell the files of the version before from those of a call that was cut short
        const kept = lighttable.uploadLink({ 'manifest.json': 'old' }, { keepsFiles: true });
        await assert.rejects(publish(kept), fails('conflict', /made without keep_files/));
        assert.ok(!lighttable.requests.some((request) => request.method === 'PUT'));
    });

    it('does not complete what another export sent after it compared the files', async () => {
        const link = lighttable.uploadLink();
        lighttable.intercept = ({ method }) => {
            if (method === 'POST') lighttable.uploaded(link).files.set('manifest.json', Buffer.from('[]'));
            return undefined;
        };
        await assert.rejects(publish(link), fails('conflict', /other files than you say/));
        assert.equal(lighttable.uploaded(link).complete, false);
    });

    it('passes on a refused upload and leaves the version incomplete', async () => {
        for (const [method, status, code] of [
            ['PUT', 413, 'too_large'],
            ['PUT', 403, 'forbidden'],
            ['POST', 409, 'conflict'],
        ] as const) {
            lighttable.reset();
            const link = lighttable.uploadLink();
            lighttable.intercept = (request) =>
                request.method === method ? { status, message: 'Refused.' } : undefined;
            await assert.rejects(publish(link), fails(code, /Refused\./));
            assert.equal(lighttable.uploaded(link).complete, false);
        }
    });

    it('does not complete a version whose file arrived damaged', async () => {
        const link = lighttable.uploadLink();
        lighttable.intercept = ({ method }) =>
            method === 'PUT'
                ? { status: 201, body: JSON.stringify({ path: 'x', size: 2, media_type: 'x', sha256: 'b'.repeat(64) }) }
                : undefined;
        await assert.rejects(publish(link), fails('invalid_response', /did not arrive as it was sent/));
        assert.equal(lighttable.uploaded(link).complete, false);
    });

    it('tells read links and upload links apart', async () => {
        const upload = lighttable.uploadLink();
        await assert.rejects(open(upload), fails('invalid_argument', /needs a read link/));
        await publish(upload);
        await assert.rejects(open(upload), fails('invalid_argument', /needs a read link/));
        const read = lighttable.readLink({ 'manifest.json': '{}' });
        await assert.rejects(publish(read), fails('invalid_argument', /needs an upload link/));
        // limits that are no limits make neither kind
        lighttable.manifest = (manifest) => ({ ...manifest, version: 1, limits: {} });
        await assert.rejects(open(upload), fails('invalid_response', /unexpected answer/));
    });

    it('does not complete a version that another export changed meanwhile', async () => {
        for (const change of [
            (files: Map<string, Buffer>) => files.set('manifest.json', Buffer.from('[]')),
            (files: Map<string, Buffer>) => files.set('documents/other.md', Buffer.from('x')),
            (files: Map<string, Buffer>) => files.delete('manifest.json'),
        ]) {
            lighttable.reset();
            const link = lighttable.uploadLink();
            lighttable.intercept = ({ path, count }) => {
                if (path === 'manifest.json' && count === 2) change(lighttable.uploaded(link).files);
                return undefined;
            };
            await assert.rejects(publish(link), fails('conflict', /new upload link for this export alone/));
            assert.equal(lighttable.uploaded(link).complete, false);
        }
    });

    it('opens a link within its deadline', async () => {
        const artifacts = new Artifacts(parseArtifactHosts(lighttable.url), 200);
        lighttable.intercept = async () => {
            await delay(1000);
            return undefined;
        };
        const source = lighttable.readLink({ 'a.pdf': 'x' });
        await assert.rejects(artifacts.open({ link: source.link }, never()), fails('unavailable', /in time/));
    });

    it('turns text of the service into one plain, short line', () => {
        assert.equal(plainText('  a\u0000b\n\tc\u202e '), 'a b c');
        assert.equal(plainText('x'.repeat(1000)).length, 300);
    });
});

describe('local files in place of links', () => {
    let dir: string;
    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'loupe-local-'));
    });
    afterEach(() => rm(dir, { recursive: true, force: true }));

    it('opens a file, or a directory without hidden files and links', async () => {
        await mkdir(join(dir, 'scans/2026'), { recursive: true });
        await writeFile(join(dir, 'scans/2026/a.pdf'), 'content');
        await writeFile(join(dir, 'b.pdf'), 'b');
        await writeFile(join(dir, '.hidden'), 'x');
        await symlink('/etc/passwd', join(dir, 'link.pdf'));
        const all = await openLocal(dir);
        assert.deepEqual(all.origin, { path: dir });
        assert.deepEqual(all.files, [
            { path: 'b.pdf', size: 1 },
            { path: 'scans/2026/a.pdf', size: 7 },
        ]);
        const one = await openLocal(join(dir, 'scans/2026/a.pdf'));
        assert.deepEqual(one.files, [{ path: 'a.pdf', size: 7 }]);
        const target = collector();
        await copyFirst(one, target.write);
        assert.deepEqual(target.committed, ['content']);

        await writeFile(join(dir, 'scans/2026/a.pdf'), 'changed since');
        await assert.rejects(copyFirst(one, target.write), fails('invalid_response', /changed while/));
        await assert.rejects(openLocal(join(dir, 'missing')), fails('not_found', /no file or directory/));
        await assert.rejects(openLocal('/dev/null'), fails('invalid_argument', /neither a file nor a directory/));
    });

    it('writes into a missing or empty directory only', async () => {
        const files = [output('manifest.json', '{}'), output('documents/scans/a.pdf.md', 'text')];
        const target = join(dir, 'out/results');
        assert.deepEqual(await writeLocal(target, files, never()), { directory: target, files: 2, bytes: 6 });
        assert.equal(await readFile(join(target, 'documents/scans/a.pdf.md'), 'utf8'), 'text');
        await assert.rejects(writeLocal(target, files, never()), fails('conflict', /not empty/));
        await assert.rejects(
            writeLocal(join(target, 'manifest.json'), files, never()),
            fails('invalid_argument', /not a directory/)
        );
        await mkdir(join(dir, 'empty'));
        await writeLocal(join(dir, 'empty'), files, never());
        await assert.rejects(
            writeLocal(join(dir, 'other'), [output('../escape', 'x')], never()),
            fails('internal', /Invalid path/)
        );
        assert.ok(!(await readdir(dir)).includes('escape'));
    });

    it('leaves nothing behind when writing fails', async () => {
        const target = join(dir, 'out');
        const broken: OutputFile = { ...output('documents/b.md', 'x'), read: () => Promise.reject(new Error('gone')) };
        await assert.rejects(writeLocal(target, [output('documents/a.md', 'x'), broken], never()), /gone/);
        assert.deepEqual(await readdir(target), []);
    });

    it('lets one of several exports into a directory write, and the others touch nothing', async () => {
        const target = join(dir, 'out');
        const files = [output('manifest.json', '{}'), output('documents/a.md', 'text')];
        const outcomes = await Promise.allSettled([1, 2, 3].map(() => writeLocal(target, files, never())));
        const refused = outcomes.filter((outcome) => outcome.status === 'rejected');
        assert.equal(refused.length, 2);
        for (const { reason } of refused) fails('conflict', /another export writes into it/)(reason);
        assert.deepEqual((await readdir(target)).sort(), ['documents', 'manifest.json']);
        assert.equal(await readFile(join(target, 'documents/a.md'), 'utf8'), 'text');
    });

    it('removes only what it wrote itself when it fails', async () => {
        const target = join(dir, 'out');
        const met: OutputFile = {
            ...output('notes.txt', 'x'),
            read: async () => {
                await writeFile(join(target, 'notes.txt'), 'of somebody else');
                return Buffer.from('x');
            },
        };
        await assert.rejects(writeLocal(target, [output('documents/a.md', 'x'), met], never()), /EEXIST/);
        assert.deepEqual(await readdir(target), ['notes.txt']);
        assert.equal(await readFile(join(target, 'notes.txt'), 'utf8'), 'of somebody else');
    });

    it('leaves what others put into a directory it created', async () => {
        const target = join(dir, 'out');
        const met: OutputFile = {
            ...output('documents/deep/b.md', 'x'),
            read: async () => {
                await writeFile(join(target, 'documents/notes.txt'), 'of somebody else');
                throw new Error('gone');
            },
        };
        await assert.rejects(writeLocal(target, [output('documents/a.md', 'x'), met], never()), /gone/);
        assert.deepEqual(await readdir(target, { recursive: true }), ['documents', 'documents/notes.txt']);
    });
});
