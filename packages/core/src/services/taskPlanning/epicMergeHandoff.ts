/**
 * A pending epic merge handoff: under policy `merge`, an epic PR whose Ultrafix loop reached its
 * goal is handed to auto-merge, which may merge it later (GitHub's auto-merge waiting for checks,
 * or ProPR's own guarded merge on the next check event). Its finalization result is not known
 * until the PR actually merges or the handoff is refused, so the finalization is held here and
 * recorded only then: `merged` once GitHub reports the PR merged, `needs_attention` for a
 * definitive refusal or a PR closed without merging.
 *
 * Settling is safe to repeat: the journal event and the notification are deduplicated per loop
 * end, and the pending record is removed only when it is still the one that was settled. A
 * settlement whose writes failed hands its resolved finalization to the retry obligations
 * (`epicFinalizationRetry.ts`), which the daemon's sweep records until every write is done; the
 * pending record is released once that obligation is stored. When the obligation cannot be stored either, the record
 * is kept, so a later settlement (a redelivered webhook, a retried handoff) completes it.
 */
import type { Knex } from 'knex';
import type { UltrafixOutcome } from '@propr/shared';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import type { EpicPullRequestPlan } from '../epicReviewContext.js';
import { recordEpicPRFinalization } from './epicPRFinalization.js';
import { scheduleEpicFinalizationRetry, type EpicFinalizationRetryRedis } from './epicFinalizationRetry.js';
import { recordPlanLandingWithRetry } from './planLanding.js';

type Log = Pick<typeof logger, 'info' | 'warn' | 'error'>;

/** The minimal Redis surface the pending store and the retry obligations it hands over to need. */
export interface EpicMergeHandoffRedis extends EpicFinalizationRetryRedis {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
    eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

export interface PendingEpicMergeHandoff {
    repository: string;
    prNumber: number;
    plan: EpicPullRequestPlan;
    outcome: UltrafixOutcome;
    score: number | null;
    goal: number | null;
    workEpoch: number;
}

/** A handoff waits at most this long for GitHub to report the merge. */
const PENDING_TTL_SECONDS = 90 * 24 * 60 * 60;

/** Deletes the key only while it still holds the settled value. */
const DELETE_IF_UNCHANGED = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0";

export function epicMergeHandoffKey(repository: string, prNumber: number): string {
    return `epic-finalization:merge-handoff:${repository}:${prNumber}`;
}

async function defaultRedis(): Promise<EpicMergeHandoffRedis> {
    const { getUltrafixStateRedis } = await import('../../webhook/checkRunHelpers.js');
    return getUltrafixStateRedis() as unknown as EpicMergeHandoffRedis;
}

/**
 * Holds the finalization of an epic PR handed to auto-merge. Written before the handoff, so a
 * merge GitHub reports before the handoff returns still finds it. Throws when it cannot be stored.
 */
export async function recordPendingEpicMergeHandoff(
    handoff: PendingEpicMergeHandoff, { redis }: { redis?: EpicMergeHandoffRedis } = {},
): Promise<void> {
    const client = redis ?? await defaultRedis();
    await client.set(epicMergeHandoffKey(handoff.repository, handoff.prNumber), JSON.stringify(handoff), 'EX', PENDING_TTL_SECONDS);
}

function parsePending(raw: string): PendingEpicMergeHandoff | null {
    try {
        const value = JSON.parse(raw) as Partial<PendingEpicMergeHandoff>;
        if (typeof value.repository !== 'string' || typeof value.prNumber !== 'number' || !value.plan
            || typeof value.outcome !== 'string' || typeof value.workEpoch !== 'number') return null;
        return value as PendingEpicMergeHandoff;
    } catch {
        return null;
    }
}

/**
 * The settlement of a pending handoff: its result, and whether every required write was recorded.
 * When `recorded` is false, `retryScheduled` says whether the retry sweep now owns the missing
 * writes (the pending record was released) or the pending record was kept for a later settlement.
 */
export interface EpicMergeHandoffSettlement {
    result: 'merged' | 'needs_attention';
    recorded: boolean;
    retryScheduled: boolean;
}

/** What GitHub reported about the merged epic PR, for the plan's landing record. */
export interface EpicMergeLanding {
    baseBranch: string | null;
    mergeSha: string | null;
    mergedAt?: string | null;
}

/**
 * Records the landing of a merged handoff's plan. A landing that fails to record is kept on the
 * plan for the recovery sweep, which covers a plan without an epic execution queue too; when even
 * that cannot be stored (`failed` without `retryScheduled`), the landing holds the handoff, so a
 * later settlement records it.
 */
async function recordHandoffLanding(
    draftId: string, prNumber: number, landing: EpicMergeLanding | undefined, options: { database: Knex; log: Log },
): Promise<{ failed: boolean; retryScheduled: boolean }> {
    const result = await recordPlanLandingWithRetry({
        draftId, baseBranch: landing?.baseBranch ?? null, epicPrNumber: prNumber,
        mergeSha: landing?.mergeSha ?? null, landedAt: landing?.mergedAt ?? null,
    }, options);
    return { failed: Boolean(result.failed), retryScheduled: result.retryScheduled };
}

/**
 * Records the actual result of a pending epic merge handoff: `merged` when GitHub reported the PR
 * merged, otherwise `needs_attention` with `detail`. A merge also records the plan's landing
 * (once per plan: the epic PR's `closed` webhook records the same landing and only one is kept). The pending record is released only once the
 * journal event, the notification and the landing are recorded, or once the retry obligations for
 * the missing ones are stored (a landing's obligation is kept on the plan, see `recordPlanLandingWithRetry`).
 * Returns the settlement, or null when no handoff was pending for the PR or the store could not
 * be read. Never throws.
 */
export async function settleEpicMergeHandoff(
    target: { repository: string; prNumber: number },
    settlement: { merged: true; landing?: EpicMergeLanding } | { merged: false; detail: string },
    { redis, database = db, log = logger }: { redis?: EpicMergeHandoffRedis; database?: Knex; log?: Log } = {},
): Promise<EpicMergeHandoffSettlement | null> {
    const key = epicMergeHandoffKey(target.repository, target.prNumber);
    try {
        const client = redis ?? await defaultRedis();
        const raw = await client.get(key);
        if (!raw) return null;
        const pending = parsePending(raw);
        if (!pending) {
            await client.eval(DELETE_IF_UNCHANGED, 1, key, raw);
            return null;
        }
        const result = settlement.merged ? 'merged' as const : 'needs_attention' as const;
        const finalization = { ...pending, result, ...(settlement.merged ? {} : { detail: settlement.detail }) };
        const record = await recordEpicPRFinalization(finalization, { database, log });
        const landing = settlement.merged
            ? await recordHandoffLanding(pending.plan.draftId, target.prNumber, settlement.landing, { database, log })
            : { failed: false, retryScheduled: false };
        const landingFailed = landing.failed;
        if (record.complete && !landingFailed) {
            // Removed only after the result is recorded, so a failure before this point is settled again later.
            await client.eval(DELETE_IF_UNCHANGED, 1, key, raw);
            return { result, recorded: true, retryScheduled: false };
        }
        // The resolved finalization becomes a retry obligation the sweep records; only once every
        // missing write is owned by a retry obligation is the handoff released, so a failure before
        // this point is settled again later.
        const finalizationScheduled = record.complete || await scheduleEpicFinalizationRetry(finalization, { redis: client, log });
        const landingScheduled = !landingFailed || landing.retryScheduled;
        const retryScheduled = finalizationScheduled && landingScheduled;
        log.warn({ ...target, result, journal: record.journal, notification: record.notification, landingFailed, retryScheduled },
            retryScheduled
                ? 'Epic merge handoff settlement was not fully recorded; the retry sweeps record the rest'
                : 'Epic merge handoff settlement was not fully recorded; keeping the handoff for a retry');
        if (retryScheduled) await client.eval(DELETE_IF_UNCHANGED, 1, key, raw);
        return { result, recorded: false, retryScheduled };
    } catch (error) {
        log.warn({ ...target, error: (error as Error).message }, 'Could not settle the epic merge handoff');
        return null;
    }
}
