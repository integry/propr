/**
 * Wraps LLM execution with Agent Tank usage tracking.
 *
 * Fetches usage status from the local Agent Tank daemon around the LLM call,
 * computes the delta, and returns the combined metrics alongside the execution
 * result. The pre-call snapshot is started concurrently with the LLM call so
 * Agent Tank never delays the actual model request.
 *
 * If Agent Tank is disabled (AGENT_TANK_URL is empty or set to "false"),
 * the wrapper skips status fetching and runs the LLM call directly.
 *
 * @example
 *   // Pre-call status (GET /status/claude):
 *   // {
 *   //   "name": "claude",
 *   //   "usage": {
 *   //     "session": { "percent": 42, "resetsInSeconds": 764 },
 *   //     "weeklyAll": { "percent": 31, "resetsInSeconds": 364364 }
 *   //   },
 *   //   "lastUpdated": "2026-03-08T21:47:15.090Z"
 *   // }
 *   //
 *   // Post-call status:
 *   // {
 *   //   "name": "claude",
 *   //   "usage": {
 *   //     "session": { "percent": 58, "resetsInSeconds": 500 },
 *   //     "weeklyAll": { "percent": 35, "resetsInSeconds": 363000 }
 *   //   },
 *   //   "lastUpdated": "2026-03-08T21:50:22.000Z"
 *   // }
 *   //
 *   // Computed delta:
 *   // {
 *   //   "session": { "percent": 16, "resetsInSeconds": -264 },
 *   //   "weeklyAll": { "percent": 4, "resetsInSeconds": -1364 }
 *   // }
 *
 *   const { result, usageMetrics } = await executeWithUsageTracking(
 *     'claude',
 *     async () => runLlmCall(),
 *   );
 */

import logger from '../../../utils/logger.js';
import { comparableUsageBefore } from '../../../services/accountUsageDelta.js';
import { refreshAgent, getStatus, calculateDelta, type AgentStatusResponse } from '../../../services/agentTankService.js';
import { loadAgentTankSettings } from '../../../config/configManager.js';

/** Options accepted by {@link executeWithUsageTracking}. */
export interface UsageTrackingOptions {
    /** Timeout for each HTTP request; bundled mode uses AGENT_TANK_BUNDLED_TIMEOUT_MS. */
    timeoutMs?: number;
    /** Executing account alias (defaults to the agent); bundled probes require matching cached provenance. */
    alias?: string;
    /** Execute without quota probes, for latency-sensitive health checks. */
    skipUsageTracking?: boolean;
}

/** Result returned by {@link executeWithUsageTracking}. */
export interface UsageTrackingResult<T> {
    /** The value returned by the wrapped LLM execution function. */
    result: T;
    /** Usage metrics captured around the call, or null if tracking was skipped. */
    usageMetrics: UsageTrackingMetrics | null;
}

/**
 * A single structured usage metric record for DB storage.
 *
 * Each LLM call may produce multiple records — one per metric key
 * (e.g. "session", "weeklyAll", "weeklySonnet" for Claude).
 */
export interface UsageMetricRecord {
    /** The agent name (e.g. "claude", "antigravity", "codex"). */
    agent: string;
    /** The metric key (e.g. "session", "weeklyAll", "fiveHour"). */
    metricKey: string;
    /** The percentage-point delta consumed by this call. */
    metricValue: number;
}

/** Metrics captured by the usage tracking wrapper. */
export interface UsageTrackingMetrics {
    /** Agent Tank status snapshot taken before the LLM call. */
    preCall: AgentStatusResponse;
    /** Agent Tank status snapshot taken after the LLM call. */
    postCall: AgentStatusResponse;
    /** Computed numeric difference between post and pre usage values. */
    delta: Record<string, unknown>;
    /** Structured per-metric records for DB storage. */
    records: UsageMetricRecord[];
    /** ISO 8601 timestamp of when the metrics were captured. */
    timestamp: string;
    /** The agent name that was queried. */
    agent: string;
}

/**
 * Returns true when Agent Tank tracking is enabled.
 *
 * Checks the database settings for the Agent Tank configuration. Tracking is
 * off in `disabled` mode, and in `external` mode when the URL is empty or
 * invalid. `bundled` mode needs no URL — it runs the CLI in the agent image.
 */
export async function isAgentTankEnabled(): Promise<boolean> {
    try {
        const settings = await loadAgentTankSettings();
        // Bundled mode contacts no URL at all, so the URL sanity checks only
        // apply to the external transport.
        const enabled = settings.mode === 'bundled'
            || (settings.mode === 'external'
                && !!settings.url && settings.url !== 'false' && settings.url !== '0');
        logger.info({ enabled, mode: settings.mode }, 'Agent Tank enabled check');
        return enabled;
    } catch (err) {
        logger.warn({ error: (err as Error).message }, 'Failed to load Agent Tank settings, assuming disabled');
        return false;
    }
}

/**
 * Map of raw Agent Tank metric keys to human-readable labels.
 *
 * Keys not in this map are title-cased automatically
 * (e.g. "fiveHour" → "Five Hour").
 */
const METRIC_KEY_LABELS: Record<string, string> = {
    session: 'Session',
    weeklyAll: 'Weekly',
    weeklySonnet: 'Sonnet',
    weeklyFable: 'Fable',
    weeklyOpus: 'Opus',
    weeklyHaiku: 'Haiku',
    fiveHour: 'Five Hour',
    weekly: 'Weekly',
    daily: 'Daily',
    monthly: 'Monthly',
};

/**
 * Convert a raw metric key to a human-readable label.
 *
 * Uses the lookup table first, then falls back to splitting camelCase
 * and title-casing each word (e.g. "someMetric" → "Some Metric").
 */
export function humanizeMetricKey(key: string): string {
    if (METRIC_KEY_LABELS[key]) return METRIC_KEY_LABELS[key];
    // Split camelCase and title-case each word
    return key
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/^./, c => c.toUpperCase());
}

/**
 * Extract structured metric records from an Agent Tank usage delta.
 *
 * Walks the delta object looking for "percent" values at the first or
 * second nesting level and produces one record per metric key.
 * Records with a 0% delta are excluded (nothing consumed).
 *
 * Examples of delta shapes handled:
 *   Claude:  { session: { percent: 16 }, weeklyAll: { percent: 4 } }
 *   Codex:   { fiveHour: { percentUsed: 3 }, weekly: { percentUsed: 1 } }
 *   Antigravity: { models: [...] } - array entries are mapped by model name
 */
export function extractMetricRecords(
    agent: string,
    delta: Record<string, unknown>,
): UsageMetricRecord[] {
    const records: UsageMetricRecord[] = [];

    for (const [key, value] of Object.entries(delta)) {
        if (value === null || value === undefined) continue;

        const label = humanizeMetricKey(key);

        // Direct numeric value (unlikely but handle it)
        // Only record positive values (actual consumption, not limit resets)
        if (typeof value === 'number') {
            if (value > 0) {
                records.push({ agent, metricKey: label, metricValue: value });
            }
            continue;
        }

        // Nested object — extract consumption metric
        // For percentLeft: negate the delta (decrease = positive consumption)
        // For percent/percentUsed: use directly (increase = positive consumption)
        if (typeof value === 'object' && !Array.isArray(value)) {
            const nested = value as Record<string, unknown>;
            let percentValue: number | null = null;

            if (typeof nested.percentLeft === 'number') {
                // percentLeft decreases when consuming, so negate the delta
                percentValue = -nested.percentLeft;
            } else if (typeof nested.percent === 'number') {
                percentValue = nested.percent;
            } else if (typeof nested.percentUsed === 'number') {
                percentValue = nested.percentUsed;
            }

            // Only record positive consumption
            if (percentValue !== null && percentValue > 0) {
                records.push({ agent, metricKey: label, metricValue: percentValue });
            }
        }

        // Array of per-model usage records
        if (Array.isArray(value)) {
            extractArrayMetricRecords(agent, key, value, records);
        }
    }

    return records;
}

function extractArrayMetricRecords(
    agent: string,
    key: string,
    value: unknown[],
    records: UsageMetricRecord[],
): void {
    for (const item of value) {
        if (item && typeof item === 'object') {
            const entry = item as Record<string, unknown>;
            const rawName = typeof entry.model === 'string' ? entry.model : key;
            const label = humanizeMetricKey(rawName);
            const percentValue =
                typeof entry.percentUsed === 'number' ? entry.percentUsed :
                typeof entry.percent === 'number' ? entry.percent :
                null;
            // Only record positive values (actual consumption)
            if (percentValue !== null && percentValue > 0) {
                records.push({ agent, metricKey: label, metricValue: percentValue });
            }
        }
    }
}

/**
 * Refresh the agent and then fetch its current status.
 *
 * External mode refreshes over HTTP. Bundled mode awaits the phase-specific
 * refresh with its own budget before reading the snapshot.
 */
async function refreshAndGetStatus(
    agent: string,
    timeoutMs: number | undefined,
    alias: string,
    phase: 'pre-call' | 'post-call',
): Promise<AgentStatusResponse> {
    const scoped = await refreshAgent(agent, timeoutMs, phase, alias);
    if (scoped) return scoped;
    return getStatus(agent, timeoutMs, alias);
}

/**
 * Whether the post-call status is the *same snapshot* the pre-call read returned.
 *
 * A successful refresh can still return unchanged provider data. Subtracting
 * that snapshot from itself is not evidence of this call's consumption.
 *
 * `lastUpdated` is the transport-independent identity of a snapshot - Agent Tank
 * stamps it when it reads the CLI - and the usage payload is compared too so a
 * daemon that reports new numbers under an unchanged timestamp still counts as a
 * measurement.
 */
function isSameSnapshot(preCall: AgentStatusResponse, postCall: AgentStatusResponse): boolean {
    return preCall.lastUpdated === postCall.lastUpdated
        && JSON.stringify(preCall.usage) === JSON.stringify(postCall.usage);
}

function isAgentTankTimeout(error: unknown): boolean {
    return error instanceof Error && (
        error.message.includes('Agent Tank refresh timed out') ||
        error.message.includes('Agent Tank request timed out')
    );
}

interface StatusSnapshotHandle {
    promise: Promise<AgentStatusResponse | null>;
    getSettled: () => AgentStatusResponse | null | undefined;
}

async function fetchStatusBestEffort(
    agent: string,
    phase: 'pre-call' | 'post-call',
    timeoutMs?: number,
    alias: string = agent,
): Promise<AgentStatusResponse | null> {
    try {
        const status = await refreshAndGetStatus(agent, timeoutMs, alias, phase);
        logger.debug({ agent, phase, usage: status.usage }, `Agent Tank ${phase} status`);
        return status;
    } catch (err: unknown) {
        const logContext = { agent, err };
        const message = `Failed to fetch Agent Tank ${phase} status`;
        if (isAgentTankTimeout(err)) {
            logger.debug(logContext, `${message} — continuing without usage tracking`);
        } else {
            logger.warn(logContext, `${message} — continuing without usage tracking`);
        }
        return null;
    }
}

function startStatusSnapshot(
    agent: string,
    phase: 'pre-call' | 'post-call',
    timeoutMs?: number,
    alias: string = agent,
): StatusSnapshotHandle {
    let settled = false;
    let settledStatus: AgentStatusResponse | null = null;

    const promise = fetchStatusBestEffort(agent, phase, timeoutMs, alias).then(status => {
        settled = true;
        settledStatus = status;
        return status;
    });

    return {
        promise,
        getSettled: () => settled ? settledStatus : undefined,
    };
}

/**
 * Execute an LLM call wrapped with Agent Tank usage tracking.
 *
 * 1. Starts Agent Tank refresh/status capture (pre-call) in the background.
 * 2. Immediately runs the provided `executeFn` (the actual LLM call).
 * 3. Uses the pre-call snapshot only if it is already available when the LLM
 *    call finishes.
 * 4. Refreshes the agent again and fetches status (post-call).
 * 5. Skips the measurement when both probes returned the same snapshot.
 *    Bundled post-call probes await a new run with a bundled-specific timeout.
 * 6. Computes the delta and extracts structured metric records.
 * 7. Returns both the execution result and the usage metrics.
 *
 * If Agent Tank is disabled or a status fetch fails, the LLM call still
 * proceeds — usage tracking never delays starting execution. Returning the
 * result may wait for the bounded post-call probe.
 *
 * @param agent - The agent identifier to query (e.g. "claude", "antigravity", "codex").
 * @param executeFn - An async function that performs the LLM call and returns its result.
 * @param options - Optional probe timeout, executing account alias and skip flag.
 * @returns The execution result and usage metrics (metrics are null if tracking was skipped).
 */
export async function executeWithUsageTracking<T>(
    agent: string,
    executeFn: () => Promise<T>,
    options: UsageTrackingOptions = {},
): Promise<UsageTrackingResult<T>> {
    const { timeoutMs, alias = agent, skipUsageTracking = false } = options;
    if (skipUsageTracking) return { result: await executeFn(), usageMetrics: null };

    if (!(await isAgentTankEnabled())) {
        logger.debug({ agent }, 'Agent Tank disabled — skipping usage tracking');
        const result = await executeFn();
        return { result, usageMetrics: null };
    }

    // Pre-call: start Agent Tank refresh/status capture, but do not wait before
    // launching the LLM. This keeps local usage monitoring from adding latency
    // to model execution, especially for indexing analysis batches.
    const preCallSnapshot = startStatusSnapshot(agent, 'pre-call', timeoutMs, alias);

    // Execute the LLM call (always runs, even if pre-call failed)
    const result = await executeFn();
    const preCall = preCallSnapshot.getSettled();

    if (preCall === undefined) {
        void preCallSnapshot.promise;
        logger.debug({ agent }, 'Agent Tank pre-call status still pending — returning without usage metrics');
        return { result, usageMetrics: null };
    }

    // Post-call: refresh agent and fetch status (best-effort)
    if (preCall === null) {
        return { result, usageMetrics: null };
    }

    const postCall = await fetchStatusBestEffort(agent, 'post-call', timeoutMs, alias);
    if (postCall === null) {
        return { result, usageMetrics: null };
    }

    // Both probes read the same snapshot, so there is nothing this call can be
    // said to have consumed. Report no metrics rather than a fabricated zero.
    if (isSameSnapshot(preCall, postCall)) {
        logger.debug({ agent, lastUpdated: preCall.lastUpdated },
            'Agent Tank returned the same snapshot before and after the call — recording no usage delta');
        return { result, usageMetrics: null };
    }

    // Compute delta
    const comparable = comparableUsageBefore(preCall, postCall);
    if (!comparable || !Object.keys(comparable).length) return { result, usageMetrics: null };
    const delta = calculateDelta(
        comparable,
        postCall.usage,
    );

    // Extract structured metric records
    const records = extractMetricRecords(agent, delta);

    const usageMetrics: UsageTrackingMetrics = {
        preCall,
        postCall,
        delta,
        records,
        timestamp: new Date().toISOString(),
        agent,
    };

    logger.info({ agent, delta, records }, 'Agent Tank usage delta computed');

    return { result, usageMetrics };
}
