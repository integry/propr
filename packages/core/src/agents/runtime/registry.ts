import { AGENT_EXECUTION_RUNTIME_LABELS } from '@propr/shared';
import { witnessIssueRuntime, type StopEvidence } from './issueExecutionEvidence.js';
import { extensionLaunchForRun } from '../../extensions/extensionLaunchContext.js';
import type { ExecutionResult } from '../../claude/docker/dockerExecutor.js';
import { createWorkspaceTransport, runWithWorkspaceTransport } from '../../git/workspaceTransport.js';
import { resolveWorkspaceTransportMode, runtimeWorkspaceTransports, WORKSPACE_TRANSPORT_ENV } from '../../git/workspaceTransportMode.js';
import { NetworkPolicyError, resolveAgentRunNetworkPolicy, sameNetworkPolicy } from '../../network/egressExecution.js';
import { stageAgentRunCredentials } from '../credentials/hostCredentialStaging.js';
import type { AgentConfig, AgentType } from '../types.js';
import { agentRunSpecNetworkPolicy, assertAgentRunNetworkRepresentationsAgree, isValidRestrictedAgentRunNetworkPolicy, sameAgentRunNetworkPolicy, withAgentRunNetworkPolicy } from './agentRunNetworkPolicy.js';
import { withComputeCost } from './computeUsage.js';
import { DOCKER_RUNTIME_CAPABILITIES, DockerRuntime, type AgentRunOptions } from './dockerRuntime.js';
import { FlyMachinesRuntime } from './flyMachinesRuntime.js';
import { SpritesRuntime } from './spritesRuntime.js';
import { AgentRuntimeCapabilityError, extensionLaunchRefusal, runtimeAppliesAnyExtension, type AgentRuntimeCapability, type ExtensionRuntime } from './extensionCapabilities.js';
import type { AgentRunConfigSelection, AgentRunHandle, AgentRunNetworkRestriction, AgentRunSpec, AgentRuntime, AgentRuntimeCapabilities } from './types.js';
import { watchRemoteRunStops } from './remoteRunStop.js';

import { AGENT_RUNTIME_ENV, DEFAULT_AGENT_RUNTIME, FLY_MACHINES_AGENT_RUNTIME, SPRITES_AGENT_RUNTIME, noteAgentRuntimeRegistered, selectedAgentRuntimeName } from './runtimeSelection.js';
export { AGENT_RUNTIME_ENV, DEFAULT_AGENT_RUNTIME, FLY_MACHINES_AGENT_RUNTIME, SPRITES_AGENT_RUNTIME };

/** Every runtime accepts the same launch options and settles with the executor result shape. */
export type ProviderAgentRuntime = AgentRuntime<AgentRunOptions, ExecutionResult>;
export type AgentRuntimeFactory = () => ProviderAgentRuntime;

type RegisteredCapabilities = Pick<AgentRuntimeCapabilities, 'extensions' | 'supportsRuntimePackages'>;
type RuntimePackagesRuntime = { kind: string; capabilities: Pick<AgentRuntimeCapabilities, 'supportsRuntimePackages'> };
const registrations = new Map<string, { factory: AgentRuntimeFactory; capabilities?: RegisteredCapabilities }>([
    [DEFAULT_AGENT_RUNTIME, { factory: () => new DockerRuntime(), capabilities: DOCKER_RUNTIME_CAPABILITIES }],
    [FLY_MACHINES_AGENT_RUNTIME, { factory: () => new FlyMachinesRuntime(), capabilities: FlyMachinesRuntime.capabilities }],
    [SPRITES_AGENT_RUNTIME, { factory: () => new SpritesRuntime(), capabilities: SpritesRuntime.capabilities }],
]);
const instances = new Map<string, ProviderAgentRuntime>();

const RUNTIME_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** Register (or replace) a runtime implementation under `kind`. */
export function registerAgentRuntime(kind: string, factory: AgentRuntimeFactory): void {
    if (!RUNTIME_NAME_PATTERN.test(kind)) throw new Error(`Invalid agent runtime name: ${kind}`);
    registrations.set(kind, { factory });
    instances.delete(kind);
    noteAgentRuntimeRegistered(kind);
}

export async function closeAgentRuntimes(): Promise<void> {
    const runtimes = [...instances.values()];
    instances.clear();
    await Promise.all(runtimes.map(runtime => runtime.close?.()));
}

export function registeredAgentRuntimes(): string[] {
    return [...registrations.keys()];
}

/**
 * The runtime an agent runs on: its own `runtime` setting, else
 * `PROPR_AGENT_RUNTIME`, else Docker. Unknown names fail loudly rather than
 * silently falling back to a different isolation boundary.
 */
export function resolveAgentRuntimeKind(
    config?: Pick<AgentConfig, 'runtime'> | null,
    environment: NodeJS.ProcessEnv = process.env,
): string {
    const kind = selectedAgentRuntimeName(config, environment);
    if (!registrations.has(kind)) {
        throw new Error(`Unknown agent runtime "${kind}" (set by ${config?.runtime?.trim() ? 'agent configuration' : AGENT_RUNTIME_ENV}); available: ${registeredAgentRuntimes().join(', ')}`);
    }
    return kind;
}

export function getAgentRuntime(
    config?: Pick<AgentConfig, 'runtime'> | null,
    environment: NodeJS.ProcessEnv = process.env,
): ProviderAgentRuntime {
    const kind = resolveAgentRuntimeKind(config, environment);
    let runtime = instances.get(kind);
    if (!runtime) {
        runtime = registrations.get(kind)!.factory();
        instances.set(kind, runtime);
    }
    return runtime;
}

export { AgentRuntimeCapabilityError, type AgentRuntimeCapability };

/**
 * Why explicitly added library items cannot run on the configured runtime, or
 * undefined. The API cannot tell which classes a run will resolve, so it
 * refuses only a runtime that applies none; the worker refuses the rest at
 * launch, naming the item.
 */
export function configuredExtensionRefusal(kind: string): string | undefined {
    // The API has no worker capability report. A worker-selected or custom runtime checks at launch.
    const capabilities = registrations.get(kind)?.capabilities;
    if (capabilities) return extensionRuntimeRefusal({ kind, capabilities });
}

export function extensionRuntimeRefusal(runtime: ExtensionRuntime): string | undefined {
    if (runtimeAppliesAnyExtension(runtime)) return undefined;
    return `Agent runtime "${runtime.kind}" does not support extensions. Choose a runtime that supports extensions (docker).`;
}

/** Runtimes that install the configured runtime packages, for refusal messages. */
function runtimePackageRuntimes(): string[] {
    return [...registrations].filter(([kind, { capabilities }]) => capabilities?.supportsRuntimePackages ?? kind === DEFAULT_AGENT_RUNTIME).map(([kind]) => kind);
}

/**
 * The refusal a run gets when instance runtime packages are configured and its
 * runtime cannot install them, or undefined. Refused rather than started
 * without the packages, which would fail mid-task instead.
 */
export function runtimePackagesRefusal(runtime: RuntimePackagesRuntime, packages: readonly string[]): string | undefined {
    if (packages.length === 0) return undefined;
    if (runtime.capabilities.supportsRuntimePackages ?? (runtime.kind === DEFAULT_AGENT_RUNTIME)) return undefined;
    const shown = packages.slice(0, 5).join(', ') + (packages.length > 5 ? `, and ${packages.length - 5} more` : '');
    return `Agent runtime "${runtime.kind}" cannot install the configured runtime packages (${shown}). Choose a runtime that applies runtime packages (${runtimePackageRuntimes().join(', ')}), remove the packages in Settings, or install them per repository in .propr/setup.sh.`;
}

/** Refuse a run whose runtime cannot install the configured runtime packages; reads them only for such runtimes. */
export async function assertRuntimePackagesSupported(
    runtime: Pick<ProviderAgentRuntime, 'kind' | 'capabilities'>, spec: Pick<AgentRunSpec, 'name'>,
    loadPackages?: () => Promise<readonly string[]>,
): Promise<void> {
    if (runtime.capabilities.supportsRuntimePackages ?? (runtime.kind === DEFAULT_AGENT_RUNTIME)) return;
    const load = loadPackages ?? (await import('./agentRuntimePackageProfile.js')).loadConfiguredAgentRuntimePackages;
    const refusal = runtimePackagesRefusal(runtime, await load());
    if (refusal) throw new AgentRuntimeCapabilityError(`${refusal} (run ${spec.name})`, runtime.kind, 'runtime_packages');
}

/** Absent `supportsMcpReachableUrl` counts as supported. */
export function runtimeSupportsMcpReachableUrl(capabilities: AgentRuntimeCapabilities): boolean {
    return capabilities.supportsMcpReachableUrl !== false;
}

/** The refusal a restricted run gets on this runtime, or undefined when it can enforce restricted mode. */
export function restrictedNetworkRefusal(runtime: Pick<ProviderAgentRuntime, 'kind' | 'capabilities'>, source?: string): string | undefined {
    if (runtime.capabilities.supportsRestrictedNetwork) return undefined;
    return `Agent runtime "${runtime.kind}" cannot enforce the restricted network policy${source ? ` (${source})` : ''}: it declares no way to confine outbound traffic to the allowlist, so restricted runs are refused instead of running with open networking. Use a runtime that supports restricted networking (docker or sprites), or set the network mode to open.`;
}

/** A runtime without bind mounts must provide every bind another way (uploads, broker copies), or the run is refused. */
function assertMountsProvided(runtime: ProviderAgentRuntime, spec: AgentRunSpec): void {
    for (const mount of spec.mounts) {
        if (mount.type !== 'bind') continue;
        const reason = runtime.unsupportedMount ? runtime.unsupportedMount(mount) : 'cannot bind-mount the workspace or credentials';
        if (reason) throw new AgentRuntimeCapabilityError(`Agent runtime "${runtime.kind}" ${reason} for ${spec.name}`, runtime.kind, 'bind_mounts');
    }
}

function assertMcpGrantSupported(runtime: ProviderAgentRuntime, spec: AgentRunSpec): void {
    const { capabilities, kind } = runtime;
    const grant = spec.mcpGrant;
    if (!grant) return;
    if ((grant.network || grant.transport === 'private-network') && !capabilities.supportsMcpPrivateNetwork) {
        throw new AgentRuntimeCapabilityError(`Agent runtime "${kind}" cannot join MCP network "${grant.network ?? 'unnamed'}" for ${spec.name}; set PROPR_AGENT_MCP_URL (without PROPR_AGENT_DOCKER_NETWORK) or API_PUBLIC_URL so the run reaches ProPR MCP at a reachable URL with its per-run token`, kind, 'mcp_private_network');
    }
    if (grant.transport === 'reachable-url' && !runtimeSupportsMcpReachableUrl(capabilities)) {
        throw new AgentRuntimeCapabilityError(`Agent runtime "${kind}" cannot reach the ProPR MCP endpoint at a reachable URL for ${spec.name}`, kind, 'mcp_reachable_url');
    }
    if (grant.transport === 'ssh-reverse-forward' && !capabilities.supportsMcpReverseForward) {
        throw new AgentRuntimeCapabilityError(`Agent runtime "${kind}" cannot carry ProPR MCP over an SSH reverse forward for ${spec.name}`, kind, 'mcp_reverse_forward');
    }
}

/** Refuse a spec the runtime cannot honour instead of running it with weaker isolation. */
export function assertAgentRuntimeSupports(runtime: ProviderAgentRuntime, spec: AgentRunSpec): void {
    const { capabilities, kind } = runtime;
    if (!capabilities.supportsBindMounts) assertMountsProvided(runtime, spec);
    const transport = spec.workspace.mode;
    if (transport && transport !== 'none' && !runtimeWorkspaceTransports(capabilities).includes(transport)) {
        throw new Error(`Agent runtime "${kind}" cannot run the "${transport}" workspace transport for ${spec.name}`);
    }
    assertMcpGrantSupported(runtime, spec);
    const restricted = spec.network.restriction ?? (spec.network.policy?.mode === 'restricted' ? spec.network.policy : undefined);
    const refusal = restricted ? restrictedNetworkRefusal(runtime, restricted.source) : undefined;
    if (refusal) throw new AgentRuntimeCapabilityError(`${refusal} (run ${spec.name})`, kind, 'restricted_network');
}

/**
 * The spec with the effective network requirement attached: the run's
 * restricted policy, or the enforced instance policy outside any run, plus
 * the runtime-neutral `spec.network.policy` (mode and complete
 * host/port allowlist) derived from it. Resolved
 * before dispatch so every runtime sees it, not only the Docker executor.
 *
 * A restriction the spec already carries stays binding: a restricted
 * `network.policy` beside it must be the policy derived from it, or the run is
 * refused. The restriction is kept as is when
 * no policy applies or the applying policy is the same, and a different
 * applying policy refuses the run rather than replacing either allowlist. As
 * at launch, an exemption reason does not lift a spec's own restriction, so
 * the comparison uses the policy that applies without it.
 *
 * A spec carrying only a restricted `network.policy` (no restriction) is
 * binding the same way: it is validated and kept, never normalized to open.
 * When a policy applies at launch it must produce the same allowlist (the
 * restriction is then attached so Docker's proxy can enforce it); a
 * different one refuses the run.
 */
export async function withAgentRunNetworkRequirement(spec: AgentRunSpec, options: Pick<AgentRunOptions, 'networkPolicyExempt'> = {}): Promise<AgentRunSpec> {
    const explicit = spec.network.restriction;
    if (explicit) {
        assertAgentRunNetworkRepresentationsAgree(spec);
        const applicable = await resolveAgentRunNetworkPolicy();
        if (applicable && !sameNetworkPolicy(applicable, explicit)) {
            throw new NetworkPolicyError(`Agent run ${spec.name} carries a restricted network policy (${explicit.source}) that differs from the policy applying at launch (${applicable.source})`);
        }
        return withAgentRunNetworkPolicy(spec);
    }
    const supplied = spec.network.policy;
    if (supplied?.mode === 'restricted') {
        if (!isValidRestrictedAgentRunNetworkPolicy(supplied)) {
            throw new NetworkPolicyError(`Agent run ${spec.name} carries a malformed restricted network policy`);
        }
        const applicable = await resolveAgentRunNetworkPolicy();
        if (!applicable) return spec;
        if (!sameAgentRunNetworkPolicy(agentRunSpecNetworkPolicy(spec, applicable as AgentRunNetworkRestriction), supplied)) {
            throw new NetworkPolicyError(`Agent run ${spec.name} carries a restricted network policy${supplied.source ? ` (${supplied.source})` : ''} that differs from the policy applying at launch (${applicable.source})`);
        }
        return { ...spec, network: { ...spec.network, restriction: applicable as AgentRunNetworkRestriction } };
    }
    const policy = await resolveAgentRunNetworkPolicy(options.networkPolicyExempt);
    if (!policy) return withAgentRunNetworkPolicy(spec);
    return withAgentRunNetworkPolicy({ ...spec, network: { ...spec.network, restriction: policy as AgentRunNetworkRestriction } });
}

/**
 * Start a provider run on the agent's runtime and wait for its outcome. The
 * workspace reaches the run through its transport: bind-mounted (the
 * default where the runtime can), or cloned in the sandbox with the result
 * applied back to the worker worktree before this resolves.
 */
export async function runAgent(
    config: AgentRunConfigSelection | null | undefined,
    spec: AgentRunSpec,
    options: AgentRunOptions,
    hooks?: {
        /** Receives the run's handle once it is started: its live output, and `interrupt()` where the runtime offers it. */
        onStart?: (handle: AgentRunHandle<ExecutionResult>) => void;
    },
): Promise<ExecutionResult> {
    return witnessIssueRuntime(options.taskId, spec.workspace.readOnly ? undefined : options.worktreePath || spec.workspace.hostPath,
        (observe, starting) => runProviderAgent(config, spec, options, { witness: { observe, starting }, onStart: hooks?.onStart }));
}

type RunWitness = { observe: StopEvidence; starting: () => void };

async function runProviderAgent(
    config: AgentRunConfigSelection | null | undefined,
    spec: AgentRunSpec,
    options: AgentRunOptions,
    { witness, onStart: onRunStart }: { witness: RunWitness; onStart?: (handle: AgentRunHandle<ExecutionResult>) => void },
): Promise<ExecutionResult> {
    const runtime = getAgentRuntime(config);
    // e.g. a CLI version the runtime does not provide: refused, never run on another version.
    const configRefusal = runtime.unsupportedAgentConfig?.(config ?? null, spec);
    if (configRefusal) throw new AgentRuntimeCapabilityError(`Agent runtime "${runtime.kind}" cannot run ${spec.name}: ${configRefusal}`, runtime.kind, 'agent_config');
    // Library items were already filtered for this runtime; this fences a launch that still carries a class it cannot apply.
    const extension = extensionLaunchForRun(runtime.kind, [], { ...options, agentRun: { spec } });
    const extensionRefusal = extension && extensionLaunchRefusal(runtime, extension.requires);
    if (extensionRefusal) throw extensionRefusal;
    await assertRuntimePackagesSupported(runtime, spec);
    const resolved = await withAgentRunNetworkRequirement(spec, options);
    const mode = spec.workspace.mode === 'none' ? 'none' : resolveWorkspaceTransportMode(resolved, runtime.capabilities);
    if (mode !== 'none' && !runtimeWorkspaceTransports(runtime.capabilities).includes(mode)) {
        throw new Error(`Agent runtime "${runtime.kind}" cannot run the "${mode}" workspace transport for ${resolved.name}`);
    }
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
    try {
        const runSpec = staged?.spec ?? resolved;
        const runOptions = staged && Object.keys(staged.secretEnv).length > 0
            ? { ...stops.options, extraEnvVars: { ...options.extraEnvVars, ...staged.secretEnv } }
            : stops.options;
        return await runProviderTransport({ runtime, spec: runSpec, options: runOptions, mode, watch: onStart, witness });
    } finally {
        await stops.close();
        await staged?.complete();
    }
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
        beforeStart: witness.starting,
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
 * Stop requests for a task's run on a runtime whose handle can interrupt it
 * (Sprites, Fly Machines). Docker runs watch them in the executor (the abort
 * checker kills the container); a remote run has no local process, so without
 * this a pause, input, model change or withdrawn comment would wait for the
 * agent to end on its own. See {@link watchRemoteRunStops}.
 */
function remoteRunStops(runtime: AgentRuntime, options: AgentRunOptions): {
    options: AgentRunOptions; watch(handle: AgentRunHandle): void; close(): Promise<void>;
} {
    const taskId = options.taskId;
    if (!taskId || runtime.capabilities.supportsBindMounts) return { options, watch: () => {}, close: async () => {} };
    const aborted = new AbortController();
    const closers: Array<() => Promise<void>> = [];
    return {
        options: { ...options, signal: options.signal ? AbortSignal.any([options.signal, aborted.signal]) : aborted.signal },
        watch: handle => {
            if (!handle.interrupt) return;
            closers.push(watchRemoteRunStops(taskId, { interrupt: () => handle.interrupt!() }, reason => aborted.abort(reason)));
        },
        close: async () => { await Promise.all(closers.map(close => close())); },
    };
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

/**
 * Agent types whose goals run on runtimes without bind mounts (Sprites, Fly
 * Machines). There every goal step is one ordinary run through the clone
 * workspace transport: input, pause, cancel and model changes apply at the
 * next boundary, and the provider session travels with each step (see
 * goalSessionState.ts).
 *
 * - Pi: each step is one whole-session run (`--session-id`, then `--session`).
 * - Antigravity CLI: each invocation of the native `/goal` conversation is one
 *   run; a boundary interrupts it and the next run resumes the same
 *   conversation (`--conversation`), its conversation store carried along
 *   (see antigravityGoalStore.ts).
 *
 * Claude Code and Codex have boundary steps too (claudeRemoteGoal.ts,
 * codexRemoteGoal.ts), but they stay out of this list, and keep their
 * refusal, until the spike on a real Sprite and a real Fly Machine and the
 * live runtime suite pass for that CLI: that their sessions survive SIGINT,
 * resume from the carried files, and fit the carry cap after a long goal
 * (see {@link REMOTE_GOAL_UNVERIFIED_AGENT_TYPES}).
 *
 * On Docker, Claude Code and Codex goals keep one live session with stdin open,
 * so corrections reach the running turn.
 */
export const REMOTE_GOAL_AGENT_TYPES: readonly AgentType[] = Object.freeze(['pi', 'antigravity']);
/**
 * Goal agents whose boundary steps exist but have not yet been verified on a
 * real Sprite and Fly Machine. Move one into {@link REMOTE_GOAL_AGENT_TYPES}
 * only once its spike and live runtime suite have passed.
 */
const REMOTE_GOAL_UNVERIFIED_AGENT_TYPES: readonly AgentType[] = Object.freeze(['claude', 'codex']);
/**
 * Comma-separated agent types from {@link REMOTE_GOAL_UNVERIFIED_AGENT_TYPES}
 * whose remote goals a verification run (the spike, the live runtime suite)
 * opts into. Not for production: unset, they stay refused.
 */
export const REMOTE_GOAL_VERIFICATION_ENV = 'PROPR_REMOTE_GOAL_VERIFY_AGENTS';

/** The agent types whose goals run on Sprites and Fly Machines, with any verification opt-in. */
function remoteGoalAgentTypes(environment: NodeJS.ProcessEnv): readonly AgentType[] {
    const opted = (environment[REMOTE_GOAL_VERIFICATION_ENV] ?? '').split(',').map(type => type.trim());
    const verifying = REMOTE_GOAL_UNVERIFIED_AGENT_TYPES.filter(type => opted.includes(type));
    return verifying.length ? [...verifying, ...REMOTE_GOAL_AGENT_TYPES] : REMOTE_GOAL_AGENT_TYPES;
}
const REMOTE_GOAL_RUNTIMES: readonly string[] = Object.freeze([SPRITES_AGENT_RUNTIME, FLY_MACHINES_AGENT_RUNTIME]);
const GOAL_AGENT_LABELS: Readonly<Record<string, string>> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity CLI', pi: 'Pi' };
/** The agent types with a goal-session execution path (OpenCode and Mistral Vibe have none). */
const GOAL_AGENT_TYPES: readonly AgentType[] = Object.freeze(['claude', 'codex', 'antigravity', 'pi']);
const runtimeLabel = (kind: string) => AGENT_EXECUTION_RUNTIME_LABELS[kind] ?? kind;

/** Whether `kind` runs goals as boundary steps (no bind-mounted goal workspace, no live stdin). */
export function isRemoteGoalRuntime(kind: string): boolean {
    return REMOTE_GOAL_RUNTIMES.includes(kind);
}

/**
 * Whether a goal for this agent runs as boundary steps on Sprites or Fly
 * Machines. A Pi step is assigned its provider session before it starts
 * (`--session-id`) and reports it only after the run returns, so a running
 * step can be interrupted and resumed before any session ID is saved. An
 * Antigravity goal steers its own boundaries (it has native goal control), so
 * the goal routes never stop its steps. False when the runtime cannot be
 * resolved: the goal then keeps Docker's rules.
 */
export function runsRemoteGoalSteps(
    config: (Pick<AgentConfig, 'runtime'> & Partial<Pick<AgentConfig, 'type'>>) | null | undefined,
    environment: NodeJS.ProcessEnv = process.env,
): boolean {
    if (!config?.type || !(remoteGoalAgentTypes(environment) as readonly string[]).includes(config.type)) return false;
    try {
        return isRemoteGoalRuntime(resolveAgentRuntimeKind(config, environment));
    } catch {
        return false;
    }
}

/** The agent types whose goals `kind` runs; empty when it runs none. */
export function goalRuntimeAgentTypes(kind: string, environment: NodeJS.ProcessEnv = process.env): readonly AgentType[] {
    if (isRemoteGoalRuntime(kind)) return nativeGoalRuntimeRefusal(kind, environment, REMOTE_GOAL_AGENT_TYPES[0]) ? [] : remoteGoalAgentTypes(environment);
    return nativeGoalRuntimeRefusal(kind, environment) ? [] : GOAL_AGENT_TYPES;
}

function remoteGoalRuntimeRefusal(kind: string, agentType: string | undefined, environment: NodeJS.ProcessEnv): string | undefined {
    const agentTypes = remoteGoalAgentTypes(environment);
    if (!agentType || !(agentTypes as readonly string[]).includes(agentType)) {
        const runtime = runtimeLabel(kind);
        const supported = agentTypes.map(type => GOAL_AGENT_LABELS[type]).join(', ');
        if (!agentType) return `Goals on ${runtime} run only for ${supported}; the agent type was not given`;
        if ((REMOTE_GOAL_UNVERIFIED_AGENT_TYPES as readonly string[]).includes(agentType)) {
            return `${GOAL_AGENT_LABELS[agentType]} goals are not available on ${runtime} yet: its boundary-mode goal steps have not been verified on a real ${runtime} run. `
                + `Run its goals on Docker; on ${runtime} goals run for ${supported}.`;
        }
        return `${GOAL_AGENT_LABELS[agentType] ?? agentType} goals are not available on ${runtime}. `
            + `Run its goals on Docker; on ${runtime} goals run for ${supported}.`;
    }
    const { capabilities } = getAgentRuntime({ runtime: kind });
    if (!runtimeWorkspaceTransports(capabilities).includes('clone')) {
        return `Goal sessions on ${runtimeLabel(kind)} need the clone workspace transport`;
    }
}

/**
 * The refusal for a runtime with no goal path, naming only the runtimes that
 * run goals for `agentType`: Docker for every goal-capable agent, plus Sprites
 * and Fly Machines for {@link REMOTE_GOAL_AGENT_TYPES}.
 */
function unsupportedGoalRuntimeRefusal(kind: string, agentType: string | undefined, environment: NodeJS.ProcessEnv): string {
    if (agentType && (remoteGoalAgentTypes(environment) as readonly string[]).includes(agentType)) {
        return `${GOAL_AGENT_LABELS[agentType] ?? agentType} goal sessions support only the "${DEFAULT_AGENT_RUNTIME}", "${SPRITES_AGENT_RUNTIME}" and "${FLY_MACHINES_AGENT_RUNTIME}" agent runtimes; "${kind}" is selected`;
    }
    const subject = agentType ? `${GOAL_AGENT_LABELS[agentType] ?? agentType} goal sessions` : 'Native goal sessions';
    return `${subject} support only the "${DEFAULT_AGENT_RUNTIME}" agent runtime; "${kind}" is selected`;
}

/**
 * Whether a goal for `agentType` can run on runtime `kind`. Resolve the
 * selection before every launch (unknown names fail there) and refuse rather
 * than silently using another runtime.
 *
 * Docker runs every goal-capable agent with a bind-mounted workspace and live
 * steering. Sprites and Fly Machines run the agents in
 * {@link REMOTE_GOAL_AGENT_TYPES} as boundary steps.
 */
export function nativeGoalRuntimeRefusal(
    kind: string,
    environment: NodeJS.ProcessEnv = process.env,
    agentType?: string,
): string | undefined {
    if (isRemoteGoalRuntime(kind) && registrations.has(kind)) return remoteGoalRuntimeRefusal(kind, agentType, environment);
    if (kind !== DEFAULT_AGENT_RUNTIME) return unsupportedGoalRuntimeRefusal(kind, agentType, environment);
    const { capabilities } = getAgentRuntime({ runtime: kind });
    if (!capabilities.supportsBindMounts || !runtimeWorkspaceTransports(capabilities).includes('bind')) {
        return 'Native goal sessions need a runtime that can bind-mount the workspace';
    }
    const workspaceTransport = environment[WORKSPACE_TRANSPORT_ENV]?.trim();
    if (workspaceTransport && workspaceTransport.toLowerCase() !== 'bind') {
        return `Native goal sessions support only the "bind" workspace transport; ${WORKSPACE_TRANSPORT_ENV}=${environment[WORKSPACE_TRANSPORT_ENV]} is set`;
    }
}

export function assertNativeGoalRuntime(
    config?: (Pick<AgentConfig, 'runtime'> & Partial<Pick<AgentConfig, 'type'>>) | null,
    environment: NodeJS.ProcessEnv = process.env,
): void {
    const refusal = nativeGoalRuntimeRefusal(resolveAgentRuntimeKind(config, environment), environment, config?.type);
    if (refusal) throw new Error(refusal);
}
