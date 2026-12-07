/**
 * Whether a plan's work has reached its base branch ("landed").
 *
 * A plan lands when:
 * - it used an epic and its epic pull request was merged (by anyone, by any method), or
 * - it did not use an epic and every one of its issues is merged.
 *
 * Landing is recorded once: `task_drafts.landed_at` (and, for an epic, `landed_merge_sha`) is
 * written by a conditional update (`WHERE landed_at IS NULL`). Only the caller whose update changed
 * the row appends the `plan` / `landed` journal event and calls the landing subscribers, so every
 * path that sees the landing (the epic PR's `closed` webhook, the epic merge handoff, the worker's
 * recovery sweep, the last issue merging) may try to record it without producing a second one.
 */
import type { Knex } from 'knex';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import { appendRepositoryEvent } from '../repositoryEventJournal.js';
import { planBaseBranchFromConfig } from '../planBaseBranch.js';
import { resolvePlanEpicPullRequest } from './planSpendSources.js';

type Log = Pick<typeof logger, 'info' | 'warn'>;

/** What subscribers receive once a plan has landed. */
export interface PlanLanding {
    draftId: string;
    /** `owner/repo`. */
    repository: string;
    /** The branch the work landed in; null for the repository default branch when it is not known. */
    baseBranch: string | null;
    /** The epic pull request that landed the plan; null for a plan without an epic. */
    epicPrNumber: number | null;
    /** The epic pull request's merge commit, when known. */
    mergeSha: string | null;
    /** ISO timestamp stored as `landed_at`. */
    landedAt: string;
}

export type PlanLandedSubscriber = (landing: PlanLanding) => void | Promise<void>;

const subscribers = new Set<PlanLandedSubscriber>();

/**
 * Subscribes to plan landings. Called once per landing, after `landed_at` and the journal event
 * are stored; a failing subscriber is logged and does not undo either. Returns an unsubscribe.
 */
export function subscribePlanLanded(subscriber: PlanLandedSubscriber): () => void {
    subscribers.add(subscriber);
    return () => { subscribers.delete(subscriber); };
}

/** Removes every landing subscriber (tests and shutdown). */
export function clearPlanLandedSubscribers(): void {
    subscribers.clear();
}

async function notifySubscribers(landing: PlanLanding, log: Log): Promise<void> {
    for (const subscriber of [...subscribers]) {
        try {
            await subscriber(landing);
        } catch (error) {
            log.warn({ draftId: landing.draftId, repository: landing.repository, error: (error as Error)?.message ?? String(error) },
                'A plan landing subscriber failed; the landing stays recorded');
        }
    }
}

export function planLandedDedupeKey(draftId: string): string {
    return `plan-landed:${draftId}`;
}

export interface RecordPlanLandingInput {
    draftId: string;
    baseBranch: string | null;
    epicPrNumber: number | null;
    mergeSha: string | null;
    /** When the landing happened (the epic PR's merge time); defaults to now. */
    landedAt?: Date | string | null;
}

export interface RecordPlanLandingOptions {
    database?: Knex;
    log?: Log;
    now?: () => number;
}

function landingTimestamp(value: Date | string | null | undefined, now: () => number): string {
    if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
    if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
    return new Date(now()).toISOString();
}

/** Thrown inside the landing transaction when the journal append failed, so `landed_at` rolls back. */
class LandingEventNotStored extends Error {}

/**
 * Runs `run` once every transaction enclosing `database` has committed, and never when one rolls
 * back; at once for a plain connection. Registered, not awaited: the caller may be running inside
 * that enclosing transaction's callback, which cannot commit until the caller returns.
 */
function afterOuterCommit(database: Knex, run: () => Promise<void>): Promise<void> | void {
    const pending: Promise<unknown>[] = [];
    let transaction = (database as Partial<PendingTransaction>).isTransaction ? database as unknown as PendingTransaction : undefined;
    while (transaction) {
        if (transaction.executionPromise) pending.push(transaction.executionPromise);
        transaction = transaction.parentTransaction;
    }
    if (!pending.length) return run();
    void Promise.all(pending).then(run, () => undefined);
}

interface PendingTransaction {
    isTransaction: true;
    executionPromise?: Promise<unknown>;
    parentTransaction?: PendingTransaction;
}

/**
 * Records that a plan landed. Only the first call for a plan stores `landed_at`, appends the
 * `plan` / `landed` event and calls the subscribers; later calls return `recorded: false`.
 *
 * `landed_at` and the event are written in one transaction: when the append fails, the update
 * rolls back, so the plan stays unlanded and a later trigger (a redelivered webhook, the recovery
 * sweep) records both. Subscribers are called only after that transaction (and any enclosing one)
 * commits. Inside an enclosing transaction, `recorded: true` means the landing is written in it:
 * the subscribers run once it commits and never if it rolls back, and this call does not wait for
 * that. Never throws: a failed write is logged and reported as not recorded.
 */
export async function recordPlanLanding(
    input: RecordPlanLandingInput, { database = db, log = logger, now = Date.now }: RecordPlanLandingOptions = {},
): Promise<{ recorded: boolean }> {
    const landedAt = landingTimestamp(input.landedAt, now);
    let repository: string | null;
    try {
        repository = await database.transaction(async trx => {
            const draft = await trx('task_drafts').where({ draft_id: input.draftId }).first('repository', 'landed_at') as
                { repository?: string; landed_at?: unknown } | undefined;
            if (!draft?.repository || draft.landed_at) return null;
            const changed = await trx('task_drafts').where({ draft_id: input.draftId }).whereNull('landed_at')
                .update({ landed_at: landedAt, landed_merge_sha: input.mergeSha ?? null });
            if (!changed) return null;
            const appended = await appendRepositoryEvent(trx, {
                repository: draft.repository, domain: 'plan', type: 'landed', entityId: input.draftId, planId: input.draftId,
                prNumber: input.epicPrNumber,
                payload: {
                    baseBranch: input.baseBranch,
                    epicPrNumber: input.epicPrNumber,
                    mergeSha: input.mergeSha ?? null,
                },
                dedupeKey: planLandedDedupeKey(input.draftId),
                occurredAt: landedAt,
            }, { log });
            // A duplicate means the event is already stored; only a failed append undoes the landing.
            if (appended.status === 'failed') throw new LandingEventNotStored(appended.error);
            return draft.repository;
        });
        if (repository === null) return { recorded: false };
    } catch (error) {
        log.warn({ draftId: input.draftId, error: (error as Error)?.message ?? String(error) },
            'Could not record the plan landing; it stays unrecorded for a later trigger');
        return { recorded: false };
    }
    const landing: PlanLanding = {
        draftId: input.draftId, repository, baseBranch: input.baseBranch, epicPrNumber: input.epicPrNumber,
        mergeSha: input.mergeSha ?? null, landedAt,
    };
    await afterOuterCommit(database, async () => {
        log.info({ draftId: landing.draftId, repository: landing.repository, baseBranch: landing.baseBranch, epicPrNumber: landing.epicPrNumber }, 'Plan landed');
        await notifySubscribers(landing, log);
    });
    return { recorded: true };
}

function parseContext(value: unknown): Record<string, unknown> {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    if (typeof value !== 'string') return {};
    try {
        const parsed = JSON.parse(value) as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
        return {};
    }
}

/**
 * Whether the plan used an epic: it has an epic branch selector (`context_config.epicLabel`) or
 * a recorded epic pull request. Such a plan lands only when its epic pull request merges.
 */
export function planUsesEpic(contextConfig: unknown): boolean {
    const context = parseContext(contextConfig);
    if (typeof context.epicLabel === 'string' && context.epicLabel.startsWith('base-') && context.epicLabel.length > 5) return true;
    return storedEpicPrNumber(context) !== null;
}

/** The plan's recorded epic pull request (`context_config.epicPrNumber`), when it is a valid number. */
function storedEpicPrNumber(context: Record<string, unknown>): number | null {
    if (context.epicPrNumber === null || context.epicPrNumber === undefined || context.epicPrNumber === '') return null;
    const pr = Number(context.epicPrNumber);
    return Number.isSafeInteger(pr) && pr > 0 ? pr : null;
}

const SAFE_CONTEXT_CONFIG = "CASE WHEN json_valid(context_config) THEN context_config ELSE '{}' END";

/**
 * The plans an epic pull request belongs to: those whose epic label is `base-<epic branch>`, or
 * whose recorded epic pull request is this one.
 */
export async function findPlansForEpicPullRequest(
    database: Knex, { repository, epicBranch, prNumber }: { repository: string; epicBranch: string; prNumber: number },
): Promise<string[]> {
    const rows = await database('task_drafts')
        .whereRaw('lower(repository) = ?', [repository.toLowerCase()])
        .where(scope => scope
            .whereRaw(`json_extract(${SAFE_CONTEXT_CONFIG}, '$.epicLabel') = ?`, [`base-${epicBranch}`])
            .orWhereRaw(`json_extract(${SAFE_CONTEXT_CONFIG}, '$.epicPrNumber') = ?`, [prNumber]))
        .select('draft_id') as Array<{ draft_id: string }>;
    return rows.map(row => row.draft_id);
}

/** The closed epic pull request as a webhook or a lookup reports it. */
export interface ClosedEpicPullRequest {
    repository: string;
    prNumber: number;
    headBranch: string;
    baseBranch: string;
    merged: boolean;
    mergeSha: string | null;
    mergedAt: string | null;
}

/**
 * Records the landing of every plan whose epic pull request this is, when it merged. A pull
 * request closed without merging records nothing. Returns the plans whose landing was recorded now.
 */
export async function recordEpicPullRequestLanding(
    pull: ClosedEpicPullRequest, options: RecordPlanLandingOptions = {},
): Promise<string[]> {
    if (!pull.merged) return [];
    const database = options.database ?? db;
    const log = options.log ?? logger;
    let draftIds: string[];
    try {
        draftIds = await findPlansForEpicPullRequest(database, { repository: pull.repository, epicBranch: pull.headBranch, prNumber: pull.prNumber });
    } catch (error) {
        log.warn({ repository: pull.repository, prNumber: pull.prNumber, error: (error as Error).message },
            'Could not find the plan of a merged epic pull request; the recovery sweep records its landing');
        return [];
    }
    const landed: string[] = [];
    for (const draftId of draftIds) {
        const { recorded } = await recordPlanLanding({
            draftId, baseBranch: pull.baseBranch, epicPrNumber: pull.prNumber, mergeSha: pull.mergeSha, landedAt: pull.mergedAt,
        }, options);
        if (recorded) landed.push(draftId);
    }
    return landed;
}

/**
 * Records the landing of a plan without an epic once every one of its issues is merged. A plan
 * that used an epic is skipped: its issues merged into the epic branch, not the base branch.
 */
export async function recordNonEpicPlanLanding(draftId: string, options: RecordPlanLandingOptions = {}): Promise<{ recorded: boolean }> {
    const database = options.database ?? db;
    try {
        const draft = await database('task_drafts').where({ draft_id: draftId }).first('context_config', 'landed_at') as
            { context_config?: unknown; landed_at?: unknown } | undefined;
        if (!draft || draft.landed_at || planUsesEpic(draft.context_config)) return { recorded: false };
        const issues = await database('plan_issues').where({ draft_id: draftId }).select('status') as Array<{ status: string }>;
        if (!issues.length || !issues.every(issue => issue.status === 'merged')) return { recorded: false };
        return await recordPlanLanding({
            draftId, baseBranch: planBaseBranchFromConfig(draft.context_config), epicPrNumber: null, mergeSha: null,
        }, options);
    } catch (error) {
        (options.log ?? logger).warn({ draftId, error: (error as Error).message }, 'Could not check whether the plan landed');
        return { recorded: false };
    }
}

/** A pull request as the recovery sweep reads it from GitHub. */
export interface LandingPullRequest {
    merged: boolean;
    mergeSha: string | null;
    mergedAt: string | null;
    baseBranch: string | null;
}

export type LookupLandingPullRequest = (repository: string, prNumber: number) => Promise<LandingPullRequest | null>;

async function lookupPullRequestOnGitHub(repository: string, prNumber: number): Promise<LandingPullRequest | null> {
    const [owner, repo] = repository.split('/');
    const { getAuthenticatedOctokit } = await import('../../auth/githubAuth.js');
    const octokit = await getAuthenticatedOctokit();
    const { data } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: prNumber });
    const pull = data as { merged?: unknown; merged_at?: unknown; merge_commit_sha?: unknown; base?: { ref?: unknown } };
    const mergedAt = typeof pull.merged_at === 'string' ? pull.merged_at : null;
    return {
        merged: pull.merged === true || mergedAt !== null,
        mergeSha: typeof pull.merge_commit_sha === 'string' ? pull.merge_commit_sha : null,
        mergedAt,
        baseBranch: typeof pull.base?.ref === 'string' ? pull.base.ref : null,
    };
}

/** Plans the sweep checks per run (epic and non-epic each), and how long one is left alone after a check. */
const SWEEP_BATCH = 10;
const SWEEP_RECHECK_MS = 5 * 60 * 1000;
/** Candidates read per query while the sweep pages through them. */
const SWEEP_PAGE = 200;
/** Epics finalized (and plans without an epic updated) longer ago than this are no longer checked. */
const SWEEP_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const lastChecked = new Map<string, number>();

/** Where the previous sweep stopped in the candidate order (newest finalized first). */
interface SweepPosition { finalizedAt: number; draftId: string }
let sweepCursor: SweepPosition | null = null;

interface SweepCandidate { draft_id: string; repository: string; context_config: unknown; finalized_at: number }

async function sweepCandidates(database: Knex, windowStart: number, after: SweepPosition | null): Promise<SweepCandidate[]> {
    const query = database('task_drafts')
        .join('epic_execution_queues', 'epic_execution_queues.draft_id', 'task_drafts.draft_id')
        .whereNull('task_drafts.landed_at')
        .whereNotNull('epic_execution_queues.finalized_at')
        .where('epic_execution_queues.finalized_at', '>=', windowStart)
        .where('epic_execution_queues.use_epic', true);
    if (after) {
        query.where(position => position
            .where('epic_execution_queues.finalized_at', '<', after.finalizedAt)
            .orWhere(tie => tie.where('epic_execution_queues.finalized_at', after.finalizedAt)
                .where('task_drafts.draft_id', '<', after.draftId)));
    }
    return await query
        .orderBy([{ column: 'epic_execution_queues.finalized_at', order: 'desc' }, { column: 'task_drafts.draft_id', order: 'desc' }])
        .limit(SWEEP_PAGE)
        .select('task_drafts.draft_id', 'task_drafts.repository', 'task_drafts.context_config', 'epic_execution_queues.finalized_at') as SweepCandidate[];
}

/** Looks up one candidate's epic pull request and records the landing when it merged. Never throws. */
async function checkCandidateLanding(
    row: SweepCandidate,
    { database, log, now, lookup }: { database: Knex; log: Log; now: () => number; lookup: LookupLandingPullRequest },
): Promise<boolean> {
    try {
        // A recorded epic PR number identifies the PR even for a plan without an epic label, which
        // the branch-based resolution cannot handle.
        const prNumber = storedEpicPrNumber(parseContext(row.context_config)) ?? await resolvePlanEpicPullRequest(database, row);
        if (prNumber === null) return false;
        const pull = await lookup(row.repository, prNumber);
        if (!pull?.merged) return false;
        const result = await recordPlanLanding({
            draftId: row.draft_id,
            baseBranch: pull.baseBranch ?? planBaseBranchFromConfig(row.context_config),
            epicPrNumber: prNumber, mergeSha: pull.mergeSha, landedAt: pull.mergedAt,
        }, { database, log, now });
        if (result.recorded) log.info({ draftId: row.draft_id, prNumber }, 'Recorded a plan landing the epic pull request webhook missed');
        return result.recorded;
    } catch (error) {
        log.warn({ draftId: row.draft_id, error: (error as Error).message }, 'Could not check whether the epic plan landed');
        return false;
    }
}

/** Where the previous non-epic sweep stopped (draft ids, descending). */
let nonEpicSweepCursor: string | null = null;

/** Epoch ms of `task_drafts.updated_at`, whichever way it was stored (number, SQLite text or ISO text). */
const UPDATED_AT_MS = `CASE typeof(task_drafts.updated_at) WHEN 'integer' THEN task_drafts.updated_at WHEN 'real' THEN task_drafts.updated_at
    ELSE CAST(strftime('%s', task_drafts.updated_at) AS INTEGER) * 1000 END`;
const DRAFT_CONTEXT = "CASE WHEN json_valid(task_drafts.context_config) THEN task_drafts.context_config ELSE '{}' END";

/**
 * Merged plans without an epic and without `landed_at`, updated within the window: a landing whose
 * recording failed after the status moved to `merged` (the status change does not roll back with it).
 */
async function nonEpicSweepCandidates(database: Knex, windowStart: number, after: string | null): Promise<Array<{ draft_id: string; context_config: unknown }>> {
    const query = database('task_drafts')
        .whereNull('task_drafts.landed_at')
        .where('task_drafts.status', 'merged')
        .whereRaw(`${UPDATED_AT_MS} >= ?`, [windowStart])
        .whereRaw(`NOT (coalesce(json_extract(${DRAFT_CONTEXT}, '$.epicLabel'), '') GLOB 'base-?*')`)
        .whereRaw(`coalesce(CAST(json_extract(${DRAFT_CONTEXT}, '$.epicPrNumber') AS INTEGER), 0) <= 0`);
    if (after) query.where('task_drafts.draft_id', '<', after);
    return await query.orderBy('task_drafts.draft_id', 'desc').limit(SWEEP_PAGE)
        .select('task_drafts.draft_id', 'task_drafts.context_config') as Array<{ draft_id: string; context_config: unknown }>;
}

/**
 * Retries the landing of merged plans without an epic whose recording failed. Bounded like the
 * epic sweep: a batch per run, each plan rechecked at most once per interval, continuing where the
 * previous run stopped. Only reads the database; never throws.
 */
async function reconcileNonEpicPlanLandings(
    { database, log, now, timestamp, windowStart }: { database: Knex; log: Log; now: () => number; timestamp: number; windowStart: number },
): Promise<{ checked: number; landed: number }> {
    let checked = 0;
    let landed = 0;
    const seen = new Set<string>();
    let position = nonEpicSweepCursor;
    let wrapped = position === null;
    sweep: while (checked < SWEEP_BATCH) {
        let page: Array<{ draft_id: string; context_config: unknown }>;
        try {
            page = await nonEpicSweepCandidates(database, windowStart, position);
        } catch (error) {
            log.warn({ error: (error as Error).message }, 'Could not read merged plans for the landing sweep');
            break;
        }
        for (const row of page) {
            if (checked >= SWEEP_BATCH || seen.has(row.draft_id)) break sweep;
            seen.add(row.draft_id);
            position = row.draft_id;
            const previous = lastChecked.get(row.draft_id);
            if (previous !== undefined && timestamp - previous < SWEEP_RECHECK_MS) continue;
            if (planUsesEpic(row.context_config)) continue;
            lastChecked.set(row.draft_id, timestamp);
            checked++;
            const result = await recordNonEpicPlanLanding(row.draft_id, { database, log, now });
            if (result.recorded) {
                landed++;
                log.info({ draftId: row.draft_id }, 'Recorded a plan landing whose earlier recording failed');
            }
        }
        if (page.length < SWEEP_PAGE) {
            position = null;
            if (wrapped) break;
            wrapped = true;
        }
    }
    nonEpicSweepCursor = position;
    return { checked, landed };
}

export interface ReconcilePlanLandingsOptions extends RecordPlanLandingOptions {
    lookupPullRequest?: LookupLandingPullRequest;
}

/**
 * Recovery for a missed `closed` webhook: checks finalized epic plans without `landed_at` and
 * records the landing of those whose epic pull request merged. Also retries merged plans without
 * an epic whose landing was not recorded (see `reconcileNonEpicPlanLandings`). Each plan is checked at most once
 * per few minutes, and a sweep checks a bounded batch. Each sweep continues where the previous one
 * stopped and wraps around at the end, so every candidate is reached in turn however many newer
 * plans stay open. Never throws.
 */
export async function reconcilePlanLandings(options: ReconcilePlanLandingsOptions = {}): Promise<{ checked: number; landed: number }> {
    const database = options.database ?? db;
    const log = options.log ?? logger;
    const now = options.now ?? Date.now;
    const lookup = options.lookupPullRequest ?? lookupPullRequestOnGitHub;
    const timestamp = now();
    const windowStart = timestamp - SWEEP_WINDOW_MS;
    let checked = 0;
    let landed = 0;
    const seen = new Set<string>();
    let position = sweepCursor;
    // Starting from the top already covers the whole order; otherwise one wrap to the top is allowed.
    let wrapped = position === null;
    sweep: while (checked < SWEEP_BATCH) {
        let page: SweepCandidate[];
        try {
            page = await sweepCandidates(database, windowStart, position);
        } catch (error) {
            log.warn({ error: (error as Error).message }, 'Could not read finalized epic plans for the landing sweep');
            break;
        }
        for (const row of page) {
            if (checked >= SWEEP_BATCH || seen.has(row.draft_id)) break sweep;
            seen.add(row.draft_id);
            position = { finalizedAt: Number(row.finalized_at), draftId: row.draft_id };
            const previous = lastChecked.get(row.draft_id);
            if (previous !== undefined && timestamp - previous < SWEEP_RECHECK_MS) continue;
            if (!planUsesEpic(row.context_config)) continue;
            lastChecked.set(row.draft_id, timestamp);
            checked++;
            if (await checkCandidateLanding(row, { database, log, now, lookup })) landed++;
        }
        if (page.length < SWEEP_PAGE) {
            // The end of the order: the next read starts from the top again.
            position = null;
            if (wrapped) break;
            wrapped = true;
        }
    }
    sweepCursor = position;
    const nonEpic = await reconcileNonEpicPlanLandings({ database, log, now, timestamp, windowStart });
    for (const [draftId, at] of lastChecked) if (timestamp - at >= SWEEP_RECHECK_MS) lastChecked.delete(draftId);
    return { checked: checked + nonEpic.checked, landed: landed + nonEpic.landed };
}

/** Forgets the sweep's per-plan recheck times and position (tests). */
export function resetPlanLandingSweep(): void {
    lastChecked.clear();
    sweepCursor = null;
    nonEpicSweepCursor = null;
}
