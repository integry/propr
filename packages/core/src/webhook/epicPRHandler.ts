import { updatePullRequestBody } from '../services/pullRequestStatus/pullRequestStatusSync.js';
import { requestPullRequestStatusSync } from '../services/pullRequestStatus/pullRequestStatusSignal.js';
import logger, { generateCorrelationId } from '../utils/logger.js';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { isEpicBranch, EPIC_BRANCH_PATTERN } from '../services/taskExecutionService.js';
import { createEpicPRWithDraftFallback } from '../services/epicPRService.js';
import { resolvePlanBaseBranch } from '../services/planBaseBranch.js';
import { findPlanBaseBranchForEpicBranch } from '../services/planBaseBranchLookup.js';
import { aggregateMergedIntoEpicTarget, applyIfAggregateMergeTargeted, mergedIntoEpicTarget } from './epicAggregateMergeTarget.js';
import { epicProgressAfterMerge, updateEpicMergeProgress } from './epicMergeProgress.js';
import {
    canCarryChild, findEpicPRNumber, findLatestMergedEpicPRNumber, readChildMergeEvidence,
    type ChildMergeEvidence, type ChildMergeEvidenceSource, type EpicProgressOctokit,
} from './epicMergeEvidence.js';
import {
    runEpicProgressUpdate, sweepEpicProgressRetries,
    type EpicProgressLease, type EpicProgressRetryRedis, type EpicProgressTarget,
} from './epicMergeProgressRetry.js';
import { getUltrafixStateRedis } from './checkRunHelpers.js';
import { db } from '../db/connection.js';
import { recordPlanEpicPullRequest } from '../services/taskPlanning/planSpendSources.js';
import { settleEpicMergeHandoff } from '../services/taskPlanning/epicMergeHandoff.js';
import type { PlanIssue } from '../config/planIssueManager.js';
import { buildEpicPRBody, fetchIssueDetails, linkEpicPRFromTrackingIssue, linkStoredTrackingIssueInEpicPR, loadEpicBodyIssueNumbers, storedEpicTrackingIssue } from './epicPRBody.js';
import type { PullRequestEvent } from '@octokit/webhooks-types';

interface PlanDetails {
    planName: string;
    draftId: string;
    issues: PlanIssue[]; trackingIssue: number | null; // The plan's GitHub tracking issue, when it has one.
}

/**
 * Extract the first issue ID from an epic branch name.
 * Epic branch format: {id}-epic-{word1}-{word2}-{rand}
 */
function extractFirstIssueId(epicBranchName: string): number | null {
    const match = epicBranchName.match(EPIC_BRANCH_PATTERN);
    if (match) {
        return parseInt(match[1], 10);
    }
    return null;
}

/**
 * Outcome of a plan lookup. `absent` is confirmed: the epic has no plan.
 * `unavailable` means the plan could not be read, so the expected epic
 * membership is unknown.
 */
type PlanLookup =
    | { status: 'found'; details: PlanDetails }
    | { status: 'absent' }
    | { status: 'unavailable' };

const PLAN_LOOKUP_ATTEMPTS = 3;
const PLAN_LOOKUP_RETRY_DELAY_MS = 500;

/**
 * Get plan details from database using the epic branch name.
 * Extracts the first issue ID from the branch name and finds the associated plan.
 */
async function getPlanDetailsFromBranch(
    epicBranchName: string,
    repository: string,
    log: ReturnType<typeof logger.withCorrelation>
): Promise<PlanLookup> {
    const firstIssueId = extractFirstIssueId(epicBranchName);
    if (!firstIssueId) {
        log.debug({ epicBranchName }, 'Could not extract issue ID from epic branch name');
        return { status: 'absent' };
    }

    try {
        // Find the plan issue by repository and issue number
        const planIssue = await db('plan_issues')
            .where({ repository, issue_number: firstIssueId })
            .first();

        if (!planIssue) {
            log.debug({ firstIssueId, repository }, 'No plan issue found for this issue');
            return { status: 'absent' };
        }

        // Get the plan name from task_drafts
        const draft = await db('task_drafts')
            .where({ draft_id: planIssue.draft_id })
            .select('name', 'draft_id', 'context_config')
            .first();

        if (!draft) {
            log.debug({ draftId: planIssue.draft_id }, 'No draft found for plan issue');
            return { status: 'absent' };
        }

        // Get all issues in this plan. Queried directly rather than through
        // getPlanIssuesByDraft, which turns read failures into an empty list.
        const issues: PlanIssue[] = await db('plan_issues')
            .where({ draft_id: draft.draft_id })
            .orderBy('created_at', 'asc');
        if (issues.length === 0) {
            // The plan issue found above belongs to this draft, so an empty
            // list cannot be a confirmed absence.
            log.warn({ draftId: draft.draft_id, epicBranchName }, 'Plan issues missing for an existing plan');
            return { status: 'unavailable' };
        }

        return {
            status: 'found',
            details: {
                planName: draft.name || 'Untitled Plan',
                draftId: draft.draft_id,
                issues, trackingIssue: storedEpicTrackingIssue(draft.context_config)
            }
        };
    } catch (error) {
        log.warn({ error: (error as Error).message, epicBranchName }, 'Failed to get plan details from database');
        return { status: 'unavailable' };
    }
}

/**
 * Looks up plan details, retrying briefly when the plan could not be read.
 */
async function loadPlanDetails(
    epicBranchName: string,
    repository: string,
    log: ReturnType<typeof logger.withCorrelation>
): Promise<PlanLookup> {
    let lookup = await getPlanDetailsFromBranch(epicBranchName, repository, log);
    for (let attempt = 2; attempt <= PLAN_LOOKUP_ATTEMPTS && lookup.status === 'unavailable'; attempt++) {
        await new Promise(resolve => setTimeout(resolve, PLAN_LOOKUP_RETRY_DELAY_MS * (attempt - 1)));
        lookup = await getPlanDetailsFromBranch(epicBranchName, repository, log);
    }
    return lookup;
}

/**
 * Records the finalization a `merge` epic PR's auto-merge handoff was waiting for, once GitHub
 * reports its result: `merged` when the epic PR merged, `needs_attention` when it was closed
 * without merging. Nothing happens unless a handoff is pending for the PR. Writes that fail are
 * kept as retry obligations the daemon's finalization retry sweep records. Never throws.
 */
export async function settleEpicMergeHandoffOnClose(
    payload: PullRequestEvent,
    correlatedLogger: ReturnType<typeof logger.withCorrelation>,
): Promise<void> {
    if (payload.action !== 'closed') return;
    const headBranch = payload.pull_request.head?.ref;
    if (!headBranch || !isEpicBranch(headBranch)) return;
    const target = { repository: payload.repository.full_name, prNumber: payload.pull_request.number };
    const pull = payload.pull_request as PullRequestEvent['pull_request'] & { merge_commit_sha?: string | null; merged_at?: string | null };
    const settlement = payload.pull_request.merged
        ? { merged: true as const, landing: {
            baseBranch: pull.base.ref,
            mergeSha: typeof pull.merge_commit_sha === 'string' ? pull.merge_commit_sha : null,
            mergedAt: typeof pull.merged_at === 'string' ? pull.merged_at : null,
        } }
        : { merged: false as const, detail: 'The epic pull request was closed without merging.' };
    const settled = await settleEpicMergeHandoff(target, settlement, { redis: getUltrafixStateRedis(), log: correlatedLogger });
    if (settled?.recorded) correlatedLogger.info({ ...target, result: settled.result }, 'Epic merge handoff settled');
    else if (settled?.retryScheduled) correlatedLogger.info({ ...target, result: settled.result }, 'Epic merge handoff settled; the retry sweep records the remaining writes');
}

/**
 * Ensures Epic PR exists when a child PR is merged to an epic branch.
 * When the epic branch was first created, there were no commits so the PR couldn't be created.
 * Now that a child PR has merged, we can create the Epic PR with proper details.
 * Also reports the aggregate epic PR's final merge. All progress updates
 * share the per-epic lease and retry sweep.
 */
export async function handleEpicPRCreationOnMerge(
    payload: PullRequestEvent,
    correlationId: string,
    correlatedLogger: ReturnType<typeof logger.withCorrelation>
): Promise<void> {
    // Only process closed PRs that were merged
    if (payload.action !== 'closed' || !payload.pull_request.merged) {
        return;
    }

    // The aggregate epic PR merges out of the epic branch, rather than into it.
    // Reuse the same lease and durable retry sweep as child progress updates.
    const headBranch = payload.pull_request.head?.ref;
    const mergedIntoTarget = headBranch && isEpicBranch(headBranch) ? await mergedIntoEpicTarget(payload, headBranch, correlatedLogger) : 'no';
    if (headBranch && mergedIntoTarget !== 'no') {
        const [owner, repo] = payload.repository.full_name.split('/');
        const target: EpicProgressTarget = {
            owner, repo, epicBranch: headBranch, epicPrNumber: payload.pull_request.number, mergedChildPrNumber: null,
        };
        const base = payload.pull_request.base.ref;
        // An unknown destination is checked again under the lease; a failed
        // read there leaves the update as a retry obligation, whose sweep
        // checks the destination again before reporting anything.
        await runEpicProgressUpdate(target, {
            redis: getUltrafixStateRedis(),
            update: lease => mergedIntoTarget === 'yes'
                ? applyEpicMergeProgress(target, { lease, correlationId, correlatedLogger })
                : applyIfAggregateMergeTargeted(target,
                    async () => base === await findPlanBaseBranchForEpicBranch(payload.repository.full_name, headBranch, db),
                    () => applyEpicMergeProgress(target, { lease, correlationId, correlatedLogger }), correlatedLogger),
            log: correlatedLogger,
        });
    }

    const baseBranch = payload.pull_request.base.ref;

    // Check if the base branch is an Epic branch (child PR merged to epic branch)
    if (!isEpicBranch(baseBranch)) {
        return;
    }

    const [owner, repo] = payload.repository.full_name.split('/');

    correlatedLogger.info({
        prNumber: payload.pull_request.number,
        baseBranch,
        owner, repo
    }, 'Child PR merged to epic branch, ensuring Epic PR exists');

    // The epic PR is found or created under the lease, so concurrent late
    // child merges cannot both attempt to create a successor.
    const target: EpicProgressTarget = { owner, repo, epicBranch: baseBranch, epicPrNumber: null, mergedChildPrNumber: payload.pull_request.number };
    await runEpicProgressUpdate(target, {
        redis: getUltrafixStateRedis(),
        update: lease => applyEpicMergeProgress(target, { lease, correlationId, correlatedLogger }),
        log: correlatedLogger,
    });
}

interface EpicBranchContext {
    owner: string;
    repo: string;
    repository: string;
    baseBranch: string;
    mergedChildPrNumber: number | null;
}

type Octokit = Awaited<ReturnType<typeof getAuthenticatedOctokit>>;

interface EpicPRResolution {
    epicPrNumber: number;
    /**
     * The child is known to have shipped through this epic (GitHub refused a
     * successor because the branch has nothing beyond the default branch), so
     * a timestamp-based carry check must not override it.
     */
    carried: boolean;
}

/**
 * Finds an Epic PR that can carry this child's changes, refreshing its body
 * with the plan's issues, or creates a new Epic PR. Throws when
 * the PR could neither be found nor created, so the caller keeps a retry
 * obligation instead of treating a missing epic PR as done.
 */
async function ensureEpicPR(
    context: EpicBranchContext,
    correlatedLogger: ReturnType<typeof logger.withCorrelation>,
    { lease, evidence }: { lease: EpicProgressLease; evidence?: ChildMergeEvidenceSource },
): Promise<EpicPRResolution> {
    const { owner, repo, baseBranch } = context;
    const octokit = await getAuthenticatedOctokit();
    const existingPrNumber = await findEpicPRNumber(octokit, { ...context, epicBranch: baseBranch }, evidence);
    if (existingPrNumber === null) return await createEpicPR(octokit, context, correlatedLogger, lease);

    correlatedLogger.debug({ prNumber: existingPrNumber, baseBranch }, 'Epic PR already exists, updating body');
    try {
        await updateEpicPRBody(octokit, context, { epicPrNumber: existingPrNumber, lease }, correlatedLogger);
    } catch (error) {
        // The epic PR is known, so its progress is still tracked.
        correlatedLogger.warn({
            error: (error as Error).message,
            prNumber: existingPrNumber,
            baseBranch,
            owner, repo
        }, 'Failed to update Epic PR body after child merge');
    }
    return { epicPrNumber: existingPrNumber, carried: false };
}

/** Rewrites an existing Epic PR's body to include every issue of its plan. */
async function updateEpicPRBody(
    octokit: Octokit,
    context: EpicBranchContext,
    { epicPrNumber, lease }: { epicPrNumber: number; lease: EpicProgressLease },
    correlatedLogger: ReturnType<typeof logger.withCorrelation>,
): Promise<void> {
    const { owner, repo, repository, baseBranch } = context;
    const planLookup = await loadPlanDetails(baseBranch, repository, correlatedLogger);
    if (planLookup.status !== 'found') return;

    const planDetails = planLookup.details;
    const issueNumbers = await loadEpicBodyIssueNumbers(octokit as unknown as EpicProgressOctokit, context, planDetails.issues);
    const issueDetails = await fetchIssueDetails(owner, repo, issueNumbers, correlatedLogger);
    const newBody = buildEpicPRBody(planDetails.planName, issueDetails, { trackingIssue: planDetails.trackingIssue });

    // Issue and plan reads may take long enough for the aggregate to merge.
    const epic = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        owner, repo, pull_number: epicPrNumber,
    });
    if (epic.data.state !== 'open') return;
    await lease.assertOwned();
    // Carries the live status block over instead of dropping it.
    await updatePullRequestBody(octokit as unknown as Parameters<typeof updatePullRequestBody>[0], {
        owner, repo, pullNumber: epicPrNumber, body: newBody,
    });
    // A tracking issue stored since the plan was read may have linked itself into the body just replaced.
    await linkStoredTrackingIssueInEpicPR(planDetails.draftId, epicPrNumber, { linked: planDetails.trackingIssue, log: correlatedLogger });

    correlatedLogger.info({ prNumber: epicPrNumber, issueCount: issueDetails.length }, 'Updated Epic PR body with latest issues');
}

/**
 * Refreshes the epic's merge progress comments. Returns false when the plan
 * could not be read, so the caller keeps a retry obligation. A target whose
 * epic PR was not located yet is found or created first; if that fails the
 * error propagates and the obligation is kept.
 *
 * The plan is read here, under the lease, rather than reusing a snapshot
 * taken before it: a snapshot captured while this update waited on GitHub
 * can predate a child PR that was linked and merged meanwhile, and would
 * overwrite that merge's correct progress with a stale count.
 */
async function applyEpicMergeProgress(
    target: EpicProgressTarget,
    { lease, correlationId, correlatedLogger }: {
        lease: EpicProgressLease;
        correlationId: string;
        correlatedLogger: ReturnType<typeof logger.withCorrelation>;
    }
): Promise<boolean> {
    const { owner, repo, epicBranch, mergedChildPrNumber } = target;
    const repository = `${owner}/${repo}`;
    const context: EpicBranchContext = { owner, repo, repository, baseBranch: epicBranch, mergedChildPrNumber };
    const octokit = await getAuthenticatedOctokit();
    // The child's merge evidence does not change; read it at most once and
    // reuse it for every containment check of this update.
    let evidence: Promise<ChildMergeEvidence> | undefined;
    // The epic's merged PRs target its plan's base branch, else the default branch.
    const planBaseBranch = await findPlanBaseBranchForEpicBranch(repository, epicBranch, db);
    const childEvidence = () => (evidence ??= readChildMergeEvidence(octokit, context, mergedChildPrNumber!)
        .then(read => ({ ...read, planBaseBranch })));
    // Epic PRs settled as carrying the child for the rest of this update, so
    // they are not re-read before each write: GitHub reported the branch as
    // already shipped through them. An epic merely observed open is not
    // settled, as it can still be retargeted off the default branch and
    // merged while this update awaits GitHub. The lease check before each
    // write still guards against a lapsed heartbeat.
    const settled = new Set<number>();
    const carries = async (epicPrNumber: number) => {
        if (settled.has(epicPrNumber)) return true;
        const epic = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: epicPrNumber });
        return await canCarryChild(octokit, target, epic.data, childEvidence);
    };
    const resolveEpicPR = async () => {
        const resolution = await ensureEpicPR(context, correlatedLogger, { lease, evidence: childEvidence });
        if (resolution.carried) settled.add(resolution.epicPrNumber);
        return resolution.epicPrNumber;
    };
    let epicPrNumber = target.epicPrNumber ?? await resolveEpicPR();
    let planLookup = await loadPlanDetails(epicBranch, repository, correlatedLogger);
    if (planLookup.status === 'unavailable') {
        // Without the plan, unstarted planned work is invisible and progress
        // could falsely read as complete. Leave the tracking comment as is
        // until a retry can read the plan.
        correlatedLogger.warn({ epicPrNumber, baseBranch: epicBranch }, 'Plan details unavailable, deferring Epic PR merge progress update');
        return false;
    }
    // A saved retry target (or a lookup before the awaited plan/body reads)
    // may now identify an epic merged before this child. Revalidate it before
    // reporting progress and allowing the durable obligation to be released.
    if (mergedChildPrNumber !== null && !await carries(epicPrNumber)) {
        epicPrNumber = await resolveEpicPR();
        // Resolving the successor can await issue/body reads; refresh the
        // plan again so those waits cannot hide newly linked child PRs.
        planLookup = await loadPlanDetails(epicBranch, repository, correlatedLogger);
        if (planLookup.status === 'unavailable') return false;
        if (!await carries(epicPrNumber)) return false;
    }
    const assertCurrentTarget = async () => {
        if (mergedChildPrNumber !== null && !await carries(epicPrNumber)) throw new Error('Epic can no longer carry the child merge');
        await lease.assertOwned();
    };
    const planDetails = planLookup.status === 'found' ? planLookup.details : null;
    await updateEpicMergeProgress({
        ...target,
        planBaseBranch,
        epicPrNumber,
        planName: planDetails?.planName,
        planIssues: planDetails?.issues
    }, correlationId, { assertOwned: assertCurrentTarget });
    // Even an unchanged comment must not release an obligation using a target
    // that became invalid during the awaited progress reads/writes.
    await assertCurrentTarget();
    await recordEpicPullRequestQuietly(repository, epicBranch, epicPrNumber, correlatedLogger);
    // The count changed: the epic's title, status block and progress comment activity follow in one status update.
    requestPullRequestStatusSync(repository, epicPrNumber);
    return true;
}

/** Records the epic PR number on its plan, for the plan spend; a failed write is logged, never thrown. */
async function recordEpicPullRequestQuietly(
    repository: string, epicBranch: string, prNumber: number, correlatedLogger: ReturnType<typeof logger.withCorrelation>,
): Promise<void> {
    try {
        await recordPlanEpicPullRequest(db, { repository, epicBranch, prNumber });
    } catch (error) {
        correlatedLogger.debug({ repository, epicBranch, prNumber, error: (error as Error).message }, 'Could not record the epic PR number on its plan');
    }
}

/**
 * Retries epic merge progress updates whose earlier attempt failed. Run
 * periodically by the daemon, so the final child merge is confirmed without
 * waiting for another merge or a webhook redelivery.
 */
export async function retryPendingEpicMergeProgress(
    redis: EpicProgressRetryRedis = getUltrafixStateRedis(),
    correlationId = generateCorrelationId()
): Promise<number> {
    const correlatedLogger = logger.withCorrelation(correlationId);
    return await sweepEpicProgressRetries({
        redis,
        log: correlatedLogger,
        retry: target => runEpicProgressUpdate(target, {
            redis,
            log: correlatedLogger,
            // An aggregate merge may have been recorded before its destination
            // could be confirmed; confirm it before reporting the final merge.
            update: lease => target.mergedChildPrNumber === null && target.epicPrNumber !== null
                ? applyIfAggregateMergeTargeted(target, () => aggregateMergedIntoEpicTarget(target, target.epicPrNumber!),
                    () => applyEpicMergeProgress(target, { lease, correlationId, correlatedLogger }), correlatedLogger)
                : applyEpicMergeProgress(target, { lease, correlationId, correlatedLogger }),
        }),
    });
}

/**
 * Creates the Epic PR for an epic branch that does not have one yet. When
 * GitHub refuses because the branch has no commits beyond the default
 * branch, the child has already shipped through the branch's most recently
 * merged epic PR, which is returned as carrying it instead of retrying a
 * creation that can never succeed.
 */
async function createEpicPR(
    octokit: Octokit,
    context: EpicBranchContext,
    correlatedLogger: ReturnType<typeof logger.withCorrelation>,
    lease: EpicProgressLease,
): Promise<EpicPRResolution> {
    const { owner, repo, repository, baseBranch } = context;
    // The epic PR targets its plan's base branch, else the repository default branch.
    // A failed plan read throws, so the obligation is retried rather than opening against the wrong base.
    const repoResponse = await octokit.request('GET /repos/{owner}/{repo}', { owner, repo });
    const targetBranch = await resolvePlanBaseBranch({
        planBaseBranch: await findPlanBaseBranchForEpicBranch(repository, baseBranch, db),
        owner, repo, defaultBranch: repoResponse.data.default_branch,
    });

    // Get plan details for the Epic PR
    const planLookup = await loadPlanDetails(baseBranch, repository, correlatedLogger);
    const planDetails = planLookup.status === 'found' ? planLookup.details : null;

    let title: string;
    let body: string;

    if (planDetails) {
        const issueNumbers = await loadEpicBodyIssueNumbers(octokit as unknown as EpicProgressOctokit, context, planDetails.issues);
        const issueDetails = await fetchIssueDetails(owner, repo, issueNumbers, correlatedLogger);

        title = `[Epic] ${planDetails.planName}`;
        body = buildEpicPRBody(planDetails.planName, issueDetails, { trackingIssue: planDetails.trackingIssue });

    } else {
        // Fallback if plan details not found
        title = `[Epic] ${baseBranch}`;
        body = `## Epic PR\n\nThis PR aggregates all changes from child PRs merged to the \`${baseBranch}\` branch.\n\n---\n*Created automatically by ProPR*`;
    }

    // Create the Epic PR
    await lease.assertOwned();
    let prResponse: Awaited<ReturnType<typeof createEpicPRWithDraftFallback>>;
    try {
        prResponse = await createEpicPRWithDraftFallback(octokit, {
            owner, repo, title, head: baseBranch, base: targetBranch, body,
            // The title starts with the count this merge reached (`◔ 1/N`); the status sync corrects it if more merged meanwhile.
            progress: planDetails ? epicProgressAfterMerge(context.mergedChildPrNumber, planDetails.issues) : null,
        });
    } catch (error) {
        const err = error as Error & { status?: number };
        if (err.status !== 422 || !/No commits between/i.test(err.message ?? '')) throw error;
        const shippedBy = await findLatestMergedEpicPRNumber(octokit, { owner, repo, epicBranch: baseBranch, defaultBranch: targetBranch });
        if (shippedBy === null) throw error;
        correlatedLogger.info({ prNumber: shippedBy, baseBranch, owner, repo },
            'Epic branch has no commits beyond its target branch; child already shipped through the last merged Epic PR');
        return { epicPrNumber: shippedBy, carried: true };
    }

    correlatedLogger.info({
        prNumber: prResponse.data.number,
        prUrl: prResponse.data.html_url,
        baseBranch,
        planName: planDetails?.planName
    }, 'Epic PR created after child PR merge');
    requestPullRequestStatusSync(repository, prResponse.data.number);
    // The tracking issue links the epic PR once it exists; the plan records the PR before that sync.
    // The PR body links the tracking issue read with the plan above; one stored since is added to it.
    if (planDetails) await linkEpicPRFromTrackingIssue(planDetails.draftId, prResponse.data.number, { log: correlatedLogger, linkedTrackingIssue: planDetails.trackingIssue, record: () => recordEpicPullRequestQuietly(repository, baseBranch, prResponse.data.number, correlatedLogger) });

    return { epicPrNumber: prResponse.data.number, carried: false };
}

/**
 * Handles Epic PR label cleanup when an Epic PR is merged.
 * When a PR with an Epic branch name pattern is closed and merged,
 * this function automatically deletes the corresponding `base-{branchName}` label
 * from the repository.
 */
export async function handleEpicPRLabelCleanup(
    payload: PullRequestEvent,
    _correlationId: string,
    correlatedLogger: ReturnType<typeof logger.withCorrelation>
): Promise<void> {
    // Only process closed PRs that were merged
    if (payload.action !== 'closed' || !payload.pull_request.merged) {
        return;
    }

    const branchName = payload.pull_request.head.ref;

    // Check if this is an Epic branch
    if (!isEpicBranch(branchName)) {
        return;
    }

    const [owner, repo] = payload.repository.full_name.split('/');
    const labelName = `base-${branchName}`;

    correlatedLogger.info({
        prNumber: payload.pull_request.number,
        branchName, labelName, owner, repo
    }, 'Epic PR merged, cleaning up base label');

    try {
        const octokit = await getAuthenticatedOctokit();

        // Delete the label from the repository
        await octokit.request('DELETE /repos/{owner}/{repo}/labels/{name}', {
            owner, repo, name: labelName
        });

        correlatedLogger.info({
            labelName, owner, repo
        }, 'Epic label deleted successfully');
    } catch (error) {
        const err = error as Error & { status?: number };
        if (err.status === 404) {
            correlatedLogger.debug({
                labelName,
                owner, repo
            }, 'Epic label not found, may have already been deleted');
        } else {
            correlatedLogger.warn({
                error: err.message,
                labelName,
                owner, repo
            }, 'Failed to delete Epic label');
        }
    }
}
