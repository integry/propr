import type { AgentTankAccountState, AgentTankUsageWindow } from '@propr/shared';

/**
 * Agent Tank vocabulary shared by both transports (HTTP and bundled).
 *
 * This lives apart from `agentTankService.ts` so the bundled runner can reuse
 * the provider-key mapping and the response shape without importing the
 * transport router that imports it back.
 */

const AGENT_TANK_AGENT_ALIASES: Record<string, string> = {
    antigravity: 'agy',
};

const PROPR_AGENT_ALIASES: Record<string, string> = Object.fromEntries(
    Object.entries(AGENT_TANK_AGENT_ALIASES).map(([proprAgent, tankAgent]) => [tankAgent, proprAgent])
);

/**
 * Translate ProPR agent aliases to Agent Tank provider keys.
 *
 * ProPR exposes Google's agent as "antigravity", while Agent Tank tracks the
 * same provider under the CLI key "agy".
 */
export function toAgentTankAgent(agent: string): string {
    return AGENT_TANK_AGENT_ALIASES[agent] || agent;
}

// Account-scoped reads and bundled probes must agree: a configured account
// map replaces the bundled aggregate, so dropping a provider here hides it.
const USAGE_PROVIDERS = new Set(['claude', 'codex', 'grok', 'agy', 'opencode']);

/** Agent Tank provider keys with a subscription usage endpoint. */
export function supportsAgentTankUsage(provider: string): boolean {
    return USAGE_PROVIDERS.has(provider);
}

/** Translate Agent Tank provider keys back to ProPR agent aliases. */
export function toProprAgent(agent: string): string {
    return PROPR_AGENT_ALIASES[agent] || agent;
}

/**
 * Response shape from GET /status/:agent
 *
 * Example call:
 *   const status = await getStatus('claude');
 *   // GET http://0.0.0.0:3456/status/claude
 *   // => { "name": "claude", "usage": { "session": { "percent": 42, ... }, ... }, ... }
 */
export interface AgentStatusResponse {
    name: string;
    /** When present, name is the exact configured account alias, not a provider ID. */
    accountProvider?: string;
    /** Internal, non-enumerable provenance, never copy or expose credentials or paths. */
    accountScope?: string;
    /** Internal receipt for a fresh measurement committed by this operator probe. */
    operatorRefreshVerified?: true;
    /** Quota was withheld because the probe's active login could not be tied to this account. */
    identityUnverified?: true;
    /** Internal: Claude preflight rotated the selected input before measurement. */
    credentialProbeAdvanced?: true;
    accountState?: AgentTankAccountState;
    usage: Record<string, unknown>;
    metadata?: Record<string, unknown>;
    lastUpdated?: string;
    error?: string | null;
    isRefreshing?: boolean;
    /**
     * Agent Tank 0.10+ canonical fields, carried next to the legacy `usage`
     * payload (which 0.10 keeps under `raw`). Absent against a 0.9.x daemon.
     */
    windows?: AgentTankUsageWindow[];
    plan?: string | null;
}

export type { AgentTankUsageWindow } from '@propr/shared';

/**
 * Whether a status map describes any provider at all.
 *
 * A run can succeed and still describe nothing: bundled mode returns an empty
 * map when no enabled agent is a provider Agent Tank can inspect, and a daemon
 * with nothing configured answers the same way. This only separates "nothing to
 * inspect" from "something was inspected" so callers can name that reason; it is
 * NOT a readiness answer - use `hasUsableAgentTankStatuses` for that.
 */
export function hasAgentTankStatuses(agents: Record<string, AgentStatusResponse> | undefined): boolean {
    return !!agents && Object.keys(agents).length > 0;
}

/**
 * Whether one provider status is evidence that usage monitoring actually works.
 *
 * A provider Agent Tank could not read is still reported as a status *object*
 * carrying the failure - `{"claude":{"usage":{},"error":"Timeout waiting for
 * usage data"}}` - so the presence of a key proves only that a provider key was
 * configured. A status with an error, or with no usage fields at all, cannot
 * produce a single number for the capacity gauge, so it is not usable evidence.
 */
function hasUsableLegacyUsage(usage: Record<string, unknown> | undefined): boolean {
    if (!usage || typeof usage !== 'object') return false;
    for (const value of Object.values(usage)) {
        if (typeof value === 'number' && Number.isFinite(value)) return true;
        if (Array.isArray(value) && value.length > 0) return true;
        if (isRecord(value) && Object.values(value).some(item => typeof item === 'number' && Number.isFinite(item))) return true;
    }
    return false;
}

export function isUsableAgentTankStatus(status: AgentStatusResponse | undefined): boolean {
    if (!status || status.error || (status.accountState && status.accountState !== 'fresh')) return false;
    if (Array.isArray(status.windows)) {
        return status.windows.some(window => [window.used_percent, window.remaining_percent].some(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100));
    }
    return hasUsableLegacyUsage(status.usage);
}

/**
 * Whether a status map is evidence that usage monitoring actually works.
 *
 * Readiness and a successful refresh promise a capacity gauge that can show a
 * number, so they ask for at least one provider whose usage actually came back:
 * an all-error snapshot refreshed nothing, however many keys it carries.
 */
export function hasUsableAgentTankStatuses(agents: Record<string, AgentStatusResponse> | undefined): boolean {
    return !!agents && Object.values(agents).some(isUsableAgentTankStatus);
}

/** Normalize a single Agent Tank status object to ProPR-facing agent names. */
export function normalizeAgentTankStatus(status: AgentStatusResponse): AgentStatusResponse {
    return status.accountProvider ? status : { ...status, name: toProprAgent(status.name) };
}

/** Normalize a GET /status response map to ProPR-facing agent keys and names. */
export function normalizeAgentTankAgents(agents: Record<string, AgentStatusResponse>): Record<string, AgentStatusResponse> {
    return Object.fromEntries(
        Object.entries(agents).map(([agent, status]) => {
            if (status.accountProvider) return [agent, status];
            const proprAgent = toProprAgent(agent);
            return [proprAgent, { ...status, name: toProprAgent(status.name || agent) }];
        })
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function finiteOrNull(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
    return typeof value === 'string' ? value : null;
}

function parseWindows(value: unknown): AgentTankUsageWindow[] {
    if (!Array.isArray(value)) return [];
    return value.filter(isRecord).map(window => ({
        // Do not turn malformed scopes into account-wide session quotas.
        type: typeof window.type === 'string' && (window.model == null || typeof window.model === 'string') ? window.type : 'unknown',
        label: typeof window.label === 'string' ? window.label : '',
        model: stringOrNull(window.model),
        used_percent: finiteOrNull(window.used_percent),
        remaining_percent: finiteOrNull(window.remaining_percent),
        resets_at: stringOrNull(window.resets_at),
        resets_in_seconds: finiteOrNull(window.resets_in_seconds),
    }));
}

/** Whether one status object is in Agent Tank 0.10's canonical provider shape. */
export function isCanonicalAgentTankProvider(value: unknown): value is Record<string, unknown> {
    return isRecord(value) && Array.isArray(value.windows) && ('raw' in value || 'provider' in value);
}

/** A 0.9.x per-provider payload, as `raw` in 0.10 or the whole object before. */
function parseLegacyStatus(value: Record<string, unknown>, fallbackName: string): AgentStatusResponse {
    const status: AgentStatusResponse = {
        name: typeof value.name === 'string' && value.name ? value.name : fallbackName,
        usage: isRecord(value.usage) ? value.usage : {},
        error: typeof value.error === 'string' && value.error ? value.error : null,
    };
    if (isRecord(value.metadata)) status.metadata = value.metadata;
    if (typeof value.lastUpdated === 'string') status.lastUpdated = value.lastUpdated;
    if (value.isRefreshing === true) status.isRefreshing = true;
    return status;
}

/**
 * Read one provider status in either Agent Tank response generation.
 *
 * 0.10 moved every provider onto one canonical object (`id`, `windows`, ...)
 * and kept the 0.9.x payload, untouched, under `raw`. Every ProPR consumer -
 * the sidebar, per-call deltas, synthetic routing - reads that legacy `usage`
 * shape, so it stays the primary field and the canonical windows ride along.
 * A daemon that has not been upgraded keeps answering in the old shape, which
 * passes through unchanged.
 */
export function parseAgentTankStatus(value: unknown, fallbackName = ''): AgentStatusResponse | undefined {
    if (!isRecord(value)) return undefined;
    if (!isCanonicalAgentTankProvider(value)) return parseLegacyStatus(value, fallbackName);
    const status = parseLegacyStatus(isRecord(value.raw) ? value.raw : {}, '');
    // raw.name is a display label. Neither it nor the requested URL proves
    // account identity when a canonical daemon omits its ID.
    status.name = stringOrNull(value.id) ?? '';
    // The canonical object is the newer, authoritative view of freshness and failure.
    if (typeof value.last_updated === 'string') status.lastUpdated = value.last_updated;
    if (typeof value.error === 'string' && value.error) status.error = value.error;
    if (value.status === 'refreshing') status.isRefreshing = true;
    status.windows = parseWindows(value.windows);
    status.plan = stringOrNull(value.plan);
    return status;
}

/**
 * Read a `GET /status` (or `--once --json`) document in either generation:
 * 0.10's `{ providers: [...] }`, the 0.9.x map keyed by agent id, or an
 * `{ agents: {...} }` wrapper around that map.
 */
export function parseAgentTankStatusMap(value: unknown): Record<string, AgentStatusResponse> {
    if (!isRecord(value)) return {};
    const agents: Record<string, AgentStatusResponse> = {};
    if (Array.isArray(value.providers)) {
        for (const provider of value.providers) {
            if (!isRecord(provider)) continue;
            const key = stringOrNull(provider.id) || stringOrNull(provider.provider);
            if (!key) continue;
            const status = parseAgentTankStatus(provider, key);
            // Aggregate display may fall back to the provider key, unlike admission.
            if (status) agents[key] = status.name ? status : { ...status, name: key };
        }
        return agents;
    }
    const source = isRecord(value.agents) ? value.agents : value;
    for (const [key, entry] of Object.entries(source)) {
        const status = parseAgentTankStatus(entry, key);
        if (status) agents[key] = status;
    }
    return agents;
}
