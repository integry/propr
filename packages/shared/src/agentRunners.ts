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
        seen.add(id);
        runners.push({ id, kind, settings, enabled: raw.enabled !== false, ...(limit !== undefined && { limit }) });
    });
    return { runners, errors };
}
