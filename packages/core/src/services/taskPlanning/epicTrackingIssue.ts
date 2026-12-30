/**
 * The optional GitHub tracking issue of an epic plan (instance setting `epic_tracking_issue_enabled`).
 *
 * When an epic plan starts, ProPR creates one issue `[Epic] <plan name>` in the plan's repository.
 * Its body holds the plan's brief shortened to a paragraph, a task list of the plan's issues and,
 * once it exists, a link to the epic pull request. Each plan issue is attached as a GitHub
 * sub-issue; when the sub-issues API is unavailable (404/403, e.g. a plan without it) or fails,
 * the task list is the fallback and the plan continues.
 *
 * The issue number is stored on the plan (`context_config.epicTrackingIssue`) next to
 * `epicPrNumber`; that stored value is the once-guard, so a second start or a retry never creates
 * another. The tracking issue is never work: it gets no processing label, is not a plan issue,
 * and the intake ignores labels and comments on it (`isEpicTrackingIssue`). When the plan lands,
 * the landing subscriber (`epicTrackingIssueClosure.ts`) closes it as completed (closing keywords are not relied on, since the
 * epic pull request may target a branch other than the default branch).
 *
 * Every entry point here is best effort: a failure is logged and never stops the plan.
 */
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { isUnsupportedIssueTypeError } from '../githubIssueService.js';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import { loadEpicTrackingIssueEnabled } from '../../config/configManagerEpicTrackingIssue.js';
import {
    BODY_ISSUES_KEY, CLAIM_KEY, CLOCK_SLACK_MS, CREATION_PENDING_KEY, EPIC_TRACKING_ISSUE_KEY, RETIRED_TRACKING_KEY, SUB_ISSUES_KEY, SUB_ISSUES_UNAVAILABLE_KEY, defaultRequest, epicTrackingIssueMarker, epicCreationMarker, errorStatus,
    findCreatedTrackingIssue, parseContext, pendingCreationSince, pendingCreationMarker, positiveInteger, retiredTrackingIdentities, settleRetiredTrackingIssue, readDraft, readPlanIssues, storeTrackingIssue,
    storedEpicTrackingIssue, updateContext, withoutKeys,
    type TrackingDraftRow, type TrackingIssueFence, type TrackingIssueLog as Log, type TrackingIssueRequest,
} from './epicTrackingIssueStore.js';

export { EPIC_TRACKING_ISSUE_KEY, epicTrackingIssueMarker, storedEpicTrackingIssue, type TrackingIssueRequest };

/** A creation claim older than this belongs to an attempt that stopped; a later start may take it over. */
const CLAIM_LEASE_MS = 10 * 60 * 1000;
const BRIEF_MAX_LENGTH = 600;
const SAFE_CONTEXT_CONFIG = "CASE WHEN json_valid(context_config) THEN context_config ELSE '{}' END";
/** Body rewrites per sync: another status change recorded during a rewrite gets one more. */
const SYNC_MAX_PASSES = 3;

export interface EpicTrackingIssueDeps {
    database?: Knex;
    /** GitHub REST requests with the installation token; defaults to the authenticated Octokit. */
    request?: TrackingIssueRequest;
    /** The setting; read from the instance configuration when omitted. */
    enabled?: boolean;
    log?: Log;
    now?: () => number;
    /** Must still own the exact plan/publication after every remote await that writes a receipt. */
    fence?: TrackingIssueFence;
}

function storedSubIssues(context: Record<string, unknown>): Set<number> {
    const value = context[SUB_ISSUES_KEY];
    return new Set(Array.isArray(value) ? value.map(positiveInteger).filter((n): n is number => n !== null) : []);
}

/** Native attachment or a successfully written tracking-body fallback covers each issue. */
export function epicTrackingSetupComplete(raw: unknown, children: readonly number[]): boolean {
    const context = parseContext(raw);
    if (storedEpicTrackingIssue(context) === null) return false;
    const attached = storedSubIssues(context);
    const body = context[BODY_ISSUES_KEY];
    return children.every(number => attached.has(number) || (context[SUB_ISSUES_UNAVAILABLE_KEY] === true && Array.isArray(body) && body.includes(number)));
}

/** The plan's brief shortened to one paragraph. */
export function summarizeEpicBrief(brief: string | null | undefined, maxLength = BRIEF_MAX_LENGTH): string {
    if (typeof brief !== 'string') return '';
    const paragraph = brief.split(/\n\s*\n/).map(part => part.replace(/^#+\s*/gm, '').replace(/\s+/g, ' ').trim()).find(Boolean) ?? '';
    if (paragraph.length <= maxLength) return paragraph;
    const cut = paragraph.slice(0, maxLength - 1);
    const lastSpace = cut.lastIndexOf(' ');
    return `${(lastSpace > maxLength / 2 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

export interface EpicTrackingIssueBodyInput {
    /** The plan, written as a hidden marker so an unrecorded creation can be found again. */
    draftId?: string;
    creationMarker?: string;
    brief: string | null | undefined;
    issues: ReadonlyArray<{ number: number; done?: boolean }>;
    epicPrNumber: number | null;
}

export function buildEpicTrackingIssueBody({ draftId, creationMarker, brief, issues, epicPrNumber }: EpicTrackingIssueBodyInput): string {
    const summary = summarizeEpicBrief(brief);
    const taskList = issues.length
        ? issues.map(issue => `- [${issue.done ? 'x' : ' '}] #${issue.number}`).join('\n')
        : '_No issues yet._';
    return [
        ...(summary ? [summary, ''] : []),
        '### Issues',
        taskList,
        '',
        `**Epic PR:** ${epicPrNumber ? `#${epicPrNumber}` : '_not opened yet_'}`,
        '',
        '---',
        '*Tracking issue created by ProPR. It is not processed: labels and comments on it start no task. ProPR closes it when the plan lands.*',
        ...(draftId ? [epicTrackingIssueMarker(draftId)] : []),
        ...(creationMarker ? [epicCreationMarker(creationMarker)] : []),
    ].join('\n');
}

export interface SubIssueAttachResult {
    attached: number[];
    /** The sub-issues API answered 404 or 403: the task list in the body is the fallback. */
    unavailable: boolean;
}

/**
 * Attaches each issue as a sub-issue of the tracking issue
 * (`POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues` with the child's REST `id` as
 * `sub_issue_id`). Stops at the first 404/403 from that endpoint; other failures skip one issue.
 */
export async function attachEpicSubIssues(
    request: TrackingIssueRequest,
    { owner, repo, trackingIssue, issueNumbers }: { owner: string; repo: string; trackingIssue: number; issueNumbers: readonly number[] },
    log: Log = logger,
): Promise<SubIssueAttachResult> {
    const attached: number[] = [];
    for (const issueNumber of issueNumbers) {
        let childId: number | null;
        try {
            const child = await request('GET /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo, issue_number: issueNumber });
            childId = positiveInteger((child.data as { id?: unknown })?.id);
        } catch (error) {
            log.warn({ owner, repo, trackingIssue, issueNumber, error: (error as Error)?.message }, 'Could not read a plan issue to attach it to the epic tracking issue');
            continue;
        }
        if (childId === null) continue;
        try {
            await request('POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues', { owner, repo, issue_number: trackingIssue, sub_issue_id: childId });
            attached.push(issueNumber);
        } catch (error) {
            const status = errorStatus(error);
            const headers = (error as { response?: { headers?: Record<string, string> } })?.response?.headers;
            if ((status === 404 || status === 403) && (error as Error)?.name !== 'McpError' &&
                headers?.['x-ratelimit-remaining'] !== '0' && !headers?.['retry-after']) {
                log.warn({ owner, repo, trackingIssue, status, error: (error as Error)?.message },
                    'GitHub sub-issues are unavailable for this repository; the epic tracking issue keeps its task list instead');
                return { attached, unavailable: true };
            }
            if (status === 422) {
                // A refused attachment can also mean the child belongs to another parent.
                try {
                    const parent = await request('GET /repos/{owner}/{repo}/issues/{issue_number}/parent', { owner, repo, issue_number: issueNumber });
                    const { url } = parent.data as { url?: unknown };
                    const expectedPath = `/repos/${owner}/${repo}/issues/${trackingIssue}`.toLowerCase();
                    if (typeof url === 'string') {
                        const parsed = new URL(url);
                        if (parsed.origin === 'https://api.github.com' && parsed.pathname.toLowerCase() === expectedPath) attached.push(issueNumber);
                    }
                } catch (readError) {
                    log.debug({ trackingIssue, issueNumber, error: (readError as Error)?.message }, 'Could not verify the current parent');
                }
                continue;
            }
            log.warn({ owner, repo, trackingIssue, issueNumber, status, error: (error as Error)?.message }, 'Could not attach a plan issue as a sub-issue of the epic tracking issue');
        }
    }
    return { attached, unavailable: false };
}

/** Adds a link to the tracking issue to an existing epic PR body, once. */
async function linkTrackingIssueInEpicPR(
    request: TrackingIssueRequest, { owner, repo, epicPrNumber, trackingIssue }: { owner: string; repo: string; epicPrNumber: number; trackingIssue: number }, log: Log,
): Promise<void> {
    try {
        const pull = await request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: epicPrNumber });
        const data = pull.data as { body?: string | null; state?: string };
        if (data.state && data.state !== 'open') return;
        const body = data.body ?? '';
        const line = epicTrackingIssueLine(trackingIssue);
        if (body.includes(line)) return;
        await request('PATCH /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: epicPrNumber, body: `${body.trimEnd()}\n\n${line}` });
    } catch (error) {
        log.warn({ owner, repo, epicPrNumber, trackingIssue, error: (error as Error)?.message }, 'Could not link the epic tracking issue from the epic PR body');
    }
}

/**
 * Links the plan's tracking issue from an epic PR body that was written from an earlier read of
 * the plan (`linked`: the tracking issue that body links, or null). A tracking issue stored since
 * that read completed its creation without this PR (unrecorded then, or its link overwritten by
 * this body), so it is linked now. Call it once the plan records the PR and the body is written: a
 * tracking issue stored after this read links the recorded PR itself. Never throws.
 */
export async function linkStoredTrackingIssueInEpicPR(
    draftId: string, epicPrNumber: number,
    { linked, database = db, request, log = logger }: { linked: number | null; database?: Knex; request?: TrackingIssueRequest; log?: Log },
): Promise<void> {
    try {
        const draft = await readDraft(database, draftId);
        const trackingIssue = storedEpicTrackingIssue(draft?.context_config);
        if (!draft || trackingIssue === null || trackingIssue === linked) return;
        const [owner, repo] = draft.repository.split('/');
        if (!owner || !repo) return;
        await linkTrackingIssueInEpicPR(request ?? await defaultRequest(), { owner, repo, epicPrNumber, trackingIssue }, log);
    } catch (error) {
        log.warn({ draftId, epicPrNumber, error: (error as Error)?.message }, 'Could not link the epic tracking issue from the epic PR body');
    }
}

/** The epic PR body line that links the tracking issue. */
export function epicTrackingIssueLine(trackingIssue: number): string {
    return `**Tracking issue:** #${trackingIssue}`;
}

/**
 * Creates the plan's tracking issue when the setting is on and the plan has none yet, attaches
 * the plan's issues as sub-issues and links it from the epic PR when that exists. Returns the
 * tracking issue number (an existing one is returned without any GitHub call), or null when there
 * is none. Never throws.
 *
 * A creation whose outcome was not recorded (GitHub created the issue but storing its number
 * failed, or the request failed without a definite refusal) stays pending on the plan; the next
 * start looks the issue up by its marker before creating any replacement.
 */
export async function ensureEpicTrackingIssue(
    { draftId, owner, repo, publication = false }: { draftId: string; owner: string; repo: string; publication?: boolean },
    deps: EpicTrackingIssueDeps = {},
): Promise<number | null> {
    const database = deps.database ?? db;
    const log = deps.log ?? logger;
    let claimToken: string | null = null;
    try {
        if (!(deps.enabled ?? await loadEpicTrackingIssueEnabled())) return null;
        const draft = await readDraft(database, draftId);
        if (!draft || (deps.fence && !deps.fence(draft)) || draft.repository.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) return null;
        const existing = storedEpicTrackingIssue(draft.context_config);
        if (existing !== null) {
            // Reusing an existing Epic tracking issue (including one pre-linked on the plan):
            // attach any plan issues not yet recorded as sub-issues without creating a duplicate.
            const context = parseContext(draft.context_config);
            const issues = await readPlanIssues(database, draftId);
            const known = storedSubIssues(context);
            if (issues.some(issue => !known.has(issue.number)) && !epicTrackingSetupComplete(context, issues.map(issue => issue.number))) {
                const request = deps.request ?? await defaultRequest();
                await syncEpicTrackingIssue(draftId, { ...deps, database, request, log });
            }
            return existing;
        }

        const creationFence: TrackingIssueFence = row => (!deps.fence || deps.fence(row)) && (!publication || parseContext(row.context_config).useEpic === true);
        const claim = await claimCreation(database, draftId, deps.now ?? Date.now, publication, creationFence);
        if ('existing' in claim) return claim.existing;
        if (!claim.token) {
            log.info({ draftId }, 'Another start is creating the epic tracking issue; not creating a second one');
            return null;
        }
        claimToken = claim.token;

        const request = deps.request ?? await defaultRequest();
        const epicPrNumber = positiveInteger(parseContext(draft.context_config).epicPrNumber);
        if (claim.pendingSince !== null) {
            // An earlier attempt may have created the issue without recording it: find it before creating another.
            const recovered = await recoverUnrecordedCreation({ draftId, owner, repo, since: claim.pendingSince, marker: claim.marker, token: claimToken, epicPrNumber }, { ...deps, fence: creationFence, database, request, log });
            if (recovered !== null) return recovered;
        }
        const issues = await readPlanIssues(database, draftId);
        const mayCreate = async () => {
            const latest = await readDraft(database, draftId);
            const context = parseContext(latest?.context_config);
            const activeClaim = context[CLAIM_KEY] as { token?: unknown } | undefined;
            return Boolean(latest && (!deps.fence || deps.fence(latest)) && (!publication || context.useEpic === true) &&
                storedEpicTrackingIssue(context) === null && activeClaim?.token === claimToken);
        };
        const created = await createTrackingIssue(request, { draft, owner, repo, issues, epicPrNumber, creationMarker: claim.marker }, log, mayCreate);
        if (!('number' in created)) {
            const settled = created.refused && claim.pendingSince === null;
            await releaseClaim(database, draftId, claimToken, { settled, log });
            if (settled) await settleRetiredTrackingIssue(database, draftId, { marker: claim.marker, since: claim.creationSince }, null);
            return null;
        }
        const trackingIssue = created.number;
        if (!await storeTrackingIssue(database, draftId, trackingIssue, claimToken, creationFence, issues.map(issue => issue.number))) {
            await settleRetiredTrackingIssue(database, draftId, { marker: claim.marker, since: claim.creationSince }, trackingIssue);
            return null;
        }
        claimToken = null;
        log.info({ draftId, owner, repo, trackingIssue }, 'Created the epic tracking issue');

        await completeCreatedTrackingIssue({ draftId, owner, repo, trackingIssue, issues, epicPrNumber }, { ...deps, database, request, log });
        return trackingIssue;
    } catch (error) {
        // The creation stays pending (when it was attempted): a later start reconciles it before creating another.
        log.warn({ draftId, error: (error as Error)?.message }, 'Epic tracking issue setup failed; the plan continues without it');
        if (claimToken) await releaseClaim(database, draftId, claimToken, { settled: false, log });
        return null;
    }
}

/**
 * Brings a just-created tracking issue up to the plan as it is now, and links the epic PR. The
 * body was written from the plan's issues and epic PR read before the creation; a publication, a
 * status change or an epic PR opened since then found no tracking issue to update (it was not
 * stored yet), so the sync, run once the number is stored, attaches the plan's current issues and
 * rewrites the body when it differs from what the creation wrote. Changes after the store sync
 * themselves.
 */
async function completeCreatedTrackingIssue(
    { draftId, owner, repo, trackingIssue, issues, epicPrNumber }:
        { draftId: string; owner: string; repo: string; trackingIssue: number; issues: ReadonlyArray<{ number: number; done: boolean }>; epicPrNumber: number | null },
    deps: EpicTrackingIssueDeps & { database: Knex; request: TrackingIssueRequest; log: Log },
): Promise<void> {
    const { database, request, log } = deps;
    await syncEpicTrackingIssue(draftId, { ...deps, written: { issues, epicPrNumber } });
    const current = await readDraft(database, draftId);
    if (!current || (deps.fence && !deps.fence(current)) || storedEpicTrackingIssue(current.context_config) !== trackingIssue) return;
    const recordedEpicPR = positiveInteger(parseContext(current.context_config).epicPrNumber);
    const linkedEpicPR = recordedEpicPR ?? epicPrNumber;
    if (linkedEpicPR) await linkTrackingIssueInEpicPR(request, { owner, repo, epicPrNumber: linkedEpicPR, trackingIssue }, log);
}

/**
 * Finds the issue an earlier, unrecorded creation made and adopts it as the plan's tracking issue
 * (storing it also settles the claim), bringing its sub-issues, body and epic PR link up to date.
 * Null when GitHub holds none; throws when the lookup failed, so no replacement is created.
 */
async function recoverUnrecordedCreation(
    { draftId, owner, repo, since, marker, token, epicPrNumber }: { draftId: string; owner: string; repo: string; since: number; marker?: string; token: string; epicPrNumber: number | null },
    deps: EpicTrackingIssueDeps & { database: Knex; request: TrackingIssueRequest; log: Log },
): Promise<number | null> {
    const { database, request, log } = deps;
    const recovered = await findCreatedTrackingIssue(request, { owner, repo, draftId, since, marker });
    if (recovered === null) return null;
    if (!await storeTrackingIssue(database, draftId, recovered, token, deps.fence)) {
        await settleRetiredTrackingIssue(database, draftId, { marker, since }, recovered);
        throw new Error('Epic publication no longer owns its tracking receipt');
    }
    log.info({ draftId, owner, repo, trackingIssue: recovered }, 'Recovered the epic tracking issue of an unrecorded creation');
    await syncEpicTrackingIssue(draftId, deps);
    const current = await readDraft(database, draftId);
    if (epicPrNumber && current && (!deps.fence || deps.fence(current)) && storedEpicTrackingIssue(current.context_config) === recovered) await linkTrackingIssueInEpicPR(request, { owner, repo, epicPrNumber, trackingIssue: recovered }, log);
    return recovered;
}

/**
 * Claims the creation in the stored context so concurrent starts of the same plan create one
 * issue: `existing` when it was created meanwhile, `token: null` while another start holds a live
 * claim. The claim also marks the creation pending; `pendingSince` is an earlier attempt's still
 * unrecorded creation, which must be looked up before creating another.
 */
async function claimCreation(
    database: Knex, draftId: string, now: () => number, publication: boolean, fence?: TrackingIssueFence,
): Promise<{ existing: number } | { token: string | null; pendingSince: number | null; marker?: string; creationSince?: number }> {
    const token = randomUUID();
    let existing: number | null = null;
    let pendingSince: number | null = null;
    let marker: string | undefined;
    let creationSince: number | undefined;
    const claimed = await updateContext(database, draftId, context => {
        existing = storedEpicTrackingIssue(context);
        if (existing !== null || (publication && context.useEpic !== true)) return null;
        const claim = context[CLAIM_KEY] as { at?: unknown } | undefined;
        if (claim && typeof claim.at === 'number' && now() - claim.at < CLAIM_LEASE_MS) return null;
        pendingSince = pendingCreationSince(context);
        marker = pendingSince === null && (publication || retiredTrackingIdentities(context).length > 0) ? token : pendingCreationMarker(context);
        creationSince = pendingSince ?? now();
        return { ...context, [CLAIM_KEY]: { token, at: now() }, [CREATION_PENDING_KEY]: { since: creationSince, ...(marker ? { marker } : {}) } };
    }, fence);
    if (existing !== null) return { existing };
    return claimed ? { token, pendingSince, marker, creationSince } : { token: null, pendingSince: null };
}

/**
 * Opens the tracking issue (no labels), setting GitHub's native Issue Type `Epic` with a clean
 * plan title. On a definite type-specific `422` or `404` rejection, retries once
 * without `type` using `[Epic] <plan name>`. `refused` when GitHub answered with a definite
 * refusal (a 4xx other than a timeout or rate limit), so no issue exists; otherwise unknown.
 */
async function createTrackingIssue(
    request: TrackingIssueRequest,
    { draft, owner, repo, issues, epicPrNumber, creationMarker }: { draft: TrackingDraftRow; owner: string; repo: string; issues: Array<{ number: number; done: boolean }>; epicPrNumber: number | null; creationMarker?: string },
    log: Log,
    mayCreate?: () => Promise<boolean>,
): Promise<{ number: number } | { refused: boolean }> {
    const planTitle = draft.name || 'Unnamed Plan';
    const body = buildEpicTrackingIssueBody({ draftId: draft.draft_id, creationMarker, brief: draft.initial_prompt, issues, epicPrNumber });
    if (mayCreate && !await mayCreate()) return { refused: true };
    try {
        const created = await request('POST /repos/{owner}/{repo}/issues', {
            owner, repo,
            title: planTitle,
            type: 'Epic',
            body,
        });
        const number = positiveInteger((created.data as { number?: unknown })?.number);
        return number === null ? { refused: false } : { number };
    } catch (error) {
        const status = errorStatus(error);
        if (isUnsupportedIssueTypeError(error)) {
            log.warn({ draftId: draft.draft_id, owner, repo, status, error: (error as Error)?.message },
                'GitHub rejected native Epic issue type; retrying tracking issue without type');
            if (mayCreate && !await mayCreate()) return { refused: true };
            try {
                const fallback = await request('POST /repos/{owner}/{repo}/issues', {
                    owner, repo,
                    title: `[Epic] ${planTitle}`,
                    body,
                });
                const number = positiveInteger((fallback.data as { number?: unknown })?.number);
                return number === null ? { refused: false } : { number };
            } catch (fallbackError) {
                const fallbackStatus = errorStatus(fallbackError);
                log.warn({ draftId: draft.draft_id, owner, repo, status: fallbackStatus, error: (fallbackError as Error)?.message },
                    'Could not create the epic tracking issue; the plan starts without one');
                return { refused: fallbackStatus !== undefined && fallbackStatus >= 400 && fallbackStatus < 500 && fallbackStatus !== 408 && fallbackStatus !== 429 };
            }
        }
        log.warn({ draftId: draft.draft_id, owner, repo, status, error: (error as Error)?.message },
            'Could not create the epic tracking issue; the plan starts without one');
        return { refused: status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429 };
    }
}

/** Releases the creation claim; `settled` also clears the pending creation (GitHub refused it, so no issue exists). */
async function releaseClaim(database: Knex, draftId: string, token: string, { settled, log }: { settled: boolean; log: Log }): Promise<void> {
    try {
        await updateContext(database, draftId, context => {
            const claim = context[CLAIM_KEY] as { token?: unknown } | undefined;
            if (claim?.token !== token) return null;
            return settled ? withoutKeys(context, CLAIM_KEY, CREATION_PENDING_KEY) : withoutKeys(context, CLAIM_KEY);
        });
    } catch (error) {
        log.debug({ draftId, error: (error as Error)?.message }, 'Could not release the epic tracking issue claim; it lapses on its own');
    }
}

async function storeAttached(database: Knex, draftId: string, trackingIssue: number, attached: readonly number[], unavailable: boolean, log: Log, fence?: TrackingIssueFence): Promise<void> {
    try {
        await updateContext(database, draftId, context => storedEpicTrackingIssue(context) !== trackingIssue ? null : ({ ...context, [SUB_ISSUES_KEY]: [...new Set([...storedSubIssues(context), ...attached])], ...(unavailable ? { [SUB_ISSUES_UNAVAILABLE_KEY]: true } : {}) }), fence);
    } catch (error) {
        log.debug({ draftId, error: (error as Error)?.message }, 'Could not record the attached sub-issues');
    }
}

const sameIssues = (a: ReadonlyArray<{ number: number; done: boolean }>, b: ReadonlyArray<{ number: number; done: boolean }>) =>
    a.length === b.length && a.every((issue, index) => issue.number === b[index].number && issue.done === b[index].done);

/** Whether a body written from `written` (a just-created issue's) already shows these issues and epic PR. */
const showsAlready = (written: { issues: ReadonlyArray<{ number: number; done: boolean }>; epicPrNumber: number | null } | undefined,
    issues: ReadonlyArray<{ number: number; done: boolean }>, epicPrNumber: number | null) =>
    written !== undefined && sameIssues(issues, written.issues) && epicPrNumber === written.epicPrNumber;

/** Attaches the plan issues that are not recorded as sub-issues yet, and records those attached. */
async function attachMissingSubIssues(
    { draftId, owner, repo, trackingIssue, issues, known, unavailable }:
        { draftId: string; owner: string; repo: string; trackingIssue: number; issues: ReadonlyArray<{ number: number }>; known: ReadonlySet<number>; unavailable?: boolean },
    { database, request, log, fence }: { database: Knex; request: TrackingIssueRequest; log: Log; fence?: TrackingIssueFence },
): Promise<void> {
    const missing = issues.map(issue => issue.number).filter(number => !known.has(number));
    if (!missing.length || unavailable) return;
    const guarded: TrackingIssueRequest = async (route, parameters) => {
        const current = await readDraft(database, draftId);
        if (!current || (fence && !fence(current)) || storedEpicTrackingIssue(current.context_config) !== trackingIssue) {
            throw new Error('Epic tracking issue no longer belongs to this plan revision');
        }
        return request(route, parameters);
    };
    const { attached, unavailable: refused } = await attachEpicSubIssues(guarded, { owner, repo, trackingIssue, issueNumbers: missing }, log);
    if (attached.length || refused) await storeAttached(database, draftId, trackingIssue, attached, refused, log, fence);
}

/**
 * Brings an existing tracking issue up to date: attaches plan issues that are not sub-issues yet
 * (issues published after the start) and rewrites its body (task list, epic PR link). Does nothing
 * for a plan without a tracking issue. Never throws.
 *
 * Runs after every plan issue merge or closure, so the task list follows merged work also where
 * it is the only progress (sub-issues unavailable). Each rewrite re-reads the plan issues once it
 * is written, with the epic PR the plan records, and writes again when either changed meanwhile,
 * so of two concurrent syncs the last write carries both changes.
 */
export async function syncEpicTrackingIssue(
    draftId: string, deps: Omit<EpicTrackingIssueDeps, 'enabled'> & {
        /** An epic PR just opened, before the plan records it. */ epicPrNumber?: number;
        /** What the tracking issue body already shows (a just-created issue): not rewritten while the plan still matches it. */
        written?: { issues: ReadonlyArray<{ number: number; done: boolean }>; epicPrNumber: number | null };
    } = {},
): Promise<void> {
    const database = deps.database ?? db;
    const log = deps.log ?? logger;
    try {
        const draft = await readDraft(database, draftId);
        const trackingIssue = storedEpicTrackingIssue(draft?.context_config);
        if (!draft || trackingIssue === null || (deps.fence && !deps.fence(draft))) return;
        const [owner, repo] = draft.repository.split('/');
        if (!owner || !repo) return;
        const context = parseContext(draft.context_config);
        let issues = await readPlanIssues(database, draftId);
        const request = deps.request ?? await defaultRequest();
        await attachMissingSubIssues({ draftId, owner, repo, trackingIssue, issues, known: storedSubIssues(context), unavailable: context[SUB_ISSUES_UNAVAILABLE_KEY] === true }, { database, request, log, fence: deps.fence });
        // An epic PR this caller just opened wins over the plan's record, which may still name an earlier one.
        const linkedEpicPR = (stored: unknown) => positiveInteger(deps.epicPrNumber) ?? positiveInteger(parseContext(stored).epicPrNumber);
        let epicPrNumber = linkedEpicPR(draft.context_config);
        if (showsAlready(deps.written, issues, epicPrNumber)) return;
        for (let pass = 1; pass <= SYNC_MAX_PASSES; pass++) {
            try {
                const before = await readDraft(database, draftId);
                if (!before || (deps.fence && !deps.fence(before)) || storedEpicTrackingIssue(before.context_config) !== trackingIssue) return;
                await request('PATCH /repos/{owner}/{repo}/issues/{issue_number}', {
                    owner, repo, issue_number: trackingIssue,
                    body: buildEpicTrackingIssueBody({ draftId, brief: draft.initial_prompt, issues, epicPrNumber }),
                });
                await updateContext(database, draftId, stored => storedEpicTrackingIssue(stored) === trackingIssue
                    ? { ...stored, [BODY_ISSUES_KEY]: issues.map(issue => issue.number) } : null, deps.fence);
            } catch (error) {
                log.warn({ draftId, trackingIssue, error: (error as Error)?.message }, 'Could not update the epic tracking issue body');
                return;
            }
            // Read back what the body must show: a sync started before the epic PR opened would
            // otherwise leave its stale "not opened yet" over the link a concurrent sync wrote.
            const [current, stored] = await Promise.all([readPlanIssues(database, draftId), readDraft(database, draftId)]);
            if (!stored || (deps.fence && !deps.fence(stored)) || storedEpicTrackingIssue(stored.context_config) !== trackingIssue) return;
            const currentEpicPR = linkedEpicPR(stored.context_config);
            if (sameIssues(current, issues) && currentEpicPR === epicPrNumber) return;
            issues = current;
            epicPrNumber = currentEpicPR;
        }
    } catch (error) {
        log.warn({ draftId, error: (error as Error)?.message }, 'Could not sync the epic tracking issue');
    }
}

/**
 * Whether this issue is the tracking issue of a plan (which ProPR never treats as work).
 *
 * A plan of this repository whose creation is still pending (GitHub may have created the issue
 * while storing its number failed) is checked too: the issue is read from GitHub and, when it
 * carries that plan's marker and was created since the attempt, it is adopted as the plan's
 * tracking issue. While such a creation is pending and the issue cannot be read, the answer is
 * unknown: an {@link EpicTrackingIssueLookupError} is thrown so the intake starts no work yet
 * leaves the delivery unsettled (the relay redelivers it, the poller comes back), instead of
 * discarding a trigger that may be on ordinary work. Otherwise fails open.
 */
export async function isEpicTrackingIssue(
    repository: string, issueNumber: number,
    { database = db, log = logger, request }: { database?: Knex; log?: Log; request?: TrackingIssueRequest } = {},
): Promise<boolean> {
    if (!repository || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) return false;
    let pending: Array<{ draftId: string; since: number; marker?: string; retired?: boolean }>;
    try {
        const inRepository = () => database('task_drafts').whereRaw('lower(repository) = ?', [repository.toLowerCase()]);
        const row = await inRepository()
            .whereRaw(`json_extract(${SAFE_CONTEXT_CONFIG}, '$.${EPIC_TRACKING_ISSUE_KEY}') = ?`, [issueNumber])
            .first('draft_id');
        if (row) return true;
        const rows = await inRepository().where(builder => builder
            .whereRaw(`json_extract(${SAFE_CONTEXT_CONFIG}, '$.${CREATION_PENDING_KEY}') IS NOT NULL`)
            .orWhereRaw(`json_extract(${SAFE_CONTEXT_CONFIG}, '$.${RETIRED_TRACKING_KEY}') IS NOT NULL`))
            .select('draft_id', 'context_config') as Array<{ draft_id: string; context_config: unknown }>;
        pending = [];
        for (const draft of rows) {
            const context = parseContext(draft.context_config);
            const retired = retiredTrackingIdentities(context);
            if (retired.some(entry => 'number' in entry && entry.number === issueNumber)) return true;
            const since = pendingCreationSince(context);
            if (since !== null && storedEpicTrackingIssue(context) === null) pending.push({ draftId: draft.draft_id, since, marker: pendingCreationMarker(context) });
            for (const entry of retired) if ('since' in entry) pending.push({ draftId: draft.draft_id, ...entry, retired: true });
        }
    } catch (error) {
        log.debug({ repository, issueNumber, error: (error as Error)?.message }, 'Could not check whether the issue is an epic tracking issue');
        return false;
    }
    if (!pending.length) return false;
    return await matchPendingCreation(repository, issueNumber, pending, { database, log, request });
}

/**
 * Whether an issue is an epic tracking issue could not be decided: a plan of the repository has an
 * unrecorded tracking issue creation and the issue could not be read. Retryable, not a verdict.
 */
export class EpicTrackingIssueLookupError extends Error {
    constructor(readonly repository: string, readonly issueNumber: number, options?: { cause?: unknown }) {
        super(`Could not tell whether ${repository}#${issueNumber} is an epic tracking issue (an unrecorded creation is pending); retry the delivery`, options);
        this.name = 'EpicTrackingIssueLookupError';
    }
}

/**
 * Reads the issue and adopts it when it is a pending creation's tracking issue. Throws
 * {@link EpicTrackingIssueLookupError} when it cannot be read.
 */
async function matchPendingCreation(
    repository: string, issueNumber: number, pending: ReadonlyArray<{ draftId: string; since: number; marker?: string; retired?: boolean }>,
    { database, log, request }: { database: Knex; log: Log; request?: TrackingIssueRequest },
): Promise<boolean> {
    const [owner, repo] = repository.split('/');
    let issue: { body?: unknown; created_at?: unknown; pull_request?: unknown };
    try {
        const response = await (request ?? await defaultRequest())('GET /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo, issue_number: issueNumber });
        issue = (response.data ?? {}) as typeof issue;
    } catch (error) {
        log.warn({ repository, issueNumber, error: (error as Error)?.message },
            'An epic tracking issue creation is unrecorded and the issue could not be read; leaving the intake for a retry');
        throw new EpicTrackingIssueLookupError(repository, issueNumber, { cause: error });
    }
    if (issue.pull_request || typeof issue.body !== 'string') return false;
    const createdAt = typeof issue.created_at === 'string' ? Date.parse(issue.created_at) : NaN;
    const owning = pending.find(({ draftId, since, marker }) =>
        (issue.body as string).includes(epicTrackingIssueMarker(draftId)) && (!marker || (issue.body as string).includes(epicCreationMarker(marker))) && !(createdAt < since - CLOCK_SLACK_MS));
    if (!owning) return false;
    try {
        if (owning.retired) {
            await settleRetiredTrackingIssue(database, owning.draftId, owning, issueNumber);
            return true;
        }
        // Adopted only while the plan still has no tracking issue; storing it settles the pending creation.
        await updateContext(database, owning.draftId, context => storedEpicTrackingIssue(context) !== null ||
            pendingCreationSince(context) !== owning.since || pendingCreationMarker(context) !== owning.marker ? null
            : { ...withoutKeys(context, CLAIM_KEY, CREATION_PENDING_KEY), [EPIC_TRACKING_ISSUE_KEY]: issueNumber });
        log.info({ draftId: owning.draftId, repository, trackingIssue: issueNumber }, 'Recovered the epic tracking issue of an unrecorded creation at intake');
    } catch (error) {
        log.warn({ draftId: owning.draftId, repository, issueNumber, error: (error as Error)?.message }, 'Could not record the recovered epic tracking issue');
    }
    return true;
}
