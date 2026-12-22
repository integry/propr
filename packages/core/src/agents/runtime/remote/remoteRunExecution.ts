/* eslint-disable max-lines -- one remote run's lifecycle: start, events, reconnects, load samples and settlement */
/**
 * One agent run on a remote runner, as an {@link AgentRunHandle}.
 *
 * The runner's event stream feeds the same run pipeline as a local Docker
 * run, chunk by chunk as it arrives (live log, session message inspection,
 * workflow report detection, secret redaction and the cost guard act on it);
 * each offset is acknowledged only after the pipeline accepted its chunk
 * (see `RemoteRunnerConnection`). The run's lease is renewed while the
 * connection is up. When it drops the run goes on on the runner for the grace
 * window and the task shows the runner disconnected and since when; a
 * reattach replays the missed output in order. Past the window the run fails
 * with a {@link RemoteRunnerTransportError}, and the runner removes it once
 * its lease lapses.
 */
import { randomUUID } from 'node:crypto';
import type { RunnerReapedRun, RunnerRunEvent } from '@propr/shared';
import type { ExecutionResult } from '../../../claude/docker/dockerExecutor.js';
import { admitCostExecution, refuseCostExecution, settleCostCapStop } from '../../../claude/docker/dockerCostCap.js';
import { settleTimeoutStop, settleWatchdogStop } from '../../../claude/docker/dockerExecutionSettlement.js';
import { getExecutionOwnershipContext } from '../../../claude/docker/dockerExecutionOwnership.js';
import { WORKSPACE_RESULT_BUNDLE_FILE, WORKSPACE_RESULT_STATUS_FILE } from '../../../git/workspaceTransportScript.js';
import { executeWithAgentRunNetworkRestriction } from '../../../network/agentRunNetworkRestriction.js';
import { remoteEgressReporter } from '../../../network/egressExecution.js';
import logger from '../../../utils/logger.js';
import { LiveOutputLog } from '../../impl/utils/liveOutputLog.js';
import { claudeConnectorBlockConfigured } from '../claudeConnectorDiagnostic.js';
import { ComputeUsageAccumulator } from '../computeUsageSampler.js';
import { AgentRunStoppedError, LazyOutputStreams, type AgentRunOptions } from '../dockerRuntime.js';
import { startRunPipeline, type RunPipeline } from '../runPipeline.js';
import { startupStep } from '../startupStep.js';
import type { AgentRunHandle, AgentRunSpec } from '../types.js';
import { ephemeralPackageInstall, collectRemoteRunResults, prepareRemoteRun, type RemoteRunExtension } from './remoteRunLaunch.js';
import { describeStartupStep, type RemoteRunTimelineEvent, type RemoteRunTimelineRecorder } from './remoteRunTimeline.js';
import { RemoteRunnerTransportError, type RemoteRunnerConnection, type RunnerRunListener } from './runnerConnection.js';
import { prepareRemoteRunImage, type RemoteRunImageContext } from './remoteRunnerImage.js';
import { RemoteRunStart } from './remoteRunStart.js';
import { RemoteRunStop } from './remoteRunStop.js';
import { RunnerForwardRelay } from './runnerForwardRelay.js';
import type { RunnerMcpForwardTarget } from './runnerMcpForwardConfig.js';
import { forgetRunnerRun, recordRunnerLoadSample } from '../../../runners/runnerEvents.js';

/** What the runtime keeps of each execution, for admission removal and liveness. */
export interface RemoteExecutionRecord {
    runId: string;
    taskId?: string;
    /** A start request was sent: the run may exist on the runner. */
    mayExist: boolean;
    /** The runner confirmed the run removed (or reported it reaped, or does not hold it). */
    removed: boolean;
    /** Local estimate for ordinary disconnect handling, never proof of removal. */
    leaseExpiresAt: number;
    settled: boolean;
}

export interface RemoteRunContext extends RemoteRunImageContext {
    kind: string;
    runnerId: string;
    connection: RemoteRunnerConnection;
    leaseMs: number;
    graceMs: number;
    timeline: RemoteRunTimelineRecorder;
    records: Map<string, RemoteExecutionRecord>;
    authorizeRunnerStart: (id: string, runId: string, ephemeral: boolean) => Promise<void>;
    serviceEnforcesAllowlist?: boolean;
    forwardTarget?: RunnerMcpForwardTarget;
    extension?: RemoteRunExtension & { beforeLaunch?: () => Promise<void> };
    /**
     * Whether the runner is revoked. Asked when the connection drops: a revocation closes
     * the runner's session after marking it revoked, so its runs fail at once instead of
     * waiting out the grace window for a reconnect that is always refused.
     */
    runnerRevoked?: (runnerId: string) => Promise<boolean>;
}

const UNKNOWN_RUN = /Unknown run/;
const CLONED = 'ProPR workspace transport: cloned';

export function startRemoteRun(context: RemoteRunContext, spec: AgentRunSpec, options: AgentRunOptions): AgentRunHandle<ExecutionResult> {
    const { connection, runnerId, kind, leaseMs, graceMs } = context;
    const runId = `propr-${randomUUID()}`;
    const record: RemoteExecutionRecord = { runId, ...(options.taskId ? { taskId: options.taskId } : {}), mayExist: false, removed: false, leaseExpiresAt: 0, settled: false };
    context.records.set(runId, record);
    const output = new LazyOutputStreams();
    const cancellation = new AbortController();
    const admission = options.executionAdmission;
    const ownership = getExecutionOwnershipContext();
    const external = AbortSignal.any([cancellation.signal, options.signal, ownership?.signal, admission?.signal].filter((s): s is AbortSignal => !!s));
    const runOptions = { ...options, agentRun: { spec, onOutput: output.write.bind(output) } };
    const timeout = options.timeout ?? 300_000;
    const preserve = options.preserveOutputOnTimeout ?? false;
    const diagnostics: string[] = [];
    const failures: string[] = [];
    const callbacks = new Set<Promise<void>>();
    let resolveExit!: () => void;
    const exited$ = new Promise<void>(resolve => { resolveExit = resolve; });
    const exit = { promise: exited$, resolve: () => resolveExit() };
    let pipeline: RunPipeline | undefined;
    let exited = false;
    let exitCode: number | null = null;
    let exitAt: number | undefined;
    let timedOut = false;
    let costMessage: string | undefined;
    let callbackError: unknown;
    let transportError: RemoteRunnerTransportError | undefined;
    let emulation: string | undefined;
    let startedAt: number | undefined;
    let acceptedAt: number | undefined;
    let usage: ComputeUsageAccumulator | undefined;
    let clockSkew: number | undefined;
    let renewTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let forward: RunnerForwardRelay | undefined;
    let cloneTail = '';
    let cloneReported = false;
    let released: Promise<void> | undefined;
    const start = new RemoteRunStart();
    const reads = new Set<Promise<unknown>>();
    const dispatchedAt = Date.now();
    let timelineChain: Promise<unknown> = Promise.resolve();

    const announce = (message: string, diagnostic = false) => {
        if (diagnostic) diagnostics.push(message);
        output.write('stderr', message + '\n');
        if (options.taskId && options.streamToRedis) {
            const log = new LiveOutputLog(options.taskId);
            log.append(message + '\n', 'stderr');
            void log.close().catch(() => {});
        }
    };
    const timeline = (reason: string, entry: RemoteRunTimelineEvent) => {
        if (!options.taskId || options.costCapExempt) return;
        const taskId = options.taskId;
        timelineChain = timelineChain.then(() => context.timeline(taskId, reason, entry,
            entry.event === 'agent.runner.startup' && entry.step === 'slot' && entry.status === 'completed' ? runId : undefined)).catch(() => {});
    };
    const step = (name: string, status: 'started' | 'progress' | 'completed' | 'failed', detail?: string) => {
        const line = describeStartupStep(runnerId, name, status, detail);
        if (status !== 'progress' || name === 'reattach') {
            timeline(line, { event: 'agent.runner.startup', runner: runnerId, run: spec.name, step: name, status, ...(detail ? { detail } : {}) });
            logger.info({ runner: runnerId, run: spec.name, taskId: options.taskId, step: name, status }, line);
        }
    };
    const fail = (error: RemoteRunnerTransportError) => {
        if (exited || transportError) return;
        transportError = error;
        announce(error.message, true);
        exit.resolve();
    };
    const stop = new RemoteRunStop({ connection, runId, runnerId, deliverable: () => !exited && acceptedAt !== undefined && !record.removed });
    const requestStop = (signal?: NodeJS.Signals, grace?: number) => !exited && stop.request(signal, grace);
    const renew = () => {
        if (!connection.connected || record.removed || released) return;
        stop.send();
        void connection.request<'renew-lease'>({ op: 'renew-lease', runId, leaseMs }, { timeoutMs: 30_000 }).then(() => {
            record.leaseExpiresAt = Math.max(record.leaseExpiresAt, Date.now() + leaseMs);
        }, error => {
            if (!(error instanceof RemoteRunnerTransportError) && UNKNOWN_RUN.test((error as Error).message)) {
                // A failed renew can end the task, but never confirms removal.
                // While the start is unanswered its own reply (or the reconnect) tells why the run is gone.
                if (acceptedAt === undefined) return;
                fail(new RemoteRunnerTransportError(`Runner ${runnerId} no longer has run ${runId}`));
            }
        });
    };

    const onOutput = (event: Extract<RunnerRunEvent, { kind: 'output' }>) => {
        const data = Buffer.from(event.dataBase64, 'base64');
        pipeline!.write(event.stream, data);
        if (event.stream !== 'stderr' || cloneReported) return;
        cloneTail = (cloneTail + data.toString('utf8')).slice(-4096);
        if (cloneTail.includes(CLONED)) { cloneReported = true; step('clone', 'completed'); }
    };
    const onSample = (event: Extract<RunnerRunEvent, { kind: 'sample' }>) => {
        clockSkew ??= event.atMs - Date.now();
        usage ??= new ComputeUsageAccumulator((startedAt ?? acceptedAt ?? dispatchedAt) + clockSkew);
        usage.record({ atMs: event.atMs, ...(event.cpuSeconds !== undefined && { cpuSeconds: event.cpuSeconds }), ...(event.memoryBytes !== undefined && { memoryBytes: event.memoryBytes }) });
        // The runner's load on the Runners page (throttled per runner).
        recordRunnerLoadSample(runnerId, runId, { atMs: event.atMs, ...(event.cpuSeconds !== undefined && { cpuSeconds: event.cpuSeconds }), ...(event.memoryBytes !== undefined && { memoryBytes: event.memoryBytes }) });
    };
    const onStartup = (event: Extract<RunnerRunEvent, { kind: 'startup' }>) => {
        step(event.step, event.status, event.detail);
        if (event.status !== 'progress') announce(describeStartupStep(runnerId, event.step, event.status, event.detail));
    };
    const onLifecycle = (event: Extract<RunnerRunEvent, { kind: 'lifecycle' }>) => {
        if (event.state === 'started') {
            startedAt ??= Date.now();
            start.markStarted();
            if (spec.workspace.mode === 'clone') step('clone', 'started');
        } else if (event.state === 'exited' && !exited) {
            exited = true;
            exitAt = Date.now();
            forgetRunnerRun(runnerId, runId);
            exitCode = event.exitCode ?? null;
            exit.resolve();
        } else if (event.state === 'removed') {
            record.removed = true;
            if (!exited) fail(new RemoteRunnerTransportError(`Runner ${runnerId} removed run ${runId} before it exited${event.reason ? ` (${event.reason})` : ''}`));
        }
    };
    const onTruncated = (event: Extract<RunnerRunEvent, { kind: 'truncated' }>) => {
        const message = `Runner ${runnerId} dropped ${event.droppedBytes} bytes of run output past its spool cap before they were delivered.`;
        failures.push(message);
        pipeline!.write('stderr', Buffer.from(`\n${message}\n`));
    };
    const onReaped = (report: RunnerReapedRun) => {
        record.removed = true;
        fail(new RemoteRunnerTransportError(`Runner ${runnerId} removed run ${runId} after its lease lapsed at ${new Date(report.leaseExpiredAt).toISOString()}`));
    };
    const runListener = (reportEgress: ReturnType<typeof remoteEgressReporter>): RunnerRunListener => ({
        received: 0,
        onEvent(event) {
            switch (event.kind) {
                case 'network.egress': return reportEgress(event.stats);
                case 'output': return onOutput(event);
                case 'sample': return onSample(event);
                case 'startup': return onStartup(event);
                case 'lifecycle': return onLifecycle(event);
                case 'truncated': return onTruncated(event);
            }
        },
        onReaped,
        onDisconnected(since, reason) {
            if (record.mayExist) record.leaseExpiresAt = Math.max(record.leaseExpiresAt, since + graceMs);
            if (exited || transportError || !record.mayExist) return;
            const at = new Date(since).toISOString();
            const message = `Runner ${runnerId} disconnected at ${at} (${reason}); the run continues on the runner for up to ${Math.round(graceMs / 1000)} s while it reconnects.`;
            announce(message, true);
            timeline(message, { event: 'agent.runner.connection', runner: runnerId, run: spec.name, state: 'disconnected', since: at, graceMs });
            clearTimeout(graceTimer);
            graceTimer = setTimeout(() => {
                const lost = `Runner ${runnerId} stayed disconnected past the ${Math.round(graceMs / 1000)} s grace window (since ${at}); the run failed; cleanup is not confirmed until the runner reports it.`;
                timeline(lost, { event: 'agent.runner.connection', runner: runnerId, run: spec.name, state: 'lost', since: at, graceMs });
                fail(new RemoteRunnerTransportError(lost));
            }, Math.max(0, graceMs - (Date.now() - since)));
            void (context.runnerRevoked?.(runnerId) ?? Promise.resolve(false)).catch(error => {
                logger.debug({ runner: runnerId, run: runId, err: (error as Error).message }, 'Could not read whether the disconnected runner is revoked; waiting for its reconnect');
                return false;
            }).then(revoked => {
                if (!revoked || exited || transportError) return;
                clearTimeout(graceTimer);
                const message = `Runner ${runnerId} was revoked; the run failed and cleanup is not yet confirmed.`;
                timeline(message, { event: 'agent.runner.connection', runner: runnerId, run: spec.name, state: 'revoked', since: at, graceMs });
                fail(new RemoteRunnerTransportError(message));
            });
        },
        onReconnected(state, since, reaped) {
            clearTimeout(graceTimer);
            if (exited || transportError) return;
            if (reaped) return onReaped(reaped);
            if (start.reconciling) {
                // The reply to the start request was lost: the runner's record decides, so the run is never started twice.
                if (!state) {
                    fail(new RemoteRunnerTransportError(`Runner ${runnerId} does not have run ${runId}: the connection dropped before the runner answered its start request, and the run was not started`));
                    return;
                }
                start.reconciled(state);
            } else if (record.mayExist && acceptedAt !== undefined && !state) {
                fail(new RemoteRunnerTransportError(`Runner ${runnerId} no longer has run ${runId}`));
                return;
            }
            // A stop that did not reach the runner before the drop is sent again.
            stop.send();
            if (since === undefined) return;
            const message = `Runner ${runnerId} reconnected after ${Math.round((Date.now() - since) / 1000)} s; replaying the output missed meanwhile.`;
            announce(message, true);
            timeline(message, { event: 'agent.runner.connection', runner: runnerId, run: spec.name, state: 'reconnected', since: new Date(since).toISOString() });
            renew();
            // The dropped channel closed the forward listener on the runner.
            if (forward && state?.state === 'running') {
                void forward.start().catch(error => logger.warn({ runner: runnerId, run: runId, err: (error as Error).message }, 'Could not reopen the runner forward after a reconnect'));
            }
        },
    });

    let ephemeral = false;
    /** A disposable job already runs inside its image. Other runners prepare it here. */
    const connect = async (prepared: ReturnType<typeof prepareRemoteRun>): Promise<string> => {
        step('connect', 'started');
        await startupStep(external, () => connection.ensure()).catch(error => { step('connect', 'failed', (error as Error).message); throw error; });
        step('connect', 'completed');
        ephemeral = connection.hello?.ephemeral === true;
        if (ephemeral) {
            const packages = context.loadPackages ? await startupStep(external, context.loadPackages) : [];
            const clone = prepared.spec.workspace.clone!;
            clone.script = ephemeralPackageInstall(packages) + clone.script;
            return spec.profile.image;
        }
        const baseImage = context.agentImage ? context.agentImage(spec.profile.image) : spec.profile.image;
        // An emulated run is slower: shown with the run, timeouts unchanged.
        return prepareRemoteRunImage({ ...context, baseImage, signal: external, step, onEmulated: (message, architecture) => {
            emulation = message;
            announce(message, true);
            timeline(message, { event: 'agent.runner.emulation', runner: runnerId, run: spec.name, image: baseImage, architecture });
        } });
    };

    const startPipeline = (prepared: ReturnType<typeof prepareRemoteRun>) => startRunPipeline(runOptions, {
        markerArgs: prepared.markerArgs, diagnosticArgs: prepared.markerArgs, attempt: ownership?.attemptGeneration, secrets: prepared.secrets,
        claudeConnectorBlock: claudeConnectorBlockConfigured(spec,
            prepared.spec.env.some(variable => variable.name === 'ENABLE_CLAUDEAI_MCP_SERVERS' && variable.value === 'false')),
        command: kind, stopForWatchdog: () => requestStop(),
        stopForCostCap: message => { costMessage = message; requestStop(); },
        invokeExecutionCallback: cb => {
            const pending = Promise.resolve().then(cb).catch(error => { callbackError = error; requestStop(); });
            callbacks.add(pending);
            void pending.finally(() => callbacks.delete(pending));
        },
    });

    const startForward = async () => {
        if (!context.forwardTarget || exited || transportError) return;
        forward = new RunnerForwardRelay({ connection, runId, target: context.forwardTarget });
        await forward.start();
        announce(`ProPR MCP transport: runner-forward (loopback listener in the run, relayed over runner ${runnerId}'s connection to the internal API)`, true);
    };

    /** Starts the run on the runner and waits for it to exit (or fail). */
    const launch = async (prepared: ReturnType<typeof prepareRemoteRun>, onAbort: () => void) => {
        // The physical launch boundary: revalidates the library items and activates the run's gateway grant.
        const beforeLaunch = context.extension?.beforeLaunch;
        if (beforeLaunch) await startupStep(external, () => beforeLaunch());
        if (admission) await startupStep(external, () => admission.confirmHeld());
        external.throwIfAborted();
        if (stop.requested) throw new AgentRunStoppedError(spec.name);
        await startupStep(external, () => context.authorizeRunnerStart(runnerId, runId, ephemeral));
        Object.assign(record, { mayExist: true, leaseExpiresAt: Date.now() + leaseMs });
        // The runner starts the lease when it receives the start, before it pulls the image and creates the
        // container: it is renewed from then on (only while this worker is there to renew it).
        (renewTimer = setInterval(renew, Math.max(25, Math.floor(leaseMs / 3)))).unref?.();
        const state = await start.send({
            connection, runnerId, signal: external, ended: exit.promise, reconcilable: () => !transportError && !record.removed,
            request: { op: 'start', runId, spec: prepared.spec, files: prepared.files, leaseMs, ...(prepared.stdinBase64 !== undefined ? { stdinBase64: prepared.stdinBase64 } : {}) },
        });
        if (!state) return;
        acceptedAt = Date.now();
        record.leaseExpiresAt = Math.max(record.leaseExpiresAt, acceptedAt + leaseMs);
        external.addEventListener('abort', onAbort, { once: true });
        // A stop asked for while the start request was in flight.
        stop.send();
        // A reconciled run may still be starting on the runner (or have exited already): the forward needs it running.
        if (state === 'exited') { await exit.promise; return; }
        // The execution timeout covers the command, not the provisioning: a run reconciled while the runner
        // still pulls the image or creates the container arms it only once the runner reports it started
        // (the lease is renewed meanwhile).
        if (state === 'created') await Promise.race([start.started, exit.promise]);
        if (exited || transportError) { await exit.promise; return; }
        (timeoutTimer = setTimeout(() => { timedOut = requestStop(); }, timeout)).unref?.();
        await startForward();
        await exit.promise;
    };

    const drain = async (activePipeline: RunPipeline, onAbort: () => void) => {
        external.removeEventListener('abort', onAbort);
        clearTimeout(timeoutTimer);
        clearTimeout(graceTimer);
        await forward?.close();
        activePipeline.finishOutput({ disconnected: !!transportError || !exited });
        const finalCost = await activePipeline.finishCost();
        costMessage ??= finalCost ?? undefined;
        await Promise.all(callbacks);
        await activePipeline.watchdog.settled();
        await activePipeline.closeLive();
        await timelineChain;
    };

    const buildResult = (activePipeline: RunPipeline): ExecutionResult => {
        const result: ExecutionResult = activePipeline.result(exitCode);
        const end = exitAt ?? Date.now();
        const begin = startedAt ?? acceptedAt ?? end;
        const measured = usage?.finish(end + (clockSkew ?? 0), kind);
        result.computeUsage = {
            runtime: kind, wallTimeMs: Math.max(0, end - begin), provisioningMs: Math.max(0, begin - dispatchedAt),
            cpuSeconds: measured?.cpuSeconds ?? null, peakMemoryBytes: measured?.peakMemoryBytes ?? null, avgMemoryBytes: measured?.avgMemoryBytes ?? null,
            costUsd: null, costSource: null,
        };
        if (failures.length) result.stderr += '\n' + failures.join('\n');
        if (timedOut && emulation) result.stderr += '\n' + emulation;
        return result;
    };

    const settleResult = (result: ExecutionResult, activePipeline: RunPipeline) => new Promise<ExecutionResult>((resolve, reject) => {
        if (costMessage) settleCostCapStop(costMessage, result, { preserveOutput: preserve, resolve, reject });
        else if (activePipeline.watchdog.trip) settleWatchdogStop(activePipeline.watchdog.trip, result, preserve, { resolve, reject });
        else if (timedOut) settleTimeoutStop(timeout, result, preserve, { resolve, reject });
        else if (external.aborted) reject(external.reason);
        else resolve(result);
    });

    const execute = async (): Promise<ExecutionResult> => {
        external.throwIfAborted();
        const refusal = await startupStep(external, () => admitCostExecution(kind, [], runOptions));
        if (refusal) return refuseCostExecution(refusal, preserve);
        const prepared = prepareRemoteRun(spec, options, context.extension, context.serviceEnforcesAllowlist);
        prepared.spec.profile.image = await connect(prepared);
        if (admission) {
            // Admission: the run id is recorded on the holder before the runner can create anything.
            await startupStep(external, () => admission.attach(runId));
            step('slot', 'completed', `admitted on runner ${runnerId}`);
        }
        const started = startPipeline(prepared);
        if (started.refusal) return started.refusal;
        const activePipeline = pipeline = started.pipeline;
        connection.register(runId, runListener(remoteEgressReporter()));
        const onAbort = () => { requestStop(); };
        try {
            await launch(prepared, onAbort);
        } catch (error) {
            if (!external.aborted && !transportError) {
                if (error instanceof RemoteRunnerTransportError && record.mayExist) failures.push(`Run ${runId} may still exist on runner ${runnerId}; removal has not been confirmed`);
                throw error;
            }
        } finally {
            await drain(activePipeline, onAbort);
        }
        if (callbackError) throw callbackError;
        if (transportError) throw transportError;
        if (exited) failures.push(...await collectRemoteRunResults(connection, runnerId, runId, prepared));
        return settleResult(buildResult(activePipeline), activePipeline);
    };

    const result = executeWithAgentRunNetworkRestriction(spec.network.restriction, spec.name, execute).finally(() => {
        record.settled = true;
        forgetRunnerRun(runnerId, runId);
        clearTimeout(timeoutTimer);
        clearTimeout(graceTimer);
        output.end();
    });
    const release = () => released ??= (async () => {
        requestStop();
        await result.catch(() => {});
        await Promise.allSettled(reads);
        clearInterval(renewTimer);
        if (!record.mayExist) record.removed = true;
        if (!record.removed && connection.connected) {
            try {
                await connection.confirmRemoval(runId);
                record.removed = true;
            } catch (error) {
                logger.warn({ runner: runnerId, run: runId, err: (error as Error).message }, 'Remote run removal could not be confirmed');
            }
        }
        connection.unregister(runId);
        if (record.removed) context.records.delete(runId);
    })();
    // A rejected run has no result for the caller to retrieve.
    void result.catch(() => release()).catch(() => {});

    const resultDir = spec.workspace.clone?.resultDir;
    return {
        spec,
        get stdout() { return output.get('stdout'); },
        get stderr() { return output.get('stderr'); },
        get recoveryLocation() { return record.mayExist && !record.removed && resultDir ? `runner ${runnerId}, run ${runId}, ${resultDir}` : undefined; },
        wait: () => result,
        stop: async (signal, grace) => {
            if (!record.mayExist) cancellation.abort(new AgentRunStoppedError(spec.name));
            else { requestStop(signal, grace); cancellation.abort(new AgentRunStoppedError(spec.name)); }
            await result.catch(() => {});
        },
        inspect: async () => ({ name: spec.name, id: runId, liveness: record.settled ? 'stopped' : 'running', ...(diagnostics.length ? { diagnostics: [...diagnostics] } : {}) }),
        isAlive: async () => !record.settled,
        readFile: async file => {
            if (!record.settled || released || !exited || !resultDir || record.removed) return null;
            if (![WORKSPACE_RESULT_STATUS_FILE, WORKSPACE_RESULT_BUNDLE_FILE].some(name => file === `${resultDir}/${name}`)) return null;
            const read = connection.request<'collect'>({ op: 'collect', runId, files: [file] }, { timeoutMs: 120_000 });
            reads.add(read);
            try {
                const content = (await read).files.find(item => item.path === file)?.contentBase64;
                return content == null ? null : Buffer.from(content, 'base64');
            } finally { reads.delete(read); }
        },
        release,
    };
}
