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
 * the landing subscriber closes it as completed (closing keywords are not relied on, since the
 * epic pull request may target a branch other than the default branch).
 *
 * Every entry point here is best effort: a failure is logged and never stops the plan.
 */
import type { Knex } from 'knex';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import { getAuthenticatedOctokit } from '../../auth/githubAuth.js';
import { loadEpicTrackingIssueEnabled } from '../../config/configManagerEpicTrackingIssue.js';
import { subscribePlanLanded, type PlanLanding } from './planLanding.js';

export type TrackingIssueRequest = (route: string, parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
type Log = Pick<typeof logger, 'info' | 'warn' | 'debug'>;

export const EPIC_TRACKING_ISSUE_KEY = 'epicTrackingIssue';
const SUB_ISSUES_KEY = 'epicTrackingIssueSubIssues';
const CLAIM_KEY = 'epicTrackingIssueClaim';
/** A creation claim older than this belongs to an attempt that stopped; a later start may take it over. */
const CLAIM_LEASE_MS = 10 * 60 * 1000;
const BRIEF_MAX_LENGTH = 600;
const SAFE_CONTEXT_CONFIG = "CASE WHEN json_valid(context_config) THEN context_config ELSE '{}' END";

export interface EpicTrackingIssueDeps {
    database?: Knex;
    /** GitHub REST requests with the installation token; defaults to the authenticated Octokit. */
    request?: TrackingIssueRequest;
    /** The setting; read from the instance configuration when omitted. */
    enabled?: boolean;
    log?: Log;
    now?: () => number;
}

function parseContext(value: unknown): Record<string, unknown> {
    try {
        const parsed = typeof value === 'string' ? JSON.parse(value || '{}') : value;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
        return {};
    }
}

function positiveInteger(value: unknown): number | null {
    const number = typeof value === 'string' && value.trim() ? Number(value) : value;
    return typeof number === 'number' && Number.isSafeInteger(number) && number > 0 ? number : null;
}

/** The plan's tracking issue number (`context_config.epicTrackingIssue`), or null without one. */
export function storedEpicTrackingIssue(contextConfig: unknown): number | null {
    return positiveInteger(parseContext(contextConfig)[EPIC_TRACKING_ISSUE_KEY]);
}

function storedSubIssues(context: Record<string, unknown>): Set<number> {
    const value = context[SUB_ISSUES_KEY];
    return new Set(Array.isArray(value) ? value.map(positiveInteger).filter((n): n is number => n !== null) : []);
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
    brief: string | null | undefined;
    issues: ReadonlyArray<{ number: number; done?: boolean }>;
    epicPrNumber: number | null;
}

export function buildEpicTrackingIssueBody({ brief, issues, epicPrNumber }: EpicTrackingIssueBodyInput): string {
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
    ].join('\n');
}

interface DraftRow { draft_id: string; repository: string; name?: string | null; initial_prompt?: string | null; context_config?: unknown }

async function readDraft(database: Knex, draftId: string): Promise<DraftRow | undefined> {
    return await database('task_drafts').where({ draft_id: draftId }).first('draft_id', 'repository', 'name', 'initial_prompt', 'context_config') as DraftRow | undefined;
}

async function readPlanIssues(database: Knex, draftId: string): Promise<Array<{ number: number; done: boolean }>> {
    const rows = await database('plan_issues').where({ draft_id: draftId }).orderBy('id').select('issue_number', 'status') as Array<{ issue_number: number; status: string }>;
    return rows.filter(row => row.status !== 'closed').map(row => ({ number: Number(row.issue_number), done: row.status === 'merged' }));
}

/** Rewrites the stored context (not a caller's earlier snapshot) in one transaction; `change` returning null writes nothing. */
async function updateContext(database: Knex, draftId: string, change: (context: Record<string, unknown>) => Record<string, unknown> | null): Promise<boolean> {
    return await database.transaction(async trx => {
        const stored = await trx('task_drafts').where({ draft_id: draftId }).first('context_config');
        if (!stored) return false;
        const next = change(parseContext(stored.context_config));
        if (!next) return false;
        await trx('task_drafts').where({ draft_id: draftId }).update({ context_config: JSON.stringify(next), updated_at: trx.fn.now() });
        return true;
    });
}

async function defaultRequest(): Promise<TrackingIssueRequest> {
    const octokit = await getAuthenticatedOctokit();
    return (route, parameters) => octokit.request(route, parameters) as Promise<{ data: unknown }>;
}

function errorStatus(error: unknown): number | undefined {
    const status = (error as { status?: unknown })?.status;
    return typeof status === 'number' ? status : undefined;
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
            if (status === 404 || status === 403) {
                log.warn({ owner, repo, trackingIssue, status, error: (error as Error)?.message },
                    'GitHub sub-issues are unavailable for this repository; the epic tracking issue keeps its task list instead');
                return { attached, unavailable: true };
            }
            if (status === 422) {
                // Already attached (a retry), or the issue already has another parent: either way not retried.
                log.debug({ owner, repo, trackingIssue, issueNumber, error: (error as Error)?.message }, 'Sub-issue not attached: GitHub refused it as already linked');
                attached.push(issueNumber);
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

/** The epic PR body line that links the tracking issue. */
export function epicTrackingIssueLine(trackingIssue: number): string {
    return `**Tracking issue:** #${trackingIssue}`;
}

/**
 * Creates the plan's tracking issue when the setting is on and the plan has none yet, attaches
 * the plan's issues as sub-issues and links it from the epic PR when that exists. Returns the
 * tracking issue number (an existing one is returned without any GitHub call), or null when there
 * is none. Never throws.
 */
export async function ensureEpicTrackingIssue(
    { draftId, owner, repo }: { draftId: string; owner: string; repo: string },
    deps: EpicTrackingIssueDeps = {},
): Promise<number | null> {
    const database = deps.database ?? db;
    const log = deps.log ?? logger;
    let claimToken: string | null = null;
    try {
        if (!(deps.enabled ?? await loadEpicTrackingIssueEnabled())) return null;
        const draft = await readDraft(database, draftId);
        if (!draft) return null;
        const existing = storedEpicTrackingIssue(draft.context_config);
        if (existing !== null) return existing;

        const claim = await claimCreation(database, draftId, deps.now ?? Date.now);
        if ('existing' in claim) return claim.existing;
        if (!claim.token) {
            log.info({ draftId }, 'Another start is creating the epic tracking issue; not creating a second one');
            return null;
        }
        claimToken = claim.token;

        const request = deps.request ?? await defaultRequest();
        const epicPrNumber = positiveInteger(parseContext(draft.context_config).epicPrNumber);
        const issues = await readPlanIssues(database, draftId);
        const trackingIssue = await createTrackingIssue(request, { draft, owner, repo, issues, epicPrNumber }, log);
        if (trackingIssue === null) {
            await releaseClaim(database, draftId, claimToken, log);
            return null;
        }
        await updateContext(database, draftId, stored => ({ ...withoutClaim(stored), [EPIC_TRACKING_ISSUE_KEY]: trackingIssue }));
        claimToken = null;
        log.info({ draftId, owner, repo, trackingIssue }, 'Created the epic tracking issue');

        const { attached } = await attachEpicSubIssues(request, { owner, repo, trackingIssue, issueNumbers: issues.map(issue => issue.number) }, log);
        if (attached.length) await storeAttached(database, draftId, attached, log);
        if (epicPrNumber) await linkTrackingIssueInEpicPR(request, { owner, repo, epicPrNumber, trackingIssue }, log);
        return trackingIssue;
    } catch (error) {
        log.warn({ draftId, error: (error as Error)?.message }, 'Epic tracking issue setup failed; the plan continues without it');
        if (claimToken) await releaseClaim(database, draftId, claimToken, log);
        return null;
    }
}

/**
 * Claims the creation in the stored context so concurrent starts of the same plan create one
 * issue: `existing` when it was created meanwhile, `token: null` while another start holds a live claim.
 */
async function claimCreation(database: Knex, draftId: string, now: () => number): Promise<{ existing: number } | { token: string | null }> {
    const token = `${now()}-${Math.random().toString(36).slice(2)}`;
    let existing: number | null = null;
    const claimed = await updateContext(database, draftId, context => {
        existing = storedEpicTrackingIssue(context);
        if (existing !== null) return null;
        const claim = context[CLAIM_KEY] as { at?: unknown } | undefined;
        if (claim && typeof claim.at === 'number' && now() - claim.at < CLAIM_LEASE_MS) return null;
        return { ...context, [CLAIM_KEY]: { token, at: now() } };
    });
    if (existing !== null) return { existing };
    return { token: claimed ? token : null };
}

/** Opens the tracking issue (no labels); null when GitHub refused it. */
async function createTrackingIssue(
    request: TrackingIssueRequest,
    { draft, owner, repo, issues, epicPrNumber }: { draft: DraftRow; owner: string; repo: string; issues: Array<{ number: number; done: boolean }>; epicPrNumber: number | null },
    log: Log,
): Promise<number | null> {
    try {
        const created = await request('POST /repos/{owner}/{repo}/issues', {
            owner, repo,
            title: `[Epic] ${draft.name || 'Unnamed Plan'}`,
            body: buildEpicTrackingIssueBody({ brief: draft.initial_prompt, issues, epicPrNumber }),
        });
        return positiveInteger((created.data as { number?: unknown })?.number);
    } catch (error) {
        log.warn({ draftId: draft.draft_id, owner, repo, status: errorStatus(error), error: (error as Error)?.message },
            'Could not create the epic tracking issue; the plan starts without one');
        return null;
    }
}

function withoutClaim(context: Record<string, unknown>): Record<string, unknown> {
    const next = { ...context };
    delete next[CLAIM_KEY];
    return next;
}

async function releaseClaim(database: Knex, draftId: string, token: string, log: Log): Promise<void> {
    try {
        await updateContext(database, draftId, context => {
            const claim = context[CLAIM_KEY] as { token?: unknown } | undefined;
            return claim?.token === token ? withoutClaim(context) : null;
        });
    } catch (error) {
        log.debug({ draftId, error: (error as Error)?.message }, 'Could not release the epic tracking issue claim; it lapses on its own');
    }
}

async function storeAttached(database: Knex, draftId: string, attached: readonly number[], log: Log): Promise<void> {
    try {
        await updateContext(database, draftId, context => ({ ...context, [SUB_ISSUES_KEY]: [...new Set([...storedSubIssues(context), ...attached])] }));
    } catch (error) {
        log.debug({ draftId, error: (error as Error)?.message }, 'Could not record the attached sub-issues');
    }
}

/**
 * Brings an existing tracking issue up to date: attaches plan issues that are not sub-issues yet
 * (issues published after the start) and rewrites its body (task list, epic PR link). Does nothing
 * for a plan without a tracking issue. Never throws.
 */
export async function syncEpicTrackingIssue(
    draftId: string, deps: Omit<EpicTrackingIssueDeps, 'enabled'> & { /** An epic PR just opened, before the plan records it. */ epicPrNumber?: number } = {},
): Promise<void> {
    const database = deps.database ?? db;
    const log = deps.log ?? logger;
    try {
        const draft = await readDraft(database, draftId);
        const trackingIssue = storedEpicTrackingIssue(draft?.context_config);
        if (!draft || trackingIssue === null) return;
        const [owner, repo] = draft.repository.split('/');
        if (!owner || !repo) return;
        const context = parseContext(draft.context_config);
        const issues = await readPlanIssues(database, draftId);
        const request = deps.request ?? await defaultRequest();
        const known = storedSubIssues(context);
        const missing = issues.map(issue => issue.number).filter(number => !known.has(number));
        if (missing.length) {
            const { attached } = await attachEpicSubIssues(request, { owner, repo, trackingIssue, issueNumbers: missing }, log);
            if (attached.length) await storeAttached(database, draftId, attached, log);
        }
        const epicPrNumber = positiveInteger(deps.epicPrNumber) ?? positiveInteger(context.epicPrNumber);
        try {
            await request('PATCH /repos/{owner}/{repo}/issues/{issue_number}', {
                owner, repo, issue_number: trackingIssue,
                body: buildEpicTrackingIssueBody({ brief: draft.initial_prompt, issues, epicPrNumber }),
            });
        } catch (error) {
            log.warn({ draftId, trackingIssue, error: (error as Error)?.message }, 'Could not update the epic tracking issue body');
        }
    } catch (error) {
        log.warn({ draftId, error: (error as Error)?.message }, 'Could not sync the epic tracking issue');
    }
}

/** Closes the landed plan's tracking issue as completed. Never throws. */
export async function closeEpicTrackingIssueOnLanding(landing: Pick<PlanLanding, 'draftId' | 'repository'>, deps: Omit<EpicTrackingIssueDeps, 'enabled'> = {}): Promise<boolean> {
    const database = deps.database ?? db;
    const log = deps.log ?? logger;
    try {
        const draft = await database('task_drafts').where({ draft_id: landing.draftId }).first('context_config') as { context_config?: unknown } | undefined;
        const trackingIssue = storedEpicTrackingIssue(draft?.context_config);
        if (trackingIssue === null) return false;
        const [owner, repo] = landing.repository.split('/');
        if (!owner || !repo) return false;
        const request = deps.request ?? await defaultRequest();
        await request('PATCH /repos/{owner}/{repo}/issues/{issue_number}', {
            owner, repo, issue_number: trackingIssue, state: 'closed', state_reason: 'completed',
        });
        log.info({ draftId: landing.draftId, repository: landing.repository, trackingIssue }, 'Closed the epic tracking issue: the plan landed');
        return true;
    } catch (error) {
        log.warn({ draftId: landing.draftId, error: (error as Error)?.message }, 'Could not close the epic tracking issue of a landed plan');
        return false;
    }
}

let unsubscribeLanding: (() => void) | null = null;

/** Subscribes the tracking issue closure to plan landings, once per process. */
export function registerEpicTrackingIssueLandingSubscriber(): void {
    if (unsubscribeLanding) return;
    unsubscribeLanding = subscribePlanLanded(async landing => { await closeEpicTrackingIssueOnLanding(landing); });
}

/** Whether this issue is the tracking issue of a plan (which ProPR never treats as work). Fails open. */
export async function isEpicTrackingIssue(repository: string, issueNumber: number, { database = db, log = logger }: { database?: Knex; log?: Log } = {}): Promise<boolean> {
    if (!repository || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) return false;
    try {
        const row = await database('task_drafts')
            .whereRaw('lower(repository) = ?', [repository.toLowerCase()])
            .whereRaw(`json_extract(${SAFE_CONTEXT_CONFIG}, '$.${EPIC_TRACKING_ISSUE_KEY}') = ?`, [issueNumber])
            .first('draft_id');
        return Boolean(row);
    } catch (error) {
        log.debug({ repository, issueNumber, error: (error as Error)?.message }, 'Could not check whether the issue is an epic tracking issue');
        return false;
    }
}
