import { z } from 'zod';
import { LoupeError } from '../core/errors.ts';
import { forEachParallel } from '../core/parallel.ts';
import { SourceInterrupted, writeChecked } from './content.ts';
import { type ArtifactHost, type ArtifactLink, resolveLink } from './hosts.ts';
import { bodyOf, interrupted, plainText, readJsonAs, requestLink } from './http.ts';
import { encodePath, isArtifactPath } from './paths.ts';
import type { FileSource, OutputFile, Publication } from './types.ts';

/** Reads and fills artifacts through links (concept §6.5). */

const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_ANSWER_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 8000;
const TRANSFER_TIMEOUT_MS = 15 * 60_000;
const UPLOAD_CONCURRENCY = 8;

const size = z.number().int().min(0);
const artifactId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const version = z.number().int().min(1);

const fileSchema = z.object({
    path: z.string().refine(isArtifactPath),
    size,
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const filesSchema = z
    .array(fileSchema)
    .refine((files) => new Set(files.map((file) => file.path)).size === files.length, 'a path is listed twice');

const limitsSchema = z.object({ file_bytes: size, artifact_bytes: size, files: size });
/** Only an upload link states limits; that tells the two kinds apart. */
const manifestSchema = z.union([
    z.object({ id: artifactId, version, files: filesSchema, limits: z.undefined().optional() }),
    z.object({ files: filesSchema, limits: limitsSchema, keep_files: z.boolean(), digest: z.string() }),
]);
const completionSchema = z.object({
    id: artifactId,
    title: z.string(),
    version,
    address: z.url({ protocol: /^https?$/ }),
    files: size,
    bytes: size,
});

type Limits = z.infer<typeof limitsSchema>;

const checkLimits = (files: readonly OutputFile[], bytes: number, limits: Limits): void => {
    if (files.length > limits.files) {
        throw new LoupeError('too_large', `The result has ${files.length} files; an artifact takes ${limits.files}`);
    }
    if (bytes > limits.artifact_bytes) {
        throw new LoupeError('too_large', `The result has ${bytes} bytes; an artifact takes ${limits.artifact_bytes}`);
    }
    const large = files.find((file) => file.size > limits.file_bytes);
    if (large) {
        throw new LoupeError(
            'too_large',
            `'${large.path}' has ${large.size} bytes; a file of an artifact takes ${limits.file_bytes}`
        );
    }
};

const manifestOf = (target: ArtifactLink, signal: AbortSignal) =>
    requestLink(target, { method: 'GET', path: 'manifest.json', timeoutMs: REQUEST_TIMEOUT_MS, signal }, (response) =>
        readJsonAs(response, manifestSchema, MAX_MANIFEST_BYTES)
    );

/** Whether an upload holds exactly these files. */
const holdsExactly = (uploaded: readonly { path: string; sha256: string }[], files: readonly OutputFile[]): boolean => {
    const checksums = new Map(uploaded.map((file) => [file.path, file.sha256]));
    return checksums.size === files.length && files.every((file) => checksums.get(file.path) === file.sha256);
};

export class ArtifactClient {
    readonly #hosts: readonly ArtifactHost[];

    constructor(hosts: readonly ArtifactHost[]) {
        this.#hosts = hosts;
    }

    /** The files behind a read link. */
    async open(link: string, signal: AbortSignal): Promise<FileSource> {
        const target = resolveLink(this.#hosts, link);
        const manifest = await manifestOf(target, signal);
        if (manifest.limits) {
            throw new LoupeError('invalid_argument', 'This is an upload link; reading documents needs a read link');
        }
        const checksums = new Map(manifest.files.map((file) => [file.path, file.sha256]));
        return {
            origin: { artifact: manifest.id, version: manifest.version },
            files: manifest.files.map((file) => ({ path: file.path, size: file.size })),
            copy: (file, write, copySignal) =>
                requestLink(
                    target,
                    {
                        method: 'GET',
                        path: `files/${encodePath(file.path)}`,
                        timeoutMs: TRANSFER_TIMEOUT_MS,
                        signal: copySignal,
                    },
                    async (response) => {
                        try {
                            return await writeChecked(
                                bodyOf(response),
                                {
                                    size: file.size,
                                    sha256: checksums.get(file.path),
                                    mismatch: `'${file.path}' does not have the size and checksum the artifact states`,
                                },
                                write
                            );
                        } catch (error) {
                            if (error instanceof SourceInterrupted) throw interrupted(error.cause);
                            throw error;
                        }
                    }
                ),
        };
    }

    /**
     * Uploads the files behind an upload link and completes the version. Files that are there already
     * are not sent again, so a call that was cut short is continued by repeating it, and one that was
     * complete gives the same answer.
     */
    async publish(link: string, files: readonly OutputFile[], signal: AbortSignal): Promise<Publication> {
        const target = resolveLink(this.#hosts, link);
        const bytes = files.reduce((sum, file) => sum + file.size, 0);
        const present = await manifestOf(target, signal);
        if (!present.limits) {
            throw new LoupeError('invalid_argument', 'This is a read link; an export needs an upload link');
        }
        if (present.keep_files) {
            throw new LoupeError(
                'conflict',
                'The new version began with the files of the one before; get a new upload link, made without keep_files, so that its version starts empty'
            );
        }
        checkLimits(files, bytes, present.limits);
        const own = new Set(files.map((file) => file.path));
        const foreign = present.files.find((file) => !own.has(file.path));
        if (foreign) {
            throw new LoupeError(
                'conflict',
                `The new version already holds '${foreign.path}', which is not part of this result; get a new upload link for this export alone`
            );
        }
        const uploaded = new Map(present.files.map((file) => [file.path, file.sha256]));
        const missing = files.filter((file) => uploaded.get(file.path) !== file.sha256);
        await forEachParallel(missing, UPLOAD_CONCURRENCY, signal, async (file, _index, uploadSignal) => {
            const body = await file.read(uploadSignal);
            const stored = await requestLink(
                target,
                {
                    method: 'PUT',
                    path: `files/${encodePath(file.path)}`,
                    body,
                    contentType: 'application/octet-stream',
                    timeoutMs: TRANSFER_TIMEOUT_MS,
                    signal: uploadSignal,
                },
                (response) => readJsonAs(response, fileSchema, MAX_ANSWER_BYTES)
            );
            if (stored.sha256 !== file.sha256 || stored.size !== file.size) {
                throw new LoupeError('invalid_response', `'${file.path}' did not arrive as it was sent`);
            }
        });
        // another export through the same link may have replaced files meanwhile
        const arrived = await manifestOf(target, signal);
        if (!arrived.limits || !holdsExactly(arrived.files, files)) {
            throw new LoupeError(
                'conflict',
                'Something else writes through this upload link too, so the version was not completed; get a new upload link for this export alone'
            );
        }
        const completed = await requestLink(
            target,
            {
                method: 'POST',
                path: 'complete',
                // the service compares the digest: what another export sends from now on is refused
                body: JSON.stringify({ files: files.length, bytes, digest: arrived.digest }),
                contentType: 'application/json',
                timeoutMs: REQUEST_TIMEOUT_MS,
                signal,
            },
            (response) => readJsonAs(response, completionSchema, MAX_ANSWER_BYTES)
        );
        if (completed.files !== files.length || completed.bytes !== bytes) {
            throw new LoupeError('invalid_response', 'The completed version does not hold the files that were sent');
        }
        return { ...completed, title: plainText(completed.title) };
    }
}
