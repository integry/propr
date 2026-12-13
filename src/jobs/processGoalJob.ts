/* eslint-disable max-lines -- native goal execution and its fenced result reconciliation share one worker boundary */
import fs from 'node:fs';
import type { Job } from 'bullmq';
import { agentFailureLine, isBetaAgentRuntime } from '@propr/shared';
import {
    AgentRegistry,
    GOAL_CONTINUE_INPUT,
    TaskStates,
    buildGoalPolicyEnvironment,
    cleanupPreparedVisualPreviewEvidence,
    createGoalParentNonce,
    createWorktreeForIssue,
    db,
    ensureGitRepository,
    ensureRepoCloned,
    getAuthenticatedOctokit,
    getRepoUrl,
    getStateManager,
    goalAttemptLabel,
    goalParentScope,
    goalTitleFallback,
    hasNativeGoalControl,
    logger,
    loadRepositoryVisualPreviewSettings,
    prepareVisualPreviewEvidence,
    publishGoalActivity,
    publishGoalTransition,
    recordLLMMetrics,
    runAsAgentAdmissionParent,
    runWithExecutionAbortSignal,
    selectedAgentRuntimeName,
    type AgentExecutionResult,
    type Agent,
    type GoalJobData,
    parseGoalArtifacts,
    parseGoalCheckpointDeclaration,
    validateGoalArtifacts,
} from '@propr/core';
import { createContainerIdCallback } from './issueJobCallbacks.js';
import { runWithNetworkPolicy } from './networkEgress.js';
import {
    claimGoalAttempt,
    closeAttemptBlockers,
    createGoalExecutionControl,
    fencedGoal,
    fencedGoalUpdate,
    firstPendingGoalInput,
    saveFencedGoalSession,
    type GoalRow,
} from './goalAttemptState.js';
import { enqueueNextGoalAttempt } from './goalAttemptScheduling.js';
import {
    continuedGoalBootstrapId,
    prepareContinuedGoal,
    restoreMissingGoalWorktree,
} from './goalContinuation.js';
import {
    publishDirectGoalCheckpoint,
    rejectDirectGoalCheckpoint,
} from './goalCheckpointPublisher.js';
import { publishGoalVisualPreviews } from './goalVisualPreviewPublisher.js';
import { labelCompletedGoalPullRequest } from './goalPullRequestLabel.js';
import { updateCompletedGoalPullRequest } from './goalPullRequestCompletion.js';
import { buildWorkNotificationRecap } from './notificationRecap.js';
import { checkGoalAgentCapacity } from './goalCapacity.js';
import { deferOnCapacityRefusal as deferCapacityJob } from './capacityDeferral.js';

function isRecoverableInterruption(result: AgentExecutionResult): boolean {
    if (result.goalSessionUnusable) return false;
    if (result.terminationReason || result.goalStepNotStarted) return true;
    if (result.exitCode != null && [125, 137, 143].includes(result.exitCode)) return true;
    return /(?:docker|container|socket hang up|ECONNRESET|ECONNREFUSED|SIGKILL|terminated|execution aborted|App Server exited)/i
        .test(result.error || '');
}

function goalNotificationSummary(result: AgentExecutionResult): string | undefined {
    const checkpoint = parseGoalCheckpointDeclaration(result.summary);
    if (checkpoint && !('rejected' in checkpoint)) return checkpoint.summary ?? checkpoint.message;
    return result.summary;
}

export { GOAL_WORKTREE_RESTORED_NOTICE } from './goalContinuation.js';

export interface GoalWorktree {
    worktreePath: string;
    branchName: string;
    /** The saved checkout was missing and has been rebuilt from the published branch. */
    restored?: boolean;
}

export async function ensureGoalWorktree(
    goal: GoalRow,
    job: GoalJobData,
    token: string,
    restoreMissing: typeof restoreMissingGoalWorktree = restoreMissingGoalWorktree,
): Promise<GoalWorktree> {
    if (Boolean(goal.worktree_path) !== Boolean(goal.branch_name)) {
        throw new Error('Saved goal worktree identity is incomplete; exact-session recovery cannot continue');
    }
    if (goal.worktree_path && goal.branch_name) {
        if (fs.existsSync(goal.worktree_path) && fs.statSync(goal.worktree_path).isDirectory()) {
            return { worktreePath: goal.worktree_path, branchName: goal.branch_name };
        }
        // A pruned checkout is not a lost session: the branch holds every
        // checkpoint, so rebuild it and resume instead of failing the attempt,
        // which recovery would otherwise re-run forever.
        logger.warn({ goalId: goal.goal_id, worktreePath: goal.worktree_path }, 'Saved goal worktree is missing; rebuilding it from the published branch');
        const { goal: restored } = await restoreMissing(job, goal);
        if (!restored.worktree_path || !restored.branch_name) throw new Error('Goal worktree restoration left no checkout to resume');
        return { worktreePath: restored.worktree_path, branchName: restored.branch_name, restored: true };
    }
    const [repoOwner, repoName] = goal.repository.split('/');
    await ensureGitRepository(logger as never);
    const localRepoPath = await ensureRepoCloned({
        repoUrl: getRepoUrl({ repoOwner, repoName }), owner: repoOwner, repoName,
        authToken: token, ...(goal.base_branch ? { baseBranch: goal.base_branch } : {}),
    });
    const worktree = await createWorktreeForIssue(localRepoPath, {
        issueId: `goal-${goal.goal_id.slice(0, 8)}`,
        issueTitle: goal.objective,
        owner: repoOwner,
        repoName,
    }, { baseBranch: goal.base_branch, modelName: goal.requested_model });
    const saved = await db('goals').where({
        goal_id: goal.goal_id,
        run_generation: job.generation,
        run_claim: job.claimId,
        desired_state: 'running',
    }).whereNull('result_state').whereNull('worktree_path').update({
        worktree_path: worktree.worktreePath,
        branch_name: worktree.branchName,
        attempt_heartbeat_at: db.fn.now(),
        updated_at: db.fn.now(),
    });
    if (saved !== 1) throw new Error('Goal worktree allocation lost its attempt claim');
    return worktree;
}

async function saveSessionAndTaskState(
    options: {
        job: GoalJobData;
        goal: GoalRow;
        sessionId: string;
        conversationId?: string;
        acknowledgeControls: boolean;
    },
): Promise<void> {
    const { job, goal, sessionId, conversationId, acknowledgeControls } = options;
    if (!await saveFencedGoalSession(job, sessionId, conversationId)) throw new Error('Goal session identity write was fenced');
    if (!await fencedGoalUpdate(job, {
        ...(acknowledgeControls ? { control_ack_generation: goal.control_generation } : {}),
    })) throw new Error('Goal control acknowledgement was fenced');
    const stateManager = getStateManager();
    const state = await stateManager.getTaskState(goal.current_task_id);
    const terminalStates = new Set<string>([TaskStates.CANCELLED, TaskStates.COMPLETED, TaskStates.FAILED]);
    if (!state || terminalStates.has(state.state)) return;
    const metadata = { sessionId, conversationId, requestedModel: goal.requested_model, executionMode: 'goal' };
    if (state.state === TaskStates.CLAUDE_EXECUTION) {
        await stateManager.updateHistoryMetadata(goal.current_task_id, TaskStates.CLAUDE_EXECUTION, metadata);
    } else {
        await stateManager.updateTaskState(goal.current_task_id, TaskStates.CLAUDE_EXECUTION, {
            reason: 'Native goal execution started',
            claudeResult: { success: false, sessionId, conversationId },
            historyMetadata: metadata,
        });
    }
}

async function initializeGoalTask(goal: GoalRow): Promise<void> {
    const [repoOwner, repoName] = goal.repository.split('/');
    const stateManager = getStateManager();
    let state = await stateManager.getTaskState(goal.current_task_id);
    if (!state) {
        state = await stateManager.createTaskState(goal.current_task_id, {
            number: 0, repoOwner, repoName, type: 'goal', modelName: goal.requested_model,
            agentAlias: goal.agent_alias, title: goal.title || goalTitleFallback(goal.objective), goalId: goal.goal_id,
        }, goal.goal_id);
    }
    await stateManager.updateTaskState(goal.current_task_id, TaskStates.PROCESSING, {
        ...(state.state === TaskStates.FAILED ? { isRetry: true } : {}),
        ...(goal.continue_requested ? { reopenTerminal: true } : {}),
        reason: goal.session_id ? 'Resuming native goal session' : 'Preparing native goal session',
        historyMetadata: { executionMode: 'goal', generation: goal.run_generation },
    });
}

async function saveProviderResult(
    job: GoalJobData,
    goal: GoalRow,
    result: AgentExecutionResult,
): Promise<{ finalPr?: { number: number; url: string } }> {
    const providerSessionId = result.sessionId ?? goal.session_id;
    if (providerSessionId
        && !await saveFencedGoalSession(job, providerSessionId, result.conversationId)) {
        throw new Error('Goal provider identity write was fenced');
    }
    const validated = await validateGoalArtifacts({
        context: { repository: goal.repository, branchName: goal.branch_name, baseBranch: goal.base_branch },
        existing: parseGoalArtifacts(goal.artifact_refs),
        output: `${result.rawOutput || ''}\n${result.logs || ''}\n${result.summary || ''}`,
    });
    const saved = await fencedGoalUpdate(job, {
        ...(result.providerModel ? { effective_model: result.providerModel } : {}),
        final_pr_number: validated.finalPr?.number ?? null,
        final_pr_url: validated.finalPr?.url ?? null,
        artifact_refs: JSON.stringify(validated.artifacts),
        artifact_stats: JSON.stringify(validated.stats),
        artifacts_checked_at: db.fn.now(),
        attempt_heartbeat_at: db.fn.now(),
    });
    if (!saved) throw new Error('Goal provider result write was fenced');
    return { finalPr: validated.finalPr };
}

export async function finalizeGoal(
    job: GoalJobData,
    resultState: 'completed' | 'failed',
    failureReason?: string,
): Promise<boolean> {
    const query = db('goals').where({
        goal_id: job.goalId,
        run_generation: job.generation,
        run_claim: job.claimId,
        desired_state: 'running',
    }).whereNull('result_state');
    const finalized = await query.update({
        result_state: resultState,
        failure_reason: failureReason ?? null,
        active_turn_id: null,
        completed_at: db.fn.now(),
        updated_at: db.fn.now(),
    }) === 1;
    // The single terminal write for a goal attempt, and fenced: publishing here
    // announces the completion exactly once, after it is durable, instead of
    // leaving the Goals console to poll for it.
    if (finalized) {
        await publishGoalActivity({
            goal_id: job.goalId,
            repository: `${job.repoOwner}/${job.repoName}`,
            desired_state: 'running',
            result_state: resultState,
            current_task_id: job.taskId,
        });
    }
    return finalized;
}

/**
 * A goal whose branch, checkout or PR cannot be prepared fails with the reason,
 * so it can be continued again. Failing here is deliberate: an attempt that
 * throws out of preparation stays claimed, and recovery would relaunch it.
 */
async function failGoalPreparation(data: GoalJobData, goal: GoalRow, reason: string): Promise<{ status: string; goalId?: string; reason?: string }> {
    logger.warn({ goalId: goal.goal_id, reason }, 'Goal attempt preparation failed');
    await fencedGoalUpdate(data, { continue_requested: false });
    if (!await finalizeGoal(data, 'failed', reason)) return { status: 'skipped', reason: 'goal_finalize_fence' };
    const task = await getStateManager().markTaskFailed(goal.current_task_id, new Error(reason));
    if (task.state === TaskStates.FAILED) await markGoalTaskReconciled(data, 'failed');
    return { status: 'failed', goalId: goal.goal_id };
}

async function markGoalTaskReconciled(job: GoalJobData, resultState: string): Promise<void> {
    await db('goals').where({
        goal_id: job.goalId,
        run_generation: job.generation,
        run_claim: job.claimId,
        result_state: resultState,
    }).whereNull('task_reconciled_at').update({ task_reconciled_at: db.fn.now(), updated_at: db.fn.now() });
}

async function recordGoalMetrics(goal: GoalRow, job: GoalJobData, result: AgentExecutionResult): Promise<void> {
    if (!await fencedGoal(job)) throw new Error('Goal metrics write was fenced');
    const [repoOwner, repoName] = goal.repository.split('/');
    await recordLLMMetrics({
        executionId: result.executionId, success: result.success, sessionId: result.sessionId, conversationId: result.conversationId,
        executionTime: result.executionTimeMs, model: result.modelUsed,
        conversationLog: result.conversationLog, tokenUsage: result.tokenUsage, error: result.error,
        computeUsage: result.computeUsage,
        ...(result.providerCostUsd !== undefined && { providerCostUsd: result.providerCostUsd }),
    }, { number: 0, repoOwner, repoName }, {
        jobType: 'issue', correlationId: goal.goal_id, taskId: goal.current_task_id, reasoningLevel: result.reasoningLevel,
    });
}

async function publishOrchestratedGoalVisualPreviews(
    goal: GoalRow,
    pullRequest: { number: number },
    worktreePath: string,
): Promise<void> {
    let prepared: Awaited<ReturnType<typeof prepareVisualPreviewEvidence>> | undefined;
    try {
        prepared = await prepareVisualPreviewEvidence({
            worktreePath,
            settings: await loadRepositoryVisualPreviewSettings(goal.repository),
            taskId: goal.goal_id,
        });
        const octokit = await getAuthenticatedOctokit();
        await publishGoalVisualPreviews(
            { ...goal, worktree_path: worktreePath },
            pullRequest,
            prepared,
            octokit,
        );
    } finally {
        await cleanupPreparedVisualPreviewEvidence(prepared);
    }
}

interface PreparedGoalAttempt {
    goal: GoalRow;
    agent: Agent;
    githubToken: string;
    worktree: GoalWorktree;
    pendingInput: { input_id: string; message: string; kind: string } | null;
    checkpointFeedback?: string;
    restorationInputIds?: string[];
}

type GoalPreparation = { ready: true; value: PreparedGoalAttempt }
    | { ready: false; result: { status: string; reason?: string } };

async function previousCheckpointFeedback(
    goal: GoalRow,
    pendingInput: PreparedGoalAttempt['pendingInput'],
): Promise<string | undefined> {
    if (!goal.session_id || pendingInput) return undefined;
    const checkpoint = await db('goal_checkpoints').where({
        goal_id: goal.goal_id,
        owner_id: goal.owner_id,
        requested_generation: goal.run_generation - 1,
    }).whereIn('state', ['completed', 'skipped', 'rejected'])
        .orderBy('created_at', 'desc').first('state', 'commit_sha', 'error') as {
            state?: string; commit_sha?: string | null; error?: string;
        } | undefined;
    if (checkpoint?.state === 'rejected' && checkpoint.error) {
        return `ProPR rejected your checkpoint declaration: ${checkpoint.error}. No checkpoint was committed. Correct the declaration and continue working toward the goal.`;
    }
    if (checkpoint?.state === 'completed' && checkpoint.commit_sha) {
        return `ProPR accepted and published your checkpoint as commit ${checkpoint.commit_sha}. Continue working toward the goal.`;
    }
    if (checkpoint?.state === 'skipped') {
        return 'ProPR accepted your checkpoint, but there were no matching changes to commit. Continue working toward the goal.';
    }
    return undefined;
}

/**
 * The checkpoint acknowledgement the attempt leads with. One a remote step
 * held because its provider never took it in comes first, ahead of any
 * operator input queued since; otherwise the previous attempt's checkpoint.
 */
async function attemptCheckpointFeedback(
    data: GoalJobData, goal: GoalRow, agent: Agent, pendingInput: PreparedGoalAttempt['pendingInput'],
): Promise<string | undefined> {
    const held = goal.pending_checkpoint_feedback || undefined;
    if (!held) return previousCheckpointFeedback(goal, pendingInput);
    // Docker steers it into its live session; only the remote protocols clear it on proof of receipt.
    if (!isBetaAgentRuntime(selectedAgentRuntimeName(agent.config))) await fencedGoalUpdate(data, { pending_checkpoint_feedback: null });
    return held;
}

type GoalCheckout = { ready: true; worktree: GoalWorktree }
    | { ready: false; result: { status: string; reason?: string } };

/** Brings a continued goal up to date and makes sure its checkout exists; unrecoverable checkouts fail the goal instead of the job. */
export async function prepareGoalCheckout(
    data: GoalJobData, claimed: GoalRow, token: string,
    operations = { prepareContinuedGoal, ensureGoalWorktree },
): Promise<GoalCheckout> {
    let continued: GoalRow;
    try {
        continued = await operations.prepareContinuedGoal(data, claimed);
    } catch (error) {
        return { ready: false, result: await failGoalPreparation(data, claimed, `Could not prepare the continued goal: ${(error as Error).message}`) };
    }
    try {
        return { ready: true, worktree: await operations.ensureGoalWorktree(continued, data, token) };
    } catch (error) {
        return { ready: false, result: await failGoalPreparation(data, continued, `Could not restore the goal checkout: ${(error as Error).message}`) };
    }
}

/** Restoration inputs take priority and stay pending until their transport acknowledges delivery. */
export async function prepareGoalAttemptInputs(goal: GoalRow): Promise<Pick<PreparedGoalAttempt, 'pendingInput' | 'restorationInputIds'>> {
    const notices = await db('goal_inputs').where({ goal_id: goal.goal_id, owner_id: goal.owner_id, state: 'pending', kind: 'restoration' })
        .orderBy('sequence', 'asc') as Array<{ input_id: string; message: string; kind: string }>;
    if (!notices.length) return { pendingInput: await firstPendingGoalInput(goal) };
    // Native transports acknowledge each input only after its message was accepted.
    // Leave user input in the FIFO queue, with its own acknowledgement identity.
    if (hasNativeGoalControl(goal.agent_type)) return { pendingInput: notices[0] };
    const userInput = await db('goal_inputs').where({ goal_id: goal.goal_id, owner_id: goal.owner_id, state: 'pending' })
        .whereNot({ kind: 'restoration' }).orderBy('sequence', 'asc').first('input_id', 'message', 'kind');
    const pendingInput = userInput ?? notices[0];
    return {
        pendingInput: { ...pendingInput, message: [...notices.map(notice => notice.message), userInput?.message].filter(Boolean).join('\n\n') },
        restorationInputIds: notices.filter(notice => notice.input_id !== pendingInput.input_id).map(notice => notice.input_id),
    };
}

async function prepareClaimedGoalAttempt(data: GoalJobData, claimed: GoalRow): Promise<GoalPreparation> {
    await initializeGoalTask(claimed);

    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();
    const agent = registry.getAgentById(claimed.agent_id) || registry.getAgentByAlias(claimed.agent_alias);
    if (!agent?.goalCapable) throw new Error(`Agent ${claimed.agent_alias} has no goal-session execution path`);
    const capability = (await registry.getGoalCapabilities()).find(item => item.agentId === agent.config.id);
    if (!capability?.goalCapable) throw new Error(capability?.reason || `Pinned ${claimed.agent_alias} runtime has no proven goal-session transport`);

    const octokit = await getAuthenticatedOctokit();
    const githubToken = await octokit.auth({ type: 'installation' }) as { token: string };
    const checkout = await prepareGoalCheckout(data, claimed, githubToken.token);
    if (!checkout.ready) return checkout;
    const { worktree } = checkout;
    let boundaryGoal = await fencedGoal(data);
    if (!boundaryGoal) return { ready: false, result: { status: 'skipped', reason: 'goal_boundary_fence' } };
    if (boundaryGoal.desired_state === 'paused') {
        await fencedGoalUpdate(data, { pause_confirmed_at: db.fn.now(), active_turn_id: null });
        const confirmed = await fencedGoal(data);
        if (confirmed?.resume_requested) await enqueueNextGoalAttempt({ ...confirmed, pause_confirmed_at: new Date().toISOString() }, data);
        return { ready: false, result: { status: 'paused' } };
    }
    if (boundaryGoal.desired_state !== 'running') return { ready: false, result: { status: 'skipped', reason: 'goal_boundary_fence' } };
    if (boundaryGoal.launch_strategy === 'direct' && !boundaryGoal.final_pr_url) {
        // The goal's fixed bootstrap key may already hold the PR a continued
        // goal lost, so its new draft PR is published under a fresh checkpoint.
        await publishDirectGoalCheckpoint(data, {
            kind: 'bootstrap',
            ...(boundaryGoal.continue_requested ? { checkpointId: await continuedGoalBootstrapId(boundaryGoal) } : {}),
        });
        boundaryGoal = await fencedGoal(data);
        if (!boundaryGoal) return { ready: false, result: { status: 'skipped', reason: 'goal_bootstrap_fence' } };
    }
    const { pendingInput, restorationInputIds } = await prepareGoalAttemptInputs(boundaryGoal);
    const checkpointFeedback = await attemptCheckpointFeedback(data, boundaryGoal, agent, pendingInput);
    return {
        ready: true,
        value: { goal: boundaryGoal, agent, githubToken: githubToken.token, worktree, pendingInput, checkpointFeedback, restorationInputIds },
    };
}

async function runPreparedGoal(data: GoalJobData, prepared: PreparedGoalAttempt): Promise<AgentExecutionResult> {
    const { goal, agent, githubToken, worktree, pendingInput, checkpointFeedback } = prepared;
    const freshSession = !goal.session_id;
    // Native goal providers (Codex, Claude) steer the durable delivery context
    // into the live session themselves. Whole-session providers have no steer
    // capability, so their first invocation must carry the context inside the
    // initial prompt to govern from the start.
    const liveControl = hasNativeGoalControl(goal.agent_type);
    const initialContextInput = freshSession && !liveControl && pendingInput?.kind === 'context'
        ? pendingInput
        : null;
    const prompt = freshSession
        ? initialContextInput
            ? `${goal.initial_prompt}\n\n${initialContextInput.message}`
            : goal.initial_prompt
        : pendingInput?.message
            ?? checkpointFeedback
            ?? GOAL_CONTINUE_INPUT;
    const control = createGoalExecutionControl(data);
    const executionController = new AbortController();
    // An orchestrating goal waits for the tasks it starts: its session is their
    // admission parent, so they never wait for the slot it holds (#3480).
    const parentNonce = goal.launch_strategy === 'orchestrate' ? createGoalParentNonce(goal.goal_id) : undefined;
    const asParent = <T>(operation: () => Promise<T>): Promise<T> => parentNonce
        ? runAsAgentAdmissionParent(goalParentScope(parentNonce), operation)
        : operation();
    return runWithExecutionAbortSignal(
        executionController.signal,
        // Goals follow the instance network policy; the repository workflow file is not read for goals.
        () => runWithNetworkPolicy({ taskId: goal.current_task_id, correlatedLogger: logger }, () => asParent(() => agent.executeTask({
            worktreePath: worktree.worktreePath,
            issueRef: { number: 0, repoOwner: data.repoOwner, repoName: data.repoName },
            prompt,
            model: goal.requested_model,
            githubToken,
            branchName: worktree.branchName,
            taskId: goal.current_task_id,
            executionMode: 'goal',
            nativeGoalObjective: goal.initial_prompt,
            goalId: goal.goal_id,
            resumeSessionId: goal.session_id ?? undefined,
            resumeConversationId: goal.conversation_id ?? undefined,
            initialControlInputId: liveControl ? pendingInput?.input_id : undefined,
            initialControlInputMessage: liveControl ? pendingInput?.message : undefined,
            initialGoalFeedback: liveControl ? checkpointFeedback : undefined,
            continueTerminalGoal: Boolean(goal.continue_requested),
            goalControl: control,
            environment: buildGoalPolicyEnvironment(goal.launch_strategy, parentNonce),
            onGoalRearmed: async () => {
                if (goal.continue_requested && !await fencedGoalUpdate(data, { continue_requested: false })) {
                    throw new Error('Continued goal re-arm lost its attempt claim');
                }
            },
            onSessionId: async (sessionId, conversationId) => {
                await saveSessionAndTaskState({
                    job: data, goal, sessionId, conversationId,
                    acknowledgeControls: !pendingInput,
                });
                if (pendingInput && pendingInput.kind !== 'restoration' && !liveControl && (!freshSession || initialContextInput)) {
                    await control.markInputDelivered(pendingInput.input_id, `session:${sessionId}`);
                }
                if (freshSession && !liveControl) {
                    const boundary = await control.load();
                    if (boundary.desiredState !== 'running') {
                        executionController.abort(new Error('Goal stopped after its whole-session identity was persisted'));
                    } else if (boundary.pendingInputs.length > 0) {
                        const paused = await db('goals').where({
                            goal_id: data.goalId, current_task_id: data.taskId,
                            run_generation: data.generation, run_claim: data.claimId,
                            desired_state: 'running',
                        }).whereNull('result_state').update({
                            desired_state: 'paused', paused_at: db.fn.now(), pause_confirmed_at: null,
                            resume_requested: true, attempt_heartbeat_at: db.fn.now(),
                            updated_at: db.fn.now(),
                        });
                        if (paused === 1 || (await control.load()).desiredState !== 'running') {
                            executionController.abort(new Error('Goal correction queued for whole-session resume'));
                        }
                    }
                }
            },
            onContainerId: createContainerIdCallback(
                goal.current_task_id, getStateManager(), logger as never, worktree.worktreePath,
            ),
        }))),
        goalAttemptLabel(data.generation, data.claimId),
    );
}

export async function executePreparedGoal(data: GoalJobData, prepared: PreparedGoalAttempt): Promise<AgentExecutionResult> {
    try {
        return await runPreparedGoal(data, prepared);
    } finally {
        // The provider process is gone, so no question or approval it raised is still waiting.
        await closeAttemptBlockers(data).catch(error => logger.warn(
            { goalId: data.goalId, error: (error as Error).message }, 'Could not close goal attempt blockers'));
    }
}

export async function acknowledgeWholeSessionInput(
    data: GoalJobData, prepared: PreparedGoalAttempt, result: AgentExecutionResult,
): Promise<void> {
    const { pendingInput, goal } = prepared;
    if (!pendingInput || hasNativeGoalControl(goal.agent_type) || !goal.session_id) return;
    // The step never reached the provider, or its session (which would hold the
    // input) was not saved: the input stays pending.
    if (result.goalStepNotStarted || result.goalSessionUnusable) return;
    // A saved/resumed session ID alone does not prove that the prompt was sent.
    // Keep restoration obligations on startup/transport failure; native providers
    // instead acknowledge each message through goalControl.markInputDelivered.
    const deliveredIds = [
        ...(pendingInput.kind !== 'restoration' || result.success ? [pendingInput.input_id] : []),
        ...(result.success ? prepared.restorationInputIds ?? [] : []),
    ];
    if (!deliveredIds.length) return;
    await db.transaction(async trx => {
        const owned = await trx('goals').where({
            goal_id: data.goalId,
            current_task_id: data.taskId,
            run_generation: data.generation,
            run_claim: data.claimId,
        }).whereNull('result_state').forUpdate().first('owner_id');
        if (!owned) throw new Error('Goal input acknowledgement was fenced');
        for (const inputId of deliveredIds) {
            const changed = await trx('goal_inputs').where({
                input_id: inputId,
                goal_id: goal.goal_id,
                owner_id: owned.owner_id,
                state: 'pending',
            }).update({
                state: 'delivered',
                delivered_generation: data.generation,
                delivered_claim: data.claimId,
                delivered_at: trx.fn.now(),
            });
            if (changed !== 1) {
                const delivered = await trx('goal_inputs').where({
                    input_id: inputId,
                    goal_id: goal.goal_id,
                    owner_id: owned.owner_id,
                    state: 'delivered',
                    delivered_generation: data.generation,
                    delivered_claim: data.claimId,
                }).first('input_id');
                if (!delivered) throw new Error('Goal input was already delivered or superseded');
            }
        }
        await trx('goals').where({
            goal_id: data.goalId,
            run_generation: data.generation,
            run_claim: data.claimId,
        }).whereNull('result_state').update({
            control_ack_generation: trx.raw('control_generation'),
            updated_at: trx.fn.now(),
        });
    });
}

async function withAttemptHeartbeat<T>(data: GoalJobData, operation: () => Promise<T>): Promise<T> {
    let heartbeat = Promise.resolve();
    const update = (): void => {
        heartbeat = heartbeat.then(() => fencedGoalUpdate(data, { attempt_heartbeat_at: db.fn.now() })).then(() => undefined);
    };
    const timer = setInterval(update, 30_000);
    try {
        return await operation();
    } finally {
        clearInterval(timer);
        await heartbeat;
    }
}

type GoalTaskStateUpdater = Pick<ReturnType<typeof getStateManager>, 'updateTaskState' | 'markTaskCancelled'>;

export async function handleStoppedGoal(
    data: GoalJobData,
    goal: GoalRow,
    latest: GoalRow | null,
    options: { stepNotStarted?: boolean; stateManager?: GoalTaskStateUpdater; enqueue?: typeof enqueueNextGoalAttempt } = {},
): Promise<{ status: string } | null> {
    if (!latest) return { status: 'skipped' };
    if (latest.desired_state === 'cancelled') {
        const task = await (options.stateManager ?? getStateManager()).markTaskCancelled(goal.current_task_id, 'user');
        if (task.state !== TaskStates.CANCELLED) throw new Error('Goal cancellation could not reconcile its backing task');
        const cancelled = await fencedGoalUpdate(data, {
            result_state: 'cancelled',
            active_turn_id: null,
            completed_at: db.fn.now(),
            task_reconciled_at: db.fn.now(),
        });
        // Normally silent: whoever requested the cancellation already announced
        // it, and finalizing it changes nothing a consumer can act on. Routed
        // through the transition rule anyway so a goal that somehow reaches this
        // write without having been announced is still reported once.
        if (cancelled) {
            await publishGoalTransition({
                previous: latest,
                next: { ...latest, result_state: 'cancelled' },
            });
        }
        return { status: 'cancelled' };
    }
    if (latest.desired_state !== 'paused') return null;
    // A step stopped before its agent started never reaches the point where a
    // started step acknowledges controls. The pause itself was acted on: settle
    // it, unless an input or model change still waits for the resumed step,
    // which acknowledges it when it starts with it.
    const settlesPause = options.stepNotStarted && !latest.resume_requested && !await firstPendingGoalInput(latest);
    await fencedGoalUpdate(data, {
        pause_confirmed_at: db.fn.now(), active_turn_id: null,
        ...(settlesPause ? { control_ack_generation: latest.control_generation } : {}),
    });
    await (options.stateManager ?? getStateManager()).updateTaskState(goal.current_task_id, TaskStates.PROCESSING, {
        reason: 'Goal paused at a provider turn boundary', historyMetadata: { paused: true },
    });
    if (latest.resume_requested) {
        await (options.enqueue ?? enqueueNextGoalAttempt)({ ...latest, pause_confirmed_at: new Date().toISOString() }, data);
    }
    return { status: 'paused' };
}

// eslint-disable-next-line max-params -- inject enqueue to verify retry decisions without queue side effects
export async function scheduleFurtherWork(
    data: GoalJobData,
    latest: GoalRow,
    result: AgentExecutionResult,
    checkpointPublished = false,
    enqueue: typeof enqueueNextGoalAttempt = enqueueNextGoalAttempt,
): Promise<{ status: string } | null> {
    // A remote step stopped for a model change the goal kept running through:
    // its session is saved, and the next attempt resumes it with the new model.
    if (result.goalModelChanged) {
        await enqueue(latest, data);
        return { status: 'continuing' };
    }
    const recoverable = !result.success && isRecoverableInterruption(result)
        && Boolean(latest.session_id) && Boolean(latest.worktree_path);
    // Keep restoration warnings and unacknowledged remote inputs pending for
    // Continue, without retrying a permanent error on the very same inputs.
    // A newer operator request can still start another attempt.
    const pending = result.success || recoverable
        ? await firstPendingGoalInput(latest)
        : await db('goal_inputs').where({ goal_id: latest.goal_id, owner_id: latest.owner_id, state: 'pending' })
            .whereNot({ kind: 'restoration' })
            .whereNotIn('input_id', result.goalAttemptedInputIds ?? []).first('input_id');
    if (pending) {
        await enqueue(latest, data);
        return { status: 'continuing' };
    }
    if (checkpointPublished) {
        await enqueue(latest, data);
        return { status: 'continuing' };
    }
    if (!recoverable) return null;
    await enqueue(latest, data, true);
    return { status: 'recovering' };
}

// eslint-disable-next-line complexity -- preserve the ordered post-execution fences and terminal reconciliation
async function handleGoalResult(
    data: GoalJobData,
    prepared: PreparedGoalAttempt,
    result: AgentExecutionResult,
    operations: GoalResultOperations = defaultGoalResultOperations,
) {
    const { goal, worktree } = prepared;
    const postExecution = await operations.loadGoal(goal.goal_id);
    if (!postExecution
        || postExecution.run_generation !== data.generation
        || postExecution.run_claim !== data.claimId
        || postExecution.result_state === 'cancelled') {
        return { status: postExecution?.result_state === 'cancelled' ? 'cancelled' : 'skipped', reason: 'goal_post_execution_fence' };
    }
    await operations.acknowledgeInput(data, prepared, result);
    await operations.recordMetrics(goal, data, result);
    if (result.goalSessionUnusable) {
        // Resuming would continue the previous step's saved session: fail clearly
        // instead, whether the step ended by itself or was stopped for a pause,
        // input or model change. A cancellation still ends as cancelled.
        const current = await operations.fencedGoal(data);
        if (current?.desired_state === 'cancelled') return await operations.handleStopped(data, goal, current) ?? { status: 'cancelled' };
        return failGoalAttempt(data, goal, (result.error && agentFailureLine(result.error)) || 'The goal step did not return a usable provider session', operations);
    }
    const boundary = await operations.fencedGoal(data);
    const declaration = result.success && goal.launch_strategy === 'direct' && !hasNativeGoalControl(goal.agent_type)
        ? parseGoalCheckpointDeclaration(result.summary)
        : null;
    if (boundary?.launch_strategy === 'direct' && boundary.desired_state !== 'cancelled' && declaration) {
        if ('rejected' in declaration) {
            await operations.rejectCheckpoint(data, {
                kind: 'agent', error: declaration.error, commitMessage: declaration.message,
                include: declaration.include, exclude: declaration.exclude, summary: declaration.summary,
            });
        } else {
            await operations.publishCheckpoint(data, {
                kind: 'agent', commitMessage: declaration.message,
                include: declaration.include, exclude: declaration.exclude, summary: declaration.summary,
            });
        }
    }
    const stopOptions = { stepNotStarted: Boolean(result.goalStepNotStarted) };
    const boundaryStop = await operations.handleStopped(data, goal, boundary, stopOptions);
    if (boundaryStop) return boundaryStop;
    let artifacts = await operations.saveProviderResult(data, { ...goal, branch_name: worktree.branchName }, result);
    if (goal.launch_strategy !== 'direct' && artifacts.finalPr) {
        await operations.publishVisualPreviews(goal, artifacts.finalPr, worktree.worktreePath);
    }
    const latest = await operations.fencedGoal(data);
    const stopped = await operations.handleStopped(data, goal, latest, stopOptions);
    if (stopped) return stopped;
    if (result.goalStepNotStarted && latest && !controlRequestedSince(goal, latest)) {
        return operations.pauseStalledStep(data, goal, latest);
    }
    const furtherWork = await operations.scheduleFurtherWork(data, latest!, result, Boolean(declaration));
    if (furtherWork) return furtherWork;
    if (goal.launch_strategy === 'direct') {
        await operations.publishCheckpoint(data, { kind: 'final' });
        const checkpointedGoal = await operations.fencedGoal(data);
        if (!checkpointedGoal) return { status: 'skipped', reason: 'goal_final_checkpoint_fence' };
        artifacts = await operations.saveProviderResult(
            data,
            { ...checkpointedGoal, branch_name: worktree.branchName },
            result,
        );
    }

    const missingFinalPr = result.success && !artifacts.finalPr;
    const failure = missingFinalPr
        ? 'Provider completed without the required open draft PR for the saved goal branch and expected base'
        : (result.error && agentFailureLine(result.error)) || 'Native goal execution failed';
    const resultState = result.success && !missingFinalPr ? 'completed' : 'failed';
    const completed = await operations.finalizeGoal(data, resultState, resultState === 'failed' ? failure : undefined);
    if (!completed) return { status: 'skipped', reason: 'goal_finalize_fence' };
    if (result.success && artifacts.finalPr) {
        await operations.updatePullRequestDescription({ ...goal, workspacePath: worktree.worktreePath }, artifacts.finalPr.number, result);
        await operations.labelPullRequest(goal.repository, artifacts.finalPr.number);
        const task = await operations.stateManager().markTaskCompleted(goal.current_task_id, {
            prNumber: artifacts.finalPr.number, prUrl: artifacts.finalPr.url,
            notificationRecap: buildWorkNotificationRecap(goalNotificationSummary(result), {
                filesChanged: new Set(result.modifiedFiles).size,
                createdPullRequest: true,
            }),
        });
        if (task.state !== TaskStates.COMPLETED) throw new Error('Completed goal could not reconcile its backing task');
        await operations.markTaskReconciled(data, resultState);
        return { status: 'complete', goalId: goal.goal_id };
    }
    return failGoalTask(data, goal, failure, operations);
}

/** Whether a pause, input or model change was requested after the attempt was prepared. */
function controlRequestedSince(prepared: GoalRow, latest: GoalRow): boolean {
    return Number(latest.control_generation || 0) > Number(prepared.control_generation || 0);
}

const STALLED_STEP_REASON = 'The goal step was stopped before its agent started, but no pause, input or model change was requested since the previous step. '
    + 'The goal was paused instead of starting the same step again; resume it to retry.';

/**
 * A step stopped before its agent started is requeued only for the control
 * request that stopped it. Without a new one, the stop came from a request
 * the previous step already acted on, and every requeued step would stop the
 * same way: pause the goal for the operator instead of looping. Pending
 * inputs stay pending for the resume.
 */
export async function pauseStalledGoalStep(
    data: GoalJobData,
    goal: GoalRow,
    latest: GoalRow,
    options: { stateManager?: GoalTaskStateUpdater; enqueue?: typeof enqueueNextGoalAttempt } = {},
): Promise<{ status: string; reason?: string }> {
    const stateManager = options.stateManager ?? getStateManager();
    const enqueue = options.enqueue ?? enqueueNextGoalAttempt;
    let read = latest;
    // Each lost race means an operator request landed after the read; a
    // bounded retry covers a request that only moved the goal back to running.
    for (let attempt = 0; attempt < 3; attempt += 1) {
        if (controlRequestedSince(goal, read) || read.desired_state !== 'running') {
            return await settleRequestAfterStalledStep(data, goal, read, stateManager, enqueue);
        }
        logger.warn({ goalId: goal.goal_id, taskId: goal.current_task_id }, STALLED_STEP_REASON);
        // Fenced on the state that was read: a Cancel, pause, input or model
        // change saved since keeps the same claim, and must not be overwritten.
        const paused = await fencedGoalUpdate(data, {
            desired_state: 'paused', paused_at: db.fn.now(), pause_confirmed_at: db.fn.now(),
            resume_requested: false, active_turn_id: null,
        }, { desired_state: read.desired_state, control_generation: read.control_generation });
        if (paused) {
            await stateManager.updateTaskState(goal.current_task_id, TaskStates.PROCESSING, {
                reason: STALLED_STEP_REASON, historyMetadata: { paused: true },
            });
            return { status: 'paused', reason: 'goal_step_not_started_without_control' };
        }
        const current = await fencedGoal(data);
        if (!current) return { status: 'skipped', reason: 'goal_stalled_step_fence' };
        read = current;
    }
    return { status: 'skipped', reason: 'goal_stalled_step_fence' };
}

/** Acts on the operator request that won the race with the stalled-step pause. */
// eslint-disable-next-line max-params -- injected task state and queue keep the race testable
async function settleRequestAfterStalledStep(
    data: GoalJobData,
    goal: GoalRow,
    current: GoalRow,
    stateManager: GoalTaskStateUpdater,
    enqueue: typeof enqueueNextGoalAttempt,
): Promise<{ status: string; reason?: string }> {
    // Cancel finalizes; a pause settles, and requeues for a queued resume or model change.
    const stopped = await handleStoppedGoal(data, goal, current, { stepNotStarted: true, stateManager, enqueue });
    if (stopped) return stopped;
    // Still running with a new input: the next step carries it.
    await enqueue(current, data);
    return { status: 'continuing' };
}

async function failGoalAttempt(data: GoalJobData, goal: GoalRow, failure: string, operations: GoalResultOperations) {
    const failed = await operations.finalizeGoal(data, 'failed', failure);
    if (!failed) return { status: 'skipped', reason: 'goal_finalize_fence' };
    return failGoalTask(data, goal, failure, operations);
}

async function failGoalTask(data: GoalJobData, goal: GoalRow, failure: string, operations: GoalResultOperations) {
    const task = await operations.stateManager().markTaskFailed(goal.current_task_id, new Error(failure));
    if (task.state !== TaskStates.FAILED) throw new Error('Failed goal could not reconcile its backing task');
    await operations.markTaskReconciled(data, 'failed');
    return { status: 'failed', goalId: goal.goal_id };
}

interface GoalResultOperations {
    loadGoal(goalId: string): Promise<GoalRow | null>;
    fencedGoal: typeof fencedGoal;
    acknowledgeInput: typeof acknowledgeWholeSessionInput;
    recordMetrics: typeof recordGoalMetrics;
    handleStopped: typeof handleStoppedGoal;
    pauseStalledStep: typeof pauseStalledGoalStep;
    saveProviderResult: typeof saveProviderResult;
    scheduleFurtherWork: typeof scheduleFurtherWork;
    publishCheckpoint: typeof publishDirectGoalCheckpoint;
    rejectCheckpoint: typeof rejectDirectGoalCheckpoint;
    publishVisualPreviews: typeof publishOrchestratedGoalVisualPreviews;
    finalizeGoal: typeof finalizeGoal;
    updatePullRequestDescription: typeof updateCompletedGoalPullRequest;
    labelPullRequest: typeof labelCompletedGoalPullRequest;
    markTaskReconciled: typeof markGoalTaskReconciled;
    stateManager(): Pick<ReturnType<typeof getStateManager>, 'markTaskCompleted' | 'markTaskFailed'>;
}

const defaultGoalResultOperations: GoalResultOperations = {
    loadGoal: async goalId => await db<GoalRow>('goals').where({ goal_id: goalId }).first() ?? null,
    fencedGoal,
    acknowledgeInput: acknowledgeWholeSessionInput,
    recordMetrics: recordGoalMetrics,
    handleStopped: handleStoppedGoal,
    pauseStalledStep: pauseStalledGoalStep,
    saveProviderResult,
    scheduleFurtherWork,
    publishCheckpoint: publishDirectGoalCheckpoint,
    rejectCheckpoint: rejectDirectGoalCheckpoint,
    publishVisualPreviews: publishOrchestratedGoalVisualPreviews,
    finalizeGoal,
    updatePullRequestDescription: updateCompletedGoalPullRequest,
    labelPullRequest: labelCompletedGoalPullRequest,
    markTaskReconciled: markGoalTaskReconciled,
    stateManager: getStateManager,
};

export interface GoalJobProcessorDependencies {
    /** The goal's direct agent must have capacity before the claim; throws AgentCapacityError when full. */
    checkAgentCapacity?: (job: Job<GoalJobData>) => Promise<void>;
    claim: typeof claimGoalAttempt;
    withHeartbeat: typeof withAttemptHeartbeat;
    prepare: typeof prepareClaimedGoalAttempt;
    execute: typeof executePreparedGoal;
    result: GoalResultOperations;
}

const defaultGoalJobProcessorDependencies: GoalJobProcessorDependencies = {
    checkAgentCapacity: checkGoalAgentCapacity,
    claim: claimGoalAttempt,
    withHeartbeat: withAttemptHeartbeat,
    prepare: prepareClaimedGoalAttempt,
    execute: executePreparedGoal,
    result: defaultGoalResultOperations,
};

export async function processGoalJob(
    job: Job<GoalJobData>,
    dependencies: GoalJobProcessorDependencies = defaultGoalJobProcessorDependencies,
) {
    // A saturated agent delays this same job before it claims the attempt.
    return deferCapacityJob(job, async () => {
        await dependencies.checkAgentCapacity?.(job);
        const claimed = await dependencies.claim(job.data);
        if (!claimed) return { status: 'skipped', reason: 'goal_claim_fence' };
        return dependencies.withHeartbeat(job.data, async () => {
            const preparation = await dependencies.prepare(job.data, claimed);
            if (!preparation.ready) return preparation.result;
            const result = await dependencies.execute(job.data, preparation.value);
            return handleGoalResult(job.data, preparation.value, result, dependencies.result);
        });
    });
}
