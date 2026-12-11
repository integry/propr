import { AsyncLocalStorage } from 'node:async_hooks';

export type IssueExecutionEvidence = {
    taskId: string;
    /** A run attempt was admitted by the worker, even if a custom runtime never returns a receipt. */
    invoked: boolean;
    worktree?: string;
    activeRuntimeCalls: number;
    observedRuntimeCalls: number;
};

const context = new AsyncLocalStorage<IssueExecutionEvidence>();

export function withIssueExecutionEvidence<T>(evidence: IssueExecutionEvidence, operation: () => T): T {
    return context.run(evidence, operation);
}

export function observeIssueAgentInvocation(taskId: string, worktree: string): void {
    const current = context.getStore();
    if (current?.taskId === taskId) {
        current.worktree = worktree;
        current.invoked = true;
    }
}

/**
 * Track calls of the primary provider for this task, not probes, summary
 * generation, or other tasks in the worker. Errors and ambiguous returns
 * never count as stop receipts. Results are not interpreted as retry policy.
 */
type RunResult = { exitCode: number | null; outputIncomplete?: string };
export type StopEvidence = (result: RunResult, inspect: () => Promise<boolean>) => Promise<void>;

export async function witnessIssueRuntime<T extends RunResult>(
    taskId: string | undefined, worktree: string | undefined, launch: (observe: StopEvidence, starting: () => void) => Promise<T>,
): Promise<T> {
    const current = context.getStore();
    if (!current?.invoked || current.taskId !== taskId || !worktree || current.worktree !== worktree) return launch(async () => {}, () => {});
    current.observedRuntimeCalls++;
    let started = false;
    let confirmed = false;
    const result = await launch(async (returned, inspect) => {
        if (returned.exitCode === null || !Number.isInteger(returned.exitCode) || returned.exitCode < 0 || returned.outputIncomplete) return;
        try { confirmed = await inspect(); } catch { /* Missing proof keeps the slot occupied. */ }
    }, () => {
        if (!started) current.activeRuntimeCalls++;
        started = true;
    });
    if (started && confirmed) current.activeRuntimeCalls--;
    return result;
}

export function issueExecutionKnownStopped(evidence: IssueExecutionEvidence): boolean {
    return !evidence.invoked || (evidence.activeRuntimeCalls === 0 && evidence.observedRuntimeCalls > 0);
}
