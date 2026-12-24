import { createHash } from 'node:crypto';
import { type Readable, Transform } from 'node:stream';
import { LoupeError } from '../core/errors.ts';

/** The source of a stream failed while it was read, as opposed to its destination. */
export class SourceInterrupted extends Error {
    constructor(cause: unknown) {
        super('the source was interrupted', { cause });
        this.name = 'SourceInterrupted';
    }
}

/** What a file must be, and what to say when it is something else. */
export interface ExpectedContent {
    size: number;
    sha256?: string | undefined;
    mismatch: string;
}

/**
 * Hands a stream to `write` and checks it on the way: never more bytes than expected are passed on, and
 * the stream only ends normally when size and checksum are right, so a destination that commits at the
 * end commits nothing else. Returns the SHA-256.
 */
export const writeChecked = async (
    body: Readable,
    expected: ExpectedContent,
    write: (body: Readable) => Promise<void>
): Promise<string> => {
    const hash = createHash('sha256');
    let size = 0;
    let sha256 = '';
    let failure: Error | undefined;
    const refuse = (): Error => {
        failure = new LoupeError('invalid_response', expected.mismatch);
        return failure;
    };
    const check = new Transform({
        transform(chunk: Buffer, _encoding, done) {
            size += chunk.length;
            if (size > expected.size) {
                done(refuse());
                return;
            }
            hash.update(chunk);
            done(null, chunk);
        },
        flush(done) {
            sha256 = hash.digest('hex');
            const matches = size === expected.size && (expected.sha256 === undefined || sha256 === expected.sha256);
            done(matches ? null : refuse());
        },
    });
    const interrupt = (error: unknown): void => {
        failure ??= new SourceInterrupted(error);
        check.destroy(failure);
    };
    body.on('error', interrupt);
    body.on('close', () => {
        if (!body.readableEnded && !check.destroyed) interrupt(new Error('closed early'));
    });
    // the destination reports the error; it may arise before the destination has attached to the stream
    check.on('error', () => body.destroy());
    body.pipe(check);
    try {
        await write(check);
    } catch (error) {
        throw failure ?? error;
    } finally {
        body.destroy();
    }
    return sha256;
};
