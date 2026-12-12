import type { Readable } from 'node:stream';
import type { ExecutionResult } from '../../claude/docker/dockerExecutor.js';
import { ExecutionAbortedError } from '../../claude/docker/dockerExecutionOwnership.js';
import { sumComputeUsage, type AgentRunComputeUsage } from './computeUsage.js';
import type { AgentRunOptions } from './dockerRuntime.js';
import {
    stageRemoteGoalSession, type CollectedGoalSession, type GoalSessionLayout, type RemoteGoalSessionStage, type ReturnedGoalSession,
} from './goalSessionState.js';
import { runAgent } from './registry.js';
import { AgentRunInterruptedBeforeStartError } from './remoteRunStop.js';
import type { AgentRunConfigSelection, AgentRunHandle, AgentRunSpec } from './types.js';
import type { AgentExecutionResult } from '../types.js';

/**
 * One goal step on Sprites or Fly Machines, for providers whose goal session
 * ProPR drives in boundary mode (Claude Code, Codex).
 *
 * A step is one ordinary run (admission, the clone workspace transport,
 * reattach and billing): its input travels on stdin, which closes once it is
 * written, and its output streams live from the run handle. A boundary
 * (checkpoint, question, correction, pause, cancel, model change) interrupts
 * the run; the run then returns its workspace and the provider session, which
 * the worker validates and saves before the step settles. The next step
 * resumes that session. Nothing stays open between steps, so no Sprite or
 * Machine is held while the goal waits.
 *
 * A step whose session did not come back (missing, empty, unchanged or
 * rejected) is unusable: resuming would continue older state, so the goal
 * fails instead. A step interrupted before the provider started (the stop
 * landed while the Sprite or Machine was prepared, during the clone or the
 * repository setup) changed nothing and did not start.
 */
export interface RemoteGoalStepLaunch {
    /** The agent configuration the run is dispatched on. */
    config: AgentRunConfigSelection;
    /** The goal's session store on the worker. */
    storeDir: string;
    /** How the store is carried (see goalSessionState.ts). */
    layout: GoalSessionLayout;
    /** Launch options shared by every step (alias, diagnostics, task, workspace, timeout). */
    runOptions: AgentRunOptions;
    /** Test seams. */
    run?: typeof runAgent;
    stagingRoot?: string;
}

export interface RemoteGoalStepOptions {
    /** The run spec of this step, carrying `session`. */
    buildRunSpec(session: RemoteGoalSessionStage): AgentRunSpec | Promise<AgentRunSpec>;
    /** The step's input, written to the provider's stdin, which then closes. */
    stdin: string;
    /** Whether a stdout line shows that the provider started (received its input). */
    providerStarted(line: string): boolean;
    /**
     * Why the returned session cannot be resumed, if it cannot; judged before it
     * is saved, so a snapshot that cannot be resumed never replaces the last
     * valid one. `lines` is the step's whole stdout, for an identity the
     * provider reported only there.
     */
    accept(returned: ReturnedGoalSession, lines: readonly string[]): string | undefined;
    /** The provider's name in failure messages. */
    provider: string;
    /** Aborts the run (cancellation, the attempt's deadline). */
    signal?: AbortSignal;
}

/** How long a finished run's live output may still take to drain before the run's recorded output is used. */
const OUTPUT_DRAIN_MS = 2_000;
/** An unfinished stdout line longer than this is kept no longer; only the provider prints one. */
const MAX_UNPARSED_LINE = 4 * 1024 * 1024;

function causedBy(error: unknown, test: (error: Error) => boolean): boolean {
    for (let current = error, depth = 0; current && depth < 5; current = (current as Error).cause, depth++) {
        if (test(current as Error)) return true;
    }
    return false;
}

export class RemoteGoalStep {
    readonly done: Promise<void>;
    computeUsage?: AgentRunComputeUsage;
    private handle?: AgentRunHandle<ExecutionResult>;
    private interruptRequested = false;
    private error?: string;
    private unsaved = false;
    private unstarted = false;
    private settled = false;
    private started = false;
    private received = { stdout: false, stderr: false };
    private partialLine = '';
    private readonly lines: string[] = [];
    private stderr = '';
    private wake: (() => void) | null = null;

    constructor(
        start: (hooks: { onStart: (handle: AgentRunHandle<ExecutionResult>) => void }) => Promise<ExecutionResult>,
        private readonly stage: RemoteGoalSessionStage,
        private readonly options: Pick<RemoteGoalStepOptions, 'providerStarted' | 'accept' | 'provider' | 'signal'>,
    ) {
        this.done = this.settle(start);
    }

    /** Every complete stdout line so far. */
    get lineCount(): number { return this.lines.length; }
    linesAfter(cursor: number): string[] { return this.lines.slice(cursor); }
    get stderrOutput(): string { return this.stderr; }
    /** The run has ended and its session was saved (or the step failed). */
    get exited(): boolean { return this.settled; }
    /** Whether the provider started: it printed its first event. */
    get providerStarted(): boolean { return this.started; }

    failure(): string | undefined { return this.error; }

    /**
     * The run ended but its session was not saved, so the goal's store still
     * holds the previous step's session; retrying would resume that older state.
     * An aborted run (cancellation, the attempt's deadline) is not unsaved: it
     * applied nothing to the worktree, so both still match.
     */
    get stateUnsaved(): boolean { return this.unsaved; }

    /** Interrupted before the provider started: it received no input and the saved session is unchanged. */
    notStarted(): boolean { return this.unstarted; }

    interrupt(): void {
        this.interruptRequested = true;
        this.handle?.interrupt?.();
    }

    /** Resolves on the next output or when the step settles, or after `timeoutMs`. */
    waitForActivity(timeoutMs: number): Promise<void> {
        if (this.settled) return Promise.resolve();
        return new Promise(resolve => {
            const timer = setTimeout(() => {
                if (this.wake === done) this.wake = null;
                resolve();
            }, timeoutMs);
            const done = (): void => { clearTimeout(timer); resolve(); };
            this.wake = done;
        });
    }

    private notify(): void {
        const wake = this.wake;
        this.wake = null;
        wake?.();
    }

    private attach(handle: AgentRunHandle<ExecutionResult>): void {
        this.handle = handle;
        this.forward(handle.stdout, 'stdout');
        this.forward(handle.stderr, 'stderr');
        if (this.interruptRequested) handle.interrupt?.();
    }

    private forward(source: Readable, name: 'stdout' | 'stderr'): void {
        source.on('data', chunk => {
            this.received[name] = true;
            if (name === 'stdout') this.noteStdout(chunk.toString());
            else this.stderr = (this.stderr + chunk.toString()).slice(-64 * 1024);
        });
        source.on('error', () => undefined);
    }

    private noteStdout(text: string): void {
        const parts = (this.partialLine + text).split('\n');
        this.partialLine = parts.pop() ?? '';
        if (this.partialLine.length > MAX_UNPARSED_LINE) {
            this.started = true;
            this.partialLine = '';
        }
        for (const line of parts) this.noteLine(line);
        if (parts.length) this.notify();
    }

    private noteLine(line: string): void {
        if (!line) return;
        this.lines.push(line);
        if (!this.started && this.options.providerStarted(line)) this.started = true;
    }

    private async settle(start: ConstructorParameters<typeof RemoteGoalStep>[0]): Promise<void> {
        let result: ExecutionResult | undefined;
        let aborted = false;
        try {
            result = await start({ onStart: handle => this.attach(handle) });
            this.computeUsage = result.computeUsage;
        } catch (error) {
            if (causedBy(error, current => current instanceof AgentRunInterruptedBeforeStartError)) this.unstarted = true;
            else {
                this.error = (error as Error).message;
                aborted = Boolean(this.options.signal?.aborted)
                    || causedBy(error, current => current instanceof ExecutionAbortedError || current.name === 'AbortError');
            }
        }
        await this.drain(result);
        this.noteLine(this.partialLine);
        this.partialLine = '';
        // The run failed after the provider started (for example its returned
        // workspace could not be applied): the session it changed was never
        // collected, so the saved one is older than the conversation.
        if (this.error && this.started && !aborted) {
            this.unsaved = true;
            this.error = `The remote goal step failed after ${this.options.provider} started, so its session was not saved: ${this.error}`;
        }
        try {
            if (!this.error && !this.unstarted) this.saveState(result);
        } finally {
            this.stage.cleanup();
            this.settled = true;
            this.notify();
        }
    }

    private saveState(result: ExecutionResult | undefined): void {
        let collected: CollectedGoalSession | undefined;
        try {
            collected = this.stage.collect(returned => this.options.accept(returned, this.lines));
        } catch (error) {
            this.unsaved = true;
            this.error = `Could not save the ${this.options.provider} session returned by the remote goal step: ${(error as Error).message}`;
            return;
        }
        if (result?.interrupted && !this.started && !collected?.changed.length) {
            this.unstarted = true;
            return;
        }
        // A step that returns no session fails; it never resumes older state.
        this.error = collected
            ? collected.rejected
            : `The remote goal step did not return its ${this.options.provider} session, so the goal cannot resume it`;
        this.unsaved = Boolean(this.error);
    }

    /** Waits for the live output to drain, filling in recorded output a runtime did not stream. */
    private async drain(result: ExecutionResult | undefined): Promise<void> {
        const ended = (stream: Readable | undefined) => !stream || stream.readableEnded || stream.destroyed
            ? Promise.resolve()
            : new Promise<void>(resolve => {
                const timer = setTimeout(resolve, OUTPUT_DRAIN_MS);
                stream.once('end', () => { clearTimeout(timer); resolve(); });
                stream.once('close', () => { clearTimeout(timer); resolve(); });
            });
        await Promise.all([ended(this.handle?.stdout), ended(this.handle?.stderr)]);
        if (!this.received.stdout && result?.stdout) this.noteStdout(result.stdout.endsWith('\n') ? result.stdout : `${result.stdout}\n`);
        else if (result?.stdout) this.completeFromRecorded(result.stdout);
        if (!this.received.stderr && result?.stderr) this.stderr = result.stderr.slice(-64 * 1024);
    }

    /**
     * Adds the recorded stdout lines the live stream never delivered. A live
     * stream can end before the run's last lines arrive (Fly's log stream stops
     * when the Machine exits), and those lines (the provider's last events, the
     * Codex driver's `propr/step/end`) are the ones that say why the step ended.
     */
    private completeFromRecorded(stdout: string): void {
        const recorded = stdout.split('\n').filter(Boolean);
        const tail = missingRecordedLines(this.lines, recorded);
        if (!tail.length) return;
        // The recorded output holds the complete form of a line the stream cut short.
        this.partialLine = '';
        for (const line of tail) this.noteLine(line);
    }
}

/**
 * The lines of a run's recorded stdout after those its live stream delivered,
 * aligned on the last live line (recorded output can be a tail of the whole);
 * none when the two cannot be aligned.
 */
export function missingRecordedLines(live: readonly string[], recorded: readonly string[]): string[] {
    if (!live.length) return [...recorded];
    const last = live[live.length - 1];
    // By position first: a line printed more than once (a heartbeat) would align too late.
    if (recorded[live.length - 1] === last) return recorded.slice(live.length);
    const index = recorded.lastIndexOf(last);
    return index >= 0 ? recorded.slice(index + 1) : [];
}

/**
 * Stages the store, builds the step's spec and dispatches the run with the
 * step's input on stdin. A stopped `signal` never dispatches the run.
 */
export async function startRemoteGoalStep(launch: RemoteGoalStepLaunch, options: RemoteGoalStepOptions): Promise<RemoteGoalStep> {
    const stage = stageRemoteGoalSession(launch.storeDir, launch.stagingRoot, launch.layout);
    let spec: AgentRunSpec;
    try {
        options.signal?.throwIfAborted();
        spec = await options.buildRunSpec(stage);
        // Preparing the spec is asynchronous: a stop may have won meanwhile, and the run must not start.
        options.signal?.throwIfAborted();
        launch.runOptions.signal?.throwIfAborted();
    } catch (error) {
        stage.cleanup();
        throw error;
    }
    const run = launch.run ?? runAgent;
    const signal = options.signal && launch.runOptions.signal
        ? AbortSignal.any([launch.runOptions.signal, options.signal])
        : options.signal ?? launch.runOptions.signal;
    const runOptions: AgentRunOptions = { ...launch.runOptions, stdinData: options.stdin, preserveOutputOnTimeout: true, ...(signal && { signal }) };
    return new RemoteGoalStep(hooks => run(launch.config, spec, runOptions, hooks), stage,
        { providerStarted: options.providerStarted, accept: options.accept, provider: options.provider, signal });
}

/**
 * Adds what an attempt's remote steps report to its result: the compute they
 * were billed for and, if one ended without its session being saved, that the
 * goal's session is unusable (the input stays pending and the older session is
 * kept for a manual Continue).
 */
export function withRemoteGoalStepOutcome(response: AgentExecutionResult, steps: readonly RemoteGoalStep[]): AgentExecutionResult {
    const computeUsage = sumComputeUsage(steps.flatMap(step => step.computeUsage ? [step.computeUsage] : []));
    if (computeUsage) response.computeUsage = computeUsage;
    if (!response.success && steps.some(step => step.stateUnsaved)) response.goalSessionUnusable = true;
    return response;
}
