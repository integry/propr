import { runWithNetworkPolicy } from './networkEgress.js';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import type { AutomationRunState } from '@propr/shared';
import {
    enqueueAgentRunActionOrFail,
    getAgentRunById,
    getAuthenticatedOctokit,
    getStateManager,
    logger,
    storeAgentRunReport, storeUnclassifiedAgentRunReport,
    transitionAgentRun,
    UsageLimitError,
    validateAgentDefinitionRuntime,
    TaskStates,
    type AgentRunJobData,
    type IssueRef,
    type JobResult,
    type StoredAgentDefinition,
    type StoredAgentRun,
    type WorkerStateManager,
} from '@propr/core';
import { agentRunExecutionUpdate, agentTaskOptions, launchCarriesExtensions } from './agentRuns/agentTaskOptions.js';
import { advanceAfterReport } from './agentRuns/autonomy.js';
import { buildAgentReportPrompt } from './agentRuns/reportPrompt.js';
import { asAgentRunAdmissionParent, mcpGrantRuntimeOptions, requestAgentRunMcpGrant, revokeAgentRunMcpGrant, revokeGrantQuietly, type IssuedAgentRunMcpGrant } from './agentRuns/mcpGrantClient.js';
import { AgentRunPersistenceError, AgentRunReportError, AgentRunSettlementError, reportFromResult } from './agentRuns/runErrors.js';
import { defaultReportNoveltyLookups, storeReportWithNovelty, type ReportNoveltyStore } from './agentRuns/reportNovelty.js';
import { evaluateUnproductiveStreakQuietly } from './agentRuns/unproductiveStreak.js';
import { definitionReadsRepositories, prepareAgentRunWorkspace, splitRepository, type AgentRunWorkspace, type PrepareAgentRunWorkspace } from './agentRuns/workspace.js';
import type { GitHubToken } from './githubTypes.js';
import { agentReportRecap } from './agentRuns/reportRecap.js';
import { defaultRunCostCapDeps, withRunCostCap, writeTimelineEvent } from './runCostCap.js';
import { deferOnCapacityRefusal as deferCapacityJob } from './capacityDeferral.js';
import { runWithJobAgentCapacity } from './agentCapacityDeferral.js';
import { checkAgentRunCapacity, checkAgentRunCapacityBeforeClaim, type AgentRunCapacityCheck } from './agentRuns/capacity.js';
import { defaultResolveAgent, executeAgentRunTask, resolveAgentRunPreflight, type ResolvedAgentRunAgent } from './agentRuns/resolveAgent.js';

/**
 * Report-run executor for ProPR Agents.
 *
 * Turns a queued `agent_runs` row into an ordinary isolated task run (visible
 * in the Tasks UI, cancellable with `stopTaskExecution`) and stores the
 * agent's free-form report. Nothing is committed or pushed: the worktree
 * branch exists only so the shared worktree helpers can be reused.
 */

export { AgentRunPersistenceError, AgentRunSettlementError } from './agentRuns/runErrors.js';
export { agentReportRecap } from './agentRuns/reportRecap.js';
export { agentRunToolPolicy, type AgentRunMcpGrant, type AgentRunPhase } from './agentRuns/toolPolicy.js';

export const AGENT_RUN_USAGE_LIMIT_REASON = 'provider usage limit reached; trigger again later';
export const AGENT_RUN_ABANDONED_REASON = 'The worker running this report stopped before it finished; trigger the agent again';

export type { ResolvedAgentRunAgent } from './agentRuns/resolveAgent.js';

/** The run and report task one delivery is working on. */
interface RunContext { runId: string; taskId: string; stateManager: AgentRunStateManager; log: Logger }

export type AgentRunStateManager = Pick<WorkerStateManager, 'createTaskStateIfAbsent' | 'getTaskState' | 'updateTaskState' | 'markTaskCompleted' | 'markTaskFailed' | 'markTaskCancelled'>;

/** `listPreviousReports` is the prompt history; novelty also reads `listLatestReports` and stores through `storeReport`. */
export interface AgentRunProcessorDeps extends ReportNoveltyStore {
    getRun: (runId: string) => Promise<StoredAgentRun | undefined>;
    transitionRun: typeof transitionAgentRun;
    validateDefinition: (definition: StoredAgentDefinition) => Promise<string | null>;
    stateManager: () => AgentRunStateManager;
    /** Installation token and octokit used for cloning; read-only scoped inside agent containers. */
    getGitHubAccess: () => Promise<{ token: string; octokit: unknown }>;
    prepareWorkspace: PrepareAgentRunWorkspace;
    resolveAgent: (definition: StoredAgentDefinition, log: Logger) => Promise<ResolvedAgentRunAgent>;
    buildPrompt: typeof buildAgentReportPrompt;
    /** Runs the agent inside the instance spend cap (`default_max_cost_usd`). */
    withCostCap: <T>(target: { taskId: string; repoOwner: string; repoName: string; modelName?: string; logger: Logger }, operation: () => Promise<T>) => Promise<T>;
    /** Whether this launch may receive extension library items, so it runs under the network-policy scope they need. */
    extensionsApply?: (...args: Parameters<typeof launchCarriesExtensions>) => boolean | Promise<boolean>;
    advanceAfterReport: (run: StoredAgentRun) => Promise<StoredAgentRun | null>;
    /**
     * Enqueues the action phase again for a run an interrupted attempt moved to
     * `acting`; the deterministic job id makes a repeated enqueue a no-op.
     */
    resumeActing: (run: StoredAgentRun) => Promise<StoredAgentRun>;
    /** Run-scoped ProPR MCP grant for the agent container, revoked when the phase ends. */
    mcpGrants: { request: typeof requestAgentRunMcpGrant; revoke: typeof revokeAgentRunMcpGrant };
    /** The direct agent's per-agent ceiling, checked before the claim; throws AgentCapacityError when full. */
    checkAgentCapacity: AgentRunCapacityCheck;
    /** Unproductive-streak check once a run's flags are final; never throws. */
    evaluateStreak: (run: StoredAgentRun | null) => Promise<void>;
}

export const defaultAgentRunProcessorDeps: AgentRunProcessorDeps = {
    getRun: runId => getAgentRunById(runId),
    transitionRun: transitionAgentRun,
    validateDefinition: definition => validateAgentDefinitionRuntime(definition),
    ...defaultReportNoveltyLookups,
    storeReport: storeAgentRunReport, storeUnclassifiedReport: storeUnclassifiedAgentRunReport,
    stateManager: () => getStateManager(),
    getGitHubAccess: async () => {
        const octokit = await getAuthenticatedOctokit();
        const token = await octokit.auth({ type: 'installation' }) as GitHubToken;
        return { token: token.token, octokit };
    },
    prepareWorkspace: prepareAgentRunWorkspace,
    resolveAgent: defaultResolveAgent,
    buildPrompt: buildAgentReportPrompt,
    // A report run has no issue or pull request to comment on, so a spend-cap
    // stop is recorded on the task timeline only.
    withCostCap: (target, operation) => withRunCostCap(
        { ...target, number: 0, kind: 'issue' },
        () => operation(),
        { ...defaultRunCostCapDeps, recordExceeded: (capTarget, snapshot) => writeTimelineEvent(capTarget, snapshot) },
    ),
    advanceAfterReport: run => advanceAfterReport(run),
    resumeActing: run => enqueueAgentRunActionOrFail(run),
    mcpGrants: { request: requestAgentRunMcpGrant, revoke: revokeAgentRunMcpGrant },
    checkAgentCapacity: checkAgentRunCapacity,
    evaluateStreak: run => evaluateUnproductiveStreakQuietly(run),
};

export function agentRunReportTaskId(runId: string): string {
    return `agent-run-${runId}-report`;
}

export function agentRunIssueRef(definition: StoredAgentDefinition): IssueRef {
    const primary = definition.repositories[0];
    const { owner, repo } = primary ? splitRepository(primary) : { owner: '', repo: '' };
    return {
        number: 0,
        repoOwner: owner,
        repoName: repo,
        type: 'agent-run',
        title: definition.name,
        subtitle: 'Report run',
    };
}


const UNREADABLE_DEFINITION_REASON = 'The agent definition snapshot is unreadable';
/** States in which the report phase is over and its task is complete. */
const REPORTED_RUN_STATES = new Set<AutomationRunState>(['report_ready', 'awaiting_approval', 'acting', 'completed']);
const TERMINAL_TASK_STATES = new Set<string>([TaskStates.COMPLETED, TaskStates.FAILED, TaskStates.CANCELLED]);

function hasReportedRunState(run: StoredAgentRun | null): boolean {
    return run !== null && REPORTED_RUN_STATES.has(run.state);
}

export function createAgentRunProcessor(overrides: Partial<AgentRunProcessorDeps> = {}) {
    const deps: AgentRunProcessorDeps = { ...defaultAgentRunProcessorDeps, ...overrides };

    /** Run ids this process is executing; a redelivery of one of them competes with a live attempt. */
    const activeRuns = new Set<string>();

    /**
     * Returns false when the run had already left `from` (another writer got
     * there first). Throws `AgentRunPersistenceError` when the transition
     * itself could not be stored.
     */
    async function failRun(runId: string, from: AutomationRunState[], reason: string, log: Logger): Promise<boolean> {
        let failed: StoredAgentRun | null;
        try {
            failed = await deps.transitionRun(runId, from, 'failed', { failureReason: reason });
        } catch (error) {
            log.error({ runId, err: error }, 'Could not mark agent run failed');
            throw new AgentRunPersistenceError(runId, error);
        }
        if (!failed) log.info({ runId }, 'Agent run left its state before it could be marked failed');
        return failed !== null;
    }

    /**
     * Ends the task to match a run whose terminal state another writer set
     * (cancel endpoint, abandoned-run recovery). A task the cancel endpoint
     * already stopped stays as it is: terminal task states are never replaced.
     * Errors propagate as `AgentRunSettlementError` so the delivery is retried,
     * and the redelivery reconciles the task from the run.
     */
    async function settleTaskWithRun({ runId, taskId, stateManager, log }: RunContext): Promise<AutomationRunState | null> {
        try {
            const current = await deps.getRun(runId);
            if (current?.state === 'cancelled') {
                await stateManager.markTaskCancelled(taskId, 'system', { reason: 'Agent run was cancelled' });
            } else if (current?.state === 'failed') {
                await stateManager.markTaskFailed(taskId, new Error(current.failureReason ?? 'Agent run failed'));
            } else {
                log.warn({ runId, taskId, state: current?.state ?? null }, 'Agent run task left unsettled: run is not cancelled or failed');
            }
            return current?.state ?? null;
        } catch (error) {
            log.error({ runId, taskId, err: error }, 'Could not settle agent run task');
            throw new AgentRunSettlementError(runId, taskId, error);
        }
    }

    /** Ends the task with a run another writer cancelled or failed; reports the run's end. */
    async function taskFollowsEndedRun(context: RunContext, correlationId: string): Promise<JobResult> {
        const state = await settleTaskWithRun(context);
        return { status: state === 'failed' ? 'failed' : 'cancelled', runId: context.runId, taskId: context.taskId, correlationId };
    }

    /** Fails the task of a run already stored as failed; errors propagate so the delivery is retried. */
    async function markRunTaskFailed(
        { runId, taskId, stateManager, log }: RunContext,
        error: Error,
    ): Promise<void> {
        try {
            await stateManager.markTaskFailed(taskId, error);
        } catch (stateError) {
            log.error({ runId, taskId, err: stateError }, 'Could not mark agent run task failed');
            throw new AgentRunSettlementError(runId, taskId, stateError);
        }
    }

    /** Fails a claimed run and its task; returns the stored failure reason. */
    async function failRunningRun(
        { runId, taskId, stateManager, log }: RunContext,
        error: unknown,
    ): Promise<string> {
        const usageLimit = error instanceof UsageLimitError;
        const reason = usageLimit ? AGENT_RUN_USAGE_LIMIT_REASON : (error as Error).message;
        log[error instanceof AgentRunReportError ? 'warn' : 'error']({ runId, taskId, err: error }, 'Agent run report failed');
        if (!await failRun(runId, ['running', 'report_ready'], reason, log)) {
            // Cancelled meanwhile: the task follows the run, not this failure.
            await settleTaskWithRun({ runId, taskId, stateManager, log });
            return reason;
        }
        await markRunTaskFailed({ runId, taskId, stateManager, log }, usageLimit ? new Error(reason) : error as Error);
        return reason;
    }

    /**
     * Settles a claimed run whose execution threw. A task stopped directly
     * cancels the run instead of failing it. If the task cannot be read or the
     * run cannot be cancelled, the failure is recorded so the run still ends.
     */
    async function settleExecutionError(context: RunContext, error: unknown, correlationId: string): Promise<JobResult> {
        try {
            const stopped = await followCancelledTask(context, correlationId, 'before its run failed');
            if (stopped) return stopped;
        } catch (checkError) {
            if (checkError instanceof AgentRunSettlementError) throw checkError;
            context.log.error({ runId: context.runId, taskId: context.taskId, err: checkError }, 'Could not check whether the agent run task was cancelled');
        }
        const reason = await failRunningRun(context, error);
        return { status: 'failed', runId: context.runId, taskId: context.taskId, reason, correlationId };
    }

    /** The run left `running` (cancelled, or failed as abandoned) while the agent was executing. */
    async function discardLateReport(context: RunContext, correlationId: string): Promise<JobResult> {
        const { runId, taskId, log } = context;
        log.info({ runId, taskId }, 'Agent run left running before its report was stored');
        // The cancel endpoint may have failed to stop the task; end it with the run.
        return taskFollowsEndedRun(context, correlationId);
    }

    /**
     * A redelivered job whose run is still `running`. BullMQ only redelivers an
     * active job once its lock lapsed, i.e. the claiming worker died (process
     * termination skips catch/finally) or stopped renewing its lock. Executing
     * again could double-run the agent, so the abandoned run and task are
     * failed; a delivery competing with an attempt still live in this process
     * is skipped instead.
     */
    async function recoverAbandonedRun(run: StoredAgentRun, correlationId: string, log: Logger): Promise<JobResult> {
        const runId = run.id;
        const taskId = run.reportTaskId ?? agentRunReportTaskId(runId);
        if (activeRuns.has(runId)) {
            log.warn({ runId, taskId }, 'Agent run is already executing in this worker; ignoring duplicate delivery');
            return { status: 'skipped', runId, taskId, correlationId };
        }
        log.warn({ runId, taskId }, 'Agent run was left running by an interrupted worker; failing it');
        const stateManager = deps.stateManager();
        // A task stopped directly before the worker stopped cancels the run instead.
        const taskStopped = await followCancelledTask({ runId, taskId, stateManager, log }, correlationId, 'before its worker stopped');
        if (taskStopped) return taskStopped;
        if (!await failRun(runId, ['running'], AGENT_RUN_ABANDONED_REASON, log)) {
            const state = await settleTaskWithRun({ runId, taskId, stateManager, log });
            return { status: state === 'cancelled' ? 'cancelled' : 'skipped', runId, taskId, correlationId };
        }
        await markRunTaskFailed({ runId, taskId, stateManager, log }, new Error(AGENT_RUN_ABANDONED_REASON));
        return { status: 'failed', runId, taskId, reason: AGENT_RUN_ABANDONED_REASON, correlationId };
    }

    /**
     * Advances a run whose report is stored and completes its report task.
     * Idempotent, so a redelivery after an interrupted attempt can finish it:
     * a run already advanced is not advanced again, and a task that already
     * ended is left as it is. Errors propagate so the delivery is retried.
     */
    async function finalizeReportedRun(
        { run, taskId, stateManager, log }: { run: StoredAgentRun; taskId: string; stateManager: AgentRunStateManager; log: Logger },
    ): Promise<StoredAgentRun | null> {
        let settled = run.state === 'report_ready' ? await deps.advanceAfterReport(run)
            // Moved to acting by an interrupted attempt that may not have enqueued the action phase.
            : run.state === 'acting' && run.actionTaskId === null ? await deps.resumeActing(run)
            : run;
        // Another writer moved the run on; follow what it stored.
        if (!settled) settled = await deps.getRun(run.id) ?? null;
        if (!settled || !REPORTED_RUN_STATES.has(settled.state)) {
            await settleTaskWithRun({ runId: run.id, taskId, stateManager, log });
            // Failed right after its report was stored (action phase not queued): the report's
            // flags are final, so an unchanged report extends the streak like a completed run's.
            await deps.evaluateStreak(settled);
            return settled;
        }
        const task = await stateManager.getTaskState(taskId);
        if (task && !TERMINAL_TASK_STATES.has(task.state)) {
            await stateManager.markTaskCompleted(taskId, { status: 'complete', notificationRecap: agentReportRecap(settled.report ?? run.report ?? '') });
        }
        await deps.evaluateStreak(settled);
        return settled;
    }

    /**
     * A redelivered job whose report is already stored: the worker stopped
     * between storing the report and finishing the run or its task. The agent
     * is not executed again; only the remaining lifecycle steps run.
     */
    async function recoverReportedRun(run: StoredAgentRun, correlationId: string, log: Logger): Promise<JobResult> {
        const runId = run.id;
        const taskId = run.reportTaskId ?? agentRunReportTaskId(runId);
        if (activeRuns.has(runId)) {
            log.warn({ runId, taskId }, 'Agent run is already finishing in this worker; ignoring duplicate delivery');
            return { status: 'skipped', runId, taskId, correlationId };
        }
        log.info({ runId, taskId, state: run.state }, 'Finishing agent run whose report was stored by an interrupted attempt');
        const settled = await finalizeReportedRun({ run, taskId, stateManager: deps.stateManager(), log });
        return reportedRunResult(settled, { runId, taskId, correlationId });
    }

    function reportedRunResult(settled: StoredAgentRun | null, ids: { runId: string; taskId: string; correlationId: string }): JobResult {
        const state = settled?.state ?? null;
        if (hasReportedRunState(settled)) return { status: 'complete', ...ids, state };
        return { status: state === 'failed' ? 'failed' : state === 'cancelled' ? 'cancelled' : 'skipped', ...ids };
    }

    /** Entry for a delivery whose run is no longer `queued`. */
    async function handleUnqueuedRun(
        run: StoredAgentRun | undefined,
        { runId, correlationId, log }: { runId: string; correlationId: string; log: Logger },
    ): Promise<JobResult> {
        if (run?.state === 'running') return recoverAbandonedRun(run, correlationId, log);
        if (run?.report != null && REPORTED_RUN_STATES.has(run.state)) {
            return recoverReportedRun(run, correlationId, log);
        }
        if (run?.state === 'failed' || run?.state === 'cancelled') return reconcileEndedRun(run, correlationId, log);
        log.info({ runId, state: run?.state ?? null }, 'Agent run is not queued; skipping');
        return { status: 'skipped', runId, correlationId };
    }

    /**
     * A redelivered job whose run already failed or was cancelled. An earlier
     * attempt may have stored the run's end and stopped before its task
     * followed; the task is ended now. A run that never got a task is skipped.
     * Once the task follows, the run's streak is evaluated: an attempt that stored
     * the end of a reported run (failed right after its report was stored, say) and
     * then failed on the task write stopped before its own check. A repeated check
     * is harmless, since the streak's Inbox item and pause are each made once.
     */
    async function reconcileEndedRun(run: StoredAgentRun, correlationId: string, log: Logger): Promise<JobResult> {
        const runId = run.id;
        const taskId = run.reportTaskId ?? agentRunReportTaskId(runId);
        const settled = await settleExistingTask({ runId, taskId, stateManager: deps.stateManager(), log });
        await deps.evaluateStreak(run);
        if (settled !== undefined) return { status: settled === 'failed' ? 'failed' : settled === 'cancelled' ? 'cancelled' : 'skipped', runId, taskId, correlationId };
        log.info({ runId, state: run.state }, 'Agent run is not queued; skipping');
        return { status: 'skipped', runId, correlationId };
    }

    /**
     * Ends a task that already exists for a run another step ended. Returns
     * undefined when there is no task or it already ended; otherwise the run
     * state the task followed. Errors propagate so the delivery is retried.
     */
    async function settleExistingTask(context: RunContext): Promise<AutomationRunState | null | undefined> {
        const { runId, taskId, stateManager, log } = context;
        let task: Awaited<ReturnType<AgentRunStateManager['getTaskState']>>;
        try {
            task = await stateManager.getTaskState(taskId);
        } catch (error) {
            log.error({ runId, taskId, err: error }, 'Could not read agent run task');
            throw new AgentRunSettlementError(runId, taskId, error);
        }
        if (!task || TERMINAL_TASK_STATES.has(task.state)) return undefined;
        log.warn({ runId, taskId, taskState: task.state }, 'Ending the task of an agent run that already ended');
        return settleTaskWithRun(context);
    }

    /**
     * The run or its task may have been cancelled while the workspace was
     * prepared (the cancel endpoint stops the task before any container
     * exists). Returns the settled result when execution must not start;
     * a cancel concurrent with the launch itself is left to the execution layer.
     */
    async function stoppedBeforeLaunch(context: RunContext, correlationId: string): Promise<JobResult | null> {
        const { runId, taskId, log } = context;
        const current = await deps.getRun(runId);
        if (current?.state !== 'running') {
            log.info({ runId, taskId, state: current?.state ?? null }, 'Agent run left running before its agent started');
            return taskFollowsEndedRun(context, correlationId);
        }
        return followCancelledTask(context, correlationId, 'before its agent started');
    }

    /**
     * The task was stopped directly (Tasks UI `stopTaskExecution`), which does
     * not touch the run: the still-running run follows the task to `cancelled`
     * and whatever the agent produced is discarded. Returns null while the
     * task is not cancelled. The task store and the run store are separate,
     * so a stop landing after this check is not seen by it.
     */
    async function followCancelledTask(context: RunContext, correlationId: string, when: string): Promise<JobResult | null> {
        const { runId, taskId, stateManager, log } = context;
        const task = await stateManager.getTaskState(taskId);
        if (task?.state !== TaskStates.CANCELLED) return null;
        log.info({ runId, taskId }, `Agent run task was cancelled ${when}`);
        const cancelled = await deps.transitionRun(runId, ['running'], 'cancelled');
        if (!cancelled) return taskFollowsEndedRun(context, correlationId);
        return { status: 'cancelled', runId, taskId, correlationId };
    }

    /**
     * The `queued → running` claim lost to another writer. Only a run that
     * actually ended (cancelled or failed) has its shared task ended to match;
     * a run another delivery claimed (a stalled-job redelivery that read the
     * run after this one) is left with its task to that claimant.
     */
    async function claimLost(context: RunContext, correlationId: string): Promise<JobResult> {
        const { runId, taskId, log } = context;
        const current = await deps.getRun(runId);
        if (current?.state !== 'cancelled' && current?.state !== 'failed') {
            log.warn({ runId, taskId, state: current?.state ?? null }, 'Agent run was claimed by another delivery; leaving it and its task alone');
            return { status: 'skipped', runId, taskId, correlationId };
        }
        log.info({ runId, taskId, state: current.state }, 'Agent run ended before it started');
        return taskFollowsEndedRun(context, correlationId);
    }

    async function preflightAgentRun(definition: StoredAgentDefinition, log: Logger) {
        const invalid = await deps.validateDefinition(definition);
        if (invalid) return { reason: invalid };
        const { resolved, policyRefusal } = await resolveAgentRunPreflight(definition, log, deps.resolveAgent);
        return { resolved, reason: policyRefusal?.message };
    }

    async function refuseQueuedRun(context: RunContext, reason: string, correlationId: string): Promise<JobResult> {
        const { runId, log } = context;
        if (!await failRun(runId, ['queued'], reason, log)) return claimLost(context, correlationId);
        // A prior delivery might have already recorded a capacity wait. Settle it without creating a receipt.
        await settleExistingTask(context);
        return { status: 'failed', runId, reason, correlationId };
    }

    async function previousReportsFor(definition: StoredAgentDefinition, run: StoredAgentRun) {
        if (!definition.includePreviousReports) return [];
        return deps.listPreviousReports(definition.id, {
            limit: definition.previousReportsLimit,
            beforeCreatedAt: run.createdAt,
            excludeRunId: run.id,
        });
    }

    /** Only a checkout needs installation credentials; a repository-free run must not depend on them. */
    async function gitHubAccessFor(definition: StoredAgentDefinition): Promise<{ token: string; octokit: unknown }> {
        return definitionReadsRepositories(definition) ? deps.getGitHubAccess() : { token: '', octokit: undefined };
    }

    // A saturated agent delays this same job (no attempt consumed) with the run still queued.
    return (job: Job<AgentRunJobData>): Promise<JobResult> => deferCapacityJob(job, () => processAgentRun(job));

    async function processAgentRun(job: Job<AgentRunJobData>): Promise<JobResult> {
        const { runId, correlationId } = job.data;
        const log: Logger = logger.withCorrelation(correlationId);

        // 1. A run cancelled or skipped before pickup does nothing; one left
        //    running by an interrupted attempt is recovered, and one whose
        //    report was stored has its remaining lifecycle steps finished.
        const run = await deps.getRun(runId);
        if (!run || run.state !== 'queued') return handleUnqueuedRun(run, { runId, correlationId, log });

        // 2. Resolve the definition captured when the run was triggered.
        const definition = run.definitionSnapshot;
        const taskId = agentRunReportTaskId(runId);
        const stateManager = deps.stateManager();
        const context = { runId, taskId: run.reportTaskId ?? taskId, stateManager, log };
        if (!definition) return refuseQueuedRun(context, UNREADABLE_DEFINITION_REASON, correlationId);
        const { resolved, reason } = await preflightAgentRun(definition, log);
        if (reason) return refuseQueuedRun(context, reason, correlationId);

        // 3. Capacity before claim, with a receipt for runnable routes and capacity waits.
        const issueRef = agentRunIssueRef(definition);
        const { capacity: agentCapacity, policyRefusal } = await checkAgentRunCapacityBeforeClaim({
            job, taskId, log, stateManager, resolved, check: deps.checkAgentCapacity,
            createReceipt: () => stateManager.createTaskStateIfAbsent(taskId, issueRef, correlationId, job.id === undefined ? null : String(job.id)),
        });
        if (policyRefusal) return refuseQueuedRun(context, policyRefusal.message, correlationId);

        // 4. Claim the run; null means another writer moved it first.
        const running = await deps.transitionRun(runId, ['queued'], 'running', { reportTaskId: taskId });
        if (!running) return claimLost({ runId, taskId, stateManager, log }, correlationId);

        activeRuns.add(runId);
        let workspace: AgentRunWorkspace | undefined;
        let reportStored = false;
        let runSucceeded = false;
        let mcpGrant: IssuedAgentRunMcpGrant | null = null;
        try {
            // Retry only transient resolution errors, before installation access or checkout.
            const { agent, alias, model, runtime, recheckAutomationPolicy } = resolved ?? await deps.resolveAgent(definition, log);
            await recheckAutomationPolicy?.();
            await stateManager.updateTaskState(taskId, TaskStates.PROCESSING, { reason: 'Preparing agent workspace' });
            const { token, octokit } = await gitHubAccessFor(definition);

            // 5. Sandboxed checkout, or an empty git directory without repository_read.
            workspace = await deps.prepareWorkspace({ runId, definition, githubToken: token, octokit, logger: log });

            // 6. Previous reports and the prompt.
            const previousReports = await previousReportsFor(definition, run);
            const prompt = deps.buildPrompt({
                definition,
                run: { id: run.id, trigger: run.trigger, triggerSource: run.triggerSource, triggerEvent: run.triggerEvent, createdAt: run.createdAt },
                previousReports,
                attachments: workspace.attachments,
                workspace: workspace.promptWorkspace,
            });

            // 7. Execute in a container within the spend cap.
            await stateManager.updateTaskState(taskId, TaskStates.CLAUDE_EXECUTION, agentRunExecutionUpdate(alias, model));
            const stopped = await stoppedBeforeLaunch({ runId, taskId, stateManager, log }, correlationId);
            if (stopped) return stopped;
            const runWorkspace = workspace;
            const execute = async () => {
                await recheckAutomationPolicy?.();
                // The report reads ProPR context over MCP only with `propr_mcp`.
                if (definition.capabilities.includes('propr_mcp')) mcpGrant = await deps.mcpGrants.request(runId, 'report', ...mcpGrantRuntimeOptions(runtime));
                const options = agentTaskOptions({ runId, taskId, definition, issueRef, prompt, model, token, workspace: runWorkspace, mcpGrant });
                return asAgentRunAdmissionParent(mcpGrant, () => executeAgentRunTask(agent, options));
            };
            const result = await deps.withCostCap(
                { taskId, repoOwner: issueRef.repoOwner, repoName: issueRef.repoName, modelName: model, logger: log },
                () => runWithJobAgentCapacity(agentCapacity, async () => await (deps.extensionsApply ?? launchCarriesExtensions)({ agent })
                    ? runWithNetworkPolicy({ taskId, correlatedLogger: log }, execute)
                    : execute()),
            );

            // 8. A task stopped directly during execution discards the result.
            const taskStopped = await followCancelledTask({ runId, taskId, stateManager, log }, correlationId, 'while its agent was executing');
            if (taskStopped) return taskStopped;

            // The report is the agent's final message.
            const report = reportFromResult(result);

            // 9. Store the report, then advance by autonomy mode.
            await stateManager.updateTaskState(taskId, TaskStates.POST_PROCESSING, { reason: 'Storing agent report' });
            // A stop landing during that update keeps the task cancelled; the run must follow it
            // before the report is stored, since a reported run can no longer be cancelled.
            const stoppedBeforeReport = await followCancelledTask({ runId, taskId, stateManager, log }, correlationId, 'before its report was stored');
            if (stoppedBeforeReport) return stoppedBeforeReport;
            const reported = await storeReportWithNovelty(run, report, deps, log);
            if (!reported) {
                return discardLateReport({ runId, taskId, stateManager, log }, correlationId);
            }
            reportStored = true;

            // 10. Close the task. A redelivery repeats this if it is interrupted.
            const settled = await finalizeReportedRun({ run: reported, taskId, stateManager, log });
            log.info({ runId, taskId, agentAlias: alias, model, state: settled?.state ?? null }, 'Agent run report stored');
            runSucceeded = hasReportedRunState(settled);
            return reportedRunResult(settled, { runId, taskId, correlationId });
        } catch (error) {
            // The report is kept; the retried delivery finishes the run.
            // A task that could not follow its run is reconciled by the retry.
            if (reportStored || error instanceof AgentRunSettlementError) throw error;
            return settleExecutionError({ runId, taskId, stateManager, log }, error, correlationId);
        } finally {
            // 11. Nothing was committed or pushed: end the MCP grant and remove the workspace.
            activeRuns.delete(runId);
            await revokeGrantQuietly(deps.mcpGrants.revoke, runId, mcpGrant, log);
            await workspace?.cleanup(runSucceeded);
        }
    }
}

export const processAgentRunJob = createAgentRunProcessor();
