import type { Knex } from 'knex';
import {
    closeGoalBlockers,
    dismissClosedGoalBlockerNotificationsSafely,
    getEventPublisher,
    db,
    logger,
    notifyGoalBlockerOpenedSafely,
    publishGoalTransition,
    recordGoalBlocker,
    resolveGoalBlocker,
    type GoalExecutionControl,
    type GoalJobData,
} from '@propr/core';
import type { GoalArtifact } from '@propr/core';
import { publishDirectGoalCheckpoint, rejectDirectGoalCheckpoint } from './goalCheckpointPublisher.js';

export interface GoalRow {
    goal_id: string;
    owner_id: string;
    repository: string;
    title: string | null;
    objective: string;
    launch_strategy: 'direct' | 'orchestrate';
    initial_prompt: string;
    base_branch: string | null;
    branch_name: string | null;
    worktree_path: string | null;
    agent_id: string;
    agent_alias: string;
    agent_type: string;
    requested_model: string;
    desired_state: 'running' | 'paused' | 'cancelled';
    result_state: 'completed' | 'failed' | 'cancelled' | null;
    current_task_id: string;
    session_id: string | null;
    conversation_id: string | null;
    run_generation: number;
    run_claim: string | null;
    claimed_at: string | null;
    active_turn_id: string | null;
    pause_confirmed_at: string | null;
    resume_requested: boolean | number;
    /** Set by Continue on a terminal goal; the next attempt re-arms the native goal. */
    continue_requested?: boolean | number;
    artifact_refs?: string | GoalArtifact[] | null;
    started_at: string | null;
    paused_at: string | null;
    control_generation: number;
    control_ack_generation: number;
    task_reconciled_at?: string | null;
    final_pr_number: number | null;
    final_pr_url: string | null;
    checkpoint_interval_minutes: number | null;
    last_checkpoint_at: string | null;
    checkpoint_error: string | null;
    /** ProPR's acknowledgement of a remote step's checkpoint, until the provider's saved session holds it. */
    pending_checkpoint_feedback?: string | null;
}

function attemptWhere(query: Knex.QueryBuilder, job: GoalJobData): Knex.QueryBuilder {
    return query.where({
        goal_id: job.goalId,
        current_task_id: job.taskId,
        run_generation: job.generation,
        run_claim: job.claimId,
    }).whereNull('result_state');
}

export async function claimGoalAttempt(job: GoalJobData): Promise<GoalRow | null> {
    // Read before claiming so the announcement below can tell a goal starting
    // for the first time from one resuming an attempt it had already started.
    const previous = await attemptWhere(db<GoalRow>('goals'), job).first() as GoalRow | null;
    const claimed = await attemptWhere(db('goals'), job)
        .where({ desired_state: 'running' })
        .whereNull('claimed_at')
        .update({
            claimed_at: db.fn.now(),
            attempt_heartbeat_at: db.fn.now(),
            started_at: db.raw('COALESCE(started_at, CURRENT_TIMESTAMP)'),
            pause_confirmed_at: null,
            updated_at: db.fn.now(),
        });
    if (claimed !== 1) return null;
    // A new attempt replaces whatever session raised an older blocker; nothing
    // that attempt was waiting on can still be answered.
    // The projection already fences them out, so a failed write here must not fail the claim.
    const superseded = await closeGoalBlockers(db, job.goalId, { exceptClaim: job.claimId }, 'superseded_by_attempt')
        .catch(error => { logger.warn({ goalId: job.goalId, error: (error as Error).message }, 'Could not supersede goal blockers'); return 0; });
    if (superseded > 0) await dismissClosedGoalBlockerNotificationsSafely(db, job.goalId);
    const goal = await attemptWhere(db<GoalRow>('goals'), job).first() as GoalRow | null;
    // The one place a goal starts executing. Announced from the claim itself so
    // 'queued' becoming 'running' is pushed rather than discovered by polling.
    await publishGoalTransition({ previous, next: goal });
    return goal;
}

export async function fencedGoal(job: GoalJobData): Promise<GoalRow | null> {
    return attemptWhere(db<GoalRow>('goals'), job).first() as Promise<GoalRow | null>;
}

/**
 * Updates the goal only while this attempt still owns it. `expected` narrows
 * the fence further, so a write decided from a read can require that the
 * columns it read are unchanged.
 */
export async function fencedGoalUpdate(
    job: GoalJobData, values: Record<string, unknown>, expected: Record<string, unknown> = {},
): Promise<boolean> {
    const changed = await attemptWhere(db('goals'), job).where(expected).update({ ...values, updated_at: db.fn.now() }) === 1;
    if (changed && Object.keys(values).some(key => key !== 'attempt_heartbeat_at')) {
        void getEventPublisher().publishGoalUpdate({ goalId: job.goalId });
    }
    return changed;
}

export function assertProviderIdentityMatches(
    existing: Pick<GoalRow, 'session_id' | 'conversation_id'>,
    sessionId: string,
    conversationId?: string,
): void {
    if (existing.session_id && existing.session_id !== sessionId) {
        throw new Error(`Provider resumed session "${sessionId}" instead of persisted session "${existing.session_id}"`);
    }
    if (conversationId && existing.conversation_id && existing.conversation_id !== conversationId) {
        throw new Error(`Provider resumed conversation "${conversationId}" instead of persisted conversation "${existing.conversation_id}"`);
    }
}

export async function saveFencedGoalSession(
    job: GoalJobData,
    sessionId: string,
    conversationId?: string,
): Promise<boolean> {
    const changed = await db.transaction(async trx => {
        const existing = await attemptWhere(trx<GoalRow>('goals'), job)
            .first('session_id', 'conversation_id');
        if (!existing) return false;
        assertProviderIdentityMatches(existing, sessionId, conversationId);
        return await attemptWhere(trx('goals'), job).update({
            session_id: existing.session_id ?? sessionId,
            conversation_id: existing.conversation_id ?? conversationId ?? null,
            attempt_heartbeat_at: trx.fn.now(),
            updated_at: trx.fn.now(),
        }) === 1;
    });
    if (changed) void getEventPublisher().publishGoalUpdate({ goalId: job.goalId });
    return changed;
}

function attemptIdentity(job: GoalJobData) {
    return { goalId: job.goalId, taskId: job.taskId, generation: job.generation, claimId: job.claimId };
}

/** The provider session of this attempt has ended: nothing it raised can still be waiting. */
export async function closeAttemptBlockers(job: GoalJobData): Promise<void> {
    // A question a remote goal step ended on still waits for the operator's answer.
    if (await closeGoalBlockers(db, job.goalId, { claim: job.claimId, keepBoundaryQuestions: true }, 'attempt_ended') > 0) {
        void getEventPublisher().publishGoalUpdate({ goalId: job.goalId });
        await dismissClosedGoalBlockerNotificationsSafely(db, job.goalId);
    }
}

export function createGoalExecutionControl(job: GoalJobData): GoalExecutionControl {
    return {
        async load() {
            const goal = await fencedGoal(job);
            if (!goal) throw new Error('Goal attempt ownership was superseded');
            const inputs = await db('goal_inputs')
                .where({ goal_id: job.goalId, owner_id: goal.owner_id, state: 'pending' })
                .orderBy('sequence', 'asc') as Array<{ input_id: string; message: string; sequence: number }>;
            return {
                desiredState: goal.desired_state,
                requestedModel: goal.requested_model,
                pendingInputs: inputs.map(input => ({ id: input.input_id, message: input.message, sequence: Number(input.sequence) })),
                controlGeneration: Number(goal.control_generation || 0),
            };
        },
        async heartbeat() {
            if (!await fencedGoalUpdate(job, { attempt_heartbeat_at: db.fn.now() })) {
                throw new Error('Goal attempt heartbeat was fenced');
            }
        },
        async setActiveTurn(turnId) {
            if (!await fencedGoalUpdate(job, { active_turn_id: turnId })) {
                throw new Error('Goal active turn write was fenced');
            }
        },
        async markInputDelivered(inputId, turnId) {
            await db.transaction(async trx => {
                const owned = await attemptWhere(trx('goals'), job).first('owner_id');
                if (!owned) throw new Error('Goal input acknowledgement was fenced');
                const changed = await trx('goal_inputs').where({
                    input_id: inputId,
                    goal_id: job.goalId,
                    owner_id: owned.owner_id,
                    state: 'pending',
                }).update({
                    state: 'delivered',
                    delivered_generation: job.generation,
                    delivered_claim: job.claimId,
                    delivered_turn_id: turnId,
                    delivered_at: trx.fn.now(),
                });
                if (changed !== 1) throw new Error('Goal input was already delivered or superseded');
                await attemptWhere(trx('goals'), job).update({
                    control_ack_generation: trx.raw('control_generation'),
                    updated_at: trx.fn.now(),
                });
            });
            void getEventPublisher().publishGoalUpdate({ goalId: job.goalId });
        },
        async markInputUndeliverable(inputId, reason) {
            await db.transaction(async trx => {
                const owned = await attemptWhere(trx('goals'), job).first('owner_id');
                if (!owned) throw new Error('Goal input rejection was fenced');
                const changed = await trx('goal_inputs').where({
                    input_id: inputId,
                    goal_id: job.goalId,
                    owner_id: owned.owner_id,
                    state: 'pending',
                }).update({
                    state: 'undeliverable',
                    delivered_generation: job.generation,
                    delivered_claim: job.claimId,
                    delivered_at: trx.fn.now(),
                    delivery_error: reason,
                });
                if (changed !== 1) throw new Error('Goal input was already delivered or superseded');
                await attemptWhere(trx('goals'), job).update({
                    control_ack_generation: trx.raw('control_generation'),
                    updated_at: trx.fn.now(),
                });
            });
            void getEventPublisher().publishGoalUpdate({ goalId: job.goalId });
        },
        async publishCheckpoint(request, turnId) {
            const published = await publishDirectGoalCheckpoint(job, {
                checkpointId: request.id,
                kind: request.kind,
                commitMessage: request.commitMessage,
                include: request.include,
                exclude: request.exclude,
                summary: request.summary,
                turnId,
            });
            return published.rejected
                ? { accepted: false, error: published.error }
                : { accepted: true, commitSha: published.commitSha, ...(published.alreadyPublishedSha && { alreadyPublishedSha: published.alreadyPublishedSha }) };
        },
        async rejectCheckpoint(request, turnId) {
            await rejectDirectGoalCheckpoint(job, {
                kind: request.kind,
                error: request.error,
                commitMessage: request.commitMessage,
                include: request.include,
                exclude: request.exclude,
                summary: request.summary,
                turnId,
            });
        },
        async holdCheckpointFeedback(feedback) {
            if (!await fencedGoalUpdate(job, { pending_checkpoint_feedback: feedback })) {
                throw new Error('Goal checkpoint feedback write was fenced');
            }
        },
        async reportBlocker(report) {
            const recorded = await db.transaction(async trx => {
                // Fenced: a delayed event from a superseded attempt cannot open a blocker.
                const owned = await attemptWhere(trx<GoalRow>('goals'), job)
                    .first('owner_id', 'repository', 'session_id', 'agent_type', 'title', 'objective') as Pick<GoalRow,
                        'owner_id' | 'repository' | 'session_id' | 'agent_type' | 'title' | 'objective'> | undefined;
                if (!owned) return null;
                const blocker = await recordGoalBlocker(trx, attemptIdentity(job), owned, report);
                return blocker ? { blocker, owned } : null;
            });
            if (!recorded) return null;
            void getEventPublisher().publishGoalUpdate({ goalId: job.goalId });
            if (recorded.blocker.opened) {
                // After commit, so the card never describes a blocker that rolled back.
                const stored = await db('goal_blockers').where({ blocker_id: recorded.blocker.blockerId })
                    .first('summary', 'category', 'provider') as { summary: string; category: string; provider: string } | undefined;
                if (stored) {
                    await notifyGoalBlockerOpenedSafely(db, {
                        blockerId: recorded.blocker.blockerId,
                        goalId: job.goalId,
                        ownerId: recorded.owned.owner_id,
                        repository: recorded.owned.repository,
                        taskId: job.taskId,
                        category: stored.category,
                        provider: stored.provider,
                        summary: stored.summary,
                        goalTitle: recorded.owned.title || recorded.owned.objective,
                    });
                }
            }
            return recorded.blocker.inputBoundary;
        },
        async awaitOperator(inputBoundary) {
            // One conditional write: only a running goal with no answer queued
            // after the question pauses. A pause, cancel or other stop that won
            // keeps its own state, and an answer that won keeps the goal running.
            const answerQueued = (query: Knex.QueryBuilder) => query.select(db.raw('1')).from('goal_inputs')
                .where({ goal_id: job.goalId, state: 'pending' }).where('sequence', '>', inputBoundary);
            const paused = await attemptWhere(db('goals'), job).where({ desired_state: 'running' })
                .whereNotExists(answerQueued)
                .update({
                    desired_state: 'paused', paused_at: db.fn.now(), pause_confirmed_at: null, resume_requested: false,
                    updated_at: db.fn.now(),
                }) === 1;
            if (paused) {
                void getEventPublisher().publishGoalUpdate({ goalId: job.goalId });
                return 'paused';
            }
            const running = await attemptWhere(db('goals'), job).where({ desired_state: 'running' }).first('goal_id');
            if (!running) return 'stopped';
            return await answerQueued(db.queryBuilder()).first() ? 'answered' : 'stopped';
        },
        async resolveBlocker(requestKey, resolution) {
            if (await resolveGoalBlocker(db, attemptIdentity(job), requestKey, resolution)) {
                void getEventPublisher().publishGoalUpdate({ goalId: job.goalId });
                await dismissClosedGoalBlockerNotificationsSafely(db, job.goalId);
            }
        },
        async appendOutput(records) {
            if (records.length === 0) return;
            await db.transaction(async trx => {
                const owned = await attemptWhere(trx('goals'), job).first('goal_id');
                if (!owned) throw new Error('Goal output append was fenced');
                const history = await trx('task_history').where({ task_id: job.taskId })
                    .orderBy('timestamp', 'desc').first();
                if (!history) return;
                let metadata: Record<string, unknown> = {};
                try {
                    metadata = typeof history.metadata === 'string'
                        ? JSON.parse(history.metadata) as Record<string, unknown>
                        : history.metadata || {};
                } catch { /* replace malformed metadata */ }
                const existing = Array.isArray(metadata.goalOutputRecords)
                    ? metadata.goalOutputRecords.filter((value): value is string => typeof value === 'string')
                    : [];
                const maximumBytes = 1024 * 1024;
                const bounded = [...existing, ...records]
                    .filter(record => Buffer.byteLength(record) <= maximumBytes)
                    .slice(-1000);
                while (Buffer.byteLength(bounded.join('\n')) > maximumBytes && bounded.length > 0) bounded.shift();
                await trx('task_history').where({ history_id: history.history_id }).update({
                    metadata: JSON.stringify({ ...metadata, goalOutputRecords: bounded }),
                });
            });
        },
    };
}

export async function firstPendingGoalInput(
    goal: GoalRow,
): Promise<{ input_id: string; message: string; kind: string } | null> {
    return await db('goal_inputs')
        .where({ goal_id: goal.goal_id, owner_id: goal.owner_id, state: 'pending' })
        .orderBy('sequence', 'asc')
        .first('input_id', 'message', 'kind') ?? null;
}
