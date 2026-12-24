import { paths } from '../store/paths.ts';
import { getJson, jsonBody, putJson, type Store } from '../store/store.ts';
import type { JobLease } from './lease.ts';
import type { JobState } from './model.ts';

/**
 * A job's state in the store, for the replica that holds the lease (concept §6.4). A write succeeds only on the
 * version this replica knows, so one that was held up and arrives after another replica took over changes nothing.
 */
export class StateFile {
    readonly #store: Store;
    readonly #path: string;
    readonly #lease: JobLease;
    #etag: string;

    private constructor(store: Store, path: string, lease: JobLease, etag: string) {
        this.#store = store;
        this.#path = path;
        this.#lease = lease;
        this.#etag = etag;
    }

    /** Writes the first state of a new job. */
    static async create(store: Store, lease: JobLease, state: JobState): Promise<StateFile> {
        const path = paths.state(state.jobId);
        await putJson(store, path, state);
        return new StateFile(store, path, lease, await etagOf(store, path));
    }

    static async open(
        store: Store,
        lease: JobLease,
        jobId: string
    ): Promise<{ file: StateFile; state: JobState } | undefined> {
        const path = paths.state(jobId);
        const info = await store.head(path);
        // a version written in between is newer than the one this file knows; the first write finds that out
        const state = await getJson<JobState>(store, path);
        return info && state && { file: new StateFile(store, path, lease, info.etag), state };
    }

    /** Throws a `Stop` when the lease is lost: then the state is another replica's. */
    async write(state: JobState): Promise<void> {
        for (;;) {
            this.#lease.lost.throwIfAborted();
            const etag = await this.#store.replace(this.#path, jsonBody(state), 'application/json', this.#etag);
            if (etag !== undefined) {
                this.#etag = etag;
                return;
            }
            // While the lease is held, nobody else has written: it was a late write of the holder before, or one of
            // this replica that arrived without its answer.
            await this.#lease.renew();
            this.#lease.lost.throwIfAborted();
            this.#etag = await etagOf(this.#store, this.#path);
        }
    }
}

const etagOf = async (store: Store, path: string): Promise<string> => {
    const info = await store.head(path);
    if (!info) throw new Error(`the state '${path}' is gone`);
    return info.etag;
};
