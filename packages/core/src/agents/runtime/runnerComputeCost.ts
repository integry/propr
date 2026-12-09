/**
 * Compute cost per runner: pricing a settled run at its runner's rate, the
 * per-day ledger of what runs on a runner were charged and how long a runner
 * billed while idle was up, and the idle cost derived from them.
 *
 * Idle cost is uptime priced at the runner's hourly rate minus what the runs
 * on it were charged that day (never below zero). It is shown per runner and
 * never attributed to a task, a plan or a run. Only runners billed while idle
 * (a rate with `billedWhileIdle`, or a `monthlyUsd` cost) report it: an
 * ephemeral sandbox billed only while a run is on it has no idle cost.
 *
 * Uptime of such a runner is counted while it is enabled and a worker is up:
 * every worker ticks, and each tick adds only the time since the last tick of
 * any worker (bounded), so several workers do not count the same time twice.
 */

import type { Knex } from 'knex';
import { agentRunnerBilledWhileIdle, type AgentRunnerDefinition } from '@propr/shared';
import logger from '../../utils/logger.js';
import { providerComputeRate } from './computePriceSource.js';
import {
    estimatedHourlyComputeCost, loadComputeRateTable, resolveComputeRate, withComputeCost,
    type AgentRunComputeUsage, type ComputeRateTable, type ResolvedComputeRate,
} from './computeUsage.js';

export const RUNNER_DAILY_USAGE_TABLE = 'agent_runner_daily_usage';
/** How often workers count the uptime of runners billed while idle. */
export const RUNNER_UPTIME_TICK_MS = 60_000;
/** One tick never adds more than this, so a worker that was down does not count the gap. */
const MAX_TICK_GAP_MS = 2 * RUNNER_UPTIME_TICK_MS;

async function database(given?: Knex): Promise<Knex> {
    return given ?? (await import('../../db/connection.js')).db;
}

/** UTC day of `at`, `YYYY-MM-DD`. */
export const usageDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** The rate a run on `runner` is priced at now (operator rate, provider price, rate table), or null. */
export async function resolveRunnerComputeRate(
    runner: Pick<AgentRunnerDefinition, 'id' | 'kind' | 'settings' | 'rate'>,
    { table = loadComputeRateTable(), providerRate }: { table?: ComputeRateTable; providerRate?: () => Promise<ResolvedComputeRate['rate'] | null> } = {},
): Promise<ResolvedComputeRate | null> {
    // The provider is asked only when the operator set no rate of their own.
    const own = resolveComputeRate({ runner: { id: runner.id, kind: runner.kind, rate: runner.rate }, table: {} });
    if (own) return own;
    const price = await (providerRate ? providerRate() : providerComputeRate(runner));
    return resolveComputeRate({ runner: { id: runner.id, kind: runner.kind }, providerRate: price, table });
}

/** The estimated hourly list price of a run on `runner`, for the placement decision; null when no rate is known or it depends on unmeasured usage. */
export async function estimateRunnerHourlyCost(runner: Pick<AgentRunnerDefinition, 'id' | 'kind' | 'settings' | 'rate'>): Promise<number | null> {
    try {
        return estimatedHourlyComputeCost(await resolveRunnerComputeRate(runner));
    } catch {
        return null;
    }
}

/**
 * The run's usage priced for the runner it ran on (unless the runtime priced
 * it), and, for a runner billed while idle, the charge recorded in its daily
 * ledger (idle cost subtracts it). Best effort: a
 * failed price read or ledger write leaves the usage as it was priced before.
 */
export async function priceRunOnRunner(
    runner: Pick<AgentRunnerDefinition, 'id' | 'kind' | 'settings' | 'rate'>,
    usage: AgentRunComputeUsage,
    deps: { table?: ComputeRateTable; providerRate?: () => Promise<ResolvedComputeRate['rate'] | null>; record?: typeof recordRunnerRunCharge } = {},
): Promise<AgentRunComputeUsage> {
    let priced = usage;
    try {
        if (!(usage.costUsd !== null && usage.costSource === 'runtime')) {
            const own = resolveComputeRate({ runner: { id: runner.id, kind: runner.kind, rate: runner.rate }, table: {} });
            const providerRate = own ? null : await (deps.providerRate ? deps.providerRate() : providerComputeRate(runner));
            priced = withComputeCost(usage, deps.table ?? loadComputeRateTable(), { runner: { id: runner.id, kind: runner.kind, rate: runner.rate }, providerRate });
        }
    } catch (error) {
        logger.warn({ runner: runner.id, error: (error as Error).message }, 'Could not price the run for its runner');
    }
    if (!agentRunnerBilledWhileIdle(runner)) return priced;
    try {
        await (deps.record ?? recordRunnerRunCharge)(runner.id, priced);
    } catch (error) {
        logger.debug({ runner: runner.id, error: (error as Error).message }, 'Could not record the run in the runner usage ledger');
    }
    return priced;
}

/** Adds a settled run's charge and wall time to its runner's day. */
export async function recordRunnerRunCharge(runnerId: string, usage: Pick<AgentRunComputeUsage, 'costUsd' | 'wallTimeMs'>, { at = Date.now(), database: given }: { at?: number; database?: Knex } = {}): Promise<void> {
    const knex = await database(given);
    const day = usageDay(at);
    await knex(RUNNER_DAILY_USAGE_TABLE).insert({ runner_id: runnerId, day }).onConflict(['runner_id', 'day']).ignore();
    await knex(RUNNER_DAILY_USAGE_TABLE).where({ runner_id: runnerId, day }).update({
        run_cost_usd: knex.raw('run_cost_usd + ?', [usage.costUsd ?? 0]),
        run_wall_ms: knex.raw('run_wall_ms + ?', [Math.max(0, Math.round(usage.wallTimeMs))]),
        runs: knex.raw('runs + 1'),
    });
}

/**
 * Counts uptime for `runnerId` up to `at`: the time since the last tick of any
 * worker on that day, at most {@link MAX_TICK_GAP_MS} (the first tick of a day
 * counts from midnight, within the same bound). Returns the milliseconds added.
 */
export async function recordRunnerUptimeTick(runnerId: string, { at = Date.now(), database: given }: { at?: number; database?: Knex } = {}): Promise<number> {
    const knex = await database(given);
    const day = usageDay(at);
    await knex(RUNNER_DAILY_USAGE_TABLE).insert({ runner_id: runnerId, day }).onConflict(['runner_id', 'day']).ignore();
    for (let attempt = 0; attempt < 3; attempt++) {
        const row = await knex(RUNNER_DAILY_USAGE_TABLE).where({ runner_id: runnerId, day }).first('last_tick_at') as { last_tick_at?: string | number | Date | null } | undefined;
        const last = row?.last_tick_at ? new Date(row.last_tick_at).getTime() : Date.parse(`${day}T00:00:00.000Z`);
        const delta = Math.max(0, Math.min(at - last, MAX_TICK_GAP_MS));
        if (delta === 0) return 0;
        const guard = knex(RUNNER_DAILY_USAGE_TABLE).where({ runner_id: runnerId, day });
        if (row?.last_tick_at) guard.where('last_tick_at', row.last_tick_at as string);
        else guard.whereNull('last_tick_at');
        // A tick of another worker since the read moves last_tick_at; this one then reads again.
        const changed = await guard.update({ connected_ms: knex.raw('connected_ms + ?', [delta]), last_tick_at: new Date(at).toISOString() });
        if (changed) return delta;
    }
    return 0;
}

export interface RunnerDayUsage {
    runnerId: string;
    day: string;
    connectedMs: number;
    runCostUsd: number;
    runWallMs: number;
    runs: number;
}

export async function readRunnerDailyUsage({ from, to, runnerIds, database: given }: { from?: string; to?: string; runnerIds?: readonly string[]; database?: Knex } = {}): Promise<RunnerDayUsage[]> {
    const knex = await database(given);
    if (!(await knex.schema.hasTable(RUNNER_DAILY_USAGE_TABLE))) return [];
    const query = knex(RUNNER_DAILY_USAGE_TABLE).select('runner_id', 'day', 'connected_ms', 'run_cost_usd', 'run_wall_ms', 'runs').orderBy(['runner_id', 'day']);
    if (from) query.where('day', '>=', from.slice(0, 10));
    if (to) query.where('day', '<=', to.slice(0, 10));
    if (runnerIds) query.whereIn('runner_id', [...runnerIds]);
    const rows = await query as Array<{ runner_id: string; day: string; connected_ms: number | string; run_cost_usd: number | string; run_wall_ms: number | string; runs: number | string }>;
    return rows.map(row => ({
        runnerId: row.runner_id, day: row.day, connectedMs: Number(row.connected_ms) || 0,
        runCostUsd: Number(row.run_cost_usd) || 0, runWallMs: Number(row.run_wall_ms) || 0, runs: Number(row.runs) || 0,
    }));
}

const round = (value: number): number => Math.round(value * 1e6) / 1e6;

/**
 * Idle cost of one runner day: uptime priced at the hourly rate, minus what
 * runs were charged, never below zero. Null when the hourly rate is unknown.
 */
export function idleCostUsd(day: Pick<RunnerDayUsage, 'connectedMs' | 'runCostUsd'>, hourlyUsd: number | null): number | null {
    if (hourlyUsd === null || !Number.isFinite(hourlyUsd)) return null;
    return round(Math.max(0, (day.connectedMs / 3_600_000) * hourlyUsd - day.runCostUsd));
}

export interface RunnerIdleCost {
    runnerId: string;
    kind: string;
    /** Uptime counted in the period. */
    connectedMs: number;
    /** What runs on the runner were charged in the period. */
    runCostUsd: number;
    runs: number;
    /** Hourly rate uptime is priced at; null when unknown. */
    hourlyUsd: number | null;
    rateSource: ResolvedComputeRate['source'] | null;
    /** Uptime priced at the hourly rate minus run charges, per day, never below zero; null without an hourly rate. Never attributed to a task. */
    idleCostUsd: number | null;
}

/**
 * Idle cost of every runner billed while idle in `runners`, for the period
 * (days `from`..`to`, inclusive). Summed per day, so a day where runs were
 * charged more than its uptime adds nothing rather than offsetting another.
 */
export async function readRunnerIdleCosts(
    runners: ReadonlyArray<Pick<AgentRunnerDefinition, 'id' | 'kind' | 'settings' | 'rate'>>,
    { from, to, database: given, resolveRate = resolveRunnerComputeRate }: {
        from?: string; to?: string; database?: Knex;
        resolveRate?: (runner: Pick<AgentRunnerDefinition, 'id' | 'kind' | 'settings' | 'rate'>) => Promise<ResolvedComputeRate | null>;
    } = {},
): Promise<RunnerIdleCost[]> {
    const billed = runners.filter(agentRunnerBilledWhileIdle);
    if (billed.length === 0) return [];
    const days = await readRunnerDailyUsage({ from, to, runnerIds: billed.map(runner => runner.id), database: given });
    return Promise.all(billed.map(async (runner): Promise<RunnerIdleCost> => {
        const rows = days.filter(day => day.runnerId === runner.id);
        const resolved = await resolveRate(runner).catch(() => null);
        const hourlyUsd = resolved?.rate.perHourUsd ?? null;
        return {
            runnerId: runner.id, kind: runner.kind,
            connectedMs: rows.reduce((sum, row) => sum + row.connectedMs, 0),
            runCostUsd: round(rows.reduce((sum, row) => sum + row.runCostUsd, 0)),
            runs: rows.reduce((sum, row) => sum + row.runs, 0),
            hourlyUsd, rateSource: resolved?.source ?? null,
            idleCostUsd: hourlyUsd === null ? null : round(rows.reduce((sum, row) => sum + (idleCostUsd(row, hourlyUsd) ?? 0), 0)),
        };
    }));
}

let uptimeTimer: NodeJS.Timeout | undefined;

/**
 * Starts counting the uptime of runners billed while idle (worker processes).
 * `runners` is read on every tick, so definitions reloaded without a restart apply.
 */
export function startRunnerUptimeTracking(runners: () => ReadonlyArray<Pick<AgentRunnerDefinition, 'id' | 'enabled' | 'rate'>>, intervalMs = RUNNER_UPTIME_TICK_MS): () => void {
    if (uptimeTimer) return stopRunnerUptimeTracking;
    const tick = async () => {
        for (const runner of runners()) {
            if (!runner.enabled || !agentRunnerBilledWhileIdle(runner)) continue;
            try { await recordRunnerUptimeTick(runner.id); }
            catch (error) { logger.debug({ runner: runner.id, error: (error as Error).message }, 'Could not record runner uptime'); }
        }
    };
    uptimeTimer = setInterval(() => { void tick(); }, intervalMs);
    uptimeTimer.unref?.();
    return stopRunnerUptimeTracking;
}

export function stopRunnerUptimeTracking(): void {
    if (uptimeTimer) clearInterval(uptimeTimer);
    uptimeTimer = undefined;
}
