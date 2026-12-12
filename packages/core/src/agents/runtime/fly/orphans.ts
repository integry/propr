import logger from '../../../utils/logger.js';
import type { AgentRunLiveness } from '../types.js';
import { MachinesClient, type MachinesApi } from './api.js';
import { deleteFlyMachine } from './capacity.js';
import { flyConfig } from './config.js';
import { credentialStoreLabel } from './credentialDiagnostics.js';
import { helper } from './launch.js';
import { POLL_FAILURE_TOLERANCE } from './startInstalls.js';
import { RUN } from './wrapper.js';
import { collectFlyOrphanCredentials, removeFlyCredentialRecoveryRecord } from './credentialRecovery.js';

/**
 * Recovery after a lost control plane. A Fly agent Machine stays `started` after its agent exits,
 * waiting for the launching worker to collect its output, so Machine state alone cannot tell a
 * working agent from one whose result nobody will ever collect. The guest records when its worker
 * last probed it; a Machine nobody has probed for this long has lost its worker. A live worker probes
 * every half second and gives up on a Machine it cannot reach for `POLL_FAILURE_TOLERANCE`.
 */
export const ORPHANED_MACHINE_IDLE_MS = 4 * POLL_FAILURE_TOLERANCE;

export interface FlyRecoveryTarget { api: MachinesApi; app: string }

/**
 * The Machines API recovery inspects. An injected client needs no Fly credentials; the app name then only
 * labels recovery logs. Otherwise the Fly settings are required, and `flyConfig` throws without them.
 */
export function flyRecoveryTarget(client: MachinesApi | undefined, env: NodeJS.ProcessEnv): FlyRecoveryTarget {
    if (client) return { api: client, app: env.PROPR_FLY_APP ?? '' };
    const config = flyConfig(env);
    return { api: new MachinesClient(config), app: config.app };
}

/** Agent Machines a run in this process is driving: never orphaned, whatever the guest reports. */
const owned = new Set<string>();

export function ownFlyMachine(id: string): () => void {
    owned.add(id);
    return () => { owned.delete(id); };
}

export interface FlyMachineInspection {
    /** The wrapper status: `ready`, `installing`, `install-failed`, `running` or `exited <code>`. */
    state: string;
    /** Time since the worker last probed or read the Machine, or since the status last changed. */
    idleMs: number;
    /** The agent ran with credentials that have not been written back yet. */
    credentialPending: boolean;
    /** The guest keeps a workspace result (a bundle, or one a worker failed to collect) for its retention window. */
    workspaceRetained: boolean;
}

export function parseFlyMachineInspection(stdout: string): FlyMachineInspection | undefined {
    const match = /^(ready|running|installing|install-failed|exited \d{1,3})\n(\d+)\n([01])\n([01])$/.exec(stdout.trim());
    if (!match) return;
    return { state: match[1], idleMs: Number(match[2]) * 1000, credentialPending: match[3] === '1', workspaceRetained: match[4] === '1' };
}

async function inspectAgentMachine(api: MachinesApi, id: string): Promise<FlyMachineInspection | undefined> {
    // Any failure, including a client without exec, leaves the Machine uninspectable.
    try {
        const result = await api.exec(id, [...helper, 'inspect'], AbortSignal.timeout(30_000));
        return result?.exit_code === 0 ? parseFlyMachineInspection(result.stdout) : undefined;
    } catch {
        return undefined;
    }
}

type Recovery = { outcome: 'running' | 'stopped'; /** Set while a worker was in contact recently: when the Machine counts as orphaned. */ orphanedInMs?: number };

/** An orphaned Machine to recover: its launch name finds the credential recovery record; task and provider label reports. */
export interface FlyOrphanContext { app: string; taskId?: string; name?: string; agent?: string }

/** A failed credential recovery, for the operator: the Machine that still holds the only valid token. */
export interface FlyCredentialRecoveryFailure {
    app: string; machine: string; provider: string; taskId?: string;
    /** Where the refreshed credentials are: Fly app, Machine and guest path. */
    location: string;
    reason: string;
    /** The canonical store the token belongs to and its token files, when the record names them. */
    canonicalRoot?: string;
    files?: string[];
}

export interface FlyCredentialRecoveryReporter {
    failed(failure: FlyCredentialRecoveryFailure): Promise<void>;
    recovered(app: string, machine: string): Promise<void>;
}

const issueKey = (app: string, machine: string) => `fly:${app}:${machine}`;

/** Marks the provider in Agent Tank and the task; both are cleared or resolve once the token is back (see `credentialRecoveryIssues.ts`). */
const defaultReporter: FlyCredentialRecoveryReporter = {
    async failed(failure) {
        const { recordCredentialRecoveryIssue, canonicalCredentialHashes, credentialRecoveryMessage } = await import('../../../services/credentialRecoveryIssues.js');
        const issue = { provider: failure.provider, location: failure.location, reason: failure.reason, taskId: failure.taskId,
            canonicalRoot: failure.canonicalRoot ?? '', canonical: failure.canonicalRoot ? canonicalCredentialHashes(failure.canonicalRoot, failure.files ?? []) : {} };
        await recordCredentialRecoveryIssue(issueKey(failure.app, failure.machine), issue);
        const { failFastRedisConfig } = await import('../../../utils/failFastRedis.js');
        if (!failure.taskId || !failFastRedisConfig()) return;
        try {
            const { getStateManager } = await import('../../../utils/workerStateManager.js');
            const manager = getStateManager();
            const state = await manager.getTaskState(failure.taskId);
            if (state) await manager.updateHistoryMetadata(failure.taskId, state.state,
                { credentialRecovery: credentialRecoveryMessage({ ...issue, recordedAt: Date.now() }), credentialRecoveryMachine: failure.machine });
        } catch (error) {
            logger.warn({ taskId: failure.taskId, err: error }, 'Could not record the credential recovery failure on the task');
        }
    },
    async recovered(app, machine) {
        const { clearCredentialRecoveryIssue } = await import('../../../services/credentialRecoveryIssues.js');
        await clearCredentialRecoveryIssue(issueKey(app, machine));
    },
};
let reporter = defaultReporter;

/** Test and embedder hook: where failed and completed credential recoveries are reported (`undefined`: Agent Tank and the task). */
export function setFlyCredentialRecoveryReporter(next: FlyCredentialRecoveryReporter | undefined): void {
    reporter = next ?? defaultReporter;
}

/** Machines whose failed credential recovery was reported; recovery is tried again on each check. */
const credentialFailures = new Set<string>();

type OrphanLabel = FlyOrphanContext & { provider: string };

/**
 * Writes an exited orphan's refreshed credentials back (see `credentialRecovery.ts`); fills in `label`
 * from the recovery record. A failure keeps the Machine, is reported once and is tried again on each check.
 */
async function recoverCredentials(api: MachinesApi, id: string, workspaceRetained: boolean, label: OrphanLabel): Promise<boolean> {
    const context = { ...label };
    const collected = await collectFlyOrphanCredentials(api, id, label.name, workspaceRetained);
    const record = collected.record;
    Object.assign(label, { provider: record?.provider ?? label.provider, taskId: label.taskId ?? record?.taskId });
    if (collected.ok) {
        credentialFailures.delete(id);
        await reporter.recovered(context.app, id).catch(() => {});
        logger.warn({ ...label, machine: id, writeBack: collected.results.map(result => `${result.path}: ${result.outcome}`) },
            'Recovered the refreshed credentials of an orphaned Fly agent Machine whose worker was lost; the task will be retried');
        return true;
    }
    if (credentialFailures.has(id)) return false;
    credentialFailures.add(id);
    const guestPaths = record?.stores.map(store => credentialStoreLabel(store.guestPath)).join(', ') ?? 'its credential store';
    const failure: FlyCredentialRecoveryFailure = { app: context.app, machine: id, provider: label.provider, taskId: label.taskId,
        location: `Fly app ${context.app}, Machine ${id}, ${guestPaths}`, reason: collected.reason,
        canonicalRoot: record?.stores[0]?.canonicalRoot, files: record?.stores[0]?.outputs };
    logger.error({ ...label, machine: id, reason: collected.reason },
        `Credentials need recovery: could not write back the ${label.provider} credentials of an orphaned Fly agent Machine (task ${label.taskId ?? 'unknown'}). `
        + `Keeping ${failure.location} until it auto-destroys; the task will be retried, and ${label.provider} runs may fail to authenticate until the credentials are recovered or the login is renewed`);
    await reporter.failed(failure).catch(error => { logger.warn({ ...label, machine: id, err: error }, 'Could not report a credential recovery failure'); });
    return false;
}

/**
 * Recovery's liveness for a `started` agent Machine of `taskId`. It is `running` while a worker
 * drives it (or may still be: recently probed, or not inspectable). An orphaned Machine is ended:
 * - an exited agent's unreturned credentials are collected and written back first, as its worker
 *   would have (see `credentialRecovery.ts`): a refresh during the run rotated the provider's
 *   tokens, so the retry must not start with the dead stored token. Only then does recovery report
 *   the Machine stopped. If they cannot be collected, the Machine is kept and the failure is
 *   reported on the task and the provider (Agent Tank) as credentials needing recovery;
 * - without unreturned credentials or a kept workspace result it is destroyed, freeing its capacity
 *   slot, and the task retries;
 * - otherwise a running agent is stopped (SIGALRM ends the agent's process group and keeps the
 *   guest's files) and checked again once it exited, and an exited guest is left to its retention
 *   window, after which it stops and auto-destroys, while the task retries. Losing the worker does
 *   not make those results disposable.
 */
export async function recoverFlyAgentMachine(api: MachinesApi, id: string, context: FlyOrphanContext): Promise<'running' | 'stopped'> {
    return (await recover(api, id, context)).outcome;
}

async function recover(api: MachinesApi, id: string, context: FlyOrphanContext, quiet?: Set<string>): Promise<Recovery> {
    if (owned.has(id)) return { outcome: 'running' };
    let inspection = await inspectAgentMachine(api, id);
    if (!inspection) return { outcome: 'running' };
    if (inspection.idleMs < ORPHANED_MACHINE_IDLE_MS) return { outcome: 'running', orphanedInMs: ORPHANED_MACHINE_IDLE_MS - inspection.idleMs };
    const exited = inspection.state.startsWith('exited') || inspection.state === 'install-failed';
    const label: OrphanLabel = { ...context, provider: context.agent ?? 'unknown' };
    if (exited && inspection.credentialPending) {
        if (!await recoverCredentials(api, id, inspection.workspaceRetained, label)) return { outcome: 'stopped' };
        inspection = { ...inspection, credentialPending: false };
    }
    const details = { ...label, machine: id, status: inspection.state, idleMs: inspection.idleMs };
    if (!inspection.credentialPending && !inspection.workspaceRetained) {
        try { await deleteFlyMachine(api, id, details); }
        catch (error) {
            logger.warn({ ...details, err: error }, 'Could not destroy an orphaned Fly agent Machine; recovery will check it again');
            return { outcome: 'running' };
        }
        if (context.name) removeFlyCredentialRecoveryRecord(context.name);
        logger.warn(details, exited
            ? 'Destroyed an orphaned Fly agent Machine whose agent finished after its worker was lost; the task will be retried'
            : 'Destroyed an orphaned Fly agent Machine whose worker was lost; the task will be retried');
        return { outcome: 'stopped' };
    }
    if (!exited) {
        try { await api.signal(id, 'SIGALRM'); }
        catch (error) { logger.warn({ ...details, err: error }, 'Could not stop the agent on an orphaned Fly Machine'); }
        logger.warn(details, 'Stopping the agent on an orphaned Fly Machine; its files are kept for recovery');
        return { outcome: 'running' };
    }
    // A sweep reports a kept Machine once; it is checked again before every launch.
    if (quiet?.has(id)) return { outcome: 'stopped' };
    quiet?.add(id);
    logger.warn(details,
        `Orphaned Fly agent Machine of task ${label.taskId ?? 'unknown'} (${label.provider}) holds a workspace result at ${RUN}/workspace. `
        + `Recover it from Fly app ${context.app}, Machine ${id} before it auto-destroys; the task will be retried`);
    return { outcome: 'stopped' };
}

/** Agent Machine names (`propr-<uuid>`); login (`propr-login-`) and image build (`propr-build-`) Machines do not match. */
const AGENT_MACHINE_NAME = /^propr-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Per app: the sweep in progress, shared by the launches that start meanwhile. */
const sweeps = new Map<string, Promise<void>>();
/** Agent Machines checked again once they would count as orphaned, by Machine ID. */
const rechecks = new Map<string, NodeJS.Timeout>();
/** Kept orphans already reported by a sweep. */
const reported = new Set<string>();

/**
 * Ends orphaned agent Machines of `app` that no run in this process drives: at worker startup and
 * before each launch, so a Machine whose worker died (a control-plane restart) does not hold its
 * capacity until the guest gives up. Each `started` agent Machine is inspected as recovery's
 * liveness check does (`recoverFlyAgentMachine`): one with nothing to keep is destroyed, one holding
 * credentials or a workspace result is left to its retention window. A Machine a worker was in
 * contact with recently, possibly another worker process, is checked again once it would count as
 * orphaned. A failed listing is logged; it never fails a launch.
 */
export function sweepOrphanedFlyAgentMachines(api: MachinesApi, app: string): Promise<void> {
    if (!api.list) return Promise.resolve();
    let sweep = sweeps.get(app);
    if (!sweep) {
        sweep = (async () => {
            const machines = await api.list!('propr-');
            await Promise.all(machines.filter(machine => AGENT_MACHINE_NAME.test(machine.name) && machine.state === 'started' && !owned.has(machine.id))
                .map(machine => checkAgentMachine(api, { app, name: machine.name, taskId: machine.taskId, agent: machine.agent }, machine.id)));
        })().catch(error => { logger.warn({ app, err: error }, 'Could not look for orphaned Fly agent Machines'); })
            .finally(() => { sweeps.delete(app); });
        sweeps.set(app, sweep);
    }
    return sweep;
}

/** How often a worker sweeps on its own, so recovery never depends on a later launch or on which job path retries the task. */
export const ORPHAN_SWEEP_INTERVAL_MS = ORPHANED_MACHINE_IDLE_MS / 2;

/**
 * Sweeps the Fly app now and then every `ORPHAN_SWEEP_INTERVAL_MS` until the returned stop function runs (nothing without Fly settings).
 * A failed listing, an uninspectable Machine or a failed destroy is retried by the next sweep, so an
 * orphan with nothing to keep is gone within about a minute of its worker's last contact, whether or
 * not the worker launches anything or the interrupted task's recovery inspects it.
 */
export function startOrphanedFlyAgentMachineSweeps(client: MachinesApi | undefined, env: NodeJS.ProcessEnv): { first: Promise<void>; stop: () => void } | undefined {
    let target: FlyRecoveryTarget;
    try { target = flyRecoveryTarget(client, env); } catch { return; }
    const { api, app } = target;
    const timer = setInterval(() => { void sweepOrphanedFlyAgentMachines(api, app); }, ORPHAN_SWEEP_INTERVAL_MS);
    timer.unref();
    return { first: sweepOrphanedFlyAgentMachines(api, app), stop: () => clearInterval(timer) };
}

async function checkAgentMachine(api: MachinesApi, context: FlyOrphanContext, id: string) {
    const { orphanedInMs } = await recover(api, id, context, reported);
    if (orphanedInMs === undefined || rechecks.has(id)) return;
    const timer = setTimeout(() => {
        rechecks.delete(id);
        if (owned.has(id)) return;
        // A Machine gone meanwhile cannot be inspected and is not checked again.
        void checkAgentMachine(api, context, id).catch(() => {});
    }, orphanedInMs + 1000);
    timer.unref();
    rechecks.set(id, timer);
}

const LIVE_MACHINE_STATES = new Set([
    'pending', 'creating', 'created', 'starting', 'started', 'stopping', 'restarting', 'migrating',
    'suspending', 'suspended', 'replacing', 'updating', 'destroying',
]);
const STOPPED_MACHINE_STATES = new Set(['stopped', 'archived', 'failed', 'launch_failed']);

/** Recovery's view of a task's agent Machines, found by their exact task metadata. */
export async function inspectFlyTaskLiveness({ api, app }: FlyRecoveryTarget, taskId: string): Promise<AgentRunLiveness> {
    const machines = await api.listTaskMachines?.(taskId);
    if (!Array.isArray(machines)) return 'unavailable';
    let liveness: AgentRunLiveness = 'not_found';
    for (const machine of machines) {
        const state = machine.state ?? '';
        if (LIVE_MACHINE_STATES.has(state)) {
            // A started Machine may only be waiting for a lost worker to collect it.
            const recovered = state === 'started' && typeof machine.id === 'string'
                ? await recoverFlyAgentMachine(api, machine.id, { app, taskId, name: machine.name })
                : 'running';
            if (recovered === 'running') return 'running';
            if (liveness === 'not_found') liveness = 'stopped';
        } else if (STOPPED_MACHINE_STATES.has(state)) {
            if (liveness === 'not_found') liveness = 'stopped';
        } else if (state !== 'destroyed') {
            liveness = 'unavailable';
        }
    }
    return liveness;
}
