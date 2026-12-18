/**
 * Placement of one agent run on the runners its agent lists in order of
 * preference (an agent's `runtime` list, else `PROPR_AGENT_RUNTIME`).
 *
 * 1. Runners that cannot run it are dropped, each with its reason: a disabled
 *    runner, a CLI version it does not provide, extension classes it cannot
 *    apply (or library items prepared for a runner with different support),
 *    runtime packages it cannot install, a workspace transport it lacks, bind
 *    mounts it cannot provide, an MCP grant it cannot carry, or a restricted
 *    network it cannot enforce. A run is never placed on a runner with weaker
 *    isolation than it requires.
 * 2. Admission then takes the first remaining runner with a free slot, in one
 *    atomic acquire over all of them (see `admitAgentExecution`'s
 *    `candidates`), waiting on the preferred runner and moving to the next
 *    once the wait passes the spill threshold.
 *
 * This module only filters: it decides nothing about capacity.
 */
import { extensionLaunchForRun, extensionRuntimeFilterForRun, type ExtensionRuntimeFilter } from '../../extensions/extensionLaunchContext.js';
import { resolveWorkspaceTransportMode, runtimeWorkspaceTransports } from '../../git/workspaceTransportMode.js';
import { PLUGIN_PROVIDER_AGENT_RUNTIME, type AgentRunnerDefinition } from '@propr/shared';
import type { AgentRunOptions } from './dockerRuntime.js';
import { AgentRuntimeCapabilityError, extensionLaunchRefusal } from './extensionCapabilities.js';
import type { AgentRunConfigSelection, AgentRunSpec, WorkspaceTransportMode } from './types.js';
import type { ListedAgentRunner, ProviderAgentRuntime } from './registry.js';

/** A runner that can run the spec, with the workspace transport it would use. */
export interface AgentRunPlacementCandidate {
    runner: AgentRunnerDefinition;
    runtime: ProviderAgentRuntime;
    mode: WorkspaceTransportMode | 'none';
}

/** A listed runner that cannot run the spec, and why. */
export interface AgentRunPlacementRefusal {
    runner: string;
    reason: string;
    /** The refusal as the launch on that runner alone would have thrown it. */
    error: Error;
}

export interface AgentRunPlacement {
    /** Runners that can run the spec, in the agent's order of preference. */
    candidates: AgentRunPlacementCandidate[];
    refusals: AgentRunPlacementRefusal[];
}

/** Every runner the agent lists refused the run; the message names each runner's reason. */
export class AgentRunPlacementError extends AgentRuntimeCapabilityError {
    constructor(spec: Pick<AgentRunSpec, 'name'>, readonly refusals: readonly AgentRunPlacementRefusal[]) {
        super(`No listed agent runner can run ${spec.name}: ${refusals.map(refusal => `${refusal.runner}: ${refusal.reason}`).join('; ')}`,
            refusals[0] && refusals[0].error instanceof AgentRuntimeCapabilityError ? refusals[0].error.runtime : (refusals[0]?.runner ?? ''),
            refusals[0] && refusals[0].error instanceof AgentRuntimeCapabilityError ? refusals[0].error.capability : 'agent_config');
        this.name = 'AgentRunPlacementError';
    }
}

/**
 * An agent lists several runners but agent-run admission is not configured
 * (`PROPR_AGENT_RUN_LIMIT` and `PROPR_INSTANCE_ID`, or the Hosted
 * entitlement). Admission is what knows which runner has a free slot, so a
 * list cannot be placed by capacity without it.
 */
export class AgentRunnerListAdmissionError extends AgentRuntimeCapabilityError {
    constructor(spec: Pick<AgentRunSpec, 'name'>, readonly runners: readonly string[]) {
        super(`Agent runner list (${runners.join(', ')}) needs agent-run admission (PROPR_AGENT_RUN_LIMIT and PROPR_INSTANCE_ID) to place runs on the first runner with a free slot; ${spec.name} is refused. Configure admission, or select a single runner`,
            runners[0] ?? '', 'agent_config');
        this.name = 'AgentRunnerListAdmissionError';
    }
}

/** What placement needs from the registry; injected so the predicates can be tested without runtimes. */
export interface AgentRunPlacementDeps {
    runtimeFor(runner: AgentRunnerDefinition): ProviderAgentRuntime;
    /** Throws what `assertAgentRuntimeSupports` throws. */
    assertSupports(runtime: ProviderAgentRuntime, spec: AgentRunSpec): void;
    /** Throws the runtime-packages refusal, when the runtime cannot install the configured packages. */
    assertRuntimePackages(runtime: ProviderAgentRuntime, spec: AgentRunSpec): Promise<void>;
    /** The extension support key of a runner over the filter's classes (see `extensionRuntimeSupportKey`). */
    extensionSupportKey?(runner: AgentRunnerDefinition, filter: ExtensionRuntimeFilter): Promise<string>;
    /** Whether candidates must offer admission hooks (admission is enabled and the run takes part in it). */
    requireAdmission?: boolean;
    /**
     * Whether a runner can be reached now: false for an enrolled remote runner without a live
     * session (asleep, stopped, revoked). Optional; without it every capable runner is a candidate.
     */
    connected?(runner: AgentRunnerDefinition, runtime: ProviderAgentRuntime): Promise<boolean>;
    environment?: NodeJS.ProcessEnv;
}

const reasonOf = (error: unknown) => (error as Error)?.message ?? String(error);

/**
 * The spec with only the mounts a workspace transport keeps: clone and other
 * non-bind transports replace the workspace and git metadata binds, so those
 * are not a requirement of runners that use them.
 */
function transportedSpec(spec: AgentRunSpec): AgentRunSpec {
    return { ...spec, mounts: spec.mounts.filter(mount => mount.purpose !== 'workspace' && mount.purpose !== 'git'), workspace: { ...spec.workspace, mode: undefined } };
}

/** What one placement is asked about: the agent's listed runners, its configuration, the spec (network requirement attached) and the launch options. */
export interface AgentRunPlacementRequest {
    listed: readonly ListedAgentRunner[];
    config: AgentRunConfigSelection | null;
    spec: AgentRunSpec;
    options: AgentRunOptions;
}

type Refusal = { error: Error } | undefined;

/** Library items prepared for this run: classes the runner cannot apply, or items prepared for a runner that applies the run's classes differently, refuse it. */
async function extensionRefusalOf(runner: AgentRunnerDefinition, runtime: ProviderAgentRuntime, { spec, options }: AgentRunPlacementRequest, deps: AgentRunPlacementDeps): Promise<Refusal> {
    const extension = extensionLaunchForRun(runtime.kind, [], { ...options, agentRun: { spec } });
    const extensionRefusal = extension && extensionLaunchRefusal(runtime, extension.requires);
    if (extensionRefusal) return { error: extensionRefusal };
    const filter = extensionRuntimeFilterForRun(options);
    if (!filter || filter.runner === runner.id || !deps.extensionSupportKey) return undefined;
    let key: string | undefined;
    try { key = await deps.extensionSupportKey(runner, filter); } catch { key = undefined; }
    if (key === filter.key) return undefined;
    return { error: new AgentRuntimeCapabilityError(`Agent runner "${runner.id}" applies Extension Library items differently from runner "${filter.runner}", which this run's items were prepared for`, runtime.kind, 'skills') };
}

/** The workspace transport `runtime` (runner `runner`) would use for the spec, or why it cannot use one. */
/** Runner kinds whose runs launch through the remote runner protocol, which carries a repository clone only. */
const CLONE_ONLY_RUNNER_KINDS: ReadonlySet<string> = new Set(['remote', PLUGIN_PROVIDER_AGENT_RUNTIME]);

function workspaceModeOf(
    runner: AgentRunnerDefinition, runtime: ProviderAgentRuntime, spec: AgentRunSpec, deps: AgentRunPlacementDeps,
): { error: Error } | { mode: WorkspaceTransportMode | 'none' } {
    // A caller that reads files back from the workspace on the instance needs it bind-mounted there.
    if (spec.workspace.hostWorkspaceFor && !(runtime.capabilities.supportsBindMounts && runtimeWorkspaceTransports(runtime.capabilities).includes('bind'))) {
        return { error: new AgentRuntimeCapabilityError(`Agent runner "${runner.id}" cannot run ${spec.name}: it needs a workspace bind-mounted on the instance (${spec.workspace.hostWorkspaceFor}), which only the instance's Docker runner provides`, runtime.kind, 'bind_mounts') };
    }
    let mode: WorkspaceTransportMode | 'none';
    try {
        mode = spec.workspace.mode === 'none' ? 'none' : resolveWorkspaceTransportMode(spec, runtime.capabilities, deps.environment);
    } catch (error) { return { error: error as Error }; }
    if (mode !== 'none' && !runtimeWorkspaceTransports(runtime.capabilities).includes(mode)) {
        return { error: new Error(`Agent runtime "${runtime.kind}" cannot run the "${mode}" workspace transport for ${spec.name}`) };
    }
    // Reviews, plan generation and other analysis runs read a read-only workspace. Only a bind mount
    // enforces that; a clone transport refuses it at launch (see CloneWorkspaceTransport.prepare), so
    // the run belongs on a runner that binds, not on a remote one that would start a machine for it.
    if (mode === 'clone' && spec.workspace.readOnly) {
        return { error: new AgentRuntimeCapabilityError(`Agent runner "${runner.id}" cannot run ${spec.name}: it needs a read-only workspace, which only a runner that bind-mounts the workspace (the instance's Docker runner) enforces`, runtime.kind, 'read_only_workspace') };
    }
    // An enrolled or provider-backed runner runs a writable repository clone only (its launch refuses
    // anything else). A scratch analysis workspace (a review without the repository, for example) resolves
    // to no transport on it and would otherwise be refused only after a machine was started for it.
    if (mode !== 'clone' && CLONE_ONLY_RUNNER_KINDS.has(runner.kind)) {
        const needs = spec.workspace.readOnly ? 'a read-only workspace' : 'an analysis workspace without a repository clone';
        return { error: new AgentRuntimeCapabilityError(`Agent runner "${runner.id}" cannot run ${spec.name}: it needs ${needs}, which only a runner that bind-mounts the workspace (the instance's Docker runner) provides`, runtime.kind, 'read_only_workspace') };
    }
    return { mode };
}

/** Why `runtime` (runner `runner`) cannot run the spec, as the error the launch would throw; else the workspace transport it would use. */
async function refusalOf(
    runner: AgentRunnerDefinition, runtime: ProviderAgentRuntime, request: AgentRunPlacementRequest, deps: AgentRunPlacementDeps,
): Promise<{ error: Error } | { mode: WorkspaceTransportMode | 'none' }> {
    const { config, spec } = request;
    // e.g. a CLI version the runtime does not provide: refused, never run on another version.
    const configRefusal = runtime.unsupportedAgentConfig?.(config, spec);
    if (configRefusal) return { error: new AgentRuntimeCapabilityError(`Agent runtime "${runtime.kind}" cannot run ${spec.name}: ${configRefusal}`, runtime.kind, 'agent_config') };
    if (spec.network.restriction || spec.network.policy?.mode === 'restricted') await runtime.refreshNetworkCapability?.();
    const extensionRefusal = await extensionRefusalOf(runner, runtime, request, deps);
    if (extensionRefusal) return extensionRefusal;
    try { await deps.assertRuntimePackages(runtime, spec); } catch (error) { return { error: error as Error }; }
    const workspace = workspaceModeOf(runner, runtime, spec, deps);
    if ('error' in workspace) return workspace;
    const { mode } = workspace;
    // Bind mounts, MCP grant, restricted network: as checked at launch, on the spec the transport would launch.
    const workspaceFree = mode === 'none' && !spec.workspace.kind;
    try { deps.assertSupports(runtime, mode === 'bind' || workspaceFree ? spec : transportedSpec(spec)); }
    catch (error) { return { error: error as Error }; }
    if (deps.requireAdmission && !runtime.admission) {
        return { error: new AgentRuntimeCapabilityError(`Agent runtime "${runtime.kind}" (runner "${runner.id}") offers no admission hooks, so its runs cannot be bounded by the agent-run limit`, runtime.kind, 'agent_config') };
    }
    return { mode };
}

/**
 * The listed runners that can run `spec` (its network requirement already
 * attached), in order, and the reason of each one that cannot. Throws when
 * none can: a single listed runner throws its own refusal unchanged (as a
 * launch on that runner always has); a list throws {@link AgentRunPlacementError}
 * naming every runner's reason.
 */
export async function planAgentRunPlacement(request: AgentRunPlacementRequest, deps: AgentRunPlacementDeps): Promise<AgentRunPlacement> {
    const { listed, spec } = request;
    const placement: AgentRunPlacement = { candidates: [], refusals: [] };
    for (const entry of listed) {
        if (entry.refusal) {
            placement.refusals.push({ runner: entry.runner.id, reason: entry.refusal, error: new Error(entry.refusal) });
            continue;
        }
        const runtime = deps.runtimeFor(entry.runner);
        const outcome = await refusalOf(entry.runner, runtime, request, deps);
        if ('error' in outcome) placement.refusals.push({ runner: entry.runner.id, reason: reasonOf(outcome.error), error: outcome.error });
        else placement.candidates.push({ runner: entry.runner, runtime, mode: outcome.mode });
    }
    if (placement.candidates.length === 0) {
        if (listed.length === 1 && placement.refusals[0]) throw placement.refusals[0].error;
        throw new AgentRunPlacementError(spec, placement.refusals);
    }
    return preferConnected(placement, deps);
}

/**
 * Among several capable runners, an unreachable one is refused while another can be reached:
 * admission would otherwise hand the run a free slot on a runner asleep or stopped, and the
 * launch would fail instead of spilling down the list. With one candidate, or none reachable,
 * the candidates stay as they are and the launch reports the runner's own state.
 */
async function preferConnected(placement: AgentRunPlacement, deps: AgentRunPlacementDeps): Promise<AgentRunPlacement> {
    if (!deps.connected || placement.candidates.length < 2) return placement;
    const reachable = await Promise.all(placement.candidates.map(candidate =>
        deps.connected!(candidate.runner, candidate.runtime).catch(() => true)));
    if (!reachable.some(Boolean) || reachable.every(Boolean)) return placement;
    const candidates = placement.candidates.filter((_, index) => reachable[index]);
    const refusals = [...placement.refusals, ...placement.candidates.flatMap((candidate, index) => reachable[index] ? [] : [{
        runner: candidate.runner.id, reason: 'is not connected', error: new Error(`Runner ${candidate.runner.id} is not connected`),
    }])];
    return { candidates, refusals };
}
