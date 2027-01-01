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
 *   when the loop ends by updating that same check run, found by its stored
 *   id or by its `external_id`, so no ProPR run is left in progress.
 * - A `ProPR review` commit status already on the commit (published while the
 *   installation lacked Checks write access) is updated to the same result
 *   whenever a check run is published, so no earlier verdict stays active
 *   under the shared name.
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
    /** The ProPR check run already published on `headSha`, when known; it is updated instead of creating another. */
    checkRunId?: number;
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

interface CheckRunRecord {
    id?: unknown;
    status?: unknown;
    external_id?: unknown;
}

const checkRunExternalId = (headSha: string): string => `${PROPR_REVIEW_EXTERNAL_ID_PREFIX}:${headSha}`;

/**
 * The ids of ProPR's own review check runs on `headSha` that are not completed
 * yet, newest first. ProPR's check runs carry an `external_id` naming the
 * commit, so a run left in progress by another process (or before a restart)
 * is found again here.
 */
async function findOpenCheckRunIds(github: ReviewStatusGitHub, publication: ReviewStatusPublication): Promise<number[]> {
    const { owner, repo, headSha } = publication;
    const { data } = await github.request('GET /repos/{owner}/{repo}/commits/{ref}/check-runs', {
        owner, repo, ref: headSha, check_name: PROPR_REVIEW_CHECK_NAME, filter: 'all', per_page: 100,
    });
    const runs = ((data as { check_runs?: CheckRunRecord[] } | null)?.check_runs ?? []);
    return runs
        .filter(run => run.external_id === checkRunExternalId(headSha) && run.status !== 'completed' && typeof run.id === 'number')
        .map(run => run.id as number)
        .sort((a, b) => b - a);
}

function checkRunBody(publication: ReviewStatusPublication, now: number): Record<string, unknown> {
    const { state, title, summary, detailsUrl } = publication;
    return {
        ...(detailsUrl ? { details_url: detailsUrl } : {}),
        ...(state === 'in_progress'
            ? { status: 'in_progress', started_at: new Date(now).toISOString() }
            : { status: 'completed', conclusion: state, completed_at: new Date(now).toISOString() }),
        output: { title: truncate(title, 255), summary: truncate(summary, 65_000) },
    };
}

async function updateCheckRun(github: ReviewStatusGitHub, publication: ReviewStatusPublication, id: number, now: number): Promise<void> {
    const { owner, repo } = publication;
    await github.request('PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}', {
        owner, repo, check_run_id: id, ...checkRunBody(publication, now),
    });
}

/**
 * Publish the check run for `publication` and return its id. A ProPR run on
 * the same commit that is still in progress (the one an Ultrafix loop review
 * opened) is updated rather than joined by a second run, so the loop's end
 * completes it. `publication.checkRunId`, when known, is tried first; a run
 * that no longer exists is looked up again by its `external_id`.
 */
async function upsertCheckRun(github: ReviewStatusGitHub, publication: ReviewStatusPublication, now: number): Promise<number | undefined> {
    const known = publication.checkRunId;
    if (typeof known === 'number') {
        try {
            await updateCheckRun(github, publication, known, now);
            return known;
        } catch (error) {
            if (httpStatus(error) !== 404) throw error;
        }
    }
    const open = await findOpenCheckRunIds(github, publication);
    if (open.length > 0) {
        // Normally one; any older leftover is completed too when the result is final.
        const targets = publication.state === 'in_progress' ? open.slice(0, 1) : open;
        for (const id of targets) await updateCheckRun(github, publication, id, now);
        return open[0];
    }
    const { owner, repo, headSha } = publication;
    const { data } = await github.request('POST /repos/{owner}/{repo}/check-runs', {
        owner,
        repo,
        name: PROPR_REVIEW_CHECK_NAME,
        head_sha: headSha,
        external_id: checkRunExternalId(headSha),
        ...checkRunBody(publication, now),
    });
    const created = data as { id?: unknown; app?: { id?: unknown } } | null;
    (await core()).rememberProprReviewApp?.(created?.app?.id);
    return typeof created?.id === 'number' ? created.id : undefined;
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

/**
 * After a check run is published, bring any `ProPR review` commit status on
 * the same commit up to date. A commit status is left there when the
 * installation once lacked Checks write access (the fallback) and later gained
 * it: without this, the commit would keep that earlier failing or pending
 * status next to the current check run, and branch protection requiring the
 * shared name could still read the obsolete result. Only an existing ProPR
 * status is touched; none is created. Best effort: a failure is logged and the
 * check run publication still counts.
 */
async function reconcileCommitStatus(
    github: ReviewStatusGitHub, publication: ReviewStatusPublication, context: { repository: string; log: PublishLog },
): Promise<void> {
    const { owner, repo, headSha, state, title, detailsUrl } = publication;
    try {
        const { data } = await github.request('GET /repos/{owner}/{repo}/commits/{ref}/status', { owner, repo, ref: headSha, per_page: 100 });
        const statuses = (data as { statuses?: Array<{ context?: unknown; state?: unknown; description?: unknown; target_url?: unknown }> } | null)?.statuses ?? [];
        const existing = statuses.find(status => status.context === PROPR_REVIEW_CHECK_NAME);
        if (!existing) return;
        const current = existing.state === (state === 'in_progress' ? 'pending' : state)
            && existing.description === truncate(title, STATUS_DESCRIPTION_LIMIT)
            && (existing.target_url ?? undefined) === detailsUrl;
        if (current) return;
        await createCommitStatus(github, publication);
        context.log?.debug?.({ repository: context.repository, headSha, state }, 'Updated the earlier ProPR review commit status to match the check run');
    } catch (error) {
        context.log?.warn?.({ repository: context.repository, headSha, status: httpStatus(error), error: (error as Error).message },
            'Could not update the earlier ProPR review commit status; it may show an outdated result next to the check run');
    }
}

/** Try a check run unless the repository refused one recently; null when refused. */
async function tryCheckRun(
    github: ReviewStatusGitHub, publication: ReviewStatusPublication, context: { repository: string; now: number; log: PublishLog },
): Promise<{ checkRunId?: number } | null> {
    const { repository, now, log } = context;
    const refusedAt = checkRunRefusedAt.get(repository);
    if (refusedAt !== undefined && now - refusedAt < CHECK_RUN_REFUSAL_TTL_MS) return null;
    try {
        const checkRunId = await upsertCheckRun(github, publication, now);
        checkRunRefusedAt.delete(repository);
        log?.debug?.({ repository, headSha: publication.headSha, state: publication.state, checkRunId }, 'Published ProPR review check run');
        return checkRunId === undefined ? {} : { checkRunId };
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
    return (await publishReviewStatusWithId(publication, deps)).outcome;
}

/** {@link publishReviewStatus}, also returning the id of the check run it published. */
export async function publishReviewStatusWithId(
    publication: ReviewStatusPublication, deps: ReviewStatusDeps = {},
): Promise<{ outcome: ReviewStatusPublishOutcome; checkRunId?: number }> {
    const log = deps.logger;
    const repository = `${publication.owner}/${publication.repo}`;
    try {
        if (!await (deps.isEnabled ?? (await core()).loadReviewStatusCheckEnabled)()) return { outcome: 'disabled' };
        const github = deps.github ?? await (await core()).getAuthenticatedOctokit() as ReviewStatusGitHub;
        const now = (deps.now ?? Date.now)();
        const checkRun = await tryCheckRun(github, publication, { repository, now, log });
        if (checkRun) {
            await reconcileCommitStatus(github, publication, { repository, log });
            return { outcome: 'check_run', ...checkRun };
        }
        return { outcome: await tryCommitStatus(github, publication, { repository, log }) };
    } catch (error) {
        log?.warn?.({ repository, headSha: publication.headSha, error: (error as Error).message }, 'Failed to publish the ProPR review status');
        return { outcome: 'failed' };
    }
}

export const loopVerdictKey = (owner: string, repo: string, prNumber: number): string =>
    `propr:review-status:loop:${owner}/${repo}#${prNumber}`;

export interface StoredLoopVerdict extends ReviewStatusVerdict {
    headSha: string;
    /** The in-progress check run the loop review opened on `headSha`; the loop's end completes it. */
    checkRunId?: number;
}

/** The terminal status for a loop's stored verdict; a loop that did not reach its goal never shows success. */
export function loopEndPublication(owner: string, repo: string, stored: StoredLoopVerdict, goalReached: boolean): ReviewStatusPublication {
    const downgraded = stored.state === 'success' && !goalReached;
    const state = downgraded ? 'failure' : stored.state;
    const title = downgraded ? `Ultrafix loop ended without reaching its goal: ${stored.title}` : stored.title;
    const summary = downgraded
        ? ['The Ultrafix loop ended without reaching its goal, so its final review does not pass.', '', stored.summary].join('\n')
        : stored.summary;
    return {
        owner, repo, headSha: stored.headSha, state, title, summary,
        ...(stored.detailsUrl ? { detailsUrl: stored.detailsUrl } : {}),
        ...(typeof stored.checkRunId === 'number' ? { checkRunId: stored.checkRunId } : {}),
    };
}

/** A stored loop verdict, or null when the value is missing or not one. */
export function parseStoredLoopVerdict(raw: string | null): StoredLoopVerdict | null {
    if (!raw) return null;
    const stored = JSON.parse(raw) as StoredLoopVerdict;
    if (!stored?.headSha || (stored.state !== 'success' && stored.state !== 'failure')) return null;
    return stored;
}

/**
 * When an Ultrafix loop ends, its last reviewed head shows the final review's
 * verdict. A loop that did not end with its goal reached (for example an epic
 * whose plan is still incomplete) never shows success.
 */
export async function publishUltrafixLoopEndStatus(
    input: { owner: string; repo: string; pullRequestNumber: number; goalReached: boolean; expectedHeadSha?: string; redis: Pick<Redis, 'get' | 'del'> & Partial<Pick<Redis, 'eval'>> },
    deps: ReviewStatusDeps = {},
): Promise<ReviewStatusPublishOutcome | 'skipped'> {
    const { owner, repo, pullRequestNumber, goalReached, redis } = input;
    try {
        const key = loopVerdictKey(owner, repo, pullRequestNumber);
        const raw = await redis.get(key);
        if (!raw) return 'skipped';
        const stored = parseStoredLoopVerdict(raw);
        if (stored && input.expectedHeadSha && stored.headSha !== input.expectedHeadSha) return 'skipped';
        if (input.expectedHeadSha) {
            // A subsequent review may have replaced this head's verdict after
            // the GET. Never delete or publish that newer loop's evidence.
            if (!redis.eval || Number(await redis.eval(
                "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end return redis.call('DEL', KEYS[1])",
                1, key, raw,
            )) !== 1) return 'skipped';
        } else await redis.del(key);
        if (!stored) return 'skipped';
        return await publishReviewStatus(loopEndPublication(owner, repo, stored, goalReached), deps);
    } catch (error) {
        deps.logger?.warn?.({ repository: `${owner}/${repo}`, pullRequestNumber, error: (error as Error).message }, 'Failed to publish the ProPR review status at the end of the Ultrafix loop');
        return 'failed';
    }
}
