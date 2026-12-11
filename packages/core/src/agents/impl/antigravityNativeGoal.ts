import { assertNativeLogAdmission, prepareProviderCapture, attachProviderCapture, type DiagnosticAgent } from '../../diagnostics/managedLogRuntime.js';
import { antigravityRequestedCliModel } from './antigravityModelIds.js';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { GOAL_CONTINUE_INPUT, NATIVE_GOAL_COMMAND_PREFIX, parseGoalCheckpointDeclaration } from '../../goals.js';
import {
    getDockerRunContainerName,
    getExecutionAbortError,
    getExecutionOwnershipContext,
    resolveExecutionArgs,
} from '../../claude/docker/dockerExecutionOwnership.js';
import type {
    AgentExecutionResult,
    AgentTaskOptions,
    GoalCheckpointOutcome,
    GoalExecutionControl,
} from '../types.js';
import {
    aggregateDeltaMessages,
    filterAntigravityAnalysisEvents,
    normalizeAntigravityModelId,
    parseAntigravityJsonl,
    type AntigravityOutputEvent,
} from './utils/antigravityOutputParser.js';
import { splitAntigravityInvocations } from './utils/antigravityInvocations.js';
import { LiveAgentOutput } from './utils/liveAgentOutput.js';
import { spawnWithNetworkPolicy } from '../../claude/docker/dockerNetworkPolicy.js';
import { assertNativeGoalRuntime } from '../runtime/registry.js';
import { GoalSessionStateError } from '../runtime/goalSessionState.js';
import {
    startRemoteAntigravityInvocation, withRemoteInvocationOutcome, type AntigravityRemoteGoalLaunch, type RemoteAntigravityInvocation,
} from './antigravityRemoteGoal.js';
import {
    ANTIGRAVITY_GOAL_COMPLETE_MARKER,
    AntigravityGoalStream,
    sumAntigravitySegmentUsage,
    type AntigravityGoalSegment,
} from './antigravityGoalStream.js';

export { sumAntigravitySegmentUsage };

const execFileAsync = promisify(execFile);
const CONTROL_POLL_MS = 400;
/** How long a requested interrupt waits for the running step to finish first. */
const STEP_BOUNDARY_GRACE_MS = 30_000;
const MAX_UNEXPLAINED_TURN_ENDS = 3;

type StopState = 'paused' | 'cancelled';
type Declaration = ReturnType<typeof parseGoalCheckpointDeclaration>;

export interface AntigravityGoalCompletion {
    status: 'completed' | 'failed' | 'interrupted';
    error?: string;
    /** The last invocation was interrupted before `agy` started: it delivered no input and changed no conversation. */
    notStarted?: boolean;
}

interface GoalMessage {
    text: string;
    /** Pending-input ids settled once the invocation carrying this message starts. */
    inputIds: string[];
}

/** Starts one invocation of the goal conversation; `launch` sends the native `/goal` command. */
export type StartAntigravitySegment = (
    message: string,
    options: { conversationId?: string; launch: boolean },
) => AntigravityGoalSegment | Promise<AntigravityGoalSegment>;

function checkpointFeedback(outcome: GoalCheckpointOutcome): string {
    if (!outcome.accepted) {
        return `ProPR rejected your checkpoint declaration: ${outcome.error || 'The declaration could not be published'}. No checkpoint was committed. Correct the declaration and continue working toward the goal.`;
    }
    return outcome.commitSha
        ? `ProPR accepted and published your checkpoint as commit ${outcome.commitSha}. Continue working toward the goal.`
        : 'ProPR accepted your checkpoint, but there were no matching changes to commit. Continue working toward the goal.';
}

interface SegmentObservation {
    segment: AntigravityGoalSegment;
    stopRequested: StopState | null;
    interrupted: boolean;
    declaration: Declaration;
}

/**
 * Antigravity owns the goal loop: after `/goal` its stop hook keeps the agent
 * working until it marks the goal complete. Its print mode queues stdin input
 * until that loop ends, so ProPR reaches a boundary by interrupting at the next
 * finished step and resuming the exact conversation, which keeps the goal set.
 */
class AntigravityGoalProtocol {
    private turn = 0;
    private readonly control: GoalExecutionControl;
    private identityReported = false;
    /** A continued terminal goal sets its native goal again in the existing conversation. */
    private rearmPending: boolean;
    conversationId?: string;
    readonly segments: AntigravityGoalSegment[] = [];
    lastResponse?: string;

    constructor(
        private readonly startSegment: StartAntigravitySegment,
        private readonly options: AgentTaskOptions,
        private readonly command: string,
    ) {
        this.control = options.goalControl!;
        this.conversationId = options.resumeConversationId || options.resumeSessionId;
        this.rearmPending = Boolean(options.continueTerminalGoal && this.conversationId);
    }

    private async requestedStop(): Promise<StopState | null> {
        const { desiredState } = await this.control.load();
        return desiredState === 'running' ? null : desiredState;
    }

    /** The first message of this attempt: the goal itself, or what resumes it. */
    private initialMessage(): GoalMessage {
        const { initialControlInputId: inputId, initialControlInputMessage: input, initialGoalFeedback } = this.options;
        if (!this.conversationId) {
            // The delivery context rides with the command so the goal's first
            // turn already works under ProPR's delivery policy.
            return {
                text: input ? `${this.command}\n\n${input}` : this.command,
                inputIds: input && inputId ? [inputId] : [],
            };
        }
        const texts = [initialGoalFeedback, input].filter((text): text is string => Boolean(text));
        if (this.rearmPending) {
            // The native goal may have ended with the earlier run; the command
            // arms it again before the continuation instructions.
            return { text: [this.command, ...texts].join('\n\n'), inputIds: input && inputId ? [inputId] : [] };
        }
        return {
            text: texts.length ? texts.join('\n\n') : GOAL_CONTINUE_INPUT,
            inputIds: input && inputId ? [inputId] : [],
        };
    }

    /**
     * Waits for the invocation to report its conversation; whether it was
     * interrupted meanwhile. A remote invocation can spend minutes on its
     * Sprite or Machine, the clone and `.propr/setup.sh` before agy reports:
     * a pause, cancel or queued input then ends it, before agy starts if it
     * has not yet (see RemoteAntigravityInvocation).
     */
    private async waitForIdentity(segment: AntigravityGoalSegment, carried: readonly string[]): Promise<boolean> {
        let interrupted = false;
        let nextControlCheck = 0;
        while (!segment.conversationId && !segment.exited) {
            await segment.waitForActivity(CONTROL_POLL_MS);
            await this.control.heartbeat();
            if (!segment.savesStateOnExit || interrupted || Date.now() < nextControlCheck) continue;
            nextControlCheck = Date.now() + CONTROL_POLL_MS;
            if (!segment.conversationId && !segment.exited && (await this.controlBoundary(carried)).boundary) {
                interrupted = true;
                segment.interrupt();
            }
        }
        if (segment.protocolError) throw new Error(segment.protocolError);
        if (!segment.conversationId) return interrupted;
        if (this.conversationId && segment.conversationId !== this.conversationId) {
            throw new Error(`Antigravity resumed conversation "${segment.conversationId}" instead of "${this.conversationId}"`);
        }
        this.conversationId = segment.conversationId;
        // Every attempt reports its confirmed identity once, as the Claude and
        // Codex siblings do: the worker acknowledges controls and marks the
        // backing task as executing from this callback.
        if (!this.identityReported) {
            this.identityReported = true;
            await this.options.onSessionId?.(segment.conversationId, segment.conversationId);
        }
        return interrupted;
    }

    /**
     * Whether a pause, cancel, or queued input calls for a boundary, and which
     * stop. Input the running invocation already carries is not queued input.
     */
    private async controlBoundary(carried: readonly string[]): Promise<{ boundary: boolean; stop: StopState | null }> {
        const snapshot = await this.control.load();
        const stop = snapshot.desiredState === 'running' ? null : snapshot.desiredState;
        return { boundary: Boolean(stop) || snapshot.pendingInputs.some(input => !carried.includes(input.id)), stop };
    }

    private async observe(segment: AntigravityGoalSegment, launch: boolean, carried: readonly string[], alreadyInterrupted: boolean): Promise<SegmentObservation> {
        let cursor = 0;
        let declaration: Declaration = null;
        let stopRequested: StopState | null = null;
        let interruptRequestedAt: number | null = alreadyInterrupted ? Date.now() : null;
        let interrupted = alreadyInterrupted;
        let completing = false;
        let nextControlCheck = 0;
        while (!segment.exited) {
            for (const text of segment.textsAfter(cursor)) {
                declaration = parseGoalCheckpointDeclaration(text) ?? declaration;
                completing ||= text.includes(ANTIGRAVITY_GOAL_COMPLETE_MARKER);
            }
            cursor = segment.textCursor;
            // A checkpoint ends the agent's turn, as it does for Claude and Codex,
            // unless the goal is already finishing on its own.
            let boundary = interruptRequestedAt !== null || (Boolean(declaration) && !completing);
            // Stream lines wake this loop far more often than controls change.
            if (Date.now() >= nextControlCheck) {
                nextControlCheck = Date.now() + CONTROL_POLL_MS;
                await this.control.heartbeat();
                if (!boundary && !segment.result) {
                    const controls = await this.controlBoundary(carried);
                    stopRequested = controls.stop;
                    boundary = controls.boundary;
                }
            }
            if (boundary) interruptRequestedAt ??= Date.now();
            if (!interrupted && !segment.result && interruptRequestedAt !== null
                && this.atBoundary(segment, launch, interruptRequestedAt)) {
                interrupted = true;
                segment.interrupt();
            }
            await segment.waitForActivity(CONTROL_POLL_MS);
        }
        for (const text of segment.textsAfter(cursor)) declaration = parseGoalCheckpointDeclaration(text) ?? declaration;
        return { segment, stopRequested, interrupted, declaration };
    }

    /**
     * Interrupt after a finished step, or once the grace period runs out. A
     * launch waits for its first finished step, so the native goal is
     * established before the conversation is resumed.
     */
    private atBoundary(segment: AntigravityGoalSegment, launch: boolean, requestedAt: number): boolean {
        if (Date.now() - requestedAt >= STEP_BOUNDARY_GRACE_MS) return true;
        return !segment.stepActive && (segment.stepCompleted || !launch);
    }

    private async publish(declaration: NonNullable<Declaration>, turnId: string): Promise<string> {
        if ('rejected' in declaration) {
            await this.control.rejectCheckpoint({
                kind: 'agent', error: declaration.error, commitMessage: declaration.message,
                include: declaration.include, exclude: declaration.exclude, summary: declaration.summary,
            }, turnId);
            return checkpointFeedback({ accepted: false, error: declaration.error });
        }
        return checkpointFeedback(await this.control.publishCheckpoint({
            kind: 'agent', commitMessage: declaration.message,
            include: declaration.include, exclude: declaration.exclude, summary: declaration.summary,
        }, turnId));
    }

    /** The goal is finished, so input queued while it ran can no longer reach it. */
    private async settleUndeliveredInputs(segment: AntigravityGoalSegment): Promise<void> {
        const { pendingInputs } = await this.control.load();
        for (const input of pendingInputs) {
            if (segment.protocolError) throw new Error(segment.protocolError);
            await this.control.markInputUndeliverable(input.id, 'Antigravity native goal completed before this input could be delivered');
        }
    }

    /** Operator input queued while the goal ran, delivered as the next invocation's message. */
    private async nextMessage(feedback: string | undefined): Promise<GoalMessage> {
        const { pendingInputs } = await this.control.load();
        const texts = [feedback, ...pendingInputs.map(input => input.message)].filter((text): text is string => Boolean(text));
        return {
            text: texts.length ? texts.join('\n\n') : GOAL_CONTINUE_INPUT,
            inputIds: pendingInputs.map(input => input.id),
        };
    }

    private async markDelivered(segment: AntigravityGoalSegment, inputIds: readonly string[], turnId: string): Promise<void> {
        for (const inputId of inputIds) {
            if (segment.protocolError) throw new Error(segment.protocolError);
            await this.control.markInputDelivered(inputId, turnId);
        }
    }

    private async runSegment(message: GoalMessage): Promise<SegmentObservation & { turnId: string }> {
        // Only a launch keeps slash commands enabled, so a re-arm runs as one.
        const launch = !this.conversationId || this.rearmPending;
        this.rearmPending = false;
        const segment = await this.startSegment(message.text, { conversationId: this.conversationId, launch });
        this.segments.push(segment);
        const interruptedEarly = await this.waitForIdentity(segment, message.inputIds);
        this.turn += 1;
        const turnId = `${this.conversationId ?? 'antigravity'}:${this.turn}`;
        // The CLI reports its conversation only after accepting the prompt.
        if (segment.conversationId) {
            if (segment.protocolError) throw new Error(segment.protocolError);
            if (launch && this.options.continueTerminalGoal) await this.options.onGoalRearmed?.();
            // A remote invocation's conversation store is saved only once it
            // has ended: until then, Continue would resume a conversation that
            // never received this input, so it stays pending.
            if (!segment.savesStateOnExit) await this.markDelivered(segment, message.inputIds, turnId);
        }
        if (segment.protocolError) throw new Error(segment.protocolError);
        await this.control.setActiveTurn(turnId);
        const carried = segment.savesStateOnExit && segment.conversationId ? message.inputIds : [];
        const observation = await this.observe(segment, launch, carried, interruptedEarly);
        await this.control.setActiveTurn(null);
        // The invocation has ended: without a protocol error, its store (which holds the input) was saved.
        if (carried.length && !segment.protocolError) await this.markDelivered(segment, carried, turnId);
        if (segment.result?.response) this.lastResponse = segment.result.response;
        return { ...observation, turnId };
    }

    async run(): Promise<AntigravityGoalCompletion> {
        if (await this.requestedStop()) return { status: 'interrupted', error: 'Goal stopped at a provider turn boundary' };
        let message: GoalMessage | AntigravityGoalCompletion = this.initialMessage();
        const counters = { nudges: 0, rejections: 0 };
        while (!('status' in message)) {
            const observation = await this.runSegment(message);
            message = await this.settle(observation, counters);
        }
        return message;
    }

    private isGoalComplete(segment: AntigravityGoalSegment, stop: StopState | null): boolean {
        const result = segment.result;
        return stop !== 'cancelled' && result?.status === 'success' && result.response.includes(ANTIGRAVITY_GOAL_COMPLETE_MARKER);
    }

    /** Decide what an invocation's end means: completion, stop, failure, or the next message. */
    private async settle(
        { segment, stopRequested, interrupted, declaration, turnId }: SegmentObservation & { turnId: string },
        counters: { nudges: number; rejections: number },
    ): Promise<GoalMessage | AntigravityGoalCompletion> {
        // A stop that landed before agy started leaves the saved conversation
        // exact: the goal pauses, or resumes with the input, from it.
        if (segment.notStarted) {
            return { status: 'interrupted', notStarted: true, error: 'The goal step was stopped at its boundary before Antigravity started' };
        }
        if (!segment.conversationId) {
            return { status: 'failed', error: segment.errorText || 'Antigravity goal invocation did not report a resumable conversation' };
        }
        if (segment.protocolError) return { status: 'failed', error: segment.protocolError };
        const feedback = declaration ? await this.publish(declaration, turnId) : undefined;
        const stop = stopRequested ?? await this.requestedStop();
        if (segment.protocolError) return { status: 'failed', error: segment.protocolError };
        const result = segment.result;
        // A goal that finished keeps its completion unless it was cancelled.
        if (this.isGoalComplete(segment, stop)) {
            await this.settleUndeliveredInputs(segment);
            return { status: 'completed' };
        }
        if (stop) return { status: 'interrupted', error: 'Goal stopped at a provider turn boundary' };
        counters.rejections = declaration && 'rejected' in declaration ? counters.rejections + 1 : 0;
        if (counters.rejections > MAX_UNEXPLAINED_TURN_ENDS) {
            return { status: 'failed', error: 'Antigravity repeatedly declared checkpoints that ProPR rejected' };
        }
        if (!interrupted && result?.status !== 'success') {
            return { status: 'failed', error: segment.errorText || 'Antigravity goal invocation ended with an error' };
        }
        counters.nudges = interrupted || feedback ? 0 : counters.nudges + 1;
        if (counters.nudges > MAX_UNEXPLAINED_TURN_ENDS) {
            return { status: 'failed', error: 'Antigravity repeatedly ended its turn without marking the native goal complete' };
        }
        return this.nextMessage(feedback);
    }
}

export async function runAntigravityGoalProtocol(
    startSegment: StartAntigravitySegment,
    options: AgentTaskOptions,
    command: string,
): Promise<AntigravityGoalCompletion & { conversationId?: string; segments: AntigravityGoalSegment[]; lastResponse?: string }> {
    const protocol = new AntigravityGoalProtocol(startSegment, options, command);
    const completion = await protocol.run();
    return { ...completion, conversationId: protocol.conversationId, segments: protocol.segments, lastResponse: protocol.lastResponse };
}

async function detectContainer(containerName: string | null, callback: AgentTaskOptions['onContainerId']): Promise<void> {
    if (!containerName || !callback) return;
    for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
            const { stdout } = await execFileAsync('docker', ['inspect', '--format', '{{.Id}}', containerName]);
            if (stdout.trim()) return void await callback(stdout.trim(), containerName);
        } catch { /* container creation may still be in progress */ }
        await new Promise(resolve => setTimeout(resolve, 200));
    }
}

export interface AntigravityNativeGoalLaunch {
    /** Direct agent alias charged by physical admission. */
    agentAlias: string;
    diagnostics?: DiagnosticAgent;
    /** The agent's runtime selection, resolved before every segment: Docker segments launch `docker run` directly. */
    runtime?: string;
    /**
     * Set on Sprites and Fly Machines: every segment is one ordinary run that
     * carries the goal's conversation store (see antigravityRemoteGoal.ts);
     * `buildDockerArgs` is not used.
     */
    remote?: AntigravityRemoteGoalLaunch;
    /** Docker args for one invocation; `launch` keeps slash commands enabled for `/goal`. */
    buildDockerArgs(options: { conversationId?: string; launch: boolean }): string[] | Promise<string[]>;
    model: string;
    requestedCliModel?: string;
    timeoutMs: number;
}

/** Run one attempt of an Antigravity native `/goal` conversation with live ProPR controls. */
export async function executeAntigravityNativeGoal(
    options: AgentTaskOptions,
    launch: AntigravityNativeGoalLaunch,
): Promise<AgentExecutionResult> {
    const start = Date.now();
    const control = options.goalControl;
    if (!control || !options.nativeGoalObjective) {
        throw new Error('Antigravity native goal execution requires durable goal controls and an objective');
    }
    const ownership = getExecutionOwnershipContext();
    const output = new LiveAgentOutput(options.taskId, records => control.appendOutput(records), 'antigravity-goal');
    let current: { stop(): void } | null = null;
    const invocations: RemoteAntigravityInvocation[] = [];
    let expired = false;
    const stopCurrent = (): void => { current?.stop(); };
    ownership?.signal.addEventListener('abort', stopCurrent, { once: true });
    const deadline = setTimeout(() => { expired = true; stopCurrent(); }, launch.timeoutMs);
    /** The cancellation or timeout that has won, if either has. */
    const stopped = (): Error | null => getExecutionAbortError(ownership?.signal)
        ?? (expired ? new Error('Antigravity native goal attempt exceeded its execution timeout') : null);
    const startSegment: StartAntigravitySegment = async (message, segmentOptions) => {
        const stop = stopped();
        if (stop) throw stop;
        assertNativeGoalRuntime({ runtime: launch.runtime, type: 'antigravity' });
        const requestedCliModel = launch.requestedCliModel ?? (launch.model !== 'unknown' ? antigravityRequestedCliModel(launch.model, options.reasoningLevel) : undefined);
        if (launch.remote) {
            // Registered before the run spec is prepared: an abort or the
            // deadline while it is prepared must stop this invocation, not the
            // previous one, and the run is then never dispatched.
            const cancel = new AbortController();
            current = { stop: () => cancel.abort(new Error('Antigravity native goal invocation stopped')) };
            const invocation = await startRemoteAntigravityInvocation(launch.remote, message, { ...segmentOptions, signal: cancel.signal })
                .catch((error: Error) => { throw stopped() ?? error; });
            invocations.push(invocation);
            // The launch is asynchronous: a stop that won meanwhile ends the run it dispatched.
            const launchStop = stopped();
            if (launchStop) {
                cancel.abort(launchStop);
                throw launchStop;
            }
            return new AntigravityGoalStream(invocation, output, requestedCliModel);
        }
        // Registered before the launch, as for a remote invocation: a stop
        // while `docker run` is minted or spawned kills this invocation.
        let child: ChildProcess | undefined;
        current = { stop: () => { child?.kill('SIGTERM'); } };
        const dockerArgs = await launch.buildDockerArgs(segmentOptions);
        // Minting is asynchronous: cancellation or timeout may have won meanwhile.
        const mintStop = stopped();
        if (mintStop) throw mintStop;
        const args = resolveExecutionArgs('docker', dockerArgs, options.taskId, ownership?.attemptGeneration);
        assertNativeLogAdmission(launch.diagnostics);
        child = await spawnWithNetworkPolicy(args, (runArgs, launched) => {
            const capture = launch.diagnostics ? prepareProviderCapture({ ...launch.diagnostics, attribution: { task: options.taskId, attempt: ownership?.attemptGeneration } }, runArgs, launched?.environment, launched?.createArgs ?? args) : null;
            const spawned = spawn('docker', runArgs, { stdio: ['pipe', 'pipe', 'pipe'], cwd: options.worktreePath });
            attachProviderCapture(spawned, capture);
            return spawned;
        }, { agentAlias: launch.agentAlias });
        // Spawning is asynchronous too: a stop that won meanwhile kills the child.
        const spawnStop = stopped();
        if (spawnStop) {
            child.kill('SIGTERM');
            throw spawnStop;
        }
        // Print mode reads the prompt from non-TTY stdin, avoiding argv limits.
        child.stdin?.end(message);
        void detectContainer(getDockerRunContainerName(args), options.onContainerId);
        return new AntigravityGoalStream(child, output, requestedCliModel);
    };
    let run: Awaited<ReturnType<typeof runAntigravityGoalProtocol>> | undefined;
    let failure: string | undefined;
    /** The goal's store can no longer be carried to a remote run (for example, it outgrew the seed cap). */
    let storeUncarriable = false;
    try {
        const command = options.nativeGoalObjective.startsWith(NATIVE_GOAL_COMMAND_PREFIX)
            ? options.nativeGoalObjective
            : `${NATIVE_GOAL_COMMAND_PREFIX}${options.nativeGoalObjective}`;
        run = await runAntigravityGoalProtocol(startSegment, options, command);
    } catch (error) {
        const abort = getExecutionAbortError(ownership?.signal);
        storeUncarriable = !abort && error instanceof GoalSessionStateError;
        failure = (abort ?? error as Error).message;
    } finally {
        // An abort kills the running invocation, which the protocol sees as a
        // CLI failure; report the abort itself instead.
        failure ??= stopped()?.message;
        clearTimeout(deadline);
        ownership?.signal.removeEventListener('abort', stopCurrent);
        stopCurrent();
        // A stopped remote invocation still returns its workspace before it settles.
        await Promise.all(invocations.map(invocation => invocation.done.catch(() => undefined)));
        await control.setActiveTurn(null).catch(() => undefined);
        await output.close();
    }
    const response = goalAttemptResult(run, { failure, raw: output.raw, model: launch.model, executionTimeMs: Date.now() - start });
    // Every retry would fail the same way, so the worker fails the goal; its input stays pending.
    if (storeUncarriable && !response.success) response.goalSessionUnusable = true;
    return withRemoteInvocationOutcome(response, invocations);
}

/**
 * Analysis events of a goal attempt's recorded stream. Each invocation is
 * filtered on its own: an interrupted invocation's narration must not be
 * superseded by a later invocation's terminal response.
 */
export function antigravityGoalConversationLog(raw: string): AntigravityOutputEvent[] {
    return splitAntigravityInvocations(raw).flatMap(invocation =>
        filterAntigravityAnalysisEvents(aggregateDeltaMessages(parseAntigravityJsonl(invocation).conversationLog)))
        // An empty ERROR result is an interrupt at a control boundary, not a failure.
        .filter(event => !('event' in event && event.event === 'result' && !event.result.response));
}

function goalAttemptResult(
    run: Awaited<ReturnType<typeof runAntigravityGoalProtocol>> | undefined,
    { failure, raw, model: requestedModel, executionTimeMs }: { failure?: string; raw: string; model: string; executionTimeMs: number },
): AgentExecutionResult {
    const segments = run?.segments ?? [];
    const reportedModel = segments.map(segment => segment.model).filter(Boolean).pop();
    const model = reportedModel ? normalizeAntigravityModelId(reportedModel) : requestedModel;
    const conversationLog = antigravityGoalConversationLog(raw);
    const success = !failure && run?.status === 'completed';
    return {
        success,
        executionTimeMs,
        logs: raw,
        rawOutput: raw,
        summary: run?.lastResponse,
        conversationLog,
        modifiedFiles: [],
        commitMessage: null,
        sessionId: run?.conversationId,
        conversationId: run?.conversationId,
        modelUsed: model,
        providerModel: reportedModel ?? requestedModel,
        tokenUsage: sumAntigravitySegmentUsage(segments),
        exitCode: success ? 0 : 1,
        error: success ? undefined : failure || run?.error || 'Antigravity native goal did not complete',
        ...(!failure && run?.notStarted && { goalStepNotStarted: true }),
    };
}
