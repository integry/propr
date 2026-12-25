/**
 * The Docker launch boundary of physical agent admission: an agent container
 * is created under its holder (or under the holder placement already took on
 * this runner), registered by its immutable ID, and only then started.
 */
import { createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import logger from '../utils/logger.js';
import { assertNativeLogAdmission } from '../diagnostics/nativeLogAdmission.js';
import { resolveAgentRunAdmission } from './agentRunAdmissionConfig.js';
import { admissionDocker, dockerAdmissionHooks } from './agentRunAdmissionDocker.js';
import { assertStagedLocalLaunchAuthority, assertStagedLocalStartOpen, stagedLocalAdmissionMount, observeStagedLocalDockerStop, type StagedLocalDockerLaunch, type StagedCheckoutMount } from './runtime/stagedWorktreeLocalStop.js';
import { localDockerStopProbe } from './runtime/localDockerStopProbe.js';
import {
    DEFAULT_ADMISSION_RUNNER, admissionFailure, admitAgentExecution, checkAdmissionAbort,
    type AdmissionOptions, type AdmissionRunnerRef, type AdmittedAgent, type AgentAdmissionExemption,
} from './agentRunAdmission.js';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** Acquire exactly once, at the physical Docker boundary, never at logical wrappers.
 * create -> fenced ID registration -> start ID makes crash recovery safe even
 * when a process resumes after its lease expired. Recovery removes that exact
 * container before freeing capacity; a late start of the removed ID fails. */
export type LocallyObservedAdmission = AdmittedAgent & { confirmLocalStop?(): Promise<void> };
type LocalAdmissionOptions = AdmissionOptions & { localStopLaunch?: StagedLocalDockerLaunch };

async function prepareLocalProbe(options: LocalAdmissionOptions, runner: AdmissionRunnerRef, environment: NodeJS.ProcessEnv, mount: StagedCheckoutMount | null) {
    return options.localStopLaunch && mount && !options.docker && runner.id === DEFAULT_ADMISSION_RUNNER.id
        ? localDockerStopProbe(options.localStopLaunch, mount, environment, options.cwd) : null;
}

async function stopConfirmation(launch: StagedLocalDockerLaunch | undefined, probe: Awaited<ReturnType<typeof localDockerStopProbe>>, id: string) {
    if (!launch || !probe || !await probe.created(id)) return undefined;
    return async () => {
        const stop = await probe.stopped(id);
        if (stop) observeStagedLocalDockerStop(launch, stop);
    };
}

export async function prepareAdmittedAgent(args: string[], options: LocalAdmissionOptions = {}): Promise<LocallyObservedAdmission | null> {
    assertNativeLogAdmission(args);
    const localLaunch = options.localStopLaunch;
    const localMount = stagedLocalAdmissionMount(localLaunch);
    const config = options.config ?? resolveAgentRunAdmission();
    if (!config) return null;
    const environment = { ...process.env, ...options.extraEnvVars };
    const docker = options.docker ?? admissionDocker(environment, options.cwd);
    const runner = options.hold ? { id: options.hold.runner } : options.runner ?? (options.runnerId ? { id: options.runnerId } : DEFAULT_ADMISSION_RUNNER);
    const hold = options.hold ?? await admitAgentExecution({ ...options, config, runner, hooks: dockerAdmissionHooks(docker) });
    if (!hold) return null;
    try {
        // No agent executes during create. Keep the caller's security, mounts,
        // names, environment and network policy arguments intact. Do not race or
        // abandon create on cancellation: collect its immutable ID (the Docker
        // call is separately bounded), then remove it without ever starting it.
        const createArgs = await options.createArgs?.() ?? args;
        assertNativeLogAdmission(createArgs);
        const probe = await prepareLocalProbe(options, runner, environment, localMount);
        await assertStagedLocalLaunchAuthority();
        const id = await docker.create(['run', '--label', `propr.agent-admission.token=${hold.token}`, '--label', `propr.agent-admission.instance=${sha256(config.instance)}`,
            '--label', `propr.agent-admission.runner=${runner.id}`, ...createArgs.slice(1)], options.extraEnvVars, options.cwd);
        await hold.attach(id).catch(error => {
            throw /lost before the execution started/.test(String((error as Error)?.message)) ? new Error('Agent admission lost before container start') : error;
        });
        const confirmLocalStop = await stopConfirmation(localLaunch, probe, id);
        return { id, args: ['start', '--attach', '--interactive', id], environment, signal: hold.signal, finish: hold.finish,
            ...(confirmLocalStop && { confirmLocalStop }) };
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
    if (!admission) { assertStagedLocalStartOpen(); return spawnChild(args, { createArgs: args }); }
    let child: ChildProcess;
    try { assertStagedLocalStartOpen(); checkAdmissionAbort(admission.signal); child = spawnChild(admission.args, { createArgs: args, environment: admission.environment }); }
    catch (error) { await admission.finish(); throw error; }
    const stop = () => { child.kill('SIGKILL'); };
    admission.signal.addEventListener('abort', stop, { once: true });
    child.once('close', () => {
        admission.signal.removeEventListener('abort', stop);
        void admission.finish().catch(error => logger.error({ error: String(error) }, 'Native agent admission retained for recovery'));
    });
    return child;
}
