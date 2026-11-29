import { AGENT_EXECUTION_RUNTIME_LABELS, AGENT_TYPES, isBetaAgentRuntime, type AgentExecutionCapabilities, type AgentExecutionRuntimeCapability } from '@propr/shared';
import { runtimeWorkspaceTransports } from '../../git/workspaceTransportMode.js';
import type { AgentConfig } from '../types.js';
import { runtimeExtensionCapabilities } from './extensionCapabilities.js';
import { flyCliVersionRefusal } from './fly/flyCliVersions.js';
import { getAgentRuntime, nativeGoalRuntimeRefusal, registeredAgentRuntimes, restrictedNetworkRefusal, runtimePackagesRefusal, runtimeSupportsMcpReachableUrl } from './registry.js';
import { REMOTE_AGENT_TYPES } from './remoteRunMounts.js';
import { AGENT_RUNTIME_ENV, FLY_MACHINES_AGENT_RUNTIME, SPRITES_AGENT_RUNTIME, selectedAgentRuntimeName } from './runtimeSelection.js';
import { SPRITES_AGENT_TYPES, spritesCliVersionRefusal, spritesProvidedCliVersion } from './sprites/spritesCliVersions.js';

export function describeAgentExecutionRuntime(kind: string, environment: NodeJS.ProcessEnv = process.env): AgentExecutionRuntimeCapability {
    const runtime = getAgentRuntime({ runtime: kind });
    const capabilities = runtime.capabilities;
    const workspaceTransports = runtimeWorkspaceTransports(capabilities);
    const bindMounts = capabilities.supportsBindMounts;
    const enforcement = capabilities.restrictedNetworkEnforcement?.method;
    const restrictedNetwork = restrictedNetworkRefusal(runtime) ? 'refused'
        : enforcement === 'sprites-dns-allowlist' ? 'dns-allowlist'
        : enforcement === 'egress-proxy-socket' ? 'proxy' : 'supported';
    const sprites = kind === SPRITES_AGENT_RUNTIME;
    const fly = kind === FLY_MACHINES_AGENT_RUNTIME;
    return {
        runtime: kind,
        bindMounts,
        goals: !nativeGoalRuntimeRefusal(kind, environment),
        playgroundWithoutRepository: bindMounts && workspaceTransports.includes('bind'),
        restrictedNetwork,
        runtimePackages: !runtimePackagesRefusal(runtime, ['runtime package']),
        mcpPrivateNetwork: capabilities.supportsMcpPrivateNetwork,
        mcpReachableUrl: runtimeSupportsMcpReachableUrl(capabilities),
        mcpReverseForward: capabilities.supportsMcpReverseForward === true,
        reattach: capabilities.reattach,
        workspaceTransports,
        extensions: runtimeExtensionCapabilities(runtime),
        agentTypes: sprites ? SPRITES_AGENT_TYPES : fly ? REMOTE_AGENT_TYPES : AGENT_TYPES,
        cliVersion: sprites ? 'pinned' : fly ? 'image' : 'selectable',
    };
}

export function goalRuntimeRefusal(kind: string): string | undefined {
    if (registeredAgentRuntimes().includes(kind) && describeAgentExecutionRuntime(kind).goals) return undefined;
    return `Unavailable on ${AGENT_EXECUTION_RUNTIME_LABELS[kind] ?? kind}. Goals need Docker with a bind-mounted workspace.`;
}

export function buildAgentExecutionCapabilities(
    configs: readonly AgentConfig[], defaultRuntime: string, environment: NodeJS.ProcessEnv = process.env,
): Omit<AgentExecutionCapabilities, 'flyBetaDismissed'> {
    const runtimes = registeredAgentRuntimes().map(kind => describeAgentExecutionRuntime(kind, environment));
    const runtimeEnvironment = { [AGENT_RUNTIME_ENV]: defaultRuntime };
    const agents = configs.map(config => {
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
    const activeRuntimes = [...new Set(agents.filter((_, index) => configs[index].enabled !== false).map(agent => agent.runtime))];
    return {
        defaultRuntime,
        activeRuntimes: activeRuntimes.length ? activeRuntimes : [defaultRuntime],
        runtimes,
        agents,
        flyBeta: !!environment.FLY_APP_NAME?.trim() || isBetaAgentRuntime(defaultRuntime) || agents.some(agent => isBetaAgentRuntime(agent.runtime)),
    };
}

