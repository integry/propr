/**
 * Per-agent capacity for automation report and action runs. Both claim their
 * run (`queued → running`, or the action task on an `acting` run) before they
 * execute, and a claimed run cannot be handed back to the queue, so the
 * direct agent's ceiling is checked before the claim. A saturated agent defers
 * the job: the run stays unclaimed, the worker is released, and the job is
 * woken when the alias frees up (or by its backoff timer).
 */
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { UnsupportedDotInvocationError, type AgentCapacityJobContext, type AgentRunJobData, type WorkerStateManager } from '@propr/core';
import { admitAgentCapacity, checkJobAgentCapacity, isAgentCapacityRefusal, persistAgentCapacityDeferral } from '../agentCapacityDeferral.js';

/** Checks the resolved agent's ceiling; throws AgentCapacityError when it is full. */
export type AgentRunCapacityCheck = (job: Job<AgentRunJobData>, agent: { alias: string; model?: string }, taskId?: string) => Promise<AgentCapacityJobContext | undefined>;

export const checkAgentRunCapacity: AgentRunCapacityCheck = async (job, { alias, model }, taskId) => {
    const context = await checkJobAgentCapacity(job, [{ agentAlias: alias, model, rejectDotFor: 'automation' }], { taskId });
    await admitAgentCapacity(job);
    return context;
};

/**
 * Runs before the claim. A saturated agent persists the deferral (timeline row
 * on the run's task, waiting-list entry) and rethrows the refusal for
 * `deferCapacityJob`. Policy refusal is terminal; ordinary capacity probe
 * errors keep their existing fallback to the execution path.
 */
export async function checkAgentRunCapacityBeforeClaim(options: {
    job: Job<AgentRunJobData>; taskId: string; log: Logger;
    resolved?: { alias: string; model?: string };
    check: AgentRunCapacityCheck;
    createReceipt: () => Promise<unknown>;
    stateManager: unknown;
}): Promise<{ capacity?: AgentCapacityJobContext; policyRefusal?: UnsupportedDotInvocationError }> {
    const { job, resolved, log } = options;
    let capacity: AgentCapacityJobContext | undefined;
    try {
        if (resolved) capacity = await options.check(job, resolved, options.taskId);
    } catch (error) {
        if (error instanceof UnsupportedDotInvocationError) return { policyRefusal: error };
        if (isAgentCapacityRefusal(error)) {
            await options.createReceipt();
            await persistAgentCapacityDeferral({
                job, error, taskId: options.taskId, correlatedLogger: log,
                stateManager: options.stateManager as Pick<WorkerStateManager, 'getTaskState' | 'updateHistoryMetadata' | 'updateTaskStateIfCurrent'>,
            });
            throw error;
        }
    }
    await options.createReceipt();
    return { capacity };
}
