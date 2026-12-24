import type { Readable } from 'node:stream';

/** Where a job's documents came from, as jobs and the audit log record it: never the link. */
export type SourceOrigin = { artifact: string; version: number } | { path: string };

export interface SourceFile {
    /** Relative, separated by `/`. */
    path: string;
    size: number;
}

/** Files to copy: those behind a read link, or those of a directory. */
export interface FileSource {
    readonly origin: SourceOrigin;
    readonly files: readonly SourceFile[];
    /**
     * Streams one of the files into `write`, checked against what the source says about it. When the
     * connection breaks, `write` is called again with the whole file. Returns the SHA-256.
     */
    copy(file: SourceFile, write: (body: Readable) => Promise<void>, signal: AbortSignal): Promise<string>;
}

/** A file to write; `read` may be called again when an upload is repeated. */
export interface OutputFile {
    path: string;
    size: number;
    sha256: string;
    read(signal: AbortSignal): Promise<Buffer>;
}

/** What became of written files: a new version of an artifact, or a directory. */
export type Publication = {
    files: number;
    bytes: number;
} & ({ id: string; title: string; version: number; address: string } | { directory: string });
