/** Resolution of the physical agent-run admission configuration from the environment. */
import { AGENT_RUN_ALIAS_LIMITS_ENV, parseAgentRunAliasLimits, type AgentRunAliasLimits } from './agentRunAliasLimits.js';
import { AGENT_RUN_NESTED_LIMIT_ENV, parseAgentRunNestedLimit } from './agentRunNesting.js';

/** Fleet's existing server-side activation boundary is PROPR_FLEET_CONTROL_SECRET.
 * WORKER_CONCURRENCY is provisioned by Fleet, not the persisted UI setting.
 * Deliberately separate from #2989's per-worker CONFIG_REPO resolver. */
export interface AdmissionConfig {
    instance: string; limit: number; generation?: number;
    /** Per-direct-agent ceilings. Deliberately outside the fenced identity:
     * each acquire passes the current value, so changes need no drain. */
    aliasLimits?: AgentRunAliasLimits;
    /** Running nested executions one parent may carry (`PROPR_AGENT_RUN_NESTED_LIMIT`); absent = the default. */
    nestedLimit?: number;
}

export function resolveAgentRunAdmission(env: NodeJS.ProcessEnv = process.env): AdmissionConfig | null {
    const config = resolveGlobalAgentRunAdmission(env);
    const aliasLimits = parseAgentRunAliasLimits(env[AGENT_RUN_ALIAS_LIMITS_ENV], config?.limit ?? null);
    const nestedLimit = parseAgentRunNestedLimit(env[AGENT_RUN_NESTED_LIMIT_ENV]);
    if (nestedLimit !== undefined && !config) throw new Error(`${AGENT_RUN_NESTED_LIMIT_ENV} requires agent-run admission (PROPR_AGENT_RUN_LIMIT or the Hosted entitlement)`);
    if (!config) return null;
    return { ...config, ...(aliasLimits ? { aliasLimits } : {}), ...(nestedLimit !== undefined ? { nestedLimit } : {}) };
}

function resolveGlobalAgentRunAdmission(env: NodeJS.ProcessEnv): AdmissionConfig | null {
    const hosted = Boolean(env.PROPR_FLEET_CONTROL_SECRET);
    if (!hosted && env.PROPR_AGENT_RUN_LIMIT === undefined) return null;
    const raw = hosted ? env.WORKER_CONCURRENCY : env.PROPR_AGENT_RUN_LIMIT;
    const limit = raw?.trim() ? Number(raw) : NaN;
    if (!Number.isSafeInteger(limit) || limit < 1 || (hosted && ![2, 6, 12].includes(limit))) {
        throw new Error('Invalid physical agent-run entitlement; Hosted requires WORKER_CONCURRENCY=2, 6 or 12');
    }
    const instance = env.PROPR_INSTANCE_ID?.trim();
    if (!instance) throw new Error('Agent-run admission requires PROPR_INSTANCE_ID');
    const generation = env.PROPR_AGENT_RUN_GENERATION === undefined ? 0 : Number(env.PROPR_AGENT_RUN_GENERATION);
    if (!Number.isSafeInteger(generation) || generation < 0 || env.PROPR_AGENT_RUN_GENERATION?.trim() === '') {
        throw new Error('Invalid PROPR_AGENT_RUN_GENERATION; expected a nonnegative safe integer');
    }
    return generation ? { instance, limit, generation } : { instance, limit };
}
