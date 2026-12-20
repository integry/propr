import { readPrOriginRegistry } from '../intake/prOriginRegistry.js';
import { hasAutoCiPrLabel } from './autoCiPrLabel.js';
import { withGitHubCaller } from '../auth/githubRateLimit.js';
import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { getBotUsername, getNonBlockingChecksForRepository, isAutoCiFollowupEnabledForRepository } from '../daemon/configLoader.js';
import logger from '../utils/logger.js';
import { withRetry } from '../utils/retryHandler.js';
import { getUltrafixStateRedis } from './checkRunHelpers.js';
import { findCancellationProvenance, type LoadProprCancelledRuns } from './ciCancellationProvenance.js';
import {
    appendCheckToCiFailureComment,
    buildCiFailureHeadMarker,
    editCiFailureComment,
    oneAtATime,
    scanCiFailureComments,
    type CiFailureCommentScan,
} from './ciFailureCommentGrouping.js';
import { buildAnnotationExcerpt, buildCheckSection, buildCommentContent, checkTitle, countChecksWithinCommentLimit, renderWithinCommentLimit, type ReportedCheck } from './ciFailureCommentText.js';
import type { CiFailureEvidence } from './ciFailureEvidence.js';
import { isInfrastructureOnlyFailure } from './ciFailureInfrastructureCheck.js';
import { loadFailedJobDependencies } from './ciFailureJobDependencies.js';
import { isNonBlockingCheck } from './nonBlockingChecks.js';

export { hasAutoCiPrLabel } from './autoCiPrLabel.js';
export { buildAnnotationExcerpt } from './ciFailureCommentText.js';
export {
    buildCheckRunEvidence,
    extractCheckRunFailure,
    extractStatusFailure,
    isFailingCheckRunConclusion,
    type CiFailureEvidence,
    type FailedCheckRunFields,
} from './ciFailureEvidence.js';

export const CI_FAILURE_FOLLOWUP_MARKER_PREFIX = '<!-- propr:ci-failure-followup';
const CI_FAILURE_FOLLOWUP_MARKER_RE = /\n?<!-- propr:ci-failure-(?:followup key="[a-f0-9]{64}"|head sha="[^"]*") -->/gu;
const DEDUPE_TTL_SECONDS = 30 * 24 * 60 * 60;

/** At most this many checks of one report are related to the failed jobs they need; every check is reported. */
const MAX_CHECKS_WITH_DEPENDENCIES = 30;
/** Checks read from GitHub at a time, so a large report does not outlive the head it is about. */
const PREPARE_CONCURRENCY = 10;

export interface CiFailureAnnotation {
    annotation_level?: string | null;
    path?: string | null;
    start_line?: number | null;
    end_line?: number | null;
    title?: string | null;
    message?: string | null;
    raw_details?: string | null;
}

export interface CiFailureFollowupTarget {
    owner: string;
    repo: string;
    prNumber: number;
}

export interface CiFailureFollowupRequest extends CiFailureFollowupTarget {
    evidence: CiFailureEvidence;
}

interface CiFailureOctokit {
    request: (route: string, parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
    paginate?: (route: string, parameters: Record<string, unknown>) => Promise<unknown[]>;
}

type DedupeRedis = Pick<Redis, 'get' | 'set' | 'del'>;

export interface CiFailureFollowupDependencies {
    /** An immediately preceding live pull-request read, when recovery already verified the head. */
    readCurrentPr?: (sha: string) => Promise<unknown>;
    isEnabled?: (owner: string, repo: string) => Promise<boolean>;
    getOctokit?: () => Promise<CiFailureOctokit>;
    redisClient?: DedupeRedis;
    loadProprCancelledRuns?: LoadProprCancelledRuns;
    /** The repository's nonBlockingChecks patterns; a matching failed job is never named in a dependency line. */
    loadNonBlockingChecks?: (owner: string, repo: string) => Promise<string[]>;
}

export interface CiFailureFollowupResult {
    posted: boolean;
    /**
     * `updated`: listed on the same head's comment. `infrastructure`: a runner
     * or network problem the code cannot fix; no code follow-up is started,
     * and the pull request's status block says to re-run the failed jobs.
     */
    reason: 'posted' | 'updated' | 'disabled' | 'ineligible_pr' | 'foreign_origin' | 'duplicate' | 'cancellation_induced' | 'infrastructure';
    body?: string;
}

export function buildCiFailureDedupeKey(request: CiFailureFollowupRequest): string {
    const identity = [
        request.owner.toLowerCase(),
        request.repo.toLowerCase(),
        request.prNumber,
        request.evidence.sha.toLowerCase(),
        request.evidence.source.toLowerCase(),
    ].join('\0');
    return createHash('sha256').update(identity).digest('hex');
}

export function buildCiFailureFollowupMarker(dedupeKey: string): string {
    return `${CI_FAILURE_FOLLOWUP_MARKER_PREFIX} key="${dedupeKey}" -->`;
}

export function isCiFailureFollowupComment(body: string | null | undefined): boolean {
    if (!body) return false;
    CI_FAILURE_FOLLOWUP_MARKER_RE.lastIndex = 0;
    return CI_FAILURE_FOLLOWUP_MARKER_RE.test(body);
}

// These two reports are written by ProPR's GitHub Actions workflows, not its app.
// Check their immutable author and anchored failure header; status notes and human copies are not CI requests.
function isActionsCiFailureReport(user: { login: string; id?: number; type?: string }, body?: string | null): boolean {
    return user.login === 'github-actions[bot]' && user.id === 41898282 && user.type === 'Bot' && !!body && (
        /^<!-- propr-build-check-results -->\r?\n### Checks Failed\r?\nValidation failed during /.test(body)
        || /^<!-- propr-full-test-results -->\r?\n### Full Test Suite Results\r?\n\r?\nValidation (?:failed during: |did not complete successfully \()/.test(body)
    );
}

/**
 * Only the app's corrective report is automatic. Explicit API follow-ups may
 * also be posted as the app and quote its markers. Match the report heading,
 * corrective instruction and its actual trailer, not an embedded receipt.
 * Older reports have only a receipt; grouped edits can append receipts after the head.
 */
export function isAutomaticCiRequest(user: { login: string; id?: number; type?: string }, body: string | null | undefined, appLogin: boolean): boolean {
    if (!body) return false;
    if (isActionsCiFailureReport(user, body)) return true;
    if (!appLogin || !body.startsWith('CI failed: ') || !/\r?\n\r?\nPlease investigate and fix (?:this CI failure|these CI failures)\.\r?\n/.test(body)) return false;
    const lines = body.trimEnd().split(/\r?\n/);
    let receipt = false;
    for (let i = lines.length - 1; i >= 0; i--) {
        if (/^<!-- propr:ci-failure-followup key="[a-f0-9]{64}" -->$/.test(lines[i])) receipt = true;
        else if (!/^<!-- propr:ci-failure-head sha="[^"]*" -->$/.test(lines[i])) break;
    }
    return receipt;
}

export function stripCiFailureFollowupMarker(body: string): string {
    CI_FAILURE_FOLLOWUP_MARKER_RE.lastIndex = 0;
    return body.replace(CI_FAILURE_FOLLOWUP_MARKER_RE, '').trim();
}

export function buildCiFailureFollowupComment(
    request: CiFailureFollowupRequest,
    failureExcerpt: string | undefined,
    dedupeKey = buildCiFailureDedupeKey(request),
    dependsOn: readonly string[] = [],
): string {
    return renderComment(request, [{ evidence: request.evidence, excerpt: failureExcerpt, dependsOn }], [buildCiFailureFollowupMarker(dedupeKey)]);
}

function renderComment(target: CiFailureFollowupTarget, checks: ReportedCheck[], markers: string[]): string {
    return [
        ...buildCommentContent(target, checks),
        '',
        ...markers,
        buildCiFailureHeadMarker(checks[0].evidence.sha),
    ].join('\n');
}

interface PreparedFailure extends ReportedCheck {
    request: CiFailureFollowupRequest;
    dedupeKey: string;
}

interface FollowupContext {
    octokit: CiFailureOctokit;
    redis: DedupeRedis;
    dependencies: CiFailureFollowupDependencies;
    correlationId: string;
    log: ReturnType<typeof logger.withCorrelation>;
}

/** Reports one failing CI source; see {@link postCiFailureFollowups}. */
export async function postCiFailureFollowup(
    request: CiFailureFollowupRequest,
    correlationId: string,
    dependencies: CiFailureFollowupDependencies = {},
): Promise<CiFailureFollowupResult> {
    return postCiFailureFollowups(request, [request.evidence], correlationId, dependencies);
}

/**
 * Reports failing CI sources of one head commit in one bot-authored comment
 * per head, or in further ones when they do not fit even without output. A Redis NX claim per source closes redelivery races (and those
 * between check_run and check_suite), while the marker scan makes
 * deduplication survive process restarts and Redis expiry. When a comment for
 * the same head exists, the checks are added to it instead of posting (best
 * effort: near-simultaneous deliveries in separate processes may both post, or
 * the later edit may drop the earlier check's entry).
 * When nothing is reported, the reason is the first source's.
 */
export async function postCiFailureFollowups(
    target: CiFailureFollowupTarget,
    evidence: readonly CiFailureEvidence[],
    correlationId: string,
    dependencies: CiFailureFollowupDependencies = {},
): Promise<CiFailureFollowupResult> {
    const { owner, repo, prNumber } = target;
    const log = logger.withCorrelation(correlationId);
    const isEnabled = dependencies.isEnabled ?? isAutoCiFollowupEnabledForRepository;
    if (!await isEnabled(owner, repo)) {
        log.debug({ owner, repo, prNumber }, 'Automatic failed-CI follow-up is disabled');
        return { posted: false, reason: 'disabled' };
    }

    const getOctokit = dependencies.getOctokit
        ?? (async () => await getAuthenticatedOctokit() as unknown as CiFailureOctokit);
    const octokit = await getOctokit();
    // One live read verifies both head and ownership, before any Redis claim, comment or edit.
    const sha = evidence[0]?.sha;
    if (!sha) return { posted: false, reason: 'duplicate' };
    const pr = dependencies.readCurrentPr ? await dependencies.readCurrentPr(sha)
        : (await withGitHubCaller('pr_head', () => octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: prNumber }))).data;
    const refusalReason = await prReportRefusal(pr, sha, prNumber);
    if (refusalReason) {
        log.debug({ owner, repo, prNumber, sha, reason: refusalReason }, 'Skipping automatic CI follow-up for this pull request');
        return { posted: false, reason: refusalReason };
    }
    const redis = dependencies.redisClient ?? getUltrafixStateRedis();
    const ctx: FollowupContext = { octokit, redis, dependencies, correlationId, log };

    const prepared: PreparedFailure[] = [];
    let refusal: CiFailureFollowupResult['reason'] | undefined;
    for (let start = 0; start < evidence.length; start += PREPARE_CONCURRENCY) {
        const outcomes = await Promise.all(evidence.slice(start, start + PREPARE_CONCURRENCY).map((item, offset) =>
            prepareFailure(ctx, { owner, repo, prNumber, evidence: item }, start + offset < MAX_CHECKS_WITH_DEPENDENCIES)));
        for (const outcome of outcomes) {
            if (typeof outcome === 'string') refusal ??= outcome;
            else prepared.push(outcome);
        }
    }
    if (prepared.length === 0) return { posted: false, reason: refusal ?? 'duplicate' };

    const headKey = [owner, repo, prNumber, prepared[0].evidence.sha].join('/').toLowerCase();
    return oneAtATime(headKey, () => claimAndReport(ctx, target, prepared));
}

/** Decide from the same live PR snapshot before claiming, preparing or publishing a report. */
async function prReportRefusal(pr: unknown, sha: string, prNumber: number): Promise<'ineligible_pr' | 'foreign_origin' | undefined> {
    if (!isRecord(pr) || pr.state !== 'open' || !isRecord(pr.head) || pr.head.sha !== sha || !await hasAutoCiPrLabel(pr.labels)) return 'ineligible_pr';
    const origin = await readPrOriginRegistry();
    if (origin?.(isRecord(pr.base) ? pr.base.repo : undefined, prNumber) === 'foreign') return 'foreign_origin';
    return undefined;
}

/** Reads what the report says about one failure, or why it starts no follow-up. Claims nothing. */
async function prepareFailure(ctx: FollowupContext, request: CiFailureFollowupRequest, withDependencies: boolean): Promise<PreparedFailure | 'duplicate' | 'cancellation_induced' | 'infrastructure'> {
    const { octokit, redis, dependencies, log } = ctx;
    const dedupeKey = buildCiFailureDedupeKey(request);
    // This read is only a cheap pre-check. Concurrent first deliveries still
    // need provenance followed by the atomic NX claim in claimAndReport.
    try {
        if (await redis.get(claimKey(dedupeKey)) !== null) return 'duplicate';
    } catch (error) {
        log.warn({ error: (error as Error).message }, 'Could not pre-check failed-CI follow-up claim');
    }
    if (await isCancellationInduced(octokit, request, dependencies, log)) return 'cancellation_induced';
    const annotations = await loadAnnotations(octokit, request, log);
    if (await isInfrastructureOnlyFailure(octokit, request, annotations, log)) return 'infrastructure';
    const excerpt = annotations ? buildAnnotationExcerpt(annotations) : undefined;
    const dependsOn = withDependencies ? await loadReportedDependencies(octokit, request, dependencies, log) : [];
    return { request, evidence: request.evidence, dedupeKey, excerpt, dependsOn };
}

function claimKey(dedupeKey: string): string {
    return `ci-failure-followup:${dedupeKey}`;
}

/** Reports the failures no other delivery claimed; an error releases the claims of those not yet reported. */
async function claimAndReport(ctx: FollowupContext, target: CiFailureFollowupTarget, prepared: PreparedFailure[]): Promise<CiFailureFollowupResult> {
    const { redis, log } = ctx;
    const claimed: PreparedFailure[] = [];
    const reported = new Set<PreparedFailure>();
    try {
        for (const failure of prepared) {
            const claim = await redis.set(claimKey(failure.dedupeKey), Date.now().toString(), 'EX', DEDUPE_TTL_SECONDS, 'NX');
            if (claim === 'OK') claimed.push(failure);
            else log.debug({ ...failureLogContext(failure.request), dedupeKey: failure.dedupeKey }, 'Automatic failed-CI follow-up already claimed');
        }
        if (claimed.length === 0) return { posted: false, reason: 'duplicate' };
        return await reportClaimedFailures(ctx, target, claimed, reported);
    } catch (error) {
        for (const failure of claimed) {
            if (reported.has(failure)) continue;
            try {
                await redis.del(claimKey(failure.dedupeKey));
            } catch (cleanupError) {
                log.warn({ cleanupError }, 'Failed to release failed-CI follow-up dedupe claim after an error');
            }
        }
        throw error;
    }
}

/** Lists claimed failures on the same head's comment, and posts those that do not fit there; `reported` collects them. */
async function reportClaimedFailures(
    ctx: FollowupContext, target: CiFailureFollowupTarget, claimed: PreparedFailure[], reported: Set<PreparedFailure>,
): Promise<CiFailureFollowupResult> {
    const { octokit, log } = ctx;
    const { owner, repo, prNumber } = target;
    const render = (checks: PreparedFailure[]) =>
        renderComment(target, checks, checks.map(check => buildCiFailureFollowupMarker(check.dedupeKey)));
    let failures = claimed;
    let sameHead: CiFailureCommentScan['sameHead'] = null;
    try {
        const scans = await scanExistingComments(octokit, claimed);
        sameHead = scans[0].sameHead;
        failures = claimed.filter((_, index) => !scans[index].duplicate);
    } catch (error) {
        // The atomic Redis claim still protects concurrent/redelivered
        // events. A transient comment-list failure should not hide a new CI
        // failure from the agent: it is posted as a new comment.
        log.warn({ error: (error as Error).message }, 'Could not scan PR comments for an existing failed-CI follow-up');
    }
    if (failures.length === 0) {
        log.debug({ owner, repo, prNumber }, 'Automatic failed-CI follow-up comment already exists');
        return { posted: false, reason: 'duplicate' };
    }

    if (sameHead) {
        const existing = sameHead;
        const append = (checks: PreparedFailure[]) => checks.reduce((body, check) => appendCheckToCiFailureComment(body, {
            title: checkTitle(check.evidence),
            section: buildCheckSection(check),
            marker: buildCiFailureFollowupMarker(check.dedupeKey),
        }), existing.body);
        const listed = failures.slice(0, countChecksWithinCommentLimit(failures, append));
        const updated = renderWithinCommentLimit(listed, append);
        if (listed.length > 0 && await editCiFailureComment(octokit, { owner, repo, commentId: existing.id, body: updated }, log)) {
            listed.forEach(failure => reported.add(failure));
            failures = failures.slice(listed.length);
            if (failures.length === 0) return { posted: false, reason: 'updated', body: updated };
        }
    }
    let firstBody: string | undefined;
    while (failures.length > 0) {
        // A check too long on its own is still attempted, as GitHub's limit is above ours.
        const count = Math.max(1, countChecksWithinCommentLimit(failures, render));
        const listed = failures.slice(0, count);
        const body = renderWithinCommentLimit(listed, render);
        await postComment(ctx, target, body);
        listed.forEach(failure => reported.add(failure));
        firstBody ??= body;
        log.info({ owner, repo, prNumber, sha: listed[0].evidence.sha, sources: listed.map(failure => failure.evidence.source) }, 'Posted automatic failed-CI follow-up comment');
        failures = failures.slice(count);
    }
    return { posted: true, reason: 'posted', body: firstBody };
}

async function postComment({ octokit, correlationId }: FollowupContext, { owner, repo, prNumber }: CiFailureFollowupTarget, body: string): Promise<void> {
    await withRetry(
        () => octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
            owner,
            repo,
            issue_number: prNumber,
            body,
        }),
        { maxAttempts: 3, baseDelay: 1000, maxDelay: 5000, exponentialBase: 2, correlationId },
        `post_ci_failure_followup_${owner}_${repo}_${prNumber}`,
    );
}

/**
 * The failed jobs of the same workflow run that this failed job directly
 * needs, for its dependency line. A job the repository marked non-blocking is
 * left out: its own failure is not reported. Empty whenever this is not
 * certain (see ciFailureJobDependencies), so no line is added.
 */
async function loadReportedDependencies(
    octokit: CiFailureOctokit,
    request: CiFailureFollowupRequest,
    dependencies: CiFailureFollowupDependencies,
    log: ReturnType<typeof logger.withCorrelation>,
): Promise<string[]> {
    if (request.evidence.kind !== 'check_run') return [];
    const related = await loadFailedJobDependencies(octokit, { owner: request.owner, repo: request.repo, url: request.evidence.url }, log);
    if (!related) return [];
    try {
        const nonBlocking = await (dependencies.loadNonBlockingChecks ?? getNonBlockingChecksForRepository)(request.owner, request.repo);
        return related.dependsOn.filter(name => !isNonBlockingCheck(name, nonBlocking));
    } catch (error) {
        log.debug({ error: (error as Error).message }, 'Could not read the non-blocking checks; adding no dependency line');
        return [];
    }
}

async function loadAnnotations(
    octokit: CiFailureOctokit,
    request: CiFailureFollowupRequest,
    log: ReturnType<typeof logger.withCorrelation>,
): Promise<CiFailureAnnotation[] | undefined> {
    if (request.evidence.kind !== 'check_run' || request.evidence.checkRunId == null) return undefined;
    try {
        return await loadCheckRunAnnotations(octokit, request);
    } catch (error) {
        // Output summaries are carried in the webhook and remain useful
        // when the annotations endpoint is temporarily unavailable.
        log.warn({ error: (error as Error).message }, 'Could not load check-run annotations; using webhook output instead');
        return undefined;
    }
}

async function loadCheckRunAnnotations(
    octokit: CiFailureOctokit,
    request: CiFailureFollowupRequest,
): Promise<CiFailureAnnotation[]> {
    if ((request.evidence.annotationsCount ?? 0) <= 0) return [];
    const parameters = {
        owner: request.owner,
        repo: request.repo,
        check_run_id: request.evidence.checkRunId as number,
        per_page: 100,
    };
    const data = octokit.paginate
        ? await octokit.paginate('GET /repos/{owner}/{repo}/check-runs/{check_run_id}/annotations', parameters)
        : (await octokit.request('GET /repos/{owner}/{repo}/check-runs/{check_run_id}/annotations', parameters)).data;
    return Array.isArray(data) ? data.filter(isRecord) as CiFailureAnnotation[] : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

/**
 * A failure caused by a deliberate cancellation of its workflow run is not a
 * code failure. Nothing is claimed for it, so a genuine failure of the same
 * check on a later attempt of this head still gets its follow-up.
 */
async function isCancellationInduced(
    octokit: CiFailureOctokit,
    request: CiFailureFollowupRequest,
    dependencies: CiFailureFollowupDependencies,
    log: ReturnType<typeof logger.withCorrelation>,
): Promise<boolean> {
    if (request.evidence.kind !== 'check_run') return false;
    try {
        const provenance = await findCancellationProvenance(octokit, {
            owner: request.owner,
            repo: request.repo,
            prNumber: request.prNumber,
            checkRunId: request.evidence.checkRunId,
            url: request.evidence.url,
            conclusion: request.evidence.state,
        }, dependencies.loadProprCancelledRuns);
        if (!provenance) return false;
        log.info({ ...failureLogContext(request), ...provenance }, 'Failed check run was caused by a deliberate workflow cancellation; no follow-up');
        return true;
    } catch (error) {
        // Unproven cancellation must not hide a genuine failure.
        log.warn({ error: (error as Error).message }, 'Could not determine whether a failed check run was cancellation-induced; posting follow-up');
        return false;
    }
}

/** One scan per failure; all are of the same head, so they agree on its comment. */
async function scanExistingComments(octokit: CiFailureOctokit, failures: PreparedFailure[]): Promise<CiFailureCommentScan[]> {
    if (!octokit.paginate) return failures.map(() => ({ duplicate: false, sameHead: null }));
    const { owner, repo, prNumber } = failures[0].request;
    const comments = await octokit.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
        owner,
        repo,
        issue_number: prNumber,
        per_page: 100,
    });
    const botUsernames = new Set(
        [getBotUsername(), 'propr-dev[bot]'].filter((name): name is string => Boolean(name)),
    );
    return failures.map(({ dedupeKey, evidence }) => scanCiFailureComments(comments, { dedupeKey, sha: evidence.sha, botUsernames }));
}

function failureLogContext(request: CiFailureFollowupRequest): Record<string, unknown> {
    return {
        owner: request.owner,
        repo: request.repo,
        prNumber: request.prNumber,
        sha: request.evidence.sha,
        source: request.evidence.source,
    };
}
