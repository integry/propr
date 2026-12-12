import { after, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

/**
 * A remote (Sprites / Fly Machines) Pi goal step reports its session, which
 * acknowledges the step's operator input, only after the step returned the
 * goal's session file, changed, and the worker saved it. The worker's store
 * still holds the previous step's file, so its existence is no evidence.
 */

const sessionsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-pi-remote-goal-report-'));
process.env.PI_GOAL_SESSIONS_PATH = sessionsRoot;

const FIXTURE = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/pi/pi-1.6.1-json-tool-task.jsonl'), 'utf8');
const FIXTURE_SESSION_ID = '01a21d71-9198-74eb-978e-565639986934';

const { REMOTE_GOAL_SESSION_DIR, GOAL_SESSION_PART_PREFIX } = await import('../packages/core/src/agents/runtime/goalSessionState.js');
type AgentRunSpec = import('../packages/core/src/agents/runtime/types.js').AgentRunSpec;

/** What the stand-in remote run returns as session state. */
let returned: 'appended' | 'none' | 'empty' | 'unchanged' | 'other-session' = 'appended';
let runs = 0;
/** The arguments of the last stand-in run, to see how Pi opened the goal's session. */
let lastArgs: string[] = [];
/** How the stand-in run ends: by itself, interrupted at a goal boundary after Pi started, or before it started. */
let outcome: 'ran' | 'interrupted' | 'not-started' = 'ran';
/** What Pi printed: everything, nothing (stopped during the clone or `.propr/setup.sh`), or all but its session line. */
let printed: 'all' | 'setup-only' | 'no-session-line' = 'all';
/** The remote runtime the stand-in reports; the goal logic must not depend on which one. */
let runtimeKind: 'sprites' | 'fly-machines' = 'sprites';

function archive(files: Array<[string, Buffer]>): Buffer {
    return gzipSync(JSON.stringify({ version: 1, files: files.map(([name, content]) => [name, content.toString('base64')]) }));
}

/** Stands in for the carry wrapper on a remote runtime: the seed is unpacked, Pi runs, the directory comes back as parts. */
async function fakeRemoteRun(spec: AgentRunSpec, options: { stdinData?: string }) {
    runs++;
    lastArgs = spec.args;
    if (outcome === 'not-started') {
        const { AgentRunInterruptedBeforeStartError } = await import('../packages/core/src/agents/runtime/remoteRunStop.js');
        // As the Fly runtime reports it when a Machine kept for recovery adds its location.
        throw new Error('stopped. Check for a workspace result', { cause: new AgentRunInterruptedBeforeStartError(spec.name) });
    }
    const binds = spec.mounts.filter(mount => mount.type === 'bind') as Array<{ source: string; target: string; purpose?: string }>;
    const outDir = binds.find(mount => mount.target === REMOTE_GOAL_SESSION_DIR)!.source;
    const seed = binds.find(mount => mount.purpose === 'prompt' && mount.target.endsWith('seed.gz'));
    const sessionArg = spec.args[spec.args.indexOf('--session') + 1];
    const sessionId = spec.args.includes('--session-id')
        ? spec.args[spec.args.indexOf('--session-id') + 1]
        : path.posix.basename(sessionArg).replace(/^.*_/, '').replace(/\.jsonl$/, '');
    const fileName = spec.args.includes('--session') ? path.posix.basename(sessionArg) : `2026-12-10T00-00-00-000Z_${sessionId}.jsonl`;
    const { parseGoalSessionArchive } = await import('../packages/core/src/agents/runtime/goalSessionState.js');
    const seeded = seed ? parseGoalSessionArchive(fs.readFileSync(seed.source)) : [];
    const previous = seeded.find(file => file.name === fileName)?.content ?? Buffer.from(`${JSON.stringify({ type: 'session', id: sessionId })}\n`);
    const files: Array<[string, Buffer]> = seeded.map(file => [file.name, file.content]);
    const recorded = Buffer.concat([previous, Buffer.from(`${JSON.stringify({ type: 'prompt', text: options.stdinData })}\n`)]);
    const without = files.filter(([name]) => name !== fileName);
    const payload = {
        appended: archive([...without, [fileName, recorded]]),
        unchanged: archive(files),
        empty: archive([]),
        'other-session': archive([...without, ['2026-12-10T00-00-00-000Z_other.jsonl', recorded]]),
        none: undefined,
    }[returned];
    if (payload) fs.writeFileSync(path.join(outDir, `${GOAL_SESSION_PART_PREFIX}0`), payload);
    const stdout = {
        all: FIXTURE.replaceAll(FIXTURE_SESSION_ID, sessionId),
        'setup-only': 'Cloning into \'/workspace\'...\nRunning .propr/setup.sh\n',
        'no-session-line': FIXTURE.replaceAll(FIXTURE_SESSION_ID, sessionId).split('\n').filter(line => !line.startsWith('{"type":"session"')).join('\n'),
    }[printed];
    if (outcome === 'interrupted') return { stdout, stderr: '', exitCode: 143, interrupted: true, timedOut: false, messageTimestamps: new Map() };
    return { stdout, stderr: '', exitCode: 0, timedOut: false, messageTimestamps: new Map() };
}

const realExecutor = await import('../packages/core/src/claude/docker/dockerExecutor.js');
await mock.module('../packages/core/src/claude/docker/dockerExecutor.js', { namedExports: {
    ...realExecutor,
    executeDockerCommand: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false }),
} });
const realRegistry = await import('../packages/core/src/agents/runtime/registry.js');
await mock.module('../packages/core/src/agents/runtime/registry.js', { namedExports: {
    ...realRegistry,
    assertNativeGoalRuntime: () => {},
    getAgentRuntime: () => ({ kind: runtimeKind, capabilities: { supportsBindMounts: false } }),
    runAgent: async (_config: unknown, spec: AgentRunSpec, options: { stdinData?: string }) => fakeRemoteRun(spec, options),
} });

const { PiAgent } = await import('../packages/core/src/agents/impl/PiAgent.js');
const { findPiGoalSessionFile, piGoalSessionDir } = await import('../packages/core/src/agents/impl/utils/piGoalSession.js');
const { closeConnection } = await import('../packages/core/src/db/connection.js');
type AgentTaskOptions = import('../packages/core/src/agents/types.js').AgentTaskOptions;

const MODEL = 'pi-openrouter/mistralai/mistral-medium-3-5';
const worktreePath = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-pi-remote-goal-worktree-'));
fs.mkdirSync(path.join(worktreePath, '.git'));

after(async () => {
    fs.rmSync(sessionsRoot, { recursive: true, force: true });
    fs.rmSync(worktreePath, { recursive: true, force: true });
    await closeConnection();
});

function createAgent() {
    const agent = new PiAgent({
        id: 'pi-test', type: 'pi', alias: 'pi-test', enabled: true, dockerImage: 'propr/agent:latest',
        configPath: '/nonexistent/propr-pi-test/agent', supportedModels: [MODEL], defaultModel: MODEL,
    });
    (agent as unknown as { persistTaskLog: () => Promise<void> }).persistTaskLog = async () => {};
    return agent;
}

function goalOptions(overrides: Partial<AgentTaskOptions>): AgentTaskOptions {
    return {
        worktreePath, issueRef: { repoOwner: 'integry', repoName: 'propr', number: 0 }, prompt: '/goal add subtract(a, b)',
        model: MODEL, githubToken: 'gh-token', repositoryAccess: 'none', taskId: 'goal-task-1', executionMode: 'goal',
        environment: { PROPR_EXECUTION_MODE: 'goal' }, ...overrides,
    } as AgentTaskOptions;
}

/** Runs a first remote step that returns its session, so the goal has a saved session to resume. */
async function startedGoal(goalId: string): Promise<{ sessionId: string; file: string; content: string }> {
    returned = 'appended';
    const saved: string[] = [];
    const first = await createAgent().executeTask(goalOptions({ goalId, onSessionId: id => { saved.push(id); } }));
    assert.equal(first.success, true, first.error);
    assert.equal(saved.length, 1);
    const file = findPiGoalSessionFile(piGoalSessionDir(goalId), saved[0])!;
    assert.ok(file);
    return { sessionId: saved[0], file, content: fs.readFileSync(path.join(piGoalSessionDir(goalId), file), 'utf8') };
}

describe('remote Pi goal session reporting', () => {
    beforeEach(() => { runs = 0; outcome = 'ran'; printed = 'all'; runtimeKind = 'sprites'; });

    test('a resumed step that returns its updated session reports it after saving it', async () => {
        const { sessionId, file } = await startedGoal('goal-remote-ok');
        const saved: string[] = [];
        returned = 'appended';
        const resumed = await createAgent().executeTask(goalOptions({
            goalId: 'goal-remote-ok', resumeSessionId: sessionId, prompt: 'Operator correction', onSessionId: id => { saved.push(id); },
        }));
        assert.equal(resumed.success, true, resumed.error);
        assert.deepEqual(saved, [sessionId]);
        assert.match(fs.readFileSync(path.join(piGoalSessionDir('goal-remote-ok'), file), 'utf8'), /Operator correction/);
    });

    for (const [kind, error] of [
        ['none', /did not return its Pi session state/],
        ['empty', /did not return the Pi session file/],
        ['other-session', /did not return the Pi session file/],
        ['unchanged', /did not record anything/],
    ] as const) {
        test(`a resumed step that returns ${kind === 'none' ? 'no' : kind} session state fails without reporting its session`, async () => {
            const goalId = `goal-remote-${kind}`;
            const { sessionId, file, content } = await startedGoal(goalId);
            const saved: string[] = [];
            returned = kind;
            const resumed = await createAgent().executeTask(goalOptions({
                goalId, resumeSessionId: sessionId, prompt: 'Operator correction', onSessionId: id => { saved.push(id); },
            }));
            assert.equal(runs, 2);
            assert.equal(resumed.success, false);
            assert.match(resumed.error ?? '', error);
            // The pending input is not acknowledged against the older saved conversation.
            assert.deepEqual(saved, []);
            assert.equal(fs.readFileSync(path.join(piGoalSessionDir(goalId), file), 'utf8'), content, 'the saved conversation is the previous step\'s');
        });
    }

    test('a first step that returns an empty archive reports no session', async () => {
        returned = 'empty';
        const saved: string[] = [];
        const result = await createAgent().executeTask(goalOptions({ goalId: 'goal-remote-first-empty', onSessionId: id => { saved.push(id); } }));
        assert.equal(result.success, false);
        assert.match(result.error ?? '', /did not return the Pi session file/);
        assert.deepEqual(saved, []);
    });

    test('a step interrupted for a pause, input or model change saves the session it returned and reports it for resume', async () => {
        const { sessionId, file } = await startedGoal('goal-remote-interrupted');
        const saved: string[] = [];
        returned = 'appended';
        outcome = 'interrupted';
        const interrupted = await createAgent().executeTask(goalOptions({
            goalId: 'goal-remote-interrupted', resumeSessionId: sessionId, prompt: 'Work interrupted by a pause', onSessionId: id => { saved.push(id); },
        }));
        assert.notEqual(interrupted.goalSessionUnusable, true);
        assert.notEqual(interrupted.goalStepNotStarted, true);
        // The goal resumes this exact session, which now holds the interrupted step's work.
        assert.deepEqual(saved, [sessionId]);
        assert.match(fs.readFileSync(path.join(piGoalSessionDir('goal-remote-interrupted'), file), 'utf8'), /Work interrupted by a pause/);

        outcome = 'ran';
        const resumed = await createAgent().executeTask(goalOptions({
            goalId: 'goal-remote-interrupted', resumeSessionId: sessionId, prompt: 'Operator correction', onSessionId: id => { saved.push(id); },
        }));
        assert.equal(resumed.success, true, resumed.error);
        const conversation = fs.readFileSync(path.join(piGoalSessionDir('goal-remote-interrupted'), file), 'utf8');
        assert.match(conversation, /Work interrupted by a pause[\s\S]*Operator correction/, 'the next step resumed the interrupted step\'s session');
    });

    test('a first step interrupted for a pause, input or model change saves its assigned session, and the next step resumes it', async () => {
        const goalId = 'goal-remote-first-interrupted';
        const saved: string[] = [];
        returned = 'appended';
        outcome = 'interrupted';
        const interrupted = await createAgent().executeTask(goalOptions({ goalId, prompt: '/goal Ship it', onSessionId: id => { saved.push(id); } }));
        // The step was started under a session ID ProPR assigned; no ID was saved while it ran.
        assert.ok(lastArgs.includes('--session-id'));
        const assigned = lastArgs[lastArgs.indexOf('--session-id') + 1];
        assert.notEqual(interrupted.goalSessionUnusable, true);
        assert.notEqual(interrupted.goalStepNotStarted, true);
        assert.deepEqual(saved, [assigned], 'the interrupted first step reports the assigned session once its state is saved');
        const file = findPiGoalSessionFile(piGoalSessionDir(goalId), assigned)!;
        assert.ok(file);

        outcome = 'ran';
        const resumed = await createAgent().executeTask(goalOptions({
            goalId, resumeSessionId: assigned, prompt: 'Add STRINGS_VERSION.', onSessionId: id => { saved.push(id); },
        }));
        assert.equal(resumed.success, true, resumed.error);
        assert.equal(lastArgs.includes('--session-id'), false, 'the next step does not start a new session');
        assert.equal(lastArgs[lastArgs.indexOf('--session') + 1], `${REMOTE_GOAL_SESSION_DIR}/${file}`);
        assert.deepEqual(saved, [assigned, assigned]);
        const conversation = fs.readFileSync(path.join(piGoalSessionDir(goalId), file), 'utf8');
        assert.match(conversation, /\/goal Ship it[\s\S]*Add STRINGS_VERSION/, 'the input continues the first step\'s conversation');
    });

    for (const kind of ['none', 'empty'] as const) {
        test(`a first step interrupted with ${kind === 'none' ? 'no' : 'an empty'} session state fails as unusable instead of starting over`, async () => {
            const saved: string[] = [];
            returned = kind;
            outcome = 'interrupted';
            const result = await createAgent().executeTask(goalOptions({ goalId: `goal-remote-first-lost-${kind}`, onSessionId: id => { saved.push(id); } }));
            assert.equal(result.success, false);
            assert.equal(result.goalSessionUnusable, true);
            assert.deepEqual(saved, [], 'no session is saved, so the goal cannot quietly start a new one');
        });
    }

    test('an interrupted step that returned no session state fails as unusable without reporting its session', async () => {
        const { sessionId, file, content } = await startedGoal('goal-remote-interrupted-lost');
        const saved: string[] = [];
        returned = 'none';
        outcome = 'interrupted';
        const result = await createAgent().executeTask(goalOptions({
            goalId: 'goal-remote-interrupted-lost', resumeSessionId: sessionId, prompt: 'Operator correction', onSessionId: id => { saved.push(id); },
        }));
        assert.equal(result.success, false);
        assert.equal(result.goalSessionUnusable, true);
        assert.match(result.error ?? '', /did not return its Pi session state/);
        assert.deepEqual(saved, []);
        assert.equal(fs.readFileSync(path.join(piGoalSessionDir('goal-remote-interrupted-lost'), file), 'utf8'), content);
    });

    test('a step stopped before Pi started is marked not started and leaves the session untouched', async () => {
        const { sessionId, file, content } = await startedGoal('goal-remote-not-started');
        const saved: string[] = [];
        outcome = 'not-started';
        const result = await createAgent().executeTask(goalOptions({
            goalId: 'goal-remote-not-started', resumeSessionId: sessionId, prompt: 'Operator correction', onSessionId: id => { saved.push(id); },
        }));
        assert.equal(result.success, false);
        assert.equal(result.goalStepNotStarted, true);
        assert.notEqual(result.goalSessionUnusable, true);
        assert.deepEqual(saved, []);
        assert.equal(fs.readFileSync(path.join(piGoalSessionDir('goal-remote-not-started'), file), 'utf8'), content);
    });
    for (const kind of ['sprites', 'fly-machines'] as const) {
        test(`${kind}: a first step stopped during the clone or setup pauses as not started, and the next step starts from the objective`, async () => {
            runtimeKind = kind;
            const goalId = `goal-remote-first-setup-stop-${kind}`;
            const saved: string[] = [];
            // The stop landed before the carry wrapper ran Pi: no session state, no Pi output.
            returned = 'none';
            printed = 'setup-only';
            outcome = 'interrupted';
            const stopped = await createAgent().executeTask(goalOptions({ goalId, prompt: '/goal Ship it', onSessionId: id => { saved.push(id); } }));
            assert.equal(stopped.success, false);
            assert.equal(stopped.goalStepNotStarted, true);
            assert.notEqual(stopped.goalSessionUnusable, true);
            assert.deepEqual(saved, [], 'no session is reported, so the input stays pending');
            assert.deepEqual(fs.existsSync(piGoalSessionDir(goalId)) ? fs.readdirSync(piGoalSessionDir(goalId)) : [], []);

            returned = 'appended';
            printed = 'all';
            outcome = 'ran';
            const next = await createAgent().executeTask(goalOptions({ goalId, prompt: '/goal Ship it', onSessionId: id => { saved.push(id); } }));
            assert.equal(next.success, true, next.error);
            assert.ok(lastArgs.includes('--session-id'), 'the next step starts the goal\'s session');
            assert.equal(saved.length, 1);
            assert.match(fs.readFileSync(path.join(piGoalSessionDir(goalId), findPiGoalSessionFile(piGoalSessionDir(goalId), saved[0])!), 'utf8'), /\/goal Ship it/);
        });

        for (const state of ['none', 'unchanged'] as const) {
            test(`${kind}: a later step stopped during the clone or setup (${state === 'none' ? 'no state' : 'state unchanged'}) pauses as not started and resumes the saved session`, async () => {
                runtimeKind = kind;
                const goalId = `goal-remote-later-setup-stop-${kind}-${state}`;
                const { sessionId, file, content } = await startedGoal(goalId);
                const saved: string[] = [];
                returned = state;
                printed = 'setup-only';
                outcome = 'interrupted';
                const stopped = await createAgent().executeTask(goalOptions({
                    goalId, resumeSessionId: sessionId, prompt: 'Add STRINGS_VERSION.', onSessionId: id => { saved.push(id); },
                }));
                assert.equal(stopped.goalStepNotStarted, true);
                assert.notEqual(stopped.goalSessionUnusable, true);
                assert.deepEqual(saved, [], 'the input is not acknowledged');
                assert.equal(fs.readFileSync(path.join(piGoalSessionDir(goalId), file), 'utf8'), content, 'the saved session is untouched');

                returned = 'appended';
                printed = 'all';
                outcome = 'ran';
                const resumed = await createAgent().executeTask(goalOptions({
                    goalId, resumeSessionId: sessionId, prompt: 'Add STRINGS_VERSION.', onSessionId: id => { saved.push(id); },
                }));
                assert.equal(resumed.success, true, resumed.error);
                assert.equal(lastArgs[lastArgs.indexOf('--session') + 1], `${REMOTE_GOAL_SESSION_DIR}/${file}`);
                assert.deepEqual(saved, [sessionId]);
                assert.match(fs.readFileSync(path.join(piGoalSessionDir(goalId), file), 'utf8'), /Add STRINGS_VERSION/);
            });
        }
    }

    test('an interrupted step whose Pi printed output but returned no session state still fails as unusable', async () => {
        const { sessionId } = await startedGoal('goal-remote-ran-then-lost');
        returned = 'unchanged';
        outcome = 'interrupted';
        const result = await createAgent().executeTask(goalOptions({ goalId: 'goal-remote-ran-then-lost', resumeSessionId: sessionId, prompt: 'Operator correction' }));
        assert.equal(result.goalSessionUnusable, true);
        assert.notEqual(result.goalStepNotStarted, true);
    });

    test('an interrupted first step with no session line in its output reports and resumes the assigned session', async () => {
        const goalId = 'goal-remote-first-truncated';
        const saved: string[] = [];
        returned = 'appended';
        printed = 'no-session-line';
        outcome = 'interrupted';
        const interrupted = await createAgent().executeTask(goalOptions({ goalId, prompt: '/goal Ship it', onSessionId: id => { saved.push(id); } }));
        const assigned = lastArgs[lastArgs.indexOf('--session-id') + 1];
        assert.ok(assigned);
        assert.equal(interrupted.sessionId, assigned, 'the result carries the assigned ID although stdout had none');
        assert.notEqual(interrupted.goalSessionUnusable, true);
        assert.deepEqual(saved, [assigned]);

        printed = 'all';
        outcome = 'ran';
        const resumed = await createAgent().executeTask(goalOptions({ goalId, resumeSessionId: assigned, prompt: 'Add STRINGS_VERSION.', onSessionId: id => { saved.push(id); } }));
        assert.equal(resumed.success, true, resumed.error);
        assert.equal(lastArgs.includes('--session-id'), false);
        assert.deepEqual(saved, [assigned, assigned]);
    });
});
