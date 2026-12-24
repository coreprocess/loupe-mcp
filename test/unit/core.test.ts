import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseIsoDuration } from '../../src/core/duration.ts';
import { LoupeError } from '../../src/core/errors.ts';
import { isJobId, newJobId } from '../../src/core/ids.ts';
import { forEachParallel } from '../../src/core/parallel.ts';
import { Semaphore } from '../../src/core/semaphore.ts';
import { includesPage, parsePageSelection, selectPages, toPageSpec } from '../../src/reading/pages.ts';

const isInvalid = (error: unknown) => error instanceof LoupeError && error.code === 'invalid_argument';

describe('ids and durations', () => {
    it('creates unguessable job ids', () => {
        const id = newJobId();
        assert.ok(isJobId(id));
        assert.ok(!isJobId(`${id}/../x`));
        assert.notEqual(newJobId(), id);
    });

    it('parses ISO 8601 durations', () => {
        assert.equal(parseIsoDuration('P2D'), 172_800_000);
        assert.equal(parseIsoDuration('PT1H30M'), 5_400_000);
        assert.throws(() => parseIsoDuration('2 days'));
    });
});

describe('semaphore', () => {
    it('runs at most the given number of tasks at once', async () => {
        const slots = new Semaphore(2);
        let running = 0;
        let peak = 0;
        await Promise.all(
            Array.from({ length: 6 }, () =>
                slots.run(async () => {
                    peak = Math.max(peak, ++running);
                    await new Promise((resolve) => setTimeout(resolve, 5));
                    running--;
                })
            )
        );
        assert.equal(peak, 2);
    });
});

describe('parallel tasks', () => {
    const never = () => new AbortController().signal;

    it('runs every item, at most the given number at once', async () => {
        let running = 0;
        let peak = 0;
        const done: number[] = [];
        await forEachParallel([1, 2, 3, 4, 5], 2, never(), async (item, index) => {
            peak = Math.max(peak, ++running);
            await new Promise((resolve) => setTimeout(resolve, 5));
            running--;
            done.push(item * 10 + index);
        });
        assert.equal(peak, 2);
        assert.deepEqual(done.sort(), [10, 21, 32, 43, 54]);
    });

    it('stops the others at the first failure and throws it', async () => {
        const started: number[] = [];
        const task = async (item: number, _index: number, signal: AbortSignal) => {
            started.push(item);
            if (item === 2) throw new Error('second');
            await new Promise((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
            });
        };
        await assert.rejects(forEachParallel([1, 2, 3, 4], 2, never(), task), /second/);
        assert.deepEqual(started, [1, 2]);
    });

    it('ends with the reason of its signal', async () => {
        const controller = new AbortController();
        controller.abort(new Error('enough'));
        await assert.rejects(
            forEachParallel([1], 1, controller.signal, async () => undefined),
            /enough/
        );
    });
});

describe('page selections', () => {
    it('parses, selects and compacts pages', () => {
        const ranges = parsePageSelection('1-3, 7,9-10');
        assert.deepEqual(selectPages(ranges, 9), [1, 2, 3, 7, 9]);
        assert.deepEqual(selectPages(undefined, 3), [1, 2, 3]);
        assert.equal(toPageSpec([1, 2, 3, 7, 9, 10]), '1-3,7,9-10');
        assert.ok(includesPage(ranges, 2) && !includesPage(ranges, 4));
    });

    it('refuses malformed selections', () => {
        for (const spec of ['', '0', '3-1', 'a', '1,,2', '1-', '200000'])
            assert.throws(() => parsePageSelection(spec), isInvalid);
    });
});
