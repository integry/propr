import { DelayedError, type Job } from 'bullmq';
import type {
    AutomaticCiCooldownJob, AutomaticCiCooldownSpool, AutomaticCiSpoolComment, AutomaticCiSpoolLease,
    AutomaticCiSpoolScope, CommentJobData, UnprocessedComment,
} from '@propr/core';

const CHECK_AGAIN_MS = 60_000;

type BatchHandle = {
    scope: AutomaticCiSpoolScope;
    lease: AutomaticCiSpoolLease;
    descriptor: AutomaticCiCooldownJob;
};

export type VerifiedAutomaticCiOverlay =
    | { status: 'current'; headSha: string; comment: UnprocessedComment }
    | { status: 'stale' }
    | { status: 'unverified' };

type Activation =
    | { status: 'legacy' | 'skip' }
    | { status: 'wait'; when: number }
    | { status: 'ready'; handle: BatchHandle; overlay: UnprocessedComment[]; headSha?: string };

type WorkerJob = Pick<Job<CommentJobData>, 'id' | 'data' | 'token' | 'moveToDelayed'>;
type WorkerSpool = Pick<AutomaticCiCooldownSpool, 'claim' | 'seal' | 'readHandoff' | 'settleHandoff' | 'deferExecution' | 'withdraw'>;
type PrimaryState = 'primary-stopped' | 'primary-unavailable' | undefined;

export function automaticCiBatchHandle(
    job: Pick<WorkerJob, 'id' | 'data'>, lockKey: string, lockToken: string,
): BatchHandle | undefined {
    const { automaticCiCooldown: descriptor, repoOwner, repoName, pullRequestNumber } = job.data;
    if (!descriptor || !job.id || !descriptor.route?.branchName || descriptor.primaryJobId === descriptor.fallbackJobId
        || !descriptor.expectedHeadSha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(descriptor.expectedHeadSha)
        || descriptor.route.branchName !== job.data.branchName || (descriptor.route.llm ?? null) !== (job.data.llm ?? null)
        || (job.data.commandMode && job.data.commandMode !== 'default')
        || job.data.pluginCommand || job.data.systemAction || job.data.llmOverride || job.data.commandMeta
        || job.data.commandCommentId || job.data.ultrafixMeta || job.data.requestedModels?.length
        || job.data.agentAdmissionParent) return;
    if (descriptor.role !== 'primary' && descriptor.role !== 'fallback') return;
    if (job.id !== (descriptor.role === 'primary' ? descriptor.primaryJobId : descriptor.fallbackJobId)) return;
    if (descriptor.role === 'fallback' && (job.data.commentId || job.data.commentBody
        || job.data.comments?.length || job.data.claimedPendingComments?.length)) return;
    const scope = { repoOwner, repoName, pullRequestNumber, ...descriptor.route, generation: descriptor.generation };
    return { scope, lease: { jobId: job.id, lockKey, lockToken }, descriptor };
}

type PrimaryQueueRecord = Pick<Job<CommentJobData>, 'id' | 'data' | 'getState' | 'attemptsMade' | 'opts'>;
type PrimaryTaskRecord = {
    taskId: string; state: string; terminalReason?: string | null; correlationId?: string | null;
    issueRef: { repoOwner: string; repoName: string; number: number };

};

/** A missing queue row, a resumable FAILED run, or an unexplained cancellation is not positive fallback authority. */
export async function inspectAutomaticCiPrimary(
    { descriptor, scope }: BatchHandle,
    getJob: (id: string) => Promise<PrimaryQueueRecord | undefined>,
    getTask: (id: string) => Promise<PrimaryTaskRecord | null>,
): Promise<PrimaryState> {
    const task = await getTask(descriptor.primaryJobId);
    if (!task || task.taskId !== descriptor.primaryJobId || task.issueRef.number !== scope.pullRequestNumber
        || task.issueRef.repoOwner.toLowerCase() !== scope.repoOwner.toLowerCase()
        || task.issueRef.repoName.toLowerCase() !== scope.repoName.toLowerCase()) return;
    const primary = await getJob(descriptor.primaryJobId);
    if (task.state === 'cancelled' && task.terminalReason === 'cancelled_by_user'
        && (!primary || primary.data.correlationId === task.correlationId)) return 'primary-stopped';
    const meta = primary?.data.automaticCiCooldown;
    if (!primary || primary.id !== descriptor.primaryJobId || !meta || meta.role !== 'primary'
        || meta.primaryJobId !== descriptor.primaryJobId || meta.fallbackJobId !== descriptor.fallbackJobId
        || meta.generation !== descriptor.generation || meta.expectedHeadSha !== descriptor.expectedHeadSha
        || meta.route.branchName !== scope.branchName
        || (meta.route.llm ?? null) !== (scope.llm ?? null) || meta.route.reasoningLevel !== scope.reasoningLevel
        || primary.data.repoOwner.toLowerCase() !== scope.repoOwner.toLowerCase()
        || primary.data.repoName.toLowerCase() !== scope.repoName.toLowerCase()
        || primary.data.pullRequestNumber !== scope.pullRequestNumber
        || primary.data.correlationId !== task.correlationId) return;
    if (task.state === 'failed' && await primary.getState() === 'failed'
        && primary.attemptsMade >= (primary.opts.attempts ?? 1)) return 'primary-unavailable';
}

/** The current-PR lease, verified queue identity and durable ledger precede all prompt preparation. */
export async function activateAutomaticCiBatch(params: {
    handle: BatchHandle;
    spool: WorkerSpool;
    readPrimary: (handle: BatchHandle) => Promise<PrimaryState>;
    verify: (scope: AutomaticCiSpoolScope, row: AutomaticCiSpoolComment) => Promise<VerifiedAutomaticCiOverlay>;
    checkActive: () => Promise<boolean>;
    now?: () => number;
}): Promise<Activation> {
    const { handle, spool, verify, checkActive, readPrimary, now = Date.now } = params;
    const { scope, lease, descriptor } = handle;
    const wait = (): Activation => ({ status: 'wait', when: now() + CHECK_AGAIN_MS });
    if (!await checkActive()) return { status: 'skip' };
    let claim = await spool.claim(scope, lease);
    if (descriptor.role === 'fallback' && claim.status === 'primary-pending') {
        const primaryState = await readPrimary(handle);
        if (!await checkActive()) return { status: 'skip' };
        if (!primaryState) return wait();
        claim = await spool.claim(scope, lease, { primaryState });
    }
    if (claim.status === 'missing') return { status: descriptor.role === 'primary' ? 'legacy' : 'skip' };
    if (claim.status === 'deferred') return { status: 'wait', when: claim.resumeAt };
    if ((claim.status === 'sealed' && claim.executionJobId !== lease.jobId) || claim.status === 'terminal') return { status: 'skip' };
    if (claim.status !== 'claimed' && claim.status !== 'sealed') {
        if (claim.status === 'wrong-owner' || claim.status === 'lease-lost') throw new Error('Automatic CI batch ownership was not verified');
        return wait();
    }
    if (claim.status === 'claimed') {
        if (!await checkActive()) return { status: 'skip' };
        const sealed = await spool.seal(scope, lease, claim);
        if (sealed.status === 'changed') return wait();
        if (sealed.status !== 'sealed') throw new Error('Could not durably seal automatic CI batch ownership');
    }
    const handoff = await spool.readHandoff(scope, lease);
    if (handoff.status === 'terminal') return { status: 'skip' };
    if (handoff.status !== 'sealed') return wait();

    const overlay: UnprocessedComment[] = [];
    let headSha: string | undefined;
    for (const row of handoff.comments) {
        const current = await verify(scope, row);
        if (current.status === 'unverified') return wait();
        if (current.status === 'stale') continue;
        if (headSha && current.headSha !== headSha) return wait();
        headSha = current.headSha;
        overlay.push(current.comment);
    }
    if (!await checkActive()) return { status: 'skip' };
    // Empty fallback does not invoke task activity/capacity/agent or external writes.
    if (!overlay.length && descriptor.role === 'fallback') {
        await spool.settleHandoff(scope, lease);
        return { status: 'skip' };
    }
    return { status: 'ready', handle, overlay, headSha };
}

/** A BullMQ delay must preserve the stable job ID and require the active queue token. */
export async function delayAutomaticCiJob(job: WorkerJob, when: number): Promise<never> {
    if (!job.token) throw new Error('Automatic CI defer requires the live queue token');
    await job.moveToDelayed(Math.max(when, Date.now() + 1_000), job.token);
    throw new DelayedError();
}

export async function retainAutomaticCiQuotaDelay(
    spool: WorkerSpool, handle: BatchHandle, when: number,
): Promise<void> {
    const delayed = await spool.deferExecution(handle.scope, handle.lease, when);
    if (delayed.status !== 'deferred' && delayed.status !== 'duplicate') {
        throw new Error('Automatic CI batch could not retain its sealed ownership through the requested cooldown');
    }
}
