import { withinDeadline } from '../core/deadline.ts';
import { ArtifactClient } from './client.ts';
import type { ArtifactHost } from './hosts.ts';
import { openLocal, writeLocal } from './local.ts';
import type { FileSource, OutputFile, Publication } from './types.ts';

/** Where documents come from: a read link, or a path of this machine (stdio). */
export type SourceReference = { link: string } | { path: string };

/** Where results go: an upload link, or a directory of this machine (stdio). */
export type TargetReference = { link: string } | { directory: string };

/** How long opening a link waits for the artifact service, so a tool answers before clients and proxies give up. */
const OPEN_DEADLINE_MS = 9000;

/** The way of files into and out of Loupe (concept §6.5). */
export class Artifacts {
    readonly #client: ArtifactClient;
    readonly #openDeadlineMs: number;

    constructor(hosts: readonly ArtifactHost[], openDeadlineMs = OPEN_DEADLINE_MS) {
        this.#client = new ArtifactClient(hosts);
        this.#openDeadlineMs = openDeadlineMs;
    }

    open(source: SourceReference, signal: AbortSignal): Promise<FileSource> {
        if ('path' in source) return openLocal(source.path);
        return withinDeadline(
            signal,
            this.#openDeadlineMs,
            'The artifact service did not answer in time; try again in a moment',
            (either) => this.#client.open(source.link, either)
        );
    }

    publish(target: TargetReference, files: readonly OutputFile[], signal: AbortSignal): Promise<Publication> {
        return 'directory' in target
            ? writeLocal(target.directory, files, signal)
            : this.#client.publish(target.link, files, signal);
    }
}
