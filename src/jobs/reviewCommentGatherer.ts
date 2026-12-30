/**
 * Gathers unprocessed AI review comments from a PR for inclusion in /fix prompts.
 *
 * When /fix runs it should automatically pick up AI review comments that:
 *   - Are still present on the PR (not deleted).
 *   - Have not already been consumed by a prior successful /fix run.
 *
 * New structured reviews are consumed per F#/S# record so selecting F1 does
 * not discard F2 from the same comment. The legacy whole-comment Redis set is
 * still honored for reviews processed before record-level tracking existed.
 */

import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
import { getProcessedReviewCommentsKey } from '@propr/core';
import { isReviewComment } from './reviewCommentFormatter.js';
import { PRProcessingLeaseLostError } from './prProcessingLock.js';
import {
    extractActionableFindings,
    extractReviewSuggestions,
    parseStructuredReview,
    stripReviewBoilerplate,
} from './reviewOutputParser.js';
import { formatRecordFields } from './reviewRecordFields.js';
import type {
    ActionableFinding,
    ReviewOutputStatus,
    ReviewSuggestion,
} from './reviewOutputParser.js';

export {
    extractActionableFindings,
    extractReviewSuggestions,
    parseStructuredReview,
    stripReviewBoilerplate,
};
export type {
    ActionableFinding,
    ReviewOutputStatus,
    ReviewSuggestion,
    StructuredReviewResult,
} from './reviewOutputParser.js';

export const MARK_REVIEW_FINDINGS_PROCESSED_SCRIPT = `
if redis.call('get', KEYS[1]) ~= ARGV[1] then
    return 0
end
for index = 3, #ARGV do
    redis.call('sadd', KEYS[2], ARGV[index])
end
redis.call('expire', KEYS[2], ARGV[2])
return 1
`;

/** Fenced like the script above: removes members from a record set while the lock is held. */
export const CLEAR_REVIEW_FINDING_RECORDS_SCRIPT = `
if redis.call('get', KEYS[1]) ~= ARGV[1] then
    return 0
end
for index = 2, #ARGV do
    redis.call('srem', KEYS[2], ARGV[index])
end
return 1
`;

export interface AIReviewComment {
    id: number;
    /** Actionable-only rendering retained for backwards-compatible callers. */
    body: string;
    author: string;
    created_at: string;
    actionableFindings: ActionableFinding[];
    suggestions: ReviewSuggestion[];
    score: number | null;
    reviewStatus: ReviewOutputStatus;
    /** Whether the review omitted any PR diff files or ranges. */
    isPartial: boolean;
    /** Consumed findings a prior run declined: selectable again only by naming their identifier. */
    declinedFindings?: ActionableFinding[];
    /** Previously declined findings selected again explicitly; this run may not decline them. */
    mustImplementFindingIds?: string[];
    /** Reproductions a `/validate` run confirmed, by upper-case finding id. */
    confirmedReproductions?: Record<string, string>;
}

export interface PendingReviewState {
    /** Unprocessed AI review comments (boilerplate already stripped). */
    unprocessedComments: AIReviewComment[];
    /** Score from the newest member of a wholly valid review result set, or null. */
    latestScore: number | null;
    /** Whether any unprocessed actionable findings exist. */
    hasPendingReview: boolean;
    /** Structured-output state of the newest unprocessed review. */
    reviewStatus: ReviewOutputStatus;
    /** Whether any member of the current review result set had partial diff coverage. */
    isPartial: boolean;
}

interface PRComment {
    id: number;
    body: string | null;
    user: { login: string; type?: string };
    created_at: string;
}

export interface GatherOptions {
    repoOwner: string;
    repoName: string;
    pullRequestNumber: number;
    redisClient: Redis;
    correlatedLogger: Logger;
    /** Maximum age of review comments to include, in milliseconds. Defaults to 7 days. */
    maxAgeMs?: number;
}

export interface PendingReviewOptions extends GatherOptions {
    /** Restrict orchestration to the review comments posted by the completed job. */
    currentReviewCommentIds?: readonly number[];
    /** Number of review outputs the completed job attempted to publish. */
    currentReviewResultCount?: number;
    /** True only when the captured assigned roster has complete, unique publication evidence. */
    currentReviewPanelComplete?: boolean;
}

/** Default max age: 7 days */
const DEFAULT_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

/**
 * RegExp matching a "Score: N/10" line in the review body.
 * Accepts optional whitespace and the integer 1–10.
 */
const SCORE_RE = /Score:\s*(\d{1,2})\s*\/\s*10/;
const PARTIAL_REVIEW_MARKER_RE = /<!--\s*propr:ai-review\b[^>]*\bpartial\s*=\s*["']true["'][^>]*-->/i;

export function formatActionableFindings(findings: ActionableFinding[]): string {
    return findings.map(finding => [
        `### ${finding.id}: ${finding.title}`,
        formatRecordFields([
            ['category', finding.category],
            ['violatedRequirement', finding.violatedRequirement],
            ['evidence', finding.evidence],
            ['introducedByPR', `true — ${finding.introducedByPRExplanation}`],
            ['requiredForMerge', 'true'],
            ['minimumCorrection', finding.minimumCorrection],
        ]),
    ].join('\n')).join('\n\n');
}

function getProcessedReviewFindingsKey(repoOwner: string, repoName: string, pullRequestNumber: number): string {
    return `${getProcessedReviewCommentsKey(repoOwner, repoName, pullRequestNumber)}:findings`;
}

/** Sibling of the consumed-findings set: the consumed records a run declined, same member format. */
export function getDeclinedReviewFindingsKey(repoOwner: string, repoName: string, pullRequestNumber: number): string {
    return `${getProcessedReviewCommentsKey(repoOwner, repoName, pullRequestNumber)}:declined`;
}

function findingConsumptionKey(commentId: number, kind: 'F' | 'S', findingId: string): string {
    return `${commentId}:${kind}:${findingId.toUpperCase()}`;
}

/**
 * Scan all PR comments and return recent AI review comments that have not yet
 * been processed by a prior /fix run.
 *
 * "Recent" is defined by `maxAgeMs` (default 7 days) — older review comments
 * are excluded to keep the implementation prompt focused on current feedback.
 */
export async function gatherUnprocessedReviewComments(
    allComments: PRComment[],
    options: GatherOptions,
): Promise<AIReviewComment[]> {
    const { repoOwner, repoName, pullRequestNumber, redisClient, correlatedLogger, maxAgeMs = DEFAULT_MAX_AGE_MS } = options;

    const cutoff = Date.now() - maxAgeMs;

    // 1. Filter to AI review comments using the structured marker.
    const aiReviewComments = allComments.filter(c => c.body && isReviewComment(c.body));

    if (aiReviewComments.length === 0) {
        correlatedLogger.debug({ pullRequestNumber }, 'No AI review comments found on PR');
        return [];
    }

    // 2. Load the set of already-processed review comment IDs from Redis.
    const redisKey = getProcessedReviewCommentsKey(repoOwner, repoName, pullRequestNumber);
    let processedIds: Set<string>;
    let processedFindings: Set<string>;
    let declinedFindings: Set<string>;
    try {
        const [members, findingMembers, declinedMembers] = await Promise.all([
            redisClient.smembers(redisKey),
            redisClient.smembers(getProcessedReviewFindingsKey(repoOwner, repoName, pullRequestNumber)),
            redisClient.smembers(getDeclinedReviewFindingsKey(repoOwner, repoName, pullRequestNumber)),
        ]);
        processedIds = new Set(members);
        processedFindings = new Set(findingMembers);
        declinedFindings = new Set(declinedMembers ?? []);
    } catch (err) {
        correlatedLogger.warn({ error: (err as Error).message }, 'Failed to load processed review findings from Redis, treating all as unprocessed');
        processedIds = new Set();
        processedFindings = new Set();
        declinedFindings = new Set();
    }

    // 3. Return only recent comments not yet processed.
    const unprocessed: AIReviewComment[] = [];
    for (const comment of aiReviewComments) {
        if (processedIds.has(String(comment.id))) {
            correlatedLogger.debug({ pullRequestNumber, commentId: comment.id }, 'AI review comment already processed, skipping');
            continue;
        }
        // Skip comments older than the recency cutoff
        if (new Date(comment.created_at).getTime() < cutoff) {
            correlatedLogger.debug({ pullRequestNumber, commentId: comment.id }, 'AI review comment too old, skipping');
            continue;
        }
        const parsedReview = parseStructuredReview(comment.body!);
        const actionableFindings = parsedReview.actionableFindings.filter(finding =>
            !processedFindings.has(findingConsumptionKey(comment.id, 'F', finding.id)),
        );
        // Suggestions can be requested explicitly by identifier, so an already
        // requested one is filtered out exactly like a consumed finding. It is
        // still never selected by default (see resolveReviewFeedback).
        const suggestions = parsedReview.suggestions.filter(suggestion =>
            !processedFindings.has(findingConsumptionKey(comment.id, 'S', suggestion.id)),
        );
        // A declined finding is consumed like an addressed one, but naming it explicitly selects it again.
        const declined = parsedReview.actionableFindings.filter(finding => {
            const key = findingConsumptionKey(comment.id, 'F', finding.id);
            return processedFindings.has(key) && declinedFindings.has(key);
        });
        unprocessed.push({
            id: comment.id,
            body: formatActionableFindings(actionableFindings),
            author: comment.user.login,
            created_at: comment.created_at,
            actionableFindings,
            suggestions,
            score: parsedReview.score,
            reviewStatus: parsedReview.status,
            isPartial: PARTIAL_REVIEW_MARKER_RE.test(comment.body!),
            ...(declined.length > 0 && { declinedFindings: declined }),
        });
    }

    correlatedLogger.info(
        { pullRequestNumber, totalReviewComments: aiReviewComments.length, unprocessedCount: unprocessed.length },
        'Gathered unprocessed AI review comments for /fix',
    );

    return unprocessed;
}

/**
 * Extract a numeric review score from a review comment body.
 * Looks for the "Score: N/10" pattern emitted by the review prompt.
 * Returns the integer score (1–10) or null if no valid score is found.
 */
export function extractReviewScore(body: string): number | null {
    const cleaned = stripReviewBoilerplate(body);
    const match = cleaned.match(SCORE_RE);
    if (!match) return null;
    const score = parseInt(match[1], 10);
    if (score < 1 || score > 10) return null;
    return score;
}

/**
 * Return the pending review state for orchestration (e.g. /ultrafix).
 *
 * `hasPendingReview` counts blocking work only, on purpose. The ultrafix loop
 * reads it to decide whether another cycle is owed, and counting non-blocking
 * suggestions here would let one optional follow-up keep an automatic loop
 * running to its cycle limit. Suggestions are deliberately absent from this
 * predicate and from the score it reports; do not "fix" this by including them.
 *
 * This is a convenience wrapper around `gatherUnprocessedReviewComments` that
 * also validates the completed job's entire result set when comment IDs are
 * supplied. Once every expected result is present and valid, the set scores
 * as its lowest member, whichever posted last; blockers from any member remain
 * authoritative.
 */
function resolvePendingReviewStatusAndScore(
    unprocessedComments: readonly AIReviewComment[],
    expectedIds: ReadonlySet<number> | null,
    expectedResultCount: number | undefined,
    panelComplete: boolean | undefined,
): { reviewStatus: ReviewOutputStatus; latestScore: number | null } {
    const sorted = [...unprocessedComments].sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime() || b.id - a.id,
    );
    const latestReview = sorted[0];
    const gatheredIds = new Set(unprocessedComments.map(comment => comment.id));
    const hasCompleteCurrentResultSet = panelComplete !== false && (expectedIds === null || (
        expectedIds.size > 0
        && expectedIds.size === expectedResultCount
        && expectedIds.size === gatheredIds.size
        && gatheredIds.size === unprocessedComments.length
        && [...expectedIds].every(id => gatheredIds.has(id))
    ));
    const validComments = unprocessedComments.filter(comment => comment.reviewStatus !== 'invalid');
    const hasCurrentBatchBlocker = expectedIds !== null
        && validComments.some(comment => comment.reviewStatus === 'valid_with_blockers');
    const hasAnyInvalid = !hasCompleteCurrentResultSet
        || unprocessedComments.length === 0
        || unprocessedComments.some(comment => comment.reviewStatus === 'invalid');
    const reviewStatus: ReviewOutputStatus = hasCurrentBatchBlocker
        ? 'valid_with_blockers'
        : hasAnyInvalid
            ? 'invalid'
            : unprocessedComments.some(comment => comment.reviewStatus === 'valid_with_blockers')
                ? 'valid_with_blockers'
                : 'valid_clean';

    // A known result set (one multi-model job) scores as its lowest valid
    // reviewer, as the PR status shows it; without one, the newest review
    // scores. When a clean panel is incomplete/invalid, the set stays unscored.
    const scoreSource = hasCurrentBatchBlocker ? validComments : unprocessedComments;
    const roundScores = scoreSource.map(comment => comment.score);
    const roundScore = expectedIds === null || roundScores.length === 0
        ? latestReview?.score ?? null
        : roundScores.every(score => typeof score === 'number') ? Math.min(...roundScores as number[]) : null;

    return { reviewStatus, latestScore: reviewStatus === 'invalid' ? null : roundScore };
}

export async function getPendingReviewState(
    allComments: PRComment[],
    options: PendingReviewOptions,
): Promise<PendingReviewState> {
    const expectedIds = options.currentReviewCommentIds === undefined
        ? null
        : new Set(options.currentReviewCommentIds);
    const scopedComments = expectedIds === null
        ? allComments
        : allComments.filter(comment => expectedIds.has(comment.id));
    const unprocessedComments = await gatherUnprocessedReviewComments(scopedComments, options);

    // Every output produced by a multi-model job is authoritative. Any valid
    // reviewer reporting merge blockers takes precedence so Ultrafix advances
    // straight to `/fix` instead of discarding valid blockers when a sibling
    // reviewer fails parsing. Clean completion (`valid_clean`) still requires
    // every expected result in the batch to be present and valid.
    const expectedResultCount = options.currentReviewResultCount ?? expectedIds?.size;
    const { reviewStatus, latestScore } = resolvePendingReviewStatusAndScore(
        unprocessedComments,
        expectedIds,
        expectedResultCount,
        options.currentReviewPanelComplete,
    );

    return {
        unprocessedComments,
        latestScore,
        hasPendingReview: unprocessedComments.some(comment => comment.actionableFindings.length > 0),
        reviewStatus,
        isPartial: unprocessedComments.some(comment => comment.isPartial),
    };
}

/**
 * Mark individual selected records as consumed. This preserves unselected F#
 * blockers in the same review for a later `/fix F#` invocation, and records the
 * S# suggestions a run was explicitly asked for so a repeated `/fix S#` is not
 * treated as a fresh request. Consumption of a suggestion is bookkeeping only:
 * it never gates anything, because `getPendingReviewState` counts findings.
 */
export async function markReviewFindingsProcessed(
    comments: AIReviewComment[],
    options: Pick<GatherOptions, 'repoOwner' | 'repoName' | 'pullRequestNumber' | 'redisClient' | 'correlatedLogger'> & {
        prProcessingLockKey: string;
        prProcessingLockToken: string;
        /** Selected findings the run declined: consumed like the rest and also recorded as declined. */
        declined?: ReadonlyArray<{ commentId: number; findingId: string }>;
        /** Selected findings the run neither addressed nor validly declined: left unconsumed. */
        unresolved?: ReadonlyArray<{ commentId: number; findingId: string }>;
    },
): Promise<void> {
    const unresolved = new Set((options.unresolved ?? []).map(entry => findingConsumptionKey(entry.commentId, 'F', entry.findingId)));
    const keys = comments.flatMap(comment => [
        ...comment.actionableFindings.map(finding => findingConsumptionKey(comment.id, 'F', finding.id)).filter(key => !unresolved.has(key)),
        ...comment.suggestions.map(suggestion => findingConsumptionKey(comment.id, 'S', suggestion.id)),
    ]);
    if (keys.length === 0) return;

    const { repoOwner, repoName, pullRequestNumber, correlatedLogger } = options;
    const declined = (options.declined ?? []).map(decline => findingConsumptionKey(decline.commentId, 'F', decline.findingId));
    try {
        // Declines first: a declined member only matters once its record is consumed.
        if (declined.length > 0) {
            await addFencedSetMembers(getDeclinedReviewFindingsKey(repoOwner, repoName, pullRequestNumber), declined, options);
            correlatedLogger.info({ pullRequestNumber, declined }, 'Recorded declined AI review findings');
        }
        await addFencedSetMembers(getProcessedReviewFindingsKey(repoOwner, repoName, pullRequestNumber), keys, options);
        correlatedLogger.info({ pullRequestNumber, findingCount: keys.length }, 'Marked selected AI review findings as processed');
        await clearAddressedDeclines(keys, declined, options);
    } catch (err) {
        if (err instanceof PRProcessingLeaseLostError) throw err;
        correlatedLogger.warn({ error: (err as Error).message }, 'Failed to mark selected review findings as processed in Redis');
    }
}

/**
 * A selected finding this run did not decline was addressed, so an earlier
 * decline of it no longer applies: drop its decline membership so it is not
 * offered again as declined (selectable by name). Declines recorded by this
 * run are kept. The set is read first so runs without stale declines make no
 * extra write; the removal itself is fenced by the PR processing lock.
 */
async function clearAddressedDeclines(
    keys: string[],
    declinedThisRun: string[],
    options: Pick<GatherOptions, 'repoOwner' | 'repoName' | 'pullRequestNumber' | 'redisClient' | 'correlatedLogger'> & {
        prProcessingLockKey: string;
        prProcessingLockToken: string;
    },
): Promise<void> {
    const declinedKey = getDeclinedReviewFindingsKey(options.repoOwner, options.repoName, options.pullRequestNumber);
    const keep = new Set(declinedThisRun);
    const addressed = keys.filter(key => key.includes(':F:') && !keep.has(key));
    if (addressed.length === 0) return;
    const existing = new Set(await options.redisClient.smembers(declinedKey) ?? []);
    const stale = addressed.filter(key => existing.has(key));
    if (stale.length === 0) return;
    const cleared = await options.redisClient.eval(
        CLEAR_REVIEW_FINDING_RECORDS_SCRIPT,
        2,
        options.prProcessingLockKey,
        declinedKey,
        options.prProcessingLockToken,
        ...stale,
    );
    if (Number(cleared) !== 1) {
        throw new PRProcessingLeaseLostError('PR processing lock changed before addressed review findings were cleared from declines');
    }
    options.correlatedLogger.info({ pullRequestNumber: options.pullRequestNumber, cleared: stale }, 'Cleared declines of AI review findings addressed by this run');
}

/** Adds members to a record set only while this attempt still holds the PR processing lock. */
async function addFencedSetMembers(
    redisKey: string,
    members: string[],
    options: { redisClient: Redis; prProcessingLockKey: string; prProcessingLockToken: string },
): Promise<void> {
    const TTL_SECONDS = 30 * 24 * 3600;
    const marked = await options.redisClient.eval(
        MARK_REVIEW_FINDINGS_PROCESSED_SCRIPT,
        2,
        options.prProcessingLockKey,
        redisKey,
        options.prProcessingLockToken,
        TTL_SECONDS,
        ...members,
    );
    if (Number(marked) !== 1) {
        throw new PRProcessingLeaseLostError('PR processing lock changed before review feedback was consumed');
    }
}

/**
 * Mark the given review comment IDs as processed so subsequent /fix runs skip them.
 * Uses a Redis set with a 30-day TTL.
 */
export async function markReviewCommentsProcessed(
    commentIds: number[],
    options: Pick<GatherOptions, 'repoOwner' | 'repoName' | 'pullRequestNumber' | 'redisClient' | 'correlatedLogger'>,
): Promise<void> {
    if (commentIds.length === 0) return;

    const { repoOwner, repoName, pullRequestNumber, redisClient, correlatedLogger } = options;
    const redisKey = getProcessedReviewCommentsKey(repoOwner, repoName, pullRequestNumber);
    const TTL_SECONDS = 30 * 24 * 3600; // 30 days

    try {
        await redisClient.sadd(redisKey, ...commentIds.map(String));
        await redisClient.expire(redisKey, TTL_SECONDS);
        correlatedLogger.info(
            { pullRequestNumber, count: commentIds.length, commentIds },
            'Marked AI review comments as processed',
        );
    } catch (err) {
        correlatedLogger.warn({ error: (err as Error).message }, 'Failed to mark review comments as processed in Redis');
    }
}
