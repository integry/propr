/* eslint-disable max-lines -- the boundary-mode Claude goal protocol, its step output, and the attempt share one boundary */
import { boundGoalBlockerText, GOAL_BLOCKER_MAX_OPTIONS, GOAL_BLOCKER_OPTION_LIMIT, GOAL_BLOCKER_QUESTION_LIMIT, GOAL_BOUNDARY_QUESTION_SOURCE_SUFFIX } from '@propr/shared';
import { GOAL_CONTINUE_INPUT, NATIVE_GOAL_COMMAND_PREFIX, parseGoalCheckpointDeclaration } from '../../goals.js';
import { getExecutionAbortError, getExecutionOwnershipContext } from '../../claude/docker/dockerExecutionOwnership.js';
import { redactSecrets } from '../../utils/github/secretRedaction.js';
import { assertNativeGoalRuntime } from '../runtime/registry.js';
import { GoalSessionStateError, type RemoteGoalSessionStage, type ReturnedGoalSession } from '../runtime/goalSessionState.js';
import {
    startRemoteGoalStep, withRemoteGoalStepOutcome, type RemoteGoalStep, type RemoteGoalStepLaunch,
} from '../runtime/remoteGoalStep.js';
import type { AgentRunSpec } from '../runtime/types.js';
import type {
    AgentExecutionResult, AgentTaskOptions, GoalBlockerReport, GoalCheckpointOutcome, GoalControlInput, GoalExecutionControl, TokenUsage,
} from '../types.js';
import { LiveAgentOutput } from './utils/liveAgentOutput.js';
import { processDockerResult } from './utils/dockerResultProcessor.js';
import { claudeGoalTranscriptName } from './utils/claudeGoalSessionCarry.js';
import { CLAUDE_BOUNDARY_OPERATOR_QUESTION_POLICY, OPERATOR_QUESTION_MCP_TOOL, OPERATOR_QUESTION_TOOL_NAME } from './utils/operatorQuestionMcpServer.js';
import { CLAUDE_OPERATOR_QUESTION_SOURCE } from './claudeOperatorQuestions.js';
import {
    CLAUDE_GOAL_CONTEXT_PREAMBLE, claudeGoalCondition, readClaudeGoalState, type ClaudeGoalState,
} from './claudeNativeGoal.js';
import fs from 'node:fs/promises';

/**
 * Claude Code goals on Sprites and Fly Machines, in boundary mode.
 *
 * On Docker a Claude goal is one live session with stdin open: corrections
 * reach the running turn and ProPR acknowledges each checkpoint inside it.
 * The remote runtimes have no interactive stdin, so here every goal step is
 * one run (see remoteGoalStep.ts) of `claude -p --input-format stream-json`
 * whose input is written once and then closed; Claude works the turn, with
 * its native `/goal` Stop hook, until the turn ends. A step also ends when
 * ProPR interrupts it: the agent declared a checkpoint or asked the operator
 * a question, or the operator sent a correction, paused, cancelled or changed
 * the model. ProPR then commits the checkpoint from the returned workspace,
 * reads the goal's verdict from the returned transcript, and resumes the same
 * session (`--resume`) in the next step with the acknowledgement, the
 * operator's message or a nudge to continue.
 *
 * A question ends the step and pauses the goal, so no Sprite or Machine is
 * held while the goal waits: the goal shows the question under Needs you, and
 * the operator's answer resumes the session in a new step.
 */

/** Marks blockers raised at a step boundary: they outlive the attempt that raised them, waiting for the answer. */
export const CLAUDE_BOUNDARY_QUESTION_SOURCE = `${CLAUDE_OPERATOR_QUESTION_SOURCE}${GOAL_BOUNDARY_QUESTION_SOURCE_SUFFIX}`;

const CONTROL_POLL_MS = 400;
const MAX_UNEXPLAINED_TURN_ENDS = 3;

type StopState = 'paused' | 'cancelled';
type Declaration = ReturnType<typeof parseGoalCheckpointDeclaration>;

interface StepMessage {
    /** User messages written to the step's stdin, in order (a slash command must be a message of its own). */
    texts: string[];
    /** Pending inputs the first message carries; settled once the step's session is saved. */
    inputIds: string[];
    /** Whether the messages set the native goal (`/goal <condition>`). */
    setsGoal: boolean;
}

export interface ClaudeRemoteQuestion {
    id: string;
    question: string;
    options: string[];
}

interface StepResult {
    isError: boolean;
    subtype?: string;
    text?: string;
}

/** What one step's Claude stream-json output reports. */
export class ClaudeStepOutput {
    readonly texts: string[] = [];
    results: StepResult[] = [];
    question?: ClaudeRemoteQuestion;
    model?: string;
    reportedSessionId?: string;
    usage: Required<Omit<TokenUsage, 'reasoning_output_tokens' | 'cache_usage_incomplete'>> = {
        input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
    };

    /** Reads one stdout line; returns whether it was a Claude stream event. */
    note(line: string): boolean {
        if (!line.trim().startsWith('{')) return false;
        let envelope: Record<string, unknown>;
        try { envelope = JSON.parse(line) as Record<string, unknown>; } catch { return false; }
        const type = envelope.type;
        if (typeof type !== 'string') return false;
        if (type === 'system' && envelope.subtype === 'init') {
            if (typeof envelope.session_id === 'string') this.reportedSessionId = envelope.session_id;
            if (typeof envelope.model === 'string') this.model = envelope.model;
        }
        if (type === 'assistant') this.noteAssistant(envelope.message as { model?: unknown; content?: unknown } | undefined);
        if (type === 'result') {
            const usage = (envelope.usage ?? {}) as Record<string, unknown>;
            for (const key of Object.keys(this.usage) as Array<keyof typeof this.usage>) this.usage[key] += Number(usage[key] ?? 0) || 0;
            this.results.push({
                isError: envelope.is_error === true,
                subtype: typeof envelope.subtype === 'string' ? envelope.subtype : undefined,
                text: typeof envelope.result === 'string' && envelope.result ? envelope.result : undefined,
            });
        }
        return true;
    }

    private noteAssistant(message: { model?: unknown; content?: unknown } | undefined): void {
        if (typeof message?.model === 'string' && !message.model.startsWith('<')) this.model = message.model;
        if (!Array.isArray(message?.content)) return;
        const text: string[] = [];
        for (const block of message.content as Array<Record<string, unknown>>) {
            if (block?.type === 'text' && typeof block.text === 'string') text.push(block.text);
            if (block?.type === 'tool_use' && !this.question && isQuestionTool(block.name)) {
                this.question = parseQuestion(block.id, block.input);
            }
        }
        if (text.length) this.texts.push(text.join('\n'));
    }

    get lastResult(): StepResult | undefined { return this.results[this.results.length - 1]; }
}

function isQuestionTool(name: unknown): boolean {
    return name === OPERATOR_QUESTION_MCP_TOOL;
}

function boundedText(value: unknown, limit: number): string {
    return typeof value === 'string' && value.trim() ? boundGoalBlockerText(redactSecrets(value.trim()), limit) : '';
}

/** The question of an `ask_operator` tool call, bounded and redacted like a live one; undefined when it has none. */
export function parseQuestion(id: unknown, input: unknown): ClaudeRemoteQuestion | undefined {
    const record = (input ?? {}) as Record<string, unknown>;
    const question = boundedText(record.question, GOAL_BLOCKER_QUESTION_LIMIT);
    if (!question || typeof id !== 'string' || !id) return undefined;
    const options = Array.isArray(record.options)
        ? record.options.slice(0, GOAL_BLOCKER_MAX_OPTIONS).map(option => boundedText(option, GOAL_BLOCKER_OPTION_LIMIT)).filter(Boolean)
        : [];
    return { id: id.slice(0, 120), question, options };
}

function checkpointFeedback(outcome: GoalCheckpointOutcome): string {
    if (!outcome.accepted) {
        return `ProPR rejected your checkpoint declaration: ${outcome.error || 'The declaration could not be published'}. No checkpoint was committed. Correct the declaration and continue working toward the goal.`;
    }
    return outcome.commitSha
        ? `ProPR accepted and published your checkpoint as commit ${outcome.commitSha}. Continue working toward the goal.`
        : 'ProPR accepted your checkpoint, but there were no matching changes to commit. Continue working toward the goal.';
}

function impossibleGoalError(state: ClaudeGoalState): string {
    return `Claude native goal was judged impossible: ${state.reason || 'no reason given'}`;
}

/** One stream-json user message per text, the step's whole stdin. */
export function claudeStepStdin(texts: readonly string[]): string {
    return texts.map(text => JSON.stringify({
        type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '',
    })).join('\n') + '\n';
}

/** Whether a stdout line is a Claude stream event, which only Claude prints (not the entrypoint or the setup hook). */
export function isClaudeStreamEvent(line: string): boolean {
    if (!line.trim().startsWith('{')) return false;
    try {
        const parsed = JSON.parse(line) as { type?: unknown };
        return typeof parsed.type === 'string';
    } catch { return false; }
}

/** Why a returned transcript cannot be resumed: missing, empty, unchanged. */
export function claudeTranscriptProblem(returned: ReturnedGoalSession, sessionId: string): string | undefined {
    const name = claudeGoalTranscriptName(sessionId);
    const transcript = returned.files.find(file => file.name === name);
    if (!transcript) return `The remote goal step did not return the transcript of Claude session ${sessionId}, so the goal cannot resume it`;
    if (!transcript.content.length) return `The remote goal step returned an empty transcript for Claude session ${sessionId}, so the goal cannot resume it`;
    if (!returned.changed.includes(name)) return `The remote goal step recorded nothing in the transcript of Claude session ${sessionId}, so the goal cannot resume it`;
    return undefined;
}

/** Starts one step: `resume` continues the session's transcript, otherwise the step creates it. */
export type StartClaudeStep = (stdin: string, options: { resume: boolean }) => Promise<RemoteGoalStep>;

interface StepObservation {
    step: RemoteGoalStep;
    output: ClaudeStepOutput;
    stopRequested: StopState | null;
    interrupted: boolean;
    inputBoundary: boolean;
    declaration: Declaration;
    turnId: string;
}

export interface ClaudeRemoteGoalCompletion {
    status: 'completed' | 'failed' | 'interrupted';
    error?: string;
    /** The last step was stopped before Claude started: it delivered no input and changed no session. */
    notStarted?: boolean;
    /** The step ended on an operator question; the goal is paused until the answer arrives. */
    awaitingOperator?: boolean;
}

export interface ClaudeRemoteGoalContext {
    command: string;
    condition: string;
    sessionId: string;
    transcriptPath: string;
    /** The step offers `ask_operator` in boundary mode. */
    questions: boolean;
    /** Live output and persisted records of the whole attempt. */
    output: Pick<LiveAgentOutput, 'append'>;
    startedAt: number;
}

class ClaudeRemoteGoalProtocol {
    private turn = 0;
    private priorSetCount = 0;
    private rearmAcknowledged = false;
    /** Whether a step already resumed or created the transcript this attempt. */
    private transcriptExists: boolean;
    private readonly control: GoalExecutionControl;
    readonly outputs: ClaudeStepOutput[] = [];

    constructor(
        private readonly startStep: StartClaudeStep,
        private readonly options: AgentTaskOptions,
        private readonly context: ClaudeRemoteGoalContext,
    ) {
        this.control = options.goalControl!;
        this.transcriptExists = Boolean(options.resumeSessionId);
    }

    private async goalState(): Promise<ClaudeGoalState> {
        try {
            return readClaudeGoalState(await fs.readFile(this.context.transcriptPath, 'utf8'), this.context.condition);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'none', iterations: 0 };
            return { status: 'unknown', iterations: 0 };
        }
    }

    private recordGoal(status: string, state?: ClaudeGoalState): void {
        this.context.output.append(`${JSON.stringify({ type: 'system', subtype: 'propr_native_goal', goal: {
            objective: this.context.condition, status, iterations: state?.iterations ?? 0,
            setAt: state?.setAt ?? this.context.startedAt, updatedAt: Date.now(),
            ...(state?.reason ? { lastReason: state.reason } : {}),
        } })}\n`);
    }

    private async acknowledgeRearm(): Promise<void> {
        if (!this.options.continueTerminalGoal || this.rearmAcknowledged) return;
        await this.options.onGoalRearmed?.();
        this.rearmAcknowledged = true;
    }

    /** The inputs this attempt starts with: the worker's chosen input first, then every other pending one. */
    private initialInputs(pending: readonly GoalControlInput[]): GoalControlInput[] {
        const { initialControlInputId: id, initialControlInputMessage: message } = this.options;
        const first = id && message ? [{ id, message }] : [];
        return [...first, ...pending.filter(input => input.id !== id)];
    }

    /** The first step of this attempt: the goal itself, or what resumes it. */
    private initialMessage(state: ClaudeGoalState, pending: readonly GoalControlInput[]): StepMessage {
        const inputs = this.initialInputs(pending);
        const inputIds = inputs.map(input => input.id);
        const objective = this.options.nativeGoalObjective;
        // A bare resume adds nothing to the default continuation.
        const inputTexts = inputs.map(input => input.message)
            .filter(text => text && text !== GOAL_CONTINUE_INPUT && text !== objective && text !== this.context.command);
        const texts = [this.options.initialGoalFeedback, ...inputTexts].filter((text): text is string => Boolean(text));
        if (!this.options.resumeSessionId) {
            // A fresh session receives its launch context before the goal exists,
            // so the goal's first turn already works under ProPR's delivery policy.
            if (!texts.length) return { texts: [this.context.command], inputIds, setsGoal: true };
            const launch = [...texts, ...(this.context.questions ? [CLAUDE_BOUNDARY_OPERATOR_QUESTION_POLICY] : [])].join('\n\n');
            return { texts: [`${CLAUDE_GOAL_CONTEXT_PREAMBLE}\n\n${launch}`, this.context.command], inputIds, setsGoal: true };
        }
        if (state.status === 'active') {
            return { texts: [texts.length ? texts.join('\n\n') : GOAL_CONTINUE_INPUT], inputIds, setsGoal: false };
        }
        // A resumed session without a live goal (cleared, completed and continued,
        // or created before native goals) sets it again, then gets its messages.
        return { texts: [this.context.command, ...(texts.length ? [texts.join('\n\n')] : [])], inputIds, setsGoal: true };
    }

    /** Whether a pause, cancel or new input calls for a boundary; input the step already carries is not new. */
    private async controlBoundary(carried: readonly string[]): Promise<{ stop: StopState | null; input: boolean }> {
        const snapshot = await this.control.load();
        const stop = snapshot.desiredState === 'running' ? null : snapshot.desiredState;
        return { stop, input: snapshot.pendingInputs.some(input => !carried.includes(input.id)) };
    }

    private async runStep(message: StepMessage): Promise<StepObservation> {
        const step = await this.startStep(claudeStepStdin(message.texts), { resume: this.transcriptExists });
        this.turn += 1;
        const turnId = `${this.context.sessionId}:${this.turn}`;
        await this.control.setActiveTurn(turnId);
        const output = new ClaudeStepOutput();
        this.outputs.push(output);
        let cursor = 0;
        let interrupted = false;
        let inputBoundary = false;
        let stopRequested: StopState | null = null;
        let declaration: Declaration = null;
        let nextControlCheck = 0;
        const read = () => {
            for (const line of step.linesAfter(cursor)) {
                this.context.output.append(`${line}\n`);
                output.note(line);
            }
            cursor = step.lineCount;
            declaration ??= parseGoalCheckpointDeclaration(output.texts.join('\n'));
        };
        while (!step.exited) {
            read();
            // A checkpoint or a question ends the step; a finished turn ends it by itself.
            let boundary = Boolean(declaration || output.question);
            if (Date.now() >= nextControlCheck) {
                nextControlCheck = Date.now() + CONTROL_POLL_MS;
                await this.control.heartbeat();
                if (!boundary && !interrupted) {
                    const controls = await this.controlBoundary(message.inputIds);
                    stopRequested = controls.stop;
                    inputBoundary = controls.input;
                    boundary = Boolean(controls.stop) || controls.input;
                }
            }
            if (boundary && !interrupted && !output.results.length) {
                interrupted = true;
                step.interrupt();
            }
            await step.waitForActivity(CONTROL_POLL_MS);
        }
        await step.done;
        read();
        await this.control.setActiveTurn(null);
        return { step, output, stopRequested, interrupted, inputBoundary, declaration, turnId };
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

    /**
     * The step ended on a question: it becomes a goal blocker that outlives this
     * attempt, and the goal pauses until the operator answers. An answer that
     * already arrived resumes at once.
     */
    private async awaitAnswer(question: ClaudeRemoteQuestion, turnId: string): Promise<ClaudeRemoteGoalCompletion | null> {
        const report: GoalBlockerReport = {
            requestKey: `claude:${this.context.sessionId}:${OPERATOR_QUESTION_TOOL_NAME}:${question.id}`,
            category: 'question',
            source: CLAUDE_BOUNDARY_QUESTION_SOURCE,
            summary: question.question,
            questions: [{ id: question.id, header: null, question: question.question, options: question.options, confidential: false }],
            responseActions: ['send_input', 'resume', 'cancel'],
            turnId,
        };
        const boundary = await this.control.reportBlocker?.(report);
        if (typeof boundary !== 'number') return null;
        const snapshot = await this.control.load();
        if (snapshot.desiredState !== 'running') return null;
        // Answered while the step was ending: the next step delivers it.
        if (snapshot.pendingInputs.some(input => input.sequence !== undefined && input.sequence > boundary)) {
            await this.control.resolveBlocker?.(report.requestKey, 'answered');
            return null;
        }
        if (!await this.control.awaitOperator?.()) {
            await this.control.resolveBlocker?.(report.requestKey, 'turn_ended');
            return null;
        }
        return { status: 'interrupted', awaitingOperator: true, error: 'The goal step ended on a question for the operator' };
    }

    /** The goal finished, so input queued while it ran can no longer reach it. */
    private async settleUndeliveredInputs(): Promise<void> {
        const { pendingInputs } = await this.control.load();
        for (const input of pendingInputs) {
            await this.control.markInputUndeliverable(input.id, 'Claude native goal completed before this input could be delivered');
        }
    }

    private async nextMessage(feedback: string | undefined, setGoal: boolean): Promise<StepMessage> {
        const { pendingInputs } = await this.control.load();
        const texts = [feedback, ...pendingInputs.map(input => input.message)].filter((text): text is string => Boolean(text));
        const body = texts.length ? texts.join('\n\n') : GOAL_CONTINUE_INPUT;
        return {
            texts: setGoal ? [this.context.command, ...(texts.length ? [body] : [])] : [body],
            inputIds: pendingInputs.map(input => input.id),
            setsGoal: setGoal,
        };
    }

    async run(): Promise<ClaudeRemoteGoalCompletion> {
        const initial = await this.goalState();
        this.priorSetCount = initial.setCount ?? 0;
        const snapshot = await this.control.load();
        if (snapshot.desiredState !== 'running') {
            this.recordGoal(snapshot.desiredState === 'cancelled' ? 'cleared' : 'paused', initial);
            return { status: 'interrupted', error: 'Goal stopped at a provider turn boundary' };
        }
        if (!this.options.continueTerminalGoal) {
            if (initial.status === 'complete') {
                if (this.options.initialControlInputId) {
                    await this.control.markInputUndeliverable(this.options.initialControlInputId,
                        'Claude native goal completed before this FIFO input could be delivered');
                }
                this.recordGoal('complete', initial);
                return { status: 'completed' };
            }
            if (initial.status === 'failed') {
                this.recordGoal('failed', initial);
                return { status: 'failed', error: impossibleGoalError(initial) };
            }
        }
        if (initial.status === 'active') await this.acknowledgeRearm();
        let message: StepMessage | ClaudeRemoteGoalCompletion = this.initialMessage(initial, snapshot.pendingInputs);
        this.recordGoal('active', { ...initial, status: 'active' });
        const counters = { nudges: 0, rejections: 0 };
        while (!('status' in message)) {
            const observation = await this.runStep(message);
            message = await this.settle(observation, message, counters);
        }
        return message;
    }

    /** Decides what a step's end means: completion, stop, question, failure, or the next step. */
    // eslint-disable-next-line complexity -- each boundary kind settles differently
    private async settle(
        { step, output, stopRequested, interrupted, inputBoundary, declaration, turnId }: StepObservation,
        message: StepMessage,
        counters: { nudges: number; rejections: number },
    ): Promise<StepMessage | ClaudeRemoteGoalCompletion> {
        if (step.notStarted()) {
            return { status: 'interrupted', notStarted: true, error: 'The goal step was stopped at its boundary before Claude started' };
        }
        const failure = step.failure();
        if (failure) return { status: 'failed', error: failure };
        this.transcriptExists = true;
        // The saved transcript holds the step's input now.
        for (const id of message.inputIds) await this.control.markInputDelivered(id, turnId);
        const state = await this.goalState();
        if ((state.setCount ?? 0) > this.priorSetCount) await this.acknowledgeRearm();
        if (state.status === 'unknown') {
            return { status: 'failed', error: 'Could not verify the Claude native goal verdict: the session transcript is unreadable' };
        }
        const feedback = declaration ? await this.publish(declaration, turnId) : undefined;
        const stop = stopRequested ?? (await this.control.load()).desiredState;
        const stopState = stop === 'running' ? null : stop;
        if (state.status === 'complete' && stopState !== 'cancelled') {
            this.recordGoal('complete', state);
            await this.settleUndeliveredInputs();
            return { status: 'completed' };
        }
        if (state.status === 'failed') {
            this.recordGoal('failed', state);
            return { status: 'failed', error: impossibleGoalError(state) };
        }
        if (stopState) {
            this.recordGoal(stopState === 'cancelled' ? 'cleared' : 'paused', state);
            return { status: 'interrupted', error: 'Goal stopped at a provider turn boundary' };
        }
        if (output.question) {
            const awaiting = await this.awaitAnswer(output.question, turnId);
            if (awaiting) {
                this.recordGoal('paused', state);
                return awaiting;
            }
        }
        // A step stopped before Claude processed `/goal` leaves no live goal: the next step sets it.
        const goalMissing = state.status !== 'active';
        if (goalMissing && !(interrupted && message.setsGoal)) {
            this.recordGoal('cleared', state);
            const text = output.lastResult?.text;
            return { status: 'failed', error: `Claude cleared the native goal before it was met${text ? `: ${text}` : ''}` };
        }
        this.recordGoal('active', state);
        counters.rejections = declaration && 'rejected' in declaration ? counters.rejections + 1 : 0;
        if (counters.rejections > MAX_UNEXPLAINED_TURN_ENDS) {
            return { status: 'failed', error: 'Claude repeatedly declared checkpoints that ProPR rejected' };
        }
        const result = output.lastResult;
        if (!interrupted && result?.isError) {
            return { status: 'failed', error: result.text || `Claude goal turn ended with ${result.subtype || 'an error'}` };
        }
        counters.nudges = interrupted || feedback || inputBoundary || output.question ? 0 : counters.nudges + 1;
        if (counters.nudges > MAX_UNEXPLAINED_TURN_ENDS) {
            return { status: 'failed', error: 'Claude repeatedly ended its turn while the native goal remained unmet' };
        }
        return this.nextMessage(feedback, goalMissing);
    }
}

export async function runClaudeRemoteGoalProtocol(
    startStep: StartClaudeStep,
    options: AgentTaskOptions,
    context: ClaudeRemoteGoalContext,
): Promise<{ completion: ClaudeRemoteGoalCompletion; outputs: ClaudeStepOutput[] }> {
    const protocol = new ClaudeRemoteGoalProtocol(startStep, options, context);
    const completion = await protocol.run();
    return { completion, outputs: protocol.outputs };
}

export interface ClaudeRemoteGoalLaunch {
    step: RemoteGoalStepLaunch;
    /** The run spec of one step; `resume` continues the session, otherwise the step creates it under `sessionId`. */
    buildRunSpec(options: { resume: boolean; session: RemoteGoalSessionStage }): AgentRunSpec | Promise<AgentRunSpec>;
    sessionId: string;
    transcriptPath: string;
    model: string;
    timeoutMs: number;
    /** The steps offer `ask_operator` in boundary mode. */
    questions: boolean;
    runtime?: string;
}

function resolveCommand(options: AgentTaskOptions): string {
    if (!options.goalControl || !options.nativeGoalObjective) {
        throw new Error('Claude native goal execution requires durable goal controls and an objective');
    }
    return options.nativeGoalObjective.startsWith(NATIVE_GOAL_COMMAND_PREFIX)
        ? options.nativeGoalObjective
        : `${NATIVE_GOAL_COMMAND_PREFIX}${options.nativeGoalObjective}`;
}

/** Runs one attempt of a Claude native `/goal` session as boundary steps on Sprites or Fly Machines. */
export async function executeClaudeRemoteGoal(options: AgentTaskOptions, launch: ClaudeRemoteGoalLaunch): Promise<AgentExecutionResult> {
    const start = Date.now();
    const command = resolveCommand(options);
    const control = options.goalControl!;
    const ownership = getExecutionOwnershipContext();
    // The identity is assigned up front: a step that never wrote its transcript
    // is started again under it (see ClaudeAgent), so it is safe to persist now.
    await options.onSessionId?.(launch.sessionId);
    const output = new LiveAgentOutput(options.taskId, records => control.appendOutput(records), 'claude-goal');
    const steps: RemoteGoalStep[] = [];
    let current: AbortController | null = null;
    let expired = false;
    const stopCurrent = (): void => { current?.abort(new Error('Claude native goal step stopped')); };
    ownership?.signal.addEventListener('abort', stopCurrent, { once: true });
    const deadline = setTimeout(() => { expired = true; stopCurrent(); }, launch.timeoutMs);
    const stopped = (): Error | null => getExecutionAbortError(ownership?.signal)
        ?? (expired ? new Error('Claude native goal attempt exceeded its execution timeout') : null);
    const startStep: StartClaudeStep = async (stdin, { resume }) => {
        const stop = stopped();
        if (stop) throw stop;
        assertNativeGoalRuntime({ runtime: launch.runtime, type: 'claude' });
        const cancel = new AbortController();
        current = cancel;
        const step = await startRemoteGoalStep(launch.step, {
            stdin, provider: 'Claude Code', signal: cancel.signal,
            buildRunSpec: session => launch.buildRunSpec({ resume, session }),
            providerStarted: isClaudeStreamEvent,
            accept: returned => claudeTranscriptProblem(returned, launch.sessionId),
        }).catch((error: Error) => { throw stopped() ?? error; });
        steps.push(step);
        const launchStop = stopped();
        if (launchStop) {
            cancel.abort(launchStop);
            throw launchStop;
        }
        return step;
    };
    let run: Awaited<ReturnType<typeof runClaudeRemoteGoalProtocol>> | undefined;
    let failure: string | undefined;
    let sessionUncarriable = false;
    try {
        run = await runClaudeRemoteGoalProtocol(startStep, options, {
            command, condition: claudeGoalCondition(command), sessionId: launch.sessionId, transcriptPath: launch.transcriptPath,
            questions: launch.questions, output, startedAt: start,
        });
    } catch (error) {
        const abort = getExecutionAbortError(ownership?.signal);
        sessionUncarriable = !abort && error instanceof GoalSessionStateError;
        failure = (abort ?? error as Error).message;
    } finally {
        failure ??= run?.completion.status === 'completed' ? undefined : stopped()?.message;
        clearTimeout(deadline);
        ownership?.signal.removeEventListener('abort', stopCurrent);
        stopCurrent();
        // A stopped step still returns its workspace before it settles.
        await Promise.all(steps.map(step => step.done.catch(() => undefined)));
        await control.setActiveTurn(null).catch(() => undefined);
        await output.close();
    }
    const completion = run?.completion ?? { status: 'failed' as const, error: failure };
    const response = claudeRemoteGoalResult({
        raw: output.raw, steps, outputs: run?.outputs ?? [], completion,
        command, model: launch.model, sessionId: launch.sessionId, executionTimeMs: Date.now() - start, failure,
    });
    if (sessionUncarriable && !response.success) response.goalSessionUnusable = true;
    return withRemoteGoalStepOutcome(response, steps);
}

function claudeRemoteGoalResult(context: {
    raw: string; steps: readonly RemoteGoalStep[]; outputs: readonly ClaudeStepOutput[]; completion: ClaudeRemoteGoalCompletion;
    command: string; model: string; sessionId: string; executionTimeMs: number; failure?: string;
}): AgentExecutionResult {
    const { raw, steps, outputs, completion } = context;
    const success = completion.status === 'completed' && !context.failure;
    const stderr = steps.map(step => step.stderrOutput).filter(Boolean).join('\n');
    const { response } = processDockerResult(
        { stdout: raw, stderr, messageTimestamps: new Map(), exitCode: success ? 0 : 1 },
        context.command, context.model, context.executionTimeMs,
    );
    const model = [...outputs].reverse().find(output => output.model)?.model;
    const usage = outputs.reduce<Required<Pick<TokenUsage, 'input_tokens' | 'output_tokens' | 'cache_creation_input_tokens' | 'cache_read_input_tokens'>>>(
        (total, output) => ({
            input_tokens: total.input_tokens + output.usage.input_tokens,
            output_tokens: total.output_tokens + output.usage.output_tokens,
            cache_creation_input_tokens: total.cache_creation_input_tokens + output.usage.cache_creation_input_tokens,
            cache_read_input_tokens: total.cache_read_input_tokens + output.usage.cache_read_input_tokens,
        }),
        { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    );
    return {
        ...response,
        success,
        logs: `${raw}${stderr ? `\n${stderr}` : ''}`,
        sessionId: context.sessionId,
        conversationId: context.sessionId,
        modelUsed: model || response.modelUsed,
        providerModel: model || response.providerModel,
        tokenUsage: usage,
        exitCode: success ? 0 : 1,
        terminationReason: undefined,
        error: success ? undefined : context.failure || completion.error || response.error || 'Claude native goal did not complete',
        ...(completion.notStarted && { goalStepNotStarted: true }),
    };
}
