import type { AgentCapacityDeferralData, WorkerStateManager } from '@propr/core';
import type { Logger } from 'pino';
import type { AgentCapacityRequest } from './agentCapacityDeferral.js';
import { nextCapacityDeferral, recordCapacityDeferral } from './capacityDeferral.js';

const MAX_SUBSCRIPTION_DEFERRALS = 8;
const MAX_WAIT_STEP_MS = 60_000;

type DeferrableUsageJob<T extends AgentCapacityDeferralData> = {
    data: T; updateData(data: T): Promise<unknown>;
};

export function isSubscriptionUsageRefusal(error: unknown): boolean {
    return (error as { name?: unknown } | null)?.name === 'SubscriptionUsageWaitError';
}

/**
 * Check only pools with a subscription cap and only before launch. The
 * assertion neither selects a member nor advances a round-robin cursor.
 * If telemetry is still missing after the wait budget, refuse the run instead of deferring again.
 */
export async function checkQueuedSubscriptionUsage(
    job: { data: AgentCapacityDeferralData },
    requested: AgentCapacityRequest[] | (() => Promise<AgentCapacityRequest[]>),
    options: {
        taskId?: string;
        loadConfigs?: typeof import('@propr/core').loadSyntheticAgents;
        getRegistry?: () => Promise<Pick<import('@propr/core').AgentRegistry, 'beginRoutingSession'>>;
    } = {},
): Promise<void> {
    const waitBudgetExhausted = (job.data.subscriptionUsageDeferrals ?? 0) >= MAX_SUBSCRIPTION_DEFERRALS;
    const loadConfigs = options.loadConfigs ?? (await import('@propr/core')).loadRoutableAgents;
    // Some small worker fixtures do not load the package's configuration API.
    if (!loadConfigs) return;
    const capped = new Set((await loadConfigs()).filter(config => config.enabled && ('providerAccountType' in config || config.models.some(model =>
        model.enabled && model.members.some(member => member.enabled && member.usageLimits)))).map(config => config.alias));
    if (!capped.size) return;
    const requests = (typeof requested === 'function' ? await requested() : requested).filter(request => capped.has(request.agentAlias));
    if (!requests.length) return;
    const registry = options.getRegistry ? await options.getRegistry() : (await import('@propr/core')).AgentRegistry.getInstance();
    if (!options.getRegistry && 'ensureInitialized' in registry && typeof registry.ensureInitialized === 'function') await registry.ensureInitialized();
    await Promise.all(requests.map(async request => {
        const previous = job.data.agentCapacitySelections?.find(item => item.requestedAlias === request.agentAlias && (item.requestedModel ?? '') === (request.model ?? ''));
        const session = registry.beginRoutingSession({ requestedAgentAlias: request.agentAlias, requestedModel: request.model,
            ...(options.taskId ? { taskId: options.taskId } : {}), ...(previous?.accountScope ? { pinnedMemberId: previous.memberId, pinnedAccountScope: previous.accountScope, pinnedDirectAlias: previous.directAlias } : {}), preflightOnly: true,
            ...(request.rejectDotFor ? { rejectDotFor: request.rejectDotFor } : {}), });
        try {
            await session.assertSubscriptionUsageAvailable();
        } catch (error) {
            if (waitBudgetExhausted && isSubscriptionUsageRefusal(error)) {
                throw new Error('Subscription usage remains unavailable after ' + MAX_SUBSCRIPTION_DEFERRALS + ' retries. Check Agent Tank telemetry.');
            }
            throw error;
        }
    }));
}

export async function persistSubscriptionUsageDeferral<T extends AgentCapacityDeferralData>({
    job, error, correlatedLogger, extraData, stateManager, taskId, onPersistFailure, now = Date.now(),
}: {
    job: DeferrableUsageJob<T>; error: unknown; correlatedLogger: Logger; extraData?: Partial<T>;
    stateManager?: Pick<WorkerStateManager, 'getTaskState' | 'updateHistoryMetadata' | 'updateTaskStateIfCurrent'>;
    taskId?: string; onPersistFailure?(error: Error): Promise<void>; now?: number;
}): Promise<void> {
    const { deferrals, retryAt: proposedRetryAt } = nextCapacityDeferral(job.data.subscriptionUsageDeferrals, { now });
    const retryAt = Math.min(proposedRetryAt, now + MAX_WAIT_STEP_MS);
    try {
        await job.updateData({ ...job.data, ...extraData, subscriptionUsageDeferrals: deferrals, subscriptionUsageRetryAt: retryAt });
    } catch (failure) {
        if (onPersistFailure) await onPersistFailure(failure as Error);
        throw failure;
    }
    const reason = error instanceof Error ? error.message : 'Waiting for fresh subscription usage';
    correlatedLogger.info({ taskId, reason: 'subscription_telemetry', deferrals, retryAt }, reason);
    if (stateManager && taskId) {
        await recordCapacityDeferral({ kind: 'subscription_usage', stateManager: stateManager as WorkerStateManager, taskId,
            correlatedLogger, deferrals, retryAt, reason });
    }
}
