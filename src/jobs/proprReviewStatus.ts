/**
 * Publishes ProPR's review result on the reviewed head commit as one status
 * named `ProPR review`: a check run when the GitHub App installation may create
 * one, otherwise a commit status with the same name. It is information for
 * people and for GitHub features (the merge box, branch protection, rulesets);
 * ProPR's own merge decision never reads it, and every ProPR CI reader ignores
 * it (packages/core/src/webhook/proprReviewCheck.ts).
 *
 * - After a review: success when the review reached the goal in effect (the
 *   Ultrafix goal for a loop, otherwise the instance review goal) and was not
 *   partial; failure otherwise, with the score, goal and blocker count.
 * - While an Ultrafix loop is active the reviewed head shows `in_progress`
 *   (`pending` as a commit status); the final verdict is kept and published
 *   when the loop ends.
 * - The status belongs to the reviewed commit: a new commit has none until it
 *   is reviewed.
 *
 * Publication is best effort: a refused or failed publication is logged and
 * never fails the review.
 */
import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
import { PROPR_REVIEW_CHECK_NAME, PROPR_REVIEW_EXTERNAL_ID_PREFIX } from '@propr/shared';

/**
 * The @propr/core functions the publisher needs, loaded on first use: the
 * Ultrafix modules that end a loop stay free of a static dependency on them.
 */
export async function core(): Promise<{
    getAuthenticatedOctokit: () => Promise<unknown>;
    loadReviewStatusCheckEnabled: () => Promise<boolean>;
    loadUltrafixRatingGoal: () => Promise<number>;
    rememberProprReviewApp?: (appId: unknown) => void;
}> {
    return await import('@propr/core') as never;
}

export type ReviewStatusState = 'success' | 'failure' | 'in_progress';

export interface ReviewStatusVerdict {
    state: 'success' | 'failure';
    title: string;
    summary: string;
    detailsUrl?: string;
}

export interface ReviewStatusPublication {
    owner: string;
    repo: string;
    headSha: string;
    state: ReviewStatusState;
    title: string;
    summary: string;
    detailsUrl?: string;
}

export type ReviewStatusPublishOutcome = 'check_run' | 'commit_status' | 'disabled' | 'refused' | 'failed';

/** The GitHub calls the publisher makes; defaults to the App installation. */
export interface ReviewStatusGitHub {
    request(route: string, params?: Record<string, unknown>): Promise<{ data: unknown }>;
}

export interface ReviewStatusDeps {
    github?: ReviewStatusGitHub;
    isEnabled?: () => Promise<boolean>;
    loadGoal?: () => Promise<number>;
    logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
    now?: () => number;
}

export const INFORMATION_NOTE = 'This status is information only: ProPR does not wait on it, and its own merge decisions do not depend on it.';
/** GitHub limits a commit status description to 140 characters. */
const STATUS_DESCRIPTION_LIMIT = 140;
/** How long a repository whose App may not create check runs goes straight to commit statuses. */
const CHECK_RUN_REFUSAL_TTL_MS = 60 * 60 * 1000;
/** How long a loop's final verdict is kept for the loop's end. */
export const LOOP_VERDICT_TTL_SECONDS = 30 * 24 * 60 * 60;

const checkRunRefusedAt = new Map<string, number>();
const refusalLogged = new Set<string>();

/** Test seam: forget the per-repository refusal memory. */
export function resetReviewStatusMemoryForTesting(): void {
    checkRunRefusedAt.clear();
    refusalLogged.clear();
}

/** The status shown while an Ultrafix loop still works on the pull request. */
export function buildLoopInProgressStatus(verdict: ReviewStatusVerdict, cycle: number | null): Omit<ReviewStatusPublication, 'owner' | 'repo' | 'headSha'> {
    const title = `Ultrafix loop in progress${cycle ? ` (cycle ${cycle})` : ''}: ${verdict.title}`;
    return {
        state: 'in_progress',
        title,
        summary: [
            'An Ultrafix loop is working on this pull request; this status shows its final review when the loop ends.',
            '',
            `Latest review: ${verdict.title}.`,
            ...(verdict.detailsUrl ? ['', `Review comment: ${verdict.detailsUrl}`] : []),
            '',
            INFORMATION_NOTE,
        ].join('\n'),
        ...(verdict.detailsUrl ? { detailsUrl: verdict.detailsUrl } : {}),
    };
}

function httpStatus(error: unknown): number | undefined {
    const status = (error as { status?: unknown } | null)?.status;
    return typeof status === 'number' ? status : undefined;
}

/** GitHub refuses a write the installation lacks the permission for with 403 (or 404 on some routes). */
function isPermissionRefusal(error: unknown): boolean {
    const status = httpStatus(error);
    return status === 403 || status === 404
        || /Resource not accessible by integration/i.test((error as Error | null)?.message ?? '');
}

function truncate(text: string, limit: number): string {
    return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

async function createCheckRun(github: ReviewStatusGitHub, publication: ReviewStatusPublication, now: number): Promise<void> {
    const { owner, repo, headSha, state, title, summary, detailsUrl } = publication;
    const { data } = await github.request('POST /repos/{owner}/{repo}/check-runs', {
        owner,
        repo,
        name: PROPR_REVIEW_CHECK_NAME,
        head_sha: headSha,
        external_id: `${PROPR_REVIEW_EXTERNAL_ID_PREFIX}:${headSha}`,
        ...(detailsUrl ? { details_url: detailsUrl } : {}),
        ...(state === 'in_progress'
            ? { status: 'in_progress', started_at: new Date(now).toISOString() }
            : { status: 'completed', conclusion: state, completed_at: new Date(now).toISOString() }),
        output: { title: truncate(title, 255), summary: truncate(summary, 65_000) },
    });
    (await core()).rememberProprReviewApp?.((data as { app?: { id?: unknown } } | null)?.app?.id);
}

async function createCommitStatus(github: ReviewStatusGitHub, publication: ReviewStatusPublication): Promise<void> {
    const { owner, repo, headSha, state, title, detailsUrl } = publication;
    await github.request('POST /repos/{owner}/{repo}/statuses/{sha}', {
        owner,
        repo,
        sha: headSha,
        state: state === 'in_progress' ? 'pending' : state,
        context: PROPR_REVIEW_CHECK_NAME,
        description: truncate(title, STATUS_DESCRIPTION_LIMIT),
        ...(detailsUrl ? { target_url: detailsUrl } : {}),
    });
}

type PublishLog = ReviewStatusDeps['logger'];

/** Try a check run unless the repository refused one recently; null when refused. */
async function tryCheckRun(
    github: ReviewStatusGitHub, publication: ReviewStatusPublication, context: { repository: string; now: number; log: PublishLog },
): Promise<'check_run' | null> {
    const { repository, now, log } = context;
    const refusedAt = checkRunRefusedAt.get(repository);
    if (refusedAt !== undefined && now - refusedAt < CHECK_RUN_REFUSAL_TTL_MS) return null;
    try {
        await createCheckRun(github, publication, now);
        checkRunRefusedAt.delete(repository);
        log?.debug?.({ repository, headSha: publication.headSha, state: publication.state }, 'Published ProPR review check run');
        return 'check_run';
    } catch (error) {
        if (!isPermissionRefusal(error)) throw error;
        checkRunRefusedAt.set(repository, now);
        log?.debug?.({ repository, status: httpStatus(error) }, 'Check run creation refused; publishing a ProPR review commit status instead');
        return null;
    }
}

/** Publish a commit status; a refusal is logged once per repository. */
async function tryCommitStatus(
    github: ReviewStatusGitHub, publication: ReviewStatusPublication, context: { repository: string; log: PublishLog },
): Promise<'commit_status' | 'refused'> {
    const { repository, log } = context;
    try {
        await createCommitStatus(github, publication);
        log?.debug?.({ repository, headSha: publication.headSha, state: publication.state }, 'Published ProPR review commit status');
        return 'commit_status';
    } catch (error) {
        if (!isPermissionRefusal(error)) throw error;
        if (!refusalLogged.has(repository)) {
            refusalLogged.add(repository);
            log?.info?.({ repository, status: httpStatus(error) },
                'The GitHub App may not create check runs or commit statuses here; the ProPR review status is not published (grant "Checks: write" or "Commit statuses: write")');
        }
        return 'refused';
    }
}

/**
 * Publish one `ProPR review` status on `headSha`. A check run is tried first
 * unless this repository refused one recently; a 403/404 falls back to a
 * commit status with the same name. When both are refused nothing is
 * published and the refusal is logged once per repository. Never throws.
 */
export async function publishReviewStatus(publication: ReviewStatusPublication, deps: ReviewStatusDeps = {}): Promise<ReviewStatusPublishOutcome> {
    const log = deps.logger;
    const repository = `${publication.owner}/${publication.repo}`;
    try {
        if (!await (deps.isEnabled ?? (await core()).loadReviewStatusCheckEnabled)()) return 'disabled';
        const github = deps.github ?? await (await core()).getAuthenticatedOctokit() as ReviewStatusGitHub;
        const now = (deps.now ?? Date.now)();
        return await tryCheckRun(github, publication, { repository, now, log })
            ?? await tryCommitStatus(github, publication, { repository, log });
    } catch (error) {
        log?.warn?.({ repository, headSha: publication.headSha, error: (error as Error).message }, 'Failed to publish the ProPR review status');
        return 'failed';
    }
}

export const loopVerdictKey = (owner: string, repo: string, prNumber: number): string =>
    `propr:review-status:loop:${owner}/${repo}#${prNumber}`;

export interface StoredLoopVerdict extends ReviewStatusVerdict {
    headSha: string;
}

/**
 * When an Ultrafix loop ends, its last reviewed head shows the final review's
 * verdict. A loop that did not end with its goal reached (for example an epic
 * whose plan is still incomplete) never shows success.
 */
export async function publishUltrafixLoopEndStatus(
    input: { owner: string; repo: string; pullRequestNumber: number; goalReached: boolean; redis: Pick<Redis, 'get' | 'del'> },
    deps: ReviewStatusDeps = {},
): Promise<ReviewStatusPublishOutcome | 'skipped'> {
    const { owner, repo, pullRequestNumber, goalReached, redis } = input;
    try {
        const key = loopVerdictKey(owner, repo, pullRequestNumber);
        const raw = await redis.get(key);
        if (!raw) return 'skipped';
        await redis.del(key);
        const stored = JSON.parse(raw) as StoredLoopVerdict;
        if (!stored?.headSha || (stored.state !== 'success' && stored.state !== 'failure')) return 'skipped';
        const downgraded = stored.state === 'success' && !goalReached;
        const state = downgraded ? 'failure' : stored.state;
        const title = downgraded ? `Ultrafix loop ended without reaching its goal: ${stored.title}` : stored.title;
        const summary = downgraded
            ? ['The Ultrafix loop ended without reaching its goal, so its final review does not pass.', '', stored.summary].join('\n')
            : stored.summary;
        return await publishReviewStatus({
            owner, repo, headSha: stored.headSha, state, title, summary, ...(stored.detailsUrl ? { detailsUrl: stored.detailsUrl } : {}),
        }, deps);
    } catch (error) {
        deps.logger?.warn?.({ repository: `${owner}/${repo}`, pullRequestNumber, error: (error as Error).message }, 'Failed to publish the ProPR review status at the end of the Ultrafix loop');
        return 'failed';
    }
}
