import { AsyncLocalStorage } from 'node:async_hooks';
import type { StopEvidence } from './issueExecutionEvidence.js';

type Scope = { draftId: string; runId: string; pending: Set<object>; completed: number; sealed: boolean };
const current = new AsyncLocalStorage<Scope>();

/** A planner operation's exact invocation scope, not a reconstruction from status or time. */
export async function withPlannerRuntimeEvidence<T>(draftId: string, runId: string, operation: () => Promise<T>): Promise<T> {
    const scope: Scope = { draftId, runId, pending: new Set(), completed: 0, sealed: false };
    try { return await current.run(scope, operation); }
    finally { scope.sealed = true; }
}

export function plannerRuntimeKnownStopped(draftId: string, runId: string, requireInvocation = false): boolean {
    const scope = current.getStore();
    return !!scope && scope.draftId === draftId && scope.runId === runId && scope.pending.size === 0 && (!requireInvocation || scope.completed > 0);
}

export function sealPlannerRuntimeEvidence(draftId: string, runId: string, requireInvocation = false): boolean {
    if (!plannerRuntimeKnownStopped(draftId, runId, requireInvocation)) return false;
    current.getStore()!.sealed = true;
    return true;
}

/** Reserve before a runtime can launch. An ambiguous launch/exit is never
 * cleared by a later successful fallback or by a caller catching its error. */
export function beginPlannerRuntimeCall(): (() => void) | undefined {
    const scope = current.getStore();
    if (!scope) return undefined;
    if (scope.sealed) throw new Error('Planner operation already sealed; no further model launches');
    const call = {};
    scope.pending.add(call);
    return () => { if (scope.pending.delete(call)) scope.completed++; };
}

type RunResult = { exitCode: number | null; outputIncomplete?: string };
export type FailedStopEvidence = (inspect: () => Promise<boolean>) => Promise<void>;

export async function witnessPlannerRuntime<T extends RunResult>(
    launch: (observe: StopEvidence, starting: () => void, observeFailure?: FailedStopEvidence) => Promise<T>,
    observeIssue: StopEvidence, startingIssue: () => void,
): Promise<T> {
    if (!current.getStore()) return launch(observeIssue, startingIssue);
    let complete: (() => void) | undefined;
    let stopped = false;
    let failedStopped = false;
    try {
        const returned = await launch(async (result, inspect) => {
            let inspected: Promise<boolean> | undefined;
            const once = () => inspected ??= Promise.resolve().then(inspect);
            await observeIssue(result, once);
            if (result.exitCode !== null && Number.isInteger(result.exitCode) && result.exitCode >= 0 && !result.outputIncomplete) {
                stopped = await once().catch(() => false);
            }
        }, () => {
            complete ??= beginPlannerRuntimeCall();
            startingIssue();
        }, async inspect => { failedStopped = await inspect().catch(() => false); });
        // The entire provider wrapper (workspace/credentials/release) returned,
        // not just its wait() promise. Never clear an uncertain call.
        if (stopped) complete?.();
        return returned;
    } catch (error) {
        // Only the provider's explicit post-cleanup stop observation can
        // settle an exceptional return, not the exception itself.
        if (failedStopped) complete?.();
        throw error;
    }
}
