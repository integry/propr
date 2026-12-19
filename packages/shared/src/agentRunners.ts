import { PLUGIN_PROVIDER_AGENT_RUNTIME, parseProviderRunnerConfig } from './pluginRunnerProviders.js';

/**
 * Runners: named instances of an agent runtime kind. An agent's `runtime`
 * value and `PROPR_AGENT_RUNTIME` name a runner. The built-in runners
 * `docker`, `sprites` and `fly-machines` always exist, are configured from the
 * worker environment and are never stored; operator-defined runners are stored
 * with the instance settings under {@link AGENT_RUNNERS_CONFIG_KEY}.
 */

/** Instance settings key holding the operator-defined runners. */
export const AGENT_RUNNERS_CONFIG_KEY = 'agent_runners';

export const BUILT_IN_AGENT_RUNNER_IDS = ['docker', 'sprites', 'fly-machines'] as const;
export type BuiltInAgentRunnerId = typeof BUILT_IN_AGENT_RUNNER_IDS[number];

/** Runner ids and runtime kinds share the runtime name syntax. */
export const AGENT_RUNNER_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** Kind-specific settings; each runtime kind reads the keys it understands. */
export type AgentRunnerSettings = Record<string, string | number | boolean>;

/**
 * A runner's own compute rate, set by the operator. Every given rate is added
 * up; `monthlyUsd` (an owned machine, or a VM billed by the month) counts as
 * `monthlyUsd / 730` per hour of wall time. It takes precedence over a price
 * fetched from the runner's provider and over the kind's entry in
 * `PROPR_COMPUTE_RATES`.
 */
export interface AgentRunnerRate {
    /** Per hour of wall time. */
    perHourUsd?: number;
    /** Per CPU-second consumed. */
    perCpuSecondUsd?: number;
    /** Per GiB-hour of memory over wall time. */
    perGiBHourUsd?: number;
    /** Fixed monthly cost of an owned machine, converted to an hourly rate. */
    monthlyUsd?: number;
    /**
     * Billed while no run is on it (a VM kept up, an owned machine): its idle
     * cost is reported. Defaults to true when `monthlyUsd` is set, else false.
     */
    billedWhileIdle?: boolean;
}

/** What every surface says about a compute cost. */
export const COMPUTE_LIST_PRICE_NOTE = "Compute cost is the list price of the measured usage, not the provider's invoice: discounts, free allowances and taxes are not reflected.";

/** Hours in an average month (8760 / 12), for converting a monthly cost to an hourly rate. */
export const HOURS_PER_MONTH = 730;

export const AGENT_RUNNER_RATE_KEYS = ['perHourUsd', 'perCpuSecondUsd', 'perGiBHourUsd', 'monthlyUsd'] as const;

export interface AgentRunnerDefinition {
    id: string;
    /** The runtime kind this runner is an instance of, e.g. `docker` or `sprites`. */
    kind: string;
    settings: AgentRunnerSettings;
    enabled: boolean;
    /** Operator limit on this runner's concurrent runs; absent means no operator limit. */
    limit?: number;
    /** Set on the synthesised built-in runners, never stored. */
    builtIn?: boolean;
    /** The operator's compute rate for this runner; absent leaves it to a provider price or the rate table. */
    rate?: AgentRunnerRate;
}

/**
 * Validate a runner's rate: an object of non-negative finite numbers (as the
 * `PROPR_COMPUTE_RATES` table requires) and an optional `billedWhileIdle`
 * flag. Returns undefined for no rate (absent, null or empty), or an error.
 */
export function parseAgentRunnerRate(value: unknown, label = 'Runner'): { rate?: AgentRunnerRate; error?: string } {
    if (value === undefined || value === null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) return { error: `${label}: rate must be an object` };
    const rate: AgentRunnerRate = {};
    for (const [key, amount] of Object.entries(value as Record<string, unknown>)) {
        if (key === 'billedWhileIdle') {
            if (typeof amount !== 'boolean') return { error: `${label}: rate billedWhileIdle must be true or false` };
            rate.billedWhileIdle = amount;
            continue;
        }
        if (!(AGENT_RUNNER_RATE_KEYS as readonly string[]).includes(key)) return { error: `${label}: unknown rate "${key}"` };
        if (amount === undefined || amount === null) continue;
        if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return { error: `${label}: rate "${key}" must be a non-negative number` };
        rate[key as typeof AGENT_RUNNER_RATE_KEYS[number]] = amount;
    }
    if (!AGENT_RUNNER_RATE_KEYS.some(key => rate[key] !== undefined)) {
        return rate.billedWhileIdle !== undefined ? { error: `${label}: rate billedWhileIdle needs a rate` } : {};
    }
    return { rate };
}

/** Whether runner `runner` is billed while idle: its rate says so, or it has a monthly cost. */
export function agentRunnerBilledWhileIdle(runner: Pick<AgentRunnerDefinition, 'rate'>): boolean {
    const rate = runner.rate;
    if (!rate) return false;
    return rate.billedWhileIdle ?? rate.monthlyUsd !== undefined;
}

export function isBuiltInAgentRunnerId(id: string): id is BuiltInAgentRunnerId {
    return (BUILT_IN_AGENT_RUNNER_IDS as readonly string[]).includes(id);
}

/** The built-in runners: one per built-in kind, id equal to kind, configured from the environment. */
export function builtInAgentRunners(): AgentRunnerDefinition[] {
    return BUILT_IN_AGENT_RUNNER_IDS.map(id => ({ id, kind: id, settings: {}, enabled: true, builtIn: true }));
}

export interface AgentRunnerDefinitionsParseResult {
    runners: AgentRunnerDefinition[];
    errors: string[];
}

function parseSettings(value: unknown, label: string, errors: string[]): AgentRunnerSettings | undefined {
    if (value === undefined || value === null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) {
        errors.push(`${label}: settings must be an object`);
        return undefined;
    }
    const settings: AgentRunnerSettings = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (typeof entry !== 'string' && typeof entry !== 'boolean' && !(typeof entry === 'number' && Number.isFinite(entry))) {
            errors.push(`${label}: setting "${key}" must be a string, number or boolean`);
            return undefined;
        }
        settings[key] = entry;
    }
    return settings;
}

/**
 * Validate stored or submitted operator-defined runners. Invalid entries are
 * reported and left out; built-in ids are reserved and duplicates refused.
 */
export function parseAgentRunnerDefinitions(value: unknown): AgentRunnerDefinitionsParseResult {
    const errors: string[] = [];
    const runners: AgentRunnerDefinition[] = [];
    if (value === undefined || value === null) return { runners, errors };
    if (!Array.isArray(value)) return { runners, errors: ['Runner definitions must be a list'] };
    const seen = new Set<string>();
    value.forEach((entry, index) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            errors.push(`Runner ${index + 1}: must be an object`);
            return;
        }
        const raw = entry as Record<string, unknown>;
        const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
        const label = id ? `Runner "${id}"` : `Runner ${index + 1}`;
        if (!AGENT_RUNNER_ID_PATTERN.test(id)) {
            errors.push(`${label}: id must start with a letter and use lowercase letters, digits and hyphens (at most 32 characters)`);
            return;
        }
        if (isBuiltInAgentRunnerId(id)) {
            errors.push(`${label}: "${id}" is a built-in runner id`);
            return;
        }
        if (seen.has(id)) {
            errors.push(`${label}: duplicate id`);
            return;
        }
        const kind = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : '';
        if (!AGENT_RUNNER_ID_PATTERN.test(kind)) {
            errors.push(`${label}: kind must name a runtime kind`);
            return;
        }
        if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
            errors.push(`${label}: enabled must be true or false`);
            return;
        }
        let limit: number | undefined;
        if (raw.limit !== undefined && raw.limit !== null) {
            if (typeof raw.limit !== 'number' || !Number.isInteger(raw.limit) || raw.limit < 1) {
                errors.push(`${label}: limit must be a positive whole number`);
                return;
            }
            limit = raw.limit;
        }
        const settings = parseSettings(raw.settings, label, errors);
        if (!settings) return;
        if (kind === PLUGIN_PROVIDER_AGENT_RUNTIME) {
            const provider = parseProviderRunnerConfig(settings);
            if ('error' in provider) {
                errors.push(`${label}: ${provider.error}`);
                return;
            }
        }
        const { rate, error: rateError } = parseAgentRunnerRate(raw.rate, label);
        if (rateError) {
            errors.push(rateError);
            return;
        }
        seen.add(id);
        runners.push({ id, kind, settings, enabled: raw.enabled !== false, ...(limit !== undefined && { limit }), ...(rate && { rate }) });
    });
    return { runners, errors };
}
