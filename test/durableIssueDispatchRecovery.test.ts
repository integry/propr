import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { taskIntentIssueRef } from '../packages/core/src/services/taskIntentIssueRef.js';

type FixtureState = {
    taskId: string; updatedAt: string; state: 'processing' | 'completed' | 'failed';
    issueRef: ReturnType<typeof taskIntentIssueRef>; history: Array<{ metadata?: Record<string, unknown> }>;
    prResult?: { prNumber: number };
};
const existing: FixtureState = {
    taskId: 'task-47', updatedAt: '2026-12-11T00:00:00.000Z', state: 'processing', history: [],
    issueRef: taskIntentIssueRef({ durableDispatchId: 'dispatch-47' }, {
        repoOwner: 'org', repoName: 'repo', number: 47, kind: 'issue',
    }),
};
let current: FixtureState | null;
const update = mock.fn(async (_id: string, _expectation: unknown, _state: string, _metadata: unknown) =>
    current ? { state: { ...current, state: 'failed' } } : null,
);
await mock.module('@propr/core', { namedExports: {
    INTERRUPTED_ISSUE_TASK: 'safe interruption',
    getStateManager: () => ({ getTaskState: async () => current, updateTaskStateIfCurrentDetailed: update }),
    taskStateExpectation: (task: FixtureState) => ({ state: task.state, updatedAt: task.updatedAt }),
} });
const { prepareInterruptedIssueTask } = await import('../src/jobs/durableIssueDispatchRecovery.js');

test('existing Redis task is finalized through the state manager CAS with the actual carried occurrence', async () => {
    current = existing;
    update.mock.resetCalls();
    assert.equal((await prepareInterruptedIssueTask('task-47', 'dispatch-47') as { state: string }).state, 'failed');
    assert.deepEqual(update.mock.calls[0].arguments, ['task-47', { state: 'processing', updatedAt: existing.updatedAt },
        'failed', { reason: 'safe interruption', historyMetadata: { dispatchRecovery: true } }]);
});

test('missing, displaced and terminal Redis tasks do not allow a destructive mutation', async () => {
    update.mock.resetCalls();
    current = null;
    assert.equal(await prepareInterruptedIssueTask('task-47', 'dispatch-47'), null);
    current = existing;
    assert.equal(await prepareInterruptedIssueTask('task-47', 'other-dispatch'), 'conflict');
    assert.equal(await prepareInterruptedIssueTask('another-task', 'dispatch-47'), 'conflict');
    current = { ...existing, state: 'completed', prResult: { prNumber: 104 }, history: [{ metadata: { existingReceipt: 'keep' } }] };
    assert.deepEqual(await prepareInterruptedIssueTask('task-47', 'dispatch-47'), {
        state: 'completed', timestamp: existing.updatedAt, metadata: { existingReceipt: 'keep', prResult: { prNumber: 104 } },
    });
    assert.equal(update.mock.callCount(), 0);
});
