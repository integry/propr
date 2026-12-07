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

/** The outcome of one attempt to record a landing. */
export interface PlanLandingResult {
    /** This call stored `landed_at` and the event. */
    recorded: boolean;
    /** The write failed (rather than the plan being already landed or unknown), so the landing is still owed. */
    failed?: boolean;
}

export function landingTimestamp(value: Date | string | null | undefined, now: () => number): string {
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
 * that. Never throws: a failed write is logged and reported as not recorded and `failed`. A
 * caller that knows the merge and is not itself retried should use `recordPlanLandingWithRetry`.
 */
export async function recordPlanLanding(
    input: RecordPlanLandingInput, { database = db, log = logger, now = Date.now }: RecordPlanLandingOptions = {},
): Promise<PlanLandingResult> {
    const landedAt = landingTimestamp(input.landedAt, now);
    let repository: string | null;
    try {
        repository = await database.transaction(async trx => {
            const draft = await trx('task_drafts').where({ draft_id: input.draftId }).first('repository', 'landed_at') as
                { repository?: string; landed_at?: unknown } | undefined;
            if (!draft?.repository || draft.landed_at) return null;
            const changed = await trx('task_drafts').where({ draft_id: input.draftId }).whereNull('landed_at')
                .update({ landed_at: landedAt, landed_merge_sha: input.mergeSha ?? null, landing_retry: null, landing_retry_at: null });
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
        return { recorded: false, failed: true };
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

/** A landing kept on the plan (`task_drafts.landing_retry`) after its recording failed. */
export interface PendingPlanLanding {
    baseBranch: string | null;
    epicPrNumber: number | null;
    mergeSha: string | null;
    landedAt: string;
}

/**
 * Records a landing whose merge the caller knows (an epic PR's `closed` webhook, the epic merge
 * handoff) and, when the write failed, keeps it on the plan as an obligation the recovery sweep
 * records (`reconcilePendingPlanLandings` in `planLandingSweep.ts`), with the same merge details and time. That covers every
 * plan, including one without an epic execution queue, which the epic sweep never selects.
 * `retryScheduled` is false when the write failed and the obligation could not be stored either:
 * the caller must then keep its own trigger (a pending handoff) for a later attempt. Never throws.
 */
export async function recordPlanLandingWithRetry(
    input: RecordPlanLandingInput, options: RecordPlanLandingOptions = {},
): Promise<PlanLandingResult & { retryScheduled: boolean }> {
    const database = options.database ?? db;
    const log = options.log ?? logger;
    const now = options.now ?? Date.now;
    const result = await recordPlanLanding(input, { database, log, now });
    if (!result.failed) return { ...result, retryScheduled: false };
    const pending: PendingPlanLanding = {
        baseBranch: input.baseBranch, epicPrNumber: input.epicPrNumber, mergeSha: input.mergeSha ?? null,
        landedAt: landingTimestamp(input.landedAt, now),
    };
    try {
        // Not written once the plan landed meanwhile: then nothing is owed.
        await database('task_drafts').where({ draft_id: input.draftId }).whereNull('landed_at')
            .update({ landing_retry: JSON.stringify(pending), landing_retry_at: now() });
        log.info({ draftId: input.draftId }, 'Plan landing was not recorded; the recovery sweep retries it');
        return { ...result, retryScheduled: true };
    } catch (error) {
        log.warn({ draftId: input.draftId, error: (error as Error)?.message ?? String(error) },
            'Plan landing was not recorded and its retry could not be stored');
        return { ...result, retryScheduled: false };
    }
}

export function parseContext(value: unknown): Record<string, unknown> {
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
export function storedEpicPrNumber(context: Record<string, unknown>): number | null {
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
        const { recorded } = await recordPlanLandingWithRetry({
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
export async function recordNonEpicPlanLanding(draftId: string, options: RecordPlanLandingOptions = {}): Promise<PlanLandingResult> {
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
