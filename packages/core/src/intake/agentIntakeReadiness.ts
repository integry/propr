import type { Redis } from 'ioredis';
import type { ConnectIssueLabelBinding } from '../daemon/connectIssueLedgerReceipt.js';
import logger from '../utils/logger.js';
import type { DeliveryDisposition } from './routingWebSocketProtocol.js';

const reasons = {
    runtime_unavailable: 'no usable agent runtime is configured',
    agent_credentials_missing: 'no enabled agent has usable credentials',
    default_model_missing: 'no default model is configured for a runnable agent',
    worker_unavailable: 'no worker has reported agent readiness',
    worker_starting: 'the worker is still starting',
};

export type AgentIntakeBlocker = keyof typeof reasons;
/** Capture runs with no coding model can proceed through these capability-only states. */
export function isCodingAgentCapabilityBlocker(blocker: AgentIntakeBlocker | null | undefined): boolean {
    return blocker === 'agent_credentials_missing' || blocker === 'default_model_missing';
}
export type AgentIntakeReadiness = AgentIntakeBlocker | 'ready';
export type AgentIntakeTarget = { repository: string; number: number; kind: 'issue' | 'pr' };
export type DeferredIssueLabel = {
    repository: string; kind: 'issue'; number: number; issueId: number; trigger: string;
    senderId: string; observedAt: number; retryAt: number;
} & ({ reason: 'github_rate_limited' } | { reason: 'connect_intake_paused'; installationId: string; repositoryId: number });
export type DeferredIssueLabelSource = 'direct' | 'connect';
export type AgentIntakeSkip = (AgentIntakeTarget & { reason: AgentIntakeBlocker }) | DeferredIssueLabel;

/** Keep only the identity of a webhook observation for later verification,
 * not its body or permission to start a job. */
export async function retainDeferredIssueLabel(redis: Pick<Redis, 'zadd'>, entry: DeferredIssueLabel): Promise<void> {
    await redis.zadd(deferredKey(entry.reason === 'connect_intake_paused' ? 'connect' : 'direct'), 'NX', entry.retryAt, JSON.stringify(entry));
}

/** Restore readiness retention for a live offer without storing a billable
 * delivery or a payload. Recovery must prove this exact application again. */
export async function retainPausedConnectIssueLabel(
    redis: Pick<Redis, 'zadd'>, { installationId, repositoryId, repository, issueId, number, trigger, senderId, observedAt }: ConnectIssueLabelBinding,
    blocker: AgentIntakeBlocker,
): Promise<DeliveryDisposition> {
    await retainDeferredIssueLabel(redis, {
        kind: 'issue', repository, issueId, number, trigger, senderId, observedAt, installationId, repositoryId,
        // Stable across redelivery, including after a lost ignored ACK.
        retryAt: observedAt, reason: 'connect_intake_paused',
    });
    return { status: 'ignored', reason: blocker };
}

const deferredKey = (source: DeferredIssueLabelSource) => `system:agent-intake:deferred-${source}-issues`;

/** Oldest due work first. Moving an inconclusive receipt's score back gives
 * every untouched receipt a chance; no item is popped while being checked. */
export async function readDueDeferredIssueLabels(redis: Pick<Redis, 'zrangebyscore'>, now: number, limit: number, source: DeferredIssueLabelSource = 'direct'): Promise<Array<{ member: string; receipt: DeferredIssueLabel }>> {
    const due = await redis.zrangebyscore(deferredKey(source), '-inf', now, 'LIMIT', 0, limit);
    return due.map(member => ({ member, receipt: JSON.parse(member) as DeferredIssueLabel }));
}

export async function settleDeferredIssueLabel(redis: Pick<Redis, 'zadd' | 'zrem'>, member: string, nextCheck?: number, source: DeferredIssueLabelSource = 'direct'): Promise<void> {
    if (nextCheck === undefined) await redis.zrem(deferredKey(source), member);
    else await redis.zadd(deferredKey(source), 'XX', nextCheck, member);
}

const WORKERS_KEY = 'system:agent-intake:workers';
const states = [...Object.keys(reasons), 'ready'];
const skippedKey = (kind: AgentIntakeTarget['kind']): string => `system:agent-intake:skipped:${kind}`;

export function agentIntakePausedMessage(reason: AgentIntakeBlocker): string {
    return `ProPR is ignoring labeled issues and PR follow-ups because ${reasons[reason]}.`;
}

export function agentIntakeSkipMessage({ repository, number, reason }: AgentIntakeSkip): string {
    if (reason === 'github_rate_limited') return `Deferred ${repository}#${number} while the GitHub API is paused.`;
    if (reason === 'connect_intake_paused') return `Deferred ${repository}#${number} while ProPR intake is paused.`;
    return `Skipped ${repository}#${number} because ${reasons[reason]}.`;
}

export async function publishAgentIntakeReadiness(
    redis: Pick<Redis, 'multi'>, workerId: string, readiness: AgentIntakeReadiness | null,
): Promise<void> {
    const now = Date.now();
    const update = redis.multi()
        .zremrangebyscore(WORKERS_KEY, '-inf', now)
        .zrem(WORKERS_KEY, ...states.map(state => `${workerId}|${state}`));
    if (readiness !== null) update.zadd(WORKERS_KEY, now + 90_000, `${workerId}|${readiness}`);
    await update.exec();
}

export async function readAgentIntakeBlocker(redis: Pick<Redis, 'zrangebyscore'>): Promise<AgentIntakeBlocker | null> {
    const live = await redis.zrangebyscore(WORKERS_KEY, `(${Date.now()}`, '+inf');
    const observed = new Set(live.map(member => member.split('|')[1]));
    if (observed.has('ready')) return null;
    // Report the worker that got furthest through configuration.
    if (observed.has('default_model_missing')) return 'default_model_missing';
    if (observed.has('agent_credentials_missing')) return 'agent_credentials_missing';
    if (observed.has('runtime_unavailable')) return 'runtime_unavailable';
    if (observed.has('worker_unavailable')) return 'worker_unavailable';
    // Every live worker is still on its first readiness evaluation.
    if (observed.has('worker_starting')) return 'worker_starting';
    return 'worker_unavailable';
}

/**
 * The blocker that should make intake skip a delivery. A worker that has not
 * finished its first readiness evaluation is no reason to drop work: intake
 * queues it, and the worker holds the job until it reports `ready`.
 */
export function agentIntakeSkipBlocker(blocker: AgentIntakeBlocker | null | undefined): AgentIntakeBlocker | null {
    return blocker && blocker !== 'worker_starting' ? blocker : null;
}

export async function readAgentIntakeSkipBlocker(redis: Pick<Redis, 'zrangebyscore'>): Promise<AgentIntakeBlocker | null> {
    return agentIntakeSkipBlocker(await readAgentIntakeBlocker(redis));
}

export async function skipAgentIntake(
    redis: Pick<Redis, 'zadd' | 'zremrangebyrank'>, target: AgentIntakeTarget, reason: AgentIntakeBlocker,
): Promise<DeliveryDisposition> {
    const skip = { repository: target.repository.toLowerCase(), number: target.number, kind: target.kind, reason };
    const key = skippedKey(skip.kind);
    const added = await redis.zadd(key, 'NX', Date.now(), JSON.stringify(skip));
    if (added) {
        logger.warn(skip, agentIntakeSkipMessage(skip));
        // PR records are for attention only. Issue records stay until the
        // recovery scan checks their current labels and intent.
        if (skip.kind === 'pr') await redis.zremrangebyrank(key, 0, -1001);
    }
    return { status: 'ignored', reason };
}

export async function readAgentIntakeSkips(
    redis: Pick<Redis, 'zrevrange'>, kind: AgentIntakeTarget['kind'], limit?: number, includeDeferred = true,
): Promise<Array<{ member: string; skip: AgentIntakeSkip }>> {
    const end = limit === undefined ? -1 : limit - 1;
    const skipped = await redis.zrevrange(skippedKey(kind), 0, end);
    const members = includeDeferred && kind === 'issue'
        ? [...skipped, ...await redis.zrevrange(deferredKey('direct'), 0, end), ...await redis.zrevrange(deferredKey('connect'), 0, end)].slice(0, limit) : skipped;
    return members.map(member => ({ member, skip: JSON.parse(member) as AgentIntakeSkip }));
}

export async function clearAgentIntakeIssueSkips(redis: Pick<Redis, 'zrem'>, members: string[]): Promise<void> {
    if (members.length) await redis.zrem(skippedKey('issue'), ...members);
}
