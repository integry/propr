import type { Knex } from 'knex';
import { db } from '../db/connection.js';
import { replayableTransaction } from '../db/sqliteRetry.js';
import { appendRepositoryEvent } from './repositoryEventJournal.js';
import logger from '../utils/logger.js';
import { findPlanIssueByRepoAndPR } from '../config/planIssueManager.js';
import { WORKFLOW_PATH } from '../workflow/repositoryWorkflow.js';
import type { AutoMergeEligibilityReason } from '../webhook/autoMergeEvaluation.js';
import type { AutoMergeDecision, AutoMergeOpportunity } from '../workflow/autoMergePolicy.js';

/** Auto-merge decision events: the task timeline row and the repository journal event. */

type Log = Pick<typeof logger, 'info' | 'warn' | 'debug'>;

/** The dependencies decision recording reads; a subset of the gate's dependencies. */
export interface AutoMergeDecisionEventDependencies {
    database?: Knex;
    now?: () => number;
}

/** Find the task whose timeline records this decision. */
async function resolveDecisionTaskId(database: Knex, repository: string, numbers: number[]): Promise<string | null> {
    const row = await database('tasks').where({ repository }).whereIn('issue_number', numbers)
        .orderBy('created_at', 'desc').first('task_id');
    return row?.task_id ?? null;
}

/**
 * A direct merge refusal decided outside eligibility and policy: the PR is a
 * draft, or ProPR work on it is still active or queued.
 */
export type CheckMergeRefusalReason = 'draft' | 'propr_work_active';

/**
 * A decision's reason: a policy reason, or (action `refused`) the eligibility
 * reason that refused the merge before the policy was read, such as
 * `ultrafix_failed`, `review_failed` or `ultrafix_active`, or a
 * {@link CheckMergeRefusalReason}.
 */
export type AutoMergeDecisionEventReason = AutoMergeDecision['reason'] | AutoMergeEligibilityReason | CheckMergeRefusalReason;

export interface AutoMergeDecisionEventInput {
    repository: string; prNumber: number; issueNumber?: number; taskId?: string;
    opportunity: AutoMergeOpportunity;
    decision: Omit<AutoMergeDecision, 'reason'> & { reason: AutoMergeDecisionEventReason };
    headSha?: string; baseRef?: string;
    /**
     * `branch_updated`/`waiting` are `require_up_to_date` decisions taken instead of a merge;
     * `merged` and `refused` end a direct merge evaluation (`check_merge`).
     */
    action?: 'disarmed' | 'branch_updated' | 'waiting' | 'merged' | 'refused';
    /** Base commit the head was compared with (`require_up_to_date`). */
    baseSha?: string;
    /**
     * Record the decision once per head: when the journal already holds the same decision for
     * the head, the task timeline gets no repeat either. The direct merge path re-evaluates a
     * PR on every check event.
     */
    oncePerHead?: boolean;
}

const DECISION_VERBS: Record<NonNullable<AutoMergeDecisionEventInput['action']>, string> = {
    disarmed: 'disarmed', branch_updated: 'updated the branch', waiting: 'waiting', merged: 'merged the PR', refused: 'refused',
};

function decisionEventMetadata(input: AutoMergeDecisionEventInput): Record<string, unknown> {
    const { decision } = input;
    return {
        reason: decision.reason, arm: decision.arm, opportunity: input.opportunity, prNumber: input.prNumber,
        ...(input.action ? { action: input.action } : {}),
        ...(decision.matchedPaths?.length ? { matchedPaths: decision.matchedPaths } : {}),
        ...(decision.method ? { method: decision.method } : {}),
        ...(decision.detail ? { detail: decision.detail } : {}),
        ...(input.headSha ? { headSha: input.headSha } : {}),
        ...(input.baseRef ? { baseRef: input.baseRef, policyPath: WORKFLOW_PATH } : {}),
        ...(input.baseSha ? { baseSha: input.baseSha } : {}),
    };
}

/**
 * Journal an auto-merge decision. The same decision for the same head is one
 * event, however often the opportunity is re-evaluated. Never throws.
 */
async function journalAutoMergeDecision(
    database: Knex, input: AutoMergeDecisionEventInput, occurredAt: number, log: Log,
): Promise<Awaited<ReturnType<typeof appendRepositoryEvent>>> {
    const outcome = input.action ?? (input.decision.arm ? 'armed' : 'not_armed');
    return appendRepositoryEvent(database, {
        repository: input.repository, domain: 'pull_request', type: 'auto_merge_decision', entityId: input.prNumber,
        prNumber: input.prNumber, issueNumber: input.issueNumber ?? null, headSha: input.headSha ?? null,
        payload: decisionEventMetadata(input), occurredAt: new Date(occurredAt),
        dedupeKey: input.headSha ? `pr:${input.prNumber}:auto_merge:${input.headSha}:${input.opportunity}:${outcome}:${input.decision.reason}` : null,
    }, { log });
}

/** Write one task timeline event (and one journal event) for an auto-merge decision. Never throws. */
export async function recordAutoMergeDecisionEvent(input: AutoMergeDecisionEventInput, deps: AutoMergeDecisionEventDependencies = {}, log: Log = logger): Promise<boolean> {
    const database = deps.database ?? db;
    const { decision } = input;
    const occurredAt = (deps.now ?? Date.now)();
    let journaled = false;
    try {
        // Without a known issue, the PR's plan issue (or a PR follow-up task) owns the timeline.
        const issueNumber = input.issueNumber ?? (input.taskId ? undefined : (await findPlanIssueByRepoAndPR(input.repository, input.prNumber))?.issue_number);
        const numbers = [issueNumber, input.prNumber].filter((value): value is number => Number.isInteger(value));
        const taskId = input.taskId ?? await resolveDecisionTaskId(database, input.repository, numbers);
        if (!taskId) {
            log.info({ repository: input.repository, prNumber: input.prNumber, reason: decision.reason }, 'No task found for auto-merge decision event');
            journaled = true;
            await journalAutoMergeDecision(database, input, occurredAt, log);
            return false;
        }
        const verb = input.action ? DECISION_VERBS[input.action] : decision.arm ? 'armed' : 'not armed';
        // Repeat the latest lifecycle state so the event never changes the task's derived state.
        // The read and the append share one write transaction (SQLite opens it with BEGIN
        // IMMEDIATE), so a lifecycle transition cannot land between them; "latest" uses the
        // same history_id order lifecycle readers use, and a replay re-reads it.
        let repeated = false;
        await database.transaction(async trx => {
            if (input.oncePerHead && input.headSha) {
                // Journal first: a duplicate means this decision for this head is already on the timeline.
                repeated = (await journalAutoMergeDecision(trx, input, occurredAt, log)).status === 'duplicate';
                if (repeated) return;
            }
            const latest = await trx('task_history').where({ task_id: taskId }).orderBy('history_id', 'desc').first('state');
            await trx('task_history').insert({
                task_id: taskId,
                state: latest?.state ?? 'completed',
                timestamp: new Date(occurredAt).toISOString(),
                reason: `Auto-merge ${verb} for PR #${input.prNumber}: ${decision.reason}`,
                metadata: JSON.stringify({ autoMergeDecision: decisionEventMetadata(input) }),
            });
            if (!(input.oncePerHead && input.headSha)) await journalAutoMergeDecision(trx, input, occurredAt, log);
        }, replayableTransaction());
        return !repeated;
    } catch (error) {
        log.warn({ repository: input.repository, prNumber: input.prNumber, error: (error as Error).message }, 'Failed to record auto-merge decision event');
        // The journal does not depend on the task timeline.
        if (!journaled) await journalAutoMergeDecision(database, input, occurredAt, log);
        return false;
    }
}
