/**
 * Logins the provider rejected, per agent.
 *
 * A stored Claude login with a refresh token looks usable from its file alone,
 * yet the token may have been revoked, or rotated by a run whose write-back
 * was lost. When a run or the Agent Tank usage probe finds the refresh
 * rejected, the failure is recorded here against a fingerprint of the stored
 * login that was used. Status readers compare that fingerprint with the login
 * stored now: a new login (re-login, or a write-back of a rotated token)
 * no longer matches, so the failure lapses on its own. A later run or probe
 * that succeeds clears it.
 *
 * Failures are kept in the instance's Redis so the API sees what a worker
 * recorded; without a configured Redis they live in this process only.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isClaudeLoginExpiredFailure } from '@propr/shared';
import { AGENT_DEFAULTS } from '../../config/modelDefinitions.js';
import { resolveConfigPath } from '../../config/agentConfigPaths.js';
import { failFastRedisConfig, withFailFastRedis } from '../../utils/failFastRedis.js';
import logger from '../../utils/logger.js';
import type { AgentConfig } from '../types.js';

export interface AgentAuthFailure {
    /** Fingerprint of the stored login the provider rejected (see {@link claudeLoginFingerprint}). */
    fingerprint: string;
    /** Epoch ms when the rejection was observed. */
    recordedAt: number;
    /** What observed it: an agent run or the Agent Tank usage probe. */
    source: 'run' | 'probe';
}

/** Where recorded failures live; injectable for tests and embedders. */
export interface AgentAuthFailureStore {
    get(agentId: string): Promise<AgentAuthFailure | undefined>;
    set(agentId: string, failure: AgentAuthFailure, ttlMs: number): Promise<void>;
    clear(agentId: string): Promise<void>;
}

const KEY_PREFIX = 'propr:agent-auth-failure:';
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
    const failures = new Map<string, AgentAuthFailure>();
    return {
        get: async agentId => failures.get(agentId),
        set: async (agentId, failure) => { failures.set(agentId, failure); },
        clear: async agentId => { failures.delete(agentId); },
    };
}

/** The instance's Redis; undefined when none is configured. */
export function redisAgentAuthFailureStore(env: NodeJS.ProcessEnv = process.env): AgentAuthFailureStore | undefined {
    const config = failFastRedisConfig(env);
    if (!config) return undefined;
    return {
        get: agentId => withFailFastRedis(config, LABEL, async client => parseFailure(await client.get(KEY_PREFIX + agentId))),
        set: (agentId, failure, ttlMs) => withFailFastRedis(config, LABEL, async client => {
            await client.set(KEY_PREFIX + agentId, JSON.stringify(failure), 'PX', ttlMs);
        }),
        clear: agentId => withFailFastRedis(config, LABEL, async client => { await client.del(KEY_PREFIX + agentId); }),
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
 * A fingerprint of the stored Claude login in `.credentials.json` content: a
 * hash of its refresh token (its access token when it has none). Undefined
 * when the content holds no OAuth login. Never reveals credential material.
 */
export function claudeLoginFingerprint(content: Buffer | string | undefined | null): string | undefined {
    if (!content || content.length === 0) return undefined;
    try {
        const oauth = JSON.parse(content.toString())?.claudeAiOauth;
        const token = [oauth?.refreshToken, oauth?.accessToken]
            .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
        if (!token) return undefined;
        return createHash('sha256').update('propr-claude-login\0').update(token.trim()).digest('hex').slice(0, 32);
    } catch {
        return undefined;
    }
}

/** The failure recorded for an agent, or undefined (none, or the store is unreachable). Never throws. */
export async function readAgentAuthFailure(agentId: string): Promise<AgentAuthFailure | undefined> {
    try {
        return await failureStore().get(agentId);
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

/** Forget an agent's recorded failure. Never throws. */
export async function clearAgentAuthFailure(agentId: string): Promise<void> {
    try {
        await failureStore().clear(agentId);
    } catch (error) {
        logger.debug({ agentId, error: (error as Error).message }, 'Could not clear the recorded agent auth failure');
    }
}

/**
 * Record that the provider rejected the Claude login stored in
 * `credentialsDir`. Nothing is recorded when that login cannot be read: a
 * failure must always name the login it belongs to. Never throws.
 */
export async function recordClaudeLoginRejected(
    agentId: string, credentialsDir: string, source: AgentAuthFailure['source'], now: number = Date.now(),
): Promise<boolean> {
    let fingerprint: string | undefined;
    try {
        fingerprint = claudeLoginFingerprint(fs.readFileSync(path.join(credentialsDir, CLAUDE_CREDENTIALS_FILE)));
    } catch {
        fingerprint = undefined;
    }
    if (!fingerprint) {
        logger.debug({ agentId, source }, 'Claude login was rejected, but the stored login could not be read to record it');
        return false;
    }
    try {
        await failureStore().set(agentId, { fingerprint, recordedAt: now, source }, FAILURE_TTL_MS);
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
 * Note what a finished Claude run says about its stored login: a run that
 * failed because the OAuth refresh was rejected records the failure; a run
 * that succeeded clears any earlier one. Other failures (rate limits, network
 * errors, timeouts) change nothing. Never throws.
 */
export async function noteClaudeRunAuthOutcome(
    agent: Pick<AgentConfig, 'id' | 'type' | 'configPath'>,
    outcome: { success: boolean; error?: string | null },
): Promise<void> {
    if (agent.type !== 'claude') return;
    try {
        if (outcome.success) {
            await clearAgentAuthFailure(agent.id);
            return;
        }
        // Only the error is read: a failed run's response is the agent's own text,
        // which may quote this message (a review of this very handling, say).
        if (isClaudeLoginExpiredFailure(outcome.error)) {
            await recordClaudeLoginRejected(agent.id, claudeCredentialsDir(agent), 'run');
        }
    } catch (error) {
        logger.debug({ agentId: agent.id, error: (error as Error).message }, 'Could not note the Claude run auth outcome');
    }
}
