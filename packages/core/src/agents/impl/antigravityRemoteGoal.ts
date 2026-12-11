import { PassThrough, type Readable } from 'node:stream';
import type { ExecutionResult } from '../../claude/docker/dockerExecutor.js';
import { sumComputeUsage, type AgentRunComputeUsage } from '../runtime/computeUsage.js';
import type { AgentRunOptions } from '../runtime/dockerRuntime.js';
import { stageRemoteGoalSession, type RemoteGoalSessionStage } from '../runtime/goalSessionState.js';
import { getAgentRuntime, runAgent } from '../runtime/registry.js';
import type { AgentRunConfigSelection, AgentRunHandle, AgentRunSpec } from '../runtime/types.js';
import type { AgentConfig, AgentExecutionResult, AgentTaskOptions } from '../types.js';
import type { AntigravityInvocation } from './antigravityGoalStream.js';
import { ANTIGRAVITY_GOAL_STORE_LAYOUT, prepareAntigravityGoalStore } from './utils/antigravityGoalStore.js';

/** How long a finished run's live output may still take to drain before the run's recorded output is used. */
const OUTPUT_DRAIN_MS = 2_000;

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
    private received = { stdout: false, stderr: false };

    constructor(
        start: (hooks: { onStart: (handle: AgentRunHandle<ExecutionResult>) => void }) => Promise<ExecutionResult>,
        private readonly stage: RemoteGoalSessionStage,
    ) {
        this.done = this.settle(start);
    }

    failure(): string | undefined {
        return this.error;
    }

    /**
     * The run ended but its conversation store was not saved (missing, empty,
     * unchanged or rejected, for example as too large). The saved store still
     * holds the previous invocation's conversation, so retrying would resume
     * that older state and fail the same way.
     */
    get stateUnsaved(): boolean {
        return this.unsaved;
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
            if (!target.writableEnded) target.write(chunk);
        });
        source.on('error', () => undefined);
    }

    private async settle(start: ConstructorParameters<typeof RemoteAntigravityInvocation>[0]): Promise<void> {
        let result: ExecutionResult | undefined;
        try {
            result = await start({ onStart: handle => this.attach(handle) });
            this.computeUsage = result.computeUsage;
        } catch (error) {
            this.error = (error as Error).message;
        }
        await this.drain(result);
        try {
            if (!this.error) {
                this.error = this.collectState();
                this.unsaved = Boolean(this.error);
            }
        } finally {
            this.stage.cleanup();
        }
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
        if (!this.received.stdout && result?.stdout) this.stdout.write(result.stdout);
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

    private collectState(): string | undefined {
        let collected;
        try {
            collected = this.stage.collect();
        } catch (error) {
            return `Could not save the Antigravity conversation store returned by the remote goal invocation: ${(error as Error).message}`;
        }
        if (!collected) return 'The remote goal invocation did not return its Antigravity conversation store, so the goal cannot resume the conversation';
        if (!collected.files.length) return 'The remote goal invocation returned an empty Antigravity conversation store, so the goal cannot resume the conversation';
        if (!collected.changed.length) return 'The remote goal invocation recorded nothing in the Antigravity conversation store, so the goal cannot resume the conversation';
        return undefined;
    }
}

/**
 * The remote launch of an agent's goal attempt, or undefined on a runtime that
 * bind-mounts (Docker), where the agent's configuration is the conversation's
 * home. Prepares the goal's store, which a resumed conversation must have.
 */
export function remoteAntigravityGoalLaunch(
    config: AgentConfig,
    options: Pick<AgentTaskOptions, 'goalId' | 'resumeConversationId' | 'resumeSessionId' | 'worktreePath' | 'taskId'>,
    buildRunSpec: AntigravityRemoteGoalLaunch['buildRunSpec'],
    runOptions: Pick<AgentRunOptions, 'agentAlias' | 'diagnostics' | 'timeout' | 'model'>,
): AntigravityRemoteGoalLaunch | undefined {
    if (getAgentRuntime(config).capabilities.supportsBindMounts) return undefined;
    if (!options.goalId) throw new Error('Antigravity goal runs need the goal identity to keep their conversation');
    return {
        config, buildRunSpec,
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
    return new RemoteAntigravityInvocation(hooks => run(launch.config, spec, runOptions, hooks), stage);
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
