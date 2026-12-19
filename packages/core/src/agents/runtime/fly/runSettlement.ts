import { settleCostCapStop } from '../../../claude/docker/dockerCostCap.js';
import { settleTimeoutStop, settleWatchdogStop } from '../../../claude/docker/dockerExecutionSettlement.js';
import type { ExecutionResult } from '../../../claude/docker/dockerExecutor.js';
import logger from '../../../utils/logger.js';
import type { AgentRunSpec } from '../types.js';
import { flyDispatchUsage, type FlyDispatch } from './dispatch.js';
import type { FlyConfig } from './config.js';
import type { WorkspaceFiles } from './files.js';
import type { FlyStartInstalls } from './startInstalls.js';

/** Refuses a run whose networking Fly Machines cannot provide: open networking and a reachable MCP URL only. */
export function assertFlyRunNetwork(spec: AgentRunSpec): void {
    const network = spec.network;
    const isolated = spec.workspace.mode === 'none' && network.mode === 'none';
    if ((network.mode !== 'bridge' && !isolated) || network.restriction || network.policy?.mode === 'restricted' ||
        spec.mcpGrant?.network || spec.mcpGrant?.transport === 'private-network') throw new Error('Fly Machines requires open networking and a reachable MCP URL');
}

/**
 * Every Fly run on the same basis: wall time from dispatch, provisioning up to the agent start,
 * with the derived-image wait, the capacity queue and each start-time install (runtime packages,
 * package MCP servers) as their own fields.
 */
export function flyRunComputeUsage(runtime: string, run: { dispatchedAt: number; agentStartedAt?: number; dispatch: FlyDispatch; config: FlyConfig; installs: FlyStartInstalls }):
    NonNullable<ExecutionResult['computeUsage']> {
    const { dispatchedAt, agentStartedAt } = run;
    return { runtime, wallTimeMs: Date.now() - dispatchedAt,
        ...(agentStartedAt !== undefined && { provisioningMs: agentStartedAt - dispatchedAt }),
        ...flyDispatchUsage(run.dispatch, run.config),
        ...run.installs.usage(),
        cpuSeconds: null, peakMemoryBytes: null, avgMemoryBytes: null, costUsd: null, costSource: null };
}

/** Settles a finished Fly run by why it stopped: cost cap, watchdog, timeout, cancellation, or its own exit. */
export function settleFlyRun(result: ExecutionResult, stop: { costMessage?: string; trip: Parameters<typeof settleWatchdogStop>[0] | null | undefined; timedOut: boolean;
    timeout: number; preserve: boolean; external: AbortSignal; interrupted: boolean }): Promise<ExecutionResult> {
    return new Promise((resolve, reject) => {
        if (stop.costMessage) settleCostCapStop(stop.costMessage, result, { preserveOutput: stop.preserve, resolve, reject });
        else if (stop.trip) settleWatchdogStop(stop.trip, result, stop.preserve, { resolve, reject });
        else if (stop.timedOut) settleTimeoutStop(stop.timeout, result, stop.preserve, { resolve, reject });
        else if (stop.external.aborted) reject(stop.external.reason);
        else resolve(stop.interrupted ? { ...result, interrupted: true } : result);
    });
}

/**
 * A failed Fly run's error with what the operator can still recover: the local workspace bundle, a
 * workspace result left on the Machine, or credentials pending write-back. Releases the local
 * workspace when it holds no bundle. Throws the error unchanged when nothing is left to recover.
 */
export async function throwWithFlyRecovery(error: unknown, run: { name: string; workspace: WorkspaceFiles; machine?: string; workspaceSafeToDestroy: boolean;
    credentialsPending: boolean; machineLocation: () => string; credentialRecovery: () => string }): Promise<never> {
    const recovery: string[] = [];
    if (run.workspace.hasBundle) recovery.push('Recover the workspace bundle from ' + run.workspace.location);
    else {
        if (run.machine && !run.workspaceSafeToDestroy) recovery.push('Check for a workspace result at ' + run.machineLocation());
        await run.workspace.release();
    }
    if (run.machine && run.credentialsPending) recovery.push(run.credentialRecovery());
    if (!recovery.length) throw error;
    const instructions = recovery.join('. ');
    logger.warn({ run: run.name }, instructions);
    throw new Error(`${error instanceof Error ? error.message : String(error)}. ${instructions}`, { cause: error });
}
