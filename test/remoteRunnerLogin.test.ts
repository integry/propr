import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createInProcessRunnerChannelPair, RUNNER_PROTOCOL_VERSION, type InstanceSideChannel, type RunnerRequest, type RunnerRunEvent } from '../packages/shared/src/index.ts';
import { RemoteRunnerConnection, type RunnerRunListener } from '../packages/core/src/agents/runtime/remote/runnerConnection.ts';
import {
    MAX_PREATTACH_LOGIN_CHARS, RunnerLoginUnsupportedError, runnerLoginScript, runnerLoginSpec, startRunnerLogin, type RunnerLoginContext,
} from '../packages/core/src/agents/runtime/remote/remoteRunnerLogin.ts';

import { RemoteLoginCleanupError } from '../packages/core/src/agents/runtime/remoteLogin.ts';

const IMAGE = `registry.example/propr-agent@sha256:${'a'.repeat(64)}`;

function fakeConnection(options: { interactiveStdin?: boolean; transientInteractiveOutput?: boolean; ephemeral?: boolean; files?: Record<string, string> } = {}) {
    const requests: RunnerRequest[] = [];
    const listeners = new Map<string, RunnerRunListener>();
    let offset = 0;
    const connection = {
        connected: true, reapedRun: () => undefined,
        hello: { type: 'hello', protocolVersion: 2, runnerId: 'pm-1', runs: [], reaped: [], ...(options.ephemeral ? { ephemeral: true } : {}) },
        ensure: async () => ({}) as never,
        register: (runId: string, listener: RunnerRunListener) => { listeners.set(runId, listener); },
        unregister: (runId: string) => { listeners.delete(runId); },
        request: async (request: RunnerRequest) => {
            requests.push(request);
            switch (request.op) {
                case 'capabilities': return { interactiveStdin: options.interactiveStdin ?? true, transientInteractiveOutput: options.transientInteractiveOutput ?? true };
                case 'start': return { runId: request.runId, container: 'c', leaseExpiresAt: Date.now() + 60_000 };
                case 'write-stdin': return { written: Buffer.from(request.dataBase64 ?? '', 'base64').length };
                case 'collect': return { files: (request.files ?? []).map(path => ({ path, contentBase64: options.files?.[path] ? Buffer.from(options.files[path]).toString('base64') : null })) };
                case 'remove': return { removed: true };
                case 'stop': return { exitCode: 143 };
                default: return {};
            }
        },
    };
    const emit = (runId: string, event: RunnerRunEvent) => { listeners.get(runId)!.onEvent(event, offset, ++offset); };
    return { connection: connection as unknown as RunnerLoginContext['connection'], requests, listeners, emit };
}

const request = (signal = new AbortController().signal) => ({
    agentType: 'opencode' as const, command: ['/bin/sh', '-c', 'opencode auth login'], environment: { OPENCODE_X: '1' },
    directories: ['/home/node/.config/opencode', '/home/node/.local/share/opencode'], signal,
});

test('the login runs as the agent user under script, with only the login environment and no uploads', () => {
    const spec = runnerLoginSpec('login-1', IMAGE, request());
    assert.equal(spec.user, 'node');
    assert.equal(spec.entrypoint, '/bin/sh');
    assert.equal(spec.stdin, true);
    assert.deepEqual(spec.workspace, { mode: 'none' });
    assert.deepEqual(spec.mounts, []);
    assert.deepEqual(spec.env, []);
    const script = runnerLoginScript(request());
    assert.match(script, /mkdir -p -m 700 '\/home\/node\/\.config\/opencode' '\/home\/node\/\.local\/share\/opencode'/);
    assert.match(script, /exec script --echo=never -qfec '.*stty cols 1000 rows 40.*env.*-i.*OPENCODE_X=1.*HOME=\/home\/node.*opencode auth login/s);
    assert.throws(() => runnerLoginScript({ ...request(), directories: ['/etc/x'] }), /Invalid remote login path/);
});

test('a login streams output, forwards input, reads the login files back and removes the run', async () => {
    const fake = fakeConnection({ ephemeral: true, files: { '/home/node/.local/share/opencode/auth.json': '{"openai":{}}' } });
    const authorized: Array<[string, boolean]> = [];
    let closed = 0;
    const progress: string[] = [];
    const login = await startRunnerLogin({
        connection: fake.connection, runnerId: 'pm-1', image: IMAGE, location: 'runner flym2 (machine runner pm-1)',
        authorize: async (runId, ephemeral) => { authorized.push([runId, ephemeral]); },
        onClose: async () => { closed++; },
    }, { ...request(), onProgress: line => progress.push(line) });
    const start = fake.requests.find(item => item.op === 'start');
    assert.ok(start && start.op === 'start');
    assert.equal(start.interactiveStdin, true);
    assert.deepEqual(start.files, []);
    assert.deepEqual(authorized, [[start.runId, true]], 'an ephemeral runner records its one run');
    assert.equal(login.location, 'runner flym2 (machine runner pm-1)');
    assert.ok(progress.some(line => line.includes('Starting the login on runner pm-1')));

    // Output that arrives before the session listens is kept for it.
    fake.emit(start.runId, { kind: 'output', stream: 'stdout', streamOffset: 0, dataBase64: Buffer.from('Select provider\n').toString('base64') });
    const seen: string[] = [];
    login.onOutput(chunk => seen.push(chunk));
    fake.emit(start.runId, { kind: 'output', stream: 'stdout', streamOffset: 16, dataBase64: Buffer.from('Paste the code: ').toString('base64') });
    assert.equal(seen.join(''), 'Select provider\nPaste the code: ');

    await login.write('abc\r');
    const write = fake.requests.find(item => item.op === 'write-stdin');
    assert.ok(write && write.op === 'write-stdin');
    assert.equal(Buffer.from(write.dataBase64!, 'base64').toString(), 'abc\r');

    fake.emit(start.runId, { kind: 'lifecycle', state: 'exited', exitCode: 0 });
    assert.equal(await login.exited, 0);
    assert.equal((await login.readFile('/home/node/.local/share/opencode/auth.json'))?.toString(), '{"openai":{}}');
    assert.equal(await login.readFile('/home/node/.config/opencode/missing.json'), undefined);
    await assert.rejects(login.readFile('/etc/passwd'), /Invalid remote login path/);

    await login.close();
    await login.close();
    assert.equal(fake.requests.filter(item => item.op === 'remove').length, 1);
    assert.equal(closed, 1, 'the machine is released once');
    assert.equal(fake.listeners.size, 0);
});

test('retry removes only the original run before releasing its machine', async () => {
    const fake = fakeConnection();
    const original = fake.connection.request.bind(fake.connection);
    const removed: string[] = [];
    let released = 0;
    (fake.connection as { request: unknown }).request = async (item: RunnerRequest) => {
        if (item.op === 'remove') {
            if (removed.push(item.runId) === 1) throw new Error('Unknown runner operation');
            return { removed: false }; // Already gone.
        }
        return original(item as never);
    };
    const login = await startRunnerLogin({ connection: fake.connection, runnerId: 'fixture', image: IMAGE,
        authorize: async () => {}, onClose: async () => { released++; } }, request());
    const outcome = await login.close().catch(error => error);
    assert.ok(outcome instanceof RemoteLoginCleanupError);
    assert.equal(fake.listeners.size, 0);
    assert.equal(released, 0);
    await outcome.retry();
    assert.equal(removed.length, 2);
    assert.equal(removed[0], removed[1]);
    assert.equal(released, 1);
});

test('a removal event at the spool end confirms cleanup even when the reply is lost', async t => {
    const link = createInProcessRunnerChannelPair();
    const connection = new RemoteRunnerConnection({ runnerId: 'fixture', channel: async () => link.instance });
    t.after(() => connection.close());
    let releases = 0;
    link.runner.onMessage(message => {
        if (message.type !== 'request') return;
        if (message.request.op === 'remove') {
            link.runner.send({ type: 'event', runId: message.request.runId, offset: 0, end: 0,
                event: { kind: 'lifecycle', state: 'removed' } });
            return;
        }
        const result = message.request.op === 'capabilities' ? { interactiveStdin: true, transientInteractiveOutput: true } : {};
        link.runner.send({ type: 'response', id: message.id, ok: true, result });
    });
    setImmediate(() => link.runner.send({ type: 'hello', protocolVersion: RUNNER_PROTOCOL_VERSION, runnerId: 'fixture', runs: [], reaped: [] }));
    const login = await startRunnerLogin({ connection, runnerId: 'fixture', image: IMAGE,
        authorize: async () => {}, onClose: async () => { releases++; } }, request());
    await login.close();
    assert.equal(releases, 1);
});

test('a reap during a cleanup retry confirms removal despite a rejected request', async () => {
    const fake = fakeConnection();
    let released = 0;
    const login = await startRunnerLogin({ connection: fake.connection, runnerId: 'fixture', image: IMAGE,
        authorize: async () => {}, onClose: async () => { released++; } }, request());
    const [runId] = fake.listeners.keys();
    fake.listeners.get(runId)!.onReconnected?.(undefined, 0, undefined);
    await assert.rejects(login.exited, /no longer has/);
    fake.connection.request = async () => { throw new Error('Unavailable'); };
    const cleanup = await login.close().catch(error => error);
    assert.ok(cleanup instanceof RemoteLoginCleanupError);
    assert.equal(released, 0, 'a missing run in hello alone does not confirm removal');
    fake.connection.request = async () => {
        fake.listeners.get(runId)!.onReaped!({ runId, reason: 'lease-expired', leaseExpiredAt: 1, reapedAt: 2, whileDown: false });
        throw new Error('Reply lost');
    };
    await cleanup.retry();
    assert.equal(released, 1);
    assert.equal(fake.listeners.size, 0);
});

test('a connected removal failure stays reserved until the original run is reaped', async t => {
    t.mock.timers.enable({ apis: ['Date'] });
    const fake = fakeConnection();
    let releases = 0;
    const login = await startRunnerLogin({ connection: fake.connection, runnerId: 'fixture', image: IMAGE,
        authorize: async () => {}, onClose: async () => { releases++; } }, request());
    const [runId] = fake.listeners.keys();
    fake.emit(runId, { kind: 'lifecycle', state: 'exited', exitCode: 0 });
    fake.connection.request = async () => { throw new Error('Backend could not remove the container'); };
    const cleanup = await login.close().catch(error => error);
    assert.ok(cleanup instanceof RemoteLoginCleanupError);
    t.mock.timers.tick(60 * 60_000);
    await assert.rejects(cleanup.retry(), RemoteLoginCleanupError);
    assert.equal(releases, 0);
    fake.connection.reapedRun = id => id === runId
        ? { runId, reason: 'lease-expired', leaseExpiredAt: 1, reapedAt: 2, whileDown: true } : undefined;
    await Promise.all([cleanup.retry(), cleanup.retry()]);
    assert.equal(releases, 1);
});

test('a runner without interactive stdin refuses the login before anything starts, saying how to fix it', async () => {
    const fake = fakeConnection({ interactiveStdin: false });
    await assert.rejects(startRunnerLogin({ connection: fake.connection, runnerId: 'old', image: IMAGE, authorize: async () => {} }, request()),
        (error: Error) => error instanceof RunnerLoginUnsupportedError && /Update the runner/.test(error.message) && /Paste a key or token/.test(error.message));
    assert.ok(!fake.requests.some(item => item.op === 'start'));
});

test('an older interactive runner without transient output is refused before it starts a login', async () => {
    const fake = fakeConnection({ interactiveStdin: true, transientInteractiveOutput: false });
    await assert.rejects(startRunnerLogin({ connection: fake.connection, runnerId: 'old', image: IMAGE, authorize: async () => {} }, request()),
        (error: Error) => error instanceof RunnerLoginUnsupportedError && /private interactive login/.test(error.message));
    assert.deepEqual(fake.requests.map(item => item.op), ['capabilities']);
});

test('the owner attaches to a bounded terminal buffer, with a clear truncation notice', async () => {
    const fake = fakeConnection();
    const login = await startRunnerLogin({ connection: fake.connection, runnerId: 'fixture', image: IMAGE, authorize: async () => {} }, request());
    try {
        const start = fake.requests.find(item => item.op === 'start');
        assert.ok(start && start.op === 'start');
        const early = `early fixture prompt ${'x'.repeat(MAX_PREATTACH_LOGIN_CHARS)}`;
        const recent = 'recent fixture prompt';
        fake.emit(start.runId, { kind: 'output', stream: 'stdout', streamOffset: 0, dataBase64: Buffer.from(early).toString('base64') });
        fake.emit(start.runId, { kind: 'output', stream: 'stdout', streamOffset: early.length, dataBase64: Buffer.from(recent).toString('base64') });
        const seen: string[] = [];
        login.onOutput(chunk => seen.push(chunk));
        assert.deepEqual(seen, ['[Earlier login output was dropped.]\n', (early + recent).slice(-MAX_PREATTACH_LOGIN_CHARS)]);
        fake.emit(start.runId, { kind: 'output', stream: 'stdout', streamOffset: early.length + recent.length,
            dataBase64: Buffer.from('later fixture feedback').toString('base64') });
        assert.equal(seen.at(-1), 'later fixture feedback');
        fake.emit(start.runId, { kind: 'truncated', droppedBytes: 120 });
        assert.equal(seen.at(-1), '[Earlier login output was dropped.]\n');
    } finally { await login.close(); }
});

test('a refused start removes the run and releases the machine; cancelling stops a started login', async () => {
    const fake = fakeConnection();
    const original = fake.connection.request.bind(fake.connection);
    let closed = 0;
    (fake.connection as { request: unknown }).request = async (item: RunnerRequest) => {
        if (item.op === 'start') throw new Error('Image is not present');
        return original(item as never);
    };
    await assert.rejects(startRunnerLogin({ connection: fake.connection, runnerId: 'r', image: IMAGE, authorize: async () => {}, onClose: async () => { closed++; } }, request()), /not present/);
    assert.equal(closed, 1);

    const next = fakeConnection();
    const abort = new AbortController();
    const login = await startRunnerLogin({ connection: next.connection, runnerId: 'r', image: IMAGE, authorize: async () => {} }, request(abort.signal));
    abort.abort();
    assert.ok(next.requests.some(item => item.op === 'stop'));
    await login.close();
    await assert.rejects(login.exited, /closed/);
});

function delayedStart() {
    const fake = fakeConnection();
    const started = Promise.withResolvers<Extract<RunnerRequest, { op: 'start' }>>();
    const reply = Promise.withResolvers<{ runId: string; container: string; leaseExpiresAt: number }>();
    const delegate = fake.connection.request.bind(fake.connection);
    (fake.connection as { request: unknown }).request = async (item: RunnerRequest) => {
        if (item.op !== 'start') return delegate(item as never);
        fake.requests.push(item);
        started.resolve(item);
        return reply.promise;
    };
    return { ...fake, started: started.promise, accept(runId: string) { reply.resolve({ runId, container: 'fixture', leaseExpiresAt: Date.now() + 3000 }); } };
}

test('the startup lease is renewed before the slow Start reply, and stops renewing on close', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 0 });
    const fake = delayedStart();
    let closed = 0;
    const pending = startRunnerLogin({ connection: fake.connection, runnerId: 'fixture', image: IMAGE, leaseMs: 3000,
        authorize: async () => {}, onClose: async () => { closed++; } }, request());
    const start = await fake.started;
    for (let second = 0; second < 4; second++) {
        t.mock.timers.tick(1000);
        await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.equal(Date.now(), 4000, 'longer than the initial lease');
    assert.deepEqual(fake.requests.filter(item => item.op === 'renew-lease'), Array.from({ length: 4 }, () =>
        ({ op: 'renew-lease', runId: start.runId, leaseMs: 3000 })));
    fake.accept(start.runId);
    const login = await pending;
    await Promise.all([login.close(), login.close()]);
    t.mock.timers.tick(6000);
    assert.equal(fake.requests.filter(item => item.op === 'renew-lease').length, 4);
    assert.equal(fake.requests.filter(item => item.op === 'remove').length, 1);
    assert.equal(closed, 1);
});

test('cancelling while a Start reply is pending removes and releases immediately, even if the reply arrives later', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const fake = delayedStart();
    const abort = new AbortController();
    let closed = 0;
    const pending = startRunnerLogin({ connection: fake.connection, runnerId: 'fixture', image: IMAGE, leaseMs: 3000,
        authorize: async () => {}, onClose: async () => { closed++; } }, request(abort.signal));
    const refused = assert.rejects(pending, /fixture cancellation/);
    const start = await fake.started;
    abort.abort(new Error('fixture cancellation'));
    await refused;
    assert.deepEqual(fake.requests, fake.requests.slice(0, 2).concat({ op: 'remove', runId: start.runId }));
    assert.equal(fake.listeners.size, 0);
    assert.equal(closed, 1);
    fake.accept(start.runId);
    t.mock.timers.tick(6000);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(fake.requests.map(item => item.op), ['capabilities', 'start', 'remove']);
    assert.equal(closed, 1, 'a late Start reply does not reopen or clean up the session again');
});

test('replacing the negotiated channel during authorization refuses the login before Start', async t => {
    const frames: string[][] = [];
    const connection = new RemoteRunnerConnection({
        runnerId: 'fixture',
        channel: async () => {
            const link = createInProcessRunnerChannelPair();
            const ephemeral = frames.length === 0;
            const operations: string[] = [];
            frames.push(operations);
            link.runner.onMessage(message => {
                if (message.type !== 'request') return;
                operations.push(message.request.op);
                const result = message.request.op === 'capabilities' ? { interactiveStdin: true, transientInteractiveOutput: true } : {};
                link.runner.send({ type: 'response', id: message.id, ok: true, result });
            });
            setImmediate(() => link.runner.send({ type: 'hello', protocolVersion: RUNNER_PROTOCOL_VERSION, runnerId: 'fixture', runs: [], reaped: [], ephemeral }));
            return link.instance;
        },
    });
    t.after(() => connection.close());
    const original = await connection.ensure();
    let closed = 0;
    await assert.rejects(startRunnerLogin({
        connection, runnerId: 'fixture', image: IMAGE,
        authorize: async (_, ephemeral) => {
            assert.equal(ephemeral, true);
            connection.drop();
            await connection.ensure();
        },
        onClose: async () => { closed++; },
    }, { ...request(), command: ['fixture'] }), /connection changed/i);
    assert.deepEqual(frames, [['capabilities'], []], 'the replacement receives neither Start nor cleanup for an unstarted run');
    assert.equal(closed, 1);
    await assert.rejects(connection.request<'capabilities'>({ op: 'capabilities' }, { expectedChannel: original }), /connection changed/i);
    await connection.request<'capabilities'>({ op: 'capabilities' });
    assert.deepEqual(frames, [['capabilities'], ['capabilities']], 'an ordinary request still uses the replacement');
});

test('cancellation during authorization releases the login without waiting for or acting on a late grant', async () => {
    const fake = fakeConnection({ ephemeral: true });
    const abort = new AbortController();
    const entered = Promise.withResolvers<void>();
    const grant = Promise.withResolvers<void>();
    let closed = 0;
    const pending = startRunnerLogin({
        connection: fake.connection, runnerId: 'fixture', image: IMAGE,
        authorize: async () => { entered.resolve(); await grant.promise; },
        onClose: async () => { closed++; },
    }, { ...request(abort.signal), command: ['fixture'] });
    const refused = assert.rejects(pending, /fixture cancellation/);
    await entered.promise;
    abort.abort(new Error('fixture cancellation'));
    const cancelledBeforeGrant = await Promise.race([
        refused.then(() => true),
        new Promise<boolean>(resolve => setImmediate(() => resolve(false))),
    ]);
    grant.resolve();
    await refused;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(cancelledBeforeGrant, true);
    assert.equal(closed, 1);
    assert.equal(fake.listeners.size, 0);
    assert.deepEqual(fake.requests.map(item => item.op), ['capabilities']);
});

test('a cancelled Start waiting for a handshake is not later sent on the shared runner connection', async t => {
    const link = createInProcessRunnerChannelPair();
    const available = Promise.withResolvers<InstanceSideChannel>();
    const connection = new RemoteRunnerConnection({ runnerId: 'fixture', channel: () => available.promise });
    t.after(() => connection.close());
    const frames: RunnerRequest[] = [];
    link.runner.onMessage(message => { if (message.type === 'request') frames.push(message.request); });
    const abort = new AbortController();
    const waiting = connection.request<'start'>({
        op: 'start', runId: 'login-fixture', spec: runnerLoginSpec('login-fixture', IMAGE, request()),
        files: [], interactiveStdin: true,
    }, { signal: abort.signal });
    abort.abort(new Error('fixture cancellation'));
    await assert.rejects(waiting, /fixture cancellation/);
    available.resolve(link.instance);
    await new Promise<void>(resolve => setImmediate(resolve));
    link.runner.send({ type: 'hello', protocolVersion: RUNNER_PROTOCOL_VERSION, runnerId: 'fixture', runs: [], reaped: [] });
    await connection.ensure();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(frames, [], 'a login cancelled before transport readiness has no late side effect');
});
