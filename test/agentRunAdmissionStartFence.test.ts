import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { FlyMachinesRuntime } from '../packages/core/src/agents/runtime/flyMachinesRuntime.ts';
import { SpritesRuntime } from '../packages/core/src/agents/runtime/spritesRuntime.ts';
import { AgentRunSpecBuilder, agentRunNetwork } from '../packages/core/src/agents/runtime/agentRunSpec.ts';
import type { MachineLaunch, MachinesApi } from '../packages/core/src/agents/runtime/fly/api.ts';
import { RUN } from '../packages/core/src/agents/runtime/fly/wrapper.ts';
import { removeSpriteExecution } from '../packages/core/src/agents/runtime/sprites/spritesAdmission.ts';
import { spriteInbox } from '../packages/core/src/agents/runtime/sprites/spritesRun.ts';
import type { AgentExecutionAdmission } from '../packages/core/src/agents/runtime/types.ts';
import { WORKSPACE_TRANSPORT_RESULT_DIR as RESULT, WORKSPACE_TRANSPORT_SCRIPT } from '../packages/core/src/git/workspaceTransportScript.ts';
import { closeConnection } from '../packages/core/src/db/connection.ts';
import { FakeSprites } from './helpers/fakeSprites.ts';
after(closeConnection);

const LOST = 'Agent admission lost before the execution started';

/** A holder that a recovery released after it saw no execution: attach succeeded earlier, the late fence fails. */
function admission(events: string[], held: () => boolean): AgentExecutionAdmission {
    const controller = new AbortController();
    return {
        runner: 'test-runner', signal: controller.signal,
        attach: async handle => { events.push('attach ' + handle.split(':')[0]); },
        confirmHeld: async () => {
            events.push('confirm');
            if (held()) return;
            const error = new Error(LOST);
            controller.abort(error);
            throw error;
        },
    };
}

class InertMachines implements MachinesApi {
    started = false;
    destroyed = 0;
    constructor(private readonly events: string[]) {}
    async create(_launch: MachineLaunch) { this.events.push('create'); return 'machine'; }
    async logs() {}
    async exec(_id: string, args: string[]) {
        if (args[0] === '/usr/bin/touch') {
            assert.equal(args[1], RUN + '/start');
            this.events.push('open start gate');
            this.started = true;
            return { stdout: '', exit_code: 0 };
        }
        const [op] = args.slice(3);
        if (op === 'probe') return { stdout: this.started ? 'exited 0\n0\n' : 'ready\n0', exit_code: 0 };
        if (op === 'size') return { stdout: '0', exit_code: 0 };
        return { stdout: '', exit_code: 0 };
    }
    async signal() {}
    async destroy() { this.destroyed++; this.events.push('destroy'); }
    async gone() { return this.destroyed > 0; }
    async find() { return undefined; }
}

function flySpec() {
    return new AgentRunSpecBuilder({
        agentType: 'claude', image: 'propr/agent', name: 'task', stdin: true, user: '0:0', network: agentRunNetwork('bridge'),
        workspace: { hostPath: '/unused', containerPath: '/home/node/workspace', readOnly: false, mode: 'clone',
            clone: { remote: 'unused', baseRef: 'base', baseCommit: '0123', branch: 'test', resultDir: RESULT, script: WORKSPACE_TRANSPORT_SCRIPT } },
    }).command('claude', '--version').build();
}
const flyEnv = { PROPR_FLY_APP: 'agents', PROPR_FLY_API_TOKEN: 'FlyV1 synthetic', PROPR_FLY_IMAGE: 'registry.fly.io/agents@sha256:test' };

test('a Fly Machine whose create outlived a recovery stays inert: the start gate never opens and the Machine is destroyed', async () => {
    const events: string[] = [];
    const api = new InertMachines(events);
    const runtime = new FlyMachinesRuntime(api, flyEnv, async () => []);
    const run = runtime.start(flySpec(), { executionAdmission: admission(events, () => false) });
    await assert.rejects(run.wait(), new RegExp(LOST));
    await run.release?.();
    assert.equal(api.started, false, 'the agent never starts without a live holder');
    assert.match(events[0], /^attach propr-[0-9a-f-]{36}$/, 'the launch name is attached before the Machine exists');
    assert.deepEqual(events.slice(1).filter(event => event !== 'destroy'), ['create', 'confirm']);
    assert.ok(api.destroyed >= 1, 'the inert Machine is destroyed');
});

test('a Fly run with a live holder opens its start gate only after confirming it, after the Machine exists', async () => {
    const events: string[] = [];
    const api = new InertMachines(events);
    const runtime = new FlyMachinesRuntime(api, flyEnv, async () => []);
    const run = runtime.start(flySpec(), { executionAdmission: admission(events, () => true) });
    assert.equal((await run.wait()).exitCode, 0);
    await run.release?.();
    assert.deepEqual(events.slice(1, 4), ['create', 'confirm', 'open start gate']);
});

function spriteSpec() {
    return new AgentRunSpecBuilder({
        name: 'test', stdin: true, agentType: 'antigravity', image: 'test', network: agentRunNetwork('bridge'), user: '0:0',
        workspace: { hostPath: '/unused', containerPath: '/home/node/workspace', readOnly: false, mode: 'clone',
            clone: { remote: 'unused', baseRef: 'base', baseCommit: 'unused', branch: 'test', resultDir: '/tmp/propr-workspace-result', script: WORKSPACE_TRANSPORT_SCRIPT } },
    }).command('agy', '--version').build();
}

test('a Sprite run whose holder a recovery released never spawns its session', async () => {
    const events: string[] = [];
    const client = new FakeSprites();
    const runtime = new SpritesRuntime(client, { PROPR_SPRITES_TOKEN: 'test-org-secret' }, undefined, async () => []);
    try {
        const run = runtime.start(spriteSpec(), { executionAdmission: admission(events, () => false) });
        await assert.rejects(run.wait(), new RegExp(LOST));
        await run.release?.();
        assert.deepEqual(client.created[0].launches, [], 'no session was spawned');
        assert.ok(!client.created[0].events.includes('launch'));
        assert.deepEqual(events.map(event => event.split(' ')[0]), ['attach', 'confirm']);
    } finally { await runtime.close(); }
});

test('a Sprite run with a live holder confirms it immediately before spawning its session', async () => {
    const events: string[] = [];
    const client = new FakeSprites();
    const runtime = new SpritesRuntime(client, { PROPR_SPRITES_TOKEN: 'test-org-secret' }, undefined, async () => []);
    try {
        const run = runtime.start(spriteSpec(), { executionAdmission: admission(events, () => true) });
        assert.equal((await run.wait()).exitCode, 0);
        await run.release?.();
        assert.deepEqual(events.map(event => event.split(' ')[0]), ['attach', 'confirm']);
        assert.equal(client.created[0].launches.length, 1);
    } finally { await runtime.close(); }
});

/** A pooled Sprite: sessions by command line, kills that may not take, and a deletion that must never happen. */
function pooledSprite(sessions: Array<{ id: string; command: string }>, { killTakes = true, missing = false } = {}) {
    const killed: string[] = [];
    const deleted: string[] = [];
    const sprite = {
        listSessions: async () => sessions.map(session => ({ ...session, workdir: spriteInbox, tty: false })),
        killSession: async (id: string) => {
            killed.push(id);
            if (killTakes) sessions.splice(sessions.findIndex(session => session.id === id), 1);
            return { processAll: async () => {} };
        },
    };
    const client = {
        getSprite: async () => { if (missing) throw Object.assign(new Error('not found'), { statusCode: 404 }); return sprite; },
        deleteSprite: async (name: string) => { deleted.push(name); },
    };
    return { client: client as never, killed, deleted };
}

test('Sprite recovery kills only the run\'s own session and never deletes the pooled Sprite', async () => {
    const own = `${spriteInbox}/run-a.json`;
    const handle = `sprite-a:${own}`;
    // The run's session survives SIGKILL: the holder stays charged (removal throws) and the Sprite, which the
    // pool may already have restored for another run, is left alone.
    const survivor = pooledSprite([{ id: 's1', command: `python3 launcher launch ${own}` }, { id: 's2', command: `python3 launcher launch ${spriteInbox}/run-b.json` }], { killTakes: false });
    await assert.rejects(removeSpriteExecution(survivor.client, handle), /survived SIGKILL; its admission holder stays charged/);
    assert.deepEqual(survivor.killed, ['s1']);
    assert.deepEqual(survivor.deleted, [], 'never deletes the Sprite by its reusable name');

    // A Sprite already reused by another run: the recovered run's session is gone, nothing is killed or deleted.
    const reused = pooledSprite([{ id: 's3', command: `python3 launcher launch ${spriteInbox}/run-b.json` }]);
    await removeSpriteExecution(reused.client, handle);
    assert.deepEqual([reused.killed, reused.deleted], [[], []]);

    // A killed session is confirmed gone; a deleted Sprite is gone too.
    const killed = pooledSprite([{ id: 's4', command: `python3 launcher launch ${own}` }]);
    await removeSpriteExecution(killed.client, handle);
    assert.deepEqual([killed.killed, killed.deleted], [['s4'], []]);
    const gone = pooledSprite([], { missing: true });
    await removeSpriteExecution(gone.client, handle);
    assert.deepEqual(gone.deleted, []);
});
