import { getStateManager, INTERRUPTED_ISSUE_TASK, taskStateExpectation, type RecoveredIssueTaskEvidence } from '@propr/core';

const isTerminal = (state: string): state is RecoveredIssueTaskEvidence['state'] => ['completed', 'failed', 'cancelled'].includes(state);

/** A stopped worker may have left Redis ahead of or behind SQLite. Touch
 * only the exact fenced task occurrence. A SQLite transaction consumes
 * this terminal evidence and retains existing SQL terminal history. */
export async function prepareInterruptedIssueTask(taskId: string, dispatchId: string):
    Promise<RecoveredIssueTaskEvidence | 'conflict' | null> {
    const stateManager = getStateManager();
    const current = await stateManager.getTaskState(taskId);
    if (!current) return null;
    if (current.taskId !== taskId || current.issueRef.durableDispatchId !== dispatchId) return 'conflict';
    const terminal = isTerminal(current.state) ? current
        : (await stateManager.updateTaskStateIfCurrentDetailed(taskId, taskStateExpectation(current), 'failed', {
            reason: INTERRUPTED_ISSUE_TASK, historyMetadata: { dispatchRecovery: true },
        }))?.state;
    if (!terminal || !isTerminal(terminal.state)) return 'conflict';
    return {
        state: terminal.state, timestamp: terminal.updatedAt,
        metadata: { ...terminal.history.at(-1)?.metadata, ...(terminal.prResult && { prResult: terminal.prResult }) },
    };
}
