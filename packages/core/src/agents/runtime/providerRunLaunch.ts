import type { ExecutionResult } from '../../claude/docker/dockerExecutor.js';
import { createWorkspaceTransport, runWithWorkspaceTransport } from '../../git/workspaceTransport.js';
import { stageAgentRunCredentials } from '../credentials/hostCredentialStaging.js';
import { assertAgentRuntimeSupports } from './agentRuntimeRequirements.js';
import { withComputeCost } from './computeUsage.js';
import type { AgentRunOptions } from './dockerRuntime.js';
import type { StopEvidence } from './issueExecutionEvidence.js';
import { assertStagedLocalStartOpen, assertStagedLocalLaunchAuthority, noteStagedProviderPlacement, noteStagedProviderHostDrained } from './stagedWorktreeLocalStop.js';
import type { ProviderAgentRuntime } from './registry.js';
import { remoteRunStops } from './remoteRunStop.js';
import type { AgentRunHandle, AgentRunSpec, WorkspaceTransportMode } from './types.js';

/** Observes a run's start and its finished execution for the issue's stop evidence. */
export type RunWitness = { observe: StopEvidence; starting: () => void };

/** Launches a placed run on its runtime: host credential staging, remote stop forwarding and the workspace transport. */
export async function launchResolvedRun(
    { runtime, resolved, mode, options }: { runtime: ProviderAgentRuntime; resolved: AgentRunSpec; mode: WorkspaceTransportMode | 'none'; options: AgentRunOptions },
    { witness, onStart: onRunStart }: { witness: RunWitness; onStart?: (handle: AgentRunHandle<ExecutionResult>) => void },
): Promise<ExecutionResult> {
    noteStagedProviderPlacement(runtime.kind, mode);
    // Workspace transport changes only the checkout and its git mounts. Runtimes
    // that can bind host credential paths still get per-run copies on the host.
    const staged = runtime.capabilities.supportsBindMounts
        ? stageAgentRunCredentials(resolved, { launchEnvironment: options.extraEnvVars })
        : undefined;
    const stops = remoteRunStops(runtime, options);
    const onStart = (handle: AgentRunHandle<ExecutionResult>) => {
        stops.watch(handle);
        onRunStart?.(handle);
    };
    let result: ExecutionResult;
    try {
        const runSpec = staged?.spec ?? resolved;
        const runOptions = staged && Object.keys(staged.secretEnv).length > 0
            ? { ...stops.options, extraEnvVars: { ...options.extraEnvVars, ...staged.secretEnv } }
            : stops.options;
        result = await runProviderTransport({ runtime, spec: runSpec, options: runOptions, mode, watch: onStart, witness });
    } finally {
        await stops.close();
        await staged?.complete();
    }
    noteStagedProviderHostDrained();
    return result;
}

async function runProviderTransport({ runtime, spec, options, mode, watch, witness }: {
    runtime: ProviderAgentRuntime; spec: AgentRunSpec; options: AgentRunOptions;
    mode: Parameters<typeof createWorkspaceTransport>[0]; watch: (handle: AgentRunHandle<ExecutionResult>) => void; witness: RunWitness;
}): Promise<ExecutionResult> {
    const startedAt = Date.now();
    // Workspace-free probes are ready to launch. Scratch runs still need
    // the transport to prepare their launch spec.
    const workspaceFree = mode === 'none' && !spec.workspace.kind;
    if (mode === 'bind' || workspaceFree) {
        assertAgentRuntimeSupports(runtime, spec);
        await assertStagedLocalLaunchAuthority();
        witness.starting();
        const handle = runtime.start(spec, options);
        watch(handle);
        try {
            const result = await handle.wait();
            await witness.observe(result, () => inspectFinishedRun(handle));
            return finalizeRunResult(runtime.kind, startedAt, result);
        } finally {
            if (workspaceFree) await handle.release?.();
        }
    }
    let launched: AgentRunHandle | undefined;
    const result = await runWithWorkspaceTransport(runtime, spec, options, {
        transport: await createWorkspaceTransport(mode),
        assertSupported: prepared => assertAgentRuntimeSupports(runtime, prepared),
        beforeStart: () => { assertStagedLocalStartOpen(); witness.starting(); },
        onStart: handle => { launched = handle; watch(handle); },
    });
    const handle = launched;
    if (handle) await witness.observe(result, () => inspectFinishedRun(handle));
    return finalizeRunResult(runtime.kind, startedAt, result);
}

async function inspectFinishedRun(handle: AgentRunHandle): Promise<boolean> {
    const { liveness } = await handle.inspect();
    // In addition to a successful wait with an exit status, inspect the exact
    // runtime handle. Bind-mode Docker normally removes its exited container.
    return liveness === 'stopped' || liveness === 'not_found';
}

/**
 * The result with its compute usage priced: the runtime's own report, or for a
 * runtime that reports none, the wall time the dispatcher observed. The cost is
 * the runtime's, else the `PROPR_COMPUTE_RATES` rate for its kind, else unknown.
 */
function finalizeRunResult(kind: string, startedAt: number, result: ExecutionResult): ExecutionResult {
    if (result.outputIncomplete) throw new Error(result.outputIncomplete);
    const usage = result.computeUsage ?? {
        runtime: kind, wallTimeMs: Date.now() - startedAt,
        cpuSeconds: null, peakMemoryBytes: null, avgMemoryBytes: null, costUsd: null, costSource: null,
    };
    return { ...result, computeUsage: withComputeCost({ ...usage, runtime: usage.runtime || kind }) };
}
