/* eslint-disable max-lines -- the in-run step driver, its output, and the boundary-mode Codex goal protocol share one boundary */
import { GOAL_BOUNDARY_QUESTION_SOURCE_SUFFIX } from '@propr/shared';
import { GOAL_CONTINUE_INPUT, parseGoalCheckpointDeclaration } from '../../goals.js';
import { getExecutionAbortError, getExecutionOwnershipContext } from '../../claude/docker/dockerExecutionOwnership.js';
import { assertNativeGoalRuntime } from '../runtime/registry.js';
import { GoalSessionStateError, type RemoteGoalSessionStage, type ReturnedGoalSession } from '../runtime/goalSessionState.js';
import {
    startRemoteGoalStep, withRemoteGoalStepOutcome, type RemoteGoalStep, type RemoteGoalStepLaunch,
} from '../runtime/remoteGoalStep.js';
import type { AgentRunSpec } from '../runtime/types.js';
import type {
    AgentExecutionResult, AgentTaskOptions, GoalCheckpointOutcome, GoalControlInput, GoalExecutionControl, TokenUsage,
} from '../types.js';
import { LiveAgentOutput } from './utils/liveAgentOutput.js';
import { codexServerRequestBlocker } from './codexAppServerBlockers.js';
import { CODEX_GOAL_SESSION_CARRY, CODEX_GOALS_DATABASE, isCodexRolloutOf } from './utils/codexGoalSessionCarry.js';
import { buildCodexAppServerRunSpec, type CodexDockerArgsParams } from './utils/codexDockerArgsBuilder.js';
import { goalSessionCarryCommand } from '../runtime/goalSessionState.js';
import type { AgentConfig } from '../types.js';

/**
 * Codex goals on Sprites and Fly Machines, in boundary mode.
 *
 * On Docker ProPR drives one live Codex App Server over stdin for the whole
 * attempt. A remote run has no interactive stdin, so each goal step is one run
 * of {@link CODEX_GOAL_STEP_DRIVER}: a small in-run client that receives the
 * step's plan on stdin, starts `codex app-server`, opens or resumes the goal's
 * thread, activates its native goal, steers the step's message into the
 * native turn, and echoes App Server's notifications to stdout for ProPR. The
 * App Server continues the goal turn after turn on its own. The step ends, with
 * the native goal paused and App Server shut down cleanly, when:
 *
 * - a turn declared a checkpoint (once that turn completes);
 * - Codex asked the operator a question (`item/tool/requestUserInput`);
 * - ProPR stopped the step (a correction, pause, cancel or model change), which
 *   the driver turns into a paused goal and an interrupted turn;
 * - the native goal stopped being active (complete, or another status).
 *
 * The thread's rollout and the goals database come back with the run (see
 * codexGoalSessionCarry.ts) and the next step resumes the same thread.
 */

/** Marks blockers raised at a step boundary: they outlive the attempt that raised them, waiting for the answer. */
export const CODEX_BOUNDARY_SOURCE_SUFFIX = GOAL_BOUNDARY_QUESTION_SOURCE_SUFFIX;

/** One step's instructions to the driver, written on its stdin. */
export interface CodexGoalStepPlan {
    /** The thread to resume; absent for the goal's first step, which starts it. */
    threadId?: string;
    objective: string;
    model?: string;
    /** Steered into the step's first native turn, joined. */
    messages: string[];
    /** Set the goal active again even when it is complete (a continued terminal goal). */
    rearm: boolean;
}

/**
 * The in-run driver, run as the agent user under the session carry wrapper:
 * `python3 -I -c <driver> codex app-server`, the plan on stdin. Every line it
 * prints is JSON: App Server notifications and server requests as received,
 * goal snapshots of its own requests, and `propr/step/*` markers.
 */
export const CODEX_GOAL_STEP_DRIVER = String.raw`
import json, queue, re, signal, subprocess, sys, threading, time, uuid
plan = json.loads(sys.stdin.read() or '{}')
child = subprocess.Popen(sys.argv[1:], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
lines = queue.Queue()
def pump():
    for raw in child.stdout:
        lines.put(raw)
    lines.put(None)
threading.Thread(target=pump, daemon=True).start()
stop = {'requested': False}
def on_signal(signum, frame):
    stop['requested'] = True
for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(signum, on_signal)
CHECKPOINT = re.compile(r'"checkpointReady"\s*:\s*true')
state = {'closed': False, 'running': None, 'started': [], 'completed': {}, 'checkpoint': {}, 'question': None}
pending, responses, ids = set(), {}, [0]
def emit(value):
    sys.stdout.write(json.dumps(value) + '\n')
    sys.stdout.flush()
def send(value):
    try:
        child.stdin.write(json.dumps(value) + '\n')
        child.stdin.flush()
    except (BrokenPipeError, ValueError):
        state['closed'] = True
def observe(message, raw):
    method = message.get('method')
    sys.stdout.write(raw if raw.endswith('\n') else raw + '\n')
    sys.stdout.flush()
    params = message.get('params') or {}
    if message.get('id') is not None:
        if method == 'item/tool/requestUserInput' and params.get('isBlocking') is not False:
            if state['question'] is None:
                state['question'] = message
        else:
            send({'id': message['id'], 'error': {'code': -32601, 'message': 'ProPR cannot answer this request in a remote goal step'}})
        return
    turn = params.get('turn') or {}
    if method == 'turn/started' and turn.get('id'):
        state['running'] = turn['id']
        state['started'].append(turn['id'])
    elif method == 'turn/completed' and turn.get('id'):
        state['completed'][turn['id']] = turn
        if state['running'] == turn['id']:
            state['running'] = None
    elif method == 'item/completed':
        item = params.get('item') or {}
        if item.get('type') == 'agentMessage' and isinstance(item.get('text'), str) and CHECKPOINT.search(item['text']):
            state['checkpoint'][params.get('turnId') or state['running'] or ''] = True
def pump_one(timeout):
    try:
        raw = lines.get(timeout=timeout)
    except queue.Empty:
        return
    if raw is None:
        state['closed'] = True
        return
    try:
        message = json.loads(raw)
    except ValueError:
        return
    if not isinstance(message, dict):
        return
    if message.get('method') is None and message.get('id') in pending:
        responses[message['id']] = message
        return
    if message.get('method') is not None:
        observe(message, raw)
def rpc(method, params, timeout=60):
    ids[0] += 1
    request = ids[0]
    pending.add(request)
    send({'method': method, 'id': request, 'params': params})
    deadline = time.time() + timeout
    while request not in responses:
        if state['closed']:
            raise RuntimeError('Codex App Server exited during ' + method)
        if time.time() > deadline:
            raise RuntimeError('Codex App Server ' + method + ' timed out')
        pump_one(0.2)
    pending.discard(request)
    response = responses.pop(request)
    if response.get('error'):
        raise RuntimeError('Codex ' + method + ' failed: ' + str((response['error'] or {}).get('message')))
    result = response.get('result') or {}
    if method in ('thread/goal/set', 'thread/goal/get') and result.get('goal') is not None:
        emit({'method': 'thread/goal/updated', 'params': {'goal': result['goal']}, 'source': 'rpc_snapshot'})
    return result
def end(reason, **extra):
    emit({'method': 'propr/step/end', 'params': dict(reason=reason, **extra)})
    try:
        child.stdin.close()
    except Exception:
        pass
    try:
        child.wait(timeout=20)
    except Exception:
        child.kill()
        child.wait()
    sys.exit(0)
def goal_of(thread):
    try:
        return rpc('thread/goal/get', {'threadId': thread}).get('goal')
    except Exception:
        return None
def settle_turn(thread, turn, timeout=30):
    deadline = time.time() + timeout
    while turn not in state['completed'] and not state['closed'] and time.time() < deadline:
        pump_one(0.2)
def pause(thread, objective, interrupt):
    rpc('thread/goal/set', {'threadId': thread, 'objective': objective, 'status': 'paused'})
    # App Server may already have started the next native turn of the goal.
    deadline = time.time() + 2
    while time.time() < deadline and not state['closed'] and state['running'] is None:
        pump_one(0.2)
    running = state['running']
    if running and (interrupt or running not in state['completed']):
        try:
            rpc('turn/interrupt', {'threadId': thread, 'turnId': running})
        except Exception:
            pass
        settle_turn(thread, running)
def wait_for_turn(thread, objective, after):
    deadline = time.time() + 60
    while time.time() < deadline:
        if stop['requested'] or state['closed']:
            return None
        if state['running'] and state['running'] not in after:
            return state['running']
        pump_one(0.2)
    return None
def steer(thread, turn, text):
    for _ in range(3):
        try:
            rpc('turn/steer', {'threadId': thread, 'clientUserMessageId': str(uuid.uuid4()),
                'input': [{'type': 'text', 'text': text, 'text_elements': []}], 'expectedTurnId': turn})
            return turn
        except RuntimeError as error:
            if not re.search(r'expected active turn id|no active turn to steer', str(error), re.I):
                raise
            turn = state['running']
            if not turn:
                return None
    return None
try:
    rpc('initialize', {'clientInfo': {'name': 'propr', 'title': 'ProPR', 'version': '1'}}, 300)
    send({'method': 'initialized', 'params': {}})
    if stop['requested']:
        end('stopped')
    model = plan.get('model')
    objective = plan['objective']
    if plan.get('threadId'):
        opened = rpc('thread/resume', dict({'threadId': plan['threadId']}, **({'model': model} if model else {})))
    else:
        opened = rpc('thread/start', dict({'cwd': '/home/node/workspace', 'approvalPolicy': 'never',
            'sandbox': 'danger-full-access', 'serviceName': 'propr'}, **({'model': model} if model else {})))
    thread = opened.get('thread') or {}
    if not isinstance(thread.get('id'), str):
        end('error', error='Codex App Server did not return thread.id')
    tid = thread['id']
    emit({'method': 'propr/step/thread', 'params': {'thread': {'id': tid, 'sessionId': thread.get('sessionId') or tid,
        'model': thread.get('model') or opened.get('model')}}})
    if plan.get('threadId'):
        goal = goal_of(tid)
        if goal is not None and goal.get('objective') != objective:
            end('error', error='Persisted Codex thread belongs to a different native goal objective')
        status = (goal or {}).get('status')
        if goal is None and not plan.get('rearm'):
            end('goal', goal=None)
        if status == 'complete' and not plan.get('rearm'):
            end('goal', goal=goal)
        if status not in (None, 'active', 'paused', 'blocked', 'usageLimited', 'complete'):
            end('goal', goal=goal)
    else:
        rpc('thread/goal/set', {'threadId': tid, 'objective': objective, 'status': 'paused'})
        status = 'paused'
    if stop['requested']:
        end('stopped', goal=goal_of(tid))
    seen = list(state['started'])
    if status != 'active':
        rpc('thread/goal/set', {'threadId': tid, 'objective': objective, 'status': 'active'})
        seen = list(state['started'])
    emit({'method': 'propr/step/armed', 'params': {'threadId': tid}})
    turn = state['running'] or wait_for_turn(tid, objective, seen)
    if stop['requested']:
        pause(tid, objective, True)
        end('stopped', goal=goal_of(tid))
    if not turn:
        end('error', error='Codex App Server goal remained active without starting its next native turn')
    text = '\n\n'.join(plan.get('messages') or [])
    if text:
        delivered = steer(tid, turn, text)
        if not delivered:
            end('error', error='Codex App Server had no running turn to deliver the step message to')
        turn = delivered
    emit({'method': 'propr/step/delivered', 'params': {'turnId': turn}})
    while True:
        if stop['requested']:
            pause(tid, objective, True)
            end('stopped', goal=goal_of(tid))
        if state['question'] is not None:
            pause(tid, objective, True)
            end('question', request=state['question'], goal=goal_of(tid))
        if state['closed']:
            end('error', error='Codex App Server exited before the goal step ended')
        if turn in state['completed']:
            completed = state['completed'][turn]
            if state['checkpoint'].get(turn):
                pause(tid, objective, False)
                end('checkpoint', turn=completed, goal=goal_of(tid))
            goal = goal_of(tid)
            if (goal or {}).get('status') != 'active':
                end('goal', turn=completed, goal=goal)
            if completed.get('status') not in (None, 'completed'):
                pause(tid, objective, True)
                end('turn', turn=completed, goal=goal_of(tid))
            seen = list(state['started'])
            following = state['running'] if state['running'] and state['running'] != turn else wait_for_turn(tid, objective, seen)
            if not following:
                if stop['requested']:
                    continue
                end('error', error='Codex App Server goal remained active without starting its next native turn', goal=goal)
            turn = following
            continue
        pump_one(0.2)
except SystemExit:
    raise
except Exception as error:
    end('error', error=str(error))
`;

/**
 * The run spec of one remote Codex goal step: the App Server goal run, with a
 * per-run credential copy, the goal's carried thread, and the driver in front
 * of `codex app-server`.
 */
export function buildCodexRemoteGoalStepRunSpec(
    config: AgentConfig,
    params: Omit<CodexDockerArgsParams, 'remoteGoalSession' | 'executionMode' | 'resumeSessionId'>,
    session: RemoteGoalSessionStage,
): AgentRunSpec {
    const spec = buildCodexAppServerRunSpec(config, { ...params, remoteGoalSession: session });
    const codexIndex = spec.args.lastIndexOf('codex');
    if (codexIndex < 0 || spec.args[codexIndex + 1] !== 'app-server') throw new Error('Codex App Server was not present in the goal step arguments');
    const driver = ['/usr/bin/python3', '-I', '-c', CODEX_GOAL_STEP_DRIVER, ...spec.args.slice(codexIndex)];
    spec.args = [...spec.args.slice(0, codexIndex), ...goalSessionCarryCommand(driver, CODEX_GOAL_SESSION_CARRY)];
    // The clone also carries the uncommitted work of the goal's earlier steps.
    spec.workspace.carryUncommitted = true;
    return spec;
}

const CONTROL_POLL_MS = 400;
const MAX_UNEXPLAINED_TURN_ENDS = 3;
type StopState = 'paused' | 'cancelled';
type Declaration = ReturnType<typeof parseGoalCheckpointDeclaration>;

interface NativeGoal { status?: string; objective?: string }

export interface CodexStepEnd {
    reason: 'stopped' | 'question' | 'checkpoint' | 'goal' | 'turn' | 'error';
    goal?: NativeGoal | null;
    turn?: { id?: string; status?: string; error?: { message?: string } };
    request?: { id?: string | number; method?: string; params?: Record<string, unknown> };
    error?: string;
}

/** What one step's driver output reports. */
export class CodexStepOutput {
    thread?: { id: string; sessionId: string; model?: string };
    armed = false;
    delivered?: string;
    end?: CodexStepEnd;
    readonly agentMessages: string[] = [];
    model?: string;
    tokenUsage?: TokenUsage;
    /** Whether a step already declared a checkpoint in one of its agent messages. */
    declared = false;

    /** Reads one stdout line; returns whether it was driver output. */
    note(line: string): boolean {
        if (!line.trim().startsWith('{')) return false;
        let message: { method?: unknown; params?: Record<string, unknown> };
        try { message = JSON.parse(line) as typeof message; } catch { return false; }
        if (typeof message.method !== 'string') return false;
        if (Object.hasOwn(CODEX_STEP_LINE_HANDLERS, message.method)) CODEX_STEP_LINE_HANDLERS[message.method](this, message.params ?? {});
        return true;
    }

    noteThread(params: Record<string, unknown>): void {
        const thread = params.thread as { id?: unknown; sessionId?: unknown; model?: unknown } | undefined;
        if (typeof thread?.id !== 'string') return;
        this.thread = {
            id: thread.id, sessionId: typeof thread.sessionId === 'string' ? thread.sessionId : thread.id,
            ...(typeof thread.model === 'string' && { model: thread.model }),
        };
        this.model ??= this.thread.model;
    }

    noteItem(params: Record<string, unknown>): void {
        const item = (params.item ?? {}) as Record<string, unknown>;
        if (typeof item.model === 'string') this.model = item.model;
        if (item.type !== 'agentMessage' || typeof item.text !== 'string') return;
        this.agentMessages.push(item.text);
        if (parseGoalCheckpointDeclaration(item.text)) this.declared = true;
    }
}

const stringParam = (params: Record<string, unknown>, key: string) => typeof params[key] === 'string' ? params[key] as string : undefined;

/** What each line of a step's output updates. */
const CODEX_STEP_LINE_HANDLERS: Readonly<Record<string, (output: CodexStepOutput, params: Record<string, unknown>) => void>> = {
    'propr/step/thread': (output, params) => output.noteThread(params),
    'propr/step/armed': output => { output.armed = true; },
    'propr/step/delivered': (output, params) => { output.delivered = stringParam(params, 'turnId') ?? ''; },
    'propr/step/end': (output, params) => { output.end = params as unknown as CodexStepEnd; },
    'item/completed': (output, params) => output.noteItem(params),
    'turn/completed': (output, params) => { output.model = stringParam((params.turn ?? {}) as Record<string, unknown>, 'model') ?? output.model; },
    'model/rerouted': (output, params) => { output.model = stringParam(params, 'toModel') ?? output.model; },
    'thread/tokenUsage/updated': (output, params) => { output.tokenUsage = codexTokenUsage(params) ?? output.tokenUsage; },
};

function codexTokenUsage(params: Record<string, unknown>): TokenUsage | undefined {
    const record = (value: unknown) => (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    const usage = record(params.tokenUsage ?? params.usage ?? params.total);
    const total = record(usage.total ?? usage);
    const input = Number(total.inputTokens ?? total.input_tokens ?? 0);
    const output = Number(total.outputTokens ?? total.output_tokens ?? 0);
    const cached = total.cachedInputTokens ?? total.cache_read_input_tokens;
    if (!input && !output && !cached) return undefined;
    return { input_tokens: input, output_tokens: output, ...(cached !== undefined && cached !== null && { cache_read_input_tokens: Number(cached) }) };
}

/** Whether a stdout line shows the driver reached App Server (it reports the thread it opened). */
export function isCodexStepStarted(line: string): boolean {
    return line.includes('"propr/step/thread"');
}

/** The thread a step's stdout reported, if any. */
export function codexStepThread(lines: readonly string[]): string | undefined {
    const output = new CodexStepOutput();
    for (const line of lines) if (line.includes('"propr/step/thread"')) output.note(line);
    return output.thread?.id;
}

/** Why a returned store cannot be resumed: the thread's rollout or the goals database is missing, empty or unchanged. */
export function codexStoreProblem(returned: ReturnedGoalSession, threadId: string | undefined): string | undefined {
    if (!returned.files.length) return 'The remote goal step returned an empty Codex session store, so the goal cannot resume the thread';
    if (!threadId) return 'The remote goal step did not report its Codex thread, so the goal cannot resume it';
    const rollout = returned.files.find(file => isCodexRolloutOf(file.name, threadId));
    if (!rollout?.content.length) return `The remote goal step did not return the rollout of Codex thread ${threadId}, so the goal cannot resume it`;
    if (!returned.changed.includes(rollout.name)) return `The remote goal step recorded nothing in the rollout of Codex thread ${threadId}, so the goal cannot resume it`;
    if (!returned.files.some(file => file.name === CODEX_GOALS_DATABASE && file.content.length)) {
        return 'The remote goal step did not return the Codex goals database, so the goal cannot resume its native goal';
    }
    return undefined;
}

function checkpointFeedback(outcome: GoalCheckpointOutcome): string {
    if (!outcome.accepted) {
        return `ProPR rejected your checkpoint declaration: ${outcome.error || 'The declaration could not be published'}. No checkpoint was committed. Correct the declaration and continue working toward the goal.`;
    }
    if (!outcome.commitSha && outcome.alreadyPublishedSha) {
        return `ProPR already accepted and published this checkpoint as commit ${outcome.alreadyPublishedSha}. Continue working toward the goal.`;
    }
    return outcome.commitSha
        ? `ProPR accepted and published your checkpoint as commit ${outcome.commitSha}. Continue working toward the goal.`
        : 'ProPR accepted your checkpoint, but there were no matching changes to commit. Continue working toward the goal.';
}

export type StartCodexStep = (plan: CodexGoalStepPlan, inputIds: string[]) => Promise<RemoteGoalStep>;

export interface CodexRemoteGoalCompletion {
    status: 'completed' | 'failed' | 'interrupted';
    error?: string;
    notStarted?: boolean;
    awaitingOperator?: boolean;
    /** The goal's model changed: the next attempt resumes the thread with it. */
    modelChanged?: boolean;
}

interface StepMessage {
    texts: string[];
    inputIds: string[];
    /** ProPR's checkpoint acknowledgement the message leads with; held with the goal until a step delivers it. */
    feedback?: string;
}

class CodexRemoteGoalProtocol {
    private readonly control: GoalExecutionControl;
    private threadId?: string;
    private sessionId?: string;
    private identityReported = false;
    private rearmPending: boolean;
    private steps = 0;
    /** The goal model this attempt's steps run with; a different requested model is a boundary. */
    private requestedModel = '';
    /** The control generation the current step was built from; a newer one is a boundary. */
    private generation = 0;
    readonly outputs: CodexStepOutput[] = [];

    constructor(
        private readonly startStep: StartCodexStep,
        private readonly options: AgentTaskOptions,
        private readonly model: string | undefined,
        private readonly output: Pick<LiveAgentOutput, 'append'>,
    ) {
        this.control = options.goalControl!;
        this.threadId = options.resumeSessionId;
        this.sessionId = options.resumeConversationId;
        this.rearmPending = Boolean(options.continueTerminalGoal && this.threadId);
    }

    get thread(): { id?: string; sessionId?: string } { return { id: this.threadId, sessionId: this.sessionId }; }

    private initialInputs(pending: readonly GoalControlInput[]): GoalControlInput[] {
        const { initialControlInputId: id, initialControlInputMessage: message } = this.options;
        const first = id && message ? [{ id, message }] : [];
        return [...first, ...pending.filter(input => input.id !== id)];
    }

    private initialMessage(pending: readonly GoalControlInput[]): StepMessage {
        const inputs = this.initialInputs(pending);
        const objective = this.options.nativeGoalObjective;
        const feedback = this.options.initialGoalFeedback || undefined;
        const texts = [feedback, ...inputs.map(input => input.message)
            .filter(text => text && text !== GOAL_CONTINUE_INPUT && text !== objective)]
            .filter((text): text is string => Boolean(text));
        return { texts, inputIds: inputs.map(input => input.id), ...(feedback && { feedback }) };
    }

    private async nextMessage(feedback: string | undefined): Promise<StepMessage> {
        const { pendingInputs, controlGeneration } = await this.control.load();
        this.generation = controlGeneration;
        return {
            texts: [feedback, ...pendingInputs.map(input => input.message)].filter((text): text is string => Boolean(text)),
            inputIds: pendingInputs.map(input => input.id),
            ...(feedback && { feedback }),
        };
    }

    private async runStep(message: StepMessage): Promise<{ step: RemoteGoalStep; output: CodexStepOutput; stop: StopState | null; controlBoundary: boolean; turnId: string }> {
        const step = await this.startStep({
            ...(this.threadId && { threadId: this.threadId }), objective: this.options.nativeGoalObjective!,
            ...(this.model && { model: this.model }), messages: message.texts, rearm: this.rearmPending,
        }, message.inputIds);
        this.steps += 1;
        const turnId = `${this.threadId ?? 'codex'}:step-${this.steps}`;
        await this.control.setActiveTurn(turnId);
        const output = new CodexStepOutput();
        this.outputs.push(output);
        let cursor = 0;
        let interrupted = false;
        let stop: StopState | null = null;
        // A new input, a model change, or any other control request the step was not built from.
        let controlBoundary = false;
        let nextControlCheck = 0;
        const read = () => {
            for (const line of step.linesAfter(cursor)) {
                this.output.append(`${line}\n`);
                output.note(line);
            }
            cursor = step.lineCount;
        };
        while (!step.exited) {
            read();
            if (Date.now() >= nextControlCheck) {
                nextControlCheck = Date.now() + CONTROL_POLL_MS;
                await this.control.heartbeat();
                if (!interrupted && !output.end) {
                    const snapshot = await this.control.load();
                    stop = snapshot.desiredState === 'running' ? null : snapshot.desiredState;
                    controlBoundary = snapshot.pendingInputs.some(input => !message.inputIds.includes(input.id))
                        || snapshot.requestedModel !== this.requestedModel
                        || snapshot.controlGeneration > this.generation;
                    if (stop || controlBoundary) {
                        interrupted = true;
                        step.interrupt();
                    }
                }
            }
            await step.waitForActivity(CONTROL_POLL_MS);
        }
        await step.done;
        read();
        await this.control.setActiveTurn(null);
        return { step, output, stop, controlBoundary, turnId };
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

    /** A step that ended on a question pauses the goal until the operator answers, unless the answer already came. */
    private async awaitAnswer(request: NonNullable<CodexStepEnd['request']>): Promise<CodexRemoteGoalCompletion | null> {
        const blocker = codexServerRequestBlocker(request);
        if (!blocker) return null;
        const answerable = blocker.answerQuestionIds.length === 1;
        const report = {
            ...blocker.report,
            source: `${blocker.report.source}${CODEX_BOUNDARY_SOURCE_SUFFIX}`,
            responseActions: answerable ? ['send_input', 'resume', 'cancel'] as const : ['resume', 'cancel'] as const,
        };
        const boundary = await this.control.reportBlocker?.({ ...report, responseActions: [...report.responseActions] });
        if (typeof boundary !== 'number') return null;
        const snapshot = await this.control.load();
        if (snapshot.desiredState !== 'running') return null;
        if (snapshot.pendingInputs.some(input => input.sequence !== undefined && input.sequence > boundary)) {
            await this.control.resolveBlocker?.(report.requestKey, 'answered');
            return null;
        }
        // Checked again atomically with the pause: an answer queued since the read above wins.
        const outcome = await this.control.awaitOperator?.(boundary) ?? 'stopped';
        if (outcome !== 'paused') {
            await this.control.resolveBlocker?.(report.requestKey, outcome === 'answered' ? 'answered' : 'turn_ended');
            return null;
        }
        return { status: 'interrupted', awaitingOperator: true, error: 'The goal step ended on a question for the operator' };
    }

    async run(): Promise<CodexRemoteGoalCompletion> {
        const snapshot = await this.control.load();
        if (snapshot.desiredState !== 'running') return { status: 'interrupted', error: 'Goal stopped before provider turn observation' };
        this.requestedModel = this.options.model || snapshot.requestedModel;
        this.generation = snapshot.controlGeneration;
        if (snapshot.requestedModel !== this.requestedModel) return modelChangedCompletion();
        let message: StepMessage | CodexRemoteGoalCompletion = this.initialMessage(snapshot.pendingInputs);
        const counters = { nudges: 0, rejections: 0 };
        while (!('status' in message)) {
            message = await this.settle(await this.runStep(message), message, counters);
        }
        return message;
    }

    // eslint-disable-next-line complexity -- each step end settles differently
    private async settle(
        { step, output, stop: observedStop, controlBoundary, turnId }: Awaited<ReturnType<CodexRemoteGoalProtocol['runStep']>>,
        message: StepMessage,
        counters: { nudges: number; rejections: number },
    ): Promise<StepMessage | CodexRemoteGoalCompletion> {
        if (step.notStarted()) {
            return { status: 'interrupted', notStarted: true, error: 'The goal step was stopped at its boundary before Codex started' };
        }
        const failure = step.failure();
        if (failure) return { status: 'failed', error: failure };
        if (!output.thread) return { status: 'failed', error: output.end?.error || 'The Codex goal step did not report its thread' };
        if (this.threadId && output.thread.id !== this.threadId) {
            return { status: 'failed', error: 'Codex App Server resumed a different thread than the persisted goal identity' };
        }
        this.threadId = output.thread.id;
        this.sessionId = output.thread.sessionId;
        // The thread's store was saved with the step, so the identity is durable now.
        if (!this.identityReported) {
            this.identityReported = true;
            await this.options.onSessionId?.(output.thread.id, output.thread.sessionId);
        }
        if (this.rearmPending && output.armed) {
            this.rearmPending = false;
            await this.options.onGoalRearmed?.();
        }
        // The message reached the native turn and the saved thread holds it.
        const delivered = !this.rearmPending && output.delivered !== undefined;
        if (delivered) {
            for (const id of message.inputIds) await this.control.markInputDelivered(id, output.delivered || turnId);
            if (message.feedback) await this.control.holdCheckpointFeedback?.(null);
        }
        const end = output.end;
        const declaration = parseGoalCheckpointDeclaration(output.agentMessages.join('\n'));
        const feedback = declaration && output.declared ? await this.publish(declaration, turnId) : undefined;
        // Kept with the goal until a step delivers it: a stop before Codex takes in
        // the next step's message would otherwise lose the acknowledgement.
        if (feedback) await this.control.holdCheckpointFeedback?.(feedback);
        // A correction can restart the step without starting a new attempt.
        // Match the durable hold: retry unconfirmed feedback ahead of the new input.
        const nextFeedback = feedback ?? (delivered ? undefined : message.feedback);
        const current = await this.control.load();
        const stop = observedStop ?? (current.desiredState === 'running' ? null : current.desiredState);
        const goalStatus = end?.goal?.status;
        // A stop between thread/resume and goal/set can still report the old verdict.
        if (!this.rearmPending && goalStatus === 'complete' && stop !== 'cancelled') {
            if (output.delivered === undefined && message.inputIds.length) {
                for (const id of message.inputIds) {
                    await this.control.markInputUndeliverable(id, 'Codex native goal completed before this input could be delivered');
                }
            }
            for (const input of current.pendingInputs.filter(pending => !message.inputIds.includes(pending.id))) {
                await this.control.markInputUndeliverable(input.id, 'Codex native goal completed before this input could be delivered');
            }
            if (nextFeedback) await this.control.holdCheckpointFeedback?.(null);
            return { status: 'completed' };
        }
        if (stop) return { status: 'interrupted', error: 'Goal stopped at a provider turn boundary' };
        if (end?.reason === 'question' && end.request) {
            const awaiting = await this.awaitAnswer(end.request);
            if (awaiting) return awaiting;
        }
        // A declared checkpoint explains the end even when the driver's own record of it was lost.
        if (!end && !feedback) return { status: 'failed', error: 'The Codex goal step ended without reporting why' };
        if (end?.reason === 'error') return { status: 'failed', error: end.error || 'The Codex goal step failed' };
        if (end?.reason === 'goal' && goalStatus !== 'paused' && goalStatus !== 'active') {
            return { status: 'failed', error: goalStatus ? `Codex native goal entered ${goalStatus} status` : 'Persisted Codex thread has no native goal' };
        }
        if (end?.reason === 'turn' && !controlBoundary) {
            return { status: 'failed', error: end.turn?.error?.message || `Codex turn ${end.turn?.status ?? 'failed'}` };
        }
        counters.rejections = declaration && 'rejected' in declaration ? counters.rejections + 1 : 0;
        if (counters.rejections > MAX_UNEXPLAINED_TURN_ENDS) {
            return { status: 'failed', error: 'Codex repeatedly declared checkpoints that ProPR rejected' };
        }
        // The thread is saved and its inputs settled: the next attempt resumes it with the new model.
        if (current.requestedModel !== this.requestedModel) return modelChangedCompletion();
        counters.nudges = feedback || controlBoundary || end?.reason === 'question' || end?.reason === 'stopped' ? 0 : counters.nudges + 1;
        if (counters.nudges > MAX_UNEXPLAINED_TURN_ENDS) {
            return { status: 'failed', error: 'Codex repeatedly ended its goal step without progress' };
        }
        return this.nextMessage(nextFeedback);
    }
}

function modelChangedCompletion(): CodexRemoteGoalCompletion {
    return { status: 'interrupted', modelChanged: true, error: 'The goal model changed: the next attempt resumes the thread with it' };
}

export async function runCodexRemoteGoalProtocol(
    startStep: StartCodexStep,
    options: AgentTaskOptions,
    model: string | undefined,
    output: Pick<LiveAgentOutput, 'append'>,
): Promise<{ completion: CodexRemoteGoalCompletion; outputs: CodexStepOutput[]; thread: { id?: string; sessionId?: string } }> {
    const protocol = new CodexRemoteGoalProtocol(startStep, options, model, output);
    const completion = await protocol.run();
    return { completion, outputs: protocol.outputs, thread: protocol.thread };
}

export interface CodexRemoteGoalLaunch {
    step: RemoteGoalStepLaunch;
    buildRunSpec(session: RemoteGoalSessionStage): AgentRunSpec | Promise<AgentRunSpec>;
    model?: string;
    timeoutMs: number;
    runtime?: string | string[];
}

/** Runs one attempt of a Codex native goal as boundary steps on Sprites or Fly Machines. */
export async function executeCodexRemoteGoal(options: AgentTaskOptions, launch: CodexRemoteGoalLaunch): Promise<AgentExecutionResult> {
    const start = Date.now();
    const control = options.goalControl;
    if (!control || !options.nativeGoalObjective) throw new Error('Codex native goal execution requires durable goal controls and an objective');
    const ownership = getExecutionOwnershipContext();
    const output = new LiveAgentOutput(options.taskId, records => control.appendOutput(records), 'codex-app-server');
    const steps: RemoteGoalStep[] = [];
    let current: AbortController | null = null;
    let expired = false;
    const stopCurrent = (): void => { current?.abort(new Error('Codex native goal step stopped')); };
    ownership?.signal.addEventListener('abort', stopCurrent, { once: true });
    const deadline = setTimeout(() => { expired = true; stopCurrent(); }, launch.timeoutMs);
    const stopped = (): Error | null => getExecutionAbortError(ownership?.signal)
        ?? (expired ? new Error('Codex native goal attempt exceeded its execution timeout') : null);
    let attemptedInputIds: string[] = [];
    const startStep: StartCodexStep = async (plan, inputIds) => {
        attemptedInputIds = inputIds;
        const stop = stopped();
        if (stop) throw stop;
        assertNativeGoalRuntime({ runtime: launch.runtime, type: 'codex' });
        const cancel = new AbortController();
        current = cancel;
        const step = await startRemoteGoalStep(launch.step, {
            stdin: `${JSON.stringify(plan)}\n`, provider: 'Codex', signal: cancel.signal,
            buildRunSpec: launch.buildRunSpec, providerStarted: isCodexStepStarted,
            accept: (returned, lines) => codexStoreProblem(returned, plan.threadId ?? codexStepThread(lines)),
        }).catch((error: Error) => { throw stopped() ?? error; });
        steps.push(step);
        const launchStop = stopped();
        if (launchStop) {
            cancel.abort(launchStop);
            throw launchStop;
        }
        return step;
    };
    let run: Awaited<ReturnType<typeof runCodexRemoteGoalProtocol>> | undefined;
    let failure: string | undefined;
    let storeUncarriable = false;
    try {
        run = await runCodexRemoteGoalProtocol(startStep, options, launch.model, output);
    } catch (error) {
        const abort = getExecutionAbortError(ownership?.signal);
        storeUncarriable = !abort && error instanceof GoalSessionStateError;
        failure = (abort ?? error as Error).message;
    } finally {
        failure ??= run?.completion.status === 'completed' ? undefined : stopped()?.message;
        clearTimeout(deadline);
        ownership?.signal.removeEventListener('abort', stopCurrent);
        stopCurrent();
        await Promise.all(steps.map(step => step.done.catch(() => undefined)));
        await control.setActiveTurn(null).catch(() => undefined);
        await output.close();
    }
    const response = codexRemoteGoalResult(run, { raw: output.raw, steps, failure, model: launch.model, startedAt: start, options });
    if (!response.success && attemptedInputIds.length) response.goalAttemptedInputIds = attemptedInputIds;
    if (storeUncarriable && !response.success) response.goalSessionUnusable = true;
    return withRemoteGoalStepOutcome(response, steps);
}

function codexRemoteGoalResult(
    run: Awaited<ReturnType<typeof runCodexRemoteGoalProtocol>> | undefined,
    context: { raw: string; steps: readonly RemoteGoalStep[]; failure?: string; model?: string; startedAt: number; options: AgentTaskOptions },
): AgentExecutionResult {
    const { raw, failure, options } = context;
    const completion = run?.completion ?? { status: 'failed' as const, error: failure };
    const outputs = run?.outputs ?? [];
    const success = completion.status === 'completed' && !failure;
    const stderr = context.steps.map(step => step.stderrOutput).filter(Boolean).join('\n');
    const { model, tokenUsage, summary } = codexOutputsSummary(outputs);
    return {
        success,
        logs: `${raw}${stderr ? `\n${stderr}` : ''}`,
        rawOutput: raw,
        conversationLog: raw.split('\n').flatMap(line => {
            try { return [JSON.parse(line) as Record<string, unknown>]; } catch { return []; }
        }) as AgentExecutionResult['conversationLog'],
        ...(summary && { summary }),
        modifiedFiles: [],
        modelUsed: model || context.model || 'unknown',
        providerModel: model,
        ...codexThreadIdentity(run, options),
        executionTimeMs: Date.now() - context.startedAt,
        ...(tokenUsage && { tokenUsage }),
        exitCode: success ? 0 : 1,
        ...(!success && { error: failure || completion.error || 'Codex native goal did not complete' }),
        ...(completion.notStarted && !failure && { goalStepNotStarted: true }),
        ...(completion.modelChanged && !failure && { goalModelChanged: true }),
    };
}

/** The newest model and token usage the steps reported, and their agent messages. */
function codexOutputsSummary(outputs: readonly CodexStepOutput[]): { model?: string; tokenUsage?: TokenUsage; summary: string } {
    const newest = [...outputs].reverse();
    return {
        model: newest.find(item => item.model)?.model,
        tokenUsage: newest.find(item => item.tokenUsage)?.tokenUsage,
        summary: outputs.flatMap(item => item.agentMessages).slice(-100).join('\n\n'),
    };
}

/** The goal's thread: the one this attempt's steps reported, else the one it resumed. */
function codexThreadIdentity(run: { thread: { id?: string; sessionId?: string } } | undefined, options: AgentTaskOptions): { sessionId?: string; conversationId?: string } {
    return { sessionId: run?.thread.id ?? options.resumeSessionId, conversationId: run?.thread.sessionId ?? options.resumeConversationId };
}
