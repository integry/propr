/**
 * Shared state of the epic tracking issue (see `epicTrackingIssue.ts`): what the plan stores in
 * `context_config`, how it is read and rewritten, and how a tracking issue whose creation was not
 * recorded is found again on GitHub. Internal to the tracking issue modules.
 */
import type { Knex } from 'knex';
import logger from '../../utils/logger.js';
import { getAuthenticatedOctokit } from '../../auth/githubAuth.js';

export type TrackingIssueRequest = (route: string, parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
export type TrackingIssueLog = Pick<typeof logger, 'info' | 'warn' | 'debug'>;

export const EPIC_TRACKING_ISSUE_KEY = 'epicTrackingIssue';
export const SUB_ISSUES_KEY = 'epicTrackingIssueSubIssues';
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

/** The hidden line that ties a tracking issue to its plan, so an unrecorded creation can be found again. */
export function epicTrackingIssueMarker(draftId: string): string {
    return `<!-- propr:epic-tracking-issue ${draftId} -->`;
}

export interface TrackingDraftRow { draft_id: string; repository: string; name?: string | null; initial_prompt?: string | null; context_config?: unknown }

export async function readDraft(database: Knex, draftId: string): Promise<TrackingDraftRow | undefined> {
    return await database('task_drafts').where({ draft_id: draftId }).first('draft_id', 'repository', 'name', 'initial_prompt', 'context_config') as TrackingDraftRow | undefined;
}

export async function readPlanIssues(database: Knex, draftId: string): Promise<Array<{ number: number; done: boolean }>> {
    const rows = await database('plan_issues').where({ draft_id: draftId }).orderBy('id').select('issue_number', 'status') as Array<{ issue_number: number; status: string }>;
    return rows.filter(row => row.status !== 'closed').map(row => ({ number: Number(row.issue_number), done: row.status === 'merged' }));
}

/** Rewrites the stored context (not a caller's earlier snapshot) in one transaction; `change` returning null writes nothing. */
export async function updateContext(database: Knex, draftId: string, change: (context: Record<string, unknown>) => Record<string, unknown> | null): Promise<boolean> {
    return await database.transaction(async trx => {
        const stored = await trx('task_drafts').where({ draft_id: draftId }).first('context_config');
        if (!stored) return false;
        const next = change(parseContext(stored.context_config));
        if (!next) return false;
        await trx('task_drafts').where({ draft_id: draftId }).update({ context_config: JSON.stringify(next), updated_at: trx.fn.now() });
        return true;
    });
}

export function withoutKeys(context: Record<string, unknown>, ...keys: string[]): Record<string, unknown> {
    const next = { ...context };
    for (const key of keys) delete next[key];
    return next;
}

/** Stores the tracking issue number, which also settles a pending creation and the creation claim. */
export async function storeTrackingIssue(database: Knex, draftId: string, trackingIssue: number): Promise<void> {
    await updateContext(database, draftId, stored => ({ ...withoutKeys(stored, CLAIM_KEY, CREATION_PENDING_KEY), [EPIC_TRACKING_ISSUE_KEY]: trackingIssue }));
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
    request: TrackingIssueRequest, { owner, repo, draftId, since }: { owner: string; repo: string; draftId: string; since: number },
): Promise<number | null> {
    const marker = epicTrackingIssueMarker(draftId);
    const from = since - CLOCK_SLACK_MS;
    for (let page = 1; page <= LIST_MAX_PAGES; page++) {
        const { data } = await request('GET /repos/{owner}/{repo}/issues', {
            owner, repo, state: 'all', since: new Date(from).toISOString(), sort: 'created', direction: 'desc', per_page: LIST_PAGE_SIZE, page,
        });
        const items = (Array.isArray(data) ? data : []) as Array<{ number?: unknown; body?: unknown; created_at?: unknown; pull_request?: unknown }>;
        const found = items.find(item => !item.pull_request && typeof item.body === 'string' && item.body.includes(marker));
        if (found) return positiveInteger(found.number);
        const oldest = items.at(-1)?.created_at;
        // Newest first: once a page reaches issues created before the attempt, no older page can hold it.
        if (items.length < LIST_PAGE_SIZE || (typeof oldest === 'string' && Date.parse(oldest) < from)) return null;
    }
    throw new Error('Too many issues created since the unrecorded tracking issue creation to look it up');
}
