/** Why work on a job was stopped from outside. */
export type StopReason = 'cancel' | 'deadline' | 'shutdown' | 'lease-lost';

export class Stop extends Error {
    readonly reason: StopReason;

    constructor(reason: StopReason) {
        super(`stopped: ${reason}`);
        this.reason = reason;
    }
}

/** What ends a job, or what of it is still open, once `LOUPE_MAX_JOB_DURATION` has passed. */
export const OUT_OF_TIME = { code: 'timeout', message: 'The job reached its maximum duration' } as const;

/** What ends a job whose replica stopped while it copied: the link is not stored, so nobody can go on. */
export const INTERRUPTED = {
    code: 'interrupted',
    message: 'Loupe was restarted while it copied the documents; submit them again',
} as const;
