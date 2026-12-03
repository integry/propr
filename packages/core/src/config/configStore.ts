import { db } from '../db/connection.js';
import logger from '../utils/logger.js';
import type { Knex } from 'knex';

type ConfigDbClient = Knex | Knex.Transaction;

const CONFIG_CACHE_TTL_MS = 30_000;
const MISSING_CONFIG = Symbol('missing config');
const cachedConfigs = new Map<string, { expiresAt: number; read: Promise<unknown> }>();
const transactionConfigKeys = new WeakMap<Knex.Transaction, Set<string>>();
let cacheEnabled = false;

export function enableConfigReadCache(): void {
    cacheEnabled = true;
}

export function invalidateConfigReadCache(): void {
    cachedConfigs.clear();
}

export interface ConfigReadOptions {
    /** Read persisted state and surface read failures when a mutation depends on it. */
    fresh?: boolean;
}

export async function getConfig<T>(key: string, defaultValue: T, options?: ConfigReadOptions): Promise<T> {
    if (options?.fresh) return getConfigStrict(key, defaultValue);
    if (!cacheEnabled || key === 'summarization_runtime_state' || key === 'agent_runtime_packages') return getConfigWithClient(key, defaultValue, db);
    let entry = cachedConfigs.get(key);
    if (!entry || entry.expiresAt <= Date.now()) {
        const read = getConfigWithClient<unknown>(key, MISSING_CONFIG, db, true);
        entry = { expiresAt: Date.now() + CONFIG_CACHE_TTL_MS, read };
        cachedConfigs.set(key, entry);
    }
    try {
        const value = await entry.read;
        return value === MISSING_CONFIG ? defaultValue : structuredClone(value) as T;
    } catch {
        if (cachedConfigs.get(key) === entry) cachedConfigs.delete(key);
        return defaultValue;
    }
}

/** Launch security policy must not fall back after a failed read or parse. */
export async function getConfigStrict<T>(key: string, defaultValue: T): Promise<T> {
    return getConfigWithClient(key, defaultValue, db, true);
}

export async function getConfigWithClient<T>(key: string, defaultValue: T, client: ConfigDbClient, strict = false): Promise<T> {
    try {
        const result = await client('system_configs').where({ key }).first();
        if (result && result.value !== undefined && result.value !== null) {
            if (typeof result.value !== 'string') return result.value;
            try {
                return JSON.parse(result.value);
            } catch (error) {
                const err = error as Error;
                logger.error({ error: err.message, key }, 'Failed to parse config from DB');
                if (strict || key === 'summarization_runtime_state') throw error;
                return defaultValue;
            }
        }
        return defaultValue;
    } catch (error) {
        const err = error as Error;
        logger.error({ error: err.message, key }, 'Failed to load config from DB');
        if (strict || key === 'summarization_runtime_state') throw error;
        return defaultValue;
    }
}

function invalidateConfigAfterCommit(transaction: Knex.Transaction, key: string): void {
    let keys = transactionConfigKeys.get(transaction);
    if (!keys) {
        const pendingKeys = new Set<string>();
        transactionConfigKeys.set(transaction, pendingKeys);
        const commit = transaction.commit.bind(transaction);
        transaction.commit = value => {
            if (!transaction.isCompleted()) {
                // Knex can fulfill executionPromise on a plain rollback and
                // can report a failed COMMIT only through executionPromise.
                void transaction.executionPromise.then(() => {
                    for (const pendingKey of pendingKeys) {
                        if (transaction.parentTransaction) {
                            // Releasing a savepoint leaves the write subject to the outer transaction.
                            invalidateConfigAfterCommit(transaction.parentTransaction, pendingKey);
                        } else {
                            cachedConfigs.delete(pendingKey);
                        }
                    }
                }, () => {});
            }
            return commit(value);
        };
        keys = pendingKeys;
    }
    keys.add(key);
}

/**
 * Helper to save a config value to DB.
 * Exported for reuse by sibling config modules.
 */
export async function saveConfig<T>(key: string, value: T, client: ConfigDbClient = db): Promise<boolean> {
    try {
        const jsonValue = JSON.stringify(value);
        const now = () => client.fn?.now?.() ?? new Date();
        await client('system_configs')
            .insert({
                key,
                value: jsonValue,
                updated_at: now(),
                created_at: now()
            })
            .onConflict('key')
            .merge({
                value: jsonValue,
                updated_at: now()
            });
        if (client.isTransaction) {
            invalidateConfigAfterCommit(client as Knex.Transaction, key);
        } else if (client === db) {
            cachedConfigs.delete(key);
        }
        return true;
    } catch (error) {
        const err = error as Error;
        logger.error({ error: err.message, key }, 'Failed to save config to DB');
        throw error;
    }
}
