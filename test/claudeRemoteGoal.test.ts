import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, describe, test } from 'node:test';
import { closeConnection } from '../packages/core/src/db/connection.js';
import { buildClaudeRunSpec } from '../packages/core/src/agents/impl/utils/dockerArgsBuilder.ts';
import {
    CLAUDE_REMOTE_PROJECT_DIR, claudeGoalSessionCarry, claudeGoalSessionLayout, prepareClaudeGoalSessionStore,
} from '../packages/core/src/agents/impl/utils/claudeGoalSessionCarry.ts';
import {
    CLAUDE_BOUNDARY_QUESTION_SOURCE, executeClaudeRemoteGoal, type ClaudeRemoteGoalLaunch,
} from '../packages/core/src/agents/impl/claudeRemoteGoal.ts';
import { AgentRunInterruptedBeforeStartError } from '../packages/core/src/agents/runtime/remoteRunStop.ts';
import {
    GOAL_SESSION_CARRY_SCRIPT, GOAL_SESSION_PART_PREFIX, MAX_GOAL_SESSION_SEED_BYTES, REMOTE_GOAL_SESSION_DIR, REMOTE_GOAL_SESSION_SEED,
    goalSessionCarryCommand, parseGoalSessionArchive, stageRemoteGoalSession, type RemoteGoalSessionStage,
} from '../packages/core/src/agents/runtime/goalSessionState.ts';
import { isRemoteCredentialStoreMount, unsupportedRemoteRunMount } from '../packages/core/src/agents/runtime/remoteRunMounts.ts';
import { OPERATOR_QUESTION_MCP_TOOL, buildBoundaryOperatorQuestionMcpConfig } from '../packages/core/src/agents/impl/utils/operatorQuestionMcpServer.ts';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import type { AgentConfig, AgentTaskOptions, GoalBlockerReport, GoalControlSnapshot, GoalExecutionControl } from '../packages/core/src/agents/types.ts';
import type { AgentRunMount, AgentRunSpec } from '../packages/core/src/agents/runtime/types.ts';
import { gzipSync } from 'node:zlib';
import { GOAL_CONTINUE_INPUT } from '../packages/core/src/goals.ts';

after(closeConnection);
// These boundary steps are not yet verified on a real runtime, so their goals stay refused unless a verification run opts in.
process.env.PROPR_REMOTE_GOAL_VERIFY_AGENTS = 'claude,codex';

const roots: string[] = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
function dir(name: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `propr-claude-remote-${name}-`));
    roots.push(root);
    return root;
}

const SESSION = '7da76237-6c4a-4c29-8618-1337c1da1fc7';
const OTHER_SESSION = '0b1c2d3e-4f50-4617-8899-aabbccddeeff';
const TRANSCRIPT = `${SESSION}.jsonl`;
const COMMAND = '/goal Add subtract(a, b) to math.js';
const CONDITION = 'Add subtract(a, b) to math.js';
const CHECKPOINT = '{"checkpointReady":true,"message":"feat(math): add subtract","include":["math.js"]}';

const config = (runtime: string) => ({
    id: 'claude-1', alias: 'claude', type: 'claude', runtime, dockerImage: 'propr/claude:test', configPath: dir('config'), envVars: {},
}) as unknown as AgentConfig;

const line = (value: unknown) => JSON.stringify(value);
/** Transcript records as Claude writes them: the user message, and the native goal's `goal_status` attachments. */
const userRecord = (text: string) => line({ type: 'user', message: { role: 'user', content: text } });
const goalSet = () => line({ type: 'attachment', timestamp: '2026-12-11T10:00:00.000Z', attachment: { type: 'goal_status', sentinel: true, met: false, condition: CONDITION } });
const goalEvaluated = (met: boolean, reason = 'not yet') => line({ type: 'attachment', attachment: { type: 'goal_status', met, condition: CONDITION, reason } });

const init = () => line({ type: 'system', subtype: 'init', session_id: SESSION, model: 'claude-opus-5-5' });
const assistant = (text: string) => line({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text }] } });
const askOperator = (question: string) => line({
    type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'toolu_01', name: OPERATOR_QUESTION_MCP_TOOL, input: { question, options: ['Yes', 'No'] } }] },
});
/** Stands for the user records of the messages a step sent, saved as Claude saves them. */
const RECEIVED = '__received__';
const result = (text = 'done', isError = false) => line({ type: 'result', subtype: isError ? 'error_during_execution' : 'success', is_error: isError, result: text, usage: { input_tokens: 10, output_tokens: 2 } });

describe('Claude goal step run spec', () => {
    const params = (session?: RemoteGoalSessionStage) => ({
        worktreePath: '/tmp/worktree', githubToken: 'token', issueNumber: 7, executionMode: 'goal' as const,
        ...(session ? { remoteGoalSession: session, boundaryOperatorQuestions: true } : {}),
    });

    test('a remote step uses a per-run credential copy, carries only the goal transcript and resumes the session', () => {
        const store = dir('spec-store');
        fs.writeFileSync(path.join(store, TRANSCRIPT), `${userRecord('hi')}\n`);
        const stage = stageRemoteGoalSession(store, dir('spec-staging'), claudeGoalSessionLayout(SESSION));
        try {
            const spec = buildClaudeRunSpec(config('sprites'), 1000, { ...params(stage), resumeSessionId: SESSION });
            const binds = spec.mounts.filter((mount): mount is Extract<AgentRunMount, { type: 'bind' }> => mount.type === 'bind');
            const credential = binds.find(mount => mount.target === '/home/node/.claude')!;
            assert.equal(credential.credentialStore?.perRun, true, 'the configuration is not the run\'s Claude state');
            assert.ok(isRemoteCredentialStoreMount(credential));
            assert.ok(binds.some(mount => mount.target === REMOTE_GOAL_SESSION_DIR && mount.purpose === 'runtime-home' && !mount.readOnly));
            assert.ok(binds.some(mount => mount.target === REMOTE_GOAL_SESSION_SEED && mount.purpose === 'prompt' && mount.readOnly));
            for (const mount of binds.filter(item => [REMOTE_GOAL_SESSION_DIR, REMOTE_GOAL_SESSION_SEED, '/home/node/.claude'].includes(item.target))) {
                assert.equal(unsupportedRemoteRunMount(mount), undefined, `${mount.target} is provided remotely`);
            }
            assert.deepEqual(spec.args.slice(0, 6), ['/usr/bin/python3', '-I', '-c', GOAL_SESSION_CARRY_SCRIPT, REMOTE_GOAL_SESSION_DIR, REMOTE_GOAL_SESSION_SEED]);
            const carry = JSON.parse(spec.args[6].slice('--carry='.length));
            assert.deepEqual(carry, { root: CLAUDE_REMOTE_PROJECT_DIR, include: [TRANSCRIPT], interrupt: 'SIGINT' });
            const cli = spec.args.slice(7);
            assert.equal(cli[0], 'claude');
            assert.deepEqual(cli.slice(cli.indexOf('--resume'), cli.indexOf('--resume') + 2), ['--resume', SESSION]);
            assert.ok(cli.includes('--input-format'));
            // Questions run in boundary mode: no exchange directory, the call ends the step.
            const env = JSON.parse(cli[cli.indexOf('--mcp-config') + 1]).mcpServers.propr_operator.env as Record<string, string>;
            assert.equal(env.PROPR_OPERATOR_BOUNDARY, '1');
            assert.equal(env.PROPR_OPERATOR_EXCHANGE_DIR, undefined);
            assert.equal(spec.workspace.carryUncommitted, true);
        } finally {
            stage.cleanup();
        }
    });

    test('a first remote step creates the session under its assigned ID', () => {
        const stage = stageRemoteGoalSession(dir('spec-first'), dir('spec-staging'), claudeGoalSessionLayout(SESSION));
        try {
            const spec = buildClaudeRunSpec(config('fly-machines'), 1000, { ...params(stage), sessionId: SESSION });
            const cli = spec.args.slice(7);
            assert.deepEqual(cli.slice(cli.indexOf('--session-id'), cli.indexOf('--session-id') + 2), ['--session-id', SESSION]);
            assert.equal(stage.seedPath, undefined, 'nothing is uploaded before the session exists');
        } finally {
            stage.cleanup();
        }
    });

    test('a Docker goal keeps its live session: the configuration mount, no carry wrapper', () => {
        const spec = buildClaudeRunSpec(config('docker'), 1000, { ...params(), sessionId: SESSION });
        const credential = spec.mounts.find(mount => mount.type === 'bind' && mount.target === '/home/node/.claude') as Extract<AgentRunMount, { type: 'bind' }>;
        assert.equal(credential.credentialStore?.perRun, false);
        assert.equal(spec.args[0], 'claude');
        assert.ok(!spec.mounts.some(mount => mount.type === 'bind' && mount.target === REMOTE_GOAL_SESSION_DIR));
        assert.notEqual(spec.workspace.carryUncommitted, true);
    });

    test('a carried session is refused for a task run', () => {
        const stage = stageRemoteGoalSession(dir('spec-task'), dir('spec-staging'), claudeGoalSessionLayout(SESSION));
        try {
            assert.throws(() => buildClaudeRunSpec(config('sprites'), 1000, { ...params(stage), executionMode: 'task', sessionId: SESSION }), /needs a goal run/);
        } finally {
            stage.cleanup();
        }
    });
});

const python = spawnSync('python3', ['--version']).status === 0;

describe('Claude goal transcript carry', () => {
    test('only the goal transcript round-trips through a step; other sessions stay where they are', { skip: !python && 'python3 is not installed' }, () => {
        const store = prepareClaudeGoalSessionStore(dir('carry-config'));
        const transcript = [userRecord('Context'), goalSet(), assistant('Working'), goalEvaluated(false)].join('\n');
        fs.writeFileSync(path.join(store, TRANSCRIPT), `${transcript}\n`);
        fs.writeFileSync(path.join(store, `${OTHER_SESSION}.jsonl`), 'another goal\n');
        fs.mkdirSync(path.join(store, 'memory'));
        const stage = stageRemoteGoalSession(store, dir('carry-staging'), claudeGoalSessionLayout(SESSION));
        const seeded = parseGoalSessionArchive(fs.readFileSync(stage.seedPath!), undefined, claudeGoalSessionLayout(SESSION));
        assert.deepEqual(seeded.map(file => file.name), [TRANSCRIPT], 'other sessions are never uploaded');
        const runRoot = path.join(dir('carry-run'), 'projects', '-home-node-workspace');
        // The step resumes the transcript, appends to it, and Claude also writes an unrelated file.
        const command = goalSessionCarryCommand(['/bin/sh', '-c', [
            'set -e',
            `test -f "$1/${TRANSCRIPT}"`,
            `printf '%s\\n' '${goalEvaluated(true, 'met')}' >> "$1/${TRANSCRIPT}"`,
            `printf 'scratch' > "$1/${OTHER_SESSION}.jsonl"`,
        ].join('\n'), 'propr-test', runRoot], { ...claudeGoalSessionCarry(SESSION), root: runRoot });
        const run = spawnSync('python3', [...command.slice(1, 4), stage.outDir, stage.seedPath!, ...command.slice(6)], { encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
        const collected = stage.collect();
        stage.cleanup();
        assert.deepEqual(collected?.files, [TRANSCRIPT]);
        assert.deepEqual(collected?.changed, [TRANSCRIPT]);
        assert.match(fs.readFileSync(path.join(store, TRANSCRIPT), 'utf8'), /"met":true/);
        assert.equal(fs.readFileSync(path.join(store, `${OTHER_SESSION}.jsonl`), 'utf8'), 'another goal\n');
        assert.equal(fs.statSync(path.join(store, TRANSCRIPT)).mode & 0o777, 0o600);
    });

    test('a returned archive naming another session is refused before anything is written', () => {
        const store = prepareClaudeGoalSessionStore(dir('carry-refuse'));
        const stage = stageRemoteGoalSession(store, dir('carry-staging'), claudeGoalSessionLayout(SESSION));
        const archive = gzipSync(JSON.stringify({ version: 1, files: [[`${OTHER_SESSION}.jsonl`, Buffer.from('x').toString('base64')]] }));
        fs.writeFileSync(path.join(stage.outDir, `${GOAL_SESSION_PART_PREFIX}0`), archive);
        assert.throws(() => stage.collect(), /Invalid goal session file name/);
        stage.cleanup();
        assert.deepEqual(fs.readdirSync(store), []);
    });

    test('a transcript over the carry limit is refused with advice to continue on Docker', () => {
        const store = prepareClaudeGoalSessionStore(dir('carry-big'));
        // Incompressible content: random bytes, base64-encoded as a transcript line would be.
        fs.writeFileSync(path.join(store, TRANSCRIPT), Buffer.from(Array.from({ length: MAX_GOAL_SESSION_SEED_BYTES * 2 }, () => Math.floor(Math.random() * 256))).toString('base64'));
        assert.throws(() => stageRemoteGoalSession(store, dir('carry-staging'), claudeGoalSessionLayout(SESSION)), /Continue this goal on the Docker runtime/);
    });

    test('a session ID that is not a Claude UUID never names a carried file', () => {
        assert.throws(() => claudeGoalSessionLayout('../escape'), /Invalid Claude session ID/);
    });
});

// ---- The boundary protocol over scripted remote steps ----

interface Step {
    stdin: string;
    resume: boolean;
    interrupted: boolean;
    /** The model the step's run was launched with. */
    model?: string;
}

interface Script {
    lines: string[];
    waitForInterrupt?: boolean;
    finalLines?: string[];
    /** Transcript records the step appends (RECEIVED: a user record of each message sent); `none` returns no session. */
    appends?: string[] | 'none';
    stopBeforeStart?: boolean;
}

function fakeRemote(storeDir: string, scripts: Script[], runtime = 'fly-machines', model = 'claude-opus-5-5'): { launch: ClaudeRemoteGoalLaunch; steps: Step[] } {
    const steps: Step[] = [];
    const sessions = new Map<AgentRunSpec, RemoteGoalSessionStage>();
    const launch: ClaudeRemoteGoalLaunch = {
        step: {
            config: { runtime, type: 'claude' } as never, storeDir, layout: claudeGoalSessionLayout(SESSION), stagingRoot: dir('protocol-staging'),
            runOptions: { taskId: 'task-1', model },
            run: async (_config, spec, options, hooks = {}) => {
                const step = steps[steps.length - 1];
                step.stdin = options.stdinData ?? '';
                step.model = options.model;
                const script = scripts[steps.length - 1];
                const session = sessions.get(spec)!;
                const stdout = new PassThrough();
                const stderr = new PassThrough();
                let interrupted!: () => void;
                const interrupt = new Promise<void>(resolve => { interrupted = resolve; });
                hooks.onStart?.({ spec, stdout, stderr, interrupt: () => { step.interrupted = true; interrupted(); } } as never);
                if (script.stopBeforeStart) {
                    await interrupt;
                    stdout.end();
                    stderr.end();
                    throw new AgentRunInterruptedBeforeStartError(spec.name);
                }
                for (const text of script.lines) {
                    await new Promise(resolve => setTimeout(resolve, 5));
                    stdout.write(`${text}\n`);
                }
                if (script.waitForInterrupt) await interrupt;
                for (const text of script.finalLines ?? []) stdout.write(`${text}\n`);
                stdout.end();
                stderr.end();
                const appends = script.appends ?? [assistant(`step ${steps.length}`)];
                returnTranscript(session, appends === 'none' ? appends : appends.flatMap(record => record === RECEIVED
                    ? messages(step).map(text => userRecord(text))
                    : [record]));
                return {
                    stdout: '', stderr: '', exitCode: step.interrupted ? 130 : 0, messageTimestamps: new Map(), interrupted: step.interrupted,
                    computeUsage: { runtime, wallTimeMs: 1000, cpuSeconds: null, peakMemoryBytes: null, avgMemoryBytes: null, costUsd: 0.01, costSource: 'rate_table' },
                };
            },
        },
        buildRunSpec: ({ resume, session }) => {
            const spec = { name: `claude-${steps.length}` } as AgentRunSpec;
            steps.push({ stdin: '', resume, interrupted: false });
            sessions.set(spec, session);
            return spec;
        },
        sessionId: SESSION, transcriptPath: path.join(storeDir, TRANSCRIPT), model, timeoutMs: 60_000, questions: true, runtime,
    };
    return { launch, steps };
}

/** Writes the archive the in-run wrapper returns: the uploaded transcript with `appends` added. */
function returnTranscript(session: RemoteGoalSessionStage, appends: Script['appends']): void {
    if (appends === 'none') return;
    let transcript = '';
    if (session.seedPath) {
        transcript = parseGoalSessionArchive(fs.readFileSync(session.seedPath), undefined, claudeGoalSessionLayout(SESSION))[0]?.content.toString() ?? '';
    }
    transcript += appends!.map(record => `${record}\n`).join('');
    const archive = gzipSync(JSON.stringify({ version: 1, files: [[TRANSCRIPT, Buffer.from(transcript).toString('base64')]] }));
    fs.writeFileSync(path.join(session.outDir, `${GOAL_SESSION_PART_PREFIX}0`), archive);
}

interface Harness {
    control: GoalExecutionControl;
    snapshot: GoalControlSnapshot;
    delivered: string[];
    published: string[];
    blockers: GoalBlockerReport[];
    resolved: Array<[string, string]>;
    awaiting: number;
}

function harness(onPublish?: (state: Harness) => void): Harness {
    const state: Harness = {
        snapshot: { desiredState: 'running', requestedModel: 'claude-opus-5-5', pendingInputs: [], controlGeneration: 1 },
        delivered: [], published: [], blockers: [], resolved: [], awaiting: 0, control: undefined as never,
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
        publishCheckpoint: async request => { state.published.push(request.commitMessage); onPublish?.(state); return { accepted: true, commitSha: 'abc1234' }; },
        rejectCheckpoint: async () => undefined,
        appendOutput: async () => undefined,
        reportBlocker: async report => { state.blockers.push(report); return 4; },
        resolveBlocker: async (key, resolution) => { state.resolved.push([key, resolution]); },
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

function goalOptions(state: Harness, overrides: Partial<AgentTaskOptions> = {}): AgentTaskOptions {
    return {
        worktreePath: '/tmp/worktree', issueRef: { number: 0, repoOwner: 'acme', repoName: 'repo' }, goalId: 'goal-1',
        prompt: COMMAND, githubToken: 'token', executionMode: 'goal', nativeGoalObjective: COMMAND, goalControl: state.control,
        ...overrides,
    };
}

/** The user messages a step wrote to Claude's stdin. */
const messages = (step: Step) => step.stdin.trim().split('\n').map(text => (JSON.parse(text) as { message: { content: string } }).message.content);

describe('Claude goal protocol on a remote runtime', () => {
    test('a fresh goal sends its context and /goal in one step; a checkpoint ends the step and the next resumes the same session', async () => {
        const store = dir('protocol-store');
        const state = harness();
        state.snapshot.pendingInputs.push({ id: 'context-1', message: 'Deliver as a draft PR.', sequence: 1 });
        const { launch, steps } = fakeRemote(store, [
            { lines: [init(), assistant(`Implemented subtract.\n${CHECKPOINT}`)], waitForInterrupt: true,
                appends: [RECEIVED, goalSet(), assistant(CHECKPOINT), goalEvaluated(false)] },
            { lines: [init(), assistant('Done.'), result('Done.')], appends: [goalEvaluated(true, 'subtract works')] },
        ]);
        const response = await executeClaudeRemoteGoal(goalOptions(state, { initialControlInputId: 'context-1', initialControlInputMessage: 'Deliver as a draft PR.' }), launch);
        assert.equal(response.success, true, response.error);
        assert.equal(steps.length, 2);
        assert.equal(steps[0].resume, false, 'the first step creates the session');
        assert.equal(steps[0].interrupted, true, 'the checkpoint ends the step');
        const first = messages(steps[0]);
        assert.equal(first.length, 2);
        assert.match(first[0], /Deliver as a draft PR\./);
        assert.match(first[0], /ask_operator/);
        assert.equal(first[1], COMMAND);
        assert.equal(steps[1].resume, true, 'the next step resumes the same session');
        assert.deepEqual(messages(steps[1]), ['ProPR accepted and published your checkpoint as commit abc1234. Continue working toward the goal.']);
        assert.deepEqual(state.published, ['feat(math): add subtract']);
        assert.deepEqual(state.delivered, ['context-1'], 'the input is settled once its session is saved');
        assert.equal(response.sessionId, SESSION);
        assert.equal(response.computeUsage?.costUsd, 0.02, 'both steps are billed');
    });

    // A fresh goal's stdin holds two messages: the launch context, then `/goal`.
    // `claude -p` answers the context with a turn of its own and a `result`;
    // that earlier result must not make the `/goal` turn uninterruptible.
    const contextTurn = () => [init(), assistant('Acknowledged — ready for the goal.'), result('Acknowledged — ready for the goal.'), init()];
    const freshAppends = (...records: string[]) => [RECEIVED, goalSet(), ...records, goalEvaluated(false)];

    test('a fresh goal\'s context turn result does not stop its /goal turn from ending at a checkpoint', async () => {
        const store = dir('protocol-two-message-checkpoint');
        const state = harness();
        const { launch, steps } = fakeRemote(store, [
            { lines: [...contextTurn(), assistant(`Milestone 1 done.\n${CHECKPOINT}`)], waitForInterrupt: true, appends: freshAppends(assistant(CHECKPOINT)) },
            { lines: [init(), result('Done.')], appends: [goalEvaluated(true, 'met')] },
        ]);
        const response = await executeClaudeRemoteGoal(goalOptions(state), launch);
        assert.equal(response.success, true, response.error);
        const first = messages(steps[0]);
        assert.equal(first.length, 2, 'context and /goal are separate messages');
        assert.match(first[0], /ask_operator/, 'a fresh goal with no launch texts still gets the question policy');
        assert.equal(first[1], COMMAND);
        assert.equal(steps[0].interrupted, true, 'the checkpoint ends the /goal turn');
        assert.deepEqual(state.published, ['feat(math): add subtract']);
        assert.match(messages(steps[1])[0], /published your checkpoint as commit abc1234/);
    });

    test('a fresh goal\'s context turn result does not stop a question from ending the step and pausing the goal', async () => {
        const store = dir('protocol-two-message-question');
        const state = harness();
        const { launch, steps } = fakeRemote(store, [
            { lines: [...contextTurn(), assistant('Milestone 1 done.'), askOperator('Wait for the acknowledgement?')], waitForInterrupt: true,
                appends: freshAppends(assistant('asking')) },
        ]);
        const response = await executeClaudeRemoteGoal(goalOptions(state), launch);
        assert.equal(response.success, false);
        assert.equal(steps.length, 1);
        assert.equal(steps[0].interrupted, true, 'the question ends the step instead of waiting in boundary mode');
        assert.equal(state.awaiting, 1, 'the goal pauses with the question under Needs you');
        assert.equal(state.blockers[0]?.summary, 'Wait for the acknowledgement?');
    });

    test('a fresh goal\'s context turn result does not stop a pause or cancel from ending the step', async () => {
        for (const desiredState of ['paused', 'cancelled'] as const) {
            const store = dir(`protocol-two-message-${desiredState}`);
            const state = harness();
            const { launch, steps } = fakeRemote(store, [
                { lines: [...contextTurn(), assistant('Working on milestone 1.')], waitForInterrupt: true, appends: freshAppends(assistant('stopped')) },
            ]);
            setTimeout(() => { state.snapshot.desiredState = desiredState; }, 80);
            const response = await executeClaudeRemoteGoal(goalOptions(state), launch);
            assert.equal(response.success, false);
            assert.equal(steps.length, 1);
            assert.equal(steps[0].interrupted, true, `${desiredState} ends the /goal turn`);
        }
    });

    test('a correction ends the running step and the next step resumes the same session with it', async () => {
        const store = dir('protocol-correction');
        fs.writeFileSync(path.join(store, TRANSCRIPT), `${goalSet()}\n`);
        const state = harness();
        const { launch, steps } = fakeRemote(store, [
            { lines: [init(), assistant('Working on subtract.')], waitForInterrupt: true, appends: [assistant('Working'), goalEvaluated(false)] },
            { lines: [init(), result('ok')], appends: [RECEIVED, goalEvaluated(true, 'met')] },
        ]);
        setTimeout(() => state.snapshot.pendingInputs.push({ id: 'input-1', message: 'Also handle negatives.', sequence: 2 }), 60);
        const response = await executeClaudeRemoteGoal(goalOptions(state, { resumeSessionId: SESSION }), launch);
        assert.equal(response.success, true, response.error);
        assert.equal(steps[0].resume, true);
        assert.deepEqual(messages(steps[0]), [GOAL_CONTINUE_INPUT]);
        assert.equal(steps[0].interrupted, true);
        assert.equal(steps[1].resume, true);
        assert.deepEqual(messages(steps[1]), ['Also handle negatives.']);
        assert.deepEqual(state.delivered, ['input-1']);
    });

    test('a model change ends the running step; the next step resumes the same session with the new model', async () => {
        const store = dir('protocol-model');
        fs.writeFileSync(path.join(store, TRANSCRIPT), `${goalSet()}\n`);
        const state = harness();
        const first = fakeRemote(store, [
            { lines: [init(), assistant('Working on subtract.')], waitForInterrupt: true, appends: [assistant('Working'), goalEvaluated(false)] },
        ]);
        // The goal keeps running: only its requested model and control generation change.
        setTimeout(() => { state.snapshot = { ...state.snapshot, requestedModel: 'claude-sonnet-5-5', controlGeneration: 2 }; }, 60);
        const stopped = await executeClaudeRemoteGoal(goalOptions(state, { resumeSessionId: SESSION, model: 'claude-opus-5-5' }), first.launch);
        assert.equal(stopped.success, false);
        assert.equal(stopped.goalModelChanged, true, 'the worker queues the next attempt for the new model');
        assert.equal(stopped.sessionId, SESSION);
        assert.equal(first.steps.length, 1, 'no further step runs with the old model');
        assert.equal(first.steps[0].interrupted, true, 'the model change is a boundary');
        assert.equal(first.steps[0].model, 'claude-opus-5-5');

        // The next attempt runs with the goal's requested model and resumes the same session.
        const next = fakeRemote(store, [{ lines: [init(), result('ok')], appends: [goalEvaluated(true, 'met')] }], 'fly-machines', state.snapshot.requestedModel);
        const resumed = await executeClaudeRemoteGoal(goalOptions(state, {
            resumeSessionId: stopped.sessionId, model: state.snapshot.requestedModel,
        }), next.launch);
        assert.equal(resumed.success, true, resumed.error);
        assert.equal(resumed.goalModelChanged, undefined);
        assert.equal(next.steps[0].resume, true, 'the step resumes the saved session');
        assert.equal(next.steps[0].model, 'claude-sonnet-5-5');
        assert.equal(resumed.sessionId, SESSION);
    });

    test('an unacknowledged control generation ends the running step; the next step continues the same session', async () => {
        const store = dir('protocol-generation');
        fs.writeFileSync(path.join(store, TRANSCRIPT), `${goalSet()}\n`);
        const state = harness();
        const { launch, steps } = fakeRemote(store, [
            { lines: [init(), assistant('Working.')], waitForInterrupt: true, appends: [assistant('Working'), goalEvaluated(false)] },
            { lines: [init(), result('ok')], appends: [goalEvaluated(true, 'met')] },
        ]);
        setTimeout(() => { state.snapshot = { ...state.snapshot, controlGeneration: 2 }; }, 60);
        const response = await executeClaudeRemoteGoal(goalOptions(state, { resumeSessionId: SESSION, model: 'claude-opus-5-5' }), launch);
        assert.equal(response.success, true, response.error);
        assert.equal(steps[0].interrupted, true);
        assert.equal(steps.length, 2, 'the step after the boundary acknowledges the generation and runs to the end');
        assert.equal(steps[1].resume, true);
    });

    test('a question ends the step and pauses the goal with the question open; the answer resumes the same session', async () => {
        const store = dir('protocol-question');
        fs.writeFileSync(path.join(store, TRANSCRIPT), `${goalSet()}\n`);
        const state = harness();
        const asked = fakeRemote(store, [
            { lines: [init(), askOperator('Keep the old API?')], waitForInterrupt: true, appends: [assistant('asking'), goalEvaluated(false)] },
        ]);
        const response = await executeClaudeRemoteGoal(goalOptions(state, { resumeSessionId: SESSION }), asked.launch);
        assert.equal(response.success, false);
        assert.equal(asked.steps.length, 1, 'no further step holds a Sprite or Machine while the goal waits');
        assert.equal(asked.steps[0].interrupted, true);
        assert.equal(state.awaiting, 1, 'the goal pauses for the answer');
        assert.equal(state.blockers.length, 1);
        assert.equal(state.blockers[0].category, 'question');
        assert.equal(state.blockers[0].source, CLAUDE_BOUNDARY_QUESTION_SOURCE);
        assert.equal(state.blockers[0].summary, 'Keep the old API?');
        assert.deepEqual(state.blockers[0].questions?.[0].options, ['Yes', 'No']);
        assert.ok(state.blockers[0].responseActions.includes('send_input'));

        // The operator answers; the next attempt resumes the same session with the answer.
        state.snapshot = { ...state.snapshot, desiredState: 'running', pendingInputs: [{ id: 'answer-1', message: 'Yes, keep it.', sequence: 5 }] };
        const answered = fakeRemote(store, [{ lines: [init(), result('ok')], appends: [RECEIVED, goalEvaluated(true, 'met')] }]);
        const resumed = await executeClaudeRemoteGoal(goalOptions(state, {
            resumeSessionId: SESSION, initialControlInputId: 'answer-1', initialControlInputMessage: 'Yes, keep it.',
        }), answered.launch);
        assert.equal(resumed.success, true, resumed.error);
        assert.equal(answered.steps[0].resume, true);
        assert.deepEqual(messages(answered.steps[0]), ['Yes, keep it.']);
        assert.deepEqual(state.delivered, ['answer-1']);
    });

    test('an answer queued between the read and the pause keeps the goal running and the next step delivers it', async () => {
        const store = dir('protocol-question-race');
        fs.writeFileSync(path.join(store, TRANSCRIPT), `${goalSet()}\n`);
        const state = harness();
        const pause = state.control.awaitOperator!;
        // The answer lands after the protocol's own read, just before the pause.
        state.control.awaitOperator = async boundary => {
            state.snapshot.pendingInputs.push({ id: 'answer-1', message: 'Yes, keep it.', sequence: boundary + 1 });
            return pause(boundary);
        };
        const { launch, steps } = fakeRemote(store, [
            { lines: [init(), askOperator('Keep the old API?')], waitForInterrupt: true, appends: [assistant('asking'), goalEvaluated(false)] },
            { lines: [init(), result('ok')], appends: [RECEIVED, goalEvaluated(true, 'met')] },
        ]);
        const response = await executeClaudeRemoteGoal(goalOptions(state, { resumeSessionId: SESSION }), launch);
        assert.equal(response.success, true, response.error);
        assert.equal(state.awaiting, 0, 'the goal never paused');
        assert.equal(state.snapshot.desiredState, 'running');
        assert.deepEqual(state.resolved.map(([, resolution]) => resolution), ['answered']);
        assert.deepEqual(messages(steps[1]), ['Yes, keep it.']);
        assert.deepEqual(state.delivered, ['answer-1']);
    });

    test('Continue does not consume an old completion or discard input when Claude fails before rearming', async () => {
        const store = dir('protocol-continue');
        fs.writeFileSync(path.join(store, TRANSCRIPT), [goalSet(), goalEvaluated(true, 'previously met'), ''].join('\n'));
        const state = harness();
        state.snapshot.pendingInputs.push({ id: 'continued', message: 'Also handle negatives.', sequence: 4 });
        const rejected: string[] = [];
        state.control.markInputUndeliverable = async id => { rejected.push(id); };
        let rearmed = 0;
        const options = goalOptions(state, {
            resumeSessionId: SESSION, continueTerminalGoal: true, onGoalRearmed: async () => { rearmed++; },
        });
        const failed = fakeRemote(store, [
            { lines: [init(), result('API Error: invalid account', true)], appends: [assistant('API Error: invalid account')] },
        ]);
        const response = await executeClaudeRemoteGoal(options, failed.launch);
        assert.equal(response.success, false);
        assert.match(response.error ?? '', /invalid account/);
        assert.deepEqual(response.goalAttemptedInputIds, ['continued']);
        assert.equal(rearmed, 0);
        assert.deepEqual(rejected, []);
        assert.deepEqual(state.delivered, []);
        assert.deepEqual(state.snapshot.pendingInputs.map(input => input.id), ['continued']);

        const resumed = fakeRemote(store, [
            { lines: [init(), result('ok')], appends: [goalSet(), RECEIVED, goalEvaluated(true, 'new work finished')] },
        ]);
        const completed = await executeClaudeRemoteGoal(options, resumed.launch);
        assert.equal(completed.success, true, completed.error);
        assert.equal(rearmed, 1);
        assert.deepEqual(state.delivered, ['continued']);
    });

    test('a correction before Claude saves a checkpoint acknowledgement retries it once in the same attempt', async () => {
        const state = harness();
        const held: Array<string | null> = [];
        state.control.holdCheckpointFeedback = async feedback => { held.push(feedback); };
        const { launch, steps } = fakeRemote(dir('protocol-retry-ack'), [
            { lines: [init(), assistant(CHECKPOINT)], waitForInterrupt: true, appends: [RECEIVED, goalSet(), assistant(CHECKPOINT), goalEvaluated(false)] },
            { lines: [init()], waitForInterrupt: true, appends: [assistant('interrupted'), goalEvaluated(false)] },
            { lines: [init()], waitForInterrupt: true, appends: [RECEIVED, goalEvaluated(false)] },
            { lines: [init(), result('done')], appends: [RECEIVED, goalEvaluated(true)] },
        ]);
        // Only the second interrupted step saves the user message in the transcript.
        state.control.setActiveTurn = async turn => {
            if (turn && steps.length === 2) state.snapshot.pendingInputs.push({ id: 'one', message: 'Handle negatives.', sequence: 1 });
            if (turn && steps.length === 3) state.snapshot.pendingInputs.push({ id: 'two', message: 'Test zero.', sequence: 2 });
        };
        const response = await executeClaudeRemoteGoal(goalOptions(state), launch);
        assert.equal(response.success, true, response.error);
        assert.deepEqual(steps.map(step => step.interrupted), [true, true, true, false]);
        const ack = 'ProPR accepted and published your checkpoint as commit abc1234. Continue working toward the goal.';
        assert.deepEqual(messages(steps[1]), [ack]);
        assert.deepEqual(messages(steps[2]), [ack + '\n\nHandle negatives.']);
        assert.deepEqual(messages(steps[3]), ['Test zero.']);
        assert.deepEqual(state.delivered, ['one', 'two']);
        assert.deepEqual(held, [ack, null]);
    });

    test('a boundary before Claude re-arms a continued goal preserves its held acknowledgement', async () => {
        const store = dir('protocol-rearm-ack');
        fs.writeFileSync(path.join(store, TRANSCRIPT), [goalSet(), goalEvaluated(true), ''].join('\n'));
        const state = harness();
        const { launch, steps } = fakeRemote(store, [
            { lines: [init()], waitForInterrupt: true, appends: [assistant('stopped before /goal')] },
            { lines: [init(), result('done')], appends: [goalSet(), RECEIVED, goalEvaluated(true)] },
        ]);
        state.control.setActiveTurn = async turn => {
            if (turn && steps.length === 1) state.snapshot.controlGeneration++;
        };
        const response = await executeClaudeRemoteGoal(goalOptions(state, {
            resumeSessionId: SESSION, continueTerminalGoal: true, initialGoalFeedback: 'Acknowledged checkpoint.',
        }), launch);
        assert.equal(response.success, true, response.error);
        assert.equal(steps[0].interrupted, true);
        assert.deepEqual(messages(steps[1]), [COMMAND, 'Acknowledged checkpoint.']);
    });

    test('a correction stays pending when the saved transcript does not hold it, and the next step sends it again', async () => {
        const store = dir('protocol-unreceived');
        fs.writeFileSync(path.join(store, TRANSCRIPT), `${goalSet()}\n`);
        const state = harness();
        state.snapshot.pendingInputs.push({ id: 'input-1', message: 'Also handle negatives.', sequence: 1 });
        const { launch, steps } = fakeRemote(store, [
            // A provider error: the transcript changed, but only with an assistant record.
            { lines: [init(), result('API Error: overloaded', true)], appends: [assistant('API Error: overloaded')] },
        ]);
        const response = await executeClaudeRemoteGoal(goalOptions(state, {
            resumeSessionId: SESSION, initialControlInputId: 'input-1', initialControlInputMessage: 'Also handle negatives.',
        }), launch);
        assert.equal(response.success, false);
        assert.equal(steps.length, 1);
        assert.deepEqual(response.goalAttemptedInputIds, ['input-1']);
        assert.deepEqual(state.delivered, [], 'Continue replays the correction');
        assert.deepEqual(state.snapshot.pendingInputs.map(input => input.id), ['input-1']);

        // An interrupted step that saved no user record re-sends the input in the next step.
        const retried = harness();
        retried.snapshot.pendingInputs.push({ id: 'input-2', message: 'Use BigInt.', sequence: 2 });
        const next = fakeRemote(store, [
            { lines: [init(), assistant(`Done.\n${CHECKPOINT}`)], waitForInterrupt: true, appends: [assistant('partial'), goalEvaluated(false)] },
            { lines: [init(), result('ok')], appends: [RECEIVED, goalEvaluated(true, 'met')] },
        ]);
        const resumed = await executeClaudeRemoteGoal(goalOptions(retried, {
            resumeSessionId: SESSION, initialControlInputId: 'input-2', initialControlInputMessage: 'Use BigInt.',
        }), next.launch);
        assert.equal(resumed.success, true, resumed.error);
        assert.match(messages(next.steps[1])[0], /Use BigInt\./, 'the unreceived input is sent again');
        assert.deepEqual(retried.delivered, ['input-2']);
    });

    test('pause and cancel end the step at once; the session is kept for a resume', async () => {
        for (const desiredState of ['paused', 'cancelled'] as const) {
            const store = dir(`protocol-${desiredState}`);
            fs.writeFileSync(path.join(store, TRANSCRIPT), `${goalSet()}\n`);
            const state = harness();
            const { launch, steps } = fakeRemote(store, [
                { lines: [init(), assistant('Working.')], waitForInterrupt: true, appends: [assistant('stopped'), goalEvaluated(false)] },
            ]);
            setTimeout(() => { state.snapshot.desiredState = desiredState; }, 60);
            const response = await executeClaudeRemoteGoal(goalOptions(state, { resumeSessionId: SESSION }), launch);
            assert.equal(response.success, false);
            assert.equal(steps.length, 1);
            assert.equal(steps[0].interrupted, true);
            assert.match(fs.readFileSync(path.join(store, TRANSCRIPT), 'utf8'), /stopped/, 'the step\'s transcript is saved');
            assert.equal(response.goalSessionUnusable, undefined);
        }
    });

    test('a pause while the step is prepared stops it before Claude starts: nothing was delivered', async () => {
        const store = dir('protocol-not-started');
        fs.writeFileSync(path.join(store, TRANSCRIPT), `${goalSet()}\n`);
        const state = harness();
        state.snapshot.pendingInputs.push({ id: 'input-1', message: 'Fix it.', sequence: 1 });
        const { launch } = fakeRemote(store, [{ lines: [], stopBeforeStart: true }]);
        setTimeout(() => { state.snapshot.desiredState = 'paused'; }, 30);
        const response = await executeClaudeRemoteGoal(goalOptions(state, { resumeSessionId: SESSION, initialControlInputId: 'input-1', initialControlInputMessage: 'Fix it.' }), launch);
        assert.equal(response.goalStepNotStarted, true);
        assert.deepEqual(state.delivered, [], 'the input stays pending');
    });

    test('a step that returns no transcript fails the goal instead of resuming older state', async () => {
        const store = dir('protocol-missing');
        fs.writeFileSync(path.join(store, TRANSCRIPT), `${goalSet()}\n`);
        const state = harness();
        state.snapshot.pendingInputs.push({ id: 'input-1', message: 'Fix it.', sequence: 1 });
        const { launch } = fakeRemote(store, [{ lines: [init(), result('ok')], appends: 'none' }]);
        const response = await executeClaudeRemoteGoal(goalOptions(state, { resumeSessionId: SESSION, initialControlInputId: 'input-1', initialControlInputMessage: 'Fix it.' }), launch);
        assert.equal(response.success, false);
        assert.equal(response.goalSessionUnusable, true);
        assert.match(response.error ?? '', /did not return its Claude Code session/);
        assert.deepEqual(state.delivered, [], 'the input stays pending for a manual Continue');
    });

    test('a step whose transcript came back unchanged fails the goal', async () => {
        const store = dir('protocol-unchanged');
        fs.writeFileSync(path.join(store, TRANSCRIPT), `${goalSet()}\n`);
        const state = harness();
        const { launch } = fakeRemote(store, [{ lines: [init(), result('ok')], appends: [] }]);
        const response = await executeClaudeRemoteGoal(goalOptions(state, { resumeSessionId: SESSION }), launch);
        assert.equal(response.goalSessionUnusable, true);
        assert.match(response.error ?? '', /recorded nothing in the transcript/);
    });
});

describe('ask_operator in boundary mode', () => {
    test('a question call waits without an exchange directory until the step ends it', async () => {
        const server = JSON.parse(buildBoundaryOperatorQuestionMcpConfig()).mcpServers.propr_operator as { command: string; args: string[]; env: Record<string, string> };
        assert.match(server.env.PROPR_OPERATOR_TOOL_DESCRIPTION, /ends the current goal step/);
        const child = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', chunk => { stderr += chunk.toString(); });
        const responses = new Map<number, Record<string, unknown>>();
        readline.createInterface({ input: child.stdout }).on('line', text => {
            const message = JSON.parse(text) as { id: number };
            responses.set(message.id, message);
        });
        const send = (value: unknown) => child.stdin.write(`${JSON.stringify(value)}\n`);
        const wait = async (id: number, ms: number) => {
            const deadline = Date.now() + ms;
            while (!responses.has(id) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
            return responses.get(id);
        };
        try {
            send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
            assert.ok(await wait(1, 5000));
            send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ask_operator', arguments: { question: 'Keep the old API?' } } });
            assert.equal(await wait(2, 1200), undefined, 'the call blocks: the worker ends the step from the tool call');
            send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
            const cancelled = await wait(2, 3000) as { result: { content: Array<{ text: string }>; isError?: boolean } };
            assert.equal(cancelled.result.isError, true);
            assert.match(cancelled.result.content[0].text, /cancelled/);
            assert.doesNotMatch(stderr, /exchange directory/, 'no exchange directory is needed');
        } finally {
            child.kill();
        }
    });
});
