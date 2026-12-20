import type { Sprite, SpriteCommand } from '@fly/sprites';
import path from 'node:path';
import type { ExecutionResult } from '../../../claude/docker/dockerExecutor.js';
import { settleCostCapStop } from '../../../claude/docker/dockerCostCap.js';
import { settleTimeoutStop, settleWatchdogStop } from '../../../claude/docker/dockerExecutionSettlement.js';
import { getExecutionOwnershipContext } from '../../../claude/docker/dockerExecutionOwnership.js';
import logger from '../../../utils/logger.js';
import type { LazyOutputStreams } from '../dockerRuntime.js';
import { startRunPipeline, type RunPipeline } from '../runPipeline.js';
import { claudeConnectorBlockConfigured } from '../claudeConnectorDiagnostic.js';
import { startupStep } from './spritesProvisioning.js';
import { spriteLauncher, type SpriteLaunch, type prepareSpriteRun } from './spritesRun.js';

async function drainOutput(command: SpriteCommand) {
    const { stdout, stderr } = command;
    if (stdout.readableEnded && stderr.readableEnded) return;
    await new Promise<void>(resolve => {
        const finish = () => {
            clearTimeout(grace);
            stdout.off('end', check);
            stderr.off('end', check);
            resolve();
        };
        const check = () => {
            if (stdout.readableEnded && stderr.readableEnded) finish();
        };
        const grace = setTimeout(finish, 2000);
        stdout.once('end', check);
        stderr.once('end', check);
    });
}

/** Reattach attempts after an exec connection drops, inside the session's `maxRunAfterDisconnect` window. */
const REATTACH_ATTEMPTS = 3;
const REATTACH_DELAY_MS = 3000;

/**
 * Waits for a session connection to end. `onSpawn` runs once the provider confirms the
 * session exists; when it rejects, the session is stopped and the rejection is thrown
 * after the exit (an exit that raced it never stands for the agent's result).
 */
// eslint-disable-next-line max-params -- the connection, its stop signal, its output sink, and its spawn and error hooks
function waitForConnection(command: SpriteCommand, signal: AbortSignal, write: RunPipeline['write'], onSpawn: () => void | Promise<void>, onError?: (error: Error) => void) {
    let force: ReturnType<typeof setTimeout> | undefined;
    let abort: () => void = () => {};
    let spawning: Promise<void> | undefined;
    let spawnFailure: { error: unknown } | undefined;
    const stdout = (data: Buffer) => write('stdout', data);
    const stderr = (data: Buffer) => write('stderr', data);
    command.stdout.on('data', stdout);
    command.stderr.on('data', stderr);
    const spawned = () => {
        command.stdin.end();
        spawning = Promise.resolve().then(onSpawn).catch(error => { spawnFailure = { error }; abort(); });
    };
    return new Promise<number>(resolve => {
        abort = () => {
            if (force) return;
            command.kill('SIGTERM');
            force = setTimeout(() => { command.kill('SIGKILL'); resolve(-1); }, 5000);
            force.unref();
        };
        command.once('spawn', spawned);
        command.on('error', (error: Error) => { onError?.(error); resolve(-1); });
        command.once('exit', resolve);
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
    }).then(async code => {
        await spawning;
        clearTimeout(force);
        signal.removeEventListener('abort', abort);
        if (spawnFailure) throw spawnFailure.error;
        if (code >= 0) await drainOutput(command);
        return code;
    }).finally(() => {
        clearTimeout(force);
        command.off('spawn', spawned);
        command.stdout.off('data', stdout);
        command.stderr.off('data', stderr);
        command.close();
    });
}

/** Written by the worker to let the run's inert launch session start the agent (`scripts/sprites-launcher.py`). */
export function spriteStartGate(inputPath: string): string {
    return inputPath + '.start';
}

/**
 * Reattaches to a disconnected run's session by its workdir to observe its
 * exit, a few times: a failed reattach fails the run, and a goal step loses
 * its work and its session with it. Each attempt and its outcome is logged.
 */
// eslint-disable-next-line max-params -- the Sprite, the run's workdir, its stop signal, its pipeline and spawn hook
async function reattach(sprite: Sprite, cwd: string, signal: AbortSignal, pipeline: RunPipeline, onSpawn: () => Promise<void>): Promise<number> {
    for (let attempt = 1; attempt <= REATTACH_ATTEMPTS && !signal.aborted; attempt++) {
        if (attempt > 1) await new Promise(resolve => setTimeout(resolve, REATTACH_DELAY_MS * (attempt - 1)));
        if (signal.aborted) break;
        let reason: string;
        try {
            const sessions = await startupStep(signal, () => sprite.listSessions());
            const matching = sessions.filter(session => session.workdir === cwd && !session.tty);
            if (matching.length === 1) {
                // @fly/sprites 0.2.5 attaches by session ID and emits unnumbered output
                // frames. Drain this connection only to observe exit.
                let error: string | undefined;
                const attached = sprite.spawn('', [], { sessionId: matching[0].id });
                const code = await waitForConnection(attached, signal, pipeline.watchdog.recordActivity, onSpawn, failure => { error = failure.message; });
                if (code >= 0) {
                    logger.info({ sprite: sprite.name, cwd, attempt, exitCode: code }, 'Reattached to the Sprite execution session');
                    return code;
                }
                reason = `the reattached connection dropped too${error ? `: ${error}` : ''}`;
            } else {
                reason = `${matching.length} matching sessions (of ${sessions.length})`;
            }
        } catch (error) {
            if (signal.aborted) break;
            reason = `listing sessions failed: ${(error as Error).message}`;
        }
        logger.warn({ sprite: sprite.name, cwd, attempt, attempts: REATTACH_ATTEMPTS, reason }, 'Sprite execution reattach failed');
    }
    return -1;
}

interface SpriteExecution {
    output: LazyOutputStreams;
    signal: AbortSignal;
    /** Ends the agent at a goal boundary: it is signalled and the run settles with `interrupted` set. */
    interrupt?: AbortSignal;
    prepared: ReturnType<typeof prepareSpriteRun>;
    /** Runs once the agent was let start (its start gate opened). */
    onSpawn: () => void;
    /**
     * The admission fence. Runs after the run's launch session exists, inert behind its
     * start gate, and before the gate opens; a rejection stops the session and fails the
     * run, and the agent never starts. Because the session already exists, a recovery
     * after this check finds it by its input path and kills it, so a delayed gate write
     * cannot start it.
     */
    beforeStart?: () => Promise<void>;
}

export async function execute(sprite: Sprite, launch: SpriteLaunch, { output, signal, interrupt, prepared, onSpawn, beforeStart }: SpriteExecution): Promise<ExecutionResult> {
    const { spec, options, token, inputPath } = launch;
    const stop = new AbortController();
    const cancellation = AbortSignal.any([stop.signal, signal, ...(interrupt ? [interrupt] : [])]);
    let costMessage: string | undefined;
    const preserve = options.preserveOutputOnTimeout ?? false;
    const runOptions = { ...options, agentRun: { spec, onOutput: output.write.bind(output) } };
    const callbacks = new Set<Promise<void>>();
    let callbackError: unknown;
    const started = startRunPipeline(runOptions, {
        markerArgs: prepared.markerArgs, diagnosticArgs: prepared.markerArgs, environment: prepared.environment,
        claudeConnectorBlock: claudeConnectorBlockConfigured(spec, prepared.environment.ENABLE_CLAUDEAI_MCP_SERVERS === 'false'),
        attempt: getExecutionOwnershipContext()?.attemptGeneration, secrets: [token, ...prepared.secrets],
        stopForWatchdog: () => { if (cancellation.aborted) return false; stop.abort(); return true; },
        command: 'sprites', stopForCostCap: message => { costMessage = message; stop.abort(); },
        invokeExecutionCallback: cb => {
            const pending = Promise.resolve().then(cb).catch(error => { callbackError = error; stop.abort(); });
            callbacks.add(pending);
            void pending.finally(() => callbacks.delete(pending));
        },
    });
    if (started.refusal) return started.refusal;
    const { pipeline } = started;
    let exitCode: number | null = null;
    let outputIncomplete: string | undefined;
    try {
        cancellation.throwIfAborted();
        // Keep the non-TTY streams separate for workflow reports. The workdir
        // identifies the task in the provider's session list after a worker restart.
        const cwd = path.posix.dirname(inputPath);
        // The launch session starts inert: the launcher waits for the start gate, which
        // opens only after the session exists and the admission holder is confirmed.
        const command = sprite.spawn('sudo', ['-n', 'unshare', '--mount', '--propagation', 'private', 'setpriv', '--no-new-privs', '/usr/bin/python3', '-I', spriteLauncher, 'launch', inputPath],
            { cwd, detachable: true, maxRunAfterDisconnect: '60s' });
        let disconnect: string | undefined;
        // If the original connection drops before observing spawn, reattach
        // must still confirm the same holder before opening the same gate.
        let opening: Promise<void> | undefined;
        const openGate = () => opening ??= (async () => {
            if (beforeStart) await beforeStart();
            cancellation.throwIfAborted();
            await startupStep(cancellation, () => sprite.filesystem().writeFile(spriteStartGate(inputPath), '', { mode: 0o600 }));
            onSpawn();
        })();
        exitCode = await waitForConnection(command, cancellation, pipeline.write, openGate, error => { disconnect = error.message; });
        if (exitCode < 0 && !cancellation.aborted) {
            outputIncomplete = 'Sprite execution disconnected. Provider output and workflow reports may be incomplete.';
            logger.warn({ sprite: sprite.name, cwd, reason: disconnect ?? 'the connection closed without an exit' },
                'Sprite execution disconnected before exit; reattaching to its session');
            exitCode = await reattach(sprite, cwd, cancellation, pipeline, openGate);
            if (exitCode < 0 && !cancellation.aborted) throw new Error(`Sprite execution disconnected before exit${disconnect ? ` (${disconnect})` : ''}`);
        }
    } catch (error) {
        if (!cancellation.aborted) throw error;
    } finally {
        pipeline.finishOutput({ disconnected: !!outputIncomplete });
        const finalCost = await pipeline.finishCost();
        costMessage ??= finalCost ?? undefined;
        await Promise.all(callbacks);
        await pipeline.watchdog.settled();
        await pipeline.closeLive();
    }
    if (callbackError) throw callbackError;
    const result: ExecutionResult = pipeline.result(exitCode);
    if (outputIncomplete) {
        result.outputIncomplete = outputIncomplete;
        result.stderr += '\n' + outputIncomplete;
        if (result.exitCode === 0) result.exitCode = -1;
    }
    return new Promise((resolve, reject) => {
        if (costMessage) settleCostCapStop(costMessage, result, { preserveOutput: preserve, resolve, reject });
        else if (pipeline.watchdog.trip) settleWatchdogStop(pipeline.watchdog.trip, result, preserve, { resolve, reject });
        else if (signal.reason?.name === 'TimeoutError') settleTimeoutStop(options.timeout ?? 300_000, result, preserve, { resolve, reject });
        else if (signal.aborted) reject(signal.reason);
        else resolve(interrupt?.aborted ? { ...result, interrupted: true } : result);
    });
}
