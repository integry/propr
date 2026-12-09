import type { ExecutionResult } from '../../claude/docker/dockerExecutor.js';
import { createWorkspaceTransport, runWithWorkspaceTransport } from '../../git/workspaceTransport.js';
import { runtimeWorkspaceTransports, WORKSPACE_TRANSPORT_ENV } from '../../git/workspaceTransportMode.js';
import { NetworkPolicyError, resolveAgentRunNetworkPolicy, sameNetworkPolicy } from '../../network/egressExecution.js';
import { stageAgentRunCredentials } from '../credentials/hostCredentialStaging.js';
import type { AgentConfig } from '../types.js';
import { agentRunSpecNetworkPolicy, assertAgentRunNetworkRepresentationsAgree, isValidRestrictedAgentRunNetworkPolicy, sameAgentRunNetworkPolicy, withAgentRunNetworkPolicy } from './agentRunNetworkPolicy.js';
import { withComputeCost } from './computeUsage.js';
import { DOCKER_RUNTIME_CAPABILITIES, DockerRuntime, type AgentRunOptions } from './dockerRuntime.js';
import { FlyMachinesRuntime } from './flyMachinesRuntime.js';
import { SpritesRuntime } from './spritesRuntime.js';
import { AgentRuntimeCapabilityError, runtimeAppliesAnyExtension, type AgentRuntimeCapability, type ExtensionRuntime } from './extensionCapabilities.js';
import type { AgentExecutionAdmission, AgentRunConfigSelection, AgentRunNetworkRestriction, AgentRunSpec, AgentRuntime, AgentRuntimeCapabilities, AgentRuntimeCapacity, WorkspaceTransportMode } from './types.js';
import { effectiveAgentRunnerLimit } from './agentRunnerLimits.js';
import { flyMachinesMax } from './fly/capacity.js';
import type { AdmissionRunnerHooks, AdmissionRunnerRef } from '../agentRunAdmission.js';
import { placedAgentAdmission, type AgentExecutionHold } from '../agentRunAdmissionHold.js';
import { AgentRunnerListAdmissionError, planAgentRunPlacement } from './agentRunPlacement.js';
import { admissionHooksOf, admitPlacedRun, loadAdmission, loadRuntimePackagesOnce, notePlacement, withAdmissionDeadline, withPlacedRunner } from './agentRunPlacementLaunch.js';
import logger from '../../utils/logger.js';

import { isBuiltInAgentRunnerId, type AgentRunnerDefinition } from '@propr/shared';
import {
    AGENT_RUNTIME_ENV, DEFAULT_AGENT_RUNTIME, FLY_MACHINES_AGENT_RUNTIME, SPRITES_AGENT_RUNTIME,
    agentRunnerEnvironment, agentRunnerKind, agentRuntimeConfigured, noteAgentRuntimeRegistered, onAgentRunnerDefinitionsChange, operatorAgentRunner, operatorAgentRunners, selectedAgentRuntimeNames,
} from './runtimeSelection.js';
export { AGENT_RUNTIME_ENV, DEFAULT_AGENT_RUNTIME, FLY_MACHINES_AGENT_RUNTIME, SPRITES_AGENT_RUNTIME, agentRunnerEnvironment };

/** Every runtime accepts the same launch options and settles with the executor result shape. */
export type ProviderAgentRuntime = AgentRuntime<AgentRunOptions, ExecutionResult>;
/** Builds one runtime instance for a runner of the factory's kind, from that runner's settings. */
export type AgentRuntimeFactory = (runner: AgentRunnerDefinition) => ProviderAgentRuntime;

type RegisteredCapabilities = Pick<AgentRuntimeCapabilities, 'extensions' | 'supportsRuntimePackages'>;
type RuntimePackagesRuntime = { kind: string; capabilities: Pick<AgentRuntimeCapabilities, 'supportsRuntimePackages'> };

const registrations = new Map<string, { factory: AgentRuntimeFactory; capabilities?: RegisteredCapabilities }>([
    [DEFAULT_AGENT_RUNTIME, { factory: runner => new DockerRuntime(runtime => effectiveAdmissionRunnerRef(runner, runtime)), capabilities: DOCKER_RUNTIME_CAPABILITIES }],
    [FLY_MACHINES_AGENT_RUNTIME, { factory: runner => new FlyMachinesRuntime(undefined, agentRunnerEnvironment(runner), undefined,
        { runner: { id: runner.id, operatorLimit: () => currentOperatorLimit(runner) } }), capabilities: FlyMachinesRuntime.capabilities }],
    [SPRITES_AGENT_RUNTIME, { factory: runner => new SpritesRuntime(undefined, agentRunnerEnvironment(runner)), capabilities: SpritesRuntime.capabilities }],
]);
/** One runtime instance per runner id, with the definition it was built from. */
const instances = new Map<string, { runtime: ProviderAgentRuntime; runner: AgentRunnerDefinition }>();

const RUNTIME_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** Closes of retired instances still in flight; shutdown waits for them as for cached instances. */
const retiring = new Set<Promise<void>>();

function retireInstance(id: string): void {
    const entry = instances.get(id);
    if (!entry) return;
    instances.delete(id);
    const closing: Promise<void> = Promise.resolve()
        .then(() => entry.runtime.close?.())
        .then(() => undefined, () => undefined)
        .finally(() => retiring.delete(closing));
    retiring.add(closing);
}

const sameRunner = (a: AgentRunnerDefinition | undefined, b: AgentRunnerDefinition | undefined) => JSON.stringify(a) === JSON.stringify(b);

// A settings update that changes or removes an operator runner closes its instance; the next launch builds a new one.
onAgentRunnerDefinitionsChange(previous => {
    for (const id of new Set([...previous.keys(), ...operatorAgentRunners().map(runner => runner.id)])) {
        if (!sameRunner(previous.get(id), operatorAgentRunner(id))) retireInstance(id);
    }
});

/** Register (or replace) a runtime implementation under `kind`. Every runner of that kind is rebuilt on next use. */
export function registerAgentRuntime(kind: string, factory: AgentRuntimeFactory): void {
    if (!RUNTIME_NAME_PATTERN.test(kind)) throw new Error(`Invalid agent runtime name: ${kind}`);
    registrations.set(kind, { factory });
    for (const [id, entry] of [...instances]) if (entry.runner.kind === kind) instances.delete(id);
    noteAgentRuntimeRegistered(kind);
}

/** Close every runner's runtime instance (worker shutdown), including retired instances still closing. */
export async function closeAgentRuntimes(): Promise<void> {
    const runtimes = [...instances.values()].map(entry => entry.runtime);
    instances.clear();
    await Promise.all([...runtimes.map(runtime => runtime.close?.()), ...retiring]);
}

/** The registered runtime kinds. */
export function registeredAgentRuntimes(): string[] {
    return [...registrations.keys()];
}

/**
 * Every runner: one implicit runner per registered kind (id equal to kind,
 * configured from the environment; this includes the built-in `docker`,
 * `sprites` and `fly-machines`), then the operator-defined runners.
 */
export function agentRunners(): AgentRunnerDefinition[] {
    const implicit = registeredAgentRuntimes().filter(kind => !operatorAgentRunner(kind))
        .map(kind => {
            const limit = seededRunnerLimit(kind);
            return { id: kind, kind, settings: {}, enabled: true, ...(isBuiltInAgentRunnerId(kind) && { builtIn: true }), ...(limit !== undefined && { limit }) };
        });
    return [...implicit, ...operatorAgentRunners()];
}

/**
 * The operator limit the environment seeds on an implicit built-in runner:
 * `PROPR_FLY_MACHINES_MAX` for Fly Machines. Sprites and Docker seed none:
 * the Sprites task pool size can be raised in Settings, and Docker's limit is
 * inferred from its daemon. A malformed value seeds nothing (the runtime
 * itself refuses it).
 */
function seededRunnerLimit(kind: string): number | undefined {
    if (kind !== FLY_MACHINES_AGENT_RUNTIME) return undefined;
    try { return flyMachinesMax(process.env); } catch { return undefined; }
}

/** The operator limit of runner `runner.id` now: definitions reload without a restart, so waiters see a change. */
function currentOperatorLimit(runner: Pick<AgentRunnerDefinition, 'id' | 'limit'>): number | undefined {
    const current = agentRunners().find(candidate => candidate.id === runner.id);
    return current ? current.limit : runner.limit;
}

/** What a runner infers it can hold; a runtime without `capacity()` infers no limit. */
export async function agentRunnerCapacity(runtime: Pick<AgentRuntime, 'capacity'>): Promise<AgentRuntimeCapacity> {
    return runtime.capacity ? runtime.capacity() : { limit: null, source: 'the runtime infers no limit' };
}

/**
 * The limit admission enforces on runner `runner`: the lower of the limit
 * its runtime infers and the operator limit on its definition, read again
 * before every acquire (so a change applies to waiters, and lowering it below
 * the running count stops nothing: nothing more is admitted until the count
 * is under it). Undefined when neither bounds it.
 */
export async function effectiveAgentRunnerLimitOf(runner: Pick<AgentRunnerDefinition, 'id' | 'limit'>, runtime?: Pick<AgentRuntime, 'capacity'>): Promise<number | undefined> {
    const inferred = runtime ? (await agentRunnerCapacity(runtime)).limit : null;
    return effectiveAgentRunnerLimit(inferred, currentOperatorLimit(runner));
}

/** The runner reference every acquire on it is charged with: its id and its effective limit (see `effectiveAgentRunnerLimitOf`). */
export function effectiveAdmissionRunnerRef(runner: Pick<AgentRunnerDefinition, 'id' | 'limit'>, runtime?: Pick<AgentRuntime, 'capacity'>): AdmissionRunnerRef {
    return { ...admissionRunnerRef(runner), refreshLimit: () => effectiveAgentRunnerLimitOf(runner, runtime) };
}

/** A listed runner whose definition is known, with why it refuses new launches (disabled), if it does. */
export interface ListedAgentRunner { runner: AgentRunnerDefinition; refusal?: string }

/**
 * The runners an agent lists, in order of preference: its own `runtime`
 * setting (one id or an ordered list), else `PROPR_AGENT_RUNTIME` (one id or a
 * comma-separated list), else Docker. Unknown ids and runners of an
 * unregistered kind fail loudly rather than silently falling back to a
 * different isolation boundary; a disabled runner is kept with its refusal so
 * placement can name it.
 */
export function resolveAgentRunnerList(
    config?: Pick<AgentConfig, 'runtime'> | null,
    environment: NodeJS.ProcessEnv = process.env,
): ListedAgentRunner[] {
    const source = agentRuntimeConfigured(config) ? 'agent configuration' : AGENT_RUNTIME_ENV;
    const known = agentRunners();
    return selectedAgentRuntimeNames(config, environment).map(id => {
        const runner = known.find(candidate => candidate.id === id);
        if (!runner) {
            throw new Error(`Unknown agent runtime "${id}" (set by ${source}); available: ${known.filter(item => item.enabled).map(item => item.id).join(', ')}`);
        }
        if (!registrations.has(runner.kind)) {
            throw new Error(`Agent runner "${id}" (set by ${source}) uses unknown runtime kind "${runner.kind}"; available kinds: ${registeredAgentRuntimes().join(', ')}`);
        }
        return { runner, ...(!runner.enabled && { refusal: `Agent runner "${id}" (set by ${source}) is disabled` }) };
    });
}

/**
 * The runner an agent prefers: the first enabled runner it lists (its own
 * `runtime` setting, else `PROPR_AGENT_RUNTIME`, else Docker). Callers that
 * shape a run before placement read this runner's capabilities; placement then
 * refuses any later runner that cannot honour what the run requires. Unknown
 * ids fail loudly, as does a list whose runners are all disabled.
 */
export function resolveAgentRunner(
    config?: Pick<AgentConfig, 'runtime'> | null,
    environment: NodeJS.ProcessEnv = process.env,
): AgentRunnerDefinition {
    const listed = resolveAgentRunnerList(config, environment);
    const usable = listed.find(entry => !entry.refusal);
    if (!usable) throw new Error(listed[0].refusal);
    return usable.runner;
}

/** The runtime instance of runner `id` (e.g. the runner recorded on a task), or undefined when this process does not know it. */
export function getAgentRunnerRuntime(id: string): ProviderAgentRuntime | undefined {
    const runner = agentRunners().find(candidate => candidate.id === id);
    if (!runner || !registrations.has(runner.kind)) return undefined;
    return runtimeForRunner(runner);
}

/** The runtime kind of the selected runner. For the built-in runners the kind is the id. */
export function resolveAgentRuntimeKind(
    config?: Pick<AgentConfig, 'runtime'> | null,
    environment: NodeJS.ProcessEnv = process.env,
): string {
    return resolveAgentRunner(config, environment).kind;
}

/** The runtime instance of the selected runner: one per runner id, built from that runner's settings. */
export function getAgentRuntime(
    config?: Pick<AgentConfig, 'runtime'> | null,
    environment: NodeJS.ProcessEnv = process.env,
): ProviderAgentRuntime {
    return runtimeForRunner(resolveAgentRunner(config, environment));
}

function runtimeForRunner(runner: AgentRunnerDefinition): ProviderAgentRuntime {
    let entry = instances.get(runner.id);
    if (!entry || !sameRunner(entry.runner, runner)) {
        if (entry) retireInstance(runner.id);
        entry = { runtime: registrations.get(runner.kind)!.factory(runner), runner };
        instances.set(runner.id, entry);
    }
    return entry.runtime;
}

/** What admission records and limits for a runner: its id and its operator limit. */
export function admissionRunnerRef(runner: Pick<AgentRunnerDefinition, 'id' | 'limit'>): AdmissionRunnerRef {
    return { id: runner.id, ...(runner.limit !== undefined && { limit: runner.limit }) };
}

/**
 * The admission hooks of runner `id`, for recovering and fencing executions
 * that run there from any process: its own runtime's removal (Docker `rm -f`,
 * the Sprite session or Sprite, the Fly Machine). A disabled runner keeps its
 * hooks, so its last holders can still be recovered. Undefined when this
 * process does not know the runner or its runtime offers no admission hooks.
 */
export function agentRunnerAdmissionHooks(id: string): AdmissionRunnerHooks | undefined {
    const runner = agentRunners().find(candidate => candidate.id === id);
    if (!runner || !registrations.has(runner.kind)) return undefined;
    let admission: ProviderAgentRuntime['admission'];
    try { admission = runtimeForRunner(runner).admission; }
    catch (error) {
        logger.warn({ runner: id, error: (error as Error).message }, 'Agent runner unavailable for admission recovery');
        return undefined;
    }
    if (!admission) return undefined;
    return { identity: () => admission.identity(), assertEmpty: (instance, target) => admission.assertEmpty(instance, target), remove: handle => admission.removeExecution(handle) };
}

export { AgentRuntimeCapabilityError, type AgentRuntimeCapability };

/**
 * Why explicitly added library items cannot run on the configured runtime, or
 * undefined. The API cannot tell which classes a run will resolve, so it
 * refuses only a runtime that applies none; the worker refuses the rest at
 * launch, naming the item.
 */
export function configuredExtensionRefusal(runnerId: string): string | undefined {
    // The API has no worker capability report. A worker-selected or custom runtime checks at launch.
    const kind = agentRunnerKind(runnerId);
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

/** Refuse a ProPR MCP grant whose transport the runtime cannot carry (as `assertAgentRuntimeSupports` does at launch). */
export function assertMcpGrantSupported(runtime: Pick<ProviderAgentRuntime, 'kind' | 'capabilities'>, spec: Pick<AgentRunSpec, 'name' | 'mcpGrant'>): void {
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
 *
 * An agent that lists several runners has the run placed (see
 * `planAgentRunPlacement`): runners that cannot run it are skipped, and one
 * atomic acquire admits it on the first remaining runner with a free slot,
 * waiting on the preferred one until the spill threshold passes. The chosen
 * runner is recorded on the task and in the run's compute usage.
 */
export async function runAgent(
    config: AgentRunConfigSelection | null | undefined,
    spec: AgentRunSpec,
    options: AgentRunOptions,
): Promise<ExecutionResult> {
    const listed = resolveAgentRunnerList(config);
    const resolved = await withAgentRunNetworkRequirement(spec, options);
    const admission = !options.costCapExempt && listed.length > 1 ? await loadAdmission() : undefined;
    // Capacity is measured only by admission: without it a list could never spill, so it is refused, not silently pinned to its first runner.
    if (admission && !admission.config) throw new AgentRunnerListAdmissionError(spec, listed.map(entry => entry.runner.id));
    const placement = await planAgentRunPlacement({ listed, config: config ?? null, spec: resolved, options }, {
        runtimeFor: runtimeForRunner,
        assertSupports: assertAgentRuntimeSupports,
        assertRuntimePackages: (runtime, prepared) => assertRuntimePackagesSupported(runtime, prepared, loadRuntimePackagesOnce()),
        extensionSupportKey: async (runner, filter) => {
            const { extensionRuntimeSupport, extensionRuntimeSupportKey } = await import('../../extensions/extensionRuntimeSupport.js');
            return extensionRuntimeSupportKey(await extensionRuntimeSupport({ runtime: runner.id }, filter.networkMode), filter.classes);
        },
        requireAdmission: !!admission?.config,
    });
    if (placement.candidates.length === 1 || !admission?.config) {
        // One capable runner, or a probe outside admission: the first capable runner, admitted as before.
        const [{ runner, runtime, mode }] = placement.candidates;
        await notePlacement({ runner, spec, options, refusals: placement.refusals, listed: listed.length > 1, candidates: placement.candidates.map(item => item.runner) });
        const hold = await admitDispatchedRun(runtime, runner, spec, options);
        try {
            return await priceOnRunner(runner, withPlacedRunner(runner, await launchResolvedRun(runtime, resolved, mode, hold ? { ...options, executionAdmission: executionAdmissionOf(hold) } : options), listed.length > 1));
        } finally {
            // The run settled (and was released): confirm its execution gone before its capacity is reused.
            if (hold) await settleDispatchedRun(runtime, hold);
        }
    }
    // Several capable runners: placement and slot taking in one atomic acquire.
    const hold = await admitPlacedRun(placement.candidates.map(({ runner, runtime }) => ({
        runner: effectiveAdmissionRunnerRef(runner, runtime), hooks: admissionHooksOf(runtime.admission!),
        // Docker removes its container itself; dispatched runtimes confirm their executions gone.
        ownRemoval: runtime.admission?.boundary === 'launch' ? 'runner' as const : 'caller' as const,
    })), admission, spec, options);
    const candidate = placement.candidates.find(item => item.runner.id === hold.runner) ?? placement.candidates[0];
    const { runner, runtime, mode } = candidate;
    await notePlacement({ runner, spec, options, refusals: placement.refusals, listed: true, candidates: placement.candidates.map(item => item.runner) });
    const dispatched = runtime.admission?.boundary !== 'launch';
    try {
        const launchOptions: AgentRunOptions = dispatched
            ? { ...options, executionAdmission: executionAdmissionOf(hold) }
            : { ...options, placedAdmission: placedAgentAdmission(hold) };
        return await priceOnRunner(runner, withPlacedRunner(runner, await launchResolvedRun(runtime, resolved, mode, launchOptions), true));
    } finally {
        if (dispatched) await settleDispatchedRun(runtime, hold);
        // Docker finishes the holder with its container; this releases one no container ever took.
        else await hold.finish().catch(error => logger.error({ runner: hold.runner, error: String(error) }, 'Agent admission retained for recovery'));
    }
}

async function launchResolvedRun(runtime: ProviderAgentRuntime, resolved: AgentRunSpec, mode: WorkspaceTransportMode | 'none', options: AgentRunOptions): Promise<ExecutionResult> {
    // Workspace transport changes only the checkout and its git mounts. Runtimes
    // that can bind host credential paths still get per-run copies on the host.
    const staged = runtime.capabilities.supportsBindMounts
        ? stageAgentRunCredentials(resolved, { launchEnvironment: options.extraEnvVars })
        : undefined;
    try {
        const runSpec = staged?.spec ?? resolved;
        const runOptions = staged && Object.keys(staged.secretEnv).length > 0
            ? { ...options, extraEnvVars: { ...options.extraEnvVars, ...staged.secretEnv } }
            : options;
        const startedAt = Date.now();
        // Workspace-free probes are ready to launch. Scratch runs still need
        // the transport to prepare their launch spec.
        const workspaceFree = mode === 'none' && !runSpec.workspace.kind;
        if (mode === 'bind' || workspaceFree) {
            assertAgentRuntimeSupports(runtime, runSpec);
            const handle = runtime.start(runSpec, runOptions);
            try {
                return finalizeRunResult(runtime.kind, startedAt, await handle.wait());
            } finally {
                if (workspaceFree) await handle.release?.();
            }
        }
        return finalizeRunResult(runtime.kind, startedAt, await runWithWorkspaceTransport(runtime, runSpec, runOptions, {
            transport: await createWorkspaceTransport(mode),
            assertSupported: prepared => assertAgentRuntimeSupports(runtime, prepared),
        }));
    } finally {
        await staged?.complete();
    }
}

/**
 * The holder of a run whose runtime is admitted at dispatch (Sprites, Fly
 * Machines), or null for runtimes admitted at their own launch boundary
 * (Docker), probes outside admission (`costCapExempt`), and admission off.
 * Charged in one atomic acquire to the global limit, the agent's ceiling and
 * the runner's own limit; the wait is bounded by the run's timeout.
 */
async function admitDispatchedRun(runtime: ProviderAgentRuntime, runner: AgentRunnerDefinition, spec: AgentRunSpec, options: AgentRunOptions): Promise<AgentExecutionHold | null> {
    if (runtime.admission?.boundary === 'launch' || options.costCapExempt) return null;
    // Loaded here: the ledger is not needed to resolve or describe runtimes.
    const { admitAgentExecution, resolveAgentRunAdmission } = await import('../agentRunAdmission.js');
    const config = resolveAgentRunAdmission();
    if (!config) return null;
    const admission = runtime.admission;
    if (!admission) {
        throw new AgentRuntimeCapabilityError(`Agent runtime "${runtime.kind}" (runner "${runner.id}") offers no admission hooks, so its runs cannot be bounded by the agent-run limit; ${spec.name} is refused`, runtime.kind, 'agent_config');
    }
    return withAdmissionDeadline(options, ({ signal, timeoutReason }) => admitAgentExecution({
        config, runner: effectiveAdmissionRunnerRef(runner, runtime), ownRemoval: 'caller', timeoutReason, hooks: admissionHooksOf(admission),
        signal, taskId: options.taskId, agentAlias: options.agentAlias ?? spec.profile.alias, exemption: options.agentAdmissionExemption,
    }));
}

function executionAdmissionOf(hold: AgentExecutionHold): AgentExecutionAdmission {
    return { runner: hold.runner, runnerShared: hold.runnerShared, signal: hold.signal, attach: handle => hold.attach(handle), confirmHeld: () => hold.confirmHeld() };
}

/**
 * Releases a dispatched run's capacity once its runner confirms the execution
 * gone. An unconfirmed removal abandons the holder instead: it stays charged
 * until recovery removes the execution through the runner's own hook.
 */
async function settleDispatchedRun(runtime: ProviderAgentRuntime, hold: AgentExecutionHold): Promise<void> {
    try {
        if (hold.handle) await runtime.admission?.confirmExecutionGone?.(hold.handle);
    } catch (error) {
        logger.error({ runner: hold.runner, error: (error as Error).message }, 'Agent runner could not confirm the execution gone; its admission holder stays charged for recovery');
        hold.abandon();
        return;
    }
    await hold.finish().catch(error => logger.error({ runner: hold.runner, error: String(error) }, 'Agent admission retained for recovery'));
}

/**
 * The result with its compute usage priced for the runner it ran on (its own
 * rate, its provider's price, then the rate table by runner id and kind), and
 * the charge recorded in the runner's daily ledger for idle cost.
 */
async function priceOnRunner(runner: AgentRunnerDefinition, result: ExecutionResult): Promise<ExecutionResult> {
    if (!result.computeUsage) return result;
    const { priceRunOnRunner } = await import('./runnerComputeCost.js');
    return { ...result, computeUsage: await priceRunOnRunner(runner, result.computeUsage) };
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
 * Native goal sessions keep stdin open for steering and still launch Docker
 * directly from rendered argv. Until runtimes offer an interactive handle,
 * resolve the selection before every launch (unknown names fail here too) and
 * refuse any runtime other than Docker rather than silently using Docker.
 */
export function nativeGoalRuntimeRefusal(
    kind: string,
    environment: NodeJS.ProcessEnv = process.env,
    runtime?: Pick<ProviderAgentRuntime, 'capabilities'>,
): string | undefined {
    if (kind !== DEFAULT_AGENT_RUNTIME) {
        return `Native goal sessions support only the "${DEFAULT_AGENT_RUNTIME}" agent runtime; "${kind}" is selected`;
    }
    const { capabilities } = runtime ?? getAgentRuntime({ runtime: kind });
    if (!capabilities.supportsBindMounts || !runtimeWorkspaceTransports(capabilities).includes('bind')) {
        return 'Native goal sessions need a runtime that can bind-mount the workspace';
    }
    const workspaceTransport = environment[WORKSPACE_TRANSPORT_ENV]?.trim();
    if (workspaceTransport && workspaceTransport.toLowerCase() !== 'bind') {
        return `Native goal sessions support only the "bind" workspace transport; ${WORKSPACE_TRANSPORT_ENV}=${environment[WORKSPACE_TRANSPORT_ENV]} is set`;
    }
}

/**
 * Refuses a native goal session on a runtime it cannot use; returns the runner
 * admission charges it to. Native goal sessions launch on the local Docker
 * runner only: a runner list is not placed, its first Docker runner is used
 * (the built-in `docker` runner when listed), and a list without one is refused
 * as a lone non-Docker runner always was.
 */
export function assertNativeGoalRuntime(
    config?: Pick<AgentConfig, 'runtime'> | null,
    environment: NodeJS.ProcessEnv = process.env,
): AdmissionRunnerRef {
    const listed = resolveAgentRunnerList(config, environment);
    const docker = listed.find(entry => entry.runner.id === DEFAULT_AGENT_RUNTIME) ?? listed.find(entry => entry.runner.kind === DEFAULT_AGENT_RUNTIME);
    if (!docker) {
        const refusal = nativeGoalRuntimeRefusal(listed[0].runner.kind, environment, undefined);
        throw new Error(refusal ?? `Native goal sessions support only the "${DEFAULT_AGENT_RUNTIME}" agent runtime`);
    }
    if (docker.refusal) throw new Error(docker.refusal);
    const runtime = runtimeForRunner(docker.runner);
    const refusal = nativeGoalRuntimeRefusal(docker.runner.kind, environment, runtime);
    if (refusal) throw new Error(refusal);
    return effectiveAdmissionRunnerRef(docker.runner, runtime);
}
