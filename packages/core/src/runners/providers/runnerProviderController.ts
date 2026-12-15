/**
 * The provisioning controller of provider-backed runners (worker side).
 *
 * A runner definition of kind `plugin` names a plugin's runner provider and its
 * scaling limits (see `parseProviderRunnerConfig`). ProPR core does the
 * scaling; the provider's handlers only start, inspect, list, price and
 * destroy machines on the service:
 *
 * - Scale up: when runs wait for a machine of the runner (`acquire`) and the
 *   machines up or starting cannot take them, and while fewer machines than
 *   `minWarm` run, core reserves a slot under the runner's `maxMachines` and
 *   the instance-wide `PROPR_PROVIDER_MACHINES_MAX` (unique slots, so no two
 *   workers exceed either), mints a one-time enrolment token for a new pending
 *   runner and calls `provision` with it, the instance URL and the chosen
 *   settings. The token and URL are secret inputs of the call. The machine is
 *   ready when its runner joins, not when the handler returns.
 * - Idempotency: core generates the provisioning id before the first call and
 *   passes it on every attempt. Before retrying a `provision` whose outcome was
 *   lost, it asks `list` for a machine tagged with that id and adopts it.
 * - Destroy: when a machine's runner does not join within `joinTimeoutSeconds`,
 *   a host machine was idle for `idleSeconds` (above `minWarm`), an ephemeral
 *   machine's run ended or it was idle for `idleSeconds` without getting a
 *   run, its runner was revoked, a ready machine's runner disconnected and
 *   the service reports it failed or gone (or it stayed disconnected past the
 *   join timeout), or the runner definition was removed. A failed `destroy` is retried with backoff and surfaced to the
 *   operators, since a machine not destroyed keeps costing money.
 * - Orphans: a periodic `list` finds machines tagged with this instance that
 *   it no longer tracks and destroys them. A machine whose tags do not name
 *   this instance is never touched.
 * - Health: while the plugin is paused, disabled, failing deliveries
 *   (Degraded) or its provider calls keep failing, its runners are unavailable
 *   to placement, so runs spill to the next listed runner. Machines already
 *   running keep their runs: runs never pass through the plugin.
 *
 * Machines and their state are stored (`runner_provider_machines`), so a
 * restarted worker resumes where the last one stopped.
 */
import { EventEmitter } from 'node:events';
import {
    PLUGIN_PROVIDER_AGENT_RUNTIME, PROVIDER_INSTANCE_URL_ENV, RUNNER_JOIN_TOKEN_ENV, RUNNER_JOIN_URL_ENV,
    parsePluginRunnerListResult, parsePluginRunnerProvisionResult, parseProviderRunnerConfig, providerMachinesMax,
    type AgentRunnerDefinition, type PluginHandlerInput, type PluginHandlerRun, type PluginRunnerListedMachine,
    type PluginRunnerTags, type ProviderRunnerConfig,
} from '@propr/shared';
import logger from '../../utils/logger.js';
import {
    ProviderMachineStore, newMachineRunnerId,
    type ProviderMachine, type ProviderMachineDestroyReason,
} from './runnerProviderMachines.js';
import { ProviderMachineLiveness, runnerConnected } from './runnerProviderLiveness.js';
import { ProviderCallFailures, clipError } from './runnerProviderFailures.js';
import { announceMachine, announceProvisionFailure } from './runnerProviderEvents.js';
import {
    DESTROY_FAILURE_NOTICE_AFTER, PROVIDER_FAILING_COOLDOWN_MS, PROVISION_LEASE_MS, PROVISION_MAX_ATTEMPTS, ProviderRunnerUnavailableError,
    TOKEN_MARGIN_MS, createBootstrap, nextEvent, providerRetryDelayMs,
    type EnrolledMachineRunner, type ProviderRunnerAvailability, type ProviderRunnerTarget, type RunnerProviderControllerDeps,
} from './runnerProviderTypes.js';

interface Waiter { runner: string; signal?: AbortSignal }

// The runner name can be reused for a different service. The machine's owner cannot.
function belongsToProvider(machine: ProviderMachine, target: ProviderRunnerTarget): boolean {
    return machine.pluginId === target.config.plugin && machine.providerId === target.provider.id;
}

export class RunnerProviderController {
    readonly store: ProviderMachineStore;
    readonly deps: RunnerProviderControllerDeps;
    private readonly now: () => number;
    private readonly lapseMs: number;
    private readonly listIntervalMs: number;
    private readonly events = new EventEmitter();
    private readonly waiters = new Set<Waiter>();
    private readonly availability = new Map<string, ProviderRunnerAvailability>();
    private readonly failures: ProviderCallFailures;
    /**
     * Runners whose last machine could not be provisioned (a refusal, or every retry failed), until when, and
     * with which settings. Without this a waiting run reserved a new machine as soon as the failed one was
     * destroyed, and an unavailable server type was tried again every minute or two for as long as runs waited.
     */
    private readonly provisionBlocks = new Map<string, { until: number; reason: string; settings: string }>();
    private lastList = 0;
    private readonly liveness: ProviderMachineLiveness;
    private ticking: Promise<void> | undefined;
    private tickAgain = false;
    private timer: NodeJS.Timeout | undefined;

    constructor(deps: RunnerProviderControllerDeps) {
        this.deps = deps;
        this.now = deps.now ?? Date.now;
        this.lapseMs = deps.claimLapseMs ?? 5 * 60_000;
        this.listIntervalMs = deps.listIntervalMs ?? 10 * 60_000;
        this.store = new ProviderMachineStore(deps.database, this.now);
        this.events.setMaxListeners(0);
        this.failures = new ProviderCallFailures(this.now);
        this.liveness = new ProviderMachineLiveness(this.now, (target, handler, input) => this.call(target, handler, input));
    }

    /** Run `tick` every `tickIntervalMs` until `stop`. */
    start(): void {
        if (this.timer) return;
        const interval = this.deps.tickIntervalMs ?? 15_000;
        this.timer = setInterval(() => { void this.tick(); }, interval);
        this.timer.unref?.();
        void this.tick();
    }

    async stop(): Promise<void> {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
        await this.ticking;
    }

    /** Whether runner `runner` may take new runs, as last checked (placement reads this synchronously). */
    availabilityOf(runner: string): ProviderRunnerAvailability {
        return this.availability.get(runner) ?? { usable: true };
    }

    /** Runs waiting for a machine of `runner` in this process. */
    waiting(runner: string): number {
        return [...this.waiters].filter(waiter => waiter.runner === runner).length;
    }

    /** The provider-backed runners and their providers, as the definitions and manifests are now. */
    async targets(): Promise<{ targets: ProviderRunnerTarget[]; invalid: { definition: AgentRunnerDefinition; reason: string }[] }> {
        const targets: ProviderRunnerTarget[] = [];
        const invalid: { definition: AgentRunnerDefinition; reason: string }[] = [];
        for (const definition of this.deps.definitions().filter(d => d.kind === PLUGIN_PROVIDER_AGENT_RUNTIME)) {
            const parsed = parseProviderRunnerConfig(definition.settings);
            if ('error' in parsed) { invalid.push({ definition, reason: parsed.error }); continue; }
            const manifest = await this.deps.manifest(parsed.config.plugin).catch(() => undefined);
            const provider = manifest?.contributes.runnerProviders.find(p => p.id === parsed.config.provider);
            if (!provider) { invalid.push({ definition, reason: `plugin ${parsed.config.plugin} has no runner provider ${parsed.config.provider}` }); continue; }
            targets.push({ definition, config: parsed.config, provider, runsPerMachine: provider.mode === 'ephemeral' ? 1 : parsed.config.runsPerMachine });
        }
        return { targets, invalid };
    }

    /**
     * Wait for a place on a ready machine of `runner` for one run, starting a
     * machine when none has room (the run's startup step "Starting a
     * machine"). Resolves with the claim, which the run renews while it runs
     * and releases when it ends. Rejects when the signal aborts or the runner
     * becomes unavailable.
     */
    async acquire(runner: string, options: { signal?: AbortSignal; pollMs?: number } = {}): Promise<{ machine: ProviderMachine; claimId: string; waitedMs: number }> {
        const started = this.now();
        const { signal } = options;
        const waiter: Waiter = { runner, signal };
        this.waiters.add(waiter);
        try {
            for (;;) {
                signal?.throwIfAborted();
                const { targets } = await this.targets();
                const target = targets.find(t => t.definition.id === runner);
                if (!target) throw new ProviderRunnerUnavailableError(runner, 'it is not a provider-backed runner with a known provider');
                const availability = await this.refreshAvailability(target);
                if (!availability.usable) throw new ProviderRunnerUnavailableError(runner, availability.reason ?? 'its plugin is unavailable');
                signal?.throwIfAborted();
                // A configuration change can precede the next pass: only claim connected
                // machines of the current service, even while the old service drains.
                const claimed = await this.store.claim(runner, target.runsPerMachine, this.lapseMs,
                    async machine => belongsToProvider(machine, target) && runnerConnected(this.deps, machine));
                if (claimed) return { ...claimed, waitedMs: this.now() - started };
                this.kick();
                // Until a machine of the runner becomes ready, the poll interval passes or the signal aborts.
                await nextEvent(this.events, `ready:${runner}`, options.pollMs ?? 2_000, signal);
            }
        } finally {
            this.waiters.delete(waiter);
        }
    }

    /** Keep a run's claim alive. */
    async renew(claimId: string): Promise<void> {
        await this.store.renewClaim(claimId);
    }

    /** A run on a machine ended: drop its claim; an ephemeral machine is destroyed now. */
    async release(claimId: string): Promise<void> {
        const provisioningId = await this.store.releaseClaim(claimId);
        if (!provisioningId) return;
        const machine = await this.store.get(provisioningId);
        if (machine?.mode === 'ephemeral') await this.destroy(machine, 'run_ended');
        else if (machine?.state === 'ready') await this.store.transition(provisioningId, ['ready'], { idle_since: this.now() });
        this.kick();
    }

    /** Run a tick soon (coalesced with one in progress). */
    kick(): void {
        void this.tick();
    }

    /** One pass over every provider-backed runner: joins, timeouts, scale up and down, destroy retries and (periodically) orphans. */
    tick(): Promise<void> {
        if (this.ticking) { this.tickAgain = true; return this.ticking; }
        this.ticking = (async () => {
            do {
                this.tickAgain = false;
                try { await this.pass(); } catch (error) { logger.error({ error: (error as Error).message }, '[runner-providers] Provisioning pass failed'); }
            } while (this.tickAgain);
        })().finally(() => { this.ticking = undefined; });
        return this.ticking;
    }

    private async pass(): Promise<void> {
        await this.store.dropLapsedClaims(this.lapseMs);
        const { targets, invalid } = await this.targets();
        for (const { definition, reason } of invalid) this.availability.set(definition.id, { usable: false, reason });
        const byRunner = new Map(targets.map(target => [target.definition.id, target]));
        for (const target of targets) await this.refreshAvailability(target);
        // A missing manifest or invalid configuration blocks placement, not ownership.
        // Only a removed definition or a valid replacement retires its previous machines.
        const unavailable = new Set(invalid.map(({ definition }) => definition.id));
        const live = await this.store.live();
        this.liveness.prune(live.map(machine => machine.provisioningId));
        for (const machine of live) {
            const target = byRunner.get(machine.runner);
            if (!target) {
                if (machine.state !== 'destroying' && !unavailable.has(machine.runner)) await this.destroy(machine, 'runner_removed');
                continue;
            }
            if (!belongsToProvider(machine, target)) {
                // Let any run or in-flight provision finish, but never retry, inspect or place
                // this machine through the replacement service.
                if (machine.state !== 'destroying' && await this.store.markDestroying(machine.provisioningId, 'runner_removed', this.lapseMs)) {
                    await this.destroyMarked(machine, 'runner_removed');
                }
                continue;
            }
            await this.reconcile(machine, target);
        }
        for (const target of targets) await this.scale(target);
        await this.retryDestroys();
        if (this.now() - this.lastList >= this.listIntervalMs) {
            this.lastList = this.now();
            await this.reapOrphans(targets);
        }
    }

    private async refreshAvailability(target: ProviderRunnerTarget): Promise<ProviderRunnerAvailability> {
        const plugin = target.config.plugin;
        let availability: ProviderRunnerAvailability;
        if (!target.definition.enabled) availability = { usable: false, reason: 'the runner is disabled' };
        else {
            availability = await this.deps.pluginHealth(plugin).catch(error => ({ usable: false, reason: (error as Error).message }));
            const failing = availability.usable ? this.failures.failingReason(plugin) : null;
            if (failing) availability = { usable: false, reason: failing };
            const blocked = availability.usable ? this.provisionBlock(target) : null;
            if (blocked) availability = { usable: false, reason: blocked };
            if (availability.usable && !this.deps.instanceUrl) availability = { usable: false, reason: `no instance URL for machines to join (${PROVIDER_INSTANCE_URL_ENV})` };
        }
        this.availability.set(target.definition.id, availability);
        return availability;
    }

    /** Why `target` takes no runs after a failed provisioning, or null (cooldown over, settings changed, never failed). */
    private provisionBlock(target: ProviderRunnerTarget): string | null {
        const block = this.provisionBlocks.get(target.definition.id);
        if (!block) return null;
        if (this.now() >= block.until || block.settings !== JSON.stringify(target.config.settings)) {
            this.provisionBlocks.delete(target.definition.id);
            return null;
        }
        return `its last machine could not be provisioned (${block.reason}); it is tried again after ${new Date(block.until).toISOString()} or once its settings change`;
    }

    private async call(target: Pick<ProviderRunnerTarget, 'config'>, handler: string, input: PluginHandlerInput, secrets?: readonly string[]): Promise<PluginHandlerRun> {
        const run = await this.deps.invoke(target.config.plugin, handler, input, secrets);
        this.failures.note(target.config.plugin, run);
        return run;
    }

    /** Move one live machine on: joined, timed out, failed, idle, used, revoked. */
    private async reconcile(machine: ProviderMachine, target: ProviderRunnerTarget): Promise<void> {
        if (machine.state === 'destroying') return;
        const enrolled = machine.runnerId ? await this.deps.machineRunner(machine.runnerId) : null;
        if (enrolled && (enrolled.state === 'revoked' || enrolled.state === 'missing')) await this.destroy(machine, 'revoked');
        else if (machine.state === 'provisioning') await this.reconcileProvisioning(machine, target);
        else if (machine.state === 'starting') await this.reconcileStarting(machine, target, enrolled);
        else {
            // Ready, but its runner may be disconnected (the machine crashed, was preempted or deleted): such a machine
            // takes no new runs and is destroyed once the service reports it failed or gone, or it stays disconnected.
            const lost = await this.liveness.readyVerdict(machine, target, enrolled);
            if (lost === null) await this.reconcileReady(machine, target);
            else await this.destroy(machine, 'failed', lost);
        }
    }

    /** Not provisioned yet: retried when due, destroyed once the join timeout passed. */
    private async reconcileProvisioning(machine: ProviderMachine, target: ProviderRunnerTarget): Promise<void> {
        const now = this.now();
        if (now - machine.requestedAt > target.config.joinTimeoutMs) await this.destroy(machine, 'join_timeout');
        else if ((machine.nextAttemptAt ?? 0) <= now) await this.provision(machine, target);
    }

    /** Provisioned: ready once its runner joins; destroyed when it does not in time, or the service says it failed. */
    private async reconcileStarting(machine: ProviderMachine, target: ProviderRunnerTarget, enrolled: EnrolledMachineRunner | null): Promise<void> {
        const now = this.now();
        if (enrolled?.state === 'active' && enrolled.connected) {
            if (await this.store.transition(machine.provisioningId, ['starting'], { state: 'ready', joined_at: now, idle_since: now })) {
                logger.info({ runner: machine.runner, provisioningId: machine.provisioningId, machineId: machine.machineId, joinMs: now - machine.requestedAt }, '[runner-providers] Machine joined');
                announceMachine(machine, 'machine_ready', 'ready');
                this.events.emit(`ready:${machine.runner}`);
            }
            return;
        }
        if (now - machine.requestedAt > target.config.joinTimeoutMs) { await this.destroy(machine, 'join_timeout'); return; }
        // The service's own view, at most once a minute per machine: a machine that failed to boot is not waited for.
        const status = await this.liveness.status(machine, target);
        if (status && (status.state === 'failed' || status.state === 'gone')) await this.destroy(machine, 'failed', status.detail);
    }

    /**
     * Ready: an ephemeral machine goes once its run is over, or once idle past
     * the idle time without ever getting a run (the run it was started for
     * stopped waiting); a host machine once idle past the idle time, above
     * `minWarm`.
     */
    private async reconcileReady(machine: ProviderMachine, target: ProviderRunnerTarget): Promise<void> {
        const now = this.now();
        const claims = (await this.store.claimCounts([machine.provisioningId], this.lapseMs)).get(machine.provisioningId) ?? 0;
        // Used once: destroyed as soon as its run's claim is gone (released, or lapsed with a lost worker).
        if (machine.mode === 'ephemeral' && machine.runId) {
            if (claims === 0) await this.destroy(machine, 'run_ended');
            return;
        }
        if (claims > 0) return;
        if (machine.idleSince === null) { await this.store.transition(machine.provisioningId, ['ready'], { idle_since: now }); return; }
        if (now - machine.idleSince < target.config.idleMs) return;
        // `minWarm` keeps host machines only: an ephemeral machine never used goes once idle.
        if (machine.mode === 'host') {
            const live = (await this.store.live(machine.runner)).filter(m => m.state !== 'destroying' && belongsToProvider(m, target));
            if (live.length <= target.config.minWarm) return;
        }
        // A run may have claimed it since the reads above: only a machine still idle and unused, with no live claim, is destroyed.
        if (!await this.store.markIdleDestroying(machine.provisioningId, now - target.config.idleMs, this.lapseMs)) return;
        await this.destroyMarked(machine, 'idle');
    }

    /** Start machines for the runs waiting and to keep `minWarm` up, within both maximums. */
    private async scale(target: ProviderRunnerTarget): Promise<void> {
        const runner = target.definition.id;
        if (!this.availabilityOf(runner).usable) return;
        const live = (await this.store.live(runner)).filter(m => m.state !== 'destroying' && belongsToProvider(m, target));
        const claims = await this.store.claimCounts(live.map(m => m.provisioningId), this.lapseMs);
        // Room on machines that are up, and on those still coming up.
        const room = live.reduce((sum, machine) => {
            // A ready machine whose runner is disconnected takes no runs: a replacement is started instead.
            if (machine.state === 'ready' && this.liveness.disconnected(machine.provisioningId)) return sum;
            if (machine.state === 'ready') return sum + (machine.mode === 'ephemeral' ? (machine.runId ? 0 : 1) : Math.max(0, target.runsPerMachine - (claims.get(machine.provisioningId) ?? 0)));
            return sum + target.runsPerMachine;
        }, 0);
        const shortfall = Math.max(0, this.waiting(runner) - room);
        const wanted = Math.max(Math.ceil(shortfall / target.runsPerMachine), target.provider.mode === 'host' ? target.config.minWarm - live.length : 0);
        for (let i = 0; i < wanted; i++) {
            const machine = await this.store.reserve({
                runner, pluginId: target.config.plugin, providerId: target.provider.id, mode: target.provider.mode, settings: target.config.settings,
                maxMachines: target.config.maxMachines, instanceMax: providerMachinesMax(this.deps.environment ?? process.env),
            });
            if (!machine) {
                logger.info({ runner, waiting: this.waiting(runner), maxMachines: target.config.maxMachines }, '[runner-providers] At the machine maximum; runs wait for a machine to free up');
                return;
            }
            await this.provision(machine, target);
        }
    }

    /** Call `provision` for a reserved machine (first attempt or a retry), with a fresh one-time token. */
    private async provision(machine: ProviderMachine, target: ProviderRunnerTarget): Promise<void> {
        const instanceUrl = this.deps.instanceUrl;
        if (!instanceUrl || !(await this.refreshAvailability(target)).usable) return;
        const attempt = machine.provisionAttempts + 1;
        const ephemeral = target.provider.mode === 'ephemeral';
        const tokenTtlMs = Math.min(24 * 3600_000, target.config.joinTimeoutMs + TOKEN_MARGIN_MS);
        // Take the attempt first, conditional on the row as read: a worker whose pass finds the machine while
        // this call is in flight sees the attempt taken (and its lease in `next_attempt_at`) and leaves it alone,
        // so it never mints a second token that would invalidate this machine's.
        if (!await this.store.takeProvisionAttempt(machine, this.now() + PROVISION_LEASE_MS)) return;
        // A retry first looks for the machine an earlier attempt may have created.
        if (machine.provisionAttempts > 0 && await this.adoptListed(machine, target)) return;
        let runnerId = machine.runnerId;
        let token: string;
        try {
            if (!runnerId) {
                const created = newMachineRunnerId();
                ({ token } = await this.deps.createMachineRunner({ id: created, name: `${target.definition.id}-${machine.provisioningId.slice(4, 16)}`, ephemeral, plugin: target.config.plugin, tokenTtlMs }));
                if (!await this.store.transition(machine.provisioningId, ['provisioning'], { runner_id: created })) {
                    // Destroyed meanwhile (join timeout, runner removed): no machine is started for it.
                    await this.deps.retireMachineRunner(created).catch(() => undefined);
                    return;
                }
                runnerId = created;
            } else ({ token } = await this.deps.mintMachineRunnerToken(runnerId, tokenTtlMs));
        } catch (error) {
            await this.provisionFailed(machine, attempt, `Could not mint the enrolment token: ${(error as Error).message}`);
            return;
        }
        const bootstrap = await createBootstrap(this.deps, instanceUrl, { runnerId, token, ttlMs: tokenTtlMs }).catch((error: unknown) => error as Error);
        if (bootstrap instanceof Error) {
            await this.provisionFailed(machine, attempt, `Could not store the bootstrap handoff: ${bootstrap.message}`);
            return;
        }
        const tags: PluginRunnerTags = { 'propr-instance': this.deps.instanceId, 'propr-provisioning-id': machine.provisioningId, 'propr-runner': target.definition.id };
        const environment: Record<string, string> = { [RUNNER_JOIN_URL_ENV]: instanceUrl, [RUNNER_JOIN_TOKEN_ENV]: token, ...(ephemeral ? { PROPR_RUNNER_EPHEMERAL: '1' } : {}) };
        const run = await this.call(target, target.provider.handlers.provision, {
            kind: 'runner_provision', provider: target.provider.id, mode: target.provider.mode, provisioningId: machine.provisioningId, runner: target.definition.id,
            settings: machine.settings, enrolmentToken: token, instanceUrl, environment, tags, attempt, ...(bootstrap ? { bootstrap } : {}),
        }, [token, instanceUrl, ...(bootstrap ? [bootstrap.code] : [])]);
        const result = run.outcome === 'succeeded' ? parsePluginRunnerProvisionResult(run.result) : null;
        if (!result) {
            await this.provisionFailed(machine, attempt, run.outcome === 'succeeded' ? 'provision returned no machineId' : run.error ?? 'provision failed', run.outcome === 'failed' && run.permanent === true);
            return;
        }
        await this.started(machine, result.machineId, runnerId);
    }

    private async started(machine: ProviderMachine, machineId: string, runnerId: string | null): Promise<void> {
        if (await this.store.transition(machine.provisioningId, ['provisioning'], { state: 'starting', machine_id: machineId, last_error: null, next_attempt_at: null })) {
            logger.info({ runner: machine.runner, provisioningId: machine.provisioningId, machineId }, '[runner-providers] Machine provisioned; waiting for its runner to join');
            announceMachine(machine, 'machine_starting', 'starting', machineId);
            this.provisionBlocks.delete(machine.runner);
            if (runnerId) await this.deps.recordMachineId?.(runnerId, machineId).catch(() => undefined);
        }
    }

    /** A provision attempt failed: retried later, unless the provider refused it (`permanent`) or it was the last attempt. */
    private async provisionFailed(machine: ProviderMachine, attempt: number, error: string, permanent = false): Promise<void> {
        const now = this.now();
        logger.warn({ runner: machine.runner, provisioningId: machine.provisioningId, attempt, permanent, error }, '[runner-providers] Provision failed');
        const retryAt = permanent || attempt >= PROVISION_MAX_ATTEMPTS ? null : now + providerRetryDelayMs(attempt);
        const updated = await this.store.failProvisionAttempt(machine.provisioningId, attempt, clipError(error), retryAt);
        if (updated) announceProvisionFailure(this.deps.database, machine, { attempt, retrying: retryAt !== null, error: clipError(error) });
        if (updated && retryAt === null) {
            // No new machine for this runner until the cooldown passes or its settings change: the runs waiting on it
            // fail (or move down their agent's runner list) with this reason instead of waiting on endless attempts.
            this.provisionBlocks.set(machine.runner, { until: now + PROVIDER_FAILING_COOLDOWN_MS, reason: clipError(error) ?? 'provision failed', settings: JSON.stringify(machine.settings) });
            this.availability.set(machine.runner, { usable: false, reason: `its last machine could not be provisioned (${clipError(error)})` });
        }
        if (updated && retryAt === null) await this.destroyMarked(machine, 'provision_failed', error);
    }

    /** Adopt the machine `list` reports for this provisioning id (an earlier attempt's lost result). */
    private async adoptListed(machine: ProviderMachine, target: ProviderRunnerTarget): Promise<boolean> {
        const listed = await this.list(target);
        const found = listed?.find(entry => entry.tags['propr-instance'] === this.deps.instanceId && entry.tags['propr-provisioning-id'] === machine.provisioningId);
        if (!found) return false;
        logger.info({ runner: machine.runner, provisioningId: machine.provisioningId, machineId: found.machineId }, '[runner-providers] Adopted the machine an earlier provision attempt created');
        await this.started(machine, found.machineId, machine.runnerId);
        return true;
    }

    private async list(target: ProviderRunnerTarget): Promise<PluginRunnerListedMachine[] | null> {
        const run = await this.call(target, target.provider.handlers.list, { kind: 'runner_list', provider: target.provider.id, instance: this.deps.instanceId, settings: target.config.settings });
        if (run.outcome !== 'succeeded') {
            logger.warn({ runner: target.definition.id, error: run.error }, '[runner-providers] list failed');
            return null;
        }
        return parsePluginRunnerListResult(run.result);
    }

    /**
     * Destroy a machine: marks it `destroying` (it takes no new runs) and calls
     * `destroy`. A failure keeps it `destroying` with a retry time; the
     * operators are told once it failed several times.
     */
    async destroy(machine: ProviderMachine, reason: ProviderMachineDestroyReason, detail?: string): Promise<void> {
        if (machine.state === 'destroyed') return;
        if (machine.state !== 'destroying') {
            if (!await this.store.markDestroying(machine.provisioningId, reason)) return;
            await this.destroyMarked(machine, reason, detail);
            return;
        }
        const current = await this.store.get(machine.provisioningId);
        if (current) await this.attemptDestroy(current);
    }

    /** A machine this worker just marked `destroying`: log it and call `destroy`. */
    private async destroyMarked(machine: ProviderMachine, reason: ProviderMachineDestroyReason, detail?: string): Promise<void> {
        logger.info({ runner: machine.runner, provisioningId: machine.provisioningId, machineId: machine.machineId, reason, detail }, '[runner-providers] Destroying machine');
        const current = await this.store.get(machine.provisioningId);
        if (current) await this.attemptDestroy(current);
    }

    private async attemptDestroy(machine: ProviderMachine): Promise<void> {
        const manifest = await this.deps.manifest(machine.pluginId).catch(() => undefined);
        const provider = manifest?.id === machine.pluginId
            ? manifest.contributes.runnerProviders.find(p => p.id === machine.providerId) : undefined;
        const attempt = machine.destroyAttempts + 1;
        const now = this.now();
        let error: string | null = null;
        if (!provider) error = `plugin ${machine.pluginId} no longer has runner provider ${machine.providerId}`;
        else {
            const run = await this.call({ config: { plugin: machine.pluginId } as ProviderRunnerConfig }, provider.handlers.destroy, {
                kind: 'runner_destroy', provider: provider.id, provisioningId: machine.provisioningId, machineId: machine.machineId, settings: machine.settings, attempt,
            });
            if (run.outcome !== 'succeeded') error = run.error ?? 'destroy failed';
        }
        if (error === null) {
            if (await this.store.transition(machine.provisioningId, ['destroying'], { state: 'destroyed', slot: null, instance_slot: null, destroyed_at: now, destroy_attempts: attempt, next_attempt_at: null })) {
                logger.info({ runner: machine.runner, provisioningId: machine.provisioningId, machineId: machine.machineId, reason: machine.destroyReason }, '[runner-providers] Machine destroyed');
                announceMachine(machine, 'machine_destroyed', 'destroyed');
            }
            if (machine.runnerId) await this.deps.retireMachineRunner(machine.runnerId).catch(failure => logger.warn({ runnerId: machine.runnerId, error: (failure as Error).message }, '[runner-providers] Could not retire the runner of a destroyed machine'));
            this.kick();
            return;
        }
        await this.store.transition(machine.provisioningId, ['destroying'], { destroy_attempts: attempt, last_error: clipError(error), last_error_at: now, next_attempt_at: now + providerRetryDelayMs(attempt) });
        logger.error({ runner: machine.runner, provisioningId: machine.provisioningId, machineId: machine.machineId, attempt, error }, '[runner-providers] Destroy failed; the machine may keep costing money until a retry succeeds');
        if (attempt === DESTROY_FAILURE_NOTICE_AFTER && this.deps.notifyDestroyFailure) {
            const failed = await this.store.get(machine.provisioningId);
            if (failed) await this.deps.notifyDestroyFailure(failed).catch(notice => logger.warn({ error: (notice as Error).message }, '[runner-providers] Could not notify the operators of a failed destroy'));
        }
    }

    /** Retry the destroys that are due. */
    private async retryDestroys(): Promise<void> {
        const now = this.now();
        for (const machine of (await this.store.live()).filter(m => m.state === 'destroying' && (m.nextAttemptAt ?? 0) <= now)) await this.attemptDestroy(machine);
    }

    /**
     * Ask each provider for the machines it has for this instance and destroy
     * those this instance no longer tracks (unknown, or already destroyed). A
     * machine whose tags do not name this instance is never touched.
     */
    async reapOrphans(targets?: ProviderRunnerTarget[]): Promise<number> {
        const all = targets ?? (await this.targets()).targets;
        // One list per provider and settings: several runners may share them.
        const seen = new Set<string>();
        let destroyed = 0;
        for (const target of all) {
            const key = JSON.stringify([target.config.plugin, target.provider.id, target.config.settings]);
            if (seen.has(key)) continue;
            seen.add(key);
            const listed = await this.list(target);
            if (!listed) continue;
            for (const entry of listed) {
                if (entry.tags['propr-instance'] !== this.deps.instanceId) continue;
                const provisioningId = entry.tags['propr-provisioning-id'];
                const tracked = provisioningId ? await this.store.get(provisioningId) : null;
                if (tracked && tracked.state !== 'destroyed') {
                    if (tracked.state === 'provisioning' && !tracked.machineId && belongsToProvider(tracked, target)) await this.started(tracked, entry.machineId, tracked.runnerId);
                    continue;
                }
                if (entry.state === 'gone') continue;
                logger.warn({ runner: target.definition.id, machineId: entry.machineId, provisioningId }, '[runner-providers] Destroying a machine this instance no longer tracks');
                const run = await this.call(target, target.provider.handlers.destroy, {
                    kind: 'runner_destroy', provider: target.provider.id, provisioningId: provisioningId ?? '', machineId: entry.machineId, settings: target.config.settings, attempt: 1,
                });
                if (run.outcome === 'succeeded') destroyed++;
                else logger.error({ runner: target.definition.id, machineId: entry.machineId, error: run.error }, '[runner-providers] Could not destroy an orphaned machine; the next list retries');
            }
        }
        return destroyed;
    }
}
