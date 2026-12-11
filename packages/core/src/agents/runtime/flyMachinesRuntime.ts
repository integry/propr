import { setTimeout as delay } from 'node:timers/promises';
import { isAgentLoginSupported } from '@propr/shared';
import { admitCostExecution, refuseCostExecution, settleCostCapStop } from '../../claude/docker/dockerCostCap.js';
import logger from '../../utils/logger.js';
import { repositoryWorkflowExecution } from '../../workflow/workflowExecution.js';
import { getExecutionOwnershipContext } from '../../claude/docker/dockerExecutionOwnership.js';
import { settleTimeoutStop, settleWatchdogStop } from '../../claude/docker/dockerExecutionSettlement.js';
import type { ExecutionResult } from '../../claude/docker/dockerExecutor.js';
import { startLiveOutputStreaming } from '../../claude/docker/dockerLiveOutputStreaming.js';
import { assertNativeLogAdmission } from '../../diagnostics/managedLogRuntime.js';
import { extensionLaunchForRun } from '../../extensions/extensionLaunchContext.js';
import { extensionLaunchRefusal } from './extensionCapabilities.js';
import { MAX_PROVIDER_OUTPUT_BYTES } from '../impl/utils/boundedProviderOutput.js';
import { LazyOutputStreams, type AgentRunOptions } from './dockerRuntime.js';
import { MachinesClient, type MachinesApi } from './fly/api.js';
import { FlyMachineSlot, flySlotCharge } from './fly/capacity.js';
import { flyConfig, type FlyConfig } from './fly/config.js';
import { FlyRunnerCapacity, type FlyMachinesRunner, type FlyRunnerUsage } from './fly/flyRunnerCapacity.js';
import { FlyPackageImages } from './fly/derivedImage.js';
import { createFlyAgentMachine, dispatchFlyRun, flyDispatchUsage } from './fly/dispatch.js';
import { applyOutputDiagnostics, OUTPUT_READ_LIMIT, scanFile, WorkspaceFiles } from './fly/files.js';
import { prepareLaunch, unsupportedFlyAgentType, unsupportedFlyMount } from './fly/launch.js';
import { flyCliVersionRefusal } from './fly/flyCliVersions.js';
import { RUN } from './fly/wrapper.js';
import { flyLogDisplay } from './fly/logDisplay.js';
import { probe, waitForExit } from './fly/exitPoll.js';
import { FlyRunCredentials } from './fly/credentialRecovery.js';
import { flyRecoveryTarget, inspectFlyTaskLiveness, ownFlyMachine, startOrphanedFlyAgentMachineSweeps, sweepOrphanedFlyAgentMachines } from './fly/orphans.js';
import { FlyStartInstalls, POLL_FAILURE_TOLERANCE } from './fly/startInstalls.js';
import type { AgentRuntimePackageLoader } from './agentRuntimePackageIndex.js';
import { remoteRuntimePackageSource } from './agentRuntimeRemotePackages.js';
import { startRunPipeline } from './runPipeline.js';
import { startupStep } from './startupStep.js';
import { rejectInterruptedBeforeStart } from './remoteRunStop.js';
import type { AgentRunConfigSelection, AgentRunConfigSpec, AgentRunHandle, AgentRunLiveness, AgentRunSpec, AgentRuntime, AgentRuntimeCapacity } from './types.js';
import { flyRuntimeAdmission } from './fly/flyAdmission.js';
import type { RemoteLoginProcess, RemoteLoginRequest } from './remoteLogin.js';
import { isRemoteAgentType } from './remoteRunMounts.js';
import type { AgentType } from '../types.js';

/** Whether the agent has an interactive login on Fly Machines. */
export const flyLoginSupported = (type: AgentType): boolean => isRemoteAgentType(type) && isAgentLoginSupported(type);

// Operator catalog executables are not part of the Fly image contract: those servers stay refused (explicit) or dropped (auto-applied).
const FLY_EXTENSION_CAPABILITIES = Object.freeze({ skills: true, remoteMcp: true, packageMcp: true, catalogMcp: false });

export class FlyMachinesRuntime implements AgentRuntime<AgentRunOptions, ExecutionResult> {
    readonly kind = 'fly-machines';
    // Skill bundles travel as Machine files and URL MCP servers through the extension gateway.
    // Runtime packages run from a derived image (or are installed at Machine start); package servers are installed by root at Machine start, before the agent.
    static readonly capabilities = { extensions: FLY_EXTENSION_CAPABILITIES, supportsRuntimePackages: true, supportsBindMounts: false, supportsRestrictedNetwork: false,
        supportsMcpPrivateNetwork: false, supportsMcpReachableUrl: true, reattach: false, workspaceTransports: ['clone', 'none'] as const };
    readonly capabilities = FlyMachinesRuntime.capabilities;
    readonly unsupportedMount = unsupportedFlyMount;

    /** Admitted at dispatch; see `flyRuntimeAdmission`. */
    readonly admission = flyRuntimeAdmission(() => this.client ?? new MachinesClient(flyConfig(this.environment)), () => flyConfig(this.environment).app);

    private readonly images: FlyPackageImages | undefined;
    private readonly limits: FlyRunnerCapacity;

    constructor(private readonly client?: MachinesApi, private readonly environment = process.env,
        // The list Fly Machines accepted. It is re-checked against the agent image's package index before
        // a Machine is created to install it (a build or a start-time install), not when a derived image already has it.
        private readonly loadPackages: AgentRuntimePackageLoader = remoteRuntimePackageSource('fly-machines'),
        // Configured runtime packages run from a derived image built once per base image and list. A
        // custom Machines client comes without the registry, so its runs install them at Machine start.
        // `runner`: the runner served (its id and operator limit); `usage`: a test seam for its usage set.
        options: FlyPackageImages | { images?: FlyPackageImages; runner?: FlyMachinesRunner; usage?: FlyRunnerUsage } = {}) {
        const settings = options instanceof FlyPackageImages ? { images: options } : options;
        this.images = 'images' in settings ? settings.images : client ? undefined : new FlyPackageImages();
        this.limits = new FlyRunnerCapacity(environment, settings.runner, settings.usage, () => this.client ?? new MachinesClient(flyConfig(this.environment)));
    }

    /** Inferred from `PROPR_FLY_MACHINES_MAX` (unlimited without it); see `FlyRunnerCapacity.capacity`. */
    capacity(): Promise<AgentRuntimeCapacity> {
        return this.limits.capacity();
    }

    /** The run configuration, with the runner's shared usage set while agent-run admission is on. */
    private config(): FlyConfig {
        return this.limits.config();
    }

    unsupportedAgentConfig(config: AgentRunConfigSelection | null, spec: AgentRunConfigSpec) {
        const refusal = unsupportedFlyAgentType(spec.profile.agentType);
        if (refusal) return refusal;
        return flyCliVersionRefusal(config);
    }

    /** Stops the periodic orphan sweep `initialize` started. */
    private stopSweeps?: () => void;

    /**
     * Worker startup: ends agent Machines an earlier worker process left without anyone to collect them
     * (see `sweepOrphanedFlyAgentMachines`), then keeps sweeping periodically until `close`, independent
     * of which job path picks an interrupted task up again. Launches sweep too; without Fly settings this does nothing.
     */
    async initialize() {
        if (this.stopSweeps) return;
        const sweeps = startOrphanedFlyAgentMachineSweeps(this.client, this.environment);
        this.stopSweeps = sweeps?.stop;
        await sweeps?.first;
    }

    async close() {
        this.stopSweeps?.(); this.stopSweeps = undefined;
        this.limits.close();
    }

    async inspectTaskLiveness(taskId: string): Promise<AgentRunLiveness> {
        return inspectFlyTaskLiveness(flyRecoveryTarget(this.client, this.environment), taskId);
    }

    /**
     * An interactive provider login on an ephemeral Machine from PROPR_FLY_IMAGE. It holds a
     * PROPR_FLY_MACHINES_MAX slot and is destroyed when the returned process is closed.
     */
    async startLogin(request: RemoteLoginRequest): Promise<RemoteLoginProcess> {
        if (!flyLoginSupported(request.agentType)) throw new Error(`Fly Machines cannot run the ${request.agentType} login`);
        const config = this.config();
        const { startFlyLogin } = await import('./fly/flyLogin.js');
        return startFlyLogin(this.client ?? new MachinesClient(config), config, request);
    }

    /**
     * Destroys the login and usage-probe Machines (`propr-login-*`) that an
     * earlier or crashed process left behind, so they stop holding
     * PROPR_FLY_MACHINES_MAX slots until their backstop ends. Run at startup;
     * each login and probe also sweeps before it takes a slot. Returns how
     * many were destroyed: 0 when Fly Machines is not configured. Never throws.
     */
    async reclaimLeftoverLogins(): Promise<number> {
        let config: ReturnType<typeof flyConfig>;
        try { config = flyConfig(this.environment); } catch { return 0; }
        const { reclaimLeftoverLoginMachines } = await import('./fly/flyLogin.js');
        return reclaimLeftoverLoginMachines(this.client ?? new MachinesClient(config), config);
    }

    start(spec: AgentRunSpec, options: AgentRunOptions = {}): AgentRunHandle<ExecutionResult> {
        // Library items arrive filtered for this runtime; refuse a launch that still carries a class it cannot apply.
        const extension = extensionLaunchForRun(this.kind, [], { ...options, agentRun: { spec } });
        const extensionRefusal = extension && extensionLaunchRefusal(this, extension.requires);
        if (extensionRefusal) throw extensionRefusal;
        if ((spec.network.mode !== 'bridge' && !(spec.workspace.mode === 'none' && spec.network.mode === 'none')) || spec.network.restriction || spec.network.policy?.mode === 'restricted' ||
            spec.mcpGrant?.network || spec.mcpGrant?.transport === 'private-network') throw new Error('Fly Machines requires open networking and a reachable MCP URL');
        assertNativeLogAdmission(options.diagnostics);
        const config = this.config();
        // Credentials recovered from an orphaned Machine after this point make the ones staged here stale (see execute).
        const credentials = new FlyRunCredentials(name => prepareLaunch(spec, options, config, { extension, name }), { app: config.app, provider: spec.profile.agentType, taskId: options.taskId, run: spec.name });
        let prepared = credentials.prepared;
        const api = this.client ?? new MachinesClient(config, credentials.secrets);
        const ownership = getExecutionOwnershipContext();
        const external = AbortSignal.any([options.signal, ownership?.signal, options.executionAdmission?.signal].filter((s): s is AbortSignal => !!s));
        const workspace = new WorkspaceFiles();
        const output = new LazyOutputStreams();
        const forced = new AbortController();
        const logs = new AbortController();
        let id: string | undefined;
        let exited = false;
        let settled = false;
        let stopping: NodeJS.Signals | undefined;
        let graceTimer: NodeJS.Timeout | undefined;
        let timeoutTimer: NodeJS.Timeout | undefined;
        let timedOut = false;
        let costMessage: string | undefined;
        let callbackError: unknown;
        let admissionLost: unknown;
        const hasWorkspaceResult = spec.workspace.mode === 'clone';
        let workspaceSafeToDestroy = !hasWorkspaceResult;
        let credentialsPending = !!prepared.credentialPath;
        let keepLocalBundle = false;
        const { admitted, nestedShared } = flySlotCharge(options.executionAdmission, config);
        const slot = new FlyMachineSlot(api, config, prepared.launch.name, { run: spec.name, holder: admitted, refuse: nestedShared });
        const machineLocation = () => `Fly app ${config.app}, Machine ${id}, ${RUN}/workspace`;
        const credentialRecovery = () => `Recover credentials from Fly app ${config.app}, Machine ${id}, ${prepared.credentialPath}`;
        let destroyed: Promise<void> | undefined;
        let released: Promise<void> | undefined;
        const reads = new Set<Promise<Buffer | null>>();
        const callbacks: Promise<void>[] = [];
        const timeout = options.timeout ?? 300_000;
        const preserve = options.preserveOutputOnTimeout ?? false;

        // Keep one cleanup owner across wait, stop and release, including after settlement.
        const retryCleanup = async (machine: string, action: string, perform: () => Promise<void>) => {
            try { await perform(); }
            catch (error) {
                logger.warn({ app: config.app, machine, action, err: error }, 'Fly Machine cleanup failed; retrying');
                const retry = delay(5000, undefined, { ref: !exited }).then(() => retryCleanup(machine, action, perform));
                if (!exited) await retry;
            }
        };
        const destroy = () => {
            const machine = id;
            if (machine && workspaceSafeToDestroy && !credentialsPending)
                // The capacity slot is freed by the deletion that succeeds, including a background
                // retry after the run settled, so a Machine still awaiting deletion keeps counting. Fly
                // confirming the Machine gone after a failed deletion also frees it and ends the retries.
                return destroyed ??= retryCleanup(machine, 'destroy', () => slot.destroy(machine));
        };
        let mayHaveStarted = false;
        // Set by interrupt (a goal boundary): a started agent is signalled and its results come back.
        let interrupted = false;
        let disown = () => {};
        const requestStop = (signal: NodeJS.Signals = 'SIGTERM', grace = 10_000) => {
            if (exited || stopping || settled) return false;
            stopping = credentialsPending && signal === 'SIGKILL' ? 'SIGTERM' : signal;
            if (!mayHaveStarted) { forced.abort(); return true; }
            if (id) void api.signal(id, stopping).catch(() => {});
            graceTimer = setTimeout(() => forced.abort(), Math.max(stopping !== signal ? 5000 : 0, grace));
            return true;
        };
        const abort = () => { requestStop(); };
        external.addEventListener('abort', abort, { once: true });
        const runOptions = { ...options, agentRun: { spec } };
        const execute = async (): Promise<ExecutionResult> => {
            external.throwIfAborted();
            const refusal = await admitCostExecution(this.kind, [], runOptions);
            if (refusal) return refuseCostExecution(refusal, preserve);
            external.throwIfAborted();
            if (stopping) throw new Error('Fly run stopped before creation');
            // Admission: record the Machine's unique launch name before it can exist. The Machine
            // is created inert (its agent waits on the start gate); the gate opens only after
            // `confirmHeld` below, so a Machine whose create outlived a recovery never runs.
            await options.executionAdmission?.attach(prepared.launch.name);
            const signal = AbortSignal.any([external, forced.signal]);
            const beforeCreation = (error: unknown): never => { external.throwIfAborted(); throw stopping ? new Error('Fly run stopped before creation') : error; };
            // Orphans of a lost worker would otherwise keep their Machines, and Fly capacity, until their guests give up.
            // One may hold this login's only valid token, which its recovery (this sweep, or a task's liveness check)
            // is writing back: the credentials are staged again once it is back.
            prepared = await startupStep(signal, () => credentials.beforeDispatch(() => sweepOrphanedFlyAgentMachines(api, config.app))).catch(beforeCreation);
            // Compute time for every Fly run is measured from here: waiting for a derived image (or a
            // shared build that then failed) and for a capacity slot are part of the run, each its own field.
            const dispatchedAt = Date.now();
            const dispatch = await dispatchFlyRun({ images: this.images, loadPackages: this.loadPackages, api, config, prepared, signal, run: spec.name, slot, admitted, nestedShared })
                .catch(beforeCreation);
            let agentStartedAt: number | undefined;
            let installs = new FlyStartInstalls(spec.name, dispatch.image.selection.install, prepared.packageServers);
            external.throwIfAborted();
            if (stopping) throw new Error('Fly run stopped before creation');
            const failures: string[] = [];
            const started = startRunPipeline(runOptions, {
                liveOutput: false,
                incrementalCaptureCost: {
                    maxRecordBytes: OUTPUT_READ_LIMIT,
                    unreadable: () => {
                        const message = 'Fly stdout record exceeds the 16 MiB cost accounting limit';
                        if (!failures.includes(message)) failures.push(message);
                        requestStop();
                    },
                },
                command: this.kind, markerArgs: prepared.markerArgs, diagnosticArgs: [], secrets: prepared.secrets,
                attempt: ownership?.attemptGeneration, stopForWatchdog: () => requestStop(),
                stopForCostCap: message => { costMessage = message; requestStop(); },
                invokeExecutionCallback: cb => { callbacks.push(Promise.resolve().then(cb).catch(error => { callbackError = error; requestStop(); })); },
            });
            if (started.refusal) return started.refusal;
            const { pipeline } = started;
            const live = startLiveOutputStreaming({ ...runOptions, streamExtraOutput: undefined, onOverflow: () => {} }, () => '', () => '');
            const display = flyLogDisplay(prepared.secrets, (stream, text) => { output.write(stream, text); live?.[stream](text); },
                spec.profile.agentType === 'claude' ? text => pipeline.observeSession(text) : undefined);
            const missing: string[] = [];
            const truncated: string[] = [];
            // stdout is append-only. Commit each validated chunk independently so
            // a transient read failure resumes at the first unconsumed byte.
            let stdoutOffset = 0;
            const scanCostOutput = (machine: string, signal?: AbortSignal) =>
                scanFile(api, machine, RUN + '/stdout', { offset: stdoutOffset, signal, limit: Infinity,
                    consume: chunk => {
                        pipeline.write('stdout', chunk);
                        stdoutOffset += chunk.length;
                    },
                });
            const collectOutput = async (machineId: string) => {
                for (const stream of ['stdout', 'stderr'] as const) {
                    try {
                        const size = stream === 'stdout' && pipeline.hasCaptureCost ? await scanCostOutput(machineId)
                            : await scanFile(api, machineId, RUN + '/' + stream, {
                                consume: data => pipeline.write(stream, data), limit: OUTPUT_READ_LIMIT, tail: true,
                            });
                        if (size === null) missing.push(stream);
                        else if (size > MAX_PROVIDER_OUTPUT_BYTES) {
                            truncated.push(stream);
                            const needsHistory = stream === 'stderr' && prepared.markerArgs.length && repositoryWorkflowExecution.getStore();
                            if (size > OUTPUT_READ_LIMIT && needsHistory) missing.push(stream + ' prefix (16 MiB capture read limit)');
                        }
                    } catch { missing.push(stream); }
                }
            };
            const collectExitedMachine = async (machine: string) => {
                await collectOutput(machine);
                // Runtime home results (Vibe's usage export) that the provider's parsers read on the worker.
                await prepared.collectRuntimeFiles(api, machine);
                try {
                    if (hasWorkspaceResult) await workspace.collect(api, machine);
                    workspaceSafeToDestroy = true;
                } catch {
                    const recovery = 'Fly workspace result retrieval failed. Recover from ' + machineLocation();
                    failures.push(recovery);
                    logger.warn({ run: spec.name }, recovery);
                    await workspace.release();
                }
                try {
                    await prepared.commit(api, machine);
                    credentialsPending = false;
                    if (prepared.credentialPath) {
                        const marker = RUN + '/credential-pending';
                        const command = workspaceSafeToDestroy ? ['/bin/rm', '-f', marker] : ['/bin/mv', marker, RUN + '/workspace-pending'];
                        const ack = await api.exec(machine, command).catch(() => undefined);
                        if (ack?.exit_code !== 0) logger.warn({ machine }, 'Fly credential acknowledgement failed after write-back');
                    }
                } catch {
                    failures.push('Fly credential write-back failed. ' + credentialRecovery());
                }
                await destroy();
            };
            const recoverUnconfirmedExit = async (machine: string, running: boolean) => {
                const unstarted = !mayHaveStarted && !running;
                if (unstarted || (running && !credentialsPending)) {
                    if (unstarted) credentialsPending = false;
                    workspaceSafeToDestroy = true;
                    if (running) void api.signal(machine, 'SIGKILL').catch(() => {});
                    await destroy();
                } else {
                    // ALRM stops the child group while leaving an exited guest's files intact.
                    await retryCleanup(machine, 'stop command group', () => api.signal(machine, 'SIGALRM'));
                    const last = await probe(api, machine, AbortSignal.timeout(1500));
                    if (last && last[2] !== undefined) return Number(last[2]);
                    if (credentialsPending) failures.push(credentialRecovery());
                    if (hasWorkspaceResult) failures.push('Check for a workspace result at ' + machineLocation());
                }
                missing.push('status');
            };
            let exitCode = -1;
            try {
                // The physical launch boundary: revalidates the library items and activates the run's gateway grant.
                await extension?.beforeLaunch();
                let bootStart = Date.now();
                id = await createFlyAgentMachine({ api, images: this.images, prepared, dispatch,
                    // Each create attempt starts its own boot window; its provider timestamps can only move it earlier.
                    mayRetry: () => !stopping && !external.aborted, onAttempt: () => { bootStart = Date.now(); },
                    onBootStart: timestamp => { bootStart = Math.min(bootStart, timestamp); } });
                // Recovery in this process never treats a Machine it is still driving as orphaned.
                disown = ownFlyMachine(id);
                // A retry after a refused derived image may have selected the start-time install instead.
                installs = new FlyStartInstalls(spec.name, dispatch.image.selection.install, prepared.packageServers);
                void api.logs(id, display, logs.signal).catch(() => {});
                let usageFailureSince: number | undefined;
                const bootDeadline = bootStart + config.bootTimeout;
                // The agent never starts before the runtime packages and the run's package servers are installed.
                const code = stopping ? undefined : await waitForExit(api, id, forced.signal, {
                    bootDeadline,
                    bootTimeout: config.bootTimeout,
                    installDeadline: installs.installDeadline(bootDeadline),
                    async start(machine) {
                        if (stopping) return false;
                        await installs.readCompleted(api, machine, forced.signal);
                        // Admission fence: the Machine exists and stays inert behind its start gate, so a
                        // recovery from here on finds and destroys it. A recovery that ran while the create
                        // was still in flight saw no Machine and may have released the holder; then the
                        // holder is gone and the gate must never open.
                        try { await options.executionAdmission?.confirmHeld(); }
                        catch (error) { admissionLost = error; requestStop(); return false; }
                        // A lost exec response can still have opened the guest gate.
                        mayHaveStarted = true;
                        const response = await api.exec(machine, ['/usr/bin/touch', RUN + '/start'], forced.signal).catch(() => undefined);
                        if (response?.exit_code === 0) agentStartedAt ??= Date.now();
                        return response?.exit_code === 0;
                    },
                    activity() {
                        mayHaveStarted = true;
                        pipeline.watchdog.recordActivity();
                        if (!timeoutTimer) timeoutTimer = setTimeout(() => { timedOut = requestStop(); }, timeout);
                    },
                    async readUsage(machine) {
                        if (!pipeline.hasCaptureCost) return true;
                        try {
                            if (await scanCostOutput(machine, forced.signal) === null) throw new Error('Missing stdout');
                            usageFailureSince = undefined;
                            return true;
                        } catch {
                            // Retry from the committed cursor. If capture stays unreadable,
                            // end the chargeable execution while it can still be signalled.
                            usageFailureSince ??= Date.now();
                            if (Date.now() - usageFailureSince >= POLL_FAILURE_TOLERANCE && !stopping) {
                                failures.push('Fly stdout unavailable for live cost accounting');
                                requestStop();
                            }
                            return false;
                        }
                    },
                });
                clearTimeout(timeoutTimer);
                clearTimeout(graceTimer);
                logs.abort();
                if (code === 'install-failed') {
                    // Nothing ran as the agent: no workspace result or credentials to keep.
                    const failure = await installs.failure(api, id);
                    credentialsPending = false;
                    workspaceSafeToDestroy = true;
                    await destroy();
                    throw failure;
                }
                const confirmed = typeof code === 'number' ? code : await recoverUnconfirmedExit(id, code === 'running');
                if (typeof confirmed === 'number') {
                    exited = true;
                    exitCode = confirmed;
                    await collectExitedMachine(id);
                }
            } finally {
                logs.abort();
                pipeline.finishOutput({ disconnected: !exited || missing.length > 0, stdoutComplete: exited && !missing.includes('stdout') });
                const finalCost = await pipeline.finishCost();
                costMessage ??= finalCost ?? undefined;
                await Promise.all(callbacks);
                await pipeline.watchdog.settled();
                await pipeline.closeLive();
                await live?.close().catch(() => {});
            }
            if (callbackError) throw callbackError;
            if (admissionLost) throw admissionLost;
            const result: ExecutionResult = pipeline.result(exitCode);
            // Every Fly run on the same basis: wall time from dispatch, provisioning up to the agent start,
            // with the derived-image wait, the capacity queue and each start-time install (runtime packages,
            // package MCP servers) as their own fields.
            result.computeUsage = { runtime: this.kind, wallTimeMs: Date.now() - dispatchedAt,
                ...(agentStartedAt !== undefined && { provisioningMs: agentStartedAt - dispatchedAt }),
                ...flyDispatchUsage(dispatch, config),
                ...installs.usage(),
                cpuSeconds: null, peakMemoryBytes: null, avgMemoryBytes: null, costUsd: null, costSource: null };
            applyOutputDiagnostics(result, truncated, missing, failures);
            return new Promise((resolve, reject) => {
                if (costMessage) settleCostCapStop(costMessage, result, { preserveOutput: preserve, resolve, reject });
                else if (pipeline.watchdog.trip) settleWatchdogStop(pipeline.watchdog.trip, result, preserve, { resolve, reject });
                else if (timedOut) settleTimeoutStop(timeout, result, preserve, { resolve, reject });
                else if (external.aborted) reject(external.reason);
                else resolve(interrupted ? { ...result, interrupted: true } : result);
            });
        };
        // An interrupt before the agent could start ends the run before it does anything.
        const result = rejectInterruptedBeforeStart(spec.name, execute, () => interrupted && !mayHaveStarted && !external.aborted).finally(async () => {
            settled = true;
            disown();
            // Kept while credentials are pending: recovery collects them from the Machine later.
            if (!id || !credentialsPending) credentials.removeRecoveryRecord();
            clearTimeout(graceTimer);
            clearTimeout(timeoutTimer);
            external.removeEventListener('abort', abort);
            logs.abort();
            output.end();
            // A confirmed deletion frees the slot (see destroy). Only a run that never created a Machine
            // frees it now; a Machine kept for recovery, or one a lost create may have launched, keeps
            // its slot until Fly confirms it is gone.
            // Awaited: a Machine kept past an admitted run takes its usage entry before the run's holder is released.
            try { await destroy(); } finally { if (!destroyed) await slot.releaseUndeleted(id); }
        }).catch(async error => {
            // Transport cleanup calls release even when wait rejected before complete.
            keepLocalBundle = workspace.hasBundle;
            const recovery: string[] = [];
            if (keepLocalBundle) recovery.push('Recover the workspace bundle from ' + workspace.location);
            else {
                if (id && !workspaceSafeToDestroy) recovery.push('Check for a workspace result at ' + machineLocation());
                await workspace.release();
            }
            if (id && credentialsPending) recovery.push(credentialRecovery());
            if (!recovery.length) throw error;
            const instructions = recovery.join('. ');
            logger.warn({ run: spec.name }, instructions);
            throw new Error(`${error instanceof Error ? error.message : String(error)}. ${instructions}`, { cause: error });
        });
        void result.catch(() => {});
        return {
            spec, get stdout() { return output.get('stdout'); }, get stderr() { return output.get('stderr'); },
            wait: () => result,
            stop: async (signal, grace) => { requestStop(signal, grace); await result.catch(() => {}); await destroy(); },
            interrupt: () => {
                // A stop already under way (timeout, watchdog, release) keeps its own outcome.
                if (exited || settled || stopping) return;
                interrupted = true;
                requestStop('SIGTERM');
            },
            isAlive: async () => !settled && !exited,
            inspect: async () => ({ name: spec.name, id, liveness: settled || exited ? 'stopped' : 'running' }),
            get recoveryLocation() {
                if (id && (!workspaceSafeToDestroy || (credentialsPending && !workspace.location))) return machineLocation();
                return workspace.location;
            },
            readFile: async file => {
                if (!settled || released) return null;
                const read = workspace.read(file);
                reads.add(read);
                try { return await read; } finally { reads.delete(read); }
            },
            release: () => released ??= (async () => {
                requestStop();
                await result.catch(() => {});
                await destroy();
                await Promise.allSettled(reads);
                if (!keepLocalBundle && workspace.hasBundle && external.aborted) {
                    // The clone transport can observe cancellation after wait resolves,
                    // before it starts retrieving the snapshot.
                    keepLocalBundle = true;
                    logger.warn({ run: spec.name, location: workspace.location }, 'Cancelled Fly run kept its workspace bundle');
                }
                if (!keepLocalBundle) await workspace.release();
            })().catch(error => { released = undefined; throw error; }),
        };
    }
}
