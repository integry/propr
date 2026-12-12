/**
 * The end of finalizing a completed epic: the Ultrafix loop on the epic pull request ended, and
 * the plan's `epicOnComplete` policy decides what happens next.
 *
 * - `merge` and the loop reached its goal: the epic PR is handed to ProPR's auto-merge (the caller
 *   adds the `auto-merge` label and runs the usual auto-merge evaluation); result `merged`.
 * - `review` and the loop reached its goal: nothing is merged; a "ready to merge" notification.
 * - Any other loop end, under either policy: nothing is merged; a "needs attention" notification
 *   naming the outcome and the last score.
 *
 * Each finalization records one `epic_queue` / `finalized` journal event.
 */
import type { Knex } from 'knex';
import {
    resolveEpicOnComplete, type EpicFinalizationResult, type EpicOnComplete, type UltrafixOutcome,
} from '@propr/shared';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import { appendRepositoryEvent } from '../repositoryEventJournal.js';
import type { EpicPullRequestPlan } from '../epicReviewContext.js';
import { planLabel, recipientsFor, repositoryNotificationsEnabled } from './epicQueueBlockedNotify.js';
import { epicQueueFinalizedEvent } from './epicQueueJournal.js';

type Log = Pick<typeof logger, 'info' | 'warn'>;

/** The plan's finalization policy, read from its execution settings. */
export function epicPlanOnComplete(plan: Pick<EpicPullRequestPlan, 'contextConfig'>): EpicOnComplete {
    return resolveEpicOnComplete(plan.contextConfig.epicOnComplete);
}

/**
 * What finalization does for a loop end under a policy; null for policy `none`, which never
 * started the loop and leaves the epic PR alone.
 */
export function epicFinalizationResult(policy: EpicOnComplete, outcome: UltrafixOutcome): EpicFinalizationResult | null {
    if (policy === 'none') return null;
    if (outcome !== 'goal_reached') return 'needs_attention';
    return policy === 'merge' ? 'merged' : 'ready_to_merge';
}

export interface EpicPRFinalizationInput {
    repository: string;
    prNumber: number;
    plan: EpicPullRequestPlan;
    result: EpicFinalizationResult;
    outcome: UltrafixOutcome;
    /** The loop's last score, or null when it recorded none. */
    score: number | null;
    /** The loop's goal, when known. */
    goal: number | null;
    /** The loop's work epoch: one finalization per loop end. */
    workEpoch: number;
    /** Why the merge could not be requested, for a `needs_attention` result under policy `merge`. */
    detail?: string;
}

function formatScore(score: number | null, goal: number | null): string {
    if (score === null) return 'no score was recorded';
    return goal === null ? `last score ${score}/10` : `last score ${score}/10 (goal ${goal})`;
}

const OUTCOME_WORDS: Record<UltrafixOutcome, string> = {
    goal_reached: 'reached its goal',
    cycles_exhausted: 'ran out of cycles (cycles_exhausted)',
    findings_disputed: 'stopped on disputed findings (findings_disputed)',
    style_findings_only: 'stopped with only style findings left (style_findings_only)',
    stopped: 'stopped on a reported blocker (stopped)',
    failed: 'failed (failed)',
    stalled: 'stopped improving (stalled)',
    epic_incomplete: 'met its goal on an incomplete epic (epic_incomplete)',
};

/** The notification key: one card per epic PR and loop end. */
export function epicFinalizationNotificationKey(input: Pick<EpicPRFinalizationInput, 'repository' | 'prNumber' | 'plan' | 'result' | 'workEpoch'>): string {
    return `epic-finalized:${input.repository}:${input.plan.draftId}:${input.prNumber}:${input.workEpoch}:${input.result}`;
}

/** The Inbox notification of a finalization; null for `merged`, which needs no person. */
export function epicFinalizationNotification(input: EpicPRFinalizationInput): {
    severity: 'success' | 'warning'; title: string; body: string;
} | null {
    const plan = planLabel({ name: input.plan.name }, 'its plan');
    const pr = `Epic PR #${input.prNumber}`;
    const score = formatScore(input.score, input.goal);
    if (input.result === 'ready_to_merge') {
        return {
            severity: 'success',
            title: `${pr} is ready to merge`,
            body: `Ultrafix reached its goal on the epic pull request of ${plan}; ${score}. `
                + 'The plan\'s finalization policy is "review", so ProPR did not merge it: review and merge it.',
        };
    }
    if (input.result === 'needs_attention') {
        const detail = input.detail ? ` ${input.detail}` : '';
        return {
            severity: 'warning',
            title: `${pr} needs attention`,
            body: `Ultrafix ${OUTCOME_WORDS[input.outcome]} on the epic pull request of ${plan}; ${score}. Nothing was merged.${detail}`,
        };
    }
    return null;
}

/**
 * What happened to one required write of a finalization: `recorded` (written now or already
 * present under its deduplication key), `skipped` (intentionally not written: no epic queue to
 * journal on, a `merged` result, notifications disabled, no recipient), or `failed`.
 */
export type EpicFinalizationWrite = 'recorded' | 'skipped' | 'failed';

export interface EpicPRFinalizationRecord {
    journal: EpicFinalizationWrite;
    notification: EpicFinalizationWrite;
    /** True when no required write failed, so the finalization's obligation may be released. */
    complete: boolean;
}

async function notifyFinalization(database: Knex, input: EpicPRFinalizationInput): Promise<'recorded' | 'skipped'> {
    const content = epicFinalizationNotification(input);
    if (!content) return 'skipped';
    if (!await repositoryNotificationsEnabled(input.repository)) return 'skipped';
    const recipients = await recipientsFor(database, { user_id: input.plan.userId });
    if (!recipients.length) return 'skipped';
    const { NotificationService } = await import('../notificationService.js');
    await new NotificationService({ database }).createNotificationEvent({
        deduplicationKey: epicFinalizationNotificationKey(input),
        kind: 'plan',
        severity: content.severity,
        target: { type: 'plan', repository: input.repository, draftId: input.plan.draftId },
        title: content.title,
        body: content.body,
        actions: ['open_pr', 'dismiss'],
        action: { type: 'external_link', label: 'Open pull request', href: `https://github.com/${input.repository}/pull/${input.prNumber}` },
        metadata: {
            event: input.result === 'ready_to_merge' ? 'plan.epic_ready_to_merge' : 'plan.epic_needs_attention',
            prNumber: input.prNumber, outcome: input.outcome, score: input.score,
            ...(input.plan.executionId ? { executionId: input.plan.executionId } : {}),
        },
        occurredAt: new Date(),
    }, recipients);
    return 'recorded';
}

/**
 * Records the end of an epic's finalization: one `finalized` journal event (when the plan ran
 * with an epic queue) and, unless the PR was handed to auto-merge, one Inbox notification.
 * Never throws: each half is attempted, a failure is logged, and the returned record says which
 * writes failed so a caller holding the finalization keeps it and retries. Both writes are
 * deduplicated per loop end, so a retry completes only what is missing.
 */
export async function recordEpicPRFinalization(
    input: EpicPRFinalizationInput,
    { database = db, now = Date.now, log = logger }: { database?: Knex; now?: () => number; log?: Log } = {},
): Promise<EpicPRFinalizationRecord> {
    const context = { repository: input.repository, prNumber: input.prNumber, draftId: input.plan.draftId, result: input.result, outcome: input.outcome };
    let journal: EpicFinalizationWrite = 'skipped';
    if (input.plan.executionId) {
        try {
            const appended = await appendRepositoryEvent(database, epicQueueFinalizedEvent(
                { draftId: input.plan.draftId, executionId: input.plan.executionId, repository: input.repository },
                { prNumber: input.prNumber, result: input.result, outcome: input.outcome, score: input.score, workEpoch: input.workEpoch },
                now(),
            ));
            if (appended.status === 'failed') {
                journal = 'failed';
                log.warn({ ...context, error: appended.error }, 'Could not journal the epic finalization');
            } else {
                journal = 'recorded';
            }
        } catch (error) {
            journal = 'failed';
            log.warn({ ...context, error: (error as Error).message }, 'Could not journal the epic finalization');
        }
    } else {
        log.info(context, 'Epic plan has no epic execution; finalization is not journaled');
    }
    let notification: EpicFinalizationWrite;
    try {
        notification = await notifyFinalization(database, input);
    } catch (error) {
        notification = 'failed';
        log.warn({ ...context, error: (error as Error).message }, 'Could not record the epic finalization notification');
    }
    const complete = journal !== 'failed' && notification !== 'failed';
    log.info({ ...context, journal, notification }, complete ? 'Epic finalization ended' : 'Epic finalization was not fully recorded');
    return { journal, notification, complete };
}
