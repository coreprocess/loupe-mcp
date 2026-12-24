import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in for the artifact service, as its contract for links describes it: read links with a
 * manifest and files, upload links with `PUT`, `DELETE`, a manifest with limits, and `complete`.
 * `intercept` answers a request differently, and `manifest` changes what a manifest says.
 */

interface Link {
    kind: 'read' | 'upload';
    id: string;
    title: string;
    version: number;
    files: Map<string, Buffer>;
    keepsFiles: boolean;
    completed: Record<string, unknown> | undefined;
}

export interface SeenRequest {
    method: string;
    /** What follows the link, decoded, e.g. `files/scans/a.pdf`. */
    path: string;
    /** How often this method and path were requested, this time included. */
    count: number;
}

export type Interception =
    | { status: number; message?: string; headers?: Record<string, string>; body?: string }
    /** Sends the headers and half of the file, then drops the connection. */
    | 'cut'
    /** Drops the connection without an answer. */
    | 'drop';

export interface TestLink {
    link: string;
    id: string;
    token: string;
}

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

const describe = ([path, data]: [string, Buffer]) => ({
    path,
    size: data.length,
    media_type: path.endsWith('.html') ? 'text/html' : 'application/octet-stream',
    sha256: sha256(data),
});

const digestOf = (files: { path: string; sha256: string }[]): string =>
    sha256(Buffer.from(files.map(({ path, sha256: sum }) => `${path}\n${sum}\n`).join('')));

const isPath = (path: string): boolean =>
    !path.includes('\\') && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

export class FakeLighttable {
    readonly requests: SeenRequest[] = [];
    limits = { file_bytes: 500_000_000, artifact_bytes: 2_000_000_000, files: 5000 };
    intercept: (request: SeenRequest) => Interception | undefined | Promise<Interception | undefined> = () => undefined;
    manifest: (manifest: Record<string, unknown>) => unknown = (manifest) => manifest;
    readonly #links = new Map<string, Link>();
    readonly #counts = new Map<string, number>();
    #server: Server | undefined;
    #url = '';

    get url(): string {
        return this.#url;
    }

    async start(): Promise<void> {
        const server = createServer((req, res) => {
            this.#answer(req, res).catch(() => res.destroy());
        });
        this.#server = server;
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        this.#url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    async stop(): Promise<void> {
        this.#server?.closeAllConnections();
        await new Promise((resolve) => this.#server?.close(resolve));
    }

    /** Back to the contract, with an empty record of requests. */
    reset(): void {
        this.requests.length = 0;
        this.#counts.clear();
        this.intercept = () => undefined;
        this.manifest = (manifest) => manifest;
        this.limits = { file_bytes: 500_000_000, artifact_bytes: 2_000_000_000, files: 5000 };
    }

    readLink(files: Record<string, Buffer | string>): TestLink {
        return this.#link('read', files);
    }

    /** With `keepsFiles`, the files are those of the version before; otherwise they were uploaded. */
    uploadLink(files: Record<string, Buffer | string> = {}, { keepsFiles = false } = {}): TestLink {
        return this.#link('upload', files, keepsFiles);
    }

    /** What an upload link received, and whether its version is complete. */
    uploaded({ token }: TestLink): { files: Map<string, Buffer>; complete: boolean } {
        const link = this.#links.get(token);
        return { files: link?.files ?? new Map(), complete: link?.completed !== undefined };
    }

    #link(kind: Link['kind'], files: Record<string, Buffer | string>, keepsFiles = false): TestLink {
        const token = randomBytes(24).toString('hex');
        const id = `art_${randomBytes(12).toString('hex')}`;
        const entries = Object.entries(files).map(([path, data]): [string, Buffer] => [path, Buffer.from(data)]);
        this.#links.set(token, {
            kind,
            id,
            title: 'Post in November',
            version: 3,
            files: new Map(entries),
            keepsFiles,
            completed: undefined,
        });
        return { link: `${this.#url}/l/${token}`, id, token };
    }

    async #answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const [, l, token = '', ...rest] = (req.url ?? '').split('/');
        const path = rest.map(decodeURIComponent).join('/');
        const method = req.method ?? '';
        const key = `${method} ${path}`;
        const count = (this.#counts.get(key) ?? 0) + 1;
        this.#counts.set(key, count);
        const seen = { method, path, count };
        this.requests.push(seen);

        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = Buffer.concat(chunks);

        const json = (status: number, value: unknown, headers: Record<string, string> = {}) => {
            res.writeHead(status, { 'content-type': 'application/json', ...headers });
            res.end(JSON.stringify(value));
        };
        const refuse = (status: number, message: string, headers?: Record<string, string>) =>
            json(status, { error: { type: 'invalid_request_error', message } }, headers);

        const link = this.#links.get(token);
        const file = path.startsWith('files/') ? path.slice('files/'.length) : undefined;
        const intercepted = await this.intercept(seen);
        if (intercepted === 'drop') {
            res.destroy();
            return;
        }
        if (intercepted === 'cut') {
            const data = link?.files.get(file ?? '') ?? Buffer.alloc(0);
            res.writeHead(200, { 'content-length': String(data.length) });
            res.write(data.subarray(0, data.length / 2), () => res.destroy());
            return;
        }
        if (intercepted?.body !== undefined) {
            res.writeHead(intercepted.status, intercepted.headers);
            res.end(intercepted.body);
            return;
        }
        if (intercepted) {
            refuse(intercepted.status, intercepted.message ?? 'Not now.', intercepted.headers);
            return;
        }

        if (l !== 'l' || !link) return refuse(404, 'The link is unknown or has expired.');
        const described = [...link.files].map(describe);
        if (method === 'GET' && path === 'manifest.json') {
            const about = { id: link.id, title: link.title, files: described };
            const numbered = { ...about, version: link.version };
            // the version of an upload gets its number when it is completed
            const upload = {
                ...(link.completed ? numbered : about),
                keep_files: link.keepsFiles,
                digest: digestOf(described),
                limits: this.limits,
            };
            return json(200, this.manifest(link.kind === 'upload' ? upload : numbered));
        }
        if (method === 'GET' && file !== undefined && link.kind === 'read') {
            const data = link.files.get(file);
            if (!data) return refuse(404, 'There is no such file.');
            res.writeHead(200, { 'content-length': String(data.length) });
            res.end(data);
            return;
        }
        if (link.kind !== 'upload') return refuse(400, 'This link only reads.');
        if (method === 'PUT' && file !== undefined) {
            if (link.completed) return refuse(409, 'The version is complete already.');
            if (!isPath(file)) return refuse(400, 'The path of a file is relative.');
            if (body.length > this.limits.file_bytes) return refuse(413, 'The file is too large.');
            link.files.set(file, body);
            return json(201, describe([file, body]));
        }
        if (method === 'DELETE' && file !== undefined) {
            if (link.completed) return refuse(409, 'The version is complete already.');
            link.files.delete(file);
            res.writeHead(204).end();
            return;
        }
        if (method === 'POST' && path === 'complete') {
            if (link.completed) return json(200, link.completed);
            const bytes = described.reduce((sum, entry) => sum + entry.size, 0);
            const claimed = JSON.parse(body.toString() || '{}') as { files?: number; bytes?: number; digest?: string };
            if (claimed.digest !== undefined && claimed.digest !== digestOf(described)) {
                return refuse(409, 'The version holds other files than you say.');
            }
            if ((claimed.files ?? described.length) !== described.length || (claimed.bytes ?? bytes) !== bytes) {
                return refuse(409, `The version holds ${described.length} files with ${bytes} bytes.`);
            }
            link.completed = {
                id: link.id,
                title: link.title,
                version: link.version,
                address: `https://lighttable.example.com/a/${link.id}`,
                files: described.length,
                bytes,
            };
            return json(200, link.completed);
        }
        refuse(400, 'Unknown request.');
    }
}
