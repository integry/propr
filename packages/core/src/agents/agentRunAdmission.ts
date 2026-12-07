import { randomUUID, createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { Redis } from 'ioredis';
import logger from '../utils/logger.js';
import { checkAbortSignal, plannerAbortSignalKeyForTask } from '../claude/docker/dockerAbortController.js';
import { ExecutionAbortedError, getExecutionAbortError } from '../claude/docker/dockerExecutionOwnership.js';
import { assertNativeLogAdmission } from '../diagnostics/nativeLogAdmission.js';
import { agentRunAliasCeiling } from './agentRunAliasLimits.js';
import { resolveAgentRunAdmission, type AdmissionConfig } from './agentRunAdmissionConfig.js';
import { aliasCapacityWait, isAgentCapacityError, wakeAgentCapacityWaiters } from './agentCapacity.js';
import { ADMISSION_SCRIPT as SCRIPT } from './agentRunAdmissionScript.js';
import { admissionConfigurationIdentity } from './agentRunAdmissionConfigState.js';
import { admissionDocker, dockerAdmissionHooks } from './agentRunAdmissionDocker.js';
import { agentAdmissionDetailsKey, agentAdmissionKeys, agentAdmissionMetrics, agentAdmissionRunnersKey } from './agentRunAdmissionLedger.js';
import { admissionDetailWriter, admissionWaitTracker, type AgentAdmissionWaitReason } from './agentRunAdmissionWait.js';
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

/** The runner a holder is charged to: its id (recorded on the holder) and its operator limit. */
export interface AdmissionRunnerRef { id: string; limit?: number }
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
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
export { admissionDocker, dockerAdmissionHooks } from './agentRunAdmissionDocker.js';
export {
    agentAdmissionAliasHolders, agentAdmissionDetailsKey, agentAdmissionKeys, agentAdmissionMetrics, agentAdmissionNestedHolders,
    agentAdmissionRunnerHolders, agentAdmissionRunnersKey, type AgentAdmissionNestedHolder, type AgentAdmissionRunnerCounts,
} from './agentRunAdmissionLedger.js';

/** Launches that have no registered direct agent and are deliberately
 * charged to the global limit only. Listed in the architecture doc. */
export type AgentAdmissionExemption = 'legacy-claude-analysis';

export type { AgentAdmissionWaitReason } from './agentRunAdmissionWait.js';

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
}
export interface AdmittedAgent {
    args: string[];
    environment: NodeJS.ProcessEnv;
    id: string;
    signal: AbortSignal;
    finish(): Promise<void>;
}

/** Options of a runtime-neutral admission (`admitAgentExecution`). */
export interface AgentExecutionAdmissionOptions extends Omit<AdmissionOptions, 'createArgs' | 'docker' | 'extraEnvVars' | 'cwd' | 'runner'> {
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
}

/** One admitted physical execution on a runner: a holder in the ledger until `finish()`. */
export interface AgentExecutionHold {
    readonly token: string;
    readonly runner: string;
    /** Aborted when the holder is lost (lease loss, Redis loss) or cancelled; the execution must stop. */
    readonly signal: AbortSignal;
    /** The execution handle once attached. */
    readonly handle: string | undefined;
    /** Records the execution handle; must resolve before the execution can start. Rejects when the holder was lost. */
    attach(handle: string): Promise<void>;
    /** Fences the holder, confirms its execution (and every nested one fenced with it) gone, and releases its capacity. Idempotent. */
    finish(): Promise<void>;
    /**
     * Stops renewing without releasing anything, for an owner that cannot confirm its execution
     * gone: the lease expires and recovery removes the execution through its runner before the
     * capacity is reused. Idempotent; a no-op after `finish()`.
     */
    abandon(): void;
}

/** A capacity refusal is reported as itself; anything else as the cancellation that caused it, if any. */
function admissionFailure(error: unknown, signal: AbortSignal): unknown {
    return isAgentCapacityError(error) ? error : getExecutionAbortError(signal) ?? error;
}

function checkAdmissionAbort(signal: AbortSignal): void {
    const error = getExecutionAbortError(signal);
    if (error) throw error;
}

function createAdmissionClient(): Redis {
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

/** 'top' or 'nested' for an admitting acquire reply; throws beyond the nesting bounds (refused at once, never waited for). */
function admittedReply(result: unknown, nestedLimit: number): 'top' | 'nested' | null {
    if (result === 5) throw new AgentAdmissionNestingError('depth', AGENT_ADMISSION_MAX_NESTING_DEPTH);
    if (result === 7) throw new AgentAdmissionNestingError('alias');
    if (result === 9) throw new AgentAdmissionNestingError('runner');
    if (result === 6) throw new AgentAdmissionNestingError('count', nestedLimit);
    return result === 1 ? 'top' : result === 4 ? 'nested' : null;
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
    const runnerRef = options.runner;
    const runnerLimit = runnerRef.limit === undefined ? '' : String(runnerRef.limit);
    const log = { ...aliasLog, runner: runnerRef.id, ...(runnerRef.limit === undefined ? {} : { runnerLimit: runnerRef.limit }) };
    const hooks = options.hooks;
    const callerRemoves = options.ownRemoval === 'caller';
    const ownedClient = options.client ? undefined : createAdmissionClient();
    const client = options.client ?? ownedClient!;
    const [holders, configKey, waiting, parents] = agentAdmissionKeys(config.instance);
    const runnersKey = agentAdmissionRunnersKey(config.instance);
    const { args: nestingArgs, log: nestingLog, nestedLimit } = admissionNesting(options, config);
    const token: string = randomUUID();
    const leaseMs = options.leaseMs ?? 30_000;
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    let runnerIdentity = '';
    let id: string | undefined;
    let acquired = false;
    let nested = false;
    let timer: NodeJS.Timeout | undefined;
    let renewal: Promise<void> = Promise.resolve();
    let closed = false;
    const call = (op: string, owner = token, extra = '', limit = '') =>
        client.eval(SCRIPT, 4, holders, configKey, parents, runnersKey, op, owner, String(leaseMs), extra, limit, alias, ceiling,
            ...nestingArgs, runnerRef.id, runnerLimit, runnerIdentity);
    // Report-only detail of a token (see agentAdmissionDetailsKey); a failed write never affects admission.
    const writeDetail = admissionDetailWriter(client, agentAdmissionDetailsKey(config.instance));
    const wake = (target: string) => {
        if (agentRunAliasCeiling(config.aliasLimits, target) === undefined) return;
        void wakeAgentCapacityWaiters(target, { config })
            .catch(error => logger.debug({ alias: target, error: String(error) }, 'Could not wake agent capacity waiters'));
    };
    // Hooks of the runner a holder's execution runs on. Another runner's hooks
    // are used only when their identity is the one fenced for that runner: a
    // removal on another daemon could report an absence that proves nothing.
    const verified = new Map<string, Promise<AdmissionRunnerHooks | undefined>>();
    const hooksFor = (runner: string) => {
        const key = runner || runnerRef.id;
        let found = verified.get(key);
        if (!found) verified.set(key, found = (async () => {
            const target = key === runnerRef.id ? hooks : await (options.runners ?? registryRunnerHooks)(key);
            if (!target) return undefined;
            const [stored, actual] = await Promise.all([client.hgetall(runnersKey).then(all => all[key]), key === runnerRef.id && runnerIdentity ? runnerIdentity : target.identity()]);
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
    const release = async (owner: string) => {
        let reply = await call('release', owner);
        if (reply) await writeDetail(owner);
        while (Array.isArray(reply)) {
            const [, parentToken, parentId, parentAlias, parentRunner] = reply as [number, string, string, string, string];
            if (!await removeOn(parentRunner, parentId)) return;
            reply = await call('release', parentToken);
            if (reply) await writeDetail(parentToken);
            if (parentAlias) wake(parentAlias);
        }
    };
    const checkCancelled = async () => {
        checkAdmissionAbort(signal);
        if (options.taskId && await checkAbortSignal(options.taskId, plannerAbortSignalKeyForTask(options.taskId))) {
            throw new ExecutionAbortedError();
        }
        checkAdmissionAbort(signal);
    };
    const recover = async (identity: string) => {
        const expired = await call('expired', token, identity) as string[];
        for (let i = 0; i < expired.length; i += 3) {
            if (await removeOn(expired[i + 2], expired[i + 1])) await release(expired[i]);
        }
    };
    // Fence this owner, and with it every nested execution charged under it
    // (unless it finished normally while they run: then it is `draining`).
    // Executions are removed child first, each through its own runner: physical
    // nested work never outlives its fenced parent, on local cleanup as on external recovery.
    const fenceAndStop = async () => {
        let coordinationError: unknown;
        let fenced: unknown;
        try { fenced = await call('fence'); } catch (error) { coordinationError = error; }
        const nestedHolders = Array.isArray(fenced) ? (fenced as string[]).slice(1) : [];
        const unreachable = new Set<string>();
        for (let i = 0; i < nestedHolders.length; i += 3) {
            if (!await removeOn(nestedHolders[i + 2], nestedHolders[i + 1])) unreachable.add(nestedHolders[i]);
        }
        await removeOwn();
        return { draining: fenced === 2, nestedHolders, unreachable, coordinationError };
    };
    const finish = async () => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        await renewal;
        try {
            // Fence before removal: no future attach/renew can resurrect this owner.
            // Stop physical work even while Redis is unavailable. Retain the
            // reservation if either coordination or the runner's removal failed.
            const { draining, nestedHolders, unreachable, coordinationError } = acquired
                ? await fenceAndStop()
                : { draining: false, nestedHolders: [], unreachable: new Set<string>(), coordinationError: undefined };
            if (!acquired) await removeOwn();
            if (coordinationError) throw coordinationError;
            // Fenced nested executions are released before the parent they are charged under;
            // one on a runner this process cannot reach keeps the parent charged for recovery.
            if (acquired && !draining) {
                for (let i = 0; i < nestedHolders.length; i += 3) if (!unreachable.has(nestedHolders[i])) await release(nestedHolders[i]);
                if (!unreachable.size) await release(token);
            }
            await client.zrem(waiting, token);
            // A draining parent stays a holder: its detail stays with it until its release.
            if (!draining) await writeDetail(token);
            if (draining) logger.info({ instance: config.instance, containerId: id, ...log }, 'Physical agent finished; its reservation stays charged until its nested executions end');
            // Released capacity goes to the oldest job deferred for this alias.
            else if (acquired && ceiling) wake(alias);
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
        try { await hooks.assertEmpty(config.instance, runnerRef.id); }
        catch (error) {
            // Another process can initialize and launch between our
            // missing-config observation and the runner's inspection.
            if (await client.get(configKey) === identity) return;
            throw error;
        }
        await call('initialize', token, identity);
    };
    const registerRunner = async () => {
        try { await hooks.assertEmpty(config.instance, runnerRef.id); }
        catch (error) {
            // Another process can register the runner and launch on it meanwhile.
            if ((await client.hgetall(runnersKey))[runnerRef.id] === runnerIdentity) return;
            throw error;
        }
        await call('runner');
    };
    const wait = admissionWaitTracker({ token, alias, runner: runnerRef.id, taskId: options.taskId, fields: { instance: config.instance, limit: config.limit, ...log }, write: writeDetail, onWaiting: options.onWaiting });
    const hold: AgentExecutionHold = {
        token, runner: runnerRef.id, signal,
        get handle() { return id; },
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
        runnerIdentity = await hooks.identity();
        if (!runnerIdentity) throw new Error(`Agent admission runner ${runnerRef.id} has no identity`);
        const identity = admissionConfigurationIdentity(config);
        await checkCancelled();
        logger.info({ instance: config.instance, limit: config.limit, ...log, ...nestingLog }, 'Waiting for physical agent admission');
        const aliasWait = aliasCapacityWait(alias, ceiling, options);
        try {
            while (true) {
                await client.zadd(waiting, Date.now() + 30_000, token);
                await wait.joined();
                await recover(identity);
                await checkCancelled();
                const result = await call('acquire', token, identity, String(config.limit));
                const admitted = admittedReply(result, nestedLimit);
                if (admitted) { acquired = true; nested = admitted === 'nested'; break; }
                if (result === -1) { await initialize(identity); continue; }
                if (result === -2) { await registerRunner(); continue; }
                await wait.observe(result);
                aliasWait.observe(result);
                await aliasWait.pause(options.pollMs ?? 250, signal);
            }
        } catch (error) { throw aliasWait.failure(error, signal); }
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

/** Acquire exactly once, at the physical Docker boundary, never at logical wrappers.
 * create -> fenced ID registration -> start ID makes crash recovery safe even
 * when a process resumes after its lease expired. Recovery removes that exact
 * container before freeing capacity; a late start of the removed ID fails. */
export async function prepareAdmittedAgent(args: string[], options: AdmissionOptions = {}): Promise<AdmittedAgent | null> {
    assertNativeLogAdmission(args);
    const config = options.config ?? resolveAgentRunAdmission();
    if (!config) return null;
    const environment = { ...process.env, ...options.extraEnvVars };
    const docker = options.docker ?? admissionDocker(environment, options.cwd);
    const runner = options.runner ?? DEFAULT_ADMISSION_RUNNER;
    const hold = await admitAgentExecution({ ...options, config, runner, hooks: dockerAdmissionHooks(docker) });
    if (!hold) return null;
    try {
        // No agent executes during create. Keep the caller's security, mounts,
        // names, environment and network policy arguments intact. Do not race or
        // abandon create on cancellation: collect its immutable ID (the Docker
        // call is separately bounded), then remove it without ever starting it.
        const createArgs = await options.createArgs?.() ?? args;
        assertNativeLogAdmission(createArgs);
        const id = await docker.create(['run', '--label', `propr.agent-admission.token=${hold.token}`, '--label', `propr.agent-admission.instance=${sha256(config.instance)}`,
            '--label', `propr.agent-admission.runner=${runner.id}`, ...createArgs.slice(1)], options.extraEnvVars, options.cwd);
        await hold.attach(id).catch(error => {
            throw /lost before the execution started/.test(String((error as Error)?.message)) ? new Error('Agent admission lost before container start') : error;
        });
        return { id, args: ['start', '--attach', '--interactive', id], environment, signal: hold.signal, finish: hold.finish };
    } catch (error) {
        // A created container is removed through the hold's own removal before its capacity is released.
        try { await hold.finish(); }
        catch (cleanupError) { logger.error({ error: String(cleanupError) }, 'Agent admission retained for recovery'); }
        throw admissionFailure(error, hold.signal);
    }
}

/** What the spawned `docker` command was derived from. `createArgs` are the
 * final, post-network-policy create arguments, kept separate because admission
 * replaces them with a container start command that carries none of them. */
export interface SpawnedAgentLaunch { createArgs: readonly string[]; environment?: NodeJS.ProcessEnv }

/** Native goal sessions use the same admission, retaining it until child close
 * and confirmed container removal. Network-policy setup remains outside this. */
export interface AgentAdmissionIdentity { agentAlias?: string; exemption?: AgentAdmissionExemption; runner?: AdmissionRunnerRef }

export async function spawnAdmittedAgent(args: string[], spawnChild: (args: string[], launch: SpawnedAgentLaunch) => ChildProcess, identity: AgentAdmissionIdentity = {}): Promise<ChildProcess> {
    const { getExecutionOwnershipContext } = await import('../claude/docker/dockerExecutionOwnership.js');
    const taskLabel = args.find(arg => arg.startsWith('propr.task.id='));
    const admission = await prepareAdmittedAgent(args, { signal: getExecutionOwnershipContext()?.signal, taskId: taskLabel?.slice('propr.task.id='.length), ...identity });
    if (!admission) return spawnChild(args, { createArgs: args });
    let child: ChildProcess;
    try { checkAdmissionAbort(admission.signal); child = spawnChild(admission.args, { createArgs: args, environment: admission.environment }); }
    catch (error) { await admission.finish(); throw error; }
    const stop = () => { child.kill('SIGKILL'); };
    admission.signal.addEventListener('abort', stop, { once: true });
    child.once('close', () => {
        admission.signal.removeEventListener('abort', stop);
        void admission.finish().catch(error => logger.error({ error: String(error) }, 'Native agent admission retained for recovery'));
    });
    return child;
}
