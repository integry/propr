import type { Sprite, SpriteCommand } from '@fly/sprites';
import path from 'node:path';
import type { ExecutionResult } from '../../../claude/docker/dockerExecutor.js';
import { settleCostCapStop } from '../../../claude/docker/dockerCostCap.js';
import { settleTimeoutStop, settleWatchdogStop } from '../../../claude/docker/dockerExecutionSettlement.js';
import { getExecutionOwnershipContext } from '../../../claude/docker/dockerExecutionOwnership.js';
import type { LazyOutputStreams } from '../dockerRuntime.js';
import { startRunPipeline, type RunPipeline } from '../runPipeline.js';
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

/**
 * Waits for a session connection to end. `onSpawn` runs once the provider confirms the
 * session exists; when it rejects, the session is stopped and the rejection is thrown
 * after the exit (an exit that raced it never stands for the agent's result).
 */
function waitForConnection(command: SpriteCommand, signal: AbortSignal, write: RunPipeline['write'], onSpawn: () => void | Promise<void>) {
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
        command.on('error', () => resolve(-1));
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
        exitCode = await waitForConnection(command, cancellation, pipeline.write, async () => {
            if (beforeStart) await beforeStart();
            cancellation.throwIfAborted();
            await startupStep(cancellation, () => sprite.filesystem().writeFile(spriteStartGate(inputPath), '', { mode: 0o600 }));
            onSpawn();
        });
        if (exitCode < 0 && !cancellation.aborted) {
            outputIncomplete = 'Sprite execution disconnected. Provider output and workflow reports may be incomplete.';
            const sessions = await startupStep(cancellation, () => sprite.listSessions());
            const matching = sessions.filter(session => session.workdir === cwd && !session.tty);
            if (matching.length === 1 && !cancellation.aborted) {
                // @fly/sprites 0.2.5 attaches by session ID and emits unnumbered output
                // frames. Drain this connection only to observe exit.
                const attached = sprite.spawn('', [], { sessionId: matching[0].id });
                exitCode = await waitForConnection(attached, cancellation, pipeline.watchdog.recordActivity, onSpawn);
            }
            if (exitCode < 0 && !cancellation.aborted) throw new Error('Sprite execution disconnected before exit');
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
