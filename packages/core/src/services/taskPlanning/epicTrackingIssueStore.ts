/**
 * Shared state of the epic tracking issue (see `epicTrackingIssue.ts`): what the plan stores in
 * `context_config`, how it is read and rewritten, and how a tracking issue whose creation was not
 * recorded is found again on GitHub. Internal to the tracking issue modules.
 */
import type { Knex } from 'knex';
import logger from '../../utils/logger.js';
import { getAuthenticatedOctokit } from '../../auth/githubAuth.js';
import { lockPlanRow } from './planStartAdmission.js';

export type TrackingIssueRequest = (route: string, parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
export type TrackingIssueLog = Pick<typeof logger, 'info' | 'warn' | 'debug'>;

export const EPIC_TRACKING_ISSUE_KEY = 'epicTrackingIssue';
export const SUB_ISSUES_KEY = 'epicTrackingIssueSubIssues';
export const SUB_ISSUES_UNAVAILABLE_KEY = 'epicTrackingIssueSubIssuesUnavailable';
export const BODY_ISSUES_KEY = 'epicTrackingIssueBodyIssues';
/** Retired tracking parents remain non-work, never the active parent of a newer publication. */
export const RETIRED_TRACKING_KEY = 'epicTrackingIssueRetired';
export type RetiredTrackingIdentity = { number: number } | { since: number; marker?: string };
export const CLAIM_KEY = 'epicTrackingIssueClaim';
/**
 * A creation was attempted and its outcome is not recorded yet (`{ since: <ms> }`): GitHub may hold
 * an issue the plan does not know. Cleared once the number is stored, or when GitHub refused the creation.
 */
export const CREATION_PENDING_KEY = 'epicTrackingIssueCreation';
/** The tracking issue of a landed plan was closed (or GitHub answered 410 Gone for it): the closure is no longer owed. */
export const CLOSED_KEY = 'epicTrackingIssueClosed';

export function parseContext(value: unknown): Record<string, unknown> {
    try {
        const parsed = typeof value === 'string' ? JSON.parse(value || '{}') : value;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
        return {};
    }
}

export function positiveInteger(value: unknown): number | null {
    const number = typeof value === 'string' && value.trim() ? Number(value) : value;
    return typeof number === 'number' && Number.isSafeInteger(number) && number > 0 ? number : null;
}

/** The plan's tracking issue number (`context_config.epicTrackingIssue`), or null without one. */
export function storedEpicTrackingIssue(contextConfig: unknown): number | null {
    return positiveInteger(parseContext(contextConfig)[EPIC_TRACKING_ISSUE_KEY]);
}

/** When an unrecorded creation was first attempted, or null when none is pending. */
export function pendingCreationSince(context: Record<string, unknown>): number | null {
    const since = (context[CREATION_PENDING_KEY] as { since?: unknown } | undefined)?.since;
    return typeof since === 'number' && Number.isFinite(since) ? since : null;
}

/** A generation-specific marker on publication-time creates; legacy pending claims have none. */
export function pendingCreationMarker(context: Record<string, unknown>): string | undefined {
    const marker = (context[CREATION_PENDING_KEY] as { marker?: unknown } | undefined)?.marker;
    return typeof marker === 'string' && marker ? marker : undefined;
}
export function epicCreationMarker(marker: string): string { return `<!-- propr:epic-tracking-attempt ${marker} -->`; }

export function retiredTrackingIdentities(context: Record<string, unknown>): RetiredTrackingIdentity[] {
    const value = context[RETIRED_TRACKING_KEY];
    if (!Array.isArray(value)) return [];
    return value.flatMap((entry): RetiredTrackingIdentity[] => {
        if (!entry || typeof entry !== 'object') return [];
        const number = positiveInteger(entry.number);
        if (number !== null) return [{ number }];
        if (typeof entry.since !== 'number' || !Number.isFinite(entry.since)) return [];
        return [{ since: entry.since, ...(typeof entry.marker === 'string' ? { marker: entry.marker } : {}) }];
    });
}

/** A late response may settle its retired identity, never populate an active tracking receipt. */
export async function settleRetiredTrackingIssue(database: Knex, draftId: string, identity: { since?: number; marker?: string }, number: number | null): Promise<boolean> {
    return updateContext(database, draftId, context => {
        const retired = retiredTrackingIdentities(context);
        const match = (entry: RetiredTrackingIdentity) => 'since' in entry &&
            (identity.marker ? entry.marker === identity.marker : !entry.marker && entry.since === identity.since);
        if (!retired.some(match)) return null;
        const next = retired.filter(entry => !match(entry));
        if (number !== null && !next.some(entry => 'number' in entry && entry.number === number)) next.push({ number });
        return next.length ? { ...context, [RETIRED_TRACKING_KEY]: next } : withoutKeys(context, RETIRED_TRACKING_KEY);
    // Do not change another active publisher's exact context CAS; intake still suppresses the marker.
    }, row => row.status !== 'executing');
}

/** The hidden line that ties a tracking issue to its plan, so an unrecorded creation can be found again. */
export function epicTrackingIssueMarker(draftId: string): string {
    return `<!-- propr:epic-tracking-issue ${draftId} -->`;
}

export interface TrackingDraftRow extends Record<string, unknown> { draft_id: string; repository: string; name?: string | null; initial_prompt?: string | null; context_config?: unknown }
export type TrackingIssueFence = (row: TrackingDraftRow) => boolean;


export async function readDraft(database: Knex, draftId: string): Promise<TrackingDraftRow | undefined> {
    return await database('task_drafts').where({ draft_id: draftId }).first('*') as TrackingDraftRow | undefined;
}

export async function readPlanIssues(database: Knex, draftId: string): Promise<Array<{ number: number; done: boolean }>> {
    const rows = await database('plan_issues').where({ draft_id: draftId }).orderBy('id').select('issue_number', 'status') as Array<{ issue_number: number; status: string }>;
    return rows.filter(row => row.status !== 'closed').map(row => ({ number: Number(row.issue_number), done: row.status === 'merged' }));
}

/** Rewrites the stored context (not a caller's earlier snapshot) in one transaction; `change` returning null writes nothing. */
export async function updateContext(database: Knex, draftId: string, change: (context: Record<string, unknown>) => Record<string, unknown> | null,
    fence?: TrackingIssueFence): Promise<boolean> {
    return database.transaction(async trx => {
        const stored = await lockPlanRow<TrackingDraftRow>(trx, draftId, ['*']);
        if (!stored || (fence && !fence(stored))) return false;
        const next = change(parseContext(stored.context_config));
        if (!next) return false;
        const row = trx('task_drafts').where({ draft_id: draftId });
        if (stored.context_config == null) row.whereNull('context_config');
        else row.where('context_config', stored.context_config);
        return Boolean(await row.update({ context_config: JSON.stringify(next), updated_at: trx.fn.now() }));
    });
}

export function withoutKeys(context: Record<string, unknown>, ...keys: string[]): Record<string, unknown> {
    const next = { ...context };
    for (const key of keys) delete next[key];
    return next;
}

/** Stores the tracking issue number, which also settles a pending creation and the creation claim. */
export async function storeTrackingIssue(database: Knex, draftId: string, trackingIssue: number,
    { token, fence, bodyIssues }: { token: string; fence?: TrackingIssueFence; bodyIssues?: readonly number[] }): Promise<boolean> {
    return updateContext(database, draftId, stored => {
        const claim = stored[CLAIM_KEY] as { token?: unknown } | undefined;
        if (claim?.token !== token || storedEpicTrackingIssue(stored) !== null) return null;
        return { ...withoutKeys(stored, CLAIM_KEY, CREATION_PENDING_KEY), [EPIC_TRACKING_ISSUE_KEY]: trackingIssue,
            ...(bodyIssues ? { [BODY_ISSUES_KEY]: bodyIssues } : {}) };
    }, fence);
}

export async function defaultRequest(): Promise<TrackingIssueRequest> {
    const octokit = await getAuthenticatedOctokit();
    return (route, parameters) => octokit.request(route, parameters) as Promise<{ data: unknown }>;
}

export function errorStatus(error: unknown): number | undefined {
    const status = (error as { status?: unknown })?.status;
    return typeof status === 'number' ? status : undefined;
}

/** Allowance for the difference between this host's clock and GitHub's. */
export const CLOCK_SLACK_MS = 10 * 60 * 1000;
const LIST_PAGE_SIZE = 100;
const LIST_MAX_PAGES = 10;

/**
 * Finds the plan's tracking issue among the repository's issues created since `since` (by its
 * marker), for a creation whose outcome was not recorded. Returns null when GitHub holds none;
 * throws when the lookup failed or could not be completed, so no replacement is created on a guess.
 */
export async function findCreatedTrackingIssue(
    request: TrackingIssueRequest, { owner, repo, draftId, since, marker: attempt }: { owner: string; repo: string; draftId: string; since: number; marker?: string },
): Promise<number | null> {
    const marker = epicTrackingIssueMarker(draftId);
    const from = since - CLOCK_SLACK_MS;
    for (let page = 1; page <= LIST_MAX_PAGES; page++) {
        const { data } = await request('GET /repos/{owner}/{repo}/issues', {
            owner, repo, state: 'all', since: new Date(from).toISOString(), sort: 'created', direction: 'desc', per_page: LIST_PAGE_SIZE, page,
        });
        if (!Array.isArray(data) || data.some(item => !item || typeof item !== 'object' || positiveInteger(item.number) === null ||
            (item.body != null && typeof item.body !== 'string'))) throw new Error('Unverifiable tracking issue lookup');
        const items = data as Array<{ number?: unknown; body?: unknown; created_at?: unknown; pull_request?: unknown }>;
        const found = items.find(item => !item.pull_request && typeof item.body === 'string' && item.body.includes(marker) && (!attempt || item.body.includes(epicCreationMarker(attempt))));
        if (found) return positiveInteger(found.number);
        const oldest = items.at(-1)?.created_at;
        // Newest first: once a page reaches issues created before the attempt, no older page can hold it.
        if (items.length < LIST_PAGE_SIZE || (typeof oldest === 'string' && Date.parse(oldest) < from)) return null;
    }
    throw new Error('Too many issues created since the unrecorded tracking issue creation to look it up');
}
