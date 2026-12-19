import { PassThrough, type Readable } from 'node:stream';
import type { ExecutionResult } from '../../claude/docker/dockerExecutor.js';
import { sumComputeUsage, type AgentRunComputeUsage } from '../runtime/computeUsage.js';
import type { AgentRunOptions } from '../runtime/dockerRuntime.js';
import { stageRemoteGoalSession, type CollectedGoalSession, type RemoteGoalSessionStage, type ReturnedGoalSession } from '../runtime/goalSessionState.js';
import { resolveNativeGoalLaunch, runAgent } from '../runtime/registry.js';
import type { AgentRunConfigSelection, AgentRunHandle, AgentRunSpec } from '../runtime/types.js';
import type { AgentConfig, AgentExecutionResult, AgentTaskOptions } from '../types.js';
import type { AntigravityInvocation } from './antigravityGoalStream.js';
import { AgentRunInterruptedBeforeStartError } from '../runtime/remoteRunStop.js';
import { ExecutionAbortedError } from '../../claude/docker/dockerExecutionOwnership.js';
import {
    ANTIGRAVITY_GOAL_STORE_LAYOUT, antigravityConversationDatabase, assertAntigravityGoalResumableOnDocker, prepareAntigravityGoalStore,
} from './utils/antigravityGoalStore.js';

/** How long a finished run's live output may still take to drain before the run's recorded output is used. */
const OUTPUT_DRAIN_MS = 2_000;
/** An unfinished stdout line kept to look for agy's first event. */
const MAX_UNPARSED_LINE = 1024 * 1024;

/** An agy stream event on `line`, if it is one: its kind and, on `init`, the conversation it reports. */
function agyEvent(line: string): { conversationId?: string } | undefined {
    if (!line.trim().startsWith('{')) return undefined;
    let parsed: { event?: unknown; conversation_id?: unknown };
    try { parsed = JSON.parse(line) as typeof parsed; } catch { return undefined; }
    if (typeof parsed.event !== 'string') return undefined;
    return parsed.event === 'init' && typeof parsed.conversation_id === 'string' ? { conversationId: parsed.conversation_id } : {};
}

/**
 * Whether a run ended because it was aborted (cancellation, the attempt's
 * deadline, an ownership loss) rather than failing. An aborted run applied
 * nothing to the worktree and saved no store, so both still match the
 * previous invocation and the goal can be retried from them.
 */
function isAbort(error: unknown, signal: AbortSignal | undefined): boolean {
    if (signal?.aborted) return true;
    for (let current = error, depth = 0; current && depth < 5; current = (current as Error).cause, depth++) {
        if (current instanceof ExecutionAbortedError || (current as Error).name === 'AbortError') return true;
    }
    return false;
}

/** Whether a run was stopped at a goal boundary before its command started (possibly wrapped). */
function isInterruptedBeforeStart(error: unknown): boolean {
    for (let current = error, depth = 0; current && depth < 5; current = (current as Error).cause, depth++) {
        if (current instanceof AgentRunInterruptedBeforeStartError) return true;
    }
    return false;
}

/**
 * How an Antigravity goal runs on Sprites or Fly Machines: every invocation of
 * the goal conversation is one ordinary run (admission, the clone workspace
 * transport, billing), and the conversation store travels with it.
 */
export interface AntigravityRemoteGoalLaunch {
    /** The agent configuration the run is dispatched on. */
    config: AgentRunConfigSelection;
    /** The goal's conversation store on the worker (see antigravityGoalStore.ts). */
    storeDir: string;
    /** The run spec of one invocation carrying `session`. */
    buildRunSpec(options: { conversationId?: string; launch: boolean; session: RemoteGoalSessionStage }): AgentRunSpec | Promise<AgentRunSpec>;
    /** Launch options shared by every invocation (alias, diagnostics, task, workspace, timeout). */
    runOptions: AgentRunOptions;
    /** Test seams. */
    run?: typeof runAgent;
    stagingRoot?: string;
}

/**
 * One invocation as a run on a remote runtime. Its output streams live from
 * the run handle; an interrupt asks the runtime to end the run at the goal
 * boundary (the in-run wrapper turns that into Ctrl+C), and the run returns
 * its workspace and conversation store as usual.
 *
 * `done` settles only once the run has ended, its workspace was applied to the
 * worker's worktree and the returned store was saved, so a checkpoint the
 * protocol publishes next commits this invocation's work. A store that did not
 * come back, came back empty or unchanged fails the invocation: resuming the
 * conversation would continue from older state.
 *
 * The exception is an invocation interrupted before `agy` did anything: the
 * stop landed while the Sprite or Machine was prepared, during the clone or
 * `.propr/setup.sh`, or before `agy` printed an event, and the store came back
 * unchanged or not at all. The saved store is still exact, so the invocation
 * did not start (see {@link RemoteAntigravityInvocation.notStarted}).
 */
export class RemoteAntigravityInvocation implements AntigravityInvocation {
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly done: Promise<void>;
    computeUsage?: AgentRunComputeUsage;
    private handle?: AgentRunHandle<ExecutionResult>;
    private interruptRequested = false;
    private error?: string;
    private unsaved = false;
    private unstarted = false;
    private received = { stdout: false, stderr: false };
    /** Whether `agy` printed a stream event; the unfinished last line until then. */
    private agyStarted = false;
    /** The conversation agy's `init` event reported, until which stdout is scanned. */
    private reportedConversationId?: string;
    private partialLine = '';

    constructor(
        start: (hooks: { onStart: (handle: AgentRunHandle<ExecutionResult>) => void }) => Promise<ExecutionResult>,
        private readonly stage: RemoteGoalSessionStage,
        private readonly options: {
            /** The conversation this invocation resumes; a launch learns it from agy's `init` event. */
            conversationId?: string;
            /** Aborts the run (cancellation, the attempt's deadline). */
            signal?: AbortSignal;
        } = {},
    ) {
        this.done = this.settle(start);
    }

    /** The goal conversation, once known: its database must come back with the store. */
    private get conversationId(): string | undefined {
        return this.options.conversationId ?? this.reportedConversationId;
    }

    failure(): string | undefined {
        return this.error;
    }

    /**
     * The run ended but its conversation store was not saved (missing, empty,
     * unchanged, without a changed conversation database, or rejected, for
     * example as too large, or the run failed after `agy` started, before its
     * store was collected). The saved store still holds the previous
     * invocation's conversation, so retrying would resume that older state and
     * fail the same way. An aborted run (cancellation, the attempt's deadline)
     * is not unsaved: it applied nothing to the worktree, so both still match.
     */
    get stateUnsaved(): boolean {
        return this.unsaved;
    }

    /**
     * Interrupted (pause, input, model change) before `agy` started: it
     * received no input and the goal's saved store (or none, before the first
     * invocation) is unchanged, so the goal resumes from it.
     */
    notStarted(): boolean {
        return this.unstarted;
    }

    interrupt(): void {
        this.interruptRequested = true;
        this.handle?.interrupt?.();
    }

    private attach(handle: AgentRunHandle<ExecutionResult>): void {
        this.handle = handle;
        this.forward(handle.stdout, this.stdout, 'stdout');
        this.forward(handle.stderr, this.stderr, 'stderr');
        if (this.interruptRequested) handle.interrupt?.();
    }

    private forward(source: Readable, target: PassThrough, name: 'stdout' | 'stderr'): void {
        source.on('data', chunk => {
            this.received[name] = true;
            if (name === 'stdout') this.noteStdout(chunk.toString());
            if (!target.writableEnded) target.write(chunk);
        });
        source.on('error', () => undefined);
    }

    /** Watches stdout for `agy`'s first stream event (a JSON line with an `event`) and the conversation it reports. */
    private noteStdout(text: string): void {
        if (this.agyStarted && this.reportedConversationId) return;
        const lines = (this.partialLine + text).split('\n');
        this.partialLine = lines.pop() ?? '';
        // Only agy prints a line this long; it need not be parsed to know it ran.
        if (this.partialLine.length > MAX_UNPARSED_LINE) {
            this.agyStarted = true;
            this.partialLine = '';
        }
        for (const line of lines) this.noteLine(line);
    }

    private noteLine(line: string): void {
        const event = agyEvent(line);
        if (!event) return;
        this.agyStarted = true;
        this.reportedConversationId ??= event.conversationId;
    }

    private async settle(start: ConstructorParameters<typeof RemoteAntigravityInvocation>[0]): Promise<void> {
        let result: ExecutionResult | undefined;
        let aborted = false;
        try {
            result = await start({ onStart: handle => this.attach(handle) });
            this.computeUsage = result.computeUsage;
        } catch (error) {
            // The runtime never started the run's command: nothing reached agy.
            if (isInterruptedBeforeStart(error)) this.unstarted = true;
            else {
                this.error = (error as Error).message;
                aborted = isAbort(error, this.options.signal);
            }
        }
        await this.drain(result);
        this.noteLine(this.partialLine);
        // The run failed after agy started, for example because its returned
        // workspace could not be applied: the store agy changed was never
        // collected, so the saved one is older than the conversation and a
        // retry would resume it and fail the same way. A failure before agy
        // started changed nothing and keeps its usual outcome. So does an
        // abort (cancellation, the attempt's deadline): nothing was applied to
        // the worktree nor saved, so both still match the saved store.
        if (this.error && this.agyStarted && !aborted) {
            this.unsaved = true;
            this.error = `The remote goal invocation failed after Antigravity started, so its conversation store was not saved: ${this.error}`;
        }
        try {
            if (!this.error && !this.unstarted) this.saveState(result);
        } finally {
            this.stage.cleanup();
        }
    }

    private saveState(result: ExecutionResult | undefined): void {
        let collected: CollectedGoalSession | undefined;
        try {
            // Judged before it is saved: a snapshot that cannot be resumed must
            // not replace the last valid store, which a manual Continue resumes.
            collected = this.stage.collect(returned => storeProblem(returned, this.conversationId));
        } catch (error) {
            this.unsaved = true;
            this.error = `Could not save the Antigravity conversation store returned by the remote goal invocation: ${(error as Error).message}`;
            return;
        }
        if (result?.interrupted && !this.agyStarted && !collected?.changed.length) {
            this.unstarted = true;
            return;
        }
        this.error = collected ? collected.rejected : storeProblem(collected, this.conversationId);
        this.unsaved = Boolean(this.error);
    }

    /** Ends both streams once the live output has drained, filling in recorded output a runtime did not stream. */
    private async drain(result: ExecutionResult | undefined): Promise<void> {
        const ended = (stream: Readable | undefined) => !stream || stream.readableEnded || stream.destroyed
            ? Promise.resolve()
            : new Promise<void>(resolve => {
                const timer = setTimeout(resolve, OUTPUT_DRAIN_MS);
                stream.once('end', () => { clearTimeout(timer); resolve(); });
                stream.once('close', () => { clearTimeout(timer); resolve(); });
            });
        await Promise.all([ended(this.handle?.stdout), ended(this.handle?.stderr)]);
        if (!this.received.stdout && result?.stdout) {
            this.noteStdout(result.stdout);
            this.stdout.write(result.stdout);
        }
        if (!this.received.stderr && result?.stderr) this.stderr.write(result.stderr);
        const finished = (stream: PassThrough) => new Promise<void>(resolve => {
            const timer = setTimeout(resolve, OUTPUT_DRAIN_MS);
            stream.once('end', () => { clearTimeout(timer); resolve(); });
            stream.end();
            // Nothing reads a stream whose consumer has gone; do not wait for it.
            if (stream.listenerCount('data') === 0) stream.resume();
        });
        await Promise.all([finished(this.stdout), finished(this.stderr)]);
    }

}

/**
 * Why a returned store cannot be resumed, if it cannot: it is missing, empty
 * or unchanged, or, once the conversation is known, its conversation database
 * is missing, empty or unchanged.
 */
function storeProblem(returned: ReturnedGoalSession | undefined, conversationId: string | undefined): string | undefined {
    if (!returned) return 'The remote goal invocation did not return its Antigravity conversation store, so the goal cannot resume the conversation';
    if (!returned.files.length) return 'The remote goal invocation returned an empty Antigravity conversation store, so the goal cannot resume the conversation';
    if (!returned.changed.length) return 'The remote goal invocation recorded nothing in the Antigravity conversation store, so the goal cannot resume the conversation';
    if (!conversationId) return undefined;
    const database = antigravityConversationDatabase(conversationId);
    const returnedDatabase = returned.files.find(file => file.name === database);
    if (!returnedDatabase?.content.length) {
        return `The remote goal invocation returned an Antigravity conversation store without the database of conversation ${conversationId}, so the goal cannot resume the conversation`;
    }
    if (!returned.changed.includes(database)) {
        return `The remote goal invocation recorded nothing in the database of Antigravity conversation ${conversationId}, so the goal cannot resume the conversation`;
    }
    return undefined;
}

/**
 * The remote launch of an agent's goal attempt, or undefined on a runtime that
 * bind-mounts (Docker), where the agent's configuration is the conversation's
 * home. Prepares the goal's store, which a resumed conversation must have. A
 * conversation that exists only in that store (a goal started on Sprites or
 * Fly Machines) is refused on Docker, as a Docker one is refused remotely.
 */
export function remoteAntigravityGoalLaunch(
    config: AgentConfig,
    options: Pick<AgentTaskOptions, 'goalId' | 'resumeConversationId' | 'resumeSessionId' | 'worktreePath' | 'taskId'>,
    buildRunSpec: AntigravityRemoteGoalLaunch['buildRunSpec'],
    runOptions: Pick<AgentRunOptions, 'agentAlias' | 'diagnostics' | 'timeout' | 'model'>,
): AntigravityRemoteGoalLaunch | undefined {
    const { runner, remote } = resolveNativeGoalLaunch(config);
    if (!remote) {
        assertAntigravityGoalResumableOnDocker(options.goalId, options.resumeConversationId || options.resumeSessionId);
        return undefined;
    }
    if (!options.goalId) throw new Error('Antigravity goal runs need the goal identity to keep their conversation');
    return {
        config: { ...config, runtime: runner.id }, buildRunSpec,
        storeDir: prepareAntigravityGoalStore(options.goalId, options.resumeConversationId || options.resumeSessionId),
        runOptions: { ...runOptions, cwd: options.worktreePath, worktreePath: options.worktreePath, taskId: options.taskId },
    };
}

/**
 * Starts one invocation: stages the store, builds its spec and dispatches the
 * run with the prompt on stdin. A stopped `signal` never dispatches the run.
 */
export async function startRemoteAntigravityInvocation(
    launch: AntigravityRemoteGoalLaunch,
    message: string,
    options: { conversationId?: string; launch: boolean; signal?: AbortSignal },
): Promise<RemoteAntigravityInvocation> {
    const stage = stageRemoteGoalSession(launch.storeDir, launch.stagingRoot, ANTIGRAVITY_GOAL_STORE_LAYOUT);
    let spec: AgentRunSpec;
    try {
        options.signal?.throwIfAborted();
        spec = await launch.buildRunSpec({ conversationId: options.conversationId, launch: options.launch, session: stage });
        // Preparing the spec is asynchronous: a stop may have won meanwhile, and the run must not start.
        options.signal?.throwIfAborted();
        launch.runOptions.signal?.throwIfAborted();
    } catch (error) {
        stage.cleanup();
        throw error;
    }
    const run = launch.run ?? runAgent;
    const runOptions: AgentRunOptions = {
        ...launch.runOptions, stdinData: message, preserveOutputOnTimeout: true,
        ...(options.signal && { signal: launch.runOptions.signal ? AbortSignal.any([launch.runOptions.signal, options.signal]) : options.signal }),
    };
    return new RemoteAntigravityInvocation(hooks => run(launch.config, spec, runOptions, hooks), stage,
        { conversationId: options.conversationId, signal: runOptions.signal });
}

/**
 * Adds what an attempt's remote invocations report to its result: the compute
 * they were billed for and, if one ended without its store being saved, that
 * the goal's session is unusable. Retrying would resume the older store and fail
 * the same way, so the worker fails the goal instead of queuing another attempt;
 * the input stays pending and the older store is kept for a manual Continue.
 */
export function withRemoteInvocationOutcome(response: AgentExecutionResult, invocations: readonly RemoteAntigravityInvocation[]): AgentExecutionResult {
    const computeUsage = sumComputeUsage(invocations.flatMap(invocation => invocation.computeUsage ? [invocation.computeUsage] : []));
    if (computeUsage) response.computeUsage = computeUsage;
    if (!response.success && invocations.some(invocation => invocation.stateUnsaved)) response.goalSessionUnusable = true;
    return response;
}
