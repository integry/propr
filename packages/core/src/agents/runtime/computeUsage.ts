/**
 * Compute usage of one agent run: what the sandbox itself consumed, beside
 * the LLM token cost the provider reports.
 *
 * A runtime reports it when the run settles ({@link AgentRunResult.computeUsage}).
 * Its cost is the measured usage (wall time, CPU seconds, memory) priced at the
 * first rate known, in this order:
 *
 * 1. `runtime`: the runtime's own figure, when it bills per run;
 * 2. `runner_rate`: the rate the operator set on the runner (`AgentRunnerDefinition.rate`,
 *    a monthly cost converted to hourly);
 * 3. `provider_price`: the price the runner's provider publishes through an API
 *    for its machine size and region (see `computePriceSource.ts`);
 * 4. `rate_table`: the operator's table in `PROPR_COMPUTE_RATES`, by runner id,
 *    then by runtime kind;
 *
 * else unknown (null), never a guess: a local Docker run costs nothing ProPR
 * can know. The cost is the provider's list price for the measured usage, not
 * its invoice: discounts, free allowances and taxes are not reflected.
 */

import { HOURS_PER_MONTH, type AgentRunnerRate } from '@propr/shared';
import logger from '../../utils/logger.js';

export const COMPUTE_COST_SOURCES = ['runtime', 'provider_price', 'runner_rate', 'rate_table'] as const;
export type ComputeCostSource = typeof COMPUTE_COST_SOURCES[number];

export { COMPUTE_LIST_PRICE_NOTE } from '@propr/shared';

export function isComputeCostSource(value: unknown): value is ComputeCostSource {
    return typeof value === 'string' && (COMPUTE_COST_SOURCES as readonly string[]).includes(value);
}

/** How a cost source reads in summaries. */
export function describeComputeCostSource(source: ComputeCostSource): string {
    switch (source) {
        case 'runtime': return 'reported by the runtime';
        case 'provider_price': return 'provider price';
        case 'runner_rate': return 'runner rate';
        case 'rate_table': return 'rate table';
    }
}

export interface AgentRunComputeUsage {
    /** Runtime kind the run used (`docker`, `fly`, `sprites`, ...). */
    runtime: string;
    /** Runner id the run was placed on (an agent may list several runners of one kind); absent on older records. */
    runner?: string;
    /** From the sandbox starting to its exit. */
    wallTimeMs: number;
    queueMs?: number;
    provisioningMs?: number;
    restoreMs?: number;
    /** Time spent installing the instance runtime packages for this run (Fly Machine start, or a Sprite provisioned for it). */
    packageInstallMs?: number;
    /** Time a Fly run waited for its derived runtime package image (registry lookups, or a shared build, including one that then failed). */
    imageWaitMs?: number;
    /** Time spent installing the run's package MCP servers (Fly Machine start, or a Sprite provisioned for it). */
    packageServerInstallMs?: number;
    /** CPU time the sandbox consumed; null when the runtime could not measure it. */
    cpuSeconds: number | null;
    /** Highest memory charged to the sandbox; null when unmeasured. */
    peakMemoryBytes: number | null;
    /** Time-weighted average memory over the run; null when unmeasured. */
    avgMemoryBytes: number | null;
    /** Compute cost in USD; null when neither the runtime nor the rate table priced it. */
    costUsd: number | null;
    costSource: ComputeCostSource | null;
}

/** JSON object keyed by runtime kind, e.g. `{"fly":{"perHourUsd":0.02},"sprites":{"perCpuSecondUsd":0.00001}}`. */
export const COMPUTE_RATES_ENV = 'PROPR_COMPUTE_RATES';

/** Rates for one runtime kind; every given rate is added up. */
export interface ComputeRate {
    /** Per hour of wall time (a provisioned machine). */
    perHourUsd?: number;
    /** Per CPU-second consumed. */
    perCpuSecondUsd?: number;
    /** Per GiB-hour of memory (average memory, or peak when no average was measured, over wall time). */
    perGiBHourUsd?: number;
}

export type ComputeRateTable = Record<string, ComputeRate>;

const RATE_KEYS = ['perHourUsd', 'perCpuSecondUsd', 'perGiBHourUsd'] as const;
const GIB = 1024 ** 3;

let warnedRates: string | undefined;

/**
 * The rate table in `PROPR_COMPUTE_RATES`. A malformed table, or a rate that is
 * not a finite non-negative number, is ignored (and logged once) rather than
 * pricing runs with a guess.
 */
export function loadComputeRateTable(environment: NodeJS.ProcessEnv = process.env): ComputeRateTable {
    const raw = environment[COMPUTE_RATES_ENV]?.trim();
    if (!raw) return {};
    const warn = (reason: string): ComputeRateTable => {
        if (warnedRates !== raw) {
            warnedRates = raw;
            logger.warn({ env: COMPUTE_RATES_ENV, reason }, 'Ignoring invalid compute rate table');
        }
        return {};
    };
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return warn('not valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return warn('expected an object keyed by runtime');
    const table: ComputeRateTable = {};
    for (const [kind, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return warn(`rates for "${kind}" are not an object`);
        const rate: ComputeRate = {};
        for (const [key, amount] of Object.entries(value as Record<string, unknown>)) {
            if (!(RATE_KEYS as readonly string[]).includes(key)) return warn(`unknown rate "${key}" for "${kind}"`);
            if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return warn(`rate "${key}" for "${kind}" is not a non-negative number`);
            rate[key as keyof ComputeRate] = amount;
        }
        table[kind.trim().toLowerCase()] = rate;
    }
    return table;
}

/** The run's cost under `rate`; null when a rate needs a measurement the run lacks. */
export function priceComputeUsage(usage: AgentRunComputeUsage, rate: ComputeRate): number | null {
    let cost = 0;
    const hours = usage.wallTimeMs / 3_600_000;
    if (rate.perHourUsd !== undefined) cost += rate.perHourUsd * hours;
    if (rate.perCpuSecondUsd !== undefined) {
        if (usage.cpuSeconds === null) return null;
        cost += rate.perCpuSecondUsd * usage.cpuSeconds;
    }
    if (rate.perGiBHourUsd !== undefined) {
        const memory = usage.avgMemoryBytes ?? usage.peakMemoryBytes;
        if (memory === null) return null;
        cost += rate.perGiBHourUsd * (memory / GIB) * hours;
    }
    return Math.round(cost * 1e6) / 1e6;
}

/** A runner's operator-set rate as a `ComputeRate`: a monthly cost becomes an hourly one, added to any hourly rate. Undefined without a rate. */
export function runnerComputeRate(rate: AgentRunnerRate | undefined): ComputeRate | undefined {
    if (!rate) return undefined;
    const monthlyHourly = rate.monthlyUsd !== undefined ? rate.monthlyUsd / HOURS_PER_MONTH : undefined;
    const perHourUsd = rate.perHourUsd !== undefined || monthlyHourly !== undefined ? (rate.perHourUsd ?? 0) + (monthlyHourly ?? 0) : undefined;
    const result: ComputeRate = {
        ...(perHourUsd !== undefined && { perHourUsd }),
        ...(rate.perCpuSecondUsd !== undefined && { perCpuSecondUsd: rate.perCpuSecondUsd }),
        ...(rate.perGiBHourUsd !== undefined && { perGiBHourUsd: rate.perGiBHourUsd }),
    };
    return Object.keys(result).length ? result : undefined;
}

/** The runner a run is priced for: its id, kind and the operator's rate on it. */
export interface ComputeRateRunner {
    id: string;
    kind: string;
    rate?: AgentRunnerRate;
}

export interface ResolvedComputeRate {
    rate: ComputeRate;
    source: Exclude<ComputeCostSource, 'runtime'>;
}

export interface ComputeRateInputs {
    /** The runner the run was placed on; absent prices by the usage's runner id and runtime kind in the table only. */
    runner?: ComputeRateRunner;
    /** The provider's price for the runner's machine size and region, when its price source has one. */
    providerRate?: ComputeRate | null;
    table?: ComputeRateTable;
}

/**
 * The rate a run on `runner` is priced at, and where it came from: the
 * runner's own rate, then the provider's price, then the rate table by runner
 * id and then by kind. Null when none is known: the cost stays unknown.
 */
export function resolveComputeRate(inputs: ComputeRateInputs & { runnerId?: string; kind?: string }): ResolvedComputeRate | null {
    const own = runnerComputeRate(inputs.runner?.rate);
    if (own) return { rate: own, source: 'runner_rate' };
    if (inputs.providerRate && Object.keys(inputs.providerRate).length) return { rate: inputs.providerRate, source: 'provider_price' };
    const table = inputs.table ?? loadComputeRateTable();
    const id = (inputs.runner?.id ?? inputs.runnerId)?.toLowerCase();
    const kind = (inputs.runner?.kind ?? inputs.kind)?.toLowerCase();
    const entry = (id && table[id]) || (kind && table[kind]);
    return entry ? { rate: entry, source: 'rate_table' } : null;
}

/** The hourly list price of a run on a runner, for placement estimates: only the wall-time part of its rate is known before the run. */
export function estimatedHourlyComputeCost(resolved: ResolvedComputeRate | null): number | null {
    if (!resolved) return null;
    const { perHourUsd, perCpuSecondUsd, perGiBHourUsd } = resolved.rate;
    // CPU and memory rates depend on usage not yet measured; a rate made only of them has no hourly estimate.
    if (perHourUsd === undefined) return perCpuSecondUsd === undefined && perGiBHourUsd === undefined ? 0 : null;
    return Math.round(perHourUsd * 1e6) / 1e6;
}

/**
 * The usage with its cost settled: a runtime-provided cost is kept, otherwise
 * the first known rate prices it (see {@link resolveComputeRate}): the
 * runner's own rate, the provider's price, then `table` by runner id and kind.
 * Otherwise the cost stays unknown.
 */
export function withComputeCost(
    usage: AgentRunComputeUsage,
    table: ComputeRateTable = loadComputeRateTable(),
    inputs: Omit<ComputeRateInputs, 'table'> = {},
): AgentRunComputeUsage {
    if (usage.costUsd !== null && usage.costSource === 'runtime') return usage;
    const resolved = resolveComputeRate({ ...inputs, table, runnerId: usage.runner, kind: usage.runtime });
    const costUsd = resolved ? priceComputeUsage(usage, resolved.rate) : null;
    return { ...usage, costUsd, costSource: costUsd === null ? null : resolved!.source };
}

/** Copies the run's compute usage onto the result built from it, when the runtime reported one. */
export function attachComputeUsage<T extends { computeUsage?: AgentRunComputeUsage }>(target: T, run: { computeUsage?: AgentRunComputeUsage }): T {
    if (run.computeUsage) target.computeUsage = run.computeUsage;
    return target;
}

const sumOrNull = (values: Array<number | null | undefined>): number | null =>
    values.every(value => typeof value === 'number') ? (values as number[]).reduce((total, value) => total + value, 0) : null;

/**
 * The compute usage of several runs that make up one attempt (an Antigravity
 * goal's invocations on a remote runtime): times and costs add up, peak memory
 * is the highest; a measure any run lacks is unknown for the whole, and the
 * average memory is weighted by wall time.
 */
export function sumComputeUsage(usages: ReadonlyArray<AgentRunComputeUsage>): AgentRunComputeUsage | undefined {
    if (!usages.length) return undefined;
    if (usages.length === 1) return usages[0];
    const wallTimeMs = usages.reduce((total, usage) => total + usage.wallTimeMs, 0);
    const averages = sumOrNull(usages.map(usage => usage.avgMemoryBytes === null ? null : usage.avgMemoryBytes * usage.wallTimeMs));
    const sources = new Set(usages.map(usage => usage.costSource));
    return {
        runtime: usages[0].runtime,
        wallTimeMs,
        cpuSeconds: sumOrNull(usages.map(usage => usage.cpuSeconds)),
        peakMemoryBytes: usages.some(usage => usage.peakMemoryBytes === null) ? null : Math.max(...usages.map(usage => usage.peakMemoryBytes!)),
        avgMemoryBytes: averages === null || !wallTimeMs ? null : averages / wallTimeMs,
        costUsd: sumOrNull(usages.map(usage => usage.costUsd)),
        costSource: sources.size === 1 ? usages[0].costSource : null,
    };
}

const finiteOrNull = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

/** Reads usage back from stored JSON (history metadata, job results); null when it is not usage. */
export function normalizeComputeUsage(value: unknown): AgentRunComputeUsage | null {
    if (!value || typeof value !== 'object') return null;
    const record = value as Record<string, unknown>;
    const wallTimeMs = finiteOrNull(record.wallTimeMs);
    if (typeof record.runtime !== 'string' || wallTimeMs === null) return null;
    const costSource = isComputeCostSource(record.costSource) ? record.costSource : null;
    const costUsd = finiteOrNull(record.costUsd);
    return {
        runtime: record.runtime,
        ...(typeof record.runner === 'string' && record.runner ? { runner: record.runner } : {}),
        wallTimeMs,
        ...(finiteOrNull(record.queueMs) !== null && { queueMs: Number(record.queueMs) }),
        ...(finiteOrNull(record.provisioningMs) !== null && { provisioningMs: Number(record.provisioningMs) }),
        ...(finiteOrNull(record.restoreMs) !== null && { restoreMs: Number(record.restoreMs) }),
        ...(finiteOrNull(record.packageInstallMs) !== null && { packageInstallMs: Number(record.packageInstallMs) }),
        ...(finiteOrNull(record.imageWaitMs) !== null && { imageWaitMs: Number(record.imageWaitMs) }),
        ...(finiteOrNull(record.packageServerInstallMs) !== null && { packageServerInstallMs: Number(record.packageServerInstallMs) }),
        cpuSeconds: finiteOrNull(record.cpuSeconds),
        peakMemoryBytes: finiteOrNull(record.peakMemoryBytes),
        avgMemoryBytes: finiteOrNull(record.avgMemoryBytes),
        costUsd: costSource ? costUsd : null,
        costSource: costUsd === null ? null : costSource,
    };
}

/** `1.2 GiB`, `640 MiB`. */
export function formatMemoryBytes(bytes: number): string {
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    return `${unit === 0 ? Math.round(value) : value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

/** `4m 12s`, `38s`, `1h 2m`. */
export function formatComputeDuration(ms: number): string {
    const seconds = Math.round(ms / 1000);
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** `$0.0123` below a cent, else `$1.23`. */
export function formatComputeCost(costUsd: number): string {
    return costUsd > 0 && costUsd < 0.01 ? `$${costUsd.toFixed(4)}` : `$${costUsd.toFixed(2)}`;
}

/**
 * One line for run summaries: `docker · 4m 12s wall · 182.4 CPU-s · peak 1.2 GiB (avg 640 MiB) · $0.03 (rate table)`.
 * The cost names its source unless the runtime reported it.
 * Unmeasured figures are left out rather than shown as zero.
 */
export function formatComputeUsage(usage: AgentRunComputeUsage): string {
    const parts = [usage.runner && usage.runner !== usage.runtime ? `${usage.runtime} (${usage.runner})` : usage.runtime, `${formatComputeDuration(usage.wallTimeMs)} wall`];
    if (usage.queueMs) parts.push(`${formatComputeDuration(usage.queueMs)} queued`);
    if (usage.imageWaitMs) parts.push(`${formatComputeDuration(usage.imageWaitMs)} waiting for the package image`);
    if (usage.packageInstallMs) parts.push(`${formatComputeDuration(usage.packageInstallMs)} installing packages`);
    if (usage.packageServerInstallMs) parts.push(`${formatComputeDuration(usage.packageServerInstallMs)} installing MCP packages`);
    if (usage.cpuSeconds !== null) parts.push(`${usage.cpuSeconds.toFixed(1)} CPU-s`);
    if (usage.peakMemoryBytes !== null) {
        const average = usage.avgMemoryBytes !== null ? ` (avg ${formatMemoryBytes(usage.avgMemoryBytes)})` : '';
        parts.push(`peak ${formatMemoryBytes(usage.peakMemoryBytes)}${average}`);
    } else if (usage.avgMemoryBytes !== null) {
        parts.push(`avg ${formatMemoryBytes(usage.avgMemoryBytes)}`);
    }
    if (usage.costUsd !== null) {
        parts.push(`${formatComputeCost(usage.costUsd)}${usage.costSource && usage.costSource !== 'runtime' ? ` (${describeComputeCostSource(usage.costSource)})` : ''}`);
    }
    return parts.join(' · ');
}
