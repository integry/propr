/**
 * The worker's recovery sweep for plan landings (see `planLanding.ts`): records landings whose
 * recording failed after the merge was known (kept on the plan as `task_drafts.landing_retry`),
 * epic plans whose epic pull request merged without a `closed` webhook reaching ProPR, and merged
 * plans without an epic whose landing failed to record. Bounded per run; never throws.
 */
import type { Knex } from 'knex';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import { planBaseBranchFromConfig } from '../planBaseBranch.js';
import { resolvePlanEpicPullRequest } from './planSpendSources.js';
import {
    parseContext, planUsesEpic, recordNonEpicPlanLanding, recordPlanLanding, storedEpicPrNumber,
    type PendingPlanLanding, type RecordPlanLandingOptions,
} from './planLanding.js';

type Log = Pick<typeof logger, 'info' | 'warn'>;

function parsePendingLanding(raw: unknown): PendingPlanLanding | null {
    if (typeof raw !== 'string') return null;
    try {
        const value = JSON.parse(raw) as Partial<PendingPlanLanding>;
        if (typeof value.landedAt !== 'string' || Number.isNaN(Date.parse(value.landedAt))) return null;
        const text = (field: unknown) => typeof field === 'string' ? field : null;
        const pr = typeof value.epicPrNumber === 'number' && Number.isSafeInteger(value.epicPrNumber) && value.epicPrNumber > 0 ? value.epicPrNumber : null;
        return { baseBranch: text(value.baseBranch), epicPrNumber: pr, mergeSha: text(value.mergeSha), landedAt: value.landedAt };
    } catch {
        return null;
    }
}

/** Releases a plan's landing obligation (it landed, or there is nothing to record). */
async function clearLandingRetry(database: Knex, draftId: string): Promise<void> {
    await database('task_drafts').where({ draft_id: draftId }).update({ landing_retry: null, landing_retry_at: null });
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
/**
 * Plans without an epic updated longer ago than this are no longer checked. Finalized epic plans
 * have no such window: an epic PR may stay open for review indefinitely before someone merges it,
 * and a landing missed then must still be recorded (bounded batches and the recheck interval keep
 * the cost per sweep fixed however many old candidates there are).
 */
const SWEEP_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const lastChecked = new Map<string, number>();

/** Where the previous sweep stopped in the candidate order (newest finalized first). */
interface SweepPosition { finalizedAt: number; draftId: string }
let sweepCursor: SweepPosition | null = null;

interface SweepCandidate { draft_id: string; repository: string; context_config: unknown; finalized_at: number }

async function sweepCandidates(database: Knex, after: SweepPosition | null): Promise<SweepCandidate[]> {
    const query = database('task_drafts')
        .join('epic_execution_queues', 'epic_execution_queues.draft_id', 'task_drafts.draft_id')
        .whereNull('task_drafts.landed_at')
        .whereNotNull('epic_execution_queues.finalized_at')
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

/**
 * Records the landings kept as obligations by `recordPlanLandingWithRetry`, oldest due first, a
 * batch per run. An obligation is released by the landing transaction that records it, or here
 * once the plan is found already landed (or gone); one that fails again is retried after the
 * recheck interval. Needs no GitHub lookup: the obligation holds what the merge reported. Never throws.
 */
async function reconcilePendingPlanLandings(
    { database, log, now, timestamp }: { database: Knex; log: Log; now: () => number; timestamp: number },
): Promise<{ checked: number; landed: number }> {
    let rows: Array<{ draft_id: string; landing_retry: unknown }>;
    try {
        rows = await database('task_drafts')
            .whereNotNull('landing_retry')
            .where(due => due.whereNull('landing_retry_at').orWhere('landing_retry_at', '<=', timestamp))
            .orderBy([{ column: 'landing_retry_at', order: 'asc' }, { column: 'draft_id', order: 'asc' }])
            .limit(SWEEP_BATCH)
            .select('draft_id', 'landing_retry') as Array<{ draft_id: string; landing_retry: unknown }>;
    } catch (error) {
        log.warn({ error: (error as Error).message }, 'Could not read pending plan landings for the landing sweep');
        return { checked: 0, landed: 0 };
    }
    let checked = 0;
    let landed = 0;
    for (const row of rows) {
        checked++;
        try {
            const pending = parsePendingLanding(row.landing_retry);
            if (!pending) {
                log.warn({ draftId: row.draft_id }, 'Dropping a pending plan landing that cannot be read');
                await clearLandingRetry(database, row.draft_id);
                continue;
            }
            const result = await recordPlanLanding({ draftId: row.draft_id, ...pending }, { database, log, now });
            if (result.recorded) {
                landed++;
                log.info({ draftId: row.draft_id }, 'Recorded a plan landing whose earlier recording failed');
            } else if (!result.failed) {
                // Already landed (or no longer a plan to land): nothing is owed any more.
                await clearLandingRetry(database, row.draft_id);
            } else {
                await database('task_drafts').where({ draft_id: row.draft_id }).whereNotNull('landing_retry')
                    .update({ landing_retry_at: timestamp + SWEEP_RECHECK_MS });
            }
        } catch (error) {
            log.warn({ draftId: row.draft_id, error: (error as Error).message }, 'Could not retry a pending plan landing');
        }
    }
    return { checked, landed };
}

export interface ReconcilePlanLandingsOptions extends RecordPlanLandingOptions {
    lookupPullRequest?: LookupLandingPullRequest;
}

/**
 * Recovery for a missed `closed` webhook: checks finalized epic plans without `landed_at` and
 * records the landing of those whose epic pull request merged. Also records landings whose
 * recording failed after the merge was known (`reconcilePendingPlanLandings`, for any plan, with
 * or without an epic execution queue), and retries merged plans without an epic whose landing
 * was not recorded (see `reconcileNonEpicPlanLandings`). Each plan is checked at most once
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
    // Owed landings first: they need no lookup, and one recorded here leaves the candidates below.
    const owed = await reconcilePendingPlanLandings({ database, log, now, timestamp });
    let checked = 0;
    let landed = 0;
    const seen = new Set<string>();
    let position = sweepCursor;
    // Starting from the top already covers the whole order; otherwise one wrap to the top is allowed.
    let wrapped = position === null;
    sweep: while (checked < SWEEP_BATCH) {
        let page: SweepCandidate[];
        try {
            page = await sweepCandidates(database, position);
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
    return { checked: owed.checked + checked + nonEpic.checked, landed: owed.landed + landed + nonEpic.landed };
}

/** Forgets the sweep's per-plan recheck times and position (tests). */
export function resetPlanLandingSweep(): void {
    lastChecked.clear();
    sweepCursor = null;
    nonEpicSweepCursor = null;
}
