import { Readable } from 'node:stream';
import { Agent, fetch, type Response } from 'undici';
import { z } from 'zod';
import { type ErrorCode, LoupeError } from '../core/errors.ts';
import { sleep } from '../core/sleep.ts';
import type { ArtifactLink } from './hosts.ts';

/**
 * Requests to an artifact service (concept §6.5): no redirects, deadlines, and repetition of what may
 * succeed later. What the service says about an error is written for the agent and passed on as plain
 * text; the link and its token appear in no message.
 */

const dispatcher = new Agent({
    connect: { timeout: 10_000 },
    headersTimeout: 60_000,
    bodyTimeout: 60_000,
    connections: 32,
});

const MAX_ATTEMPTS = 4;
const FIRST_PAUSE_MS = 500;
const MAX_PAUSE_MS = 10_000;
const MAX_ERROR_BYTES = 64 * 1024;
const MAX_MESSAGE_CHARS = 300;

const ERROR_CODES: Record<number, ErrorCode> = {
    400: 'invalid_argument',
    403: 'forbidden',
    404: 'not_found',
    409: 'conflict',
    413: 'too_large',
};

const errorSchema = z.object({ error: z.object({ message: z.string() }) });

/** A failure that may be gone after a pause: 429, 5xx, a broken connection or a missed deadline. */
class Transient extends Error {
    readonly pauseMs: number | undefined;

    constructor(message: string, pauseMs?: number) {
        super(message);
        this.name = 'Transient';
        this.pauseMs = pauseMs;
    }
}

/** Text of the service on one line, without control characters, shortened. */
export const plainText = (text: string): string => {
    const line = text
        .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
        .trim()
        .toWellFormed();
    return line.length > MAX_MESSAGE_CHARS ? `${line.slice(0, MAX_MESSAGE_CHARS - 1)}…` : line;
};

/** Why a request got no answer, without the address it went to. */
const connectionFailure = (error: unknown): string => {
    if (error instanceof Error && error.name === 'TimeoutError') return 'it did not answer in time';
    const cause = error instanceof Error ? error.cause : undefined;
    const code = cause instanceof Error && 'code' in cause ? String(cause.code) : undefined;
    return code ? `the connection failed (${code})` : 'the connection failed';
};

export const bodyOf = (response: Response): Readable =>
    response.body ? Readable.fromWeb(response.body) : Readable.from([]);

/** Marks a connection that broke while a body was read, so the request is repeated. */
export const interrupted = (error: unknown): Error => new Transient(connectionFailure(error));

/** The JSON body of at most `maxBytes`, parsed with the schema. */
export const readJsonAs = async <T>(response: Response, schema: z.ZodType<T>, maxBytes: number): Promise<T> => {
    const chunks: Buffer[] = [];
    let size = 0;
    try {
        for await (const chunk of bodyOf(response)) {
            const data = Buffer.from(chunk);
            size += data.length;
            if (size > maxBytes) break;
            chunks.push(data);
        }
    } catch (error) {
        throw interrupted(error);
    }
    const unexpected = () => new LoupeError('invalid_response', 'The artifact service sent an unexpected answer');
    if (size > maxBytes) throw unexpected();
    let value: unknown;
    try {
        value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw unexpected();
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw unexpected();
    return parsed.data;
};

const refusalOf = async (response: Response, link: ArtifactLink): Promise<Error> => {
    const { status } = response;
    if (status >= 300 && status < 400) {
        await response.body?.cancel();
        return new LoupeError('invalid_response', 'The artifact service answered with a redirect; Loupe follows none');
    }
    const answer = await readJsonAs(response, errorSchema, MAX_ERROR_BYTES).catch(() => undefined);
    const message = plainText((answer?.error.message ?? '').replaceAll(link.token, '…')) || 'no reason given';
    if (status === 429 || status >= 500) {
        const seconds = Number(response.headers.get('retry-after'));
        return new Transient(
            `${message} (HTTP ${status})`,
            seconds > 0 ? Math.min(seconds * 1000, MAX_PAUSE_MS) : undefined
        );
    }
    return new LoupeError(
        ERROR_CODES[status] ?? 'invalid_response',
        `The artifact service refused the request (HTTP ${status}): ${message}`
    );
};

export interface LinkRequest {
    method: 'GET' | 'PUT' | 'POST';
    /** Relative to the link, percent-encoded. */
    path: string;
    body?: Buffer | string;
    contentType?: string;
    /** Deadline of one attempt, its body included. */
    timeoutMs: number;
    signal: AbortSignal;
}

/**
 * Sends a request and hands a successful answer to `use`. Both are repeated, with a pause, when the
 * service is not available or the connection breaks. An abort of the request's signal ends it with the
 * signal's reason.
 */
export const requestLink = async <T>(
    link: ArtifactLink,
    request: LinkRequest,
    use: (response: Response) => Promise<T>
): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
        request.signal.throwIfAborted();
        try {
            const response = await fetch(`${link.base}/${request.path}`, {
                method: request.method,
                ...(request.body === undefined ? {} : { body: request.body }),
                headers: {
                    'accept-encoding': 'identity',
                    ...(request.contentType ? { 'content-type': request.contentType } : {}),
                },
                redirect: 'manual',
                dispatcher,
                signal: AbortSignal.any([request.signal, AbortSignal.timeout(request.timeoutMs)]),
            }).catch((error: unknown) => {
                throw interrupted(error);
            });
            if (!response.ok) throw await refusalOf(response, link);
            return await use(response);
        } catch (error) {
            request.signal.throwIfAborted();
            if (!(error instanceof Transient)) throw error;
            if (attempt === MAX_ATTEMPTS) {
                throw new LoupeError('unavailable', `The artifact service is not available: ${error.message}`);
            }
            const pause = error.pauseMs ?? FIRST_PAUSE_MS * 2 ** (attempt - 1) * (0.75 + Math.random() / 2);
            await sleep(pause, request.signal);
        }
    }
};
