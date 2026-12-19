import assert from 'node:assert/strict';
import { after, afterEach, describe, test } from 'node:test';
import { closeConnection, RemoteRunnerRuntime, shutdownQueue, type RemoteLoginProcess } from '@propr/core';
import { AGENT_LOGIN_DESCRIPTORS, createInProcessRunnerChannelPair, OPENCODE_LOGIN_COMPACT_ENV, RUNNER_PROTOCOL_VERSION } from '@propr/shared';
import type { FlatRequest } from '../requestTypes.js';
import { createAgentLoginRoutes } from '../routes/agentLoginRoutes.js';
import { AgentLoginConflictError, AgentLoginSessionManager } from '../services/agentLoginSessionManager.js';
import { agent, fakeChild, managers, managerWith, responseRecorder, runOpenCodeLoginFixture } from './agentLoginTestHelpers.js';

after(async () => { await shutdownQueue(); await closeConnection(); });
afterEach(async () => { await Promise.all(managers.splice(0).map(manager => manager.close())); });
const success = { stdout: '', stderr: '' };

async function confirm(manager: AgentLoginSessionManager) {
  const conflict = await manager.start(agent(), 'bob').catch(error => error);
  assert.ok(conflict instanceof AgentLoginConflictError && conflict.takeoverToken);
  return { takeOver: true, takeoverToken: conflict.takeoverToken };
}

test('the conflict describes only one login attempt; a new attempt needs fresh confirmation', async t => {
  const manager = new AgentLoginSessionManager({ runDocker: async () => success, spawnDocker: fakeChild });
  t.after(() => manager.close());
  const routes = createAgentLoginRoutes({ sessionManager: manager, resolveAgent: async () => agent() });
  async function start(body = {}) {
    const { response, record } = responseRecorder();
    await routes.startLogin({ params: { agentId: agent().id }, user: { username: 'bob' }, body } as unknown as FlatRequest, response);
    return record;
  }
  await manager.start(agent(), 'alice');
  const conflict = await start();
  assert.equal(conflict.status, 409);
  const info = conflict.body as { takeoverToken: string };
  assert.deepEqual(Object.keys(info).sort(), ['code', 'error', 'startedAt', 'takeoverToken']);
  assert.ok(info.takeoverToken);
  const choice = { takeOver: true, takeoverToken: info.takeoverToken };
  const replacement = await start(choice);
  assert.equal(replacement.status, 202);
  const refreshed = await start(choice);
  assert.equal(refreshed.status, 409);
  assert.notEqual((refreshed.body as typeof info).takeoverToken, info.takeoverToken);
  assert.equal(manager.get((replacement.body as { id: string }).id, 'bob').status, 'running');
});

for (const stage of ['resolve', 'image', 'create'] as const) {
  test('takeover waits for ' + stage + ' and never attaches the dismissed login', async t => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const calls: string[] = [];
    async function step(name: string) {
      calls.push(name);
      if (stage === name) { started.resolve(); await release.promise; }
    }
    const manager = new AgentLoginSessionManager({
      resolveRemoteLogin: async () => { await step('resolve'); return undefined; },
      runDocker: async ([cmd]) => { await step(cmd); return success; },
      spawnDocker: () => { calls.push('attach'); return fakeChild(); },
    });
    t.after(() => { release.resolve(); return manager.close(); });
    const first = manager.start(agent(), 'alice');
    await started.promise;
    const second = manager.start(agent(), 'bob', {}, await confirm(manager));
    await assert.rejects(manager.start(agent(), 'other'), AgentLoginConflictError);
    release.resolve();
    assert.equal((await first).status, 'cancelled');
    assert.equal((await second).status, 'running');
    const before = ['resolve', 'image', 'create'].slice(0, ['resolve', 'image', 'create'].indexOf(stage) + 1);
    if (stage === 'create') before.push('rm');
    assert.deepEqual(calls, [...before, 'resolve', 'image', 'create', 'attach']);
  });
}

test('a shared OpenCode data directory stays reserved throughout Docker removal', async t => {
  const first = agent({ type: 'opencode', configPath: '/tmp/test-login-store/a' });
  const second = agent({ type: 'opencode', configPath: '/tmp/test-login-store/b' });
  const removing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const manager = new AgentLoginSessionManager({
    runDocker: async ([cmd]) => {
      if (cmd === 'rm') { removing.resolve(); await finish.promise; }
      return success;
    },
    spawnDocker: fakeChild,
  });
  t.after(() => { finish.resolve(); return manager.close(); });
  const open = await manager.start(first, 'alice');
  const cancelled = manager.cancel(open.id, 'alice');
  await removing.promise;
  await assert.rejects(manager.start(second, 'bob'), AgentLoginConflictError);
  finish.resolve();
  await cancelled;
  assert.equal((await manager.start(second, 'bob')).status, 'running');
});

test('a remote runtime finishing startup after cancellation is closed before the replacement', async t => {
  const ready = Promise.withResolvers<RemoteLoginProcess>();
  const closed = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const calls: string[] = [];
  let remote = true;
  const manager = new AgentLoginSessionManager({
    resolveRemoteLogin: async () => remote ? { runtime: 'sprites', start: async () => ready.promise } : undefined,
    runDocker: async ([cmd]) => { calls.push(cmd); return success; },
    spawnDocker: fakeChild,
  });
  t.after(() => { released.resolve(); return manager.close(); });
  await manager.start(agent(), 'alice');
  remote = false;
  const next = manager.start(agent(), 'bob', {}, await confirm(manager));
  ready.resolve({
    location: 'test', write: async () => {}, onOutput: () => {}, exited: Promise.resolve(0),
    readFile: async () => undefined, kill: () => { calls.push('kill'); },
    close: async () => { calls.push('close'); closed.resolve(); await released.promise; },
  });
  await closed.promise;
  await assert.rejects(manager.start(agent(), 'other'), AgentLoginConflictError);
  released.resolve();
  assert.equal((await next).status, 'running');
  assert.deepEqual(calls, ['kill', 'close', 'image', 'create']);
});

test('Docker cleanup can be retried after the old terminal has expired', async t => {
  let removals = 0;
  let attached = 0;
  const manager = new AgentLoginSessionManager({
    sessionRetentionMs: 1,
    runDocker: async ([cmd]) => {
      if (cmd === 'rm') {
        if (++removals < 3) throw new Error('Docker unavailable');
        throw new Error('No such container');
      }
      return success;
    },
    spawnDocker: () => { attached++; return fakeChild(); },
  });
  t.after(() => manager.close());
  const first = await manager.start(agent(), 'alice');
  await manager.cancel(first.id, 'alice');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.throws(() => manager.get(first.id, 'alice'));
  await assert.rejects(manager.start(agent(), 'bob'), /Check the runtime/);
  assert.equal(attached, 1);
  assert.equal((await manager.start(agent(), 'bob')).status, 'running');
  assert.equal(removals, 3);
  assert.equal(attached, 2);
});

test('a vanished runner blocks another login only through the lease and disconnect grace', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const link = createInProcessRunnerChannelPair();
  const graceMs = 240_000;
  let leaseMs = 0;
  let releases = 0;
  let attempts = 0;
  // A login on a shared runner travels over its isolated login channel, never the worker channel.
  const loginChannel = async () => {
    if (++attempts > 1) throw new Error('Machine gone');
    setImmediate(() => link.runner.send({ type: 'hello', protocolVersion: RUNNER_PROTOCOL_VERSION, runnerId: 'pm-1', runs: [], reaped: [] }));
    return link.instance;
  };
  const runtime = new RemoteRunnerRuntime({
    runnerId: 'pm-1', graceMs, environment: {}, authorizeRunnerStart: async () => {},
    channel: async () => { throw new Error('A login must not open the worker channel'); },
    loginChannel,
  });
  link.runner.onMessage(message => {
    if (message.type !== 'request') return;
    if (message.request.op === 'start') leaseMs = message.request.leaseMs!;
    const result = message.request.op === 'capabilities' ? { interactiveStdin: true, transientInteractiveOutput: true } : {};
    link.runner.send({ type: 'response', id: message.id, ok: true, result });
  });
  const attached = Promise.withResolvers<void>();
  const manager = new AgentLoginSessionManager({
    resolveRemoteLogin: async () => leaseMs ? undefined : {
      runtime: 'remote',
      start: async request => {
        const process = await runtime.startLogin(request, {
          image: `registry.example/agent@sha256:${'a'.repeat(64)}`, onClose: async () => { releases++; },
        });
        attached.resolve();
        return process;
      },
    },
    runDocker: async () => success, spawnDocker: fakeChild,
  });
  t.after(async () => { await manager.close(); await runtime.close(); });
  const first = await manager.start(agent(), 'alice');
  await attached.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  link.runner.close('Machine gone');
  await manager.cancel(first.id, 'alice');
  t.mock.timers.tick(leaseMs + graceMs - 1);
  await assert.rejects(manager.start(agent(), 'bob'), /Check the runtime/);
  assert.equal(releases, 0);
  const before = attempts;
  t.mock.timers.tick(2);
  assert.equal((await manager.start(agent(), 'bob')).status, 'running');
  assert.equal(attempts, before, 'no more requests to the vanished machine');
  assert.equal(releases, 1);
});

test('a late remote cleanup remains reserved until a single shared retry succeeds', async t => {
  const started = Promise.withResolvers<RemoteLoginProcess>();
  const retry = Promise.withResolvers<void>();
  let closes = 0;
  let remote = true;
  const manager = new AgentLoginSessionManager({
    resolveRemoteLogin: async () => remote ? { runtime: 'sprites', start: async () => started.promise } : undefined,
    runDocker: async () => success, spawnDocker: fakeChild,
  });
  t.after(() => { retry.resolve(); return manager.close(); });
  await manager.start(agent(), 'alice');
  remote = false;
  const replacement = manager.start(agent(), 'bob', {}, await confirm(manager));
  started.resolve({
    location: 'test', write: async () => {}, onOutput: () => {}, exited: Promise.resolve(0),
    readFile: async () => undefined, kill: () => {},
    close: async () => { if (++closes === 1) throw new Error('Unavailable'); await retry.promise; },
  });
  await assert.rejects(replacement, /Check the runtime/);
  const resumed = Promise.allSettled([manager.start(agent(), 'bob'), manager.start(agent(), 'carol')]);
  retry.resolve();
  const result = await resumed;
  assert.equal(result.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(closes, 2);
});

describe('agent login controls', () => {
  test('prevents concurrent logins that write the same credential directory', async () => {
    const manager = managerWith(fakeChild());
    await manager.start(agent(), 'owner');

    await assert.rejects(
      manager.start(agent({ id: 'codex-2', alias: 'codex-2' }), 'owner'),
      (error: unknown) => error instanceof AgentLoginConflictError && /already open/.test(error.message) && Boolean(error.startedAt),
    );
  });

  test('takes over a login open elsewhere: the open one is cancelled and a new one starts', async () => {
    const children = [fakeChild(), fakeChild()];
    let killed = 0;
    children[0].kill = () => { killed++; return true; };
    let next = 0;
    const ids = ['first', 'second'];
    const manager = new AgentLoginSessionManager({
      id: () => ids[next],
      runDocker: async () => ({ stdout: '', stderr: '' }),
      spawnDocker: () => children[next++],
      sessionTimeoutMs: 60_000,
      sessionRetentionMs: 60_000,
    });
    managers.push(manager);
    await manager.start(agent(), 'alice');
    const conflict = await manager.start(agent(), 'bob').catch(error => error);
    assert.ok(conflict instanceof AgentLoginConflictError && conflict.takeoverToken);
    const second = await manager.start(agent(), 'bob', {}, { takeOver: true, takeoverToken: conflict.takeoverToken });
    assert.equal(second.id, 'second');
    assert.equal(second.status, 'running');
    const first = manager.get('first', 'alice');
    assert.equal(first.status, 'cancelled');
    assert.equal(first.error, 'Taken over by a new login');
    assert.equal(killed, 1);
  });

  test('OpenCode 2 compacts its login database only when a remote login asks it to', t => {
    const command = AGENT_LOGIN_DESCRIPTORS.opencode.command;
    const local = runOpenCodeLoginFixture(t, command);
    assert.equal(local('opencode v2.5.1'), 'auth login --standalone:choice');
    const remote = runOpenCodeLoginFixture(t, command, { [OPENCODE_LOGIN_COMPACT_ENV]: '1' });
    assert.equal(remote('opencode v2.5.1'),
      'auth login --standalone:choice | python3 -I -B /opt/propr/opencode-credentials.py compact /home/node/.local/share/opencode/opencode.db');
    // 1.x keeps its login in auth.json, and a failed login is not compacted.
    assert.equal(remote('1.14.0'), 'auth login:choice');
    assert.throws(() => remote('opencode v2.5.1', { LOGIN_EXIT: '3' }), (error: { status?: number; stdout?: string }) =>
      error.status === 3 && error.stdout === 'auth login --standalone:choice');
  });
});
