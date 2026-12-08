import { Redis, type RedisOptions } from 'ioredis';
import logger from './logger.js';

/**
 * A short-lived connection to the instance's Redis for best-effort state
 * (leases, last-known snapshots): it fails fast instead of retrying, so a
 * missing or slow Redis costs a caller a few seconds at most and never stalls it.
 */
export interface FailFastRedisConfig { url?: string; options: RedisOptions }

/** The instance's Redis from the environment; undefined when none is configured. */
export function failFastRedisConfig(env: NodeJS.ProcessEnv = process.env): FailFastRedisConfig | undefined {
    const options: RedisOptions = {
        connectTimeout: 3000, commandTimeout: 3000, maxRetriesPerRequest: 1, enableReadyCheck: false, retryStrategy: () => null,
    };
    if (env.REDIS_URL?.trim()) return { url: env.REDIS_URL.trim(), options };
    if (!env.REDIS_HOST?.trim()) return;
    return {
        options: {
            ...options, host: env.REDIS_HOST.trim(), port: Number.parseInt(env.REDIS_PORT || '6379', 10),
            ...(env.REDIS_USERNAME && { username: env.REDIS_USERNAME }), ...(env.REDIS_PASSWORD && { password: env.REDIS_PASSWORD }),
            ...((env.REDIS_TLS === 'true' || env.REDIS_TLS === '1') && { tls: { rejectUnauthorized: env.REDIS_TLS_REJECT_UNAUTHORIZED !== 'false' } }),
        },
    };
}

/** Run `operation` on one connection that is closed afterwards. */
export async function withFailFastRedis<T>(
    config: FailFastRedisConfig, label: string, operation: (client: Redis) => Promise<T>,
): Promise<T> {
    const client = config.url ? new Redis(config.url, config.options) : new Redis(config.options);
    client.on('error', error => logger.debug({ error: error.message }, `${label} Redis unavailable`));
    try { return await operation(client); }
    finally { client.disconnect(); }
}
