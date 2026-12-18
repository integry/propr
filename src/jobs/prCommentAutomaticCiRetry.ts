import { createHash } from 'node:crypto';
import type { Job } from 'bullmq';
import type { Redis } from 'ioredis';
import * as core from '@propr/core';
import type { AutomaticCiCooldownJob, AutomaticCiEvidenceClient, AutomaticCiSpoolScope, CommentJobData, UnprocessedComment } from '@propr/core';
import type { AutomaticCiHeadPin, AutomaticCiWakeProof } from '../../packages/core/src/queue/automaticCiCooldownWake.js';
import type { AutomaticCiSpoolSchedule } from '../../packages/core/src/webhook/automaticCiCooldownSpool.js';

const FALLBACK_DELAY_MS = 30_000;
const MIN_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 7 * 24 * 60 * 60_000;
const MAX_ORIGINAL_CI_PROOFS = 8;
const HEAD_READ_TIMEOUT_MS = 5_000;

export const automaticCiCooldownSchedulingEnabled = () => process.env.PROPR_INTERNAL_AUTOMATIC_CI_COOLDOWN === '1';

type Registration = () => Promise<boolean>;
export type OfferAutomaticCiRegistration = (registration: Registration) => void;
export type ProveAutomaticCiHead = () => Promise<string | undefined>;
type PinnedMarker = AutomaticCiCooldownJob & AutomaticCiHeadPin;

type PublishOverlay = (...input: [redis: Pick<Redis, 'eval' | 'get'>, spool: core.AutomaticCiCooldownSpool,
    scope: AutomaticCiSpoolScope, schedule: AutomaticCiSpoolSchedule, proof: AutomaticCiWakeProof, headSha: string]) => Promise<boolean>;

function overlayPublisher(): PublishOverlay | undefined {
    return (core as typeof core & { publishAutomaticCiCooldownIngress?: PublishOverlay }).publishAutomaticCiCooldownIngress;
}

function overlayScope(job: Job<CommentJobData>, data: CommentJobData, primaryJobId: string): AutomaticCiSpoolScope | undefined {
    const { repoOwner, repoName, pullRequestNumber, branchName, llm, reasoningLevel } = data;
    if (!job.id || job.name !== 'processPullRequestComment' || job.data.automaticCiCooldown
        || !branchName || !llm || !core.onlyAutomaticCiRetryComments(data, data.comments ?? [])) return;
    const generation = createHash('sha256').update('propr-automatic-ci-cooldown:v1\0').update(primaryJobId).digest('hex');
    return { repoOwner, repoName, pullRequestNumber, branchName, llm, reasoningLevel, generation };
}

function descriptor(scope: AutomaticCiSpoolScope, primaryJobId: string, expectedHeadSha: string): PinnedMarker {
    return { expectedHeadSha, generation: scope.generation, primaryJobId, fallbackJobId: `pr-auto-ci-wake-${scope.generation}`, role: 'fallback',
        route: { branchName: scope.branchName, llm: scope.llm, reasoningLevel: scope.reasoningLevel as CommentJobData['reasoningLevel'] } };
}

function emptyFallback(data: CommentJobData, marker: AutomaticCiCooldownJob): CommentJobData {
    const { repoOwner, repoName, pullRequestNumber, branchName, llm, reasoningLevel, correlationId, costBudgetTaskIds } = data;
    return { repoOwner, repoName, pullRequestNumber, branchName, llm, reasoningLevel, correlationId, costBudgetTaskIds,
        comments: [], automaticCiCooldown: marker };
}

function isOverlayRedis(client: object): client is Pick<Redis, 'eval' | 'get'> {
    return 'eval' in client && typeof client.eval === 'function' && 'get' in client && typeof client.get === 'function';
}

function registration(scope: AutomaticCiSpoolScope, marker: PinnedMarker, publish: PublishOverlay): Registration {
    // Capture only trusted coordinates. Re-read the authoritative delayed-set scores after the
    // normal retry checkpoint and Stop check, not when BullMQ first returns from add().
    return async () => {
        try {
            const queue = await core.getIssueQueue();
            const observed = await core.readAutomaticCiCooldownSchedule(queue, scope, marker);
            if (!observed) return false;
            const redis = await queue.client;
            if (!isOverlayRedis(redis)) return false;
            return await publish(redis, new core.AutomaticCiCooldownSpool(redis), scope, observed.schedule, observed.proof, marker.expectedHeadSha);
        } catch { return false; }
    };
}

/** A provisional, empty fallback has no authority if the original retry or checkpoint fails. */
export async function prepareAutomaticCiRetry(job: Job<CommentJobData>, data: CommentJobData, primaryJobId: string,
    { delay, proveHead }: { delay: number; proveHead: ProveAutomaticCiHead }): Promise<{ marker: PinnedMarker; register: Registration } | undefined> {
    if (!automaticCiCooldownSchedulingEnabled() || !Number.isSafeInteger(delay)
        || delay < MIN_COOLDOWN_MS || delay + FALLBACK_DELAY_MS >= MAX_COOLDOWN_MS) return;
    try {
        const scope = overlayScope(job, data, primaryJobId);
        const publish = overlayPublisher();
        if (!scope || !publish) return;
        const head = await proveHead();
        if (!head || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) return;
        const wake = descriptor(scope, primaryJobId, head);
        const queue = await core.getIssueQueue();
        await queue.add(job.name, emptyFallback(data, wake), { jobId: wake.fallbackJobId, delay: delay + FALLBACK_DELAY_MS });
        if (!await core.verifyAutomaticCiFallbackWake(queue, scope, wake)) return;
        return { marker: { ...wake, role: 'primary' }, register: registration(scope, wake, publish) };
    } catch { return undefined; }
}

/** Authenticate each distinct original source; an incomplete or moving head stays on the ordinary path. */
export async function verifyOriginalAutomaticCiHead(comments: readonly UnprocessedComment[], github: AutomaticCiEvidenceClient): Promise<string | undefined> {
    const reports = new Map<string, NonNullable<UnprocessedComment['automaticCiReport']>>();
    for (const comment of comments) {
        const report = comment.automaticCiReport;
        if (!report) return;
        const reference = report.origin === 'propr-app' ? ['commit', report.headSha] : ['run', report.runId, report.workflowPath];
        reports.set(JSON.stringify([report.scope, ...reference]), report);
    }
    if (!reports.size || reports.size > MAX_ORIGINAL_CI_PROOFS) return;
    const signal = AbortSignal.timeout(HEAD_READ_TIMEOUT_MS);
    const boundedGithub: AutomaticCiEvidenceClient = { request: (route, parameters) =>
        github.request(route, { ...parameters, request: { signal } }) };
    let head: string | undefined;
    for (const report of reports.values()) {
        if (signal.aborted) return;
        const verified = await core.resolveAutomaticCiHead(report, boundedGithub);
        if (verified.status !== 'current' || (head && head !== verified.headSha)) return;
        head = verified.headSha;
    }
    return head;
}

export function usageLimitRetryBaseJobId(data: CommentJobData, repository: { repoOwner: string; repoName: string; pullRequestNumber: number }): string {
    const llm = (data.llm || 'default').replace(/[^a-zA-Z0-9-]/g, '-');
    const branch = (data.branchName || 'main').replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 30);
    return `pr-comments-batch-${repository.repoOwner}-${repository.repoName}-${repository.pullRequestNumber}-${llm}-${branch}-ratelimit-retry`;
}

/** Preserve the existing Stop and ownership checkpoint before exposing new intake. */
export async function settleAutomaticCiRetryActivation(options: {
    isStopped: () => Promise<boolean>;
    remove: () => Promise<void>;
    confirmHandoff?: () => Promise<void>;
    register?: Registration;
}): Promise<boolean> {
    if (await options.isStopped()) {
        await options.remove();
        return false;
    }
    await options.confirmHandoff?.();
    if (options.register) {
        try {
            if (await options.isStopped()) return false;
            await options.register();
        } catch { /* The ordinary durable retry is unaffected by overlay availability. */ }
    }
    return true;
}
