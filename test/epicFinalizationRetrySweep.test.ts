import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

/**
 * The daemon drives the epic finalization retry obligations: a finalization whose journal event or
 * notification failed is recorded again by this sweep, without waiting for a webhook redelivery.
 */
const warnings: string[] = [];
const sweepEpicFinalizationRetries = mock.fn(async () => 0);
await mock.module('@propr/core', {
    namedExports: {
        logger: { warn: (_context: unknown, message: string) => { warnings.push(message); }, info() {}, error() {} },
        sweepEpicFinalizationRetries,
        retryPendingEpicMergeProgress: async () => 0,
    },
});
const { addEpicRetrySweeps, scheduleEpicFinalizationRetrySweep } = await import('../src/daemon/epicFinalizationRetrySweep.js');

const tick = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('the daemon sweep records retained finalizations on its own schedule', async () => {
    const stop = scheduleEpicFinalizationRetrySweep(10);
    await tick(35);
    await stop();
    assert.ok(sweepEpicFinalizationRetries.mock.callCount() >= 1, 'the default sweep runs without any webhook');
});

test('a slow sweep is not overlapped, a failing one is logged, and stop waits for the run in progress', async () => {
    let release: () => void = () => {};
    let finished = false;
    const sweep = mock.fn(async () => {
        await new Promise<void>(resolve => { release = resolve; });
        finished = true;
    });
    const stop = scheduleEpicFinalizationRetrySweep(5, sweep);
    await tick(30);
    assert.equal(sweep.mock.callCount(), 1, 'no second run while the first is in progress');
    const stopped = stop();
    release();
    await stopped;
    assert.equal(finished, true);

    const failing = scheduleEpicFinalizationRetrySweep(5, async () => { throw new Error('redis down'); });
    await tick(20);
    await failing();
    assert.ok(warnings.includes('Epic finalization retry sweep failed'));
});

test('the daemon registers the finalization retry sweep beside the merge progress retry sweep', async () => {
    const names: string[] = [];
    addEpicRetrySweeps({ add: (name: string) => { names.push(name); } });
    assert.deepEqual(names, ['epic merge progress retry sweep', 'epic finalization retry sweep']);
});
