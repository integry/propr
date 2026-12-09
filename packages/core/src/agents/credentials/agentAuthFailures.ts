/**
 * Logins the provider rejected, per agent.
 *
 * A stored Claude login with a refresh token looks usable from its file alone,
 * yet the token may have been revoked, or rotated by a run whose write-back
 * was lost. When a run or the Agent Tank usage probe finds the refresh
 * rejected, the failure is recorded here against a fingerprint of the login
 * that run or probe actually used (see `claudeRunLogin.ts`), and only while
 * the store still holds that login. Status readers compare that fingerprint with the login
 * stored now: a new login (re-login, or a write-back of a rotated token)
 * no longer matches, so the failure lapses on its own. A later run or probe
 * that succeeds with that same login clears it.
 *
 * Failures are kept per agent and per login, so recording the rejection of
 * one login never replaces the rejection of another: a run's delayed write
 * for an older login cannot erase the rejection a later run recorded for the
 * login stored now. They live in the instance's Redis so the API sees what a
 * worker recorded; without a configured Redis they live in this process only.
 */

import fs from 'node:fs';
import path from 'node:path';
import { isClaudeLoginExpiredFailure } from '@propr/shared';
import { AGENT_DEFAULTS } from '../../config/modelDefinitions.js';
import { resolveConfigPath } from '../../config/agentConfigPaths.js';
import { failFastRedisConfig, withFailFastRedis } from '../../utils/failFastRedis.js';
import logger from '../../utils/logger.js';
import type { AgentConfig } from '../types.js';
import { claudeLoginFingerprint, trackStagedClaudeLogins } from './claudeRunLogin.js';

export { claudeLoginFingerprint };

export interface AgentAuthFailure {
    /** Fingerprint of the stored login the provider rejected (see {@link claudeLoginFingerprint}). */
    fingerprint: string;
    /** Epoch ms when the rejection was observed. */
    recordedAt: number;
    /** What observed it: an agent run or the Agent Tank usage probe. */
    source: 'run' | 'probe';
}

/**
 * Where recorded failures live, keyed by agent and login fingerprint;
 * injectable for tests and embedders.
 */
export interface AgentAuthFailureStore {
    /** The failure recorded for the agent's login `fingerprint`. */
    get(agentId: string, fingerprint: string): Promise<AgentAuthFailure | undefined>;
    /** Record `failure` for the login `failure.fingerprint`; failures of the agent's other logins stay. */
    set(agentId: string, failure: AgentAuthFailure, ttlMs: number): Promise<void>;
    /** Forget every failure recorded for the agent. */
    clear(agentId: string): Promise<void>;
    /**
     * Forget the agent's failure recorded for `fingerprint` only: a failure
     * recorded for another login stays. Whether one was forgotten.
     */
    clearLogin(agentId: string, fingerprint: string): Promise<boolean>;
}

/** One hash per agent, a field per rejected login fingerprint. */
const KEY_PREFIX = 'propr:agent-auth-failures:';
/** A rejected login stays rejected; the bound only keeps abandoned agents from leaving keys behind. */
const FAILURE_TTL_MS = 30 * 24 * 60 * 60_000;
const CLAUDE_CREDENTIALS_FILE = '.credentials.json';
const LABEL = 'Agent auth failure';

function parseFailure(raw: string | null | undefined): AgentAuthFailure | undefined {
    if (!raw) return undefined;
    try {
        const value = JSON.parse(raw) as Partial<AgentAuthFailure> | null;
        if (!value || typeof value.fingerprint !== 'string' || !value.fingerprint) return undefined;
        return {
            fingerprint: value.fingerprint,
            recordedAt: typeof value.recordedAt === 'number' ? value.recordedAt : 0,
            source: value.source === 'probe' ? 'probe' : 'run',
        };
    } catch {
        return undefined;
    }
}

function memoryStore(): AgentAuthFailureStore {
    const failures = new Map<string, Map<string, AgentAuthFailure>>();
    return {
        get: async (agentId, fingerprint) => failures.get(agentId)?.get(fingerprint),
        set: async (agentId, failure) => {
            const logins = failures.get(agentId) ?? new Map<string, AgentAuthFailure>();
            logins.set(failure.fingerprint, failure);
            failures.set(agentId, logins);
        },
        clear: async agentId => { failures.delete(agentId); },
        clearLogin: async (agentId, fingerprint) => failures.get(agentId)?.delete(fingerprint) ?? false,
    };
}

/** The instance's Redis; undefined when none is configured. */
export function redisAgentAuthFailureStore(env: NodeJS.ProcessEnv = process.env): AgentAuthFailureStore | undefined {
    const config = failFastRedisConfig(env);
    if (!config) return undefined;
    return {
        get: (agentId, fingerprint) => withFailFastRedis(config, LABEL, async client => {
            const failure = parseFailure(await client.hget(KEY_PREFIX + agentId, fingerprint));
            return failure?.fingerprint === fingerprint ? failure : undefined;
        }),
        // Each login has its own field, so writes for different logins never
        // replace one another, whatever order their connections complete in.
        set: (agentId, failure, ttlMs) => withFailFastRedis(config, LABEL, async client => {
            const key = KEY_PREFIX + agentId;
            await client.multi().hset(key, failure.fingerprint, JSON.stringify(failure)).pexpire(key, ttlMs).exec();
        }),
        clear: agentId => withFailFastRedis(config, LABEL, async client => { await client.del(KEY_PREFIX + agentId); }),
        clearLogin: (agentId, fingerprint) => withFailFastRedis(config, LABEL, async client =>
            (await client.hdel(KEY_PREFIX + agentId, fingerprint)) > 0),
    };
}

let store: AgentAuthFailureStore | undefined;

function failureStore(): AgentAuthFailureStore {
    store ??= redisAgentAuthFailureStore() ?? memoryStore();
    return store;
}

/** Test and embedding hook: the store to use; `undefined` restores the default. */
export function setAgentAuthFailureStore(next: AgentAuthFailureStore | undefined): void {
    store = next;
}

/**
 * The failure recorded for the agent's login `fingerprint`, or undefined
 * (none, no login, or the store is unreachable). Never throws.
 */
export async function readAgentAuthFailure(agentId: string, fingerprint: string | undefined): Promise<AgentAuthFailure | undefined> {
    if (!fingerprint) return undefined;
    try {
        return await failureStore().get(agentId, fingerprint);
    } catch (error) {
        logger.debug({ agentId, error: (error as Error).message }, 'Could not read the recorded agent auth failure');
        return undefined;
    }
}

/**
 * Whether the provider rejected the login stored now (`content` is the
 * current `.credentials.json`). A failure recorded for another login is not.
 */
export function storedLoginRejected(failure: AgentAuthFailure | undefined, content: Buffer | string | undefined | null): boolean {
    if (!failure) return false;
    const current = claudeLoginFingerprint(content);
    return current !== undefined && current === failure.fingerprint;
}

/** Forget every failure recorded for an agent. Never throws. */
export async function clearAgentAuthFailure(agentId: string): Promise<void> {
    try {
        await failureStore().clear(agentId);
    } catch (error) {
        logger.debug({ agentId, error: (error as Error).message }, 'Could not clear the recorded agent auth failure');
    }
}

function storedClaudeLogin(credentialsDir: string): string | undefined {
    try {
        return claudeLoginFingerprint(fs.readFileSync(path.join(credentialsDir, CLAUDE_CREDENTIALS_FILE)));
    } catch {
        return undefined;
    }
}

/**
 * Record that the provider rejected `login`, the fingerprint of the Claude
 * login a run or probe used from `credentialsDir`. Nothing is recorded when
 * that login is unknown, or when the store no longer holds it: a re-login or
 * a write-back has already replaced it, and the failure says nothing of the
 * login stored now. Never throws.
 */
export async function recordClaudeLoginRejected(
    agentId: string, credentialsDir: string, source: AgentAuthFailure['source'], login: string | undefined,
): Promise<boolean> {
    if (!login) {
        logger.debug({ agentId, source }, 'Claude login was rejected, but the login it used is unknown; not recording it');
        return false;
    }
    const fingerprint = storedClaudeLogin(credentialsDir);
    if (fingerprint !== login) {
        logger.debug({ agentId, source }, 'Claude rejected a login the store no longer holds; not recording it');
        return false;
    }
    try {
        await failureStore().set(agentId, { fingerprint, recordedAt: Date.now(), source }, FAILURE_TTL_MS);
        logger.warn({ agentId, source }, 'Claude rejected the stored login; it is reported as expired until the agent logs in again');
        return true;
    } catch (error) {
        logger.debug({ agentId, error: (error as Error).message }, 'Could not record the agent auth failure');
        return false;
    }
}

/** The directory a Claude agent's runs read their login from on this instance. */
export function claudeCredentialsDir(agent: Pick<AgentConfig, 'configPath'>): string {
    return resolveConfigPath(agent.configPath || AGENT_DEFAULTS.claude.configPath);
}

/**
 * Run a Claude agent's `fn` and report the login it used: the fingerprint of
 * the `.credentials.json` the credential broker staged for it, or, when the
 * run mounts the store directly, of the stored login when it started.
 * Undefined for another agent type, or when no login was used. Never throws
 * on its own account.
 */
export async function withClaudeRunLogin<T>(
    agent: Pick<AgentConfig, 'type' | 'configPath'>, fn: () => Promise<T>,
): Promise<{ result: T; login: string | undefined }> {
    if (agent.type !== 'claude') return { result: await fn(), login: undefined };
    const dir = path.resolve(claudeCredentialsDir(agent));
    const { result, logins } = await trackStagedClaudeLogins(new Map([[dir, storedClaudeLogin(dir)]]), fn);
    return { result, login: logins.get(dir) };
}

/**
 * Forget an agent's recorded failure only if it was recorded for `login`, the
 * fingerprint of a login a run or probe just used successfully. A failure of
 * another login (one stored, and rejected, while that run or probe was in
 * flight) stays. Nothing is cleared for an unknown login. Never throws.
 */
export async function clearClaudeLoginRejected(agentId: string, login: string | undefined): Promise<boolean> {
    if (!login) return false;
    try {
        return await failureStore().clearLogin(agentId, login);
    } catch (error) {
        logger.debug({ agentId, error: (error as Error).message }, 'Could not clear the recorded agent auth failure');
        return false;
    }
}

/**
 * Note what a finished Claude run says about its stored login: a run that
 * failed because the OAuth refresh was rejected records the failure against
 * `login`, the login it used (see {@link withClaudeRunLogin}), while the
 * store still holds it; a run that succeeded clears a failure recorded for
 * that same login, never one recorded since for another login. Other
 * failures (rate limits, network errors, timeouts) change nothing. Never throws.
 */
export async function noteClaudeRunAuthOutcome(
    agent: Pick<AgentConfig, 'id' | 'type' | 'configPath'>,
    outcome: { success: boolean; error?: string | null },
    login: string | undefined,
): Promise<void> {
    if (agent.type !== 'claude') return;
    try {
        if (outcome.success) {
            await clearClaudeLoginRejected(agent.id, login);
            return;
        }
        // Only the error is read: a failed run's response is the agent's own text,
        // which may quote this message (a review of this very handling, say).
        if (isClaudeLoginExpiredFailure(outcome.error)) {
            await recordClaudeLoginRejected(agent.id, claudeCredentialsDir(agent), 'run', login);
        }
    } catch (error) {
        logger.debug({ agentId: agent.id, error: (error as Error).message }, 'Could not note the Claude run auth outcome');
    }
}
