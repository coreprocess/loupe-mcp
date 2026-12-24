/**
 * Runs the task for every item, at most `limit` at once. The first failure aborts the signal the tasks
 * get, starts no further one, and is thrown once the running tasks have ended.
 */
export const forEachParallel = async <T>(
    items: readonly T[],
    limit: number,
    signal: AbortSignal,
    task: (item: T, index: number, signal: AbortSignal) => Promise<void>
): Promise<void> => {
    const failed = new AbortController();
    const either = AbortSignal.any([signal, failed.signal]);
    const queue = items.entries();
    const worker = async (): Promise<void> => {
        for (const [index, item] of queue) {
            if (either.aborted) return;
            await task(item, index, either);
        }
    };
    const workers = Array.from({ length: Math.min(limit, items.length) }, () =>
        worker().catch((error: unknown) => failed.abort(error))
    );
    await Promise.all(workers);
    either.throwIfAborted();
};
