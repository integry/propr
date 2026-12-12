import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { after, describe, test } from 'node:test';
import { closeConnection } from '../packages/core/src/db/connection.js';
import {
    CODEX_BOUNDARY_SOURCE_SUFFIX, CODEX_GOAL_STEP_DRIVER, buildCodexRemoteGoalStepRunSpec, executeCodexRemoteGoal, type CodexRemoteGoalLaunch,
} from '../packages/core/src/agents/impl/codexRemoteGoal.ts';
import {
    CODEX_GOAL_SESSION_CARRY, CODEX_GOAL_SESSION_LAYOUT, CODEX_REMOTE_HOME, CodexGoalStoreError, assertCodexGoalResumableOnDocker, prepareCodexGoalStore,
} from '../packages/core/src/agents/impl/utils/codexGoalSessionCarry.ts';
import { buildCodexAppServerRunSpec } from '../packages/core/src/agents/impl/utils/codexDockerArgsBuilder.ts';
import {
    GOAL_SESSION_CARRY_SCRIPT, GOAL_SESSION_PART_PREFIX, REMOTE_GOAL_SESSION_DIR, REMOTE_GOAL_SESSION_SEED,
    goalSessionCarryCommand, parseGoalSessionArchive, stageRemoteGoalSession, type RemoteGoalSessionStage,
} from '../packages/core/src/agents/runtime/goalSessionState.ts';
import type { AgentConfig, AgentTaskOptions, GoalBlockerReport, GoalControlSnapshot, GoalExecutionControl } from '../packages/core/src/agents/types.ts';
import type { AgentRunMount, AgentRunSpec } from '../packages/core/src/agents/runtime/types.ts';
import { missingRecordedLines } from '../packages/core/src/agents/runtime/remoteGoalStep.ts';

after(closeConnection);
// These boundary steps are not yet verified on a real runtime, so their goals stay refused unless a verification run opts in.
process.env.PROPR_REMOTE_GOAL_VERIFY_AGENTS = 'claude,codex';

const roots: string[] = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
function dir(name: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `propr-codex-remote-${name}-`));
    roots.push(root);
    return root;
}
function write(file: string, content: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}
function tree(root: string): Record<string, string> {
    const files: Record<string, string> = {};
    const walk = (relative: string) => {
        for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
            const child = relative ? `${relative}/${entry.name}` : entry.name;
            if (entry.isDirectory()) walk(child);
            else if (entry.isFile()) files[child] = fs.readFileSync(path.join(root, child), 'utf8');
        }
    };
    walk('');
    return files;
}

const THREAD = '01a26626-4182-7760-94dc-703cc12c6f73';
const ROLLOUT = `sessions/2026/12/11/rollout-2026-12-11T17-28-32-${THREAD}.jsonl`;
const OBJECTIVE = 'Add subtract(a, b) to math.js';
const CHECKPOINT = '{"checkpointReady":true,"message":"feat(math): add subtract","include":["math.js"]}';
const python = spawnSync('python3', ['--version']).status === 0;

function codexConfig(runtime: string): AgentConfig {
    const configPath = dir('config');
    fs.writeFileSync(path.join(configPath, 'auth.json'), '{}');
    return { id: 'codex-1', alias: 'codex', type: 'codex', runtime, dockerImage: 'propr/codex:test', configPath, envVars: {} } as unknown as AgentConfig;
}

describe('Codex goal step run spec', () => {
    test('a remote step runs the driver in front of App Server with a per-run credential copy and the carried thread', () => {
        const store = dir('spec-store');
        write(path.join(store, ROLLOUT), '{}\n');
        write(path.join(store, 'goals_1.sqlite'), 'db');
        const stage = stageRemoteGoalSession(store, dir('spec-staging'), CODEX_GOAL_SESSION_LAYOUT);
        try {
            const spec = buildCodexRemoteGoalStepRunSpec(codexConfig('sprites'), { worktreePath: '/tmp/worktree', githubToken: 'token', issueNumber: 3 }, stage);
            const binds = spec.mounts.filter((mount): mount is Extract<AgentRunMount, { type: 'bind' }> => mount.type === 'bind');
            assert.equal(binds.find(mount => mount.target === CODEX_REMOTE_HOME)?.credentialStore?.perRun, true);
            assert.ok(binds.some(mount => mount.target === REMOTE_GOAL_SESSION_DIR && mount.purpose === 'runtime-home'));
            assert.ok(binds.some(mount => mount.target === REMOTE_GOAL_SESSION_SEED && mount.readOnly));
            assert.deepEqual(spec.args.slice(0, 6), ['/usr/bin/python3', '-I', '-c', GOAL_SESSION_CARRY_SCRIPT, REMOTE_GOAL_SESSION_DIR, REMOTE_GOAL_SESSION_SEED]);
            assert.deepEqual(JSON.parse(spec.args[6].slice('--carry='.length)), {
                root: CODEX_REMOTE_HOME, nested: true, include: ['sessions', 'goals_1.sqlite', 'goals_1.sqlite-wal', 'goals_1.sqlite-shm'],
            });
            assert.deepEqual(spec.args.slice(7), ['/usr/bin/python3', '-I', '-c', CODEX_GOAL_STEP_DRIVER, 'codex', 'app-server']);
            assert.equal(spec.workspace.carryUncommitted, true);
        } finally {
            stage.cleanup();
        }
    });

    test('a Docker goal keeps the live App Server and the configuration mount', () => {
        const spec = buildCodexAppServerRunSpec(codexConfig('docker'), { worktreePath: '/tmp/worktree', githubToken: 'token', issueNumber: 3 });
        assert.deepEqual(spec.args, ['codex', 'app-server']);
        const credential = spec.mounts.find(mount => mount.type === 'bind' && mount.target === CODEX_REMOTE_HOME) as Extract<AgentRunMount, { type: 'bind' }>;
        assert.equal(credential.credentialStore?.perRun, false);
    });
});

describe('Codex goal session carry', () => {
    test('the thread rollout and goals database round-trip; credentials, config and other state stay behind', { skip: !python && 'python3 is not installed' }, () => {
        const store = dir('carry-store');
        write(path.join(store, ROLLOUT), '{"type":"session_meta"}\n');
        write(path.join(store, 'goals_1.sqlite'), 'goals v1');
        const stage = stageRemoteGoalSession(store, dir('carry-staging'), CODEX_GOAL_SESSION_LAYOUT);
        const runRoot = dir('carry-run');
        const command = goalSessionCarryCommand(['/bin/sh', '-c', [
            'set -e',
            `test -f "$1/${ROLLOUT}"`,
            `printf '{"type":"turn"}\\n' >> "$1/${ROLLOUT}"`,
            'printf "goals v2" > "$1/goals_1.sqlite"',
            'printf "wal" > "$1/goals_1.sqlite-wal"',
            'printf "secret" > "$1/auth.json"',
            'printf "model = 1" > "$1/config.toml"',
            'printf "logs" > "$1/logs_2.sqlite"',
            'mkdir -p "$1/skills/.system" && printf "skill" > "$1/skills/.system/SKILL.md"',
        ].join('\n'), 'propr-test', runRoot], { ...CODEX_GOAL_SESSION_CARRY, root: runRoot });
        const run = spawnSync('python3', [...command.slice(1, 4), stage.outDir, stage.seedPath!, ...command.slice(6)], { encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
        const collected = stage.collect();
        stage.cleanup();
        assert.deepEqual(collected?.files, ['goals_1.sqlite', 'goals_1.sqlite-wal', ROLLOUT]);
        assert.deepEqual(tree(store), {
            [ROLLOUT]: '{"type":"session_meta"}\n{"type":"turn"}\n', 'goals_1.sqlite': 'goals v2', 'goals_1.sqlite-wal': 'wal',
        });
    });

    test('a returned archive carrying credentials is refused before anything is written', () => {
        const store = dir('carry-refuse');
        const stage = stageRemoteGoalSession(store, dir('carry-staging'), CODEX_GOAL_SESSION_LAYOUT);
        const archive = gzipSync(JSON.stringify({ version: 2, files: [['auth.json', Buffer.from('{}').toString('base64')]] }));
        fs.writeFileSync(path.join(stage.outDir, `${GOAL_SESSION_PART_PREFIX}0`), archive);
        assert.throws(() => stage.collect(), /Invalid goal session file name "auth.json"/);
        stage.cleanup();
        assert.deepEqual(fs.readdirSync(store), []);
    });

    test('a thread lives where it started: remote resumes need the goal store, Docker refuses a remote-started thread', () => {
        const root = dir('stores');
        assert.throws(() => prepareCodexGoalStore('goal-1', THREAD, root), CodexGoalStoreError);
        assert.doesNotThrow(() => assertCodexGoalResumableOnDocker('goal-1', THREAD, root));
        const store = prepareCodexGoalStore('goal-1', undefined, root);
        write(path.join(store, ROLLOUT), '{}\n');
        assert.throws(() => assertCodexGoalResumableOnDocker('goal-1', THREAD, root), /exists only in the goal's session store/);
        assert.equal(prepareCodexGoalStore('goal-1', THREAD, root), store);
    });
});

/** A scripted App Server: just enough of the JSON-RPC protocol for the driver. */
const FAKE_APP_SERVER = String.raw`
import json, sys
scenario = sys.argv[1]
goal = {}
state = {'turn': 0, 'running': None}
def out(value):
    sys.stdout.write(json.dumps(value) + '\n')
    sys.stdout.flush()
def start_turn():
    state['turn'] += 1
    state['running'] = 'turn-%d' % state['turn']
    out({'method': 'turn/started', 'params': {'threadId': 'thr-1', 'turn': {'id': state['running']}}})
def complete(status='completed'):
    turn = state['running']
    state['running'] = None
    out({'method': 'turn/completed', 'params': {'threadId': 'thr-1', 'turn': {'id': turn, 'status': status}}})
def message(text):
    out({'method': 'item/completed', 'params': {'threadId': 'thr-1', 'turnId': state['running'], 'item': {'type': 'agentMessage', 'text': text}}})
for line in sys.stdin:
    request = json.loads(line)
    method, rid, params = request.get('method'), request.get('id'), request.get('params') or {}
    if method is None:
        out({'method': 'test/serverRequestAnswered', 'params': {'id': rid, 'error': request.get('error')}})
        continue
    if method == 'initialize':
        out({'id': rid, 'result': {}})
    elif method in ('thread/start', 'thread/resume'):
        if method == 'thread/resume' and not goal:
            # The resumed thread's goal, paused at the previous step's boundary.
            goal.update(objective=${JSON.stringify(OBJECTIVE)}, status='paused')
        out({'id': rid, 'result': {'thread': {'id': 'thr-1', 'sessionId': 'sess-1', 'model': 'gpt-test'}}})
    elif method == 'thread/goal/set':
        goal.update(objective=params['objective'], status=params['status'])
        out({'id': rid, 'result': {'goal': dict(goal)}})
        if params['status'] == 'active' and state['running'] is None:
            start_turn()
    elif method == 'thread/goal/get':
        out({'id': rid, 'result': {'goal': dict(goal) if goal else None}})
    elif method == 'turn/steer':
        out({'id': rid, 'result': {}})
        if scenario == 'checkpoint':
            message('Implemented subtract. ' + ${JSON.stringify(CHECKPOINT)})
            complete()
            # App Server continues an active goal on its own.
            start_turn()
        elif scenario == 'question':
            out({'id': 'srv-1', 'method': 'item/tool/requestUserInput', 'params': {'threadId': 'thr-1', 'turnId': state['running'], 'itemId': 'item-1',
                'questions': [{'id': 'q1', 'question': 'Keep the old API?', 'options': [{'label': 'Yes'}, {'label': 'No'}]}]}})
        elif scenario == 'complete':
            message('All done.')
            goal['status'] = 'complete'
            complete()
        elif scenario == 'approval':
            out({'id': 'srv-2', 'method': 'item/commandExecution/requestApproval', 'params': {'threadId': 'thr-1', 'turnId': state['running']}})
    elif method == 'turn/interrupt':
        out({'id': rid, 'result': {}})
        if state['running']:
            complete('interrupted')
`;

function runDriver(scenario: string, plan: Record<string, unknown>, options: { stopAfter?: string } = {}): Promise<{ lines: Array<Record<string, unknown>>; code: number | null }> {
    const scripts = dir('driver');
    fs.writeFileSync(path.join(scripts, 'server.py'), FAKE_APP_SERVER);
    const child = spawn('python3', ['-I', '-c', CODEX_GOAL_STEP_DRIVER, 'python3', '-I', path.join(scripts, 'server.py'), scenario], { stdio: ['pipe', 'pipe', 'inherit'] });
    child.stdin.end(JSON.stringify(plan));
    let stdout = '';
    let stopped = false;
    child.stdout.on('data', chunk => {
        stdout += chunk.toString();
        if (options.stopAfter && !stopped && stdout.includes(options.stopAfter)) {
            stopped = true;
            child.kill('SIGTERM');
        }
    });
    return new Promise(resolve => child.on('close', code => resolve({
        code, lines: stdout.trim().split('\n').filter(Boolean).map(text => JSON.parse(text) as Record<string, unknown>),
    })));
}
const endOf = (lines: Array<Record<string, unknown>>) => lines.find(item => item.method === 'propr/step/end')?.params as Record<string, unknown>;
const goalStatus = (end: Record<string, unknown>) => (end.goal as { status?: string } | null)?.status;

describe('Codex goal step driver', { skip: !python && 'python3 is not installed' }, () => {
    test('a fresh step starts the thread, steers its message, and ends after the checkpoint turn with the goal paused', async () => {
        const { lines, code } = await runDriver('checkpoint', { objective: OBJECTIVE, messages: ['Deliver a draft PR.'], rearm: false });
        assert.equal(code, 0);
        const methods = lines.map(item => item.method);
        assert.ok(methods.indexOf('propr/step/thread') < methods.indexOf('propr/step/armed'));
        assert.ok(methods.indexOf('propr/step/armed') < methods.indexOf('propr/step/delivered'));
        const end = endOf(lines);
        assert.equal(end.reason, 'checkpoint');
        assert.equal(goalStatus(end), 'paused', 'the goal is paused so App Server does not continue past the boundary');
        assert.ok(lines.some(item => item.method === 'turn/completed' && (item.params as { turn: { status: string } }).turn.status === 'interrupted'),
            'the turn App Server started on its own is interrupted');
    });

    test('a question ends the step with the request and the goal paused', async () => {
        const { lines } = await runDriver('question', { threadId: 'thr-1', objective: OBJECTIVE, messages: ['Continue.'], rearm: false });
        const end = endOf(lines);
        assert.equal(end.reason, 'question');
        assert.equal((end.request as { method: string }).method, 'item/tool/requestUserInput');
        assert.equal(goalStatus(end), 'paused');
    });

    test('a stop signal pauses the goal and interrupts the running turn', async () => {
        const { lines, code } = await runDriver('idle', { threadId: 'thr-1', objective: OBJECTIVE, messages: ['Fix it.'], rearm: false }, { stopAfter: 'propr/step/delivered' });
        assert.equal(code, 0);
        const end = endOf(lines);
        assert.equal(end.reason, 'stopped');
        assert.equal(goalStatus(end), 'paused');
    });

    test('a completed goal ends the step with its verdict', async () => {
        const { lines } = await runDriver('complete', { threadId: 'thr-1', objective: OBJECTIVE, messages: ['Continue.'], rearm: false });
        const end = endOf(lines);
        assert.equal(end.reason, 'goal');
        assert.equal(goalStatus(end), 'complete');
    });

    test('approval requests are declined, never approved', async () => {
        const { lines } = await runDriver('approval', { threadId: 'thr-1', objective: OBJECTIVE, messages: ['Continue.'], rearm: false }, { stopAfter: 'test/serverRequestAnswered' });
        const answered = lines.find(item => item.method === 'test/serverRequestAnswered')?.params as { id: string; error?: unknown };
        assert.equal(answered.id, 'srv-2');
        assert.ok(answered.error);
    });
});

// ---- The boundary protocol over scripted remote steps ----

interface Step { plan: Record<string, unknown>; interrupted: boolean }
interface Script {
    lines: Array<Record<string, unknown>>;
    waitForInterrupt?: boolean;
    afterInterrupt?: Array<Record<string, unknown>>;
    returns?: 'none' | Record<string, string>;
    /** Lines the run recorded after those it streamed live (Fly's log stream ends when the Machine exits). */
    recordedOnly?: Array<Record<string, unknown>>;
}

const marker = (method: string, params: Record<string, unknown> = {}) => ({ method, params });
const threadLine = () => marker('propr/step/thread', { thread: { id: THREAD, sessionId: THREAD, model: 'gpt-test' } });
const agentMessage = (text: string) => marker('item/completed', { turnId: 'turn-1', item: { type: 'agentMessage', text } });
const stepEnd = (reason: string, status: string | null, extra: Record<string, unknown> = {}) => marker('propr/step/end', { reason, goal: status ? { status, objective: OBJECTIVE } : null, ...extra });

function fakeRemote(storeDir: string, scripts: Script[], model = 'gpt-test'): { launch: CodexRemoteGoalLaunch; steps: Step[] } {
    const steps: Step[] = [];
    const sessions = new Map<AgentRunSpec, RemoteGoalSessionStage>();
    const launch: CodexRemoteGoalLaunch = {
        step: {
            config: { runtime: 'sprites', type: 'codex' } as never, storeDir, layout: CODEX_GOAL_SESSION_LAYOUT, stagingRoot: dir('protocol-staging'),
            runOptions: { taskId: 'task-1' },
            run: async (_config, spec, options, hooks = {}) => {
                const step = steps[steps.length - 1];
                step.plan = JSON.parse(options.stdinData ?? '{}');
                const script = scripts[steps.length - 1];
                const stdout = new PassThrough();
                const stderr = new PassThrough();
                let interrupted!: () => void;
                const interrupt = new Promise<void>(resolve => { interrupted = resolve; });
                hooks.onStart?.({ spec, stdout, stderr, interrupt: () => { step.interrupted = true; interrupted(); } } as never);
                for (const item of script.lines) {
                    await new Promise(resolve => setTimeout(resolve, 5));
                    stdout.write(`${JSON.stringify(item)}\n`);
                }
                if (script.waitForInterrupt) {
                    await interrupt;
                    for (const item of script.afterInterrupt ?? []) stdout.write(`${JSON.stringify(item)}\n`);
                }
                stdout.end();
                stderr.end();
                returnStore(sessions.get(spec)!, script.returns ?? { [ROLLOUT]: `after step ${steps.length}`, 'goals_1.sqlite': `goals ${steps.length}` });
                const recorded = script.recordedOnly ? [...script.lines, ...script.recordedOnly].map(item => `${JSON.stringify(item)}\n`).join('') : '';
                return { stdout: recorded, stderr: '', exitCode: 0, messageTimestamps: new Map(), interrupted: step.interrupted };
            },
        },
        buildRunSpec: session => {
            const spec = { name: `codex-${steps.length}` } as AgentRunSpec;
            steps.push({ plan: {}, interrupted: false });
            sessions.set(spec, session);
            return spec;
        },
        model, timeoutMs: 60_000, runtime: 'sprites',
    };
    return { launch, steps };
}

function returnStore(session: RemoteGoalSessionStage, returns: Script['returns']): void {
    if (returns === 'none') return;
    const files = new Map<string, string>();
    if (session.seedPath) {
        for (const file of parseGoalSessionArchive(fs.readFileSync(session.seedPath), undefined, CODEX_GOAL_SESSION_LAYOUT)) files.set(file.name, file.content.toString());
    }
    for (const [name, content] of Object.entries(returns!)) files.set(name, content);
    const archive = gzipSync(JSON.stringify({ version: 2, files: [...files].map(([name, content]) => [name, Buffer.from(content).toString('base64')]) }));
    fs.writeFileSync(path.join(session.outDir, `${GOAL_SESSION_PART_PREFIX}0`), archive);
}

interface Harness {
    control: GoalExecutionControl;
    snapshot: GoalControlSnapshot;
    delivered: string[];
    published: string[];
    blockers: GoalBlockerReport[];
    sessions: string[];
    awaiting: number;
    /** The checkpoint acknowledgement held with the goal. */
    held: string | null;
}

function harness(): Harness {
    const state: Harness = {
        snapshot: { desiredState: 'running', requestedModel: 'gpt-test', pendingInputs: [], controlGeneration: 1 },
        delivered: [], published: [], blockers: [], sessions: [], awaiting: 0, held: null, control: undefined as never,
    };
    state.control = {
        load: async () => ({ ...state.snapshot, pendingInputs: [...state.snapshot.pendingInputs] }),
        heartbeat: async () => undefined,
        setActiveTurn: async () => undefined,
        markInputDelivered: async inputId => {
            state.delivered.push(inputId);
            state.snapshot.pendingInputs = state.snapshot.pendingInputs.filter(input => input.id !== inputId);
        },
        markInputUndeliverable: async () => undefined,
        publishCheckpoint: async request => {
            // A checkpoint declared again has nothing new to commit; the publisher finds the commit it already made.
            const again = state.published.includes(request.commitMessage);
            state.published.push(request.commitMessage);
            return again ? { accepted: true, commitSha: null, alreadyPublishedSha: 'abc1234' } : { accepted: true, commitSha: 'abc1234' };
        },
        rejectCheckpoint: async () => undefined,
        holdCheckpointFeedback: async feedback => { state.held = feedback; },
        appendOutput: async () => undefined,
        reportBlocker: async report => { state.blockers.push(report); return 3; },
        resolveBlocker: async () => undefined,
        awaitOperator: async boundary => {
            if (state.snapshot.desiredState !== 'running') return 'stopped';
            if (state.snapshot.pendingInputs.some(input => (input.sequence ?? 0) > boundary)) return 'answered';
            state.awaiting += 1;
            state.snapshot.desiredState = 'paused';
            return 'paused';
        },
    };
    return state;
}

const goalOptions = (state: Harness, overrides: Partial<AgentTaskOptions> = {}): AgentTaskOptions => ({
    worktreePath: '/tmp/worktree', issueRef: { number: 0, repoOwner: 'acme', repoName: 'repo' }, goalId: 'goal-1',
    prompt: OBJECTIVE, githubToken: 'token', executionMode: 'goal', nativeGoalObjective: OBJECTIVE, goalControl: state.control,
    onSessionId: sessionId => { state.sessions.push(sessionId); },
    ...overrides,
});

describe('Codex goal protocol on a remote runtime', () => {
    test('a checkpoint step is published and the next step resumes the same thread with the acknowledgement', async () => {
        const state = harness();
        state.snapshot.pendingInputs.push({ id: 'context-1', message: 'Deliver a draft PR.', sequence: 1 });
        const { launch, steps } = fakeRemote(dir('protocol-store'), [
            { lines: [threadLine(), marker('propr/step/armed'), marker('propr/step/delivered', { turnId: 'turn-1' }), agentMessage(`Done. ${CHECKPOINT}`), stepEnd('checkpoint', 'paused')] },
            { lines: [threadLine(), marker('propr/step/armed'), marker('propr/step/delivered', { turnId: 'turn-2' }), agentMessage('Finished.'), stepEnd('goal', 'complete')] },
        ]);
        const response = await executeCodexRemoteGoal(goalOptions(state, { initialControlInputId: 'context-1', initialControlInputMessage: 'Deliver a draft PR.' }), launch);
        assert.equal(response.success, true, response.error);
        assert.equal(steps[0].plan.threadId, undefined, 'the first step starts the thread');
        assert.deepEqual(steps[0].plan.messages, ['Deliver a draft PR.']);
        assert.equal(steps[1].plan.threadId, THREAD, 'the next step resumes the same thread');
        assert.deepEqual(steps[1].plan.messages, ['ProPR accepted and published your checkpoint as commit abc1234. Continue working toward the goal.']);
        assert.deepEqual(state.published, ['feat(math): add subtract']);
        assert.deepEqual(state.delivered, ['context-1']);
        assert.deepEqual(state.sessions, [THREAD], 'the identity is reported once, after its store was saved');
        assert.equal(response.sessionId, THREAD);
    });

    test('an acknowledgement a stopped step never delivered is held with the goal and leads the next attempt', async () => {
        const ACK = 'ProPR accepted and published your checkpoint as commit abc1234. Continue working toward the goal.';
        const state = harness();
        const store = dir('protocol-held-ack');
        const first = fakeRemote(store, [
            { lines: [threadLine(), marker('propr/step/armed'), marker('propr/step/delivered', { turnId: 'turn-1' }), agentMessage(`Milestone 1. ${CHECKPOINT}`), stepEnd('checkpoint', 'paused')] },
            // Paused before Codex ran a turn: the acknowledgement never reached the thread.
            { lines: [threadLine(), marker('propr/step/armed')], waitForInterrupt: true, afterInterrupt: [stepEnd('stopped', 'paused')] },
        ]);
        setTimeout(() => { state.snapshot.desiredState = 'paused'; }, 150);
        const paused = await executeCodexRemoteGoal(goalOptions(state), first.launch);
        assert.equal(paused.success, false);
        assert.equal(first.steps.length, 2);
        assert.deepEqual(first.steps[1].plan.messages, [ACK]);
        assert.equal(first.steps[1].interrupted, true);
        assert.equal(state.held, ACK, 'the undelivered acknowledgement stays with the goal');

        // A correction resumes the goal: its first message leads with the held acknowledgement.
        state.snapshot = { ...state.snapshot, desiredState: 'running', pendingInputs: [{ id: 'fix-1', message: 'Name it convertLength.', sequence: 4 }] };
        const second = fakeRemote(store, [
            // Codex declares the same checkpoint again; the driver's end record is lost on the way back.
            { lines: [threadLine(), marker('propr/step/armed'), marker('propr/step/delivered', { turnId: 'turn-3' }), agentMessage(`Still milestone 1. ${CHECKPOINT}`)] },
            { lines: [threadLine(), marker('propr/step/armed'), marker('propr/step/delivered', { turnId: 'turn-4' }), stepEnd('goal', 'complete')] },
        ]);
        const resumed = await executeCodexRemoteGoal(goalOptions(state, {
            resumeSessionId: THREAD, resumeConversationId: THREAD, initialGoalFeedback: state.held ?? undefined,
            initialControlInputId: 'fix-1', initialControlInputMessage: 'Name it convertLength.',
        }), second.launch);
        assert.equal(resumed.success, true, resumed.error);
        assert.deepEqual(second.steps[0].plan.messages, [ACK, 'Name it convertLength.']);
        assert.deepEqual(state.published, ['feat(math): add subtract', 'feat(math): add subtract']);
        assert.deepEqual(second.steps[1].plan.messages,
            ['ProPR already accepted and published this checkpoint as commit abc1234. Continue working toward the goal.'],
            'the checkpoint declared again is acknowledged again, not failed');
        assert.equal(state.held, null, 'delivered acknowledgements are released');
    });

    test('a correction before Codex delivers a checkpoint acknowledgement retries it once in the same attempt', async () => {
        const state = harness();
        const { launch, steps } = fakeRemote(dir('protocol-retry-ack'), [
            { lines: [threadLine(), marker('propr/step/armed'), agentMessage(CHECKPOINT), stepEnd('checkpoint', 'paused')] },
            { lines: [threadLine(), marker('propr/step/armed')], waitForInterrupt: true, afterInterrupt: [stepEnd('stopped', 'paused')] },
            { lines: [threadLine(), marker('propr/step/delivered', { turnId: 'turn-3' })], waitForInterrupt: true, afterInterrupt: [stepEnd('stopped', 'paused')] },
            { lines: [threadLine(), marker('propr/step/delivered', { turnId: 'turn-4' }), stepEnd('goal', 'complete')] },
        ]);
        // The first interrupted step has no delivery marker; the second has one.
        state.control.setActiveTurn = async turn => {
            if (turn && steps.length === 2) state.snapshot.pendingInputs.push({ id: 'one', message: 'Handle negatives.', sequence: 1 });
            if (turn && steps.length === 3) state.snapshot.pendingInputs.push({ id: 'two', message: 'Test zero.', sequence: 2 });
        };
        const response = await executeCodexRemoteGoal(goalOptions(state), launch);
        assert.equal(response.success, true, response.error);
        assert.deepEqual(steps.map(step => step.interrupted), [false, true, true, false]);
        const ack = 'ProPR accepted and published your checkpoint as commit abc1234. Continue working toward the goal.';
        assert.deepEqual(steps[1].plan.messages, [ack]);
        assert.deepEqual(steps[2].plan.messages, [ack, 'Handle negatives.']);
        assert.deepEqual(steps[3].plan.messages, ['Test zero.']);
        assert.deepEqual(state.delivered, ['one', 'two']);
        assert.equal(state.held, null);
    });

    test('the step end the live stream missed is read from the run\'s recorded output', async () => {
        const state = harness();
        const { launch, steps } = fakeRemote(dir('protocol-recorded-end'), [
            { lines: [threadLine(), marker('propr/step/armed'), marker('propr/step/delivered', { turnId: 'turn-1' })],
                recordedOnly: [agentMessage('All done.'), stepEnd('goal', 'complete')] },
        ]);
        const response = await executeCodexRemoteGoal(goalOptions(state), launch);
        assert.equal(response.success, true, response.error);
        assert.equal(steps.length, 1);
    });

    test('recorded output is aligned on the last live line', () => {
        assert.deepEqual(missingRecordedLines(['a', 'b'], ['a', 'b', 'c']), ['c']);
        assert.deepEqual(missingRecordedLines([], ['a']), ['a']);
        assert.deepEqual(missingRecordedLines(['a', 'b', 'c'], ['b', 'c', 'd']), ['d'], 'a recorded tail aligns by content');
        assert.deepEqual(missingRecordedLines(['a', 'b'], ['a', 'b']), []);
        assert.deepEqual(missingRecordedLines(['x'], ['a', 'b']), [], 'output that cannot be aligned adds nothing');
        assert.deepEqual(missingRecordedLines(['h', 'h'], ['h', 'h', 'h', 'end']), ['h', 'end'], 'repeated lines align by position');
    });

    test('a correction stops the step and the next resumes the thread with it', async () => {
        const state = harness();
        const store = dir('protocol-correction');
        write(path.join(store, ROLLOUT), 'before');
        write(path.join(store, 'goals_1.sqlite'), 'goals');
        const { launch, steps } = fakeRemote(store, [
            { lines: [threadLine(), marker('propr/step/delivered', { turnId: 'turn-1' })], waitForInterrupt: true, afterInterrupt: [stepEnd('stopped', 'paused')] },
            { lines: [threadLine(), marker('propr/step/delivered', { turnId: 'turn-2' }), stepEnd('goal', 'complete')] },
        ]);
        setTimeout(() => state.snapshot.pendingInputs.push({ id: 'input-1', message: 'Handle negatives too.', sequence: 2 }), 60);
        const response = await executeCodexRemoteGoal(goalOptions(state, { resumeSessionId: THREAD, resumeConversationId: THREAD }), launch);
        assert.equal(response.success, true, response.error);
        assert.equal(steps[0].interrupted, true);
        assert.equal(steps[1].plan.threadId, THREAD);
        assert.deepEqual(steps[1].plan.messages, ['Handle negatives too.']);
        assert.deepEqual(state.delivered, ['input-1']);
    });

    test('a stop before Codex re-arms cannot consume the old goal completion', async () => {
        const state = harness();
        const store = dir('protocol-continue');
        write(path.join(store, ROLLOUT), 'before');
        write(path.join(store, 'goals_1.sqlite'), 'goals');
        state.snapshot.pendingInputs.push({ id: 'continued', message: 'Also handle negatives.', sequence: 4 });
        const rejected: string[] = [];
        state.control.markInputUndeliverable = async id => { rejected.push(id); };
        const { launch } = fakeRemote(store, [
            { lines: [threadLine()], waitForInterrupt: true, afterInterrupt: [stepEnd('stopped', 'complete')] },
        ]);
        let rearmed = 0;
        const options = goalOptions(state, {
            resumeSessionId: THREAD, resumeConversationId: THREAD, continueTerminalGoal: true,
            onGoalRearmed: async () => { rearmed++; },
        });
        state.control.setActiveTurn = async turnId => { if (turnId) state.snapshot.desiredState = 'paused'; };
        const result = await executeCodexRemoteGoal(options, launch);
        assert.equal(result.success, false);
        assert.match(result.error ?? '', /stopped at a provider turn boundary/);
        assert.equal(rearmed, 0);
        assert.deepEqual(rejected, []);
        assert.deepEqual(state.delivered, []);
        assert.deepEqual(result.goalAttemptedInputIds, ['continued']);

        state.snapshot.desiredState = 'running';
        state.control.setActiveTurn = async () => undefined;
        const resumed = fakeRemote(store, [
            {
                lines: [threadLine(), marker('propr/step/armed'), marker('propr/step/delivered', { turnId: 'turn-2' }), stepEnd('goal', 'complete')],
                returns: { [ROLLOUT]: 'after rearm', 'goals_1.sqlite': 'new goal completed' },
            },
        ]);
        const completed = await executeCodexRemoteGoal(options, resumed.launch);
        assert.equal(completed.success, true, completed.error);
        assert.equal(rearmed, 1);
        assert.deepEqual(state.delivered, ['continued']);
    });

    test('a model change stops the running step; the next step resumes the same thread with the new model', async () => {
        const state = harness();
        const store = dir('protocol-model');
        write(path.join(store, ROLLOUT), 'before');
        write(path.join(store, 'goals_1.sqlite'), 'goals');
        const first = fakeRemote(store, [
            { lines: [threadLine(), marker('propr/step/delivered', { turnId: 'turn-1' })], waitForInterrupt: true, afterInterrupt: [stepEnd('stopped', 'paused')] },
        ]);
        // The goal keeps running: only its requested model and control generation change.
        setTimeout(() => { state.snapshot = { ...state.snapshot, requestedModel: 'gpt-next', controlGeneration: 2 }; }, 60);
        const stopped = await executeCodexRemoteGoal(goalOptions(state, { resumeSessionId: THREAD, resumeConversationId: THREAD, model: 'gpt-test' }), first.launch);
        assert.equal(stopped.success, false);
        assert.equal(stopped.goalModelChanged, true, 'the worker queues the next attempt for the new model');
        assert.equal(stopped.sessionId, THREAD);
        assert.equal(first.steps.length, 1, 'no further step runs with the old model');
        assert.equal(first.steps[0].interrupted, true, 'the model change is a boundary');
        assert.equal(first.steps[0].plan.model, 'gpt-test');

        // The next attempt runs with the goal's requested model and resumes the same thread.
        const next = fakeRemote(store, [
            { lines: [threadLine(), marker('propr/step/delivered', { turnId: 'turn-2' }), stepEnd('goal', 'complete')],
                returns: { [ROLLOUT]: 'after the model change', 'goals_1.sqlite': 'goals after the model change' } },
        ], state.snapshot.requestedModel);
        const resumed = await executeCodexRemoteGoal(goalOptions(state, {
            resumeSessionId: stopped.sessionId, resumeConversationId: stopped.conversationId, model: state.snapshot.requestedModel,
        }), next.launch);
        assert.equal(resumed.success, true, resumed.error);
        assert.equal(next.steps[0].plan.threadId, THREAD, 'the step resumes the saved thread');
        assert.equal(next.steps[0].plan.model, 'gpt-next');
    });

    test('a question ends the step and pauses the goal with the question open', async () => {
        const state = harness();
        const store = dir('protocol-question');
        write(path.join(store, ROLLOUT), 'before');
        write(path.join(store, 'goals_1.sqlite'), 'goals');
        const request = { id: 'srv-1', method: 'item/tool/requestUserInput', params: { threadId: THREAD, turnId: 'turn-1', itemId: 'item-1',
            questions: [{ id: 'q1', question: 'Keep the old API?', options: [{ label: 'Yes' }, { label: 'No' }] }] } };
        const { launch, steps } = fakeRemote(store, [
            { lines: [threadLine(), marker('propr/step/delivered', { turnId: 'turn-1' }), stepEnd('question', 'paused', { request })] },
        ]);
        const response = await executeCodexRemoteGoal(goalOptions(state, { resumeSessionId: THREAD, resumeConversationId: THREAD }), launch);
        assert.equal(response.success, false);
        assert.equal(steps.length, 1);
        assert.equal(state.awaiting, 1);
        assert.equal(state.blockers[0].category, 'question');
        assert.equal(state.blockers[0].source, `codex_app_server:item/tool/requestUserInput${CODEX_BOUNDARY_SOURCE_SUFFIX}`);
        assert.deepEqual(state.blockers[0].responseActions, ['send_input', 'resume', 'cancel']);
    });

    test('a step that returns no thread rollout fails the goal instead of resuming older state', async () => {
        const state = harness();
        const store = dir('protocol-missing');
        write(path.join(store, ROLLOUT), 'before');
        write(path.join(store, 'goals_1.sqlite'), 'goals');
        const { launch } = fakeRemote(store, [{ lines: [threadLine(), stepEnd('goal', 'complete')], returns: 'none' }]);
        const response = await executeCodexRemoteGoal(goalOptions(state, { resumeSessionId: THREAD }), launch);
        assert.equal(response.success, false);
        assert.equal(response.goalSessionUnusable, true);
    });

    test('a step that returns the rollout without the goals database fails the goal', async () => {
        const state = harness();
        const { launch } = fakeRemote(dir('protocol-nodb'), [{ lines: [threadLine(), stepEnd('goal', 'complete')], returns: { [ROLLOUT]: 'new' } }]);
        const response = await executeCodexRemoteGoal(goalOptions(state), launch);
        assert.equal(response.goalSessionUnusable, true);
        assert.match(response.error ?? '', /goals database/);
    });
});
