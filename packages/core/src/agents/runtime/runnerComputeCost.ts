/**
 * Compute cost per runner: pricing a settled run at its runner's rate, the
 * ledger of when a runner billed while idle was up (with the rate that applied
 * then) and of the runs on it and their charges, and the idle cost derived
 * from them for any period.
 *
 * Idle cost is uptime priced at the rate recorded with it minus what the runs
 * on the runner were charged for their time in the same UTC day (never below
 * zero). It is shown per runner and
 * never attributed to a task, a plan or a run. Only runners billed while idle
 * (a rate with `billedWhileIdle`, or a `monthlyUsd` cost) report it: an
 * ephemeral sandbox billed only while a run is on it has no idle cost.
 *
 * Uptime of such a runner is counted while it is enabled and a worker is up:
 * every worker ticks, and each tick extends the runner's latest stretch of
 * uptime only past where any worker last counted (bounded), so several workers
 * do not count the same time twice.
 */

import type { Knex } from 'knex';
import { agentRunnerBilledWhileIdle, type AgentRunnerDefinition } from '@propr/shared';
import logger from '../../utils/logger.js';
import { providerComputeRate } from './computePriceSource.js';
import {
    estimatedHourlyComputeCost, loadComputeRateTable, resolveComputeRate, withComputeCost,
    type AgentRunComputeUsage, type ComputeRateTable, type ResolvedComputeRate,
} from './computeUsage.js';

export const RUNNER_UPTIME_TABLE = 'agent_runner_uptime';
export const RUNNER_RUN_CHARGES_TABLE = 'agent_runner_run_charges';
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
 * it), and, for a runner billed while idle, the run and its charge recorded
 * in its ledger (idle cost subtracts it). Best effort: a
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
        await (deps.record ?? recordRunnerRunCharge)(runner, priced);
    } catch (error) {
        logger.debug({ runner: runner.id, error: (error as Error).message }, 'Could not record the run in the runner usage ledger');
    }
    return priced;
}

type LedgerRunner = Pick<AgentRunnerDefinition, 'id' | 'kind' | 'rate'>;

/**
 * Records a settled run on a runner billed while idle: its start (its end less
 * its wall time), its end and its charge. Reading idle cost for a period
 * subtracts only the part of the charge whose run time falls in that period
 * (and each UTC day of it), so a run across midnight offsets both days.
 */
export async function recordRunnerRunCharge(runner: Pick<AgentRunnerDefinition, 'id' | 'kind'>, usage: Pick<AgentRunComputeUsage, 'costUsd' | 'wallTimeMs'>, { at = Date.now(), database: given }: { at?: number; database?: Knex } = {}): Promise<void> {
    const knex = await database(given);
    const wall = Math.max(0, Math.round(Number.isFinite(usage.wallTimeMs) ? usage.wallTimeMs : 0));
    await knex(RUNNER_RUN_CHARGES_TABLE).insert({
        runner_id: runner.id, kind: runner.kind, started_at: at - wall, ended_at: at, cost_usd: usage.costUsd ?? null,
    });
}

/** The hourly rate the uptime of `runner` is priced at now, with its source; both null when the rate has no hourly part. */
export function runnerIdleRate(runner: LedgerRunner): { hourlyUsd: number | null; rateSource: ResolvedComputeRate['source'] | null } {
    // Billed while idle requires the operator's own rate, so it is the rate that applies.
    const resolved = resolveComputeRate({ runner: { id: runner.id, kind: runner.kind, rate: runner.rate }, table: {} });
    const hourly = resolved?.rate.perHourUsd;
    return hourly !== undefined && Number.isFinite(hourly) ? { hourlyUsd: hourly, rateSource: resolved!.source } : { hourlyUsd: null, rateSource: null };
}

interface UptimeRow { id: number; runner_id: string; kind: string; started_at: number | string; ended_at: number | string; hourly_usd: number | string | null; rate_source: string | null }

const asNumber = (value: unknown): number => Number(value) || 0;
const asRate = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

/**
 * Counts uptime for `runner` up to `at`, at the rate that applies now. The
 * runner's latest stretch is extended when it ended at most
 * {@link MAX_TICK_GAP_MS} ago and has the same rate; otherwise a new stretch
 * starts where the latest one ended (a rate change) or at most
 * {@link MAX_TICK_GAP_MS} before `at` (after a gap, or the first tick). Each
 * write is conditional on no other worker having counted past the stretch's
 * end, so several workers do not count the same time twice. Returns the
 * milliseconds added.
 */
export async function recordRunnerUptimeTick(runner: LedgerRunner, { at = Date.now(), database: given }: { at?: number; database?: Knex } = {}): Promise<number> {
    const knex = await database(given);
    const { hourlyUsd, rateSource } = runnerIdleRate(runner);
    for (let attempt = 0; attempt < 3; attempt++) {
        const latest = await knex(RUNNER_UPTIME_TABLE).where({ runner_id: runner.id }).orderBy('ended_at', 'desc').first() as UptimeRow | undefined;
        const lastEnd = latest ? asNumber(latest.ended_at) : null;
        if (lastEnd !== null && lastEnd >= at) return 0;
        const contiguous = lastEnd !== null && at - lastEnd <= MAX_TICK_GAP_MS;
        if (contiguous && latest && asRate(latest.hourly_usd) === hourlyUsd && (latest.rate_source ?? null) === rateSource && latest.kind === runner.kind) {
            const changed = await knex(RUNNER_UPTIME_TABLE).where({ id: latest.id, ended_at: lastEnd })
                .whereNotExists(knex(`${RUNNER_UPTIME_TABLE} as later`).where('later.runner_id', runner.id).where('later.ended_at', '>', lastEnd).select(knex.raw('1')))
                .update({ ended_at: at });
            if (changed) return at - lastEnd!;
            continue;
        }
        const start = contiguous ? lastEnd! : at - MAX_TICK_GAP_MS;
        // Inserted only while no stretch of the runner ends after `start`: another worker's write makes this one re-read.
        await knex.raw(
            `insert into ${RUNNER_UPTIME_TABLE} (runner_id, kind, started_at, ended_at, hourly_usd, rate_source)
             select ?, ?, ?, ?, ?, ? where not exists (select 1 from ${RUNNER_UPTIME_TABLE} where runner_id = ? and ended_at > ?)`,
            [runner.id, runner.kind, start, at, hourlyUsd, rateSource, runner.id, start],
        );
        const inserted = await knex(RUNNER_UPTIME_TABLE).where({ runner_id: runner.id, started_at: start, ended_at: at }).first('id');
        if (inserted) return at - start;
    }
    return 0;
}

const DAY_MS = 86_400_000;

/** Calls `add` with each UTC day `[start, end)` overlaps and the milliseconds it overlaps it. */
function eachUtcDay(start: number, end: number, add: (day: string, ms: number) => void): void {
    for (let cursor = start; cursor < end;) {
        const next = Math.min(end, (Math.floor(cursor / DAY_MS) + 1) * DAY_MS);
        add(usageDay(cursor), next - cursor);
        cursor = next;
    }
}

const toMs = (value: string | number | Date | undefined, fallback: number): number => {
    if (value === undefined) return fallback;
    const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(ms) ? ms : fallback;
};

const round = (value: number): number => Math.round(value * 1e6) / 1e6;

export interface RunnerIdleCost {
    runnerId: string;
    kind: string;
    /** Uptime counted in the period. */
    connectedMs: number;
    /** What runs on the runner were charged for their time in the period. */
    runCostUsd: number;
    /** Runs on the runner that ended in the period. */
    runs: number;
    /** Hourly rate of the latest uptime in the period, as recorded; null when unknown. */
    hourlyUsd: number | null;
    rateSource: ResolvedComputeRate['source'] | null;
    /** Uptime priced at the rate recorded with it minus run charges, per UTC day, never below zero; null when no uptime in the period has an hourly rate. Never attributed to a task. */
    idleCostUsd: number | null;
}

/**
 * Idle cost per runner for the period `from`..`to` (timestamps; absent means
 * unbounded), read from the ledger alone: a runner whose definition changed or
 * was removed keeps the rates recorded with its uptime. Uptime and run time
 * are clipped to the period and split by UTC day; each run's charge is spread
 * over its run time. Per day, idle cost is the priced uptime minus the run
 * charges, never below zero, so a day where runs were charged more than its
 * uptime adds nothing rather than offsetting another.
 */
export async function readRunnerIdleCosts({ from, to, database: given }: {
    from?: string | number | Date; to?: string | number | Date; database?: Knex;
} = {}): Promise<RunnerIdleCost[]> {
    const knex = await database(given);
    if (!(await knex.schema.hasTable(RUNNER_UPTIME_TABLE))) return [];
    const start = toMs(from, Number.NEGATIVE_INFINITY);
    const end = toMs(to, Number.POSITIVE_INFINITY);
    const overlapping = (table: string) => {
        const query = knex(table).select('*').orderBy(['runner_id', 'started_at']);
        if (Number.isFinite(start)) query.where('ended_at', '>=', start);
        if (Number.isFinite(end)) query.where('started_at', '<=', end);
        return query;
    };
    const [uptime, charges] = await Promise.all([
        overlapping(RUNNER_UPTIME_TABLE) as Promise<UptimeRow[]>,
        overlapping(RUNNER_RUN_CHARGES_TABLE) as Promise<Array<{ runner_id: string; kind: string; started_at: number | string; ended_at: number | string; cost_usd: number | string | null }>>,
    ]);
    interface Day { uptimeUsd: number; priced: boolean; chargesUsd: number }
    interface Runner { kind: string; connectedMs: number; runCostUsd: number; runs: number; latestAt: number; hourlyUsd: number | null; rateSource: string | null; days: Map<string, Day> }
    const runners = new Map<string, Runner>();
    const runnerOf = (id: string, kind: string): Runner => {
        let runner = runners.get(id);
        if (!runner) runners.set(id, runner = { kind, connectedMs: 0, runCostUsd: 0, runs: 0, latestAt: Number.NEGATIVE_INFINITY, hourlyUsd: null, rateSource: null, days: new Map() });
        return runner;
    };
    const dayOf = (runner: Runner, day: string): Day => {
        let entry = runner.days.get(day);
        if (!entry) runner.days.set(day, entry = { uptimeUsd: 0, priced: false, chargesUsd: 0 });
        return entry;
    };
    for (const row of uptime) {
        const runner = runnerOf(row.runner_id, row.kind);
        const [rowStart, rowEnd] = [Math.max(start, asNumber(row.started_at)), Math.min(end, asNumber(row.ended_at))];
        if (rowEnd <= rowStart) continue;
        const hourly = asRate(row.hourly_usd);
        if (rowEnd >= runner.latestAt) Object.assign(runner, { latestAt: rowEnd, hourlyUsd: hourly, rateSource: row.rate_source ?? null, kind: row.kind });
        eachUtcDay(rowStart, rowEnd, (day, ms) => {
            runner.connectedMs += ms;
            if (hourly === null) return;
            const entry = dayOf(runner, day);
            entry.uptimeUsd += (ms / 3_600_000) * hourly;
            entry.priced = true;
        });
    }
    for (const row of charges) {
        const runner = runnerOf(row.runner_id, row.kind);
        const [runStart, runEnd] = [asNumber(row.started_at), asNumber(row.ended_at)];
        if (runEnd >= start && runEnd <= end) runner.runs++;
        const cost = asRate(row.cost_usd);
        if (!cost) continue;
        if (runEnd <= runStart) {
            // No run time: the charge falls at its end.
            if (runEnd >= start && runEnd <= end) {
                dayOf(runner, usageDay(runEnd)).chargesUsd += cost;
                runner.runCostUsd += cost;
            }
            continue;
        }
        eachUtcDay(Math.max(start, runStart), Math.min(end, runEnd), (day, ms) => {
            const share = cost * (ms / (runEnd - runStart));
            dayOf(runner, day).chargesUsd += share;
            runner.runCostUsd += share;
        });
    }
    return [...runners.entries()].map(([runnerId, runner]): RunnerIdleCost => {
        const priced = [...runner.days.values()].filter(day => day.priced);
        return {
            runnerId, kind: runner.kind, connectedMs: Math.round(runner.connectedMs), runCostUsd: round(runner.runCostUsd), runs: runner.runs,
            hourlyUsd: runner.hourlyUsd, rateSource: runner.rateSource as ResolvedComputeRate['source'] | null,
            idleCostUsd: priced.length ? round(priced.reduce((sum, day) => sum + Math.max(0, day.uptimeUsd - day.chargesUsd), 0)) : null,
        };
    }).sort((a, b) => (a.runnerId < b.runnerId ? -1 : a.runnerId > b.runnerId ? 1 : 0));
}

let uptimeTimer: NodeJS.Timeout | undefined;

/**
 * Starts counting the uptime of runners billed while idle (worker processes).
 * `runners` is read on every tick, so definitions reloaded without a restart apply.
 */
export function startRunnerUptimeTracking(runners: () => ReadonlyArray<Pick<AgentRunnerDefinition, 'id' | 'kind' | 'enabled' | 'rate'>>, intervalMs = RUNNER_UPTIME_TICK_MS): () => void {
    if (uptimeTimer) return stopRunnerUptimeTracking;
    const tick = async () => {
        for (const runner of runners()) {
            if (!runner.enabled || !agentRunnerBilledWhileIdle(runner)) continue;
            try { await recordRunnerUptimeTick(runner); }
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
