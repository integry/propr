import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { after, describe, test } from 'node:test';
import { closeConnection } from '../packages/core/src/db/connection.js';
import { runWithExecutionAbortSignal } from '../packages/core/src/claude/docker/dockerExecutionOwnership.ts';
import { AntigravityAgent } from '../packages/core/src/agents/impl/AntigravityAgent.ts';
import { executeAntigravityNativeGoal } from '../packages/core/src/agents/impl/antigravityNativeGoal.ts';
import { remoteAntigravityGoalLaunch } from '../packages/core/src/agents/impl/antigravityRemoteGoal.ts';
import { AgentRunInterruptedBeforeStartError } from '../packages/core/src/agents/runtime/remoteRunStop.ts';
import { ANTIGRAVITY_GOAL_COMPLETE_MARKER } from '../packages/core/src/agents/impl/antigravityGoalStream.ts';
import { GOAL_CONTINUE_INPUT } from '../packages/core/src/goals.ts';
import {
    ANTIGRAVITY_GOAL_STORE_CARRY, ANTIGRAVITY_GOAL_STORE_LAYOUT, ANTIGRAVITY_REMOTE_GOAL_STATE_DIR, ANTIGRAVITY_REMOTE_RUNTIME_HOME,
    AntigravityGoalStoreError, assertAntigravityGoalResumableOnDocker, prepareAntigravityGoalStore, removeAntigravityGoalStore,
} from '../packages/core/src/agents/impl/utils/antigravityGoalStore.ts';
import {
    GOAL_SESSION_CARRY_SCRIPT, GOAL_SESSION_PART_PREFIX, GoalSessionStateError, REMOTE_GOAL_SESSION_DIR, REMOTE_GOAL_SESSION_SEED,
    goalSessionCarryCommand, parseGoalSessionArchive, stageRemoteGoalSession, type RemoteGoalSessionStage,
} from '../packages/core/src/agents/runtime/goalSessionState.ts';
import { isRemoteCredentialStoreMount, unsupportedRemoteRunMount } from '../packages/core/src/agents/runtime/remoteRunMounts.ts';
import type { AgentConfig, AgentTaskOptions, GoalControlSnapshot, GoalExecutionControl } from '../packages/core/src/agents/types.ts';
import type { AgentRunMount, AgentRunSpec } from '../packages/core/src/agents/runtime/types.ts';
import type { AntigravityRemoteGoalLaunch } from '../packages/core/src/agents/impl/antigravityRemoteGoal.ts';

after(closeConnection);

const roots: string[] = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
function dir(name: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `propr-agy-remote-${name}-`));
    roots.push(root);
    return root;
}
function write(file: string, content: string | Buffer): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}
/** Every regular file under `root` as relative path → content. */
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

const CONVERSATION = '6f0c7a52-1d2e-4c5b-9a8f-0e1d2c3b4a59';
/** The conversation's database, as the CLI keeps it. */
const CONVERSATION_DB = `antigravity-cli/conversations/${CONVERSATION}.db`;

/** A conversation store as the CLI leaves it: conversation databases with their journal, and a nested per-conversation directory. */
function realisticStore(root: string): void {
    write(path.join(root, CONVERSATION_DB), 'conversation database v1');
    write(path.join(root, 'antigravity-cli/conversations.db-wal'), 'journal v1');
    write(path.join(root, 'antigravity-cli/dbtrajectory.db'), 'trajectory v1');
    write(path.join(root, 'antigravity-cli/jetski_state.pbtxt'), 'state');
    write(path.join(root, `antigravity-cli/brain/${CONVERSATION}/task.md`), '- [ ] subtract');
    write(path.join(root, `antigravity-cli/brain/${CONVERSATION}/.system_generated/logs/transcript.jsonl`), '{"step":1}\n');
    write(path.join(root, 'config/projects/workspace.json'), '{"path":"/home/node/workspace"}');
}

/** A store whose archive is over the seed cap: incompressible, as screenshots and other binary artifacts are. */
function largeStore(root: string): void {
    write(path.join(root, CONVERSATION_DB), 'conversation');
    write(path.join(root, `antigravity-cli/brain/${CONVERSATION}/screenshot.png`), randomBytes(2 * 1024 * 1024));
}

const STORE_FILES = [
    'antigravity-cli/brain/6f0c7a52-1d2e-4c5b-9a8f-0e1d2c3b4a59/.system_generated/logs/transcript.jsonl',
    'antigravity-cli/brain/6f0c7a52-1d2e-4c5b-9a8f-0e1d2c3b4a59/task.md',
    'antigravity-cli/conversations.db-wal',
    CONVERSATION_DB,
    'antigravity-cli/dbtrajectory.db',
    'antigravity-cli/jetski_state.pbtxt',
    'config/projects/workspace.json',
];

function nestedArchive(files: Array<[string, string]>, version = 2): Buffer {
    return gzipSync(JSON.stringify({ version, files: files.map(([name, content]) => [name, Buffer.from(content).toString('base64')]) }));
}

function agent(configPath: string, runtime = 'fly-machines'): { buildRunSpec(params: Record<string, unknown>): AgentRunSpec } {
    const config: AgentConfig = {
        id: 'antigravity-remote', type: 'antigravity', alias: 'antigravity', enabled: true, dockerImage: 'propr/agent:latest',
        configPath, supportedModels: ['antigravity-gemini-4-carbon'], defaultModel: 'antigravity-gemini-4-carbon', runtime,
    };
    return new AntigravityAgent(config) as unknown as { buildRunSpec(params: Record<string, unknown>): AgentRunSpec };
}

const env = (spec: AgentRunSpec, name: string) => spec.env.find(variable => variable.name === name)?.value;
const binds = (spec: AgentRunSpec) => spec.mounts.filter((mount): mount is Extract<AgentRunMount, { type: 'bind' }> => mount.type === 'bind');

describe('Antigravity goal invocation run spec', () => {
    test('a remote invocation runs with disposable state, carries its conversation store and resumes the conversation', () => {
        const store = dir('spec-store');
        realisticStore(store);
        const stage = stageRemoteGoalSession(store, dir('spec-staging'), ANTIGRAVITY_GOAL_STORE_LAYOUT);
        try {
            const spec = agent(dir('spec-config')).buildRunSpec({
                worktreePath: '/tmp/worktree', githubToken: 'gh', gitMountArgs: [], modelName: 'antigravity-gemini-4-carbon', issueNumber: 7, taskId: 'task-1',
                executionMode: 'goal', resumeConversationId: CONVERSATION, nativeGoalLaunch: false, remoteGoalSession: stage,
            });
            const credential = binds(spec).find(mount => mount.purpose === 'credential')!;
            assert.equal(credential.target, '/home/node/.gemini-source');
            assert.equal(credential.credentialStore?.perRun, true);
            assert.ok(isRemoteCredentialStoreMount(credential), 'the credentials travel as a per-run copy');
            const home = binds(spec).find(mount => mount.target === REMOTE_GOAL_SESSION_DIR)!;
            assert.equal(home.source, stage.outDir);
            assert.equal(home.purpose, 'runtime-home');
            const seed = binds(spec).find(mount => mount.target === REMOTE_GOAL_SESSION_SEED)!;
            assert.equal(seed.source, stage.seedPath);
            assert.equal(seed.readOnly, true);
            for (const mount of [credential, home, seed]) assert.equal(unsupportedRemoteRunMount(mount), undefined);
            assert.equal(env(spec, 'PROPR_EPHEMERAL_STATE'), '1');
            assert.equal(env(spec, 'PROPR_ANTIGRAVITY_RUNTIME_HOME'), ANTIGRAVITY_REMOTE_RUNTIME_HOME);
            assert.equal(spec.workspace.carryUncommitted, true, 'earlier invocations\' uncommitted work travels into the clone');

            assert.deepEqual(spec.args.slice(0, 6), ['/usr/bin/python3', '-I', '-c', GOAL_SESSION_CARRY_SCRIPT, REMOTE_GOAL_SESSION_DIR, REMOTE_GOAL_SESSION_SEED]);
            assert.match(spec.args[6], /^--carry=/);
            assert.deepEqual(JSON.parse(spec.args[6].slice('--carry='.length)), {
                root: ANTIGRAVITY_REMOTE_GOAL_STATE_DIR, nested: true, exclude: [...ANTIGRAVITY_GOAL_STORE_LAYOUT.exclude!], interrupt: 'SIGINT',
            });
            const cli = spec.args.slice(7);
            assert.deepEqual(cli.slice(0, 2), ['/bin/bash', '-lc']);
            assert.match(cli[2], /exec agy --dangerously-skip-permissions "\$@"/);
            assert.deepEqual(cli.slice(cli.indexOf('--conversation'), cli.indexOf('--conversation') + 2), ['--conversation', CONVERSATION]);
            assert.ok(cli.includes('--disable-slash-commands'), 'a resumed invocation keeps slash commands off');
            assert.deepEqual(cli.slice(cli.indexOf('--output-format'), cli.indexOf('--output-format') + 2), ['--output-format', 'stream-json']);
            assert.ok(spec.repoSetup, 'the repository setup wrapper still runs first');
        } finally {
            stage.cleanup();
        }
    });

    test('a Docker goal keeps its persistent configuration mount and launches agy directly', () => {
        const spec = agent(dir('docker-config'), 'docker').buildRunSpec({
            worktreePath: '/tmp/worktree', githubToken: 'gh', gitMountArgs: [], issueNumber: 7, executionMode: 'goal', nativeGoalLaunch: true,
        });
        const credential = binds(spec).find(mount => mount.purpose === 'credential')!;
        assert.equal(credential.target, '/home/node/.gemini');
        assert.equal(credential.credentialStore?.perRun, false);
        assert.equal(env(spec, 'PROPR_EPHEMERAL_STATE'), undefined);
        assert.equal(env(spec, 'PROPR_ANTIGRAVITY_RUNTIME_HOME'), undefined);
        assert.equal(spec.workspace.carryUncommitted, undefined);
        assert.ok(!binds(spec).some(mount => mount.target === REMOTE_GOAL_SESSION_DIR || mount.target === REMOTE_GOAL_SESSION_SEED));
        assert.equal(spec.args[0], '/bin/bash');
    });

    test('a carried store is refused for anything but a goal invocation', () => {
        const stage = stageRemoteGoalSession(dir('task-store'), dir('task-staging'), ANTIGRAVITY_GOAL_STORE_LAYOUT);
        try {
            assert.throws(() => agent(dir('task-config')).buildRunSpec({
                worktreePath: '/tmp/worktree', githubToken: 'gh', gitMountArgs: [], issueNumber: 7, remoteGoalSession: stage,
            }), /needs a goal invocation/);
        } finally {
            stage.cleanup();
        }
    });
});

const python = spawnSync('python3', ['--version']).status === 0;

/** Runs the in-run wrapper locally, with `runRoot` standing in for the disposable `~/.gemini`. */
function runCarry(stage: RemoteGoalSessionStage, runRoot: string, script: string): ReturnType<typeof spawnSync> {
    const command = goalSessionCarryCommand(['/bin/sh', '-c', script, 'propr-test', runRoot], { ...ANTIGRAVITY_GOAL_STORE_CARRY, root: runRoot });
    return spawnSync('python3', [...command.slice(1, 4), stage.outDir, stage.seedPath ?? path.join(stage.outDir, 'missing-seed.gz'), ...command.slice(6)], { encoding: 'utf8' });
}

describe('Antigravity conversation store carry', () => {
    test('a nested store round-trips through an invocation and replaces the saved store exactly', { skip: !python && 'python3 is not installed' }, () => {
        const store = dir('carry-store');
        realisticStore(store);
        // Never carried: the credentials and settings, the run's MCP configuration, links and worker temporaries.
        write(path.join(store, 'antigravity-cli/antigravity-oauth-token'), 'oauth secret');
        write(path.join(store, 'config/mcp_config.json'), '{"token":"run secret"}');
        write(path.join(store, '.propr-1-2-leftover'), 'temporary');
        fs.symlinkSync('/etc/hostname', path.join(store, 'antigravity-cli/linked.db'));
        const stage = stageRemoteGoalSession(store, dir('carry-staging'), ANTIGRAVITY_GOAL_STORE_LAYOUT);
        const runRoot = path.join(dir('carry-run'), '.gemini');
        // The entrypoint has already copied the token and settings into the disposable home.
        write(path.join(runRoot, 'antigravity-cli/antigravity-oauth-token'), 'per-run token');
        write(path.join(runRoot, 'antigravity-cli/settings.json'), '{}');
        try {
            assert.deepEqual(parseGoalSessionArchive(fs.readFileSync(stage.seedPath!), undefined, ANTIGRAVITY_GOAL_STORE_LAYOUT).map(file => file.name), STORE_FILES);
            const result = runCarry(stage, runRoot, [
                'set -e',
                'cd "$1/antigravity-cli"',
                'test "$(cat brain/' + CONVERSATION + '/.system_generated/logs/transcript.jsonl)" = \'{"step":1}\'',
                `echo " v2" >> conversations/${CONVERSATION}.db`,
                'rm conversations.db-wal',
                'echo "{\\"step\\":2}" >> brain/' + CONVERSATION + '/.system_generated/logs/transcript.jsonl',
                'mkdir -p brain/' + CONVERSATION + '/scratch && echo notes > brain/' + CONVERSATION + '/scratch/notes.md',
                'echo refreshed > antigravity-oauth-token',
                'mkdir -p ../config && echo "{}" > ../config/mcp_config.json',
                'mkdir -p log && echo debug > log/cli.log',
            ].join('\n'));
            assert.equal(result.status, 0, String(result.stderr));
            const collected = stage.collect()!;
            assert.deepEqual(collected.changed.sort(), [
                `antigravity-cli/brain/${CONVERSATION}/.system_generated/logs/transcript.jsonl`,
                `antigravity-cli/brain/${CONVERSATION}/scratch/notes.md`,
                CONVERSATION_DB,
            ]);
            // The journal the invocation removed is gone from the store: an older step's file never survives beside newer state.
            assert.deepEqual(tree(store), {
                [`antigravity-cli/brain/${CONVERSATION}/.system_generated/logs/transcript.jsonl`]: '{"step":1}\n{"step":2}\n',
                [`antigravity-cli/brain/${CONVERSATION}/scratch/notes.md`]: 'notes\n',
                [`antigravity-cli/brain/${CONVERSATION}/task.md`]: '- [ ] subtract',
                [CONVERSATION_DB]: 'conversation database v1 v2\n',
                'antigravity-cli/dbtrajectory.db': 'trajectory v1',
                'antigravity-cli/jetski_state.pbtxt': 'state',
                'config/projects/workspace.json': '{"path":"/home/node/workspace"}',
            });
            assert.equal(fs.statSync(store).mode & 0o777, 0o700);
            assert.equal(fs.statSync(path.join(store, CONVERSATION_DB)).mode & 0o777, 0o600);
        } finally {
            stage.cleanup();
        }
    });

    test('the wrapper hands the first stop to agy as Ctrl+C and still returns the store', { skip: !python && 'python3 is not installed' }, () => {
        const stage = stageRemoteGoalSession(dir('signal-store'), dir('signal-staging'), ANTIGRAVITY_GOAL_STORE_LAYOUT);
        const runRoot = path.join(dir('signal-run'), '.gemini');
        try {
            const command = goalSessionCarryCommand(['/bin/sh', '-c', [
                `trap 'echo interrupted > "$1/${CONVERSATION_DB}"; exit 130' INT`,
                `mkdir -p "$1/antigravity-cli/conversations" && echo started > "$1/${CONVERSATION_DB}"`,
                'kill -TERM "$PPID"',
                'while :; do sleep 0.05; done',
            ].join('\n'), 'propr-test', runRoot], { ...ANTIGRAVITY_GOAL_STORE_CARRY, root: runRoot });
            const result = spawnSync('python3', [...command.slice(1, 4), stage.outDir, path.join(stage.outDir, 'missing-seed.gz'), ...command.slice(6)], { encoding: 'utf8', timeout: 10_000 });
            assert.equal(result.status, 130, String(result.stderr));
            assert.deepEqual(stage.collect(), { files: [CONVERSATION_DB], changed: [CONVERSATION_DB] });
        } finally {
            stage.cleanup();
        }
    });

    test('unpacking refuses to follow a link in the run\'s state directory', { skip: !python && 'python3 is not installed' }, () => {
        const store = dir('link-store');
        realisticStore(store);
        const stage = stageRemoteGoalSession(store, dir('link-staging'), ANTIGRAVITY_GOAL_STORE_LAYOUT);
        const outside = dir('link-outside');
        const runRoot = path.join(dir('link-run'), '.gemini');
        fs.mkdirSync(runRoot, { recursive: true });
        fs.symlinkSync(outside, path.join(runRoot, 'antigravity-cli'));
        try {
            const result = runCarry(stage, runRoot, 'echo ran > "$1/../ran"');
            assert.notEqual(result.status, 0);
            assert.deepEqual(fs.readdirSync(outside), [], 'nothing was written through the link');
            assert.equal(fs.existsSync(path.join(runRoot, '..', 'ran')), false, 'agy never started');
            assert.equal(stage.collect(), undefined, 'no state came back');
        } finally {
            stage.cleanup();
        }
    });

    test('nested archives refuse unsafe, excluded and clashing paths', () => {
        const parse = (files: Array<[string, string]>, version?: number) => parseGoalSessionArchive(nestedArchive(files, version), undefined, ANTIGRAVITY_GOAL_STORE_LAYOUT);
        assert.deepEqual(parse([['antigravity-cli/brain/c/.system_generated/logs/t.jsonl', 'x']]).map(file => file.name), ['antigravity-cli/brain/c/.system_generated/logs/t.jsonl']);
        for (const name of ['../escape', '/etc/passwd', 'a/../b', 'a/./b', 'a//b', '.', 'a/', 'a\\b', 'antigravity-cli/antigravity-oauth-token',
            'config/mcp_config.json', 'skills/x/SKILL.md', `${GOAL_SESSION_PART_PREFIX}0`, 'antigravity-cli/.propr-1-2-x', `${'a/'.repeat(16)}x`]) {
            assert.throws(() => parse([[name, 'x']]), GoalSessionStateError, name);
        }
        assert.throws(() => parse([['a', 'file'], ['a/b', 'nested']]), /Invalid goal session file name "a"/);
        assert.throws(() => parse([['a/b', 'x']], 1), /Invalid goal session archive/);
        // A flat (Pi) archive never accepts a nested path.
        assert.throws(() => parseGoalSessionArchive(nestedArchive([['dir/file.jsonl', 'x']], 1)), GoalSessionStateError);
    });

    test('a store over the carry limit says the conversation outgrew remote steps, without pointing at Docker', () => {
        const store = dir('large-store');
        largeStore(store);
        assert.throws(() => stageRemoteGoalSession(store, dir('large-staging'), ANTIGRAVITY_GOAL_STORE_LAYOUT), (error: Error) => {
            assert.ok(error instanceof GoalSessionStateError);
            assert.match(error.message, /compresses to .* over the 1\.5 MiB a remote goal step can carry\./);
            assert.match(error.message, /conversation has outgrown what remote goal steps can carry, so this goal can't continue on a remote runtime/);
            assert.doesNotMatch(error.message, /Docker/, 'Docker has no copy of a remote goal\'s conversation');
            return true;
        });
    });

    test('resuming needs the goal\'s saved store on this worker', async () => {
        const root = dir('stores');
        const first = prepareAntigravityGoalStore('goal-1', undefined, root);
        assert.equal(fs.statSync(first).mode & 0o777, 0o700);
        assert.throws(() => prepareAntigravityGoalStore('goal-1', CONVERSATION, root),
            (error: Error) => error instanceof AntigravityGoalStoreError
                && /is missing from the goal's conversation store on this worker .* continue this goal on the Docker runtime/.test(error.message));
        realisticStore(first);
        assert.equal(prepareAntigravityGoalStore('goal-1', CONVERSATION, root), first);
        assert.throws(() => prepareAntigravityGoalStore('../goal', undefined, root), /Invalid goal ID/);
        await removeAntigravityGoalStore('goal-1', root);
        assert.equal(fs.existsSync(first), false);
    });

    test('a conversation that exists only in a remote goal\'s store is refused on Docker', () => {
        const root = dir('docker-stores');
        // A Docker goal (or one whose remote invocations never saved anything) has no store to lose.
        assert.doesNotThrow(() => assertAntigravityGoalResumableOnDocker('goal-docker', CONVERSATION, root));
        prepareAntigravityGoalStore('goal-docker', undefined, root);
        assert.doesNotThrow(() => assertAntigravityGoalResumableOnDocker('goal-docker', CONVERSATION, root));

        realisticStore(path.join(root, 'goal-docker'));
        assert.throws(() => assertAntigravityGoalResumableOnDocker('goal-docker', CONVERSATION, root), (error: Error) => {
            assert.ok(error instanceof AntigravityGoalStoreError);
            assert.match(error.message, new RegExp(`conversation ${CONVERSATION} exists only in the goal's conversation store on this worker`));
            assert.match(error.message, /cannot be resumed on the Docker runtime/);
            assert.match(error.message, /continue this goal on the runtime it started on, or start a new goal/);
            return true;
        });
        // Starting a new conversation needs nothing from the store.
        assert.doesNotThrow(() => assertAntigravityGoalResumableOnDocker('goal-docker', undefined, root));
    });

    test('a remote Antigravity goal only dispatches to the selected runner, not to the full runner list', () => {
        const oldDir = process.env.ANTIGRAVITY_GOAL_SESSIONS_PATH;
        const oldToken = process.env.PROPR_SPRITES_TOKEN;
        process.env.ANTIGRAVITY_GOAL_SESSIONS_PATH = dir('ordered-runners');
        process.env.PROPR_SPRITES_TOKEN = 'fixture-token';
        try {
            const config = { id: 'agy', type: 'antigravity', alias: 'antigravity', enabled: true, runtime: ['sprites', 'docker'] } as AgentConfig;
            const launch = remoteAntigravityGoalLaunch(config, { goalId: 'goal-ordered', worktreePath: '/tmp/worktree' },
                () => assert.fail('no run spec is built'), { agentAlias: 'antigravity', timeout: 1000 });
            assert.equal(launch?.config.runtime, 'sprites');
            assert.deepEqual(config.runtime, ['sprites', 'docker']);
        } finally {
            if (oldDir === undefined) delete process.env.ANTIGRAVITY_GOAL_SESSIONS_PATH;
            else process.env.ANTIGRAVITY_GOAL_SESSIONS_PATH = oldDir;
            if (oldToken === undefined) delete process.env.PROPR_SPRITES_TOKEN;
            else process.env.PROPR_SPRITES_TOKEN = oldToken;
        }
    });

    test('switching a remote-started goal to Docker is refused before anything runs', () => {
        const root = dir('switch-stores');
        const previous = process.env.ANTIGRAVITY_GOAL_SESSIONS_PATH;
        process.env.ANTIGRAVITY_GOAL_SESSIONS_PATH = root;
        try {
            realisticStore(prepareAntigravityGoalStore('goal-switch', undefined, root));
            const docker = { id: 'agy', type: 'antigravity', alias: 'antigravity', enabled: true, runtime: 'docker' } as AgentConfig;
            const launch = (resumeConversationId?: string) => remoteAntigravityGoalLaunch(docker,
                { goalId: 'goal-switch', resumeConversationId, worktreePath: '/tmp/worktree', taskId: 'task-1' },
                () => assert.fail('no run spec is built'), { agentAlias: 'antigravity', timeout: 1000 });
            assert.throws(() => launch(CONVERSATION), AntigravityGoalStoreError);
            assert.equal(launch(), undefined, 'a new conversation still launches on Docker');
            assert.equal(remoteAntigravityGoalLaunch(docker, { goalId: 'goal-docker-only', resumeConversationId: CONVERSATION, worktreePath: '/tmp/worktree' },
                () => assert.fail('no run spec is built'), { agentAlias: 'antigravity', timeout: 1000 }), undefined, 'a Docker goal resumes on Docker');
        } finally {
            if (previous === undefined) delete process.env.ANTIGRAVITY_GOAL_SESSIONS_PATH;
            else process.env.ANTIGRAVITY_GOAL_SESSIONS_PATH = previous;
        }
    });
});

// ---- The goal protocol over remote invocations ----

const COMMAND = '/goal Add subtract(a, b) to math.js';
const CHECKPOINT = '{"checkpointReady":true,"message":"feat(math): add subtract","include":["math.js"]}';
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const init = () => line({ event: 'init', conversation_id: CONVERSATION, init: { model: 'gemini-4-carbon' } });
const step = (index: number, state: string, text?: string) => line({
    event: 'step_update', step_update: { step_index: index, state, step_type: 'agent_response', ...(text && { text_delta: text }), usage: { input_tokens: 5, output_tokens: 1 } },
});
const resultLine = (status: string, response: string) => line({ event: 'result', conversation_id: CONVERSATION, result: { status, response } });

interface Invocation {
    message: string;
    conversationId?: string;
    launch: boolean;
    interrupted: boolean;
}

/**
 * What a scripted remote invocation does: lines it prints, whether it then
 * waits for an interrupt, and the store it returns (none, or files written
 * over what it was given).
 */
interface Script {
    lines: string[];
    waitForInterrupt?: boolean;
    finalLines?: string[];
    returns?: 'none' | 'unchanged' | Record<string, string>;
    /**
     * Stopped while its Sprite or Machine is prepared (`rejected`: the runtime
     * never starts the command) or during the clone or setup (`returned`: the
     * run ends interrupted, having printed only `lines`, never an agy event).
     */
    stopBeforeAgy?: 'rejected' | 'returned';
}

function fakeRemote(storeDir: string, scripts: Script[], runtime = 'fly-machines'): { launch: AntigravityRemoteGoalLaunch; invocations: Invocation[] } {
    const invocations: Invocation[] = [];
    const sessions = new Map<AgentRunSpec, RemoteGoalSessionStage>();
    const launch: AntigravityRemoteGoalLaunch = {
        config: { runtime, type: 'antigravity' } as never, storeDir, stagingRoot: dir('protocol-staging'),
        runOptions: { taskId: 'task-1' },
        buildRunSpec: ({ conversationId, launch: isLaunch, session }) => {
            const spec = { name: `agy-${invocations.length}` } as AgentRunSpec;
            invocations.push({ message: '', conversationId, launch: isLaunch, interrupted: false });
            sessions.set(spec, session);
            return spec;
        },
        run: async (_config, spec, options, hooks = {}) => {
            const invocation = invocations[invocations.length - 1];
            invocation.message = options.stdinData ?? '';
            const script = scripts[invocations.length - 1];
            const session = sessions.get(spec)!;
            const stdout = new PassThrough();
            const stderr = new PassThrough();
            let interrupted!: () => void;
            const interrupt = new Promise<void>(resolve => { interrupted = resolve; });
            hooks.onStart?.({
                spec, stdout, stderr, interrupt: () => { invocation.interrupted = true; interrupted(); },
            } as never);
            for (const text of script.lines) {
                await new Promise(resolve => setTimeout(resolve, 5));
                stdout.write(text);
            }
            if (script.stopBeforeAgy) {
                await interrupt;
                stdout.end();
                stderr.end();
                if (script.stopBeforeAgy === 'rejected') throw new AgentRunInterruptedBeforeStartError(spec.name);
                if (script.returns) returnStore(session, script.returns);
                return { stdout: '', stderr: '', exitCode: 130, messageTimestamps: new Map(), interrupted: true };
            }
            if (script.waitForInterrupt) {
                await interrupt;
                stdout.write(resultLine('ERROR', ''));
            }
            for (const text of script.finalLines ?? []) stdout.write(text);
            stdout.end();
            stderr.end();
            returnStore(session, script.returns ?? { [CONVERSATION_DB]: `after invocation ${invocations.length}` });
            return { stdout: '', stderr: '', exitCode: invocation.interrupted ? 130 : 0, messageTimestamps: new Map(), interrupted: invocation.interrupted,
                computeUsage: { runtime: 'fly-machines', wallTimeMs: 1000, cpuSeconds: null, peakMemoryBytes: null, avgMemoryBytes: null, costUsd: 0.01, costSource: 'rate_table' } };
        },
    };
    return { launch, invocations };
}

/** Writes the archive the in-run wrapper would return: the uploaded store with `returns` written over it. */
function returnStore(session: RemoteGoalSessionStage, returns: Script['returns']): void {
    if (returns === 'none') return;
    const files = new Map<string, string>();
    if (session.seedPath) {
        for (const file of parseGoalSessionArchive(fs.readFileSync(session.seedPath), undefined, ANTIGRAVITY_GOAL_STORE_LAYOUT)) files.set(file.name, file.content.toString());
    }
    if (returns !== 'unchanged') for (const [name, content] of Object.entries(returns!)) files.set(name, content);
    fs.writeFileSync(path.join(session.outDir, `${GOAL_SESSION_PART_PREFIX}0`), nestedArchive([...files]));
}

interface Harness {
    control: GoalExecutionControl;
    snapshot: GoalControlSnapshot;
    delivered: string[];
    published: string[];
    sessions: string[];
}

function harness(onPublish?: (state: Harness) => void): Harness {
    const state: Harness = {
        snapshot: { desiredState: 'running', requestedModel: 'antigravity-gemini-4-carbon', pendingInputs: [], controlGeneration: 1 },
        delivered: [], published: [], sessions: [], control: undefined as never,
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
    };
    return state;
}

function goalOptions(state: Harness, overrides: Partial<AgentTaskOptions> = {}): AgentTaskOptions {
    return {
        worktreePath: '/tmp/worktree', issueRef: { number: 0, repoOwner: 'acme', repoName: 'repo' }, goalId: 'goal-1',
        prompt: COMMAND, githubToken: 'token', executionMode: 'goal', nativeGoalObjective: COMMAND, goalControl: state.control,
        onSessionId: sessionId => { state.sessions.push(sessionId); },
        ...overrides,
    };
}

const execute = (state: Harness, launch: AntigravityRemoteGoalLaunch, overrides: Partial<AgentTaskOptions> = {}, timeoutMs = 60_000) => executeAntigravityNativeGoal(goalOptions(state, overrides), {
    agentAlias: 'antigravity', runtime: (launch.config as { runtime: string }).runtime, remote: launch, model: 'unknown', timeoutMs,
    buildDockerArgs: () => { throw new Error('a remote goal never builds a Docker launch'); },
});

describe('Antigravity goal protocol on a remote runtime', () => {
    test('a checkpoint and a correction end the invocation, and the next one resumes the same conversation', async () => {
        const store = dir('protocol-store');
        const state = harness(current => {
            // The operator corrects the goal while the checkpoint is published.
            current.snapshot.pendingInputs.push({ id: 'input-1', message: 'Also handle negative numbers.', createdAt: '2026-12-11T00:00:00Z' });
        });
        const { launch, invocations } = fakeRemote(store, [
            { lines: [init(), step(0, 'RUNNING', 'Implemented subtract.\n'), step(0, 'DONE', CHECKPOINT)], waitForInterrupt: true,
                returns: { [CONVERSATION_DB]: 'checkpointed', [`antigravity-cli/brain/${CONVERSATION}/task.md`]: '- [x] subtract' } },
            { lines: [init(), step(0, 'DONE', `Handled negatives.\n${ANTIGRAVITY_GOAL_COMPLETE_MARKER}`)], finalLines: [resultLine('SUCCESS', `Handled negatives.\n${ANTIGRAVITY_GOAL_COMPLETE_MARKER}`)],
                returns: { [CONVERSATION_DB]: 'completed' } },
        ]);
        const result = await execute(state, launch);
        assert.equal(result.error, undefined);
        assert.equal(result.success, true);
        assert.equal(result.conversationId, CONVERSATION);
        assert.deepEqual(invocations.map(({ conversationId, launch: isLaunch, interrupted }) => ({ conversationId, launch: isLaunch, interrupted })), [
            { conversationId: undefined, launch: true, interrupted: true },
            { conversationId: CONVERSATION, launch: false, interrupted: false },
        ]);
        assert.match(invocations[0].message, /^\/goal Add subtract/);
        assert.match(invocations[1].message, /accepted and published your checkpoint as commit abc1234/);
        assert.match(invocations[1].message, /Also handle negative numbers\./);
        assert.deepEqual(state.published, ['feat(math): add subtract']);
        assert.deepEqual(state.delivered, ['input-1']);
        assert.deepEqual(state.sessions, [CONVERSATION], 'the conversation is reported once per attempt');
        assert.deepEqual(tree(store), {
            [`antigravity-cli/brain/${CONVERSATION}/task.md`]: '- [x] subtract',
            [CONVERSATION_DB]: 'completed',
        });
        assert.equal(result.computeUsage?.wallTimeMs, 2000, 'both invocations are billed');
        assert.equal(result.computeUsage?.costUsd, 0.02);
    });

    test('pause and cancel end the invocation at its boundary; a resumed attempt continues the same conversation', async () => {
        for (const stop of ['paused', 'cancelled'] as const) {
            const store = dir(`stop-${stop}-store`);
            const state = harness();
            const first = fakeRemote(store, [
                { lines: [init(), step(0, 'DONE', 'Started.\n')], waitForInterrupt: true },
            ]);
            const stopping = setInterval(() => { if (first.invocations.length) state.snapshot.desiredState = stop; }, 20);
            const stopped = await execute(state, first.launch).finally(() => clearInterval(stopping));
            assert.equal(stopped.success, false);
            assert.match(stopped.error ?? '', /stopped at a provider turn boundary/);
            assert.equal(first.invocations[0].interrupted, true);
            assert.deepEqual(tree(store), { [CONVERSATION_DB]: 'after invocation 1' });
            if (stop === 'cancelled') continue;

            // Resume (or a model change, which resumes the same way) starts a new attempt in the saved conversation.
            state.snapshot.desiredState = 'running';
            const resumed = fakeRemote(store, [
                { lines: [init(), step(0, 'DONE', ANTIGRAVITY_GOAL_COMPLETE_MARKER)], finalLines: [resultLine('SUCCESS', ANTIGRAVITY_GOAL_COMPLETE_MARKER)],
                    returns: { [CONVERSATION_DB]: 'resumed and completed' } },
            ]);
            const done = await execute(state, resumed.launch, { resumeConversationId: CONVERSATION, initialControlInputMessage: 'Use the new model.', initialControlInputId: 'input-2' });
            assert.equal(done.success, true, done.error);
            assert.deepEqual(resumed.invocations.map(({ conversationId, launch: isLaunch }) => ({ conversationId, launch: isLaunch })), [{ conversationId: CONVERSATION, launch: false }]);
            assert.equal(resumed.invocations[0].message, 'Use the new model.');
            assert.deepEqual(state.delivered, ['input-2']);
        }
    });

    for (const [returns, expected] of [
        ['none', /did not return its Antigravity conversation store/],
        ['unchanged', /recorded nothing in the Antigravity conversation store/],
        [{}, /recorded nothing in the Antigravity conversation store/],
        [{ [CONVERSATION_DB]: randomBytes(3 * 1024 * 1024).toString('base64') }, /Could not save the Antigravity conversation store/],
    ] as const) {
        const label = typeof returns === 'string' ? `${returns} state` : Object.keys(returns).length ? 'a store too large to save' : 'an unchanged store';
        test(`an invocation that returns ${label} fails instead of resuming older state`, async () => {
            const store = dir('missing-store');
            realisticStore(store);
            const before = tree(store);
            const state = harness();
            const { launch, invocations } = fakeRemote(store, [
                { lines: [init(), step(0, 'DONE', 'Worked.\n')], waitForInterrupt: true, returns },
                { lines: [init()], returns: { [CONVERSATION_DB]: 'must not run' } },
            ]);
            // Queued while the invocation runs, which stops it at its boundary.
            const sending = setInterval(() => {
                if (invocations.length && !state.snapshot.pendingInputs.length) {
                    state.snapshot.pendingInputs.push({ id: 'input-1', message: 'Next', createdAt: '2026-12-11T00:00:00Z' });
                }
            }, 10);
            const result = await execute(state, launch, { resumeConversationId: CONVERSATION }).finally(() => clearInterval(sending));
            assert.equal(result.success, false);
            assert.match(result.error ?? '', expected);
            assert.equal(result.goalSessionUnusable, true, 'the worker fails the goal instead of queuing another attempt');
            assert.deepEqual(state.delivered, [], 'the pending input is not acknowledged');
            assert.equal(invocations.length, 1, 'no invocation resumes the older store');
            assert.deepEqual(tree(store), before, 'the saved store is left as it was');
        });
    }

    test('an input stays pending when its invocation started the conversation but its store did not come back', async () => {
        const store = dir('undelivered-store');
        realisticStore(store);
        const before = tree(store);
        const state = harness();
        state.snapshot.pendingInputs.push({ id: 'input-1', message: 'Also handle negative numbers.', createdAt: '2026-12-11T00:00:00Z' });
        let deliveredAtInit: string[] | undefined;
        const { launch } = fakeRemote(store, [
            { lines: [init(), step(0, 'DONE', 'Worked.\n')], finalLines: [resultLine('SUCCESS', 'Worked.')], returns: 'none' },
        ]);
        const run = launch.run!;
        launch.run = async (...args) => {
            const ran = await run(...args);
            // The conversation was initialized and its steps streamed; the returned store is collected only after this.
            await new Promise(resolve => setTimeout(resolve, 50));
            deliveredAtInit = [...state.delivered];
            return ran;
        };
        const result = await execute(state, launch, { resumeConversationId: CONVERSATION, initialControlInputMessage: 'Also handle negative numbers.', initialControlInputId: 'input-1' });
        assert.equal(result.success, false);
        assert.match(result.error ?? '', /did not return its Antigravity conversation store/);
        assert.equal(result.goalSessionUnusable, true);
        assert.deepEqual(deliveredAtInit, [], 'initialization does not acknowledge the input');
        assert.deepEqual(state.delivered, [], 'the input is never acknowledged');
        assert.deepEqual(state.snapshot.pendingInputs.map(input => input.id), ['input-1'], 'Continue replays the input into the older conversation');
        assert.deepEqual(tree(store), before);
    });

    test('input an invocation carries does not interrupt it, and is acknowledged once its store is saved', async () => {
        const store = dir('carried-store');
        const state = harness();
        state.snapshot.pendingInputs.push({ id: 'input-1', message: 'Use tabs.', createdAt: '2026-12-11T00:00:00Z' });
        const { launch, invocations } = fakeRemote(store, [
            { lines: [init(), step(0, 'RUNNING', 'Working.\n'), ...Array.from({ length: 100 }, () => step(0, 'RUNNING', '.')), step(0, 'DONE', ANTIGRAVITY_GOAL_COMPLETE_MARKER)],
                finalLines: [resultLine('SUCCESS', ANTIGRAVITY_GOAL_COMPLETE_MARKER)] },
        ]);
        const result = await execute(state, launch, { initialControlInputMessage: 'Use tabs.', initialControlInputId: 'input-1' });
        assert.equal(result.success, true, result.error);
        assert.equal(invocations[0].interrupted, false);
        assert.deepEqual(state.delivered, ['input-1']);
        assert.deepEqual(state.snapshot.pendingInputs, []);
    });

    for (const winner of ['deadline', 'cancellation'] as const) {
        test(`the runtime is never called when the ${winner} wins the race with run-spec preparation`, async () => {
            const store = dir(`race-${winner}-store`);
            const state = harness();
            const { launch, invocations } = fakeRemote(store, []);
            const owner = new AbortController();
            const buildRunSpec = launch.buildRunSpec;
            launch.buildRunSpec = async options => {
                if (winner === 'cancellation') owner.abort(new Error('Execution aborted by user request'));
                await new Promise(resolve => setTimeout(resolve, 60));
                return buildRunSpec(options);
            };
            let dispatched = 0;
            launch.run = async () => { dispatched += 1; throw new Error('the runtime must not be called'); };
            const result = winner === 'deadline'
                ? await execute(state, launch, {}, 15)
                : await runWithExecutionAbortSignal(owner.signal, () => execute(state, launch));
            assert.equal(result.success, false);
            assert.match(result.error ?? '', winner === 'deadline' ? /exceeded its execution timeout/ : /aborted by user request/);
            assert.equal(invocations.length, 1, 'the run spec was being prepared');
            assert.equal(dispatched, 0, 'the run was never dispatched');
            assert.deepEqual(fs.readdirSync(launch.stagingRoot!), [], 'the staged store is cleaned up');
        });
    }

    for (const runtime of ['sprites', 'fly-machines']) {
        for (const [stopBeforeAgy, returns, where] of [
            ['rejected', undefined, 'while its run is prepared'],
            ['returned', 'none', 'during the clone or setup, returning no store'],
            ['returned', 'unchanged', 'during the clone or setup, returning the store unchanged'],
        ] as const) {
            test(`${runtime}: a pause ${where} pauses the goal from its saved store instead of failing`, async () => {
                const store = dir(`not-started-${runtime}-store`);
                realisticStore(store);
                const before = tree(store);
                const state = harness();
                const { launch, invocations } = fakeRemote(store, [
                    { lines: ['Cloning into \'/workspace\'...\n', '+ .propr/setup.sh\n'], stopBeforeAgy, returns },
                    { lines: [init()], returns: { [CONVERSATION_DB]: 'must not run' } },
                ], runtime);
                const pausing = setInterval(() => { if (invocations.length) state.snapshot.desiredState = 'paused'; }, 10);
                const result = await execute(state, launch, { resumeConversationId: CONVERSATION }).finally(() => clearInterval(pausing));
                assert.equal(result.success, false);
                assert.equal(result.goalStepNotStarted, true, 'the worker pauses the goal at its boundary');
                assert.notEqual(result.goalSessionUnusable, true, 'the saved store is still exact');
                assert.match(result.error ?? '', /stopped at its boundary before Antigravity started/);
                assert.equal(invocations.length, 1);
                assert.equal(invocations[0].interrupted, true);
                assert.deepEqual(tree(store), before, 'the saved store is left as it was');
                assert.deepEqual(fs.readdirSync(launch.stagingRoot!), [], 'the staged store is cleaned up');
            });
        }

        test(`${runtime}: an input that stops an invocation before agy starts stays pending for the resumed conversation`, async () => {
            const store = dir(`not-started-input-${runtime}-store`);
            realisticStore(store);
            const before = tree(store);
            const state = harness();
            const { launch, invocations } = fakeRemote(store, [{ lines: [], stopBeforeAgy: 'returned', returns: 'none' }], runtime);
            const sending = setInterval(() => {
                if (invocations.length && !state.snapshot.pendingInputs.length) {
                    state.snapshot.pendingInputs.push({ id: 'input-1', message: 'Also handle negative numbers.', createdAt: '2026-12-11T00:00:00Z' });
                }
            }, 10);
            const result = await execute(state, launch, { resumeConversationId: CONVERSATION }).finally(() => clearInterval(sending));
            assert.equal(result.goalStepNotStarted, true, 'the worker queues the next attempt with the input');
            assert.notEqual(result.goalSessionUnusable, true);
            assert.equal(result.conversationId, CONVERSATION, 'the next attempt resumes the same conversation');
            assert.deepEqual(state.delivered, []);
            assert.deepEqual(state.snapshot.pendingInputs.map(input => input.id), ['input-1']);
            assert.deepEqual(tree(store), before);
        });

        test(`${runtime}: an interrupted invocation in which agy ran still fails when its store did not come back`, async () => {
            const store = dir(`ran-${runtime}-store`);
            realisticStore(store);
            const before = tree(store);
            const state = harness();
            const { launch } = fakeRemote(store, [{ lines: [init()], stopBeforeAgy: 'returned', returns: 'none' }], runtime);
            const pausing = setInterval(() => { state.snapshot.desiredState = 'paused'; }, 10);
            const result = await execute(state, launch, { resumeConversationId: CONVERSATION }).finally(() => clearInterval(pausing));
            assert.equal(result.success, false);
            assert.notEqual(result.goalStepNotStarted, true);
            assert.equal(result.goalSessionUnusable, true);
            assert.match(result.error ?? '', /did not return its Antigravity conversation store/);
            assert.deepEqual(tree(store), before);
        });

    for (const which of ['first', 'later'] as const) {
        for (const control of ['pause', 'input', 'model change'] as const) {
            test(`${runtime}: an early ${control} on a ${which} step, then the resume, runs the step to completion and delivers each input once`, async () => {
                const store = dir(`early-${control.replace(' ', '-')}-${which}-${runtime}-store`);
                if (which === 'later') realisticStore(store);
                const conversation = which === 'later' ? { resumeConversationId: CONVERSATION } : {};
                const state = harness();
                // A first step launches with the delivery context the goal was created with.
                if (which === 'first') state.snapshot.pendingInputs.push({ id: 'context', message: 'ProPR delivery context', createdAt: '2026-12-11T00:00:00Z' });
                const carried = which === 'first' ? { initialControlInputId: 'context', initialControlInputMessage: 'ProPR delivery context' } : {};

                // 1. The control lands while the Sprite or Machine is prepared, before agy prints anything.
                const early = fakeRemote(store, [{ lines: ['Cloning into \'/workspace\'...\n'], stopBeforeAgy: 'rejected' }], runtime);
                const requesting = setInterval(() => {
                    if (!early.invocations.length) return;
                    if (control === 'input') {
                        if (!state.snapshot.pendingInputs.some(input => input.id === 'input-1')) {
                            state.snapshot.pendingInputs.push({ id: 'input-1', message: 'Also handle negative numbers.', createdAt: '2026-12-11T00:00:01Z' });
                        }
                    } else {
                        state.snapshot.desiredState = 'paused';
                        if (control === 'model change') state.snapshot.requestedModel = 'antigravity-claude-sonnet-5-5';
                    }
                }, 10);
                const stopped = await execute(state, early.launch, { ...conversation, ...carried }).finally(() => clearInterval(requesting));
                assert.equal(stopped.goalStepNotStarted, true, stopped.error);
                assert.deepEqual(state.delivered, [], 'nothing reached agy');

                // 2. The resume: the worker queues a resume input for a goal with no conversation yet, and hands the attempt its first pending input.
                state.snapshot.desiredState = 'running';
                if (control === 'pause' && which === 'first') state.snapshot.pendingInputs.push({ id: 'resume', message: GOAL_CONTINUE_INPUT, createdAt: '2026-12-11T00:00:02Z' });
                const [first] = state.snapshot.pendingInputs;
                const resumed = fakeRemote(store, [
                    { lines: [init(), step(0, 'RUNNING', 'Working.\n'), ...Array.from({ length: 40 }, () => step(0, 'RUNNING', '.')), step(0, 'DONE', ANTIGRAVITY_GOAL_COMPLETE_MARKER)],
                        finalLines: [resultLine('SUCCESS', ANTIGRAVITY_GOAL_COMPLETE_MARKER)], returns: { [CONVERSATION_DB]: 'completed' } },
                    { lines: [init()], returns: { [CONVERSATION_DB]: 'must not run' } },
                ], runtime);
                const done = await execute(state, resumed.launch, {
                    ...conversation, ...(first && { initialControlInputId: first.id, initialControlInputMessage: first.message }),
                });
                assert.equal(done.success, true, done.error);
                assert.notEqual(done.goalStepNotStarted, true, 'the resumed step is not stopped again');
                assert.equal(resumed.invocations.length, 1, 'one invocation runs the step');
                assert.equal(resumed.invocations[0].interrupted, false, 'input it carries does not stop it');
                assert.equal(resumed.invocations[0].launch, which === 'first');
                assert.equal(resumed.invocations[0].conversationId, which === 'later' ? CONVERSATION : undefined);
                const expected = {
                    first: { pause: ['context', 'resume'], input: ['context', 'input-1'], 'model change': ['context'] },
                    later: { pause: [], input: ['input-1'], 'model change': [] },
                }[which][control];
                assert.deepEqual(state.delivered, expected, 'each input is delivered once');
                assert.deepEqual(state.snapshot.pendingInputs, [], 'no request the step acted on is left pending');
                const message = resumed.invocations[0].message;
                if (which === 'first') assert.match(message, /^\/goal Add subtract/);
                if (which === 'first') assert.match(message, /ProPR delivery context/);
                if (control === 'input') assert.equal(message.split('Also handle negative numbers.').length, 2, 'the input is in the message once');
                if (which === 'first') assert.doesNotMatch(message, new RegExp(GOAL_CONTINUE_INPUT.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'a bare resume adds nothing to the command');
                if (which === 'later' && control !== 'input') assert.equal(message, GOAL_CONTINUE_INPUT);
                assert.deepEqual(tree(store), { ...(which === 'later' ? (() => { const files = dir('expected'); realisticStore(files); return tree(files); })() : {}), [CONVERSATION_DB]: 'completed' });
            });
        }
    }

    test(`${runtime}: a run whose returned workspace cannot be applied after agy started fails without retrying or acknowledging its correction`, async () => {
        const store = dir(`apply-failed-${runtime}-store`);
        realisticStore(store);
        const before = tree(store);
        const state = harness();
        state.snapshot.pendingInputs.push({ id: 'input-1', message: 'Also handle negative numbers.', createdAt: '2026-12-11T00:00:00Z' });
        const { launch, invocations } = fakeRemote(store, [
            { lines: [init(), step(0, 'DONE', 'Worked.\n')], finalLines: [resultLine('SUCCESS', 'Worked.')], returns: { [CONVERSATION_DB]: 'updated' } },
            { lines: [init()], returns: { [CONVERSATION_DB]: 'must not run' } },
        ], runtime);
        const run = launch.run!;
        launch.run = async (...args) => {
            await run(...args);
            // The run succeeded and returned its store, but applying its workspace to the worker failed.
            throw new Error('The worker checkout moved from its base commit while the run was out; its changes were not applied');
        };
        const result = await execute(state, launch, { resumeConversationId: CONVERSATION, initialControlInputId: 'input-1', initialControlInputMessage: 'Also handle negative numbers.' });
        assert.equal(result.success, false);
        assert.equal(result.goalSessionUnusable, true, 'the worker fails the goal instead of queuing the same correction again');
        assert.match(result.error ?? '', /failed after Antigravity started, so its conversation store was not saved: .*checkout moved/);
        assert.deepEqual(state.delivered, [], 'the correction is not acknowledged');
        assert.deepEqual(state.snapshot.pendingInputs.map(input => input.id), ['input-1'], 'Continue replays it');
        assert.equal(invocations.length, 1, 'nothing retries');
        assert.deepEqual(tree(store), before, 'the last valid snapshot is kept for Continue');
    });
    }

    test('a store that outgrew the seed cap fails the goal without retrying or pointing at Docker, and the input stays pending', async () => {
        const store = dir('outgrown-store');
        largeStore(store);
        const before = tree(store);
        const state = harness();
        state.snapshot.pendingInputs.push({ id: 'input-1', message: 'Next', createdAt: '2026-12-11T00:00:00Z' });
        const { launch, invocations } = fakeRemote(store, []);
        const result = await execute(state, launch, { resumeConversationId: CONVERSATION, initialControlInputMessage: 'Next', initialControlInputId: 'input-1' });
        assert.equal(result.success, false);
        assert.match(result.error ?? '', /outgrown what remote goal steps can carry, so this goal can't continue on a remote runtime/);
        assert.doesNotMatch(result.error ?? '', /Docker/);
        assert.equal(result.goalSessionUnusable, true, 'the worker fails the goal instead of queuing the same failure');
        assert.equal(invocations.length, 0, 'nothing is dispatched');
        assert.deepEqual(state.delivered, []);
        assert.deepEqual(tree(store), before);
    });

    test('a cancellation that lands while the run is dispatched stops it before the goal observes it', async () => {
        const store = dir('dispatch-race-store');
        const state = harness();
        const { launch } = fakeRemote(store, []);
        const owner = new AbortController();
        let runSignal: AbortSignal | undefined;
        launch.run = async (_config, _spec, options, hooks = {}) => {
            // Dispatched: the cancellation wins before startSegment resumes.
            owner.abort(new Error('Execution aborted by user request'));
            runSignal = options.signal;
            const stdout = new PassThrough();
            const stderr = new PassThrough();
            hooks.onStart?.({ stdout, stderr, interrupt: () => undefined } as never);
            await new Promise(resolve => setTimeout(resolve, 5));
            stdout.write(init());
            stdout.end();
            stderr.end();
            return { stdout: '', stderr: '', exitCode: 143, messageTimestamps: new Map() };
        };
        const result = await runWithExecutionAbortSignal(owner.signal, () => execute(state, launch));
        assert.equal(result.success, false);
        assert.match(result.error ?? '', /aborted by user request/);
        assert.equal(runSignal?.aborted, true, 'the dispatched run is stopped');
        assert.deepEqual(state.sessions, [], 'the goal never observes the stopped invocation');
    });

    /** Every regular file under `root` as relative path → raw bytes (hex), to compare a store byte-for-byte. */
    const bytes = (root: string): Record<string, string> => {
        const files: Record<string, string> = {};
        const walk = (relative: string) => {
            for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
                const child = relative ? `${relative}/${entry.name}` : entry.name;
                if (entry.isDirectory()) walk(child);
                else if (entry.isFile()) files[child] = fs.readFileSync(path.join(root, child)).toString('hex');
            }
        };
        walk('');
        return files;
    };
    const brainOnly = { [`antigravity-cli/brain/${CONVERSATION}/task.md`]: '- [x] subtract' };

    for (const [label, returns, expected] of [
        ['without the conversation database', 'drop-database', /without the database of conversation 6f0c7a52/],
        ['with an empty conversation database', { ...brainOnly, [CONVERSATION_DB]: '' }, /without the database of conversation 6f0c7a52/],
        ['with an unchanged conversation database', brainOnly, /recorded nothing in the database of Antigravity conversation 6f0c7a52/],
    ] as const) {
        test(`a returned snapshot ${label} keeps the previous store byte-for-byte, and a later Continue resumes it`, async () => {
            const store = dir('rejected-snapshot-store');
            realisticStore(store);
            write(path.join(store, `antigravity-cli/brain/${CONVERSATION}/screenshot.png`), randomBytes(512));
            const before = bytes(store);
            const state = harness();
            state.snapshot.pendingInputs.push({ id: 'input-1', message: 'Also handle negative numbers.', createdAt: '2026-12-11T00:00:00Z' });
            const { launch, invocations } = fakeRemote(store, [
                { lines: [init(), step(0, 'DONE', 'Worked.\n')], finalLines: [resultLine('SUCCESS', 'Worked.')], returns: returns === 'drop-database' ? brainOnly : returns },
                { lines: [init()], returns: { [CONVERSATION_DB]: 'must not run' } },
            ]);
            if (returns === 'drop-database') {
                // The returned snapshot changes a brain/ file but has no conversation database at all.
                const run = launch.run!;
                launch.run = async (config, spec, options, hooks) => {
                    const ran = await run(config, spec, options, hooks);
                    const part = fs.readdirSync(launch.stagingRoot!).map(staged => path.join(launch.stagingRoot!, staged, 'out', `${GOAL_SESSION_PART_PREFIX}0`)).find(fs.existsSync)!;
                    const files = parseGoalSessionArchive(fs.readFileSync(part), undefined, ANTIGRAVITY_GOAL_STORE_LAYOUT)
                        .filter(file => file.name !== CONVERSATION_DB).map(file => [file.name, file.content.toString()] as [string, string]);
                    fs.writeFileSync(part, nestedArchive(files));
                    return ran;
                };
            }
            const result = await execute(state, launch, { resumeConversationId: CONVERSATION, initialControlInputId: 'input-1', initialControlInputMessage: 'Also handle negative numbers.' });
            assert.equal(result.success, false);
            assert.match(result.error ?? '', expected);
            assert.equal(result.goalSessionUnusable, true, 'the run is marked unsaved, so nothing retries automatically');
            assert.deepEqual(state.delivered, [], 'the correction stays pending');
            assert.equal(invocations.length, 1);
            assert.deepEqual(bytes(store), before, 'the previous store is untouched');

            // Continue: the next attempt is seeded from the kept store and resumes the conversation.
            let seeded: Record<string, string> | undefined;
            const resumed = fakeRemote(store, [
                { lines: [init(), step(0, 'DONE', ANTIGRAVITY_GOAL_COMPLETE_MARKER)], finalLines: [resultLine('SUCCESS', ANTIGRAVITY_GOAL_COMPLETE_MARKER)],
                    returns: { [CONVERSATION_DB]: 'continued' } },
            ]);
            const buildRunSpec = resumed.launch.buildRunSpec;
            resumed.launch.buildRunSpec = options => {
                seeded = Object.fromEntries(parseGoalSessionArchive(fs.readFileSync(options.session.seedPath!), undefined, ANTIGRAVITY_GOAL_STORE_LAYOUT)
                    .map(file => [file.name, file.content.toString('hex')]));
                return buildRunSpec(options);
            };
            const continued = await execute(state, resumed.launch, { resumeConversationId: CONVERSATION, initialControlInputId: 'input-1', initialControlInputMessage: 'Also handle negative numbers.' });
            assert.equal(continued.success, true, continued.error);
            assert.deepEqual(seeded, before, 'Continue carries the previous store');
            assert.deepEqual(resumed.invocations.map(({ conversationId, launch: isLaunch }) => ({ conversationId, launch: isLaunch })), [{ conversationId: CONVERSATION, launch: false }]);
            assert.deepEqual(state.delivered, ['input-1']);
            assert.equal(tree(store)[CONVERSATION_DB], 'continued');
        });
    }

    test('a first invocation\'s snapshot without the conversation it reported is not saved', async () => {
        const store = dir('rejected-first-store');
        const state = harness();
        const { launch } = fakeRemote(store, [
            { lines: [init(), step(0, 'DONE', 'Worked.\n')], finalLines: [resultLine('SUCCESS', 'Worked.')], returns: brainOnly },
        ]);
        const result = await execute(state, launch);
        assert.equal(result.success, false);
        assert.match(result.error ?? '', /without the database of conversation 6f0c7a52/);
        assert.equal(result.goalSessionUnusable, true);
        assert.deepEqual(bytes(store), {}, 'nothing replaced the empty store');
    });

    for (const winner of ['cancellation', 'deadline'] as const) {
        test(`a ${winner} after agy started is not marked unsaved, and the store and worktree stay at the previous state`, async () => {
            const store = dir(`abort-after-start-${winner}-store`);
            realisticStore(store);
            const before = bytes(store);
            const state = harness();
            state.snapshot.pendingInputs.push({ id: 'input-1', message: 'Next', createdAt: '2026-12-11T00:00:00Z' });
            const owner = new AbortController();
            const { launch, invocations } = fakeRemote(store, []);
            launch.run = async (_config, spec, options, hooks = {}) => {
                invocations.push({ message: options.stdinData ?? '', launch: false, interrupted: false });
                const stdout = new PassThrough();
                const stderr = new PassThrough();
                hooks.onStart?.({ spec, stdout, stderr, interrupt: () => undefined } as never);
                stdout.write(init());
                stdout.write(step(0, 'RUNNING', 'Working.\n'));
                if (winner === 'cancellation') setTimeout(() => owner.abort(new Error('Execution aborted by user request')), 30);
                // The runtime rejects with the abort reason once the run is stopped; no workspace is applied, no store returned.
                await new Promise((_resolve, reject) => {
                    const signal = options.signal!;
                    if (signal.aborted) reject(signal.reason);
                    signal.addEventListener('abort', () => { stdout.end(); stderr.end(); reject(signal.reason); }, { once: true });
                });
                throw new Error('unreachable');
            };
            const run = () => execute(state, launch, { resumeConversationId: CONVERSATION, initialControlInputId: 'input-1', initialControlInputMessage: 'Next' },
                winner === 'deadline' ? 100 : 60_000);
            const result = winner === 'deadline' ? await run() : await runWithExecutionAbortSignal(owner.signal, run);
            assert.equal(result.success, false);
            assert.match(result.error ?? '', winner === 'deadline' ? /exceeded its execution timeout/ : /aborted by user request/);
            assert.doesNotMatch(result.error ?? '', /conversation store was not saved/);
            assert.notEqual(result.goalSessionUnusable, true, 'the goal can be retried from the saved store');
            assert.deepEqual(state.delivered, [], 'the input stays pending');
            assert.deepEqual(bytes(store), before);
        });
    }

    test('a run that fails to launch reports why, and nothing resumes', async () => {
        const store = dir('failed-store');
        const state = harness();
        const { launch, invocations } = fakeRemote(store, []);
        launch.run = async () => { throw new Error('Agent runtime "fly-machines" cannot reach the ProPR MCP endpoint'); };
        const result = await execute(state, launch);
        assert.equal(result.success, false);
        assert.match(result.error ?? '', /cannot reach the ProPR MCP endpoint/);
        assert.notEqual(result.goalSessionUnusable, true, 'a launch failure did not replace or lose saved state');
        assert.equal(invocations.length, 1);
        assert.deepEqual(fs.readdirSync(launch.stagingRoot!), [], 'the staged store is cleaned up');
    });
});

test('the carried store\'s seed is staged only when the store has state', () => {
    const empty = stageRemoteGoalSession(dir('empty-store'), dir('empty-staging'), ANTIGRAVITY_GOAL_STORE_LAYOUT);
    try { assert.equal(empty.seedPath, undefined); } finally { empty.cleanup(); }
    // Listing a store never follows a linked directory.
    const store = dir('linked-store');
    fs.symlinkSync(dir('linked-target'), path.join(store, 'antigravity-cli'));
    write(path.join(fs.realpathSync(path.join(store, 'antigravity-cli')), 'conversations.db'), 'outside');
    const linked = stageRemoteGoalSession(store, dir('linked-staging'), ANTIGRAVITY_GOAL_STORE_LAYOUT);
    try { assert.equal(linked.seedPath, undefined); } finally { linked.cleanup(); }
});
