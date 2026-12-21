/**
 * Provider-backed runners as an agent runtime (kind `plugin`).
 *
 * The runner definition is the parent of the individual runners its machines
 * enrol: placement and the admission ledger see the parent (its operator
 * `limit` bounds its concurrent runs), and a run admitted to it is started on
 * a ready machine's enrolled runner through that runner's own remote runtime.
 * A run admitted while no machine has room waits with the startup step
 * "Starting a machine" (the controller starts one within the runner's
 * maximum); the wait is added to the run's `provisioningMs`.
 *
 * Runs never pass through the plugin: the machine's runner receives them,
 * with their repository tokens and agent credentials, over its own connection.
 */
import { PassThrough } from 'node:stream';
import { PLUGIN_PROVIDER_AGENT_RUNTIME, parseProviderRunnerConfig, type AgentRunnerDefinition, type PluginRunnerProvider } from '@propr/shared';
import type { ExecutionResult } from '../../claude/docker/dockerExecutor.js';
import logger from '../../utils/logger.js';
import type { AgentRunOptions } from '../../agents/runtime/dockerRuntime.js';
import { isRemoteAgentType } from '../../agents/runtime/remoteRunMounts.js';
import { unsupportedRemoteRunnerMount } from '../../agents/runtime/remote/remoteRunLaunch.js';
import { remoteRunnerCliVersionRefusal } from '../../agents/runtime/remote/remoteRunnerImage.js';
import { recordRemoteRunTimeline, type RemoteRunTimelineRecorder } from '../../agents/runtime/remote/remoteRunTimeline.js';
import { RemoteRunnerRuntime } from '../../agents/runtime/remoteRunnerRuntime.js';
import { RemoteLoginCleanupError, type RemoteLoginProcess, type RemoteLoginRequest } from '../../agents/runtime/remoteLogin.js';
import type {
    AgentExecutionAdmission, AgentRunConfigSelection, AgentRunConfigSpec, AgentRunHandle, AgentRunInspection, AgentRunLiveness, AgentRunSpec,
    AgentRuntime, AgentRuntimeAdmission, AgentRuntimeCapabilities, AgentRuntimeCapacity,
} from '../../agents/runtime/types.js';
import type { RunnerProviderController } from './runnerProviderController.js';

export { PLUGIN_PROVIDER_AGENT_RUNTIME };

/** The runner capabilities a provider's declared capabilities give, over those of a remote runner. */
export function providerRunnerCapabilities(provider: Pick<PluginRunnerProvider, 'capabilities'> | undefined, base: AgentRuntimeCapabilities = RemoteRunnerRuntime.capabilities): AgentRuntimeCapabilities {
    const add = new Set(provider?.capabilities.add ?? []);
    const remove = new Set(provider?.capabilities.remove ?? []);
    const capabilities: AgentRuntimeCapabilities = { ...base };
    if (add.has('restricted-network')) capabilities.supportsRestrictedNetwork = true;
    if (remove.has('restricted-network')) capabilities.supportsRestrictedNetwork = false;
    if (remove.has('runtime-packages')) capabilities.supportsRuntimePackages = false;
    if (remove.has('catalog-mcp') && capabilities.extensions) capabilities.extensions = Object.freeze({ ...capabilities.extensions, catalogMcp: false });
    return capabilities;
}

export interface ProviderRunnerRuntimeDeps {
    controller(): Promise<RunnerProviderController>;
    /** The provider the definition names, from the manifests loaded (synchronous: capabilities are read synchronously). */
    provider(plugin: string, provider: string): PluginRunnerProvider | undefined;
    /** The remote runtime of a machine's enrolled runner. */
    machineRuntime(runnerId: string, parent: AgentRunnerDefinition, provider: PluginRunnerProvider | undefined): AgentRuntime<AgentRunOptions, ExecutionResult> & { admission?: AgentRuntimeAdmission };
    timeline?: RemoteRunTimelineRecorder;
    /** How often a run renews its claim on its machine. Default one minute. */
    renewMs?: number;
}

const MACHINE_STEP = 'machine';

export class ProviderRunnerRuntime implements AgentRuntime<AgentRunOptions, ExecutionResult> {
    readonly kind = PLUGIN_PROVIDER_AGENT_RUNTIME;
    readonly unsupportedMount = unsupportedRemoteRunnerMount;
    /** The machine runner each execution handle (a remote run id) was started on, in this process. */
    private readonly handles = new Map<string, string>();
    private readonly tasks = new Map<string, number>();
    private closing = false;

    readonly admission: AgentRuntimeAdmission = {
        boundary: 'dispatch',
        identity: async () => `provider:${this.runner.id}`,
        // The machines are this runner's own: a recovery finds their runs through each machine's runner.
        assertEmpty: async () => {},
        removeExecution: handle => this.removeExecution(handle),
        confirmExecutionGone: handle => this.confirmExecutionGone(handle),
    };

    constructor(readonly runner: AgentRunnerDefinition, private readonly deps: ProviderRunnerRuntimeDeps) {}

    private get provider(): PluginRunnerProvider | undefined {
        const parsed = parseProviderRunnerConfig(this.runner.settings);
        return 'config' in parsed ? this.deps.provider(parsed.config.plugin, parsed.config.provider) : undefined;
    }

    get capabilities(): AgentRuntimeCapabilities {
        return providerRunnerCapabilities(this.provider);
    }

    unsupportedAgentConfig(config: AgentRunConfigSelection | null, spec: AgentRunConfigSpec): string | undefined {
        if (!isRemoteAgentType(spec.profile.agentType)) return 'Provider-backed runners run Claude Code, Codex, Antigravity, OpenCode, Mistral Vibe and Pi';
        return remoteRunnerCliVersionRefusal(config);
    }

    /** Every machine at its maximum: `maxMachines` × the runs one machine holds. */
    async capacity(): Promise<AgentRuntimeCapacity> {
        const parsed = parseProviderRunnerConfig(this.runner.settings);
        if ('error' in parsed) return { limit: 0, source: parsed.error };
        const perMachine = this.provider?.mode === 'ephemeral' ? 1 : parsed.config.runsPerMachine;
        return { limit: parsed.config.maxMachines * perMachine, source: `provider runner: at most ${parsed.config.maxMachines} machine(s) × ${perMachine} run(s)` };
    }

    async inspectTaskLiveness(taskId: string): Promise<AgentRunLiveness> {
        return (this.tasks.get(taskId) ?? 0) > 0 ? 'running' : 'unavailable';
    }

    async close(): Promise<void> {
        this.closing = true;
    }

    /** The runtimes of the machines that may hold `handle`: the one it started on here, else every live machine of this runner. */
    private async machineRuntimesFor(handle: string) {
        const known = this.handles.get(handle);
        const runnerIds = known ? [known] : (await (await this.deps.controller()).store.live(this.runner.id)).flatMap(m => (m.runnerId ? [m.runnerId] : []));
        return runnerIds.map(id => this.deps.machineRuntime(id, this.runner, this.provider));
    }

    /**
     * Confirms `handle` gone from every machine that may hold it. A machine that does not hold
     * it says so, but that confirms nothing about another one: while any candidate cannot be
     * reached (an unknown handle after a restart is searched on every live machine) the removal
     * stays unconfirmed. No live machine left means every one was destroyed, the run with it.
     */
    private async removeExecution(handle: string): Promise<void> {
        const failures: unknown[] = [];
        const runtimes = await this.machineRuntimesFor(handle);
        for (const runtime of runtimes) {
            try { await runtime.admission?.removeExecution(handle); } catch (error) { failures.push(error); }
        }
        if (failures.length) throw failures[0];
    }

    private async confirmExecutionGone(handle: string): Promise<void | 'lease_elapsed'> {
        const known = this.handles.get(handle);
        // Not started here (or this process restarted): confirmed only as a removal would be.
        if (!known) return this.removeExecution(handle);
        const admission = this.deps.machineRuntime(known, this.runner, this.provider).admission;
        try { return await admission?.confirmExecutionGone?.(handle); } finally { this.handles.delete(handle); }
    }

    /**
     * An interactive agent login on one of this runner's machines: a machine is claimed (started when none
     * has room, which takes as long as for a run), the login runs on its enrolled runner, and the claim is
     * released when the login closes, so an ephemeral machine is destroyed right after.
     */
    async startLogin(request: RemoteLoginRequest, options: { image?: string } = {}): Promise<RemoteLoginProcess> {
        if (this.closing) throw new Error(`The runtime of runner ${this.runner.id} is closed`);
        const controller = await this.deps.controller();
        request.signal.throwIfAborted();
        request.onProgress?.(`Starting a machine on runner ${this.runner.id} (this can take a few minutes)…`);
        const acquired = await controller.acquire(this.runner.id, { signal: request.signal });
        const machineRunner = acquired.machine.runnerId!;
        request.onProgress?.(`Machine ready after ${Math.round(acquired.waitedMs / 1000)} s (runner ${machineRunner}).`);
        const renew = setInterval(() => { void controller.renew(acquired.claimId).catch(() => {}); }, this.deps.renewMs ?? 60_000);
        renew.unref?.();
        let released: Promise<void> | undefined;
        const stopRenewing = () => clearInterval(renew);
        const release = (): Promise<void> => released ??= (async () => {
            stopRenewing();
            await controller.release(acquired.claimId);
        })().catch(() => {
            released = undefined;
            throw new RemoteLoginCleanupError(release);
        });
        try {
            request.signal.throwIfAborted();
            const runtime = this.deps.machineRuntime(machineRunner, this.runner, this.provider) as Partial<Pick<RemoteRunnerRuntime, 'startLogin'>>;
            if (typeof runtime.startLogin !== 'function') throw new Error(`The machine of runner ${this.runner.id} cannot run a login`);
            return await runtime.startLogin(request, { ...options, exclusiveMachine: acquired.machine.mode === 'ephemeral', location: `runner ${this.runner.id} (machine runner ${machineRunner})`, onClosing: stopRenewing, onClose: release });
        } catch (error) {
            stopRenewing();
            // The outstanding removal knows how to release the claim once the run is gone.
            if (!(error instanceof RemoteLoginCleanupError)) await release();
            throw error;
        }
    }

    start(spec: AgentRunSpec, options: AgentRunOptions = {}): AgentRunHandle<ExecutionResult> {
        if (this.closing) throw new Error(`The runtime of runner ${this.runner.id} is closed`);
        const runner = this.runner;
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const cancel = new AbortController();
        const admission = options.executionAdmission;
        const signal = AbortSignal.any([cancel.signal, options.signal, admission?.signal].filter((s): s is AbortSignal => !!s));
        const timeline = this.deps.timeline ?? recordRemoteRunTimeline;
        const record = (status: 'started' | 'completed' | 'failed', reason: string, detail?: string) => {
            logger.info({ runner: runner.id, run: spec.name, taskId: options.taskId, step: MACHINE_STEP, status }, reason);
            if (options.taskId && !options.costCapExempt) void timeline(options.taskId, reason, { event: 'agent.runner.startup', runner: runner.id, run: spec.name, step: MACHINE_STEP, status, ...(detail ? { detail } : {}) }).catch(() => {});
        };
        let inner: AgentRunHandle<ExecutionResult> | undefined;
        let settled = false;
        if (options.taskId) this.tasks.set(options.taskId, (this.tasks.get(options.taskId) ?? 0) + 1);
        const handles = this.handles;
        const run = (async (): Promise<ExecutionResult> => {
            const controller = await this.deps.controller();
            stderr.write(`Starting a machine on runner ${runner.id}\n`);
            record('started', `Starting a machine on runner ${runner.id}`);
            let acquired: Awaited<ReturnType<RunnerProviderController['acquire']>>;
            try {
                acquired = await controller.acquire(runner.id, { signal });
            } catch (error) {
                record('failed', `Could not start a machine on runner ${runner.id}: ${(error as Error).message}`, (error as Error).message);
                throw error;
            }
            const machineRunner = acquired.machine.runnerId!;
            record('completed', `Machine ready on runner ${runner.id} after ${Math.round(acquired.waitedMs / 1000)} s (runner ${machineRunner})`, machineRunner);
            const renew = setInterval(() => { void controller.renew(acquired.claimId).catch(() => {}); }, this.deps.renewMs ?? 60_000);
            renew.unref?.();
            try {
                const machineRuntime = this.deps.machineRuntime(machineRunner, runner, this.provider);
                // The holder stays charged to the parent; the handle is noted so removal reaches the right machine.
                const charged: AgentExecutionAdmission | undefined = admission && {
                    runner: admission.runner, ...(admission.runnerShared !== undefined ? { runnerShared: admission.runnerShared } : {}),
                    attach: async handle => { handles.set(handle, machineRunner); await admission.attach(handle); },
                    confirmHeld: () => admission.confirmHeld(), signal: admission.signal,
                };
                signal.throwIfAborted();
                inner = machineRuntime.start(spec, { ...options, ...(charged ? { executionAdmission: charged } : {}) });
                inner.stdout.pipe(stdout);
                inner.stderr.pipe(stderr);
                const result = await inner.wait();
                if (result.computeUsage) result.computeUsage = { ...result.computeUsage, provisioningMs: (result.computeUsage.provisioningMs ?? 0) + acquired.waitedMs };
                return result;
            } finally {
                clearInterval(renew);
                const removed = await controller.release(acquired.claimId).catch(error => {
                    logger.warn({ runner: runner.id, error: (error as Error).message }, '[runner-providers] Could not release the run\'s machine claim');
                });
                if (removed && options.taskId && !options.costCapExempt) {
                    await timeline(options.taskId, 'Provider confirmed the ephemeral machine is gone', {
                        event: 'agent.runner.teardown', runner: runner.id, run: spec.name, outcome: 'provider_machine_removed',
                    }).catch(() => {});
                }
            }
        })().finally(() => {
            settled = true;
            if (options.taskId) {
                const left = (this.tasks.get(options.taskId) ?? 1) - 1;
                if (left > 0) this.tasks.set(options.taskId, left); else this.tasks.delete(options.taskId);
            }
            if (!inner) { stdout.end(); stderr.end(); }
        });
        run.catch(() => {});
        return {
            spec, stdout, stderr,
            wait: () => run,
            stop: async (stopSignal, timeoutMs) => { if (inner) await inner.stop(stopSignal, timeoutMs); else cancel.abort(new Error('The run was stopped while its machine was starting')); },
            interrupt: () => { if (inner?.interrupt) inner.interrupt(); else if (!inner) cancel.abort(new Error('The run was interrupted while its machine was starting')); },
            inspect: async (): Promise<AgentRunInspection> => (inner ? inner.inspect() : { liveness: settled ? 'stopped' : 'running', name: spec.name, diagnostics: ['Starting a machine'] }),
            isAlive: async () => (inner ? inner.isAlive() : !settled),
        };
    }
}

/** A remote runtime for a provisioned machine's enrolled runner, configured like its parent. */
export function providerMachineRuntime(runnerId: string, parent: AgentRunnerDefinition, provider: PluginRunnerProvider | undefined, environment: NodeJS.ProcessEnv): RemoteRunnerRuntime {
    const add = provider?.capabilities.add ?? [];
    const remove = provider?.capabilities.remove ?? [];
    return new RemoteRunnerRuntime({
        runnerId, definitionId: parent.id,
        environment: remove.includes('catalog-mcp') ? { ...environment, PROPR_REMOTE_RUNNER_CATALOG_MCP: '0' } : environment,
        serviceEnforcesAllowlist: add.includes('restricted-network'),
        ...(remove.includes('runtime-packages') ? { loadPackages: async () => [] } : {}),
    });
}
