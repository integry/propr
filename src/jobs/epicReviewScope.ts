/**
 * Resolves the objective and epic plan scope a pull request review runs against,
 * and keeps it across Ultrafix cycles.
 */
import type { EpicCoverage } from './epicCoverageGit.js';
import type { Logger } from 'pino';
import type { Job } from 'bullmq';
import type { Redis } from 'ioredis';
import { epicReviewScoreProgress, getBotUsername, resolveEpicReviewContext, type getAuthenticatedOctokit } from '@propr/core';
import type { CommentJobData, ReviewScoreEpicProgress } from '@propr/core';
import type { PRData } from './reviewContextHelpers.js';
import { retainOriginalReviewScope } from './ultrafixReviewScope.js';
import { buildEpicReviewObjective, formatEpicReviewPlan, formatEpicReviewScope, partialEpicReviewLine, type EpicReviewScopeText } from './epicReviewPrompt.js';
import { collectEpicSeams, type EpicSeams, type EpicSeamsGitHub } from './epicReviewSeams.js';
import { formatEpicCarriedFindings, loadEpicCarriedFindings, selectEpicCarriedIssues } from './epicCarriedFindings.js';
import { epicScopeExclusionSources, type EpicScopeExclusions } from './reviewScopeExclusions.js';

/**
 * An epic PR with a resolvable plan is reviewed as an integration of its plan
 * issues: the plan, not the epic PR body, is the objective. Every review cycle
 * (/review and Ultrafix) comes through here. Any other pull request keeps the
 * given objective and has no epic plan. Merged issues whose review left its
 * goal unreached or blockers open carry their latest review's findings.
 */
export async function resolveReviewScope(
    prData: PRData,
    ref: {
        repoOwner: string; repoName: string; pullRequestNumber: number;
        octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
        coverageToken?: string;
        changedFiles: readonly string[]; reviewer: { login: string } | null | undefined;
    },
    objective: string, correlatedLogger: Logger,
): Promise<ReviewScope> {
    const context = await resolveEpicReviewContext(`${ref.repoOwner}/${ref.repoName}`, {
        number: ref.pullRequestNumber, headBranch: prData.data.head.ref, headSha: prData.data.head.sha ?? null,
    });
    // A non-epic review makes no further GitHub calls.
    if (!context) return { objective };
    const epicProgress = epicReviewScoreProgress(context);
    correlatedLogger.info({ pullRequestNumber: ref.pullRequestNumber, draftId: context.plan.draftId, issueCount: context.issues.length,
        mergedCount: epicProgress.mergedCount, partial: epicProgress.partial },
    epicProgress.partial ? 'Reviewing incomplete epic pull request as a partial integration review of its merged plan issues'
        : 'Reviewing epic pull request as an integration of its plan issues');
    const epicSeams = await collectEpicSeams(ref.octokit as unknown as EpicSeamsGitHub, context, {
        repoOwner: ref.repoOwner, repoName: ref.repoName, changedFiles: ref.changedFiles, logger: correlatedLogger,
    });
    const owner = prData.data.head.repo?.full_name?.toLowerCase();
    const coverage = context.complete && ref.coverageToken && prData.data.base?.sha &&
        owner === `${ref.repoOwner}/${ref.repoName}`.toLowerCase()
        ? await (await import('./epicSubReviewCoverage.js')).collectEpicSubReviewCoverage(context, { github: ref.octokit as unknown as EpicSeamsGitHub,
            owner: ref.repoOwner, repo: ref.repoName, base: prData.data.base.sha, changed: ref.changedFiles,
            githubToken: ref.coverageToken, logger: correlatedLogger }) : undefined;
    const selection = selectEpicCarriedIssues(context);
    const carriedFindings = await loadEpicCarriedFindings(ref.octokit, selection.carried, {
        repoOwner: ref.repoOwner, repoName: ref.repoName, reviewerLogin: ref.reviewer?.login ?? getBotUsername(),
        onError: (prNumber, error) => correlatedLogger.warn({ pullRequestNumber: ref.pullRequestNumber, issuePullRequest: prNumber, error: error.message },
            'Could not read the latest review of a merged plan issue; carrying its score only'),
    });
    const epicCarriedFindings = formatEpicCarriedFindings(carriedFindings, selection.unreviewed);
    return {
        objective: buildEpicReviewObjective(context),
        epicPlan: formatEpicReviewPlan(context),
        epicScope: formatEpicReviewScope(context),
        ...(epicProgress.partial && { epicPartialLine: partialEpicReviewLine(context) }),
        epicProgress,
        ...(epicSeams && { epicSeams }),
        ...(coverage?.size && { coverage }),
        ...(epicCarriedFindings && { epicCarriedFindings }),
        epicScopeExclusions: epicScopeExclusionSources(context),
    };
}

/** Reads of one review snapshot a head check retries together. */
export interface EpicReviewSnapshot { prData: PRData }

/** How often an epic review re-reads its snapshot when the epic head keeps moving. */
export const EPIC_REVIEW_SNAPSHOT_ATTEMPTS = 3;

/** The epic PR's head moved on every attempt, so no snapshot pairs its diff with its plan progress. */
export class EpicReviewHeadMovedError extends Error {
    constructor(readonly pullRequestNumber: number, attempts: number) {
        super(`The head of epic pull request #${pullRequestNumber} moved during each of ${attempts} attempts to read its diff and plan progress`);
        this.name = 'EpicReviewHeadMovedError';
    }
}

/**
 * The review scope of a snapshot (PR data and the diff and context read at its head),
 * for an epic PR paired with plan progress read at that same head. A plan issue merges by
 * moving the epic head before its plan row says merged, so a head read after the
 * progress read that still equals the snapshot's head proves the progress names no issue
 * whose merge the diff lacks. When the head moved, the snapshot and the progress are read
 * again; after `EPIC_REVIEW_SNAPSHOT_ATTEMPTS` attempts the review fails rather than record
 * a verdict and merged set against a head that did not contain them. A non-epic scope is
 * returned at once.
 */
export async function resolveConsistentReviewScope<S extends EpicReviewSnapshot>(input: {
    snapshot: S;
    resolveScope: (snapshot: S) => Promise<ReviewScope>;
    readRevision: () => Promise<{ head: string | null; base?: string }>;
    refreshSnapshot: () => Promise<S>;
    pullRequestNumber: number;
    logger: Pick<Logger, 'warn'>;
    attempts?: number;
}): Promise<{ snapshot: S; reviewScope: ReviewScope }> {
    const attempts = input.attempts ?? EPIC_REVIEW_SNAPSHOT_ATTEMPTS;
    let snapshot = input.snapshot;
    for (let attempt = 1; ; attempt++) {
        const reviewScope = await input.resolveScope(snapshot);
        // Only a resolved plan read has progress to pair with the head.
        if (!reviewScope.epicProgress) return { snapshot, reviewScope };
        const reviewedHead = snapshot.prData.data.head.sha ?? null;
        const { head: currentHead, base } = await input.readRevision();
        const sameBase = !reviewScope.coverage?.size || (base !== undefined && base === snapshot.prData.data.base?.sha);
        if (reviewedHead !== null && currentHead === reviewedHead && sameBase) return { snapshot, reviewScope };
        input.logger.warn({ pullRequestNumber: input.pullRequestNumber, reviewedHead, currentHead, attempt },
            'Epic pull request head or coverage base moved while its plan progress was read; reading the diff and progress again');
        if (attempt >= attempts) throw new EpicReviewHeadMovedError(input.pullRequestNumber, attempts);
        snapshot = await input.refreshSnapshot();
    }
}

/**
 * An Ultrafix cycle could not read the epic plan, and the progress retained from an earlier
 * cycle was read at another head (or at an unknown one): it may omit issues merged since, so
 * no verdict or merged set is published or recorded for this head. The job fails before any
 * review runs and is retried like any other failed review.
 */
export class EpicReviewProgressStaleError extends Error {
    constructor(readonly pullRequestNumber: number, readonly retainedHeadSha: string | null, readonly currentHeadSha: string | null) {
        super(`The plan progress of epic pull request #${pullRequestNumber} could not be read at head ${currentHeadSha ?? 'unknown'}, `
            + `and the progress retained from an earlier review describes head ${retainedHeadSha ?? 'unknown'}`);
        this.name = 'EpicReviewProgressStaleError';
    }
}

/**
 * An Ultrafix review keeps its scope across cycles: a resolved plan replaces a fallback
 * objective captured while the plan could not be read, and a retained epic objective keeps
 * its plan, scope, progress and carried findings when a later cycle cannot read it. The
 * retained progress describes the head it was read at, so it is reused only for that same
 * head; at any other head the cycle fails with `EpicReviewProgressStaleError` rather than
 * judge or record the new head against an older merged set. A `/review` uses the scope as read.
 */
export async function retainReviewScope(
    job: Job<CommentJobData>, redisClient: Redis,
    ref: { repoOwner: string; repoName: string; pullRequestNumber: number; headSha: string | null }, reviewScope: ReviewScope,
): Promise<ReviewScope> {
    if (!job.data.ultrafixMeta) return reviewScope;
    const { epicPlan, epicScope, epicPartialLine, epicProgress, epicCarriedFindings } = reviewScope;
    const retained = await retainOriginalReviewScope(redisClient, {
        owner: ref.repoOwner, repo: ref.repoName, pr: ref.pullRequestNumber, scope: reviewScope.objective,
        workEpoch: job.data.ultrafixMeta.workEpoch ?? 0, epicPlan, epicCarriedFindings,
        ...(epicPlan !== undefined && { epicReview: {
            ...(epicScope !== undefined && { epicScope }),
            ...(epicPartialLine !== undefined && { epicPartialLine }),
            ...(epicProgress !== undefined && { epicProgress }),
            reviewedHeadSha: ref.headSha,
        } }),
    });
    const { reviewedHeadSha, ...retainedReview } = retained.epicReview ?? {};
    if (epicPlan === undefined && retained.epicPlan !== undefined && (ref.headSha === null || reviewedHeadSha !== ref.headSha)) {
        throw new EpicReviewProgressStaleError(ref.pullRequestNumber, reviewedHeadSha ?? null, ref.headSha);
    }
    return { objective: retained.scope, epicPlan: retained.epicPlan, ...retainedReview, epicCarriedFindings: retained.epicCarriedFindings };
}

/** The merged and total counts of a partial epic review; undefined for any other review. */
export function partialEpicCounts(progress: ReviewScoreEpicProgress | undefined): { mergedCount: number; totalCount: number } | undefined {
    return progress?.partial ? { mergedCount: progress.mergedCount, totalCount: progress.totalCount } : undefined;
}

export interface ReviewScope {
    objective: string;
    epicPlan?: string;
    /** Merged and not-yet-implemented issues and the issues merged since the previous review. */
    epicScope?: EpicReviewScopeText;
    /** Set only for an incomplete epic: the Overall Evaluation's required first line. */
    epicPartialLine?: string;
    /** Epic progress recorded with the review's scores; set only when the plan resolved. */
    epicProgress?: ReviewScoreEpicProgress;
    /** Unresolved findings carried from merged plan issues' reviews; epic reviews only. */
    epicCarriedFindings?: string;
    /** Seam files and unreviewed commits of this head; read on every cycle and never retained. */
    epicSeams?: EpicSeams;
    /** Never retained across attempts or heads. */
    coverage?: EpicCoverage;
    /** The plan brief's constraints and every plan issue's exclusions; read on every cycle and never retained. */
    epicScopeExclusions?: EpicScopeExclusions;
}

/** Recompute provenance and seam priorities from this head, not a retained earlier cycle. */
export function freshEpicDiffOrder(plan: string | undefined, scope: ReviewScope) {
    if (plan === undefined || (!scope.epicSeams?.priorityFiles.size && !scope.coverage?.size)) return;
    return { seams: scope.epicSeams?.priorityFiles, coverage: scope.coverage,
        provenFiles: scope.coverage && new Set(scope.coverage.keys()) };
}
