/**
 * Queue-job side of per-agent capacity (`PROPR_AGENT_RUN_ALIAS_LIMITS`).
 *
 * A job checks its direct agent's ceiling as soon as that agent is known and,
 * when it is full, persists an agent-capacity deferral and throws
 * AgentCapacityError; `deferCapacityJob` then moves the same job to delayed and
 * releases the worker, exactly like a repository capacity refusal. The atomic
 * acquire at container create stays authoritative.
 *
 * Subscription telemetry deferrals are independent of per-agent capacity and
 * never join its waiter lists. `@propr/core` values are imported lazily: suites
 * that mock it with a fixed export list load this module indirectly.
 */
import type { AgentCapacityDeferralData, AgentCapacityJobContext, AgentCapacityReservation, WorkerStateManager } from '@propr/core';
import type { Logger } from 'pino';
import { nextCapacityDeferral, recordCapacityDeferral } from './capacityDeferral.js';
import { checkQueuedSubscriptionUsage, isSubscriptionUsageRefusal, persistSubscriptionUsageDeferral } from './subscriptionUsageDeferral.js';

type CapacityJob<T extends AgentCapacityDeferralData> = {
    data: T; updateData(data: T): Promise<unknown>; queueName?: string; id?: string | null;
};

export interface AgentCapacityRequest { agentAlias: string; model?: string; rejectDotFor?: import('@propr/core').RestrictedDotInvocation }

interface RoutingRegistry { beginRoutingSession: Parameters<typeof import('@propr/core').reserveAgentCapacity>[0]['beginRoutingSession'] }

const core = () => import('@propr/core');

/**
 * How long a deferrable job that passed its pre-check may wait at the
 * authoritative acquire (it lost the race to another launch) before it gives
 * its worker back. Only job types that have done nothing user-visible by then
 * opt in.
 */
export const JOB_AGENT_CAPACITY_RACE_WAIT_MS = 30_000;

export const CLEARED_AGENT_CAPACITY_DEFERRAL: AgentCapacityDeferralData = {
    agentCapacityDeferrals: undefined, agentCapacityRetryAt: undefined, agentCapacityWaitingSince: undefined, agentCapacityAliases: undefined,
};

/**
 * The wait `admitAgentCapacity` ended: its count, when it began and the
 * synthetic members it chose. A job whose authoritative acquire can still turn
 * a lost race into a deferral passes it back to `persistAgentCapacityDeferral`,
 * so that refusal continues the same wait instead of starting a new one.
 */
export type AdmittedAgentCapacityWait = Pick<AgentCapacityDeferralData, 'agentCapacityDeferrals' | 'agentCapacityWaitingSince' | 'agentCapacitySelections'>;

function waiterOf(job: { queueName?: string; id?: string | null }): string | undefined {
    return job.queueName && job.id ? JSON.stringify([job.queueName, job.id]) : undefined;
}

async function defaultRegistry(): Promise<RoutingRegistry> {
    const { AgentRegistry } = await core();
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();
    return registry;
}

function sameRequest(selection: { requestedAlias: string; requestedModel?: string }, request: AgentCapacityRequest): boolean {
    return selection.requestedAlias === request.agentAlias && (selection.requestedModel ?? '') === (request.model ?? '');
}

/**
 * Checks capacity for every agent request the job is about to run. Synthetic
 * requests select their member now (a saturated member of the tier is skipped
 * for one with room) and that choice is stored on the job, so a re-entered job
 * reuses it instead of selecting, and advancing the round-robin cursor, again.
 * Throws AgentCapacityError naming the saturated direct aliases. Returns the
 * context to run the job's agents under (pins for the chosen members), or
 * undefined when no per-agent policy is configured. A capped pool with
 * temporarily unusable telemetry can defer before any physical selection.
 */
export async function checkJobAgentCapacity<T extends AgentCapacityDeferralData>(
    job: CapacityJob<T>, requested: AgentCapacityRequest[] | (() => Promise<AgentCapacityRequest[]>), options: { registry?: RoutingRegistry; raceWaitMs?: number; taskId?: string; usage?: Parameters<typeof checkQueuedSubscriptionUsage>[2] } = {},
): Promise<(AgentCapacityJobContext & { reservations: AgentCapacityReservation[] }) | undefined> {
    let resolved: AgentCapacityRequest[] | undefined;
    const resolveOnce = async () => resolved ??= typeof requested === 'function' ? await requested() : requested;
    await checkQueuedSubscriptionUsage(job, resolveOnce, { ...options.usage, taskId: options.taskId });
    if (!process.env.PROPR_AGENT_RUN_ALIAS_LIMITS?.trim()) return undefined;
    const capacity = await core();
    if (!capacity.agentCapacityPolicyConfigured()) return undefined;
    const registry = options.registry ?? await defaultRegistry();
    // Resolved only with a policy, so jobs without one never resolve their agent early.
    const requests = await resolveOnce();
    const previous = job.data.agentCapacitySelections ?? [];
    const reservations: AgentCapacityReservation[] = [];
    const saturated: string[] = [];
    const ceilings: Record<string, number> = {};
    for (const request of requests) {
        const pinned = previous.find(selection => sameRequest(selection, request));
        try {
            const reservation = await capacity.reserveAgentCapacity(registry, { ...request, taskId: options.taskId, pinnedMemberId: pinned?.memberId, pinnedAccountScope: pinned?.accountScope, pinnedDirectAlias: pinned?.directAlias });
            if (reservation) reservations.push(reservation);
        } catch (error) {
            if (!capacity.isAgentCapacityError(error)) throw error;
            saturated.push(...error.aliases);
            Object.assign(ceilings, error.ceilings);
        }
    }
    // Kept for a re-entry (this deferral, or a later capacity wait before the agents run).
    const chosen = reservations.filter(reservation => reservation.memberId)
        .map(({ requestedAlias, requestedModel, directAlias, memberId, accountScope }) => ({ requestedAlias, ...(requestedModel ? { requestedModel } : {}), directAlias, memberId, ...(accountScope ? { accountScope } : {}) }));
    const selections = [...previous.filter(selection => !chosen.some(kept => sameRequest(selection, { agentAlias: kept.requestedAlias, model: kept.requestedModel }))), ...chosen];
    if (JSON.stringify(selections) !== JSON.stringify(previous)) await job.updateData({ ...job.data, agentCapacitySelections: selections });
    if (saturated.length) throw new capacity.AgentCapacityError([...new Set(saturated)], ceilings);
    const nativeScopes = new Map(reservations.flatMap(r => r.accountScope ? [[`${r.requestedAlias}:${r.requestedModel ?? ''}`, r.accountScope] as const] : []));
    return { reservations, pins: capacity.agentCapacityPins(reservations), ...(nativeScopes.size ? { accountScopes: nativeScopes } : {}), ...(options.raceWaitMs === undefined ? {} : { raceWaitMs: options.raceWaitMs }) };
}

/** The direct aliases a refusal names (an AgentCapacityError). */
function refusedAliases(error: unknown): string[] {
    const aliases = (error as { aliases?: unknown }).aliases;
    return Array.isArray(aliases) ? aliases.filter((alias): alias is string => typeof alias === 'string') : [];
}

/**
 * Each refused alias with its ceiling: the refusal's own, else the configured
 * one (a refusal raised by routing may not carry it). A Map, so an alias named
 * `constructor` never reads an inherited property.
 */
function refusalCeilings(error: unknown, capacity: Awaited<ReturnType<typeof core>>): Map<string, number> {
    const ceilings = ((error as { ceilings?: Record<string, number> }).ceilings) ?? {};
    const result = new Map<string, number>();
    for (const alias of refusedAliases(error)) {
        // Suites that mock `@propr/core` with a fixed export list may not provide the lookup.
        const ceiling = Object.hasOwn(ceilings, alias) ? ceilings[alias]
            : typeof capacity.agentAliasCeiling === 'function' ? capacity.agentAliasCeiling(alias) : undefined;
        if (typeof ceiling === 'number') result.set(alias, ceiling);
    }
    return result;
}

/** The timeline line: which agent the job waits for, and that agent's ceiling. */
function refusalReason(aliases: string[], ceilings: Map<string, number>): string {
    const names = aliases.map(alias => ceilings.has(alias) ? `${alias} (limit ${ceilings.get(alias)})` : alias);
    return `Waiting for agent capacity${names.length ? `: ${names.join(', ')}` : ''}`;
}

/**
 * Durably store an agent-capacity refusal on the same job, join the waiting
 * list of every refused alias (oldest first), leave the lists of aliases that
 * no longer block it, and explain the wait on the task
 * timeline: one row per wait, updated in place. Call before unwinding locks and
 * claims, then rethrow so `deferCapacityJob` delays the job. A refusal that
 * cannot be stored ends this attempt through `onPersistFailure`.
 *
 * `resumed` is the wait an earlier `admitAgentCapacity` of this delivery ended
 * (a lost race at the authoritative acquire): the refusal keeps its count, its
 * place on the waiting lists and its synthetic members, so the re-entered job
 * neither selects (advancing the round-robin cursor) again nor waits as a newcomer.
 */
export async function persistAgentCapacityDeferral<T extends AgentCapacityDeferralData>(options: {
    job: CapacityJob<T>; error: unknown; correlatedLogger: Logger; extraData?: Partial<T>;
    stateManager?: Pick<WorkerStateManager, 'getTaskState' | 'updateHistoryMetadata' | 'updateTaskStateIfCurrent'>; taskId?: string;
    onPersistFailure?(error: Error): Promise<void>;
    resumed?: AdmittedAgentCapacityWait;
    now?: number;
}): Promise<void> {
    if (isSubscriptionUsageRefusal(options.error)) return persistSubscriptionUsageDeferral(options);
    const { job, error, correlatedLogger } = options;
    const capacity = await core();
    const now = options.now ?? Date.now();
    const aliases = refusedAliases(error);
    const resumed = options.resumed ?? {};
    const since = job.data.agentCapacityWaitingSince ?? resumed.agentCapacityWaitingSince ?? now;
    const selections = job.data.agentCapacitySelections ?? resumed.agentCapacitySelections;
    // Lists this job already sits on: the aliases its stored refusal names (admission left them all).
    const previous = job.data.agentCapacityAliases ?? [];
    await capacity.registerAgentCapacityWaiter(aliases, waiterOf(job), since);
    const next = nextCapacityDeferral(job.data.agentCapacityDeferrals ?? resumed.agentCapacityDeferrals, { now });
    const deferrals = next.deferrals;
    let retryAt = next.retryAt;
    // A holder released between the pre-check and joining the list cannot have woken this job.
    if (aliases.length && (await Promise.all(aliases.map(alias => capacity.agentAliasHasCapacity(alias)))).every(Boolean)) retryAt = now + 250;
    try {
        await job.updateData({
            ...job.data, ...options.extraData, ...(selections ? { agentCapacitySelections: selections } : {}),
            agentCapacityDeferrals: deferrals, agentCapacityRetryAt: retryAt, agentCapacityWaitingSince: since, agentCapacityAliases: aliases,
        });
    } catch (persistError) {
        // The stored data still names the previous aliases; leave only the lists this attempt joined.
        await capacity.forgetAgentCapacityWaiter(aliases.filter(alias => !previous.includes(alias)), waiterOf(job));
        if (options.onPersistFailure) await options.onPersistFailure(persistError as Error);
        throw persistError;
    }
    // No longer blocked by an alias the previous refusal named: leave its list, so
    // its released capacity wakes the jobs that still wait for it.
    const obsolete = previous.filter(alias => !aliases.includes(alias));
    if (obsolete.length) await capacity.forgetAgentCapacityWaiter(obsolete, waiterOf(job));
    correlatedLogger.info({ taskId: options.taskId, aliases, reason: 'agent_capacity', deferrals, retryAt: new Date(retryAt).toISOString() }, 'Deferred job until its agent has capacity');
    if (options.stateManager && options.taskId) {
        const ceilings = refusalCeilings(error, capacity);
        await recordCapacityDeferral({
            kind: 'agent', stateManager: options.stateManager as WorkerStateManager, taskId: options.taskId, correlatedLogger,
            deferrals, retryAt, reason: refusalReason(aliases, ceilings),
            metadata: { agentCapacityAliases: aliases, agentCapacityCeilings: Object.fromEntries(ceilings) },
        });
    }
}

/**
 * The job proceeds: end its agent-capacity wait (counters and waiting-list
 * entries). `keepSelections` retains the chosen synthetic members until the
 * agents actually run, for jobs that can still wait on repository capacity.
 * Returns the wait it ended, for a job that can still lose the race at the
 * authoritative acquire (see `persistAgentCapacityDeferral`'s `resumed`).
 */
export async function admitAgentCapacity<T extends AgentCapacityDeferralData>(job: CapacityJob<T>, options: { keepSelections?: boolean } = {}): Promise<AdmittedAgentCapacityWait> {
    const { agentCapacityDeferrals, agentCapacityWaitingSince, agentCapacitySelections, agentCapacityAliases: waiting } = job.data;
    const ended = { agentCapacityDeferrals, agentCapacityWaitingSince, agentCapacitySelections };
    const stale = !options.keepSelections && agentCapacitySelections !== undefined;
    if (!agentCapacityDeferrals && !waiting?.length && !stale && !job.data.subscriptionUsageDeferrals) return ended;
    if (waiting?.length) await (await core()).forgetAgentCapacityWaiter(waiting, waiterOf(job));
    await job.updateData({ ...job.data, ...CLEARED_AGENT_CAPACITY_DEFERRAL, subscriptionUsageDeferrals: undefined, subscriptionUsageRetryAt: undefined, ...(options.keepSelections ? {} : { agentCapacitySelections: undefined }) });
    return ended;
}

/** Runs the job's agents with the pre-check's pinned members (and race bound); a no-op context without a policy. */
export async function runWithJobAgentCapacity<T>(context: AgentCapacityJobContext | undefined, operation: () => Promise<T>): Promise<T> {
    if (!context) return operation();
    return (await core()).runWithAgentCapacityContext(context, operation);
}

/**
 * Retry the same physical acquire without charging alias contention against
 * the reviewer/scout timeout. Never re-run analysis, routing or publication.
 */
export async function runReviewAnalysis<T>(operation: () => Promise<T>): Promise<T> {
    if (!process.env.PROPR_AGENT_RUN_ALIAS_LIMITS?.trim()) return operation();
    return runWithJobAgentCapacity({ reviewAnalysis: true }, operation);
}

/**
 * A deferrable refusal (AgentCapacityError), by name; see the module comment.
 * An AgentCapacityWaitTimeoutError (the caller's own timeout expired while
 * waiting) is reported as a capacity wait, not deferred.
 */
export function isAgentCapacityRefusal(error: unknown): boolean {
    return (error as { name?: unknown } | null)?.name === 'AgentCapacityError' || isSubscriptionUsageRefusal(error);
}
