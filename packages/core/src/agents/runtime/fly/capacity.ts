import logger from '../../../utils/logger.js';
import { MachineCreateUnconfirmedError, MachineNotFoundAfterCreateError, type MachinesApi } from './api.js';
import type { FlyConfig } from './config.js';

/**
 * Where a Fly runner's Machines are counted against its limit.
 *
 * With agent-run admission on, the shared ledger counts them, so every worker shares one limit (the
 * runner's effective limit: the lower of `PROPR_FLY_MACHINES_MAX` and the operator's limit):
 * - an agent Machine of an admitted run is charged to the run's admission holder, which the
 *   ledger's per-runner limit already bounds;
 * - build Machines, Machines kept past their run, login Machines and Machines an earlier worker
 *   left are entries of the runner's usage set (`FlyMachineUsage`), which the acquire counts too.
 *
 * With admission off there is no shared ledger, and `PROPR_FLY_MACHINES_MAX` stays a FIFO limit per
 * worker process on the Machines it has created and not yet destroyed (below).
 */
export interface FlyMachineUsage {
    /**
     * Records Machine `name` of Fly app `scope` against the runner's limit until the returned release is called,
     * whatever the limit now (an unlimited runner still records it, so a limit set later counts it). A forced
     * entry never waits: the Machine exists already, or the run creating it holds an admission holder that its
     * Machine is charged to. The release's `confirm` (see `AgentRunnerUsageRelease.confirm`) is awaited before
     * each create request made under the entry.
     */
    take(name: string, options: { force?: boolean; refuse?: boolean; scope?: string; signal?: AbortSignal }): Promise<FlyMachineSlotRelease>;
}

/** A capacity slot's release; `confirm`, where present, throws once the slot is no longer this worker's. */
export type FlyMachineSlotRelease = (() => void) & { confirm?(): Promise<void> };

/** Takes a capacity slot for Machine `name`: an entry of the shared usage set, or else this process's FIFO slot. */
export function takeFlyMachineSlot(config: Pick<FlyConfig, 'app' | 'maxMachines' | 'usage'>, name: string, signal: AbortSignal,
    { force = false, refuse = false, run }: { force?: boolean; refuse?: boolean; run?: string } = {}): Promise<FlyMachineSlotRelease> {
    // Bound to the app the Machine is created in: only a worker of that app may confirm it gone.
    if (config.usage) return config.usage.take(name, { force, refuse, scope: config.app, signal });
    return acquireFlyMachineSlot(config.app, config.maxMachines, signal, run);
}

/** Per-app FIFO limit of one worker process, used while agent-run admission is off. */
interface Slots {
    active: number;
    waiting: Array<{ grant(): void }>;
    /** Only Machines handed to cleanup or recovery, never a pending create or a running agent. */
    cleanup: Map<string, () => void>;
}

const apps = new Map<string, Slots>();

/** `PROPR_FLY_MACHINES_MAX`: unset or empty means no limit. */
export function flyMachinesMax(env: NodeJS.ProcessEnv): number | undefined {
    const raw = env.PROPR_FLY_MACHINES_MAX?.trim();
    if (!raw) return;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1) throw new Error('Invalid PROPR_FLY_MACHINES_MAX');
    return value;
}

/**
 * Waits until fewer than `max` Machines of `app` are held by this process, then takes a slot.
 * Runs over the cap queue in arrival order instead of failing; an aborted wait leaves the queue.
 * The returned release is idempotent.
 */
export async function acquireFlyMachineSlot(app: string, max: number | undefined, signal: AbortSignal, run?: string): Promise<() => void> {
    if (max === undefined) return () => {};
    signal.throwIfAborted();
    let slots = apps.get(app);
    if (!slots) apps.set(app, slots = { active: 0, waiting: [], cleanup: new Map() });
    const state = slots;
    let held = false;
    const release = () => {
        if (!held) return;
        held = false;
        state.active--;
        drain(state, max);
    };
    if (state.active < max && !state.waiting.length) {
        state.active++;
        held = true;
        return release;
    }
    logger.info({ app, run, max, active: state.active, queued: state.waiting.length + 1 }, 'Fly Machines at PROPR_FLY_MACHINES_MAX; run queued');
    await new Promise<void>((resolve, reject) => {
        const waiter = { grant: () => { signal.removeEventListener('abort', onAbort); held = true; resolve(); } };
        const onAbort = () => {
            const index = state.waiting.indexOf(waiter);
            if (index >= 0) state.waiting.splice(index, 1);
            reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        state.waiting.push(waiter);
    });
    return release;
}

function drain(state: Slots, max: number) {
    while (state.active < max && state.waiting.length) {
        state.active++;
        state.waiting.shift()!.grant();
    }
}

/**
 * Pacing for checks on Machines that outlive their run, and how long a lost create is looked up for before
 * an empty lookup counts as absence (as for build Machines, `lostCreateWindowMs`); tests shorten them.
 */
export const retainedMachineChecks = { intervalMs: 30_000, maxIntervalMs: 300_000, lostCreateWindowMs: 60_000 };

/**
 * Keeps a run's slot until `confirmGone` resolves true, meaning the Machine no longer exists at Fly
 * (a Machine kept for recovery, or one a lost create may have launched). The first check runs after
 * `afterMs`, the guest's recovery window; later checks back off to one every five minutes and continue
 * until absence is confirmed. A deletion by this worker (including a sweep with a different API client)
 * ends the hold immediately. A failed check is not evidence of absence. Timers do not hold the worker open.
 */
export function releaseSlotWhenGone(release: () => void, confirmGone: () => Promise<boolean>, afterMs: number, context: { app: string; machine?: string; run: string }) {
    const { app, machine } = context;
    const cleanup = apps.get(app)?.cleanup;
    let timer: NodeJS.Timeout;
    let released = false;
    const finish = () => {
        if (released) return;
        released = true;
        clearTimeout(timer);
        if (machine && cleanup?.get(machine) === finish) cleanup.delete(machine);
        logger.info(context, 'Fly Machine kept past its run is gone; capacity slot freed');
        release();
    };
    if (machine) cleanup?.set(machine, finish);
    let interval = retainedMachineChecks.intervalMs;
    const schedule = (ms: number) => { timer = setTimeout(() => void check(), ms).unref(); };
    const check = async () => {
        let gone = false;
        try { gone = await confirmGone(); }
        catch (err) { logger.debug({ ...context, err }, 'Fly Machine existence check failed; keeping its capacity slot'); }
        if (released) return; // A sweep may have deleted the Machine during the lookup.
        if (gone) return finish();
        schedule(interval);
        interval = Math.min(interval * 2, retainedMachineChecks.maxIntervalMs);
    };
    logger.info({ ...context, afterMs }, 'Fly Machine kept past its run holds its capacity slot until it is gone');
    schedule(afterMs);
}

/**
 * Whether the Machine launched under `name` (agent, build or login: each records its name as `propr_run_id`) is
 * gone, for a usage entry adopted from a stopped worker at `adoptedAt`. A Machine found is gone once Fly reports
 * it destroyed. None found counts only after the lost-create window from the adoption, as a create the stopped
 * worker sent may not be listed yet. A failed lookup throws: it is not evidence of absence.
 */
export async function flyMachineNameGone(api: Pick<MachinesApi, 'find' | 'gone'>, name: string, adoptedAt: number): Promise<boolean> {
    const machine = await api.find(name);
    if (machine) return api.gone(machine);
    return Date.now() - adoptedAt >= retainedMachineChecks.lostCreateWindowMs;
}

/**
 * Deletes a Machine, agent or build. A 404 counts as deleted (see `MachinesClient.destroy`), and so does a failed
 * deletion once Fly confirms the Machine gone (deleted elsewhere, reclaimed, or a deletion whose response was
 * lost), which also ends the caller's retries. Otherwise the deletion's error is thrown and the slot stays held.
 */
export async function deleteFlyMachine(api: MachinesApi, machine: string, context: Record<string, unknown>) {
    try { await api.destroy(machine); }
    catch (error) {
        const gone = await api.gone(machine).catch(() => false);
        if (!gone) throw error;
        logger.info({ ...context, machine, err: error }, 'Fly Machine deletion failed but the Machine is gone; capacity slot freed');
    }
    if (typeof context.app === 'string') {
        const cleanup = apps.get(context.app)?.cleanup;
        const finish = cleanup?.get(machine);
        cleanup?.delete(machine);
        finish?.();
    }
}

interface UndeletedMachine {
    config: Pick<FlyConfig, 'app' | 'maxMachines' | 'credentialRetention' | 'usage'>;
    /** Whether the slot counts against a limit; without one it is freed at once. Defaults to whether `PROPR_FLY_MACHINES_MAX` is set; an entry of the shared usage set always counts. */
    counted?: boolean;
    /** The run's Machine ID, when create returned one. */
    machine?: string;
    /** Create failed without a confirmed outcome (its lookup failed, or found nothing yet), so a Machine may exist without an ID. */
    createUnconfirmed: boolean;
    launchName: string;
    run: string;
}

/**
 * Frees the slot of a run whose Machine this worker did not delete. Only a run that never created a Machine frees it
 * at once. A Machine kept for recovery holds it until Fly confirms it is gone; a lost create holds it until a lookup
 * after `lostCreateWindowMs` finds nothing, or until a found Machine is deleted (its agent never started: it waits
 * for the start gate).
 */
export function releaseUndeletedFlyMachineSlot(release: () => void, api: MachinesApi, { config, counted = config.maxMachines !== undefined, machine, createUnconfirmed, launchName, run }: UndeletedMachine) {
    const context = { app: config.app, run, machine };
    if (!counted) release();
    else if (machine) releaseSlotWhenGone(release, () => api.gone(machine), config.credentialRetention * 1000, context);
    else if (createUnconfirmed) {
        // The create's own lookups may already have found nothing, and Fly may still be creating the Machine: an
        // empty lookup frees the slot only once the window has passed. A Machine found is deleted first.
        const deadline = Date.now() + retainedMachineChecks.lostCreateWindowMs;
        releaseSlotWhenGone(release, async () => {
            const found = await api.find(launchName);
            if (found) { await deleteFlyMachine(api, found, context); return true; }
            return Date.now() >= deadline;
        }, 0, context);
    }
    else release();
}

/**
 * Admitted runs (by launch name) whose Machine may outlive the run but could not take its own usage entry yet:
 * the run's admission holder is all that still counts it. Kept per worker process, beside the run that owns it.
 */
const pendingFlyMachineHandoffs = new Map<string, () => Promise<void>>();

/**
 * Called as an admitted run settles, before its admission holder is released (`confirmExecutionGone`). Retries a
 * failed handoff of the run's Machine to the usage set; throws if it fails again, so the holder is kept charged
 * (abandoned to recovery, which deletes the Machine and confirms it gone) instead of releasing an uncounted Machine.
 */
export async function confirmFlyMachineHandoff(launchName: string): Promise<void> {
    const handoff = pendingFlyMachineHandoffs.get(launchName);
    if (!handoff) return;
    // Either way the obligation leaves this map: it is counted by its entry now, or by the abandoned holder.
    try { await handoff(); }
    catch (error) {
        throw new Error(`Fly Machine of ${launchName} could not be counted past its run; its admission holder stays charged`, { cause: error });
    } finally { pendingFlyMachineHandoffs.delete(launchName); }
}

/** How a slot is charged when the shared ledger counts Machines (`FlyConfig.usage`). */
export interface FlyMachineSlotCharge {
    /** An admitted agent run: its admission holder is the slot until the run settles. */
    holder?: boolean;
    /** Never waits for capacity (a build Machine of a run that holds an admission holder). */
    force?: boolean;
    /**
     * Refuses at once (`AgentRunnerAtLimitError`) instead of waiting when the runner is full: a nested run charged
     * under its parent's slot on this runner takes its own entry, and waiting could deadlock on that parent.
     */
    refuse?: boolean;
}

/**
 * How a run's Machines are charged while the shared ledger counts them. An admitted run's agent Machine is charged
 * to its admission holder, which the per-runner limit bounds (`admitted`). A nested run charged under its parent's
 * slot on this runner was admitted without that limit (`nestedShared`): its Machine, and any build Machine it starts,
 * takes its own usage entry, refused at once when the runner is full, as waiting could deadlock on the parent.
 */
export function flySlotCharge(admission: { runnerShared?: boolean } | undefined, config: Pick<FlyConfig, 'usage'>) {
    if (!admission || !config.usage) return { admitted: false, nestedShared: false };
    return { admitted: !admission.runnerShared, nestedShared: !!admission.runnerShared };
}

/**
 * One run's hold on a capacity slot of the Fly runner: taken before its Machine is created and freed only by a
 * confirmed deletion, or by `releaseUndeleted` once the run settles without deleting its Machine. Agent runs and
 * derived-image build Machines both hold one. With the shared ledger, an admitted agent run's slot is its
 * admission holder; a Machine it leaves behind takes an entry of the runner's usage set before the holder goes.
 */
export class FlyMachineSlot {
    private release?: FlyMachineSlotRelease;
    /** A create whose response was lost and not adopted (its lookup failed, or found nothing yet): a Machine may exist without an ID. */
    private createUnconfirmed = false;
    /** Time spent waiting for the slot, including any wait to take it again after `releaseUnused`. */
    queueMs = 0;

    private readonly run: string;
    private readonly charge: FlyMachineSlotCharge;

    /** `charge.run`: the run (or build) named in logs. */
    constructor(private readonly api: MachinesApi, private readonly config: UndeletedMachine['config'], private readonly launchName: string, { run, ...charge }: FlyMachineSlotCharge & { run: string }) {
        this.run = run;
        this.charge = charge;
    }

    /** Whether the run's admission holder is its slot (shared ledger, admitted agent run). */
    private get underHolder() { return !!(this.config.usage && this.charge.holder); }
    /** Under a holder: the Machine has taken its own usage entry, which outlives the holder. */
    private counted = false;

    /**
     * Under a holder, gives a Machine that may outlive the run its own usage entry (forced: it exists already).
     * Throws when the entry could not be recorded: the Machine then still counts only through the holder.
     */
    private async countPastHolder(machine: string | undefined) {
        const usage = this.config.usage!;
        // Counted whatever the limit now: a limit set while the Machine remains must still count it.
        if (this.counted) return;
        try {
            this.release = await usage.take(this.launchName, { force: true, scope: this.config.app });
            this.counted = true;
        } catch (err) {
            logger.warn({ app: this.config.app, run: this.run, machine, err }, 'Could not count a Fly Machine kept past its run against the runner limit; its admission holder must stay charged');
            throw err;
        }
    }

    /**
     * Records a handoff that failed, so the run's settlement retries it (`confirmFlyMachineHandoff`) before its
     * admission holder is released, and keeps the holder charged if it fails again.
     */
    private deferHandoff(handoff: () => Promise<void>) {
        pendingFlyMachineHandoffs.set(this.launchName, handoff);
    }

    /** Waits while the runner is at its limit; rejects if `signal` aborts first. A no-op while the slot is held. */
    async acquire(signal: AbortSignal) {
        if (this.release) return;
        if (this.underHolder) { this.release = () => {}; return; }
        const queuedAt = Date.now();
        this.release = await takeFlyMachineSlot(this.config, this.launchName, signal, { force: this.charge.force, refuse: this.charge.refuse, run: this.run });
        this.queueMs += Date.now() - queuedAt;
    }

    /**
     * Throws (`AgentRunnerUsageLostError`) once the slot's usage entry is no longer this worker's: it stalled past
     * the entry's lease and another worker took the entry over, or removed it. Awaited immediately before each
     * create request, so a stalled worker never creates a Machine its slot no longer counts. A slot held through an
     * admission holder is fenced by the holder's start gate instead; a per-process slot needs no fence.
     */
    async confirm() {
        await this.release?.confirm?.();
    }

    /**
     * Frees the slot while no Machine of this hold exists: Fly refused the create, or the Machine is confirmed gone.
     * `acquire` takes it again. Idempotent.
     */
    releaseUnused() {
        const release = this.release;
        this.release = undefined;
        this.counted = false;
        pendingFlyMachineHandoffs.delete(this.launchName);
        release?.();
    }

    /** Runs the create, recording whether a failure leaves the Machine's existence unknown. */
    create<T>(create: () => Promise<T>) {
        return create().catch((error: unknown) => {
            this.createUnconfirmed = error instanceof MachineCreateUnconfirmedError || error instanceof MachineNotFoundAfterCreateError;
            throw error;
        });
    }

    /** Deletes the Machine, then frees the slot; see `deleteFlyMachine` for when a failed deletion counts. */
    async destroy(machine: string) {
        const release = this.release;
        if (!release) return; // A sweep already completed a background retry's cleanup.
        const { app, maxMachines } = this.config;
        // A sweep can finish a failed destroy after this method returns. Never
        // release a newer slot if a concurrent cleanup already finished this one.
        const finish = () => { if (this.release === release) this.releaseUnused(); };
        if (maxMachines !== undefined && !this.config.usage) apps.get(app)?.cleanup.set(machine, finish);
        try { await deleteFlyMachine(this.api, machine, { app, run: this.run }); }
        catch (error) {
            // Preserve a shared usage charge past the admission holder until
            // deletion is confirmed, even when the immediate handoff fails.
            if (this.underHolder && this.release === release && !this.counted) {
                const handoff = async () => { if (this.release === release && !this.counted) await this.countPastHolder(machine); };
                try { await handoff(); }
                catch { this.deferHandoff(handoff); }
            }
            throw error;
        }
        finish();
    }

    /**
     * Frees the slot of a run that did not delete its Machine once that Machine is gone (see
     * `releaseUndeletedFlyMachineSlot`). Under an admission holder, a Machine that may still exist first takes a
     * forced entry of the runner's usage set, so it still counts once the holder is released.
     */
    async releaseUndeleted(machine: string | undefined) {
        const release = this.release;
        this.release = undefined;
        if (!release) return;
        const undeleted = { config: this.config, machine, createUnconfirmed: this.createUnconfirmed, launchName: this.launchName, run: this.run };
        const usage = this.config.usage;
        if (!usage) { releaseUndeletedFlyMachineSlot(release, this.api, undeleted); return; }
        // Counted whatever the limit now: a limit set while the Machine remains must still count it.
        if (this.underHolder && !this.counted) {
            if (!machine && !this.createUnconfirmed) return;
            // The holder stays this slot's until the Machine has its own entry: a failed registration is retried
            // when the run settles (`confirmFlyMachineHandoff`), and failing again keeps the holder charged.
            this.release = release;
            const handoff = async () => {
                if (!this.release) return; // deleted meanwhile (`releaseUnused`)
                await this.countPastHolder(machine);
                const counted = this.release;
                this.release = undefined;
                if (counted) releaseUndeletedFlyMachineSlot(counted, this.api, { ...undeleted, counted: true });
            };
            try { await handoff(); }
            catch { this.deferHandoff(handoff); }
            return;
        }
        releaseUndeletedFlyMachineSlot(release, this.api, { ...undeleted, counted: true });
    }
}
