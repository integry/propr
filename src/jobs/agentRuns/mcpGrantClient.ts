import type { Logger } from 'pino';
import { agentRunGrantParentScope, runAsAgentAdmissionParent, signAgentRunGrantRequest, type AgentRunConfigSelection, type AgentRunMcpTransportPlan, type ExplicitExtensionItems, type ExplicitExtensionLibrary } from '@propr/core';
import { mcpContainerNetwork } from './mcpNetwork.js';
import type { AgentRunMcpGrant, AgentRunPhase } from './toolPolicy.js';

/**
 * Worker side of the run-scoped ProPR MCP grants (issue 9). The worker cannot
 * import the API package, so it asks the API's internal endpoints, signing
 * each request with `SYSTEM_TASK_SECRET`. The token is returned to the caller
 * only to be handed to the agent container; it is never logged or stored.
 */

const REQUEST_TIMEOUT_MS = 15_000;

/** A grant issued for one phase of one run. */
export interface IssuedAgentRunMcpGrant extends AgentRunMcpGrant {
    grantId: string;
    phase: AgentRunPhase;
    expiresAt: number;
    /** MCP scopes the grant holds after the instance scope ceiling; empty when the API did not say. */
    scopes: string[];
}

export class AgentRunMcpGrantError extends Error {
    constructor(message: string, readonly status: number | null, readonly code: string | null) {
        super(message);
        this.name = 'AgentRunMcpGrantError';
    }
}

export interface McpGrantClientOptions {
    environment?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    now?: () => number;
    /** Docker network the agent container joins to reach the MCP URL; defaults to the API-only Compose network. */
    resolveNetwork?: () => Promise<string | null>;
    /** The agent's own runtime setting; the instance default runtime without one. */
    runtime?: string | null;
    /**
     * The agent's configuration (agent type and CLI version selection): a
     * listed runner that cannot run it is not planned for, as placement refuses it.
     */
    agentConfig?: Omit<AgentRunConfigSelection, 'runtime'> | null;
    /**
     * The library items the run adds explicitly: a listed runner that cannot
     * apply them is not planned for, as extension preparation refuses it.
     */
    extensions?: ExplicitExtensionItems | null;
    /** The Extension Library the explicit items resolve against; defaults to the instance's. */
    extensionLibrary?: ExplicitExtensionLibrary;
    /** How the run reaches MCP on its runtime; defaults to the runtime's declared capabilities. */
    planTransport?: () => AgentRunMcpTransportPlan;
}

/**
 * Outcome of ending a phase's grant: `calls` is what the MCP access log
 * recorded for it, `mutatingOperations` the mutating tool calls it performed;
 * each is null when unknown.
 */
export interface RevokedAgentRunMcpGrant {
    revoked: boolean;
    grantId: string | null;
    calls: number | null;
    mutatingOperations: number | null;
}

function countOrNull(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

export function internalApiUrl(environment: NodeJS.ProcessEnv = process.env): string {
    return (environment.PROPR_INTERNAL_API_URL || 'http://api:4000').replace(/\/+$/, '');
}

/** Agent containers reach the API over the Docker network, not the public origin. */
export function agentContainerMcpUrl(environment: NodeJS.ProcessEnv = process.env): string {
    return environment.PROPR_AGENT_MCP_URL || `${internalApiUrl(environment)}/api/mcp`;
}

async function postSigned(
    path: string,
    runId: string,
    body: { phase: AgentRunPhase; grantId?: string; expiredBy?: number },
    { environment = process.env, fetchImpl = fetch, now = Date.now }: McpGrantClientOptions,
): Promise<Record<string, unknown>> {
    const secret = environment.SYSTEM_TASK_SECRET;
    if (!secret) throw new AgentRunMcpGrantError('SYSTEM_TASK_SECRET is not configured on the worker', null, 'SYSTEM_TASK_SECRET_MISSING');
    const ts = now();
    const signature = signAgentRunGrantRequest(secret, runId, body.phase, ts);
    let response: Response;
    try {
        response = await fetchImpl(`${internalApiUrl(environment)}/api/internal/agent-runs/${encodeURIComponent(runId)}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ ...body, ts, signature }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
    } catch (error) {
        throw new AgentRunMcpGrantError(`ProPR API unreachable: ${error instanceof Error ? error.message : String(error)}`, null, 'API_UNREACHABLE');
    }
    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
        const code = typeof payload.error === 'string' ? payload.error : null;
        const message = typeof payload.message === 'string' ? payload.message : `HTTP ${response.status}`;
        throw new AgentRunMcpGrantError(`ProPR MCP grant request failed (${code ?? response.status}): ${message}`, response.status, code);
    }
    return payload;
}

/**
 * The plan of the first runner the agent lists (in order of preference) that
 * can reach ProPR MCP: a listed runner without a usable transport is skipped,
 * as placement skips a runner that cannot run the run, instead of refusing a
 * grant a later runner could carry. Placement then keeps the run on a runner
 * that can carry the transport planned here. A lone runner keeps its own
 * plan (and refusal); a list none of whose runners can reach MCP is
 * unavailable, naming each runner's reason. A runner that cannot run the
 * workspace transport `PROPR_WORKSPACE_TRANSPORT` sets is planned for only
 * when no listed runner that can run it reaches MCP: placement refuses it for
 * the transport, and a grant planned for it could leave the capable runners
 * unable to carry the grant. So is a runner that cannot run the agent's
 * configuration (its agent type, or the CLI version it selects), which
 * placement refuses as well, and one that cannot apply the library items the
 * run adds explicitly: extension preparation refuses it for them and keeps
 * only runners that can carry this grant, so a grant planned for it would
 * leave no runner that can apply the items.
 *
 * Loaded on first use: suites that mock `@propr/core` with an enumerated
 * export list load this module through the scheduler without requesting grants.
 */
async function defaultTransportPlan(
    runtime: string | null | undefined, environment: NodeJS.ProcessEnv,
    { agentConfig, extensions, extensionLibrary }: Pick<McpGrantClientOptions, 'agentConfig' | 'extensions' | 'extensionLibrary'> = {},
): Promise<AgentRunMcpTransportPlan> {
    const {
        configuredWorkspaceTransportRefusal, explicitExtensionRunnerRefusal, getAgentRuntime, planAgentRunMcpTransport, resolveAgentRunNetworkPolicy, resolveAgentRunnerList,
    } = await import('@propr/core');
    const listed = resolveAgentRunnerList(runtime ? { runtime } : null, environment);
    const usable = listed.filter(entry => !entry.refusal);
    if (!usable.length) throw new Error(listed[0].refusal);
    let policy: Promise<Awaited<ReturnType<typeof resolveAgentRunNetworkPolicy>>> | undefined;
    const unavailable: string[] = [];
    let placementRefused: AgentRunMcpTransportPlan | undefined;
    // What placement asks `unsupportedAgentConfig` (see `refusalOf`), known before the spec: the agent type and its CLI version.
    const agentType = agentConfig?.type;
    const configRefusal = (selected: ReturnType<typeof getAgentRuntime>) =>
        agentType ? selected.unsupportedAgentConfig?.({ ...agentConfig, runtime: runtime ?? undefined }, { profile: { agentType } }) : undefined;
    // What extension preparation asks `applyRuntimeSupport` of each listed runner for the explicitly added items.
    let extensionRefusal: Awaited<ReturnType<typeof explicitExtensionRunnerRefusal>> | null | undefined = null;
    const extensionRefused = async (runnerId: string) => {
        if (!extensions || !agentConfig) return undefined;
        if (extensionRefusal === null) extensionRefusal = await explicitExtensionRunnerRefusal(agentConfig, extensions, { environment, ...(extensionLibrary ? { store: extensionLibrary } : {}) }).catch(() => undefined);
        return extensionRefusal?.(runnerId);
    };
    for (const { runner } of usable) {
        const selected = getAgentRuntime({ runtime: runner.id }, environment);
        const mode = selected.kind === 'sprites' ? (await (policy ??= resolveAgentRunNetworkPolicy()))?.mode : undefined;
        const plan = planAgentRunMcpTransport(selected, environment, mode);
        if (usable.length === 1) return plan;
        if (plan.transport === 'unavailable') {
            unavailable.push(`${runner.id}: ${plan.reason}`);
            continue;
        }
        if (!configRefusal(selected) && !configuredWorkspaceTransportRefusal(selected, environment) && !await extensionRefused(runner.id)) return plan;
        placementRefused ??= plan;
    }
    if (placementRefused) return placementRefused;
    return { transport: 'unavailable', reason: `No listed agent runner can reach ProPR MCP: ${unavailable.join('; ')}` };
}

/**
 * Requests a grant for one phase; the run must be `running` (report) or `acting` (action).
 *
 * MCP networking is a runtime capability: a runtime that can join the
 * private (API-only Compose) network gets the internal URL and that network;
 * one that cannot falls back to a reachable URL (`PROPR_AGENT_MCP_URL`, or
 * `API_PUBLIC_URL` + `/api/mcp`) authenticated by the per-run grant token
 * alone, or, on Sprites without a public HTTPS URL, to a loopback URL that a
 * per-run SSH reverse forward carries to the internal API. When none is
 * possible no grant is issued at all.
 */
export async function requestAgentRunMcpGrant(runId: string, phase: AgentRunPhase, options: McpGrantClientOptions = {}): Promise<IssuedAgentRunMcpGrant> {
    const environment = options.environment ?? process.env;
    const plan = options.planTransport ? options.planTransport() : await defaultTransportPlan(options.runtime, environment, options);
    if (plan.transport === 'unavailable') throw new AgentRunMcpGrantError(plan.reason, null, 'MCP_NETWORK_UNAVAILABLE');
    const payload = await postSigned('/mcp-grants', runId, { phase }, options);
    const { grantId, url, token, expiresAt } = payload;
    if (typeof grantId !== 'string' || typeof token !== 'string' || typeof expiresAt !== 'number') {
        throw new AgentRunMcpGrantError('ProPR MCP grant response is malformed', null, 'INVALID_RESPONSE');
    }
    const scopes = Array.isArray(payload.scopes) ? payload.scopes.filter((scope): scope is string => typeof scope === 'string') : [];
    if (plan.transport === 'reachable-url') return { grantId, phase, url: plan.url, token, expiresAt, network: null, transport: 'reachable-url', scopes };
    // The URL is the loopback end of the runtime's per-run SSH reverse forward.
    if (plan.transport === 'ssh-reverse-forward') return { grantId, phase, url: plan.url, token, expiresAt, network: null, transport: 'ssh-reverse-forward', scopes };
    // The URL is the loopback end of the forward on the remote runner's connection.
    if (plan.transport === 'runner-forward') return { grantId, phase, url: plan.url, token, expiresAt, network: null, transport: 'runner-forward', scopes };
    // An explicit worker-side URL wins: it describes the network the worker launches containers on.
    const mcpUrl = environment.PROPR_AGENT_MCP_URL || (typeof url === 'string' && url ? url : agentContainerMcpUrl(environment));
    // A custom endpoint does not authorize joining any Compose network.
    const network = environment.PROPR_AGENT_MCP_URL?.trim() && !environment.PROPR_AGENT_DOCKER_NETWORK?.trim()
        ? null
        : await (options.resolveNetwork ?? (() => mcpContainerNetwork({ environment })))();
    return { grantId, phase, url: mcpUrl, token, expiresAt, network, transport: network ? 'private-network' : 'reachable-url', scopes };
}

/**
 * Grant request options for the run's agent: its own runtime setting (none
 * for the instance default), its configuration and the library items the run
 * adds explicitly, so a listed runner that cannot run the agent, or apply
 * those items, is not planned for.
 */
export function mcpGrantRuntimeOptions(
    runtime: string | undefined, agentConfig?: McpGrantClientOptions['agentConfig'], extensions?: McpGrantClientOptions['extensions'],
): [] | [McpGrantClientOptions] {
    if (!runtime && !agentConfig) return [];
    return [{ ...(runtime ? { runtime } : {}), ...(agentConfig ? { agentConfig } : {}), ...(extensions ? { extensions } : {}) }];
}

/**
 * Revokes the grant a phase was issued; a grant that is already gone is not an
 * error. Without `grantId`, whatever grant the phase currently holds is
 * revoked; `expiredBy` then limits that to a grant that expired by that time.
 */
export async function revokeAgentRunMcpGrant(
    runId: string,
    grant: Pick<IssuedAgentRunMcpGrant, 'phase'> & { grantId?: string; expiredBy?: number },
    options: McpGrantClientOptions = {},
): Promise<RevokedAgentRunMcpGrant> {
    const payload = await postSigned('/mcp-grants/revoke', runId, { phase: grant.phase, grantId: grant.grantId, expiredBy: grant.expiredBy }, options);
    return {
        revoked: payload.revoked === true,
        grantId: typeof payload.grantId === 'string' ? payload.grantId : null,
        calls: typeof payload.calls === 'number' && Number.isFinite(payload.calls) ? payload.calls : null,
        mutatingOperations: countOrNull(payload.mutatingOperations),
    };
}

/**
 * Revokes a phase's grant when the phase ends. Expiry is only a backstop; a
 * revoke that fails is logged and left to the terminal-run sweep. A grant that
 * ends without one recorded call is reported too: the agent most likely never
 * reached the MCP endpoint, which otherwise only shows up as the agent saying
 * the `propr` tools were unavailable. Returns what the API reported, or null
 * when there was no grant or the revoke failed.
 */
export async function revokeGrantQuietly(
    revoke: typeof revokeAgentRunMcpGrant,
    runId: string,
    grant: IssuedAgentRunMcpGrant | null,
    log: Pick<Logger, 'warn'>,
): Promise<RevokedAgentRunMcpGrant | null> {
    if (!grant) return null;
    try {
        const result = await revoke(runId, grant) as RevokedAgentRunMcpGrant | undefined;
        if (result?.revoked && result.calls === 0) {
            log.warn(
                { runId, phase: grant.phase, grantId: grant.grantId, mcpUrl: grant.url, network: grant.network ?? 'bridge' },
                'Agent run MCP grant ended without a single recorded call: the agent container most likely could not reach the ProPR MCP endpoint (check PROPR_AGENT_MCP_URL and PROPR_AGENT_DOCKER_NETWORK)',
            );
        }
        return result ?? null;
    } catch (error) {
        log.warn({ runId, grantId: grant.grantId, err: error instanceof Error ? error.message : String(error) }, 'Could not revoke agent run MCP grant');
        return null;
    }
}

/**
 * Runs the phase's agent so that its admission registers as the parent of the
 * analyses the API launches for its ProPR MCP tool calls (#3480). The grant
 * identifies the calling run on the API side; without a grant nothing can
 * call back, so nothing registers.
 */
export function asAgentRunAdmissionParent<T>(grant: Pick<IssuedAgentRunMcpGrant, 'grantId'> | null, operation: () => Promise<T>): Promise<T> {
    return grant ? runAsAgentAdmissionParent(agentRunGrantParentScope(grant.grantId), operation) : operation();
}
