import { AGENT_EXECUTION_RUNTIME_LABELS, LOCAL_AGENT_TYPES as AGENT_TYPES, GOAL_RUNTIME_REQUIREMENT, isBetaAgentRuntime, type AgentExecutionCapabilities, type AgentExecutionRuntimeCapability, type ResolvedExtensionSet, type TaskExtensionsPreview } from '@propr/shared';
import type { OperatorCatalog } from '../../extensions/operatorCatalog.js';
import { applyRuntimeSupport, extensionRuntimeSupport, serverExtensionClass } from '../../extensions/extensionRuntimeSupport.js';
import { DEFAULT_CONFIG_PATHS, remoteExistingConfigRefusal } from '../../config/agentConfigPaths.js';
import { runtimeWorkspaceTransports } from '../../git/workspaceTransportMode.js';
import type { AgentNetworkMode } from '../../network/networkPolicy.js';
import type { AgentConfig } from '../types.js';
import { agentRunMcpRuntimeEndpoint, planAgentRunMcpTransport } from './agentRunMcpTransport.js';
import { runtimeExtensionCapabilities } from './extensionCapabilities.js';
import { flyCliVersionRefusal } from './fly/flyCliVersions.js';
import { getAgentRuntime, goalRuntimeAgentTypes, isRemoteGoalRuntime, nativeGoalRuntimeRefusal, registeredAgentRuntimes, restrictedNetworkRefusal, runtimePackagesRefusal, runtimeSupportsMcpReachableUrl } from './registry.js';
import { REMOTE_AGENT_TYPES } from './remoteRunMounts.js';
import { REMOTE_AGENT_RUNTIME } from './remoteRunnerRuntime.js';
import { AGENT_RUNTIME_ENV, FLY_MACHINES_AGENT_RUNTIME, SPRITES_AGENT_RUNTIME, selectedAgentRuntimeName } from './runtimeSelection.js';
import { SPRITES_AGENT_TYPES, spritesCliVersionRefusal, spritesProvidedCliVersion } from './sprites/spritesCliVersions.js';
import { spritesMcpForwardEnabled, spritesMcpForwardTarget, spritesMcpTransportPreference } from './sprites/spritesMcpForwardConfig.js';

function agentRunMcpSetup(
    runtime: ReturnType<typeof getAgentRuntime>, environment: NodeJS.ProcessEnv, networkMode: AgentNetworkMode,
): string | undefined {
    if (planAgentRunMcpTransport(runtime, environment, networkMode).transport !== 'unavailable') return undefined;
    if (runtime.kind === FLY_MACHINES_AGENT_RUNTIME) {
        return 'Set PROPR_FLY_MCP_URL to an MCP URL the Machines can reach.';
    }
    if (runtime.kind === REMOTE_AGENT_RUNTIME) return 'Set API_PUBLIC_URL to a public MCP URL, or PROPR_INTERNAL_API_URL to the worker’s internal plain-HTTP API URL for the runner forward.';
    if (runtime.kind !== SPRITES_AGENT_RUNTIME) return 'Configure an MCP URL the runtime can reach.';

    const preference = spritesMcpTransportPreference(environment);
    if (typeof preference !== 'string') return 'Set PROPR_SPRITES_MCP_TRANSPORT=auto.';
    const forward = spritesMcpForwardEnabled(environment);
    if (typeof forward !== 'boolean' || (!forward && preference === 'forward')) {
        return 'Set PROPR_SPRITES_MCP_FORWARD=1 to enable automatic access.';
    }
    const publicUrl = 'Set PROPR_SPRITES_MCP_URL to a public HTTPS MCP URL.';
    if (preference === 'auto' && agentRunMcpRuntimeEndpoint(runtime.kind, environment)) return publicUrl;
    if (!forward) return 'Set PROPR_SPRITES_MCP_FORWARD=1 to enable automatic access, or set PROPR_SPRITES_MCP_URL to a public HTTPS MCP URL.';
    if (preference === 'forward') return 'Set PROPR_INTERNAL_API_URL to the worker’s internal HTTP API URL.';
    return 'reason' in spritesMcpForwardTarget(environment)
        ? `${publicUrl} For automatic access, set PROPR_INTERNAL_API_URL to the worker’s internal HTTP API URL.`
        : publicUrl;
}

export function describeAgentExecutionRuntime(
    kind: string, environment: NodeJS.ProcessEnv = process.env, networkMode: AgentNetworkMode = 'open',
): AgentExecutionRuntimeCapability {
    const runtime = getAgentRuntime({ runtime: kind }, environment);
    const capabilities = runtime.capabilities;
    const workspaceTransports: AgentExecutionRuntimeCapability['workspaceTransports'] = runtimeWorkspaceTransports(capabilities);
    const bindMounts = capabilities.supportsBindMounts;
    const enforcement = capabilities.restrictedNetworkEnforcement?.method;
    const restrictedNetwork = restrictedNetworkRefusal(runtime) ? 'refused'
        : enforcement === 'sprites-dns-allowlist' ? 'dns-allowlist'
        : enforcement === 'egress-proxy-socket' ? 'proxy' : 'supported';
    const sprites = kind === SPRITES_AGENT_RUNTIME;
    const fly = kind === FLY_MACHINES_AGENT_RUNTIME;
    const remote = runtime.kind === REMOTE_AGENT_RUNTIME;
    const goalAgentTypes = goalRuntimeAgentTypes(kind, environment);
    const agentTypes = sprites ? SPRITES_AGENT_TYPES : fly || remote ? REMOTE_AGENT_TYPES : AGENT_TYPES;
    const existingConfigRefusals = bindMounts ? [] : agentTypes.flatMap(type => {
        const reason = remoteExistingConfigRefusal(DEFAULT_CONFIG_PATHS[type], kind, environment);
        return reason ? [[type, reason] as const] : [];
    });
    return {
        runtime: kind,
        bindMounts,
        goals: goalAgentTypes.length > 0,
        goalAgentTypes,
        goalSteering: !goalAgentTypes.length ? undefined : isRemoteGoalRuntime(kind) ? 'boundary' : 'live',
        playgroundWithoutRepository: (bindMounts && workspaceTransports.includes('bind')) || workspaceTransports.includes('none'),
        restrictedNetwork,
        runtimePackages: !runtimePackagesRefusal(runtime, ['runtime package']),
        mcpPrivateNetwork: capabilities.supportsMcpPrivateNetwork,
        mcpReachableUrl: runtimeSupportsMcpReachableUrl(capabilities),
        mcpReverseForward: capabilities.supportsMcpReverseForward === true,
        mcpRunnerForward: capabilities.supportsMcpRunnerForward === true,
        mcpUnavailable: agentRunMcpSetup(runtime, environment, networkMode),
        reattach: capabilities.reattach,
        workspaceTransports,
        extensions: runtimeExtensionCapabilities(runtime),
        agentTypes,
        ...(existingConfigRefusals.length && { existingConfigRefusals: Object.fromEntries(existingConfigRefusals) }),
        cliVersion: sprites ? 'pinned' : fly ? 'image' : 'selectable',
    };
}

/**
 * Why goals for `agentType` cannot run on runtime `kind`, or undefined when
 * they can. Without an agent type, whether the runtime runs goals for any agent.
 */
export function goalRuntimeRefusal(kind: string, agentType?: string): string | undefined {
    const label = AGENT_EXECUTION_RUNTIME_LABELS[kind] ?? kind;
    const unavailable = `Unavailable on ${label}. ${GOAL_RUNTIME_REQUIREMENT}`;
    if (!registeredAgentRuntimes().includes(kind)) return unavailable;
    if (!agentType) return describeAgentExecutionRuntime(kind).goals ? undefined : unavailable;
    const refusal = nativeGoalRuntimeRefusal(kind, process.env, agentType);
    if (!refusal) return undefined;
    return isRemoteGoalRuntime(kind) ? refusal : unavailable;
}

export function buildAgentExecutionCapabilities(
    configs: readonly AgentConfig[], defaultRuntime: string, environment: NodeJS.ProcessEnv = process.env,
    networkMode: AgentNetworkMode = 'open',
): Omit<AgentExecutionCapabilities, 'flyBetaDismissed'> {
    const runtimes = registeredAgentRuntimes().map(kind => describeAgentExecutionRuntime(kind, environment, networkMode));
    const runtimeEnvironment = { [AGENT_RUNTIME_ENV]: defaultRuntime };
    const localConfigs = configs.filter(config => config.type !== 'dot');
    const agents = localConfigs.map(config => {
        const runtime = selectedAgentRuntimeName(config, runtimeEnvironment);
        const descriptor = runtimes.find(item => item.runtime === runtime);
        const typeSupported = descriptor?.agentTypes.includes(config.type);
        const result: AgentExecutionCapabilities['agents'][number] = { id: config.id, alias: config.alias, runtime, typeSupported };
        if (typeSupported && descriptor?.cliVersion === 'pinned') {
            try {
                result.pinnedCliVersion = spritesProvidedCliVersion(config.type);
                result.cliVersionRefusal = spritesCliVersionRefusal(config);
            } catch {
                result.cliVersionRefusal = 'Could not resolve the CLI version pinned by Sprites.';
            }
        }
        if (typeSupported && descriptor?.cliVersion === 'image') result.cliVersionRefusal = flyCliVersionRefusal(config);
        return result;
    });
    const activeRuntimes = [...new Set(agents.filter((_, index) => localConfigs[index].enabled !== false).map(agent => agent.runtime))];
    return {
        defaultRuntime,
        activeRuntimes: activeRuntimes.length ? activeRuntimes : [defaultRuntime],
        runtimes,
        agents,
        flyBeta: !!environment.FLY_APP_NAME?.trim() || isBetaAgentRuntime(defaultRuntime) || agents.some(agent => isBetaAgentRuntime(agent.runtime)),
    };
}

/** Apply the launch runtime's extension support to the advisory New Task preview. */
export async function previewRuntimeExtensions(
    set: ResolvedExtensionSet, revision: number, context: { executionRuntime?: string; networkMode?: 'open' | 'restricted' },
    catalog: OperatorCatalog,
): Promise<TaskExtensionsPreview> {
    const { executionRuntime, networkMode } = context;
    const catalogStdio = new Set<string>();
    const filtered = executionRuntime ? await applyRuntimeSupport(
        set, { servers: [], skills: [], autoApply: true },
        await extensionRuntimeSupport({ runtime: executionRuntime }, networkMode, catalog.environment),
        async server => {
            if (server.kind !== 'catalog') return serverExtensionClass(server);
            try {
                const entry = await catalog.resolve(server.catalogId, server.digest, server.tools, server.capability);
                const extensionClass = serverExtensionClass(server, entry.kind);
                if (extensionClass === 'catalogMcp') catalogStdio.add(server.name);
                return extensionClass;
            } catch {
                return 'unavailable';
            }
        },
    ) : { set };
    const droppedExtensions = [...(filtered.dropped?.servers ?? []), ...(filtered.dropped?.skills ?? [])];
    const droppedCatalogStdio = droppedExtensions.filter(name => catalogStdio.has(name));
    const droppedPypi = set.servers.filter(server => server.kind === 'package' && server.ecosystem === 'pypi'
        && filtered.dropped?.servers.includes(server.name)).map(server => server.name);
    const runtimeHints = executionRuntime && droppedExtensions.length ? {
        runtime: executionRuntime,
        droppedExtensions,
        ...(droppedCatalogStdio.length && { droppedCatalogStdio }),
        ...(droppedPypi.length && { droppedPypi }),
    } : undefined;
    return {
        qualified: true,
        revision,
        servers: filtered.set.servers.map(server => ({ name: server.name, capability: server.capability })),
        skills: filtered.set.skills.map(skill => ({ name: skill.bundle.name })),
        ...(runtimeHints && { runtimeHints }),
    };
}
