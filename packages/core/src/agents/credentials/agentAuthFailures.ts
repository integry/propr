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
 * Outcomes are kept per agent and per login, so recording the rejection of
 * one login never replaces the rejection of another: a run's delayed write
 * for an older login cannot erase the rejection a later run recorded for the
 * login stored now. For each login the store keeps the latest rejection and
 * the latest success, each with the time it was observed, and only a
 * rejection observed after the latest success is in force. So a run's delayed
 * failure write cannot undo a success observed after it, nor a delayed
 * success undo a later failure, whatever order the writes land in.
 * Observation times come from the clocks of the processes that saw them;
 * the order of two outcomes observed within clock skew of each other on
 * different hosts is that skew's to decide.
 *
 * They live in the instance's Redis so the API sees what a worker recorded;
 * without a configured Redis they live in this process only.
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
    /** Epoch ms when the rejection was observed (when the run or probe that saw it finished). */
    recordedAt: number;
    /** What observed it: an agent run or the Agent Tank usage probe. */
    source: 'run' | 'probe';
}

/**
 * Where login outcomes live, keyed by agent and login fingerprint;
 * injectable for tests and embedders. Writes must not depend on the order
 * they land in: each keeps the later of the stored and the written time.
 */
export interface AgentAuthFailureStore {
    /**
     * The failure in force for the agent's login `fingerprint`: its latest
     * rejection, unless that login succeeded at or after it.
     */
    get(agentId: string, fingerprint: string): Promise<AgentAuthFailure | undefined>;
    /**
     * Record `failure` for the login `failure.fingerprint`; outcomes of the
     * agent's other logins stay. Whether a failure is in force for that login
     * afterwards: not when it is known to have succeeded at or after
     * `failure.recordedAt`.
     */
    set(agentId: string, failure: AgentAuthFailure, ttlMs: number): Promise<boolean>;
    /** Forget every outcome recorded for the agent. */
    clear(agentId: string): Promise<void>;
    /**
     * Record that the agent's login `fingerprint` succeeded at `succeededAt`:
     * a rejection of it observed before then is no longer in force, even one
     * whose write lands later; one observed after it still is. Other logins'
     * failures stay. Whether a failure in force was lifted.
     */
    clearLogin(agentId: string, fingerprint: string, succeededAt: number, ttlMs: number): Promise<boolean>;
}

/**
 * One sorted set per agent: a member per login and outcome, scored by the
 * latest time that outcome was observed. `ZADD GT` keeps the later time
 * whatever order writes land in, so no write needs to read first.
 */
const KEY_PREFIX = 'propr:agent-auth-outcomes:';
/** A rejected login stays rejected; the bound only keeps abandoned agents from leaving keys behind. */
const FAILURE_TTL_MS = 30 * 24 * 60 * 60_000;
const CLAUDE_CREDENTIALS_FILE = '.credentials.json';
const LABEL = 'Agent auth failure';

/** What the store knows of one login: when it was last rejected (by what), and last succeeded. */
interface LoginOutcomes {
    rejectedAt: Partial<Record<AgentAuthFailure['source'], number>>;
    succeededAt?: number;
}

const FAILURE_SOURCES: ReadonlyArray<AgentAuthFailure['source']> = ['run', 'probe'];
const laterOf = (stored: number | undefined, at: number) => stored === undefined ? at : Math.max(stored, at);

/** The failure in force: the latest rejection, unless the login succeeded at or after it. */
function failureInForce(fingerprint: string, outcomes: LoginOutcomes | undefined): AgentAuthFailure | undefined {
    let failure: AgentAuthFailure | undefined;
    for (const source of FAILURE_SOURCES) {
        const at = outcomes?.rejectedAt[source];
        if (at !== undefined && (!failure || at > failure.recordedAt)) failure = { fingerprint, recordedAt: at, source };
    }
    const succeededAt = outcomes?.succeededAt;
    return failure && (succeededAt === undefined || failure.recordedAt > succeededAt) ? failure : undefined;
}

/** Keeps outcomes in this process; used when no Redis is configured. */
export function memoryAgentAuthFailureStore(): AgentAuthFailureStore {
    const outcomes = new Map<string, Map<string, LoginOutcomes>>();
    const login = (agentId: string, fingerprint: string): LoginOutcomes => {
        const logins = outcomes.get(agentId) ?? new Map<string, LoginOutcomes>();
        outcomes.set(agentId, logins);
        const entry = logins.get(fingerprint) ?? { rejectedAt: {} };
        logins.set(fingerprint, entry);
        return entry;
    };
    return {
        get: async (agentId, fingerprint) => failureInForce(fingerprint, outcomes.get(agentId)?.get(fingerprint)),
        set: async (agentId, failure) => {
            const entry = login(agentId, failure.fingerprint);
            entry.rejectedAt[failure.source] = laterOf(entry.rejectedAt[failure.source], failure.recordedAt);
            return failureInForce(failure.fingerprint, entry) !== undefined;
        },
        clear: async agentId => { outcomes.delete(agentId); },
        clearLogin: async (agentId, fingerprint, succeededAt) => {
            const entry = login(agentId, fingerprint);
            const before = failureInForce(fingerprint, entry);
            entry.succeededAt = laterOf(entry.succeededAt, succeededAt);
            return before !== undefined && failureInForce(fingerprint, entry) === undefined;
        },
    };
}

const rejectedMember = (fingerprint: string, source: AgentAuthFailure['source']) => `rejected:${source}:${fingerprint}`;
const succeededMember = (fingerprint: string) => `succeeded:${fingerprint}`;
/** The members `ZMSCORE` reads for a login, in the order {@link toOutcomes} expects. */
const loginMembers = (fingerprint: string) => [...FAILURE_SOURCES.map(source => rejectedMember(fingerprint, source)), succeededMember(fingerprint)];

function score(value: unknown): number | undefined {
    if (value === null || value === undefined) return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
}

function toOutcomes(scores: unknown): LoginOutcomes {
    const values = Array.isArray(scores) ? scores.map(score) : [];
    const rejectedAt: LoginOutcomes['rejectedAt'] = {};
    FAILURE_SOURCES.forEach((source, index) => { if (values[index] !== undefined) rejectedAt[source] = values[index]; });
    return { rejectedAt, succeededAt: values[FAILURE_SOURCES.length] };
}

/** The reply of one command of a MULTI/EXEC, which fails as a whole if any command did. */
function execReply(results: [Error | null, unknown][] | null, index: number): unknown {
    const entry = results?.[index];
    if (!entry) throw new Error('Redis transaction was discarded');
    if (entry[0]) throw entry[0];
    return entry[1];
}

/** The instance's Redis; undefined when none is configured. */
export function redisAgentAuthFailureStore(env: NodeJS.ProcessEnv = process.env): AgentAuthFailureStore | undefined {
    const config = failFastRedisConfig(env);
    if (!config) return undefined;
    /**
     * Raise `member`'s time to `at` (never lower it), drop outcomes past the
     * bound, and read the login's outcomes before and after, all in one
     * transaction. Each login and outcome has its own member, so writes for
     * different logins never touch one another.
     */
    const write = (agentId: string, fingerprint: string, { member, at }: { member: string; at: number }, ttlMs: number) =>
        withFailFastRedis(config, LABEL, async client => {
            const key = KEY_PREFIX + agentId;
            const members = loginMembers(fingerprint);
            const results = await client.multi()
                .zmscore(key, ...members)
                .zadd(key, 'GT', at, member)
                .zremrangebyscore(key, '-inf', `(${Date.now() - ttlMs}`)
                .pexpire(key, ttlMs)
                .zmscore(key, ...members)
                .exec();
            return {
                before: failureInForce(fingerprint, toOutcomes(execReply(results, 0))),
                after: failureInForce(fingerprint, toOutcomes(execReply(results, 4))),
            };
        });
    return {
        get: (agentId, fingerprint) => withFailFastRedis(config, LABEL, async client =>
            failureInForce(fingerprint, toOutcomes(await client.zmscore(KEY_PREFIX + agentId, ...loginMembers(fingerprint))))),
        set: async (agentId, failure, ttlMs) =>
            (await write(agentId, failure.fingerprint, {
                member: rejectedMember(failure.fingerprint, failure.source), at: failure.recordedAt,
            }, ttlMs)).after !== undefined,
        clear: agentId => withFailFastRedis(config, LABEL, async client => { await client.del(KEY_PREFIX + agentId); }),
        clearLogin: async (agentId, fingerprint, succeededAt, ttlMs) => {
            const { before, after } = await write(agentId, fingerprint, { member: succeededMember(fingerprint), at: succeededAt }, ttlMs);
            return before !== undefined && after === undefined;
        },
    };
}

let store: AgentAuthFailureStore | undefined;

function failureStore(): AgentAuthFailureStore {
    store ??= redisAgentAuthFailureStore() ?? memoryAgentAuthFailureStore();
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

/** The fingerprint of the Claude login stored in `credentialsDir` now; undefined when none is readable. */
export function storedClaudeLogin(credentialsDir: string): string | undefined {
    try {
        return claudeLoginFingerprint(fs.readFileSync(path.join(credentialsDir, CLAUDE_CREDENTIALS_FILE)));
    } catch {
        return undefined;
    }
}

/**
 * Record that the provider rejected `login`, the fingerprint of the Claude
 * login a run or probe (`source`) used from `credentialsDir`, as observed at
 * `observedAt` (now by default). Nothing is recorded when that login is unknown, or when the
 * store no longer holds it: a re-login or a write-back has already replaced
 * it, and the failure says nothing of the login stored now. A success of the
 * same login observed at or after `observedAt` outweighs it, even one noted
 * before this write lands. Whether the failure is in force. Never throws.
 */
export async function recordClaudeLoginRejected(
    agentId: string, credentialsDir: string,
    { source, login, observedAt = Date.now() }: { source: AgentAuthFailure['source']; login: string | undefined; observedAt?: number },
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
        if (!await failureStore().set(agentId, { fingerprint, recordedAt: observedAt, source }, FAILURE_TTL_MS)) {
            logger.debug({ agentId, source }, 'Claude rejected a login that has succeeded since; not reporting it expired');
            return false;
        }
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
 * Note that `login`, the fingerprint of a login a run or probe used, worked at
 * `succeededAt`: a failure recorded for it and observed before then is
 * forgotten, including one whose write is still on its way. A failure of
 * another login (one stored, and rejected, while that run or probe was in
 * flight) stays, as does one of this login observed after `succeededAt`.
 * Nothing is noted for an unknown login. Whether a failure in force was
 * lifted. Never throws.
 */
export async function clearClaudeLoginRejected(
    agentId: string, login: string | undefined, succeededAt: number = Date.now(),
): Promise<boolean> {
    if (!login) return false;
    try {
        return await failureStore().clearLogin(agentId, login, succeededAt, FAILURE_TTL_MS);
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
    // When the run's outcome was observed, taken before any await: it orders
    // this outcome against the login's others, whenever its write lands.
    const observedAt = Date.now();
    try {
        if (outcome.success) {
            await clearClaudeLoginRejected(agent.id, login, observedAt);
            return;
        }
        // Only the error is read: a failed run's response is the agent's own text,
        // which may quote this message (a review of this very handling, say).
        if (isClaudeLoginExpiredFailure(outcome.error)) {
            await recordClaudeLoginRejected(agent.id, claudeCredentialsDir(agent), { source: 'run', login, observedAt });
        }
    } catch (error) {
        logger.debug({ agentId: agent.id, error: (error as Error).message }, 'Could not note the Claude run auth outcome');
    }
}
