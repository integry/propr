import { runtimeWorkspaceTransports } from '../../git/workspaceTransportMode.js';
import { NetworkPolicyError, resolveAgentRunNetworkPolicy, sameNetworkPolicy } from '../../network/egressExecution.js';
import { agentRunSpecNetworkPolicy, assertAgentRunNetworkRepresentationsAgree, isValidRestrictedAgentRunNetworkPolicy, sameAgentRunNetworkPolicy, withAgentRunNetworkPolicy } from './agentRunNetworkPolicy.js';
import type { AgentRunOptions } from './dockerRuntime.js';
import { AgentRuntimeCapabilityError } from './extensionCapabilities.js';
import type { AgentRunNetworkRestriction, AgentRunSpec, AgentRuntime, AgentRuntimeCapabilities } from './types.js';

/**
 * What a run requires of its runtime (bind mounts, workspace transport, ProPR MCP transport,
 * restricted networking) and the refusals when the runtime cannot honour it. Re-exported by the
 * runtime registry.
 */

type CheckedRuntime = Pick<AgentRuntime, 'kind' | 'capabilities' | 'unsupportedMount'>;

/** Absent `supportsMcpReachableUrl` counts as supported. */
export function runtimeSupportsMcpReachableUrl(capabilities: AgentRuntimeCapabilities): boolean {
    return capabilities.supportsMcpReachableUrl !== false;
}

/** The refusal a restricted run gets on this runtime, or undefined when it can enforce restricted mode. */
export function restrictedNetworkRefusal(runtime: Pick<AgentRuntime, 'kind' | 'capabilities'>, source?: string): string | undefined {
    if (runtime.capabilities.supportsRestrictedNetwork) return undefined;
    return `Agent runtime "${runtime.kind}" cannot enforce the restricted network policy${source ? ` (${source})` : ''}: it declares no way to confine outbound traffic to the allowlist, so restricted runs are refused instead of running with open networking. Use a runtime that supports restricted networking (docker, sprites or a remote runner with a successful network probe), or set the network mode to open.`;
}

/** A runtime without bind mounts must provide every bind another way (uploads, broker copies), or the run is refused. */
function assertMountsProvided(runtime: CheckedRuntime, spec: AgentRunSpec): void {
    for (const mount of spec.mounts) {
        if (mount.type !== 'bind') continue;
        const reason = runtime.unsupportedMount ? runtime.unsupportedMount(mount) : 'cannot bind-mount the workspace or credentials';
        if (reason) throw new AgentRuntimeCapabilityError(`Agent runtime "${runtime.kind}" ${reason} for ${spec.name}`, runtime.kind, 'bind_mounts');
    }
}

/** Refuse a ProPR MCP grant whose transport the runtime cannot carry (as `assertAgentRuntimeSupports` does at launch). */
export function assertMcpGrantSupported(runtime: Pick<AgentRuntime, 'kind' | 'capabilities'>, spec: Pick<AgentRunSpec, 'name' | 'mcpGrant'>): void {
    const { capabilities, kind } = runtime;
    const grant = spec.mcpGrant;
    if (!grant) return;
    if ((grant.network || grant.transport === 'private-network') && !capabilities.supportsMcpPrivateNetwork) {
        throw new AgentRuntimeCapabilityError(`Agent runtime "${kind}" cannot join MCP network "${grant.network ?? 'unnamed'}" for ${spec.name}; set PROPR_AGENT_MCP_URL (without PROPR_AGENT_DOCKER_NETWORK) or API_PUBLIC_URL so the run reaches ProPR MCP at a reachable URL with its per-run token`, kind, 'mcp_private_network');
    }
    if (grant.transport === 'reachable-url' && !runtimeSupportsMcpReachableUrl(capabilities)) {
        throw new AgentRuntimeCapabilityError(`Agent runtime "${kind}" cannot reach the ProPR MCP endpoint at a reachable URL for ${spec.name}`, kind, 'mcp_reachable_url');
    }
    if ((grant.transport === 'ssh-reverse-forward' && !capabilities.supportsMcpReverseForward) || (grant.transport === 'runner-forward' && !capabilities.supportsMcpRunnerForward)) {
        throw new AgentRuntimeCapabilityError(`Agent runtime "${kind}" cannot carry ProPR MCP over ${grant.transport === 'runner-forward' ? 'a remote runner forward' : 'an SSH reverse forward'} for ${spec.name}`, kind, 'mcp_reverse_forward');
    }
}

/** Refuse a spec the runtime cannot honour instead of running it with weaker isolation. */
export function assertAgentRuntimeSupports(runtime: CheckedRuntime, spec: AgentRunSpec): void {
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
