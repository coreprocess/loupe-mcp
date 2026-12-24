import { LoupeError } from './errors.ts';

/**
 * Runs a task that has to answer in time: once the deadline has passed, the signal it gets aborts, and
 * the call fails as `unavailable` with the message.
 */
export const withinDeadline = async <T>(
    signal: AbortSignal,
    milliseconds: number,
    message: string,
    task: (signal: AbortSignal) => Promise<T>
): Promise<T> => {
    const deadline = AbortSignal.timeout(milliseconds);
    try {
        return await task(AbortSignal.any([signal, deadline]));
    } catch (error) {
        if (deadline.aborted && !signal.aborted) throw new LoupeError('unavailable', message);
        throw error;
    }
};
