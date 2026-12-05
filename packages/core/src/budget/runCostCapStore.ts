import { Redis } from 'ioredis';
import { db } from '../db/connection.js';
import type { RunCostCap } from './runCostCap.js';
import type { RecordedSpend } from './runCostGuard.js';

/** Long enough to outlive any run and its retries, short enough to clean itself up. */
const OVERRIDE_TTL_SECONDS = 30 * 24 * 3600;
const RESOLVED_CAP_TTL_SECONDS = 90 * 24 * 3600;

export interface StoredRunCostCap extends RunCostCap {
    /** Earlier task IDs whose spend this run continues. */
    budgetTaskIds?: string[];
}

export interface CostCapRedisClient {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
    del(key: string): Promise<unknown>;
    quit?(): Promise<unknown>;
}

function connect(): CostCapRedisClient {
    return new Redis({
        host: process.env.REDIS_HOST ?? '127.0.0.1',
        port: parseInt(process.env.REDIS_PORT ?? '6379', 10),
        maxRetriesPerRequest: 1,
        enableReadyCheck: false,
    });
}

async function withRedis<T>(client: CostCapRedisClient | undefined, operation: (redis: CostCapRedisClient) => Promise<T>): Promise<T> {
    const redis = client ?? connect();
    try { return await operation(redis); } finally { if (!client) await redis.quit?.(); }
}

export function issueCostCapOverrideKey(repository: string, issueNumber: number): string {
    return `propr:cost-cap:override:${repository.toLowerCase()}#${issueNumber}`;
}

export function issuePlanBudgetKey(repository: string, issueNumber: number): string {
    return `propr:cost-cap:plan-budget:${repository.toLowerCase()}#${issueNumber}`;
}

export function runCostCapKey(taskId: string): string {
    return `propr:cost-cap:task:${taskId}`;
}

/**
 * Remembers a per-task `maxCostUsd` for an issue whose implementation is
 * started by labels, so the worker that picks the issue up applies it.
 */
export async function storeIssueCostCapOverride(repository: string, issueNumber: number, maxCostUsd: number | null, client?: CostCapRedisClient): Promise<void> {
    await withRedis(client, async redis => {
        const key = issueCostCapOverrideKey(repository, issueNumber);
        if (maxCostUsd && maxCostUsd > 0) await redis.set(key, String(maxCostUsd), 'EX', OVERRIDE_TTL_SECONDS);
        else await redis.del(key);
    });
}

export async function readIssueCostCapOverride(repository: string, issueNumber: number, client?: CostCapRedisClient): Promise<string | undefined> {
    return withRedis(client, async redis => (await redis.get(issueCostCapOverrideKey(repository, issueNumber))) ?? undefined);
}

/**
 * Remembers what is left of a plan's spend ceiling when the plan dispatches an issue,
 * so the issue's implementation run is capped at it when that is lower than the cap
 * the run would otherwise get (see `planBudget` in `resolveRunCostCap`). Null clears it.
 */
export async function storeIssuePlanBudget(repository: string, issueNumber: number, remainingUsd: number | null, client?: CostCapRedisClient): Promise<void> {
    await withRedis(client, async redis => {
        const key = issuePlanBudgetKey(repository, issueNumber);
        if (remainingUsd !== null && Number.isFinite(remainingUsd) && remainingUsd > 0) await redis.set(key, String(remainingUsd), 'EX', OVERRIDE_TTL_SECONDS);
        else await redis.del(key);
    });
}

export async function readIssuePlanBudget(repository: string, issueNumber: number, client?: CostCapRedisClient): Promise<string | undefined> {
    return withRedis(client, async redis => (await redis.get(issuePlanBudgetKey(repository, issueNumber))) ?? undefined);
}

/** Records the cap a run resolved, so task details can show it beside the spend. */
export async function storeResolvedRunCostCap(taskId: string, cap: StoredRunCostCap | null, client?: CostCapRedisClient): Promise<void> {
    await withRedis(client, async redis => {
        if (cap) await redis.set(runCostCapKey(taskId), JSON.stringify(cap), 'EX', RESOLVED_CAP_TTL_SECONDS);
        else await redis.del(runCostCapKey(taskId));
    });
}

/** Recorded execution costs of the given tasks, in total and per session. */
export async function readRecordedTaskSpend(taskIds: readonly string[]): Promise<RecordedSpend> {
    const ids = [...new Set(taskIds.filter(Boolean))];
    if (ids.length === 0) return { totalUsd: 0, bySessionUsd: {} };
    const rows = await db('llm_executions').whereIn('task_id', ids).groupBy('session_id')
        .select('session_id').sum({ total: 'cost_usd' }) as Array<{ session_id?: string | null; total?: number | string | null }>;
    let totalUsd = 0;
    const bySessionUsd: Record<string, number> = {};
    for (const row of rows) {
        const cost = Number(row.total ?? 0);
        if (!Number.isFinite(cost)) continue;
        totalUsd += cost;
        if (row.session_id) bySessionUsd[row.session_id] = cost;
    }
    return { totalUsd, bySessionUsd };
}
