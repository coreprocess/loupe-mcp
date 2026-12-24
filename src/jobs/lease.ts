import type { Store } from '../store/store.ts';
import { Stop } from './stop.ts';

const LEASE_SECONDS = 60;
const RENEW_INTERVAL_MS = 15_000;

/**
 * The lease on a job's queue entry. Who holds it writes the job's state; once it lapses, another replica
 * may take the job over. It is renewed from its acquisition until it is given up or lost.
 */
export class JobLease {
    readonly #store: Store;
    readonly #entry: string;
    readonly #id: string;
    readonly #lost = new AbortController();
    readonly #renewing: NodeJS.Timeout;
    #ended = false;

    private constructor(store: Store, entry: string, id: string) {
        this.#store = store;
        this.#entry = entry;
        this.#id = id;
        this.#renewing = setInterval(() => void this.renew(), RENEW_INTERVAL_MS);
    }

    /** Undefined when another replica holds the lease or the entry is gone. */
    static async acquire(store: Store, entry: string): Promise<JobLease | undefined> {
        const id = await store.acquireLease(entry, LEASE_SECONDS);
        return id === undefined ? undefined : new JobLease(store, entry, id);
    }

    /** Aborts, with a `Stop`, once the lease is lost: from then on nothing is written for the job. */
    get lost(): AbortSignal {
        return this.#lost.signal;
    }

    /** Extends the lease now; false when it is lost. */
    async renew(): Promise<boolean> {
        const renewed = await this.#store.renewLease(this.#entry, this.#id).catch(() => false);
        if (!renewed && !this.#ended) {
            this.stop();
            this.#lost.abort(new Stop('lease-lost'));
        }
        return renewed && !this.#lost.signal.aborted;
    }

    /** Ends the renewal; the lease lapses by itself. */
    stop(): void {
        this.#ended = true;
        clearInterval(this.#renewing);
    }

    /** Gives the job to the next replica that asks. */
    async release(): Promise<void> {
        this.stop();
        await this.#store.releaseLease(this.#entry, this.#id);
    }

    /** Takes the finished job off the queue. */
    async deleteEntry(): Promise<void> {
        this.stop();
        await this.#store.deleteLeased(this.#entry, this.#id);
    }
}
