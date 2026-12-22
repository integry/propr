import type { AutomaticCiCooldownJob, CommentJobData, UnprocessedComment } from './taskQueue.types.js';
import type { AutomaticCiReport } from '../webhook/automaticCiFollowupEvidence.js';
import { boundedAutomaticCiWake, compatibleAutomaticCiRoute } from '../webhook/automaticCiCooldownPolicy.js';
import type { AutomaticCiSpoolSchedule, AutomaticCiSpoolScope } from '../webhook/automaticCiCooldownSpool.js';

type WakeJob = { id?: string; name: string; data: unknown };
export type AutomaticCiWakeQueue = {
    getJob(id: string): Promise<WakeJob | undefined>;
    keys?: { delayed?: string };
    client?: Promise<DelayedScoreReader>;
    getBackend?: () => { client: Promise<DelayedScoreReader> };
};
type DelayedScoreReader = { zscore(key: string, member: string): Promise<string | null> };
export type AutomaticCiWakeProof = { delayedKey: string; primaryScore: string; fallbackScore: string };
type WakeIds = Pick<AutomaticCiSpoolSchedule, 'primaryJobId' | 'fallbackJobId'>;
type Route = Pick<CommentJobData, 'repoOwner' | 'repoName' | 'pullRequestNumber' | 'branchName' | 'llm' | 'reasoningLevel'>;
export type AutomaticCiHeadPin = { expectedHeadSha: string };
type PinnedMarker = AutomaticCiCooldownJob & AutomaticCiHeadPin;
type WakeCheck = { scope: AutomaticCiSpoolScope; ids: WakeIds; role: AutomaticCiCooldownJob['role']; expectedHeadSha: string };

function ordinaryCommentRequest(data: CommentJobData): boolean {
    return (!data.commandMode || data.commandMode === 'default') && ![
        data.commandMeta, data.commandCommentId, data.commandCommentCreatedAt, data.commandCommentType,
        data.commandInstructions, data.llmOverride, data.requestedModels?.length,
        data.ultrafixMeta, data.pluginCommand, data.systemAction, data.autoResolveContext, data.agentAdmissionParent,
        data.maxCostUsd != null, data.commentId, data.commentBody, data.commentAuthor, data.claimedPendingComments?.length,
        data.ultrafixInstructionFix, data.ultrafixPredecessorIds?.length, data.ultrafixMustImplementFindings?.length,
    ].some(Boolean);
}

function currentReportScope(report: AutomaticCiReport, route: Route): boolean {
    const scope = report.scope;
    return !!scope && typeof scope.owner === 'string' && typeof scope.repo === 'string'
        && scope.owner.toLowerCase() === route.repoOwner.toLowerCase() && scope.repo.toLowerCase() === route.repoName.toLowerCase()
        && scope.prNumber === route.pullRequestNumber;
}

function authenticatedAutomaticComment(comment: UnprocessedComment, route: Route): boolean {
    const report = comment.automaticCiReport;
    if (!report || comment.ciRequestOrigin === 'explicit_api' || comment.type !== 'issue' || comment.agentAdmissionParent
        || report.commentId !== comment.id || !Number.isSafeInteger(report.authorId) || report.authorId <= 0
        || !/^[a-f0-9]{64}$/.test(report.revision) || !Number.isSafeInteger(report.updatedAt) || report.updatedAt <= 0
        || (report.origin !== 'propr-app' && report.origin !== 'github-actions')) return false;
    return currentReportScope(report, route) && (!comment.commandMode || comment.commandMode === 'default')
        && ![comment.commandMeta, comment.requestedModels?.length, comment.commandInstructions, comment.llmOverride, comment.ultrafixMeta].some(Boolean);
}

export function onlyAutomaticCiRetryComments(data: CommentJobData, comments: readonly UnprocessedComment[]): boolean {
    return ordinaryCommentRequest(data) && comments.length > 0 && comments.every(comment => authenticatedAutomaticComment(comment, data));
}

function matchingJob(job: WakeJob | undefined, id: string, { scope, ids, role, expectedHeadSha }: WakeCheck): boolean {
    if (job?.id !== id || job.name !== 'processPullRequestComment' || !job.data || typeof job.data !== 'object') return false;
    const data = job.data as CommentJobData;
    const marker = data.automaticCiCooldown as PinnedMarker | undefined;
    if (typeof data.repoOwner !== 'string' || typeof data.repoName !== 'string' || !marker?.route
        || marker.generation !== scope.generation || marker.role !== role || marker.expectedHeadSha !== expectedHeadSha || marker.primaryJobId !== ids.primaryJobId
        || marker.fallbackJobId !== ids.fallbackJobId || !compatibleAutomaticCiRoute(data, scope)
        || !compatibleAutomaticCiRoute({ ...data, branchName: marker.route.branchName, llm: marker.route.llm, reasoningLevel: marker.route.reasoningLevel }, scope)) return false;
    if (!Array.isArray(data.comments)) return false;
    return role === 'primary' ? onlyAutomaticCiRetryComments(data, data.comments) : ordinaryCommentRequest(data) && data.comments.length === 0;
}

/** Source withdrawal must not remove the only primary delivery before it
 * settles its generation. Arbitrary ordinary/manual jobs do not get this exception. */
export function isAutomaticCiPrimaryDelivery(job: { id?: string; name: string; data: CommentJobData }): boolean {
    const marker = job.data.automaticCiCooldown;
    if (marker?.role !== 'primary' || !marker.route?.branchName || marker.primaryJobId === marker.fallbackJobId || !marker.expectedHeadSha
        || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(marker.expectedHeadSha)) return false;
    return matchingJob(job, marker.primaryJobId, { scope: { ...job.data, branchName: marker.route.branchName, generation: marker.generation },
        ids: marker, role: 'primary', expectedHeadSha: marker.expectedHeadSha });
}

async function delayedJob(queue: AutomaticCiWakeQueue, check: WakeCheck, now: number) {
    const { ids, role, expectedHeadSha } = check;
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expectedHeadSha)) return;
    const id = role === 'primary' ? ids.primaryJobId : ids.fallbackJobId;
    const delayedKey = queue.keys?.delayed;
    // BullMQ 6 exposes the Redis connection through its backend; BullMQ 5 on the queue itself.
    const client = queue.getBackend ? queue.getBackend().client : queue.client;
    if (!id || !delayedKey || !client) return;
    const [job, score] = await Promise.all([queue.getJob(id), (await client).zscore(delayedKey, id)]);
    const bounds = boundedAutomaticCiWake(score, now);
    if (!matchingJob(job, id, check) || !score || !bounds) return;
    return { delayedKey, score, ...bounds };
}

/** Before creating the primary, prove the empty fallback really is delayed. */
export async function verifyAutomaticCiFallbackWake(queue: AutomaticCiWakeQueue, scope: AutomaticCiSpoolScope, ids: WakeIds & AutomaticCiHeadPin, now = Date.now()) {
    return delayedJob(queue, { scope, ids, expectedHeadSha: ids.expectedHeadSha, role: 'fallback' }, now);
}

/** Discover the real primary wake, then verify both durable delayed owners. */
export async function readAutomaticCiCooldownSchedule(queue: AutomaticCiWakeQueue, scope: AutomaticCiSpoolScope, ids: WakeIds & AutomaticCiHeadPin, now = Date.now()) {
    if (ids.primaryJobId === ids.fallbackJobId) return;
    const [primary, fallback] = await Promise.all([delayedJob(queue, { scope, ids, expectedHeadSha: ids.expectedHeadSha, role: 'primary' }, now), delayedJob(queue, { scope, ids, expectedHeadSha: ids.expectedHeadSha, role: 'fallback' }, now)]);
    if (!primary || !fallback || primary.delayedKey !== fallback.delayedKey
        || fallback.wake < primary.wake || fallback.wake >= primary.retainedUntil) return;
    return { schedule: { primaryJobId: ids.primaryJobId, fallbackJobId: ids.fallbackJobId, wakeAt: primary.wake }, proof: {
        delayedKey: primary.delayedKey, primaryScore: primary.score, fallbackScore: fallback.score,
    } };
}

/** Used at ingress; reject promoted, rescheduled, stale, or mismatched owners. */
export async function verifyAutomaticCiCooldownWake(queue: AutomaticCiWakeQueue, scope: AutomaticCiSpoolScope,
    schedule: AutomaticCiSpoolSchedule & AutomaticCiHeadPin, now = Date.now()): Promise<AutomaticCiWakeProof | undefined> {
    try {
        const observed = await readAutomaticCiCooldownSchedule(queue, scope, schedule, now);
        return observed?.schedule.wakeAt === schedule.wakeAt ? observed.proof : undefined;
    } catch { return undefined; }
}
