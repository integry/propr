/**
 * The launch side of placement over an agent's runner list (see
 * `agentRunPlacement.ts` for which runners can take a run): the one atomic
 * acquire over the capable runners, and recording where the run went.
 */
import { createExecutionDeadline } from '../../claude/docker/dockerExecutionDeadline.js';
import type { ExecutionResult } from '../../claude/docker/dockerExecutor.js';
import { getExecutionOwnershipContext } from '../../claude/docker/dockerExecutionOwnership.js';
import logger from '../../utils/logger.js';
import type { AgentRunnerDefinition } from '@propr/shared';
import type { AdmissionCandidate, AdmissionRunnerHooks } from '../agentRunAdmission.js';
import type { AgentExecutionHold } from '../agentRunAdmissionHold.js';
import type { AgentRunPlacementRefusal } from './agentRunPlacement.js';
import type { AgentRunnerPlacementDetail } from './agentRunnerRecord.js';
import type { AgentRunOptions } from './dockerRuntime.js';
import { agentRunnerSpillAfterMs } from './runtimeSelection.js';
import type { AgentRunSpec, AgentRuntimeAdmission } from './types.js';

/** The admission ledger, loaded only when a run is placed over several runners (it is not needed to resolve or describe runtimes). */
export async function loadAdmission() {
    const { admitAgentExecution, resolveAgentRunAdmission } = await import('../agentRunAdmission.js');
    return { config: resolveAgentRunAdmission(), admit: admitAgentExecution };
}

/** The configured runtime packages, read at most once per placement (only runtimes that cannot install them ask). */
export function loadRuntimePackagesOnce(): () => Promise<readonly string[]> {
    let packages: Promise<readonly string[]> | undefined;
    return () => packages ??= import('./agentRuntimePackageProfile.js').then(module => module.loadConfiguredAgentRuntimePackages());
}

/** A runtime's admission as the ledger's runner hooks. */
export function admissionHooksOf(admission: AgentRuntimeAdmission): AdmissionRunnerHooks {
    return { identity: () => admission.identity(), assertEmpty: (instance, target) => admission.assertEmpty(instance, target), remove: handle => admission.removeExecution(handle) };
}

/** Runs an admission wait bounded by the run's timeout, its own signal and its execution owner's. */
export async function withAdmissionDeadline<T>(options: Pick<AgentRunOptions, 'timeout' | 'signal'>, admit: (bounds: { signal: AbortSignal; timeoutReason: Error; setAliasWaiting: (waiting: boolean) => void }) => Promise<T>): Promise<T> {
    const timeoutMs = options.timeout ?? 300_000;
    const timeoutReason = new Error(`Timed out waiting for agent-run admission after ${timeoutMs}ms`);
    // The ledger pauses this admission budget only for confirmed review/scout
    // alias waits. The selected runtime still starts its own execution budget.
    const { deadline, executionSignal } = createExecutionDeadline(timeoutMs, options.signal, getExecutionOwnershipContext()?.signal, {
        timeoutError: timeoutReason, unref: true,
    });
    try {
        return await admit({ signal: executionSignal, timeoutReason, setAliasWaiting: deadline.setAliasWaiting });
    } finally {
        deadline.stop();
    }
}

/**
 * One holder for a run placed over several runners: the acquire tries the
 * candidates in order and admits on the first with room, after the first
 * attempt waiting on the preferred runner until the spill threshold
 * (`PROPR_AGENT_RUNNER_SPILL_SECONDS`) passes, then on the next, and so on.
 */
export async function admitPlacedRun(
    candidates: readonly AdmissionCandidate[], { config, admit }: Awaited<ReturnType<typeof loadAdmission>>, spec: AgentRunSpec, options: AgentRunOptions,
): Promise<AgentExecutionHold> {
    const hold = config && await withAdmissionDeadline(options, bounds => admit({
        config, ...bounds, taskId: options.taskId, agentAlias: options.agentAlias ?? spec.profile.alias, exemption: options.agentAdmissionExemption,
        runner: candidates[0].runner, hooks: candidates[0].hooks, candidates, spillAfterMs: agentRunnerSpillAfterMs(),
    }));
    if (!hold) throw new Error(`Agent-run admission is not configured; ${spec.name} cannot be placed`);
    return hold;
}

/**
 * The result with the runner it ran on recorded in its compute usage, when
 * that says more than the runtime kind: the agent lists several runners, or
 * the runner is an operator-defined one (its id is not its kind).
 */
export function withPlacedRunner(runner: AgentRunnerDefinition, result: ExecutionResult, listed: boolean): ExecutionResult {
    if (!result.computeUsage || (!listed && runner.id === runner.kind)) return result;
    return { ...result, computeUsage: { ...result.computeUsage, runner: runner.id } };
}

/**
 * Logs, and records on the task, the runner a run was placed on. An agent
 * listing several runners always records it; a launch on an agent's single
 * runner only replaces a runner an earlier listed placement recorded (its
 * selection already names the runner), so liveness checks never ask a runner
 * the task's latest run is not on. Best effort: never fails the run.
 */
export async function notePlacement({ runner, spec, options, refusals, listed, candidates, spilled }: {
    runner: AgentRunnerDefinition; spec: AgentRunSpec; options: AgentRunOptions; refusals: readonly AgentRunPlacementRefusal[]; listed: boolean;
    /** The run waited on the preferred runner and was admitted on a later one after `afterMs`. */
    spilled?: { from: string; afterMs: number };
    /** The capable runners in preference order, for the estimated hourly cost of each; placement order is not changed by it. */
    candidates?: readonly AgentRunnerDefinition[];
}, record: (taskId: string, runner: string, detail: AgentRunnerPlacementDetail) => Promise<void> = recordTaskAgentRunnerLazily,
estimate: (runner: AgentRunnerDefinition) => Promise<number | null> = estimateHourlyLazily): Promise<void> {
    if (refusals.length) logger.info({ run: spec.name, runner: runner.id, skipped: refusals.map(({ runner: id, reason }) => ({ runner: id, reason })) }, 'Agent runners skipped for this run');
    if (spilled) logger.info({ run: spec.name, runner: runner.id, spilledFrom: spilled.from, afterMs: spilled.afterMs }, 'Agent run spilled to a later listed runner');
    const estimates = listed && candidates?.length
        ? await Promise.all(candidates.map(async candidate => ({ runner: candidate.id, hourlyUsd: await estimate(candidate).catch(() => null) })))
        : undefined;
    if (estimates?.some(entry => entry.hourlyUsd !== null)) logger.info({ run: spec.name, runner: runner.id, estimates }, 'Estimated hourly compute cost per candidate runner');
    if (!options.taskId || options.costCapExempt) return;
    try {
        await record(options.taskId, runner.id, listed
            ? { run: spec.name, skipped: refusals.map(({ runner: id, reason }) => ({ runner: id, reason })), ...(estimates && { estimates }), ...(spilled && { spilled }) }
            : { run: spec.name, replaceOnly: true });
    } catch (error) {
        logger.warn({ taskId: options.taskId, runner: runner.id, error: (error as Error).message }, 'Could not record the agent runner on the task');
    }
}

async function estimateHourlyLazily(runner: AgentRunnerDefinition): Promise<number | null> {
    const { estimateRunnerHourlyCost } = await import('./runnerComputeCost.js');
    return estimateRunnerHourlyCost(runner);
}

async function recordTaskAgentRunnerLazily(taskId: string, runner: string, detail: AgentRunnerPlacementDetail): Promise<void> {
    const { recordTaskAgentRunner } = await import('./agentRunnerRecord.js');
    await recordTaskAgentRunner(taskId, runner, detail);
}

/**
 * The result with its compute usage priced for the runner it ran on (its own
 * rate, its provider's price, then the rate table by runner id and kind), and
 * the charge recorded in the runner's daily ledger for idle cost.
 */
export async function priceOnRunner(runner: AgentRunnerDefinition, result: ExecutionResult): Promise<ExecutionResult> {
    if (!result.computeUsage) return result;
    const { priceRunOnRunner } = await import('./runnerComputeCost.js');
    return { ...result, computeUsage: await priceRunOnRunner(runner, result.computeUsage) };
}
