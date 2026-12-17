import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { openExecBridge } from '../packages/core/src/agents/runtime/sprites/spritesExecBridge.ts';
import { startSpriteLogin } from '../packages/core/src/agents/runtime/sprites/spritesLogin.ts';
import { sameSpriteNetworkPolicy } from '../packages/core/src/agents/runtime/sprites/spritesNetwork.ts';
import { after, test, type TestContext } from 'node:test';
import { closeConnection } from '../packages/core/src/db/connection.ts';
import { AgentRunSpecBuilder, agentRunNetwork } from '../packages/core/src/agents/runtime/agentRunSpec.ts';
import { agentRunNetworkPolicy } from '../packages/core/src/agents/runtime/agentRunNetworkPolicy.ts';
import { SpritesRuntime } from '../packages/core/src/agents/runtime/spritesRuntime.ts';
import { parseSpriteVersion, type SpriteVersion } from '../packages/core/src/agents/runtime/sprites/spritesVersion.ts';
import { WORKSPACE_TRANSPORT_RESULT_DIR, WORKSPACE_TRANSPORT_SCRIPT } from '../packages/core/src/git/workspaceTransportScript.ts';
import { FakeSprites } from './helpers/fakeSprites.ts';

after(closeConnection);
const token = 'worker-secret';
const restriction = { mode: 'restricted' as const, source: 'instance' as const, allow: ['example.org'], instanceAllow: [] };
const spec = new AgentRunSpecBuilder({
    name: 'v2', stdin: true, agentType: 'claude', image: 'test', user: '0:0',
    network: { ...agentRunNetwork('bridge'), restriction, policy: agentRunNetworkPolicy('claude', restriction) },
    workspace: { hostPath: '/unused', containerPath: '/home/node/workspace', readOnly: false, mode: 'clone',
        clone: { remote: 'unused', baseRef: 'base', baseCommit: 'unused', branch: 'test',
            resultDir: WORKSPACE_TRANSPORT_RESULT_DIR, script: WORKSPACE_TRANSPORT_SCRIPT } },
}).command('claude', '--version').build();

function fixture(t: TestContext, loadVersion: () => Promise<SpriteVersion> = async () => 2) {
    const client = new FakeSprites();
    client.loadVersion = loadVersion;
    const runtime = new SpritesRuntime(client, { PROPR_SPRITES_TOKEN: token }, undefined, async () => []);
    t.after(() => runtime.close());
    const responses = {
        backend: 'sprites_2',
        // The shape the Sprites 2 API returned on 2026-12-17.
        checkpoint: '{"type":"info","data":"  ID: v1"}\n{"type":"complete","data":"checkpoint created"}\n',
        restore: '{"type":"complete"}\n',
        stop: '{"type":"sprite_stopped","status":"stopped"}\n',
    };
    const calls: string[] = [];
    const result = new Map<string, Buffer | number>();
    client.setup = sprite => {
        const unsupported = () => assert.fail('v1-only method');
        const fs = sprite.filesystem();
        const exec = sprite.execFile.bind(sprite);
        Object.assign(sprite, {
            client: { baseURL: 'https://test.invalid', token },
            filesystem: () => ({ ...fs, readFile: unsupported, mkdir: unsupported, rm: unsupported }),
            restart: unsupported, createCheckpoint: unsupported, restoreCheckpoint: unsupported,
            async execFile(cmd: string, args: string[], options: { encoding?: string; signal?: AbortSignal }) {
                calls.push([cmd, ...args].join(' '));
                if (cmd === '/usr/bin/python3' && args.at(-1)?.startsWith('/opt/propr/result/')) {
                    assert.equal(options.encoding, 'buffer');
                    const value = result.get(args.at(-1)!);
                    if (!Buffer.isBuffer(value)) throw Object.assign(new Error('private stderr'), { exitCode: value ?? 44 });
                    return { exitCode: 0, stdout: value, stderr: Buffer.alloc(0) };
                }
                return exec(cmd, args, options);
            },
        });
    };
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        const headers = new Headers(init.headers);
        assert.equal(headers.get('Authorization'), 'Bearer ' + token);
        assert.equal(headers.get('Sprites-Api-Version'), '2026-12-01');
        const sprite = client.created.find(s => url.startsWith('https://test.invalid/v1/sprites/' + s.name))!;
        const path = url.split(sprite.name)[1];
        switch (path) {
            case '': return Response.json({ name: sprite.name, backend: responses.backend });
            case '/checkpoint': return new Response(responses.checkpoint);
            case '/checkpoints/v1/restore':
                sprite.events.push('restore');
                sprite.files.clear();
                return new Response(responses.restore);
            case '/stop':
                assert.equal(JSON.parse(String(init.body)).cold, true);
                sprite.events.push('cold');
                sprite.bootId = randomUUID();
                return new Response(responses.stop);
            default: assert.fail(path);
        }
    });
    return { client, runtime, responses, calls, result };
}

test('stored version accepts only a numeric 1 or 2', () => {
    for (const version of [1, 2]) assert.equal(parseSpriteVersion({ version }), version);
    for (const setting of [null, {}, false, { version: '2' }, { version: 3 }, { version: 1, extra: true }]) {
        assert.throws(() => parseSpriteVersion(setting), /must be 1 or 2/);
    }
});

test('a saved switch preserves retained v2 results and reset but retires the idle v2 slot before v1 checkout', async t => {
    let version: SpriteVersion = 2;
    const { runtime, client, result } = fixture(t, async () => version);
    const retained = runtime.start(spec);
    await retained.wait();
    version = 1;
    client.setup = () => {};
    result.set('/opt/propr/result/status', Buffer.from('ok'));
    assert.equal((await retained.readFile!(WORKSPACE_TRANSPORT_RESULT_DIR + '/status'))?.toString(), 'ok');
    assert.deepEqual(client.deleted, []);
    await retained.release!();
    assert.ok(client.created[0].events.includes('cold'));
    const next = runtime.start(spec);
    await next.wait();
    assert.deepEqual(client.deleted, [client.created[0].name]);
    assert.ok(client.created[1].events.includes('checkpoint'));
    await next.release!();
    assert.ok(client.created[1].events.includes('restart'));
});

test('a settings outage refuses both a warm worker and an independent login before creating a Sprite', async t => {
    let available = true;
    const load = async (): Promise<SpriteVersion> => {
        if (!available) throw new Error('version unavailable');
        return 2;
    };
    const { runtime, client } = fixture(t, load);
    const login = new SpritesRuntime(client, { PROPR_SPRITES_TOKEN: token }, undefined, async () => []);
    t.after(() => login.close());
    const first = runtime.start(spec);
    await first.wait();
    await first.release!();
    available = false;
    await assert.rejects(runtime.start(spec).wait(), /version unavailable/);
    await assert.rejects(login.startLogin({ agentType: 'claude', command: ['claude'], directories: [], files: [],
        signal: AbortSignal.timeout(10_000) }), /version unavailable/);
    assert.equal(client.created.length, 1);
    assert.equal(client.created[0].launches.length, 1);
});

test('v2 restricted clone reads binary results, cold restores before reuse and never calls v1-only endpoints', async t => {
    const { client, runtime, calls, result } = fixture(t);
    const run = runtime.start(spec);
    assert.equal((await run.wait()).exitCode, 0);
    const sprite = client.created[0];
    assert.ok(!sprite.launches[0].includes(token));
    assert.ok(calls.includes('sudo -n mkdir -m 700 -- /var/tmp/propr-setup'));
    assert.ok(calls.includes('sudo -n rm -r -- /var/tmp/propr-setup'));
    assert.ok(calls.includes('mkdir -m 700 -- /opt/propr/inbox/untracked'));
    const read = (file: string) => run.readFile!(WORKSPACE_TRANSPORT_RESULT_DIR + '/' + file);
    const bytes = Buffer.from([0, 255, 13, 10, 128]);
    result.set('/opt/propr/result/result.bundle', bytes);
    assert.deepEqual(await read('result.bundle'), bytes);
    assert.equal(await read('status'), null);
    result.set('/opt/propr/result/status', Buffer.alloc(0));
    assert.deepEqual(await read('status'), Buffer.alloc(0));
    result.set('/opt/propr/result/status', 1);
    await assert.rejects(read('status'), /Failed to read Sprites 2 result/);
    const count = calls.length;
    assert.equal(await read('../status'), null);
    assert.equal(calls.length, count);
    await run.release!();
    assert.deepEqual(sprite.events, ['restore', 'restrict', 'launch', 'cold', 'restore', 'open']);
    const second = runtime.start(spec);
    await second.wait();
    assert.equal(client.created.length, 1);
    await second.release!();
});

test('Sprites 1 selected refuses a Sprite created on Sprites 2 before setup, with what to change', async t => {
    const { client, runtime, responses, calls } = fixture(t, async () => 1);
    responses.backend = 'sprites_2';
    await assert.rejects(runtime.start(spec).wait(), (error: Error) =>
        /created on Sprites 2, but Agent runtime settings select Sprites 1/.test(error.message) && !error.message.includes(token));
    assert.deepEqual(client.deleted, [client.created[0].name]);
    assert.equal(client.created[0].launches.length, 0);
    assert.deepEqual(calls, []);
});

for (const [step, response] of [
    ['backend', 'sprites_1'], ['checkpoint', '{"type":"info"}'], ['checkpoint', '{"type":"info","data":"  ID: v5"}\n{"type":"complete"}'],
    ['checkpoint', '{"type":"info","data":"  ID: v1"}\n{'], ['checkpoint', '{"type":"info","data":"  ID: v1"}'],
    ['checkpoint', '{"type":"complete","data":"checkpoint created"}'], ['restore', '{"type":"info"}'],
    ['restore', '{"type":"error","data":"worker-secret"}\n{"type":"complete"}'],
] as const) {
    test(`v2 rejects ${step} mismatch or truncation before use: ${response}`, async t => {
        const { client, runtime, responses, calls } = fixture(t);
        responses[step] = response;
        await assert.rejects(runtime.start(spec).wait(), (error: Error) => error.message.includes('Failed to provision') && !error.message.includes(token));
        assert.deepEqual(client.deleted, [client.created[0].name]);
        assert.equal(client.created[0].launches.length, 0);
        if (step === 'backend') assert.deepEqual(calls, []);
    });
}

test('v2 never recycles a warm-stopped Sprite', async t => {
    const { client, runtime, responses } = fixture(t);
    const run = runtime.start(spec);
    await run.wait();
    responses.stop = '{"type":"sprite_stopped","status":"warm_stopped"}';
    await run.release!();
    assert.ok(client.deleted.includes(client.created[0].name));
    assert.equal(client.created[0].events.at(-1), 'cold');
});

test('readback cannot hide v2 address rules behind the same domain and action', () => {
    const rule = { domain: 'example.org', action: 'allow' as const };
    const reported = { rules: [{ ...rule, address: '1.2.3.4', protocol: 'tcp', port: 443 }] };
    const emptyInclude = { rules: [{ ...rule, include: '' }] };
    assert.equal(sameSpriteNetworkPolicy(emptyInclude, { rules: [rule] }, 1), true);
    assert.equal(sameSpriteNetworkPolicy(emptyInclude, { rules: [rule] }, 2), false);
    assert.equal(sameSpriteNetworkPolicy(reported, { rules: [rule] }, 2), false);
});

function commandStreams() {
    return Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill() {}, close() { this.emit('closed'); },
    });
}

test('aborting a v2 exec bridge before spawn closes the command and handles late errors', async () => {
    const command = commandStreams();
    const closed = once(command, 'closed');
    const controller = new AbortController();
    const opening = openExecBridge({ spawn: () => command as never }, controller.signal);
    controller.abort();
    await assert.rejects(opening);
    await closed;
    command.emit('error', new Error('late disconnect'));
});

test('v2 login stages large credentials on stdin as node and discards the machine on failure', async () => {
    const content = Buffer.alloc(20_000, 42);
    const request = { agentType: 'claude' as const, command: ['claude', 'auth', 'login'], directories: [],
        signal: AbortSignal.timeout(10_000), files: [{ path: '/home/node/.claude/data', content }] };
    let discarded = 0;
    let fail = false;
    const sprite = {
        execFile: async (cmd: string, args: string[], options: { input: Buffer }) => {
            assert.equal(cmd, 'sudo');
            assert.deepEqual(args.slice(0, 3), ['-n', '/usr/local/bin/su-exec', 'node']);
            assert.deepEqual(args.slice(-2), [request.files[0].path, '600']);
            assert.ok(args.every(arg => Buffer.byteLength(arg) < 8192));
            assert.deepEqual(options.input, content);
            if (fail) throw new Error('sensitive output');
        },
        spawn: commandStreams,
    };
    const pool = { acquire: async () => ({ sprite, version: 2 }) as never, discard: async () => { discarded++; } };
    const login = await startSpriteLogin(pool, request);
    await login.close();
    fail = true;
    await assert.rejects(startSpriteLogin(pool, request), { message: 'Failed to stage Sprites 2 login file' });
    assert.equal(discarded, 2);
});

test('v2 organization capacity follows the existing provider capacity path', async t => {
    const { client, runtime } = fixture(t);
    client.createSprite = async () => { throw Object.assign(new Error('busy'), { statusCode: 429, errorCode: 'org_limit_exceeded' }); };
    await assert.rejects(runtime.start(spec).wait(), /Sprites provider is at capacity/);
    assert.deepEqual(client.deleted, []);
});
