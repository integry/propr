import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import {
    boundGoalBlockerText,
    GOAL_BOUNDARY_QUESTION_SOURCE_SUFFIX,
    GOAL_BLOCKER_SUMMARY_LIMIT,
    normalizeGoalBlockerQuestions,
} from '@propr/shared';
import type { GoalBlockerReport } from '../agents/types.js';
import { redactSecrets } from '../utils/github/secretRedaction.js';

/**
 * Lifecycle of persisted provider blockers (`goal_blockers`).
 *
 * A blocker is opened only by its own execution attempt, under that attempt's
 * fence, and closed on authoritative evidence: the provider resolved it, its
 * turn or attempt ended, or a newer attempt replaced the session. A closed row
 * is never reopened, so a repeated or delayed event cannot resurrect it.
 */

export interface GoalBlockerAttempt {
    goalId: string;
    taskId: string;
    generation: number;
    claimId: string;
}

export interface GoalBlockerOwner {
    owner_id: string;
    repository: string;
    session_id: string | null;
    agent_type: string;
}

/** Why a blocker stopped waiting. Stored verbatim for audit. */
export type GoalBlockerResolution =
    | 'provider_resolved'
    /** ProPR delivered the operator's input as the answer (Claude `ask_operator`). */
    | 'answered'
    /** The question waited its maximum and the agent was told nobody answered. */
    | 'question_timed_out'
    | 'turn_ended'
    | 'attempt_ended'
    | 'superseded_by_attempt'
    | 'goal_terminal';

/** What `recordGoalBlocker` recorded for an open request. */
export interface RecordedGoalBlocker {
    /** Highest input sequence recorded before the blocker was first opened. */
    inputBoundary: number | null;
    blockerId: string;
    /** True only for the call that inserted the row, so the operator is told once. */
    opened: boolean;
}

/**
 * Open (or refresh) the blocker for one provider request. Returns the highest
 * input sequence recorded before the blocker was first opened, or null when
 * the request was already closed: a replayed request stays closed.
 */
export async function recordGoalBlocker(
    trx: Knex | Knex.Transaction,
    attempt: GoalBlockerAttempt,
    goal: GoalBlockerOwner,
    report: GoalBlockerReport,
): Promise<RecordedGoalBlocker | null> {
    const requestKey = report.requestKey.slice(0, 255);
    const existing = await trx('goal_blockers')
        .where({ goal_id: attempt.goalId, request_key: requestKey })
        .first('blocker_id', 'status', 'run_claim', 'input_boundary') as {
            blocker_id: string; status: string; run_claim: string; input_boundary: number | string | null;
        } | undefined;
    if (existing) {
        if (existing.status !== 'open' || existing.run_claim !== attempt.claimId) return null;
        await trx('goal_blockers').where({ blocker_id: existing.blocker_id, status: 'open' })
            .update({ last_observed_at: trx.fn.now() });
        return {
            inputBoundary: existing.input_boundary === null ? null : Number(existing.input_boundary),
            blockerId: existing.blocker_id,
            opened: false,
        };
    }
    const questions = normalizeGoalBlockerQuestions(report.questions ?? []);
    const blockerId = randomUUID();
    await trx('goal_blockers').insert({
        blocker_id: blockerId,
        goal_id: attempt.goalId,
        owner_id: goal.owner_id,
        repository: goal.repository,
        task_id: attempt.taskId,
        run_generation: attempt.generation,
        run_claim: attempt.claimId,
        session_id: goal.session_id,
        turn_id: report.turnId ? report.turnId.slice(0, 255) : null,
        provider: goal.agent_type.slice(0, 50),
        category: report.category,
        source: report.source.slice(0, 100),
        request_key: requestKey,
        summary: boundGoalBlockerText(redactSecrets(report.summary), GOAL_BLOCKER_SUMMARY_LIMIT),
        questions: questions.length ? JSON.stringify(questions) : null,
        response_actions: JSON.stringify(report.responseActions),
        // Read by the same statement that makes the blocker visible, so every
        // input submitted once a reader could see it lies above the boundary.
        input_boundary: trx.raw('(SELECT COALESCE(MAX(sequence), 0) FROM goal_inputs WHERE goal_id = ?)', [attempt.goalId]),
        status: 'open',
    });
    const inserted = await trx('goal_blockers').where({ blocker_id: blockerId })
        .first('input_boundary') as { input_boundary: number | string };
    return { inputBoundary: Number(inserted.input_boundary), blockerId, opened: true };
}

/** Close one open blocker raised by this attempt. */
export async function resolveGoalBlocker(
    database: Knex | Knex.Transaction,
    attempt: Pick<GoalBlockerAttempt, 'goalId' | 'claimId'>,
    requestKey: string,
    resolution: GoalBlockerResolution | string,
): Promise<boolean> {
    return await database('goal_blockers').where({
        goal_id: attempt.goalId,
        request_key: requestKey.slice(0, 255),
        run_claim: attempt.claimId,
        status: 'open',
    }).update({
        status: 'resolved',
        resolution: resolution.slice(0, 50),
        resolved_at: database.fn.now(),
    }) > 0;
}

/**
 * Close every open blocker of a goal, or only one attempt's (`claim`), or
 * every attempt but one (`exceptClaim`).
 */
export async function closeGoalBlockers(
    database: Knex | Knex.Transaction,
    goalId: string,
    scope: {
        claim?: string | null;
        exceptClaim?: string | null;
        /** Leave questions a remote goal step ended on open: they wait for the operator beyond the attempt. */
        keepBoundaryQuestions?: boolean;
    },
    resolution: GoalBlockerResolution,
): Promise<number> {
    const query = database('goal_blockers').where({ goal_id: goalId, status: 'open' });
    if (scope.claim) query.where('run_claim', scope.claim);
    if (scope.exceptClaim) query.whereNot('run_claim', scope.exceptClaim);
    if (scope.keepBoundaryQuestions) query.whereNot('source', 'like', `%${GOAL_BOUNDARY_QUESTION_SOURCE_SUFFIX}`);
    const resolved: GoalBlockerResolution[] = ['provider_resolved', 'answered', 'question_timed_out', 'turn_ended'];
    return await query.update({
        status: resolved.includes(resolution) ? 'resolved' : 'superseded',
        resolution,
        resolved_at: database.fn.now(),
    });
}
