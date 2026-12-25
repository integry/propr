import { queueRedisConnection, supportsCooldownSpool } from '../automaticCiSpoolRedis.js';
import { automaticCiOriginals } from './prCommentAutomaticCiOriginals.js';
import { DelayedError, type Job } from 'bullmq';
import { setTimeout as sleep } from 'node:timers/promises';
import type {
    AutomaticCiCooldownJob, AutomaticCiCooldownSpool, AutomaticCiSpoolComment, AutomaticCiSpoolLease,
    AutomaticCiSpoolScope, CommentJobData, JobResult, UnprocessedComment,
} from '@propr/core';

const CHECK_AGAIN_MS = 60_000;

export class AutomaticCiRouteChanged extends Error {
    constructor() {
        super('Automatic CI batch is waiting for its original model and reasoning route');
        this.name = 'AutomaticCiRouteChanged';
    }
}

/** Match legacy quota detection so an accepted overlay never falls into a generic retry. */
export function isAutomaticCiDeferralError(error: unknown): error is Error {
    return error instanceof Error && (error instanceof AutomaticCiRouteChanged
        || error.name === 'UsageLimitError' || error.message.includes('usage limit'));
}

export function assertAutomaticCiRoute(
    route: AutomaticCiCooldownJob['route'] | undefined, llm?: string | null, effort?: string,
): void {
    if (route && ((route.llm ?? null) !== (llm ?? null) || route.reasoningLevel !== effort)) throw new AutomaticCiRouteChanged();
}


type BatchHandle = {
    scope: AutomaticCiSpoolScope;
    lease: AutomaticCiSpoolLease;
    descriptor: AutomaticCiCooldownJob;
    correlationId?: string;
};

export type VerifiedAutomaticCiOverlay =
    | { status: 'current'; headSha: string; comment: UnprocessedComment }
    | { status: 'stale' }
    | { status: 'unverified' };

type Activation =
    | { status: 'missing' | 'skip' | 'expired' }
    | { status: 'wait'; when: number }
    | { status: 'ready'; handle: BatchHandle; overlay: UnprocessedComment[]; cohortIds: number[]; headSha?: string };

type WorkerJob = Pick<Job<CommentJobData>, 'id' | 'data' | 'token' | 'moveToDelayed'>;
type WorkerSpool = Pick<AutomaticCiCooldownSpool, 'claim' | 'seal' | 'readHandoff' | 'settleHandoff' | 'deferExecution' | 'withdraw'>;
type PrimaryState = 'primary-stopped' | 'primary-unavailable' | undefined;
type ExcludedSource = { id: number; throughRevision?: number };

function hasNonAutomaticIntent(data: CommentJobData): boolean {
    return Boolean((data.commandMode && data.commandMode !== 'default')
        || data.pluginCommand || data.systemAction || data.llmOverride || data.commandMeta || data.commandCommentId
        || data.ultrafixMeta || data.requestedModels?.length || data.agentAdmissionParent);
}

function fallbackHasOwnWork(data: CommentJobData): boolean {
    return Boolean(data.commentId || data.commentBody || data.comments?.length || data.claimedPendingComments?.length);
}

function validDescriptor(data: CommentJobData, descriptor: AutomaticCiCooldownJob): boolean {
    return Boolean(descriptor.route?.branchName && descriptor.primaryJobId !== descriptor.fallbackJobId
        && descriptor.expectedHeadSha && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(descriptor.expectedHeadSha)
        && descriptor.route.reasoningLevel === data.reasoningLevel && descriptor.route.branchName === data.branchName && (descriptor.route.llm ?? null) === (data.llm ?? null));
}

export function automaticCiBatchHandle(
    job: Pick<WorkerJob, 'id' | 'data'>, lockKey: string, lockToken: string,
): BatchHandle | undefined {
    const { automaticCiCooldown: descriptor, repoOwner, repoName, pullRequestNumber } = job.data;
    if (!descriptor || !job.id || !validDescriptor(job.data, descriptor) || hasNonAutomaticIntent(job.data)) return;
    if (descriptor.role !== 'primary' && descriptor.role !== 'fallback') return;
    if (job.id !== (descriptor.role === 'primary' ? descriptor.primaryJobId : descriptor.fallbackJobId)) return;
    if (descriptor.role === 'fallback' && fallbackHasOwnWork(job.data)) return;
    const scope = { repoOwner, repoName, pullRequestNumber, ...descriptor.route, generation: descriptor.generation };
    return { scope, lease: { jobId: job.id, lockKey, lockToken }, descriptor, correlationId: job.data.correlationId };
}

function exclusionsForHandoff(data: CommentJobData, result: JobResult): ExcludedSource[] | undefined {
    const originals = data.comments ?? [];
    if (result.status === 'cancelled' && (result.reason === 'comment_deleted' || result.reason === 'comment_edited')) {
        const id = result.automaticCiWithdrawnCommentId;
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return;
        const source = originals.find(comment => comment.id === id && comment.type === 'issue'
            && comment.automaticCiReport?.commentId === id);
        // Only the webhook's matching queued source can authorize source-only
        // handoff. Do not treat an unscoped abort as permission to run siblings.
        if (!source?.automaticCiReport) return;
        if (result.reason === 'comment_deleted') return [{ id }];
        const throughRevision = source.automaticCiReport.updatedAt;
        if (!Number.isSafeInteger(throughRevision) || throughRevision <= 0) return;
        return [{ id, throughRevision }];
    }
    if ((result.status === 'skipped' && result.reason === 'cancelled_predecessor_claims')
        || (result.automaticCiRecoveredPublication === true && (result.status === 'complete' || result.status === 'partial'))) {
        // This is whole-prior-claim disposition, not a single webhook abort.
        return originals.map(comment => ({ id: comment.id }));
    }
}

/** Called before successful queue acknowledgement, never on a thrown in-place delay.
 * A finished queue row alone is not authority: only an actual source withdrawal or
 * an already recovered publication may hand its independent reports to the registered wake. */
export async function finishAutomaticCiQueueAttempt(
    job: Pick<Job<CommentJobData>, 'id' | 'data' | 'queueQualifiedName' | 'token'>, result: JobResult,
    spool?: Pick<AutomaticCiCooldownSpool, 'finishQueueDelivery'>,
): Promise<void> {
    const handle = automaticCiBatchHandle(job, '', '');
    if (!handle) return;
    const fallback = handle.descriptor.role === 'fallback';
    if (fallback && result.status !== 'cancelled') return;
    if (!job.token) throw new Error('Finishing an automatic CI primary requires its active delivery lease');
    const excluded = fallback ? undefined : exclusionsForHandoff(job.data, result);
    if (!spool) {
        const { AutomaticCiCooldownSpool, getIssueQueue } = await import('@propr/core');
        const redis = await queueRedisConnection(await getIssueQueue());
        if (!redis || !supportsCooldownSpool(redis)) throw new Error('Automatic CI primary disposition requires the queue Redis connection');
        spool = new AutomaticCiCooldownSpool(redis);
    }
    const disposition = excluded ? 'handoff' : result.status === 'cancelled' ? 'withdraw' : 'retire';
    const originals = excluded && (result.reason === 'comment_deleted' || result.reason === 'comment_edited')
        ? automaticCiOriginals(job.data, handle.descriptor.expectedHeadSha!) : [];
    if (!originals) throw new Error('Could not prove the automatic CI withdrawal originals');
    await spool.finishQueueDelivery(handle.scope, {
        jobId: handle.lease.jobId, lockToken: job.token, queueQualifiedName: job.queueQualifiedName,
    }, { peerJobId: fallback ? handle.descriptor.primaryJobId : handle.descriptor.fallbackJobId, disposition,
        excluded: excluded ?? [], expectedHeadSha: handle.descriptor.expectedHeadSha, originals });
}

/** A thrown move may already have been accepted by BullMQ. Only a fresh,
 * positively active delivery with the original lock permits another move.
 * Read the native queue Redis lock, not the independent PR processing lease. */
export async function provesActiveAutomaticCiDelivery(
    job: Pick<Job<CommentJobData>, 'id' | 'token' | 'queueQualifiedName' | 'getState'>,
    expected: { jobId: string; token: string; queueQualifiedName: string }, signal: AbortSignal,
): Promise<boolean> {
    const matches = () => !signal.aborted && Boolean(expected.token && expected.queueQualifiedName)
        && job.id === expected.jobId && job.token === expected.token && job.queueQualifiedName === expected.queueQualifiedName;
    if (!matches()) return false;
    const prove = async () => {
        const { getIssueQueueRedis } = await import('@propr/core');
        const redis = await getIssueQueueRedis();
        return await job.getState() === 'active'
            && await redis.get(`${expected.queueQualifiedName}:${expected.jobId}:lock`) === expected.token;
    };
    const timer = new AbortController();
    try {
        return await Promise.race([prove(), sleep(1_000, false, { signal: timer.signal, ref: false })]) && matches();
    } catch { return false; }
    finally { timer.abort(); }
}

type PrimaryQueueRecord = Pick<Job<CommentJobData>, 'id' | 'data' | 'getState' | 'attemptsMade' | 'opts'>;
type PrimaryTaskRecord = {
    taskId: string; state: string; terminalReason?: string | null; correlationId?: string | null;
    issueRef: { repoOwner: string; repoName: string; number: number };
};

function sameResource(scope: AutomaticCiSpoolScope, target: { repoOwner: string; repoName: string }, number: number): boolean {
    return number === scope.pullRequestNumber && target.repoOwner.toLowerCase() === scope.repoOwner.toLowerCase()
        && target.repoName.toLowerCase() === scope.repoName.toLowerCase();
}

function samePrimaryDescriptor(
    { descriptor, scope }: BatchHandle, primary: PrimaryQueueRecord, task: PrimaryTaskRecord,
): boolean {
    const meta = primary.data.automaticCiCooldown;
    return Boolean(primary.id === descriptor.primaryJobId && meta?.role === 'primary'
        && meta.primaryJobId === descriptor.primaryJobId && meta.fallbackJobId === descriptor.fallbackJobId
        && meta.generation === descriptor.generation && meta.expectedHeadSha === descriptor.expectedHeadSha
        && meta.route.branchName === scope.branchName && (meta.route.llm ?? null) === (scope.llm ?? null)
        && meta.route.reasoningLevel === scope.reasoningLevel && primary.data.correlationId === task.correlationId
        && sameResource(scope, primary.data, primary.data.pullRequestNumber));
}

/** A missing queue row, a resumable FAILED run, or an unexplained cancellation is not positive fallback authority. */
export async function inspectAutomaticCiPrimary(
    handle: BatchHandle,
    getJob: (id: string) => Promise<PrimaryQueueRecord | undefined>,
    getTask: (id: string) => Promise<PrimaryTaskRecord | null>,
): Promise<PrimaryState> {
    const { descriptor, scope } = handle;
    const task = await getTask(descriptor.primaryJobId);
    if (!task || task.taskId !== descriptor.primaryJobId || !sameResource(scope, task.issueRef, task.issueRef.number)) return;
    const primary = await getJob(descriptor.primaryJobId);
    if (task.state === 'cancelled' && task.terminalReason === 'cancelled_by_user'
        && (handle.correlationId ?? null) === (task.correlationId ?? null)
        && (!primary || samePrimaryDescriptor(handle, primary, task))) return 'primary-stopped';
    if (!primary || !samePrimaryDescriptor(handle, primary, task)) return;
    if (task.state === 'failed' && await primary.getState() === 'failed'
        && primary.attemptsMade >= (primary.opts.attempts ?? 1)) return 'primary-unavailable';
}

type ActivationParams = {
    handle: BatchHandle;
    spool: WorkerSpool;
    readPrimary: (handle: BatchHandle) => Promise<PrimaryState>;
    verify: (scope: AutomaticCiSpoolScope, row: AutomaticCiSpoolComment) => Promise<VerifiedAutomaticCiOverlay>;
    checkActive: () => Promise<boolean>;
    /** Released cancelled claims read for this PR under the same processing lease. */
    releasedCancelledClaims?: ReadonlySet<number>;
    now?: () => number;
};

function waitForBatch(now: () => number): Activation {
    return { status: 'wait', when: now() + CHECK_AGAIN_MS };
}

async function obtainAutomaticCiClaim(params: ActivationParams) {
    const { handle, spool, readPrimary, checkActive } = params;
    const { scope, lease, descriptor } = handle;
    const claim = await spool.claim(scope, lease);
    if (descriptor.role !== 'fallback') return claim;
    const ownsSealed = (claim.status === 'sealed' || claim.status === 'closed') && claim.executionJobId === lease.jobId;
    if (claim.status !== 'primary-pending' && !ownsSealed) return claim;
    const primaryState = await readPrimary(handle);
    if (!await checkActive()) return claim.status === 'closed' ? claim : { status: 'inactive' } as const;
    if (ownsSealed) {
        if (primaryState === 'primary-stopped') {
            const settled = await spool.settleHandoff(scope, lease);
            if (settled.status !== 'terminal') throw new Error('Could not settle stopped automatic CI fallback');
            return { status: 'terminal', executionJobId: lease.jobId } as const;
        }
        return claim;
    }
    return primaryState ? spool.claim(scope, lease, { primaryState }) : claim;
}

async function readVerifiedOverlay(params: ActivationParams): Promise<Activation> {
    const { handle, spool, verify, checkActive, releasedCancelledClaims, now = Date.now } = params;
    const { scope, lease, descriptor } = handle;
    const handoff = await spool.readHandoff(scope, lease);
    if (handoff.status === 'terminal') return { status: 'skip' };
    if (handoff.status === 'closed') return { status: 'expired' };
    if (handoff.status === 'missing') return { status: descriptor.role === 'primary' ? 'missing' : 'skip' };
    if (handoff.status !== 'sealed') return waitForBatch(now);
    const overlay: UnprocessedComment[] = [];
    let headSha: string | undefined;
    for (const row of handoff.comments) {
        // A cancelled claim is ineligible even if this delivery had no
        // original inputs at the predecessor gate. Keep it in cohortIds
        // below so its raw body cannot return as a discussion prompt.
        if (releasedCancelledClaims?.has(row.id)) continue;
        const current = await verify(scope, row);
        if (current.status === 'unverified') return waitForBatch(now);
        if (current.status === 'stale') continue;
        if (headSha && current.headSha !== headSha) return waitForBatch(now);
        headSha = current.headSha;
        overlay.push(current.comment);
    }
    if (!await checkActive()) return { status: 'skip' };
    // Empty fallback does not invoke task activity/capacity/agent or external writes.
    if (!overlay.length && descriptor.role === 'fallback') {
        await spool.settleHandoff(scope, lease);
        return { status: 'skip' };
    }
    return { status: 'ready', handle, overlay, cohortIds: handoff.comments.map(row => row.id), headSha };
}

/** The current-PR lease, verified queue identity and durable ledger precede all prompt preparation. */
export async function activateAutomaticCiBatch(params: ActivationParams): Promise<Activation> {
    const { handle, spool, checkActive, now = Date.now } = params;
    if (!await checkActive()) return { status: 'skip' };
    const claim = await obtainAutomaticCiClaim(params);
    switch (claim.status) {
        case 'missing':
            return { status: handle.descriptor.role === 'primary' ? 'missing' : 'skip' };
        case 'deferred':
            return { status: 'wait', when: claim.resumeAt };
        case 'terminal':
        case 'inactive':
            return { status: 'skip' };
        case 'closed':
            return { status: claim.executionJobId === handle.lease.jobId ? 'expired' : 'skip' };
        case 'sealed':
            return claim.executionJobId === handle.lease.jobId ? readVerifiedOverlay(params) : { status: 'skip' };
        case 'claimed': {
            if (!await checkActive()) return { status: 'skip' };
            const sealed = await spool.seal(handle.scope, handle.lease, claim);
            if (sealed.status === 'changed') return waitForBatch(now);
            if (sealed.status !== 'sealed') throw new Error('Could not durably seal automatic CI batch ownership');
            return readVerifiedOverlay(params);
        }
        case 'wrong-owner':
        case 'lease-lost':
            throw new Error('Automatic CI batch ownership was not verified');
        default:
            return waitForBatch(now);
    }
}

/** A BullMQ delay must preserve the stable job ID and require the active queue token. */
export async function delayAutomaticCiJob(job: WorkerJob, when: number): Promise<never> {
    if (!job.token) throw new Error('Automatic CI defer requires the live queue token');
    await job.moveToDelayed(Math.max(when, Date.now() + 1_000), job.token);
    throw new DelayedError();
}

/** A budget pause while checking intent precedes all fallback execution. Do
 * not spend generic retry attempts or create a new delivery while GitHub is
 * unavailable. Keep the original marker and let the next pickup re-check it. */
export async function deferAutomaticCiFallbackPreflight(
    job: WorkerJob & Partial<Pick<Job<CommentJobData>, 'timestamp'>>, error: unknown,
): Promise<void> {
    if (automaticCiBatchHandle(job, '', '')?.descriptor.role !== 'fallback' || !job.timestamp) return;
    const { GitHubRateLimitError } = await import('@propr/core');
    if (!(error instanceof GitHubRateLimitError)) return;
    const when = Math.max(Date.now() + 1_000, error.retryAt);
    if (!await verifyFreshMissingCollector(job.timestamp, when)) return;
    await delayAutomaticCiJob(job, when);
}

export async function verifyFreshMissingCollector(timestamp: number, now = Date.now()): Promise<boolean> {
    const { MAX_AUTOMATIC_CI_COOLDOWN_MS, AUTOMATIC_CI_WAKE_SLACK_MS } = await import('@propr/core');
    // Without a ledger, only the transport's original, recent retry is still
    // eligible for exact source/head revalidation. Never revive older work.
    return Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp <= now
        && now - timestamp < MAX_AUTOMATIC_CI_COOLDOWN_MS + AUTOMATIC_CI_WAKE_SLACK_MS;
}

export async function retainAutomaticCiQuotaDelay(
    spool: WorkerSpool, handle: BatchHandle, when: number,
): Promise<'retained' | 'closed'> {
    const delayed = await spool.deferExecution(handle.scope, handle.lease, when);
    // Closed is an explicit refusal by the current sealed owner, not evidence
    // of a lost/missing lease or an infrastructure failure. Only it can end
    // the retry window without a further execution.
    if (delayed.status === 'closed') return 'closed';
    if (delayed.status !== 'deferred' && delayed.status !== 'duplicate') {
        throw new Error('Automatic CI batch could not retain its sealed ownership through the requested cooldown');
    }
    return 'retained';
}
