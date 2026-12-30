/**
 * Closing the epic tracking issue (see `epicTrackingIssue.ts`) once its plan lands.
 *
 * The closure is an obligation kept on the plan, not only a landing notification: a landed plan
 * (`landed_at`) whose tracking issue is not marked closed (`context_config.epicTrackingIssueClosed`)
 * still owes it. The landing subscriber tries at once; the worker's sweep
 * (`reconcileEpicTrackingIssueClosures`) retries what failed, since a landing is notified only
 * once and a redelivered webhook finds the plan already landed. Landing itself never waits on GitHub.
 */
import type { Knex } from 'knex';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import { subscribePlanLanded, type PlanLanding } from './planLanding.js';
import { buildEpicTrackingIssueBody } from './epicTrackingIssue.js';
import {
    CLAIM_KEY, CLOSED_KEY, CREATION_PENDING_KEY, EPIC_TRACKING_ISSUE_KEY, defaultRequest, errorStatus, findCreatedTrackingIssue, parseContext,
    pendingCreationSince, pendingCreationMarker, positiveInteger, readDraft, readPlanIssues, storedEpicTrackingIssue, updateContext, withoutKeys,
    type TrackingIssueLog as Log, type TrackingIssueRequest,
} from './epicTrackingIssueStore.js';

export interface EpicTrackingIssueClosureDeps {
    database?: Knex;
    request?: TrackingIssueRequest;
    log?: Log;
    now?: () => number;
}

const SAFE_CONTEXT_CONFIG = "CASE WHEN json_valid(context_config) THEN context_config ELSE '{}' END";
/** A plan whose closure failed is retried at most this often by the sweep. */
const SWEEP_RECHECK_MS = 5 * 60 * 1000;
const SWEEP_BATCH = 20;
/** Owed closures read per sweep, continuing after the last one examined (see {@link reconcileEpicTrackingIssueClosures}). */
const SWEEP_WINDOW = 500;
const lastAttempt = new Map<string, number>();
/** The last owed closure a sweep examined: the next sweep continues after it, wrapping around to the oldest. */
let sweepCursor: { landedAt: string; draftId: string } | null = null;

type OwedClosure = { draft_id: string; repository: string; landed_at: string };

async function markClosed(database: Knex, draftId: string, trackingIssue: number): Promise<void> {
    await updateContext(database, draftId, context => context[CLOSED_KEY] || storedEpicTrackingIssue(context) !== trackingIssue ? null : { ...context, [CLOSED_KEY]: true });
}

/**
 * The landed plan's tracking issue, recovering one whose creation was not recorded. Null when the
 * plan has none (a pending creation GitHub holds no issue for is settled here).
 */
async function landedTrackingIssue(
    database: Knex, draftId: string, context: Record<string, unknown>, lookup: { owner: string; repo: string; request: () => Promise<TrackingIssueRequest> },
): Promise<number | null> {
    const stored = storedEpicTrackingIssue(context);
    if (stored !== null) return stored;
    const since = pendingCreationSince(context);
    if (since === null) return null;
    const marker = pendingCreationMarker(context);
    const found = await findCreatedTrackingIssue(await lookup.request(), { owner: lookup.owner, repo: lookup.repo, draftId, since, marker });
    const settled = await updateContext(database, draftId, current => {
        if (storedEpicTrackingIssue(current) !== null || pendingCreationSince(current) !== since || pendingCreationMarker(current) !== marker) return null;
        return { ...withoutKeys(current, CLAIM_KEY, CREATION_PENDING_KEY), ...(found !== null ? { [EPIC_TRACKING_ISSUE_KEY]: found } : {}) };
    });
    return settled ? found : null;
}

/**
 * Closes the landed plan's tracking issue as completed, with its task list brought up to date,
 * and records that the closure is no longer owed. Returns whether it closed it; a failure leaves
 * the obligation for the sweep. Never throws.
 */
export async function closeEpicTrackingIssueOnLanding(
    landing: Pick<PlanLanding, 'draftId' | 'repository'>, deps: EpicTrackingIssueClosureDeps = {},
): Promise<boolean> {
    const database = deps.database ?? db;
    const log = deps.log ?? logger;
    try {
        const draft = await readDraft(database, landing.draftId);
        if (!draft) return false;
        const context = parseContext(draft.context_config);
        if (context[CLOSED_KEY]) return false;
        const [owner, repo] = (landing.repository || draft.repository).split('/');
        if (!owner || !repo) return false;
        let request: TrackingIssueRequest | undefined = deps.request;
        const getRequest = async () => (request ??= await defaultRequest());
        const trackingIssue = await landedTrackingIssue(database, landing.draftId, context, { owner, repo, request: getRequest });
        if (trackingIssue === null) return false;
        const issues = await readPlanIssues(database, landing.draftId);
        try {
            await (await getRequest())('PATCH /repos/{owner}/{repo}/issues/{issue_number}', {
                owner, repo, issue_number: trackingIssue, state: 'closed', state_reason: 'completed',
                body: buildEpicTrackingIssueBody({
                    draftId: landing.draftId, brief: draft.initial_prompt, issues, epicPrNumber: positiveInteger(context.epicPrNumber),
                }),
            });
        } catch (error) {
            // Only 410 Gone proves the issue was deleted. A 404 can as well mean the installation lost
            // access to the repository for a while, so it keeps the closure owed for the sweep.
            if (errorStatus(error) !== 410) throw error;
            log.warn({ draftId: landing.draftId, trackingIssue, status: 410 }, 'The epic tracking issue of a landed plan was deleted; not closing it');
            await markClosed(database, landing.draftId, trackingIssue);
            return false;
        }
        await markClosed(database, landing.draftId, trackingIssue);
        log.info({ draftId: landing.draftId, repository: landing.repository, trackingIssue }, 'Closed the epic tracking issue: the plan landed');
        return true;
    } catch (error) {
        log.warn({ draftId: landing.draftId, error: (error as Error)?.message }, 'Could not close the epic tracking issue of a landed plan; the sweep retries it');
        return false;
    }
}

/** Owed closures in landing order, `after` (exclusive) or up to `through` (inclusive) a position in it. */
async function readOwedClosures(
    database: Knex, { after, through, limit }: { after?: typeof sweepCursor; through?: typeof sweepCursor; limit: number },
): Promise<OwedClosure[]> {
    const query = database('task_drafts')
        .whereNotNull('landed_at')
        .where(owed => owed
            .whereRaw(`json_extract(${SAFE_CONTEXT_CONFIG}, '$.${EPIC_TRACKING_ISSUE_KEY}') IS NOT NULL`)
            .orWhereRaw(`json_extract(${SAFE_CONTEXT_CONFIG}, '$.${CREATION_PENDING_KEY}') IS NOT NULL`))
        .whereRaw(`json_extract(${SAFE_CONTEXT_CONFIG}, '$.${CLOSED_KEY}') IS NULL`);
    if (after) query.where(later => later.where('landed_at', '>', after.landedAt)
        .orWhere(same => same.where('landed_at', after.landedAt).where('draft_id', '>', after.draftId)));
    if (through) query.where(earlier => earlier.where('landed_at', '<', through.landedAt)
        .orWhere(same => same.where('landed_at', through.landedAt).where('draft_id', '<=', through.draftId)));
    return await query.orderBy('landed_at').orderBy('draft_id').limit(limit)
        .select('draft_id', 'repository', 'landed_at') as OwedClosure[];
}

/**
 * Closes the tracking issues still owed by landed plans (a closure that failed, or a landing
 * recorded while this process had no subscriber). Bounded per run; each plan retried at most
 * once per few minutes. Never throws.
 *
 * Each sweep continues after the last owed closure the previous one examined and wraps around to
 * the oldest, so closures that keep failing (a repository the installation lost access to) cannot
 * hold the window and starve newer ones: every owed closure is attempted in turn.
 */
export async function reconcileEpicTrackingIssueClosures(deps: EpicTrackingIssueClosureDeps = {}): Promise<{ checked: number; closed: number }> {
    const database = deps.database ?? db;
    const log = deps.log ?? logger;
    const timestamp = (deps.now ?? Date.now)();
    let rows: OwedClosure[];
    try {
        const cursor = sweepCursor;
        rows = await readOwedClosures(database, { after: cursor, limit: SWEEP_WINDOW });
        // Past the newest owed closure: wrap around to the oldest, up to where this sweep started.
        if (cursor && rows.length < SWEEP_WINDOW) rows = rows.concat(await readOwedClosures(database, { through: cursor, limit: SWEEP_WINDOW - rows.length }));
    } catch (error) {
        log.warn({ error: (error as Error)?.message }, 'Could not read landed plans owing an epic tracking issue closure');
        return { checked: 0, closed: 0 };
    }
    let checked = 0;
    let closed = 0;
    for (const row of rows) {
        if (checked >= SWEEP_BATCH) break;
        sweepCursor = { landedAt: row.landed_at, draftId: row.draft_id };
        const previous = lastAttempt.get(row.draft_id);
        if (previous !== undefined && timestamp - previous < SWEEP_RECHECK_MS) continue;
        lastAttempt.set(row.draft_id, timestamp);
        checked++;
        if (await closeEpicTrackingIssueOnLanding({ draftId: row.draft_id, repository: row.repository }, deps)) closed++;
    }
    for (const [draftId, at] of lastAttempt) if (timestamp - at >= SWEEP_RECHECK_MS) lastAttempt.delete(draftId);
    return { checked, closed };
}

const closeOnLanding = async (landing: PlanLanding) => { await closeEpicTrackingIssueOnLanding(landing); };

/** Subscribes the tracking issue closure to plan landings; subscribing again changes nothing. */
export function registerEpicTrackingIssueLandingSubscriber(): void {
    subscribePlanLanded(closeOnLanding);
}
