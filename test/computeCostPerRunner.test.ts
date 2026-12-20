import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import knex from 'knex';
import { fileURLToPath } from 'node:url';
import { agentRunnerBilledWhileIdle, parseAgentRunnerDefinitions, parseAgentRunnerRate } from '@propr/shared';
import {
    estimatedHourlyComputeCost, normalizeComputeUsage, resolveComputeRate, runnerComputeRate, withComputeCost, formatComputeUsage,
    type AgentRunComputeUsage,
} from '../packages/core/src/agents/runtime/computeUsage.ts';
import {
    ComputePriceCache, providerComputeRate, registerComputePriceSource, unregisterComputePriceSource,
    type ComputePriceSource, type ComputePriceStore,
} from '../packages/core/src/agents/runtime/computePriceSource.ts';
import {
    priceRunOnRunner, readRunnerIdleCosts, recordRunnerRunCharge, recordRunnerUptimeTick,
} from '../packages/core/src/agents/runtime/runnerComputeCost.ts';
import { decidePlanSpendDispatch } from '../packages/core/src/services/taskPlanning/planSpendCeiling.ts';
import { buildPlanSpend } from '../packages/core/src/services/taskPlanning/planSpend.ts';

/**
 * Compute cost per runner: the precedence of rates (runtime, runner rate,
 * provider price, rate table by runner id then kind), a monthly cost converted
 * to hourly, provider prices cached and refreshed daily, an unknown size left
 * unpriced, idle cost arithmetic and plan spend with compute cost.
 */

// The plan spend ceiling module opens the instance database connection; close it so the run exits.
after(async () => (await import('../packages/core/src/db/connection.ts')).closeConnection());

const usage = (overrides: Partial<AgentRunComputeUsage> = {}): AgentRunComputeUsage => ({
    runtime: 'fly-machines', wallTimeMs: 3_600_000, cpuSeconds: 100, peakMemoryBytes: 2 * 1024 ** 3, avgMemoryBytes: 1024 ** 3,
    costUsd: null, costSource: null, ...overrides,
});

test('a runner rate takes precedence over a provider price and the rate table, which keeps working', () => {
    const table = { 'fly-machines': { perHourUsd: 1 }, 'fly-big': { perHourUsd: 2 } };
    const runner = { id: 'fly-big', kind: 'fly-machines' };
    assert.deepEqual(withComputeCost(usage(), table), { ...usage(), costUsd: 1, costSource: 'rate_table' }, 'kind entry without a runner');
    assert.equal(withComputeCost(usage({ runner: 'fly-big' }), table).costUsd, 2, 'runner id entry before the kind entry');
    const provider = withComputeCost(usage(), table, { runner, providerRate: { perHourUsd: 3 } });
    assert.equal(provider.costUsd, 3);
    assert.equal(provider.costSource, 'provider_price');
    const own = withComputeCost(usage(), table, { runner: { ...runner, rate: { perHourUsd: 4 } }, providerRate: { perHourUsd: 3 } });
    assert.equal(own.costUsd, 4);
    assert.equal(own.costSource, 'runner_rate');
    const reported = usage({ costUsd: 9, costSource: 'runtime' });
    assert.equal(withComputeCost(reported, table, { runner: { ...runner, rate: { perHourUsd: 4 } } }), reported, 'a runtime figure is kept');
});

test('a runner rate per CPU-second and per GiB-hour adds up, and a monthly cost becomes hourly', () => {
    assert.deepEqual(runnerComputeRate({ monthlyUsd: 73 }), { perHourUsd: 0.1 });
    assert.deepEqual(runnerComputeRate({ monthlyUsd: 73, perHourUsd: 0.5 }), { perHourUsd: 0.6 });
    const priced = withComputeCost(usage(), {}, { runner: { id: 'box', kind: 'docker', rate: { perCpuSecondUsd: 0.001, perGiBHourUsd: 0.5, monthlyUsd: 730 } } });
    // 100 CPU-s * 0.001 + 1 GiB * 1 h * 0.5 + 1 h * (730 / 730)
    assert.equal(priced.costUsd, 1.6);
    assert.equal(priced.costSource, 'runner_rate');
    assert.match(formatComputeUsage({ ...priced, runner: 'box' }), /\$1\.60 \(runner rate\)/);
    assert.equal(runnerComputeRate(undefined), undefined);
});

test('a run on a runner with no known rate has a null compute cost', () => {
    const priced = withComputeCost(usage({ runtime: 'docker' }), { 'fly-machines': { perHourUsd: 1 } }, { runner: { id: 'docker', kind: 'docker' }, providerRate: null });
    assert.equal(priced.costUsd, null);
    assert.equal(priced.costSource, null);
    assert.equal(resolveComputeRate({ runner: { id: 'x', kind: 'y' }, table: {} }), null);
});

test('every cost source survives the stored round trip', () => {
    for (const source of ['runtime', 'provider_price', 'runner_rate', 'rate_table'] as const) {
        assert.equal(normalizeComputeUsage(usage({ costUsd: 0.5, costSource: source }))?.costSource, source);
    }
    assert.equal(normalizeComputeUsage(usage({ costUsd: 0.5, costSource: 'guess' as never }))?.costUsd, null);
});

test('runner rates are validated as non-negative finite numbers', () => {
    assert.deepEqual(parseAgentRunnerRate({ perHourUsd: 0.2, monthlyUsd: 10 }), { rate: { perHourUsd: 0.2, monthlyUsd: 10 } });
    assert.match(parseAgentRunnerRate({ perHourUsd: -1 }).error ?? '', /non-negative/);
    assert.match(parseAgentRunnerRate({ perHourUsd: Number.POSITIVE_INFINITY }).error ?? '', /non-negative/);
    assert.match(parseAgentRunnerRate({ perHourUsd: '1' }).error ?? '', /non-negative/);
    assert.match(parseAgentRunnerRate({ perDayUsd: 1 }).error ?? '', /unknown rate/);
    assert.deepEqual(parseAgentRunnerRate(null), {});
    const parsed = parseAgentRunnerDefinitions([
        { id: 'owned', kind: 'docker', rate: { monthlyUsd: 120 } },
        { id: 'bad', kind: 'docker', rate: { perHourUsd: -2 } },
    ]);
    assert.deepEqual(parsed.runners.map(runner => [runner.id, runner.rate]), [['owned', { monthlyUsd: 120 }]]);
    assert.equal(parsed.errors.length, 1);
    assert.equal(agentRunnerBilledWhileIdle(parsed.runners[0]), true, 'a monthly cost is billed while idle');
    assert.equal(agentRunnerBilledWhileIdle({ rate: { perHourUsd: 1 } }), false);
    assert.equal(agentRunnerBilledWhileIdle({ rate: { perHourUsd: 1, billedWhileIdle: true } }), true);
});

function memoryStore(): ComputePriceStore & { data: Map<string, string> } {
    const data = new Map<string, string>();
    return { data, get: async key => data.get(key) ?? null, set: async (key, value) => { data.set(key, value); } };
}

test('a provider price is cached, shared through the store and refreshed daily; a failed refresh keeps the last price', async () => {
    let now = Date.parse('2026-12-09T00:00:00Z');
    let price = 0.05;
    let fail = false;
    const fetched: string[] = [];
    const source: ComputePriceSource = {
        kind: 'cloud',
        machineOf: runner => ({ size: String(runner.settings.SIZE), region: 'eu' }),
        fetchRate: async machine => {
            fetched.push(machine.size);
            if (fail) throw new Error('provider down');
            return machine.size === 'small' ? { perHourUsd: price } : null;
        },
    };
    const store = memoryStore();
    const cache = new ComputePriceCache({ store, now: () => now });
    assert.deepEqual(await cache.rate(source, { size: 'small', region: 'eu' }), { perHourUsd: 0.05 });
    price = 0.07;
    now += 60 * 60 * 1000;
    assert.deepEqual(await cache.rate(source, { size: 'small', region: 'eu' }), { perHourUsd: 0.05 }, 'cached within the day');
    assert.equal(fetched.length, 1);
    // Another process reads the shared store instead of the provider.
    const other = new ComputePriceCache({ store, now: () => now });
    assert.deepEqual(await other.rate(source, { size: 'small', region: 'eu' }), { perHourUsd: 0.05 });
    assert.equal(fetched.length, 1);

    now += 24 * 60 * 60 * 1000;
    assert.deepEqual(await cache.rate(source, { size: 'small', region: 'eu' }), { perHourUsd: 0.07 }, 'refreshed after a day');
    assert.equal(fetched.length, 2);

    fail = true;
    now += 24 * 60 * 60 * 1000;
    await cache.refreshAll();
    assert.deepEqual(await cache.rate(source, { size: 'small', region: 'eu' }), { perHourUsd: 0.07 }, 'last price kept');

    fail = false;
    assert.equal(await cache.rate(source, { size: 'huge', region: 'eu' }), null, 'unknown size: no price');
});

test('an unknown machine size leaves the run unpriced rather than guessed', async () => {
    registerComputePriceSource({
        kind: 'cloudy', machineOf: runner => ({ size: String(runner.settings.SIZE) }),
        fetchRate: async machine => (machine.size === 'known' ? { perHourUsd: 0.5 } : null),
    });
    try {
        const cache = new ComputePriceCache({ store: null });
        const runner = { id: 'c1', kind: 'cloudy', settings: { SIZE: 'unknown' } };
        assert.equal(await providerComputeRate(runner, cache), null);
        const priced = await priceRunOnRunner(runner, usage({ runtime: 'cloudy' }), { table: {}, providerRate: () => providerComputeRate(runner, cache) });
        assert.equal(priced.costUsd, null);
        const known = { ...runner, settings: { SIZE: 'known' } };
        const pricedKnown = await priceRunOnRunner(known, usage({ runtime: 'cloudy' }), { table: {}, providerRate: () => providerComputeRate(known, cache) });
        assert.equal(pricedKnown.costUsd, 0.5);
        assert.equal(pricedKnown.costSource, 'provider_price');
        assert.equal(await providerComputeRate({ id: 'd', kind: 'no-source', settings: {} }, cache), null);
    } finally {
        unregisterComputePriceSource('cloudy');
    }
});

test('the placement estimate is the hourly part of the rate', () => {
    assert.equal(estimatedHourlyComputeCost({ rate: { perHourUsd: 0.12 }, source: 'runner_rate' }), 0.12);
    assert.equal(estimatedHourlyComputeCost({ rate: { perCpuSecondUsd: 0.001 }, source: 'rate_table' }), null, 'depends on usage not yet measured');
    assert.equal(estimatedHourlyComputeCost(null), null);
});

async function ledgerDatabase(t: { after: (fn: () => Promise<void>) => void }) {
    const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    t.after(() => db.destroy());
    await db.migrate.latest({ directory: fileURLToPath(new URL('../packages/core/src/db/migrations/', import.meta.url)) });
    return db;
}

const HOUR = 3_600_000;

/** Ticks `runner` every minute over `[from, to]`. */
async function keepUp(db: Awaited<ReturnType<typeof ledgerDatabase>>, runner: Parameters<typeof recordRunnerUptimeTick>[0], from: number, to: number): Promise<number> {
    let total = 0;
    for (let at = from; at <= to; at += 60_000) total += await recordRunnerUptimeTick(runner, { at, database: db });
    return total;
}

test('the runner ledger counts uptime once across workers and reports idle cost per runner only', async t => {
    const db = await ledgerDatabase(t);
    const owned = { id: 'owned', kind: 'docker', rate: { monthlyUsd: 73 } };
    const start = Date.parse('2026-12-09T10:00:00Z');
    await recordRunnerUptimeTick(owned, { at: start, database: db });
    let total = 0;
    for (let minute = 1; minute <= 60; minute++) {
        // Two workers tick at the same moments; only one of them counts each interval.
        total += await recordRunnerUptimeTick(owned, { at: start + minute * 60_000, database: db });
        total += await recordRunnerUptimeTick(owned, { at: start + minute * 60_000, database: db });
    }
    assert.equal(total, HOUR);
    await recordRunnerRunCharge(owned, { costUsd: 0.05, wallTimeMs: 600_000 }, { at: start + 15 * 60_000, database: db });

    const idle = await readRunnerIdleCosts({ from: start, to: start + HOUR, database: db });
    assert.equal(idle.length, 1, 'only runners with ledger entries report idle cost');
    assert.equal(idle[0].runnerId, 'owned');
    assert.equal(idle[0].kind, 'docker');
    assert.equal(idle[0].hourlyUsd, 0.1);
    assert.equal(idle[0].rateSource, 'runner_rate');
    assert.equal(idle[0].runCostUsd, 0.05);
    assert.equal(idle[0].runs, 1);
    assert.equal(idle[0].connectedMs, HOUR);
    assert.equal(idle[0].idleCostUsd, 0.05);
});

test('a run across midnight offsets the idle cost of both days it ran in', async t => {
    const db = await ledgerDatabase(t);
    const runner = { id: 'vm', kind: 'docker', rate: { perHourUsd: 1, billedWhileIdle: true } };
    const midnight = Date.parse('2026-12-09T00:00:00Z');
    // Up from 23:00 to 01:00, occupied throughout by one two-hour run charged $2.
    await keepUp(db, runner, midnight - HOUR, midnight + HOUR);
    await recordRunnerRunCharge(runner, { costUsd: 2, wallTimeMs: 2 * HOUR }, { at: midnight + HOUR, database: db });
    const [idle] = await readRunnerIdleCosts({ from: midnight - HOUR, to: midnight + HOUR, database: db });
    assert.equal(idle.connectedMs, 2 * HOUR);
    assert.equal(idle.runCostUsd, 2);
    assert.equal(idle.idleCostUsd, 0, 'no idle cost while a run occupied the runner');
    // Each day alone sees only its own share of the charge.
    const [before] = await readRunnerIdleCosts({ from: midnight - HOUR, to: midnight, database: db });
    assert.equal(before.runCostUsd, 1);
    assert.equal(before.idleCostUsd, 0);
});

test('idle cost is read for the timestamps of the period, not the calendar days it touches', async t => {
    const db = await ledgerDatabase(t);
    const runner = { id: 'vm', kind: 'docker', rate: { perHourUsd: 1, billedWhileIdle: true } };
    const noon = Date.parse('2026-12-09T12:00:00Z');
    await keepUp(db, runner, noon - 48 * HOUR, noon);
    const [idle] = await readRunnerIdleCosts({ from: new Date(noon - 24 * HOUR).toISOString(), to: new Date(noon).toISOString(), database: db });
    assert.equal(idle.connectedMs, 24 * HOUR);
    assert.equal(idle.idleCostUsd, 24);
    // A run that only partly falls in the period offsets only that part.
    await recordRunnerRunCharge(runner, { costUsd: 4, wallTimeMs: 4 * HOUR }, { at: noon - 22 * HOUR, database: db });
    const [withRun] = await readRunnerIdleCosts({ from: noon - 24 * HOUR, to: noon, database: db });
    assert.equal(withRun.runCostUsd, 2);
    assert.equal(withRun.idleCostUsd, 22);
});

test('historical idle cost keeps the rate recorded with the uptime after the rate changes or the runner is removed', async t => {
    const db = await ledgerDatabase(t);
    const day = Date.parse('2026-12-08T00:00:00Z');
    // $1/h for the first twelve hours, then the operator raises it to $2/h.
    await keepUp(db, { id: 'vm', kind: 'docker', rate: { perHourUsd: 1, billedWhileIdle: true } }, day, day + 12 * HOUR);
    await keepUp(db, { id: 'vm', kind: 'docker', rate: { perHourUsd: 2, billedWhileIdle: true } }, day + 12 * HOUR + 60_000, day + 24 * HOUR);
    const read = () => readRunnerIdleCosts({ from: day, to: day + 24 * HOUR, database: db });
    const [idle] = await read();
    assert.equal(idle.connectedMs, 24 * HOUR);
    assert.equal(idle.idleCostUsd, 36, '12 h at $1 plus 12 h at $2');
    assert.equal(idle.hourlyUsd, 2, 'the latest rate recorded in the period');
    // Read from the ledger alone: no runner definition is consulted, so changing or removing it changes nothing.
    assert.deepEqual(await read(), [idle]);
    // A rate without an hourly part records uptime but leaves its idle cost unknown.
    await keepUp(db, { id: 'cpu', kind: 'docker', rate: { perCpuSecondUsd: 0.001, billedWhileIdle: true } }, day, day + HOUR);
    const cpu = (await read()).find(entry => entry.runnerId === 'cpu');
    assert.equal(cpu?.idleCostUsd, null);
    assert.equal(cpu?.connectedMs, HOUR);
});

test('plan spend counts compute cost as its own part and the ceiling counts the total with it', () => {
    const spend = buildPlanSpend({
        draftId: 'p', repository: 'a/b', epicPrNumber: null, planningUsd: 1,
        issues: [{ id: 1, issue_number: 5, repository: 'a/b', pr_number: null, created_at: '2026-12-01T00:00:00Z' } as never],
        tasks: [{ task_id: 't', repository: 'a/b', issue_number: 5, pr_number: null, task_type: 'issue', state: 'completed', created_at: '2026-12-01T01:00:00Z' } as never],
        costs: new Map([['t', { totalUsd: 3, runs: 1, costed: 1, computeUsd: 1.5 }]]),
        tasklessPullRequestCosts: [],
    });
    assert.deepEqual(spend.breakdown, { planningUsd: 1, implementationUsd: 3, pullRequestsUsd: 0, computeUsd: 1.5 });
    assert.equal(spend.totalUsd, 5.5);
    assert.equal(spend.issues[0].totalUsd, 4.5);
    // A 5 USD ceiling is reached once compute cost is counted, though model cost alone (4) is under it.
    assert.equal(decidePlanSpendDispatch(spend.totalUsd, { ceilingUsd: 5, source: 'plan' }).allowed, false);
    assert.equal(decidePlanSpendDispatch(spend.totalUsd - spend.breakdown.computeUsd, { ceilingUsd: 5, source: 'plan' }).allowed, true);
});
