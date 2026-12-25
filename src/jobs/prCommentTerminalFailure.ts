import { TaskStates, type TaskStateData, type UpdateMetadata } from '@propr/core';
import type { JobErrorOptions } from './prCommentJobErrorTypes.js';

/** A sealed expiry must not update a task after the writer loses the PR
 * lease, or turn a concurrent Stop (or an already delivered result) into
 * FAILED. The SQLite handoff/read proof is checked just before each CAS, and
 * the Redis lease check and task mutation themselves are atomic. */
export async function recordOwnedTerminalFailure(options: JobErrorOptions, metadata: UpdateMetadata): Promise<{ state: TaskStateData; recorded: boolean }> {
    const { taskId, stateManager, terminalFailure } = options;
    if (!terminalFailure) throw new Error('Terminal failure requires ownership proof');
    const { taskStateExpectation } = await import('@propr/core');
    for (let attempt = 0; attempt < 8; attempt++) {
        const current = await stateManager.getTaskState(taskId);
        await terminalFailure.assertOwnership();
        if (!current) throw new Error('Automatic CI batch terminal task state is missing');
        if ([TaskStates.FAILED, TaskStates.CANCELLED, TaskStates.COMPLETED].some(state => state === current.state)) return { state: current, recorded: false };
        const updated = await stateManager.updateTaskStateIfCurrent(taskId,
            { ...taskStateExpectation(current), lease: terminalFailure.lease }, TaskStates.FAILED, metadata);
        if (updated) return { state: updated, recorded: true };
    }
    await terminalFailure.assertOwnership();
    throw new Error('Automatic CI batch terminal task state changed before it could be recorded');
}
