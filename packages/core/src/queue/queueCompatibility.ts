import { Redis } from 'ioredis';

export const AGENT_IMAGE_PREPARATION_QUEUE_NAME = 'agent-image-preparation';
export const AGENT_RUNTIME_BUILD_QUEUE_NAME = 'agent-runtime-build';
/** Resolve after application configuration loads, not when a utility is imported. */
export function deploymentQueueNames(env: NodeJS.ProcessEnv = process.env) {
    return {
        issue: env.GITHUB_ISSUE_QUEUE_NAME || 'github-issue-processor',
        indexing: env.INDEXING_QUEUE_NAME || 'indexing-processor',
        imagePreparation: AGENT_IMAGE_PREPARATION_QUEUE_NAME,
        runtimeBuild: AGENT_RUNTIME_BUILD_QUEUE_NAME,
    };
}

type Reader = {
    llen(key: string): Promise<number>;
    zrange(key: string, start: number, end: number): Promise<string[]>;
    hget(key: string, field: string): Promise<string | null>;
    zscore(key: string, id: string): Promise<string | null>;
};

/** v5 does not save repeat.utc in the scheduler object's hash. The current
 * generated iteration does carry it. Read only schedule metadata/options,
 * not job payloads. Missing evidence is not proof of timezone compatibility. */
async function compatibleScheduler(redis: Reader, queueKey: string, id: string): Promise<boolean> {
    const index = queueKey + 'repeat', scheduler = index + ':' + id;
    const [iteration, pattern, interval] = await Promise.all(['ic', 'pattern', 'every'].map(field => redis.hget(scheduler, field)));
    if (!iteration || !/^\d+$/.test(iteration)) return false;
    if (pattern === null) return interval !== null && /^[1-9]\d*$/.test(interval); // no timezone on intervals
    if (!pattern.trim() || interval !== null) return false;
    const score = await redis.zscore(index, id);
    if (!score || !/^\d+$/.test(score)) return false;
    const raw = await redis.hget(scheduler + ':' + score, 'opts');
    if (!raw) return false;
    let opts: { repeat?: { pattern?: unknown; utc?: unknown; tz?: unknown } } | null;
    try { opts = JSON.parse(raw); } catch { return false; }
    if (opts?.repeat?.pattern !== pattern) return false;
    const repeat = opts.repeat;
    // v5 gives utc:true precedence over tz; the newer parser ignores utc.
    const timezone = await redis.hget(scheduler, 'tz');
    if (!timezone || timezone !== repeat.tz || (repeat.utc !== undefined && typeof repeat.utc !== 'boolean')) return false;
    try { new Intl.DateTimeFormat('en', { timeZone: timezone }); } catch { return false; }
    return !repeat.utc || timezone === 'UTC';
}

/** Read-only, before starting consumers/producers. Upgrades require every v5
 * process stopped: no snapshot or flag can fence another running binary. */
export async function assertCompatibleQueueLayout(redis: Reader, names: readonly string[] = Object.values(deploymentQueueNames()), prefix = 'bull'): Promise<void> {
    for (const name of new Set(names)) {
        const key = `${prefix}:${name}:`;
        // Native v6 keeps waiting jobs in wait even when meta.paused is set;
        // it does not enumerate v5's physical paused list through getJobs.
        if (await redis.llen(key + 'paused')) {
            throw new Error(`BullMQ upgrade blocked: ${name} has v5 paused entries. Preserve the pause and follow docs/docs/operations/bullmq-upgrade.md.`);
        }
        // Both old repeat definitions (including hashed IDs) and modern Job
        // Schedulers occupy this ZSET. The scheduler hash has an iteration
        // count, the discriminator used by BullMQ's own isJobScheduler.
        for (let offset = 0; ; offset += 128) {
            const ids = await redis.zrange(key + 'repeat', offset, offset + 127);
            const verified = await Promise.all(ids.map(id => compatibleScheduler(redis, key, id)));
            if (verified.some(value => !value)) {
                throw new Error(`BullMQ upgrade blocked: ${name} has an unverified repeat definition or cron timezone. Reconcile it using BullMQ v5 before starting v6; see docs/docs/operations/bullmq-upgrade.md.`);
            }
            if (ids.length < 128) break;
        }
    }
}

/** Check the same host/port as taskQueue, without creating any queue, worker,
 * metadata, or new jobs. A failure is an error, never a successful preflight. */
export async function checkRuntimeQueueLayout(names: readonly string[] = Object.values(deploymentQueueNames())): Promise<void> {
    const client = new Redis({
        host: process.env.REDIS_HOST || '127.0.0.1', port: Number(process.env.REDIS_PORT || 6379),
        lazyConnect: true, retryStrategy: () => null, connectTimeout: 5_000, commandTimeout: 5_000,
    });
    try { await client.connect(); await assertCompatibleQueueLayout(client, names); }
    finally { client.disconnect(); }
}

/** The API's own queues use its URL-aware Redis config. Routes also produce
 * through core's host/port connection (DB 0). Do not assume one proves the
 * other: both must pass before initRedis exposes an API queue. */
export async function checkApiQueueLayouts(api: Reader, names = deploymentQueueNames()): Promise<void> {
    await assertCompatibleQueueLayout(api, [names.issue, names.runtimeBuild]);
    await checkRuntimeQueueLayout(Object.values(names));
}
