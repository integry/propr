import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import logger from '../utils/logger.js';
import { checkAbortSignal, plannerAbortSignalKeyForTask } from '../claude/docker/dockerAbortController.js';
import { ExecutionAbortedError, getExecutionAbortError } from '../claude/docker/dockerExecutionOwnership.js';
import { agentRunAliasCeiling } from './agentRunAliasLimits.js';
import { resolveAgentRunAdmission, type AdmissionConfig } from './agentRunAdmissionConfig.js';
import { aliasCapacityWait, isAgentCapacityError, wakeAgentCapacityWaiters } from './agentCapacity.js';
import { ADMISSION_SCRIPT as SCRIPT } from './agentRunAdmissionScript.js';
import { admissionConfigurationIdentity } from './agentRunAdmissionConfigState.js';
import { agentAdmissionDetailsKey, agentAdmissionKeys, agentAdmissionMetrics, agentAdmissionRunnerUsageKey, agentAdmissionRunnersKey } from './agentRunAdmissionLedger.js';
import { admissionDetailWriter, admissionWaitTracker, type AgentAdmissionWaitReason } from './agentRunAdmissionWait.js';
import type { AgentExecutionHold } from './agentRunAdmissionHold.js';
import { acquireReply, admissionCandidates, eligibleAdmissionCandidates, readCandidateIdentities, type AdmissionCandidate } from './agentRunAdmissionCandidates.js';
import { admissionRunnerLimit, type AdmissionRunnerRef } from './agentRunAdmissionRunnerLimit.js';
import {
    AGENT_ADMISSION_MAX_NESTING_DEPTH, AgentAdmissionNestingError, DEFAULT_AGENT_RUN_NESTED_LIMIT,
    currentAgentAdmissionNesting, type AgentAdmissionNesting,
} from './agentRunNesting.js';

export { resolveAgentRunAdmission, type AdmissionConfig } from './agentRunAdmissionConfig.js';

export interface AdmissionRedis {
    get(key: string): Promise<string | null>;
    eval(script: string, keys: number, ...args: (string | number)[]): Promise<unknown>;
    hgetall(key: string): Promise<Record<string, string>>;
    zadd(key: string, score: number, member: string): Promise<unknown>;
    zrem(key: string, member: string): Promise<unknown>;
    zremrangebyscore(key: string, min: string, max: number): Promise<unknown>;
    zcard(key: string): Promise<number>;
    zrangebyscore(key: string, min: string | number, max: string | number): Promise<string[]>;
}

/**
 * What the ledger needs from the runner an execution runs on, whatever its
 * kind: Docker, Sprites, Fly Machines. Recovery reaches an execution only
 * through its own runner's hooks, never through Docker directly.
 */
export interface AdmissionRunnerHooks {
    /** Fenced per runner (a Docker daemon ID, a provider account): it must not change while holders on the runner remain. */
    identity(): Promise<string>;
    /** Refuses the runner's first registration in a ledger while executions of this instance survive on it. */
    assertEmpty(instance: string, runner: string): Promise<void>;
    /** Removes one execution by its handle and resolves only once the runner confirms it is gone; absence counts as gone. */
    remove(handle: string): Promise<void>;
}

export type { AdmissionRunnerRef } from './agentRunAdmissionRunnerLimit.js';
/** The runner every launch that names none is charged to. */
export const DEFAULT_ADMISSION_RUNNER: AdmissionRunnerRef = Object.freeze({ id: 'docker' });

/** Looks up another runner's hooks, for recovering and fencing executions that run there. */
export type AdmissionRunnerResolver = (runner: string) => AdmissionRunnerHooks | undefined | Promise<AdmissionRunnerHooks | undefined>;

export interface AdmissionDocker {
    daemon(): Promise<string>;
    assertEmpty(instance: string, runner?: string): Promise<void>;
    create(args: string[], env?: Record<string, string>, cwd?: string): Promise<string>;
    remove(id: string): Promise<void>;
}
export { admissionDocker, dockerAdmissionHooks } from './agentRunAdmissionDocker.js';
export { prepareAdmittedAgent, spawnAdmittedAgent, type AgentAdmissionIdentity, type SpawnedAgentLaunch } from './agentRunAdmissionContainer.js';
export {
    agentAdmissionAliasHolders, agentAdmissionDetailsKey, agentAdmissionKeys, agentAdmissionMetrics, agentAdmissionNestedHolders,
    agentAdmissionRunnerHolders, agentAdmissionRunnerUsageKey, agentAdmissionRunnersKey, type AgentAdmissionNestedHolder, type AgentAdmissionRunnerCounts,
} from './agentRunAdmissionLedger.js';

/** Launches that have no registered direct agent and are deliberately
 * charged to the global limit only. Listed in the architecture doc. */
export type AgentAdmissionExemption = 'legacy-claude-analysis';

export type { AgentAdmissionWaitReason } from './agentRunAdmissionWait.js';
export type { AgentExecutionHold, PlacedAgentAdmission } from './agentRunAdmissionHold.js';
export { eligibleAdmissionCandidates, type AdmissionCandidate } from './agentRunAdmissionCandidates.js';
export { placedAgentAdmission } from './agentRunAdmissionHold.js';

export class AgentAdmissionIdentityError extends Error {
    constructor() {
        super('Agent admission cannot identify the direct agent for this launch; PROPR_AGENT_RUN_ALIAS_LIMITS requires every admitted launch to carry its agent alias');
        this.name = 'AgentAdmissionIdentityError';
    }
}

/** The alias charged for a launch ('' = global limit only) and its ceiling. */
export function resolveAdmissionAlias(config: AdmissionConfig, identity: { agentAlias?: string; exemption?: AgentAdmissionExemption }): { alias: string; ceiling: string; log: Record<string, string | number | null> } {
    const alias = identity.agentAlias?.trim() ?? '';
    if (!alias && !identity.exemption && config.aliasLimits) throw new AgentAdmissionIdentityError();
    const ceiling = agentRunAliasCeiling(config.aliasLimits, alias);
    // Every admission log line names the alias it is charged to (null: global limit only).
    const log = { agentAlias: alias || null, ...(ceiling === undefined ? {} : { aliasLimit: ceiling }) };
    return { alias, ceiling: ceiling === undefined ? '' : String(ceiling), log };
}

export interface AdmissionOptions {
    /** Resolve time-sensitive arguments synchronously at the physical create boundary. */
    createArgs?: () => string[] | Promise<string[]>;
    signal?: AbortSignal;
    taskId?: string;
    /** Alias of the direct agent that runs (never a synthetic alias). */
    agentAlias?: string;
    /** A documented launch without a registered agent: global limit only. */
    exemption?: AgentAdmissionExemption;
    /** The runner the execution runs on; recorded on the holder. Defaults to the built-in `docker` runner. */
    runner?: AdmissionRunnerRef;
    /** Hooks of other runners, for recovering and fencing their executions. Defaults to the runtime registry. */
    runners?: AdmissionRunnerResolver;
    /** Observes each change of the reason an acquire is still waiting. */
    onWaiting?: (reason: AgentAdmissionWaitReason) => void;
    /**
     * A queue job that can defer: an alias-ceiling wait longer than this throws
     * AgentCapacityError instead of holding the worker. Defaults to the job's
     * capacity context (`runWithAgentCapacityContext`); unset keeps waiting.
     */
    capacityRaceWaitMs?: number;
    /** The abort reason that means the caller's own timeout expired (not a cancellation). */
    timeoutReason?: unknown;
    /** Pause only a review analysis deadline during an authoritative alias wait. */
    setAliasWaiting?: (waiting: boolean) => void;
    extraEnvVars?: Record<string, string>;
    cwd?: string;
    /** Infrastructure injection for real Redis tests; never sourced from request data. */
    client?: AdmissionRedis;
    docker?: AdmissionDocker;
    config?: AdmissionConfig;
    leaseMs?: number;
    pollMs?: number;
    /** Parent link for a nested execution. Defaults to the async context (`runWithAgentAdmissionParent`). */
    nesting?: AgentAdmissionNesting;
    /** Id of the runner executing this launch, recorded on the holder so revoking that runner fences it.
     * Shorthand for `runner: { id }` (no runner limit); ignored when `runner` is given. */
    runnerId?: string;
    /** A holder placement already took on this runner: the container is created under it, with no second acquire. */
    hold?: AgentExecutionHold;
}

export interface AdmittedAgent {
    args: string[];
    environment: NodeJS.ProcessEnv;
    id: string;
    signal: AbortSignal;
    finish(): Promise<void>;
}

/** Options of a runtime-neutral admission (`admitAgentExecution`). */
export interface AgentExecutionAdmissionOptions extends Omit<AdmissionOptions, 'createArgs' | 'docker' | 'extraEnvVars' | 'cwd' | 'runner' | 'runnerId'> {
    runner: AdmissionRunnerRef;
    hooks: AdmissionRunnerHooks;
    /**
     * Who confirms that this holder's own execution is gone before its capacity is released:
     * `runner` (default) calls `hooks.remove(handle)` on finish, lease loss and cleanup, as the
     * Docker boundary does; `caller` means the caller calls `finish()` only after its runner
     * confirmed the execution gone (the run handle settled and released), and lease loss only
     * aborts `signal`, which the caller's run observes.
     */
    ownRemoval?: 'runner' | 'caller';
    /**
     * Runners the execution may run on, in order of preference (placement over
     * an agent's runner list). The acquire admits on the first candidate whose
     * runner limit has room, in one atomic step; `runner`, `hooks` and
     * `ownRemoval` are then the admitting candidate's. Absent: `runner` alone.
     */
    candidates?: readonly AdmissionCandidate[];
    /**
     * With candidates: how long a waiting execution waits on the preferred
     * runner before the next candidate may admit it, and so on down the list.
     * The first attempt tries every candidate; 0 keeps every candidate eligible.
     */
    spillAfterMs?: number;
}

/** A capacity refusal is reported as itself; anything else as the cancellation that caused it, if any. @internal */
export function admissionFailure(error: unknown, signal: AbortSignal): unknown {
    return isAgentCapacityError(error) ? error : getExecutionAbortError(signal) ?? error;
}

/** @internal */
export function checkAdmissionAbort(signal: AbortSignal): void {
    const error = getExecutionAbortError(signal);
    if (error) throw error;
}

export function createAdmissionClient(): Redis {
    const client = new Redis({
        host: process.env.REDIS_HOST || 'redis', port: Number(process.env.REDIS_PORT || 6379),
        connectTimeout: 5000, commandTimeout: 5000, maxRetriesPerRequest: 1,
        retryStrategy: () => null,
    });
    client.on('error', error => logger.error({ error: error.message }, 'Agent admission Redis unavailable'));
    return client;
}

/** The nesting arguments of the admission script, and their log fields (scope kinds only: a goal nonce is never logged). */
function admissionNesting(options: Pick<AdmissionOptions, 'nesting'>, config: AdmissionConfig) {
    const nesting: AgentAdmissionNesting = options.nesting ?? currentAgentAdmissionNesting() ?? {};
    const nestedLimit = config.nestedLimit ?? DEFAULT_AGENT_RUN_NESTED_LIMIT;
    const kind = (scope: string | undefined) => scope?.split(':')[0];
    const log = Object.fromEntries(Object.entries({ parentScope: kind(nesting.parent), registersScope: kind(nesting.register) }).filter(([, value]) => value));
    return { args: [nesting.parent ?? '', nesting.register ?? '', String(AGENT_ADMISSION_MAX_NESTING_DEPTH), String(nestedLimit)], log, nestedLimit };
}

/** 'top', 'nested' or 'runner-shared' (nested under its parent's slot on the same runner) for an admitting reply; throws beyond the nesting bounds. */
function admittedReply(result: unknown, nestedLimit: number): 'top' | 'nested' | 'runner-shared' | null {
    if (result === 5) throw new AgentAdmissionNestingError('depth', AGENT_ADMISSION_MAX_NESTING_DEPTH);
    if (result === 7) throw new AgentAdmissionNestingError('alias');
    if (result === 9) throw new AgentAdmissionNestingError('runner');
    if (result === 6) throw new AgentAdmissionNestingError('count', nestedLimit);
    return result === 1 ? 'top' : result === 4 ? 'nested' : result === 10 ? 'runner-shared' : null;
}
const ADMITTED_MESSAGES: Record<string, string> = { true: 'Physical agent admitted as nested under its parent', false: 'Physical agent admitted' };

/** The runtime registry's hooks for `runner`; loaded lazily (the registry imports the Docker executor, which imports this module). */
async function registryRunnerHooks(runner: string): Promise<AdmissionRunnerHooks | undefined> {
    const { agentRunnerAdmissionHooks } = await import('./runtime/registry.js');
    return agentRunnerAdmissionHooks(runner);
}

/** Admission of one physical execution on any runner, independent of how the
 * runner starts it. Returns null when admission is disabled. The holder is
 * charged to the global limit, the alias ceiling and the runner's limit in one
 * atomic acquire, and records the runner id; the caller attaches the
 * execution handle before the execution can run (reserve -> attach -> start).
 * Capacity is released only after the execution is confirmed gone, through
 * the runner's own hooks (or the caller, with `ownRemoval: 'caller'`);
 * recovery of an expired holder removes its execution through its own
 * runner's hooks, never another runner's. */
export async function admitAgentExecution(options: AgentExecutionAdmissionOptions): Promise<AgentExecutionHold | null> {
    const config = options.config ?? resolveAgentRunAdmission();
    if (!config) return null;
    const { alias, ceiling, log: aliasLog } = resolveAdmissionAlias(config, options);
    let candidates = admissionCandidates(options);
    // The admitting candidate; the preferred one until admission.
    let chosen = 0;
    let runnerRef = candidates[0].runner;
    let hooks = candidates[0].hooks;
    let callerRemoves = (candidates[0].ownRemoval ?? options.ownRemoval) === 'caller';
    let limits = candidates.map(candidate => admissionRunnerLimit(candidate.runner));
    const logOf = (ref: AdmissionRunnerRef, limit: ReturnType<typeof admissionRunnerLimit>) =>
        ({ ...aliasLog, runner: ref.id, ...(limit.value === undefined ? {} : { runnerLimit: limit.value }), ...(candidates.length > 1 ? { runnerCandidates: candidates.map(c => c.runner.id).join(',') } : {}) });
    let log: Record<string, string | number | null> = logOf(runnerRef, limits[0]);
    const ownedClient = options.client ? undefined : createAdmissionClient();
    const client = options.client ?? ownedClient!;
    const [holders, configKey, waiting, parents] = agentAdmissionKeys(config.instance);
    const runnersKey = agentAdmissionRunnersKey(config.instance);
    const { args: nestingArgs, log: nestingLog, nestedLimit } = admissionNesting(options, config);
    const token: string = randomUUID();
    const leaseMs = options.leaseMs ?? 30_000;
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    /** Each candidate's identity, by runner id; read before the first acquire. */
    const identities = new Map<string, string>();
    let id: string | undefined;
    let acquired = false;
    let nested = false, runnerShared = false;
    let timer: NodeJS.Timeout | undefined;
    let renewal: Promise<void> = Promise.resolve();
    let closed = false;
    /** Runs the script for the candidates `among`, in order: their usage keys and runner arguments. */
    const evalAmong = (among: readonly number[], [op, owner, extra, limit]: readonly [string, string, string, string]) =>
        client.eval(SCRIPT, 4 + among.length, holders, configKey, parents, runnersKey,
            ...among.map(index => agentAdmissionRunnerUsageKey(config.instance, candidates[index].runner.id)),
            op, owner, String(leaseMs), extra, limit, alias, ceiling, ...nestingArgs,
            ...among.flatMap(index => [candidates[index].runner.id, limits[index].arg, identities.get(candidates[index].runner.id) ?? '']));
    /** Runs the script for the admitting candidate (the preferred one until admission). */
    const call = (op: string, owner = token, extra = '', limit = '') => evalAmong([chosen], [op, owner, extra, limit]);
    // Report-only detail of a token (see agentAdmissionDetailsKey); a failed write never affects admission.
    const writeDetail = admissionDetailWriter(client, agentAdmissionDetailsKey(config.instance));
    const wake = (target: string) => {
        if (agentRunAliasCeiling(config.aliasLimits, target) === undefined) return;
        void wakeAgentCapacityWaiters(target, { config })
            .catch(error => logger.debug({ alias: target, error: String(error) }, 'Could not wake agent capacity waiters'));
    };
    const candidateFor = (runner: string) => candidates.find(candidate => candidate.runner.id === runner);
    // Hooks of the runner a holder's execution runs on. Another runner's hooks
    // are used only when their identity is the one fenced for that runner: a
    // removal on another daemon could report an absence that proves nothing.
    const verified = new Map<string, Promise<AdmissionRunnerHooks | undefined>>();
    const hooksFor = (runner: string) => {
        const key = runner || runnerRef.id;
        let found = verified.get(key);
        if (!found) verified.set(key, found = (async () => {
            const own = candidateFor(key);
            const target = own ? own.hooks : await (options.runners ?? registryRunnerHooks)(key);
            if (!target) return undefined;
            const known = own ? identities.get(key) : undefined;
            const [stored, actual] = await Promise.all([client.hgetall(runnersKey).then(all => all[key]), known || target.identity()]);
            if (stored !== actual) {
                throw new Error(stored === undefined
                    ? `Agent admission runner identity missing for runner ${key} while its holders remain; drain before recovery`
                    : `Agent admission runner identity mismatch for runner ${key}; this process cannot confirm removal there`);
            }
            return target;
        })());
        void found.catch(() => verified.delete(key));
        return found;
    };
    const unreachableRunners = new Set<string>();
    /** Removes another holder's execution through its runner. False: no hooks here for that runner (capacity stays charged). */
    const removeOn = async (runner: string, handle: string): Promise<boolean> => {
        if (!handle) return true;
        const target = await hooksFor(runner);
        if (!target) {
            // Once per attempt: the holder stays charged until a process with the runner recovers it.
            if (!unreachableRunners.has(runner)) logger.warn({ instance: config.instance, runner }, 'Agent admission cannot reach this runner from here');
            return !unreachableRunners.add(runner);
        }
        await target.remove(handle);
        return true;
    };
    /** This holder's own execution: through its runner, unless the caller confirms it. */
    const removeOwn = async () => {
        if (id && !callerRemoves) await hooks.remove(id);
    };
    // The last nested execution of a finished (draining) parent also hands the
    // parent's slot back: the reply names it, and it is removed and released here.
    const release = async (owner: string, removalConfirmed = true) => {
        let reply = await call('release', owner, removalConfirmed ? 'removed' : '');
        const released = Boolean(reply);
        if (released) await writeDetail(owner);
        while (Array.isArray(reply)) {
            const [, parentToken, parentId, parentAlias, parentRunner] = reply as [number, string, string, string, string];
            if (!await removeOn(parentRunner, parentId)) return released;
            reply = await call('release', parentToken, 'removed');
            if (reply) await writeDetail(parentToken);
            if (parentAlias) wake(parentAlias);
        }
        return released;
    };
    const checkCancelled = async () => {
        checkAdmissionAbort(signal);
        if (options.taskId && await checkAbortSignal(options.taskId, plannerAbortSignalKeyForTask(options.taskId))) {
            throw new ExecutionAbortedError();
        }
        checkAdmissionAbort(signal);
    };
    const recover = async (identity: string, recovering: () => void, filter: 'hard' | 'isolated') => {
        const expired = await call('expired', token, identity, filter) as string[];
        const isolatedPending = filter === 'hard' && expired[0] === 'isolated';
        const start = isolatedPending ? 1 : 0;
        if (expired.length > start) recovering();
        for (let i = start; i < expired.length; i += 3) {
            let removed: boolean;
            try { removed = await removeOn(expired[i + 2], expired[i + 1]); }
            catch (error) {
                // A failed probe never releases capacity. Only isolation in the
                // current ledger generation permits other runners to proceed.
                const disposition = await call('recovery-isolated', expired[i], identity);
                if (disposition !== 1 && disposition !== 2) throw error;
                continue;
            }
            if (removed) await release(expired[i]);
        }
        return isolatedPending;
    };
    // Fence this owner, and with it every nested execution charged under it
    // (unless it finished normally while they run: then it is `draining`).
    // Executions are removed child first, each through its own runner: physical
    // nested work never outlives its fenced parent, on local cleanup as on external recovery.
    const fenceAndStop = async (removalUnconfirmed = false) => {
        let coordinationError: unknown;
        let fenced: unknown;
        try { fenced = await call('fence', token, removalUnconfirmed ? 'unconfirmed' : ''); } catch (error) { coordinationError = error; }
        const nestedHolders = Array.isArray(fenced) ? (fenced as string[]).slice(1) : [];
        const unreachable = new Set<string>();
        for (let i = 0; i < nestedHolders.length; i += 3) {
            if (!await removeOn(nestedHolders[i + 2], nestedHolders[i + 1])) unreachable.add(nestedHolders[i]);
        }
        await removeOwn();
        return { draining: fenced === 2, nestedHolders, unreachable, coordinationError };
    };
    const finish = async (removalConfirmed = false) => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        await renewal;
        try {
            // Fence before removal: no future attach/renew can resurrect this owner.
            // Stop physical work even while Redis is unavailable. Retain the
            // reservation if either coordination or the runner's removal failed.
            const { draining, nestedHolders, unreachable, coordinationError } = acquired
                ? await fenceAndStop(Boolean(id) && callerRemoves && !removalConfirmed)
                : { draining: false, nestedHolders: [], unreachable: new Set<string>(), coordinationError: undefined };
            if (!acquired) await removeOwn();
            if (coordinationError) throw coordinationError;
            // Fenced nested executions are released before the parent they are charged under;
            // one on a runner this process cannot reach keeps the parent charged for recovery.
            let released = false;
            if (acquired && !draining) {
                for (let i = 0; i < nestedHolders.length; i += 3) if (!unreachable.has(nestedHolders[i])) await release(nestedHolders[i]);
                if (!unreachable.size) released = await release(token, !id || !callerRemoves || removalConfirmed);
            }
            await client.zrem(waiting, token);
            // Retained holders keep their detail until actual removal releases them.
            if (!acquired) await writeDetail(token);
            if (draining) logger.info({ instance: config.instance, containerId: id, ...log }, 'Physical agent finished; its reservation stays charged until its nested executions end');
            // Released capacity goes to the oldest job deferred for this alias.
            else if (released && ceiling) wake(alias);
        } finally { ownedClient?.disconnect(); }
    };
    const renew = () => {
        timer = setTimeout(() => {
            renewal = (async () => {
                try {
                    if (await call('renew') !== 1) {
                        const error = new Error('Agent admission ownership lost');
                        controller.abort(error);
                        // A lost lease fences this owner's nested executions too: stop
                        // them before this execution even if the caller is suspended.
                        await fenceAndStop().catch(failure => logger.error({ error: String(failure) }, 'Agent admission stop failed'));
                        return;
                    }
                    if (!closed) renew();
                } catch (error) {
                    controller.abort(error);
                    // Redis loss never frees a slot. Stop the execution even if the
                    // caller is suspended; a future acquirer will reconcile it.
                    await removeOwn().catch(failure => logger.error({ error: String(failure) }, 'Agent admission stop failed'));
                }
            })();
        }, Math.max(10, Math.floor(leaseMs / 3)));
    };
    const initialize = async (identity: string) => {
        try {
            for (const candidate of candidates) await candidate.hooks.assertEmpty(config.instance, candidate.runner.id);
        } catch (error) {
            // Another process can initialize and launch between our
            // missing-config observation and the runner's inspection.
            if (await client.get(configKey) === identity) return;
            throw error;
        }
        await call('initialize', token, identity);
    };
    const registerRunner = async (index: number) => {
        const candidate = candidates[index];
        try { await candidate.hooks.assertEmpty(config.instance, candidate.runner.id); }
        catch (error) {
            // Another process can register the runner and launch on it meanwhile.
            if ((await client.hgetall(runnersKey))[candidate.runner.id] === identities.get(candidate.runner.id)) return;
            throw error;
        }
        await evalAmong([index], ['runner', token, '', '']);
    };
    /** Each candidate's identity; a candidate whose identity cannot be read is left out of a placement over several. */
    const readIdentities = async () => {
        const kept = await readCandidateIdentities(candidates, identities, config.instance);
        if (kept.length === candidates.length) return;
        candidates = kept;
        limits = candidates.map(candidate => admissionRunnerLimit(candidate.runner));
        choose(0);
    };
    /** Makes candidate `index` the one this holder runs on. */
    const choose = (index: number) => {
        chosen = index;
        runnerRef = candidates[index].runner;
        hooks = candidates[index].hooks;
        callerRemoves = (candidates[index].ownRemoval ?? options.ownRemoval) === 'caller';
        log = logOf(runnerRef, limits[index]);
    };
    const wait = admissionWaitTracker({ token, alias, runner: runnerRef.id, taskId: options.taskId, fields: { instance: config.instance, limit: config.limit, ...log }, write: writeDetail, onWaiting: options.onWaiting });
    const hold: AgentExecutionHold = {
        token, signal,
        get runner() { return runnerRef.id; },
        get handle() { return id; }, get runnerShared() { return runnerShared; },
        async attach(handle: string) {
            if (id !== undefined) throw new Error('Agent admission holder already has an execution handle');
            id = handle;
            await checkCancelled();
            if (await call('attach', token, handle) !== 1) throw new Error('Agent admission lost before the execution started');
            checkAdmissionAbort(signal);
            logger.info({
                instance: config.instance, containerId: handle, ...log, ...nestingLog, nestedUnderParent: nested,
                ...wait.summary(), ...await agentAdmissionMetrics(client, config.instance),
            }, ADMITTED_MESSAGES[String(nested)]);
        },
        async confirmHeld() {
            if (closed || await call('renew') !== 1) controller.abort(new Error('Agent admission lost before the execution started'));
            checkAdmissionAbort(signal);
        },
        finish,
        abandon() {
            if (closed) return;
            closed = true;
            clearTimeout(timer);
            controller.abort(new Error('Agent admission holder abandoned; recovery confirms its execution gone before reuse'));
            logger.warn({ instance: config.instance, containerId: id, ...log }, 'Agent admission holder abandoned; it stays charged until recovery confirms its execution gone');
            void renewal.finally(() => ownedClient?.disconnect());
        },
    };
    try {
        await checkCancelled();
        await readIdentities();
        const identity = admissionConfigurationIdentity(config);
        await checkCancelled();
        logger.info({ instance: config.instance, limit: config.limit, ...log, ...nestingLog }, 'Waiting for physical agent admission');
        const aliasWait = aliasCapacityWait(alias, ceiling, options);
        // Set at the first refusal: the spill threshold counts from there.
        let waitingSince: number | undefined;
        try {
            while (true) {
                await client.zadd(waiting, Date.now() + 30_000, token);
                await wait.joined();
                const isolatedPending = await recover(identity, aliasWait.recovering, 'hard');
                const among = [...candidates.keys()].slice(0, eligibleAdmissionCandidates(candidates.length, waitingSince, options.spillAfterMs));
                for (const index of among) await limits[index].refresh();
                await checkCancelled();
                const [result, candidate] = acquireReply(await evalAmong(among, ['acquire', token, identity, String(config.limit)]), among);
                const admitted = admittedReply(result, nestedLimit);
                // Record the admitting runner and lease before resuming the deadline:
                // cleanup must fence the correct holder even if the resume throws.
                if (admitted) {
                    choose(candidate);
                    acquired = true;
                    nested = admitted !== 'top';
                    runnerShared = admitted === 'runner-shared';
                }
                aliasWait.observe(result);
                if (acquired) break;
                if (result === -1) { await initialize(identity); continue; }
                if (result === -2) { await registerRunner(candidate); continue; }
                waitingSince ??= Date.now();
                await wait.observe(result);
                // Do not wait on a remote cleanup RPC before using available
                // healthy capacity. Probe isolated holders only after a refusal.
                if (isolatedPending) await recover(identity, aliasWait.recovering, 'isolated');
                await aliasWait.pause(options.pollMs ?? 250, signal);
            }
        } catch (error) { throw aliasWait.failure(error, signal); }
        finally { aliasWait.stop(); }
        await wait.admitted();
        await client.zrem(waiting, token);
        renew();
        await checkCancelled();
        return hold;
    } catch (error) {
        try { await finish(); }
        catch (cleanupError) { logger.error({ error: String(cleanupError) }, 'Agent admission retained for recovery'); }
        throw admissionFailure(error, signal);
    }
}
