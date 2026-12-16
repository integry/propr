import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { after, test } from 'node:test';
import type { Request, Response } from 'express';
import { Server } from 'socket.io';
import { io as connect } from 'socket.io-client';
import { closeConnection, type RunnerStatusService } from '@propr/core';
import { RUNNER_UPDATE, type RunnerStatus, type RunnerUpdatePayload } from '@propr/shared';
import { SocketService } from '../services/socketService.js';
import { RUNNERS_ROOM, SocketSubscriptionManager } from '../services/socketSubscriptions.js';
import { RunnerMonitor } from '../services/runnerMonitor.js';
import { latestRunnerLoad } from '../services/runnerOperations.js';
import { createRunnerRoutes } from '../routes/runnerRoutes.js';
import { runnerStatusRows } from '../routes/statusRoutes.js';
import { healthFingerprint } from '../services/systemHealthWatcher.js';
import { addRunnerTools } from '../mcp/toolsRunners.js';
import { presentResult } from '../mcp/presentation.js';
import type { McpTool, ToolDeps } from '../mcp/tools.js';

after(async () => closeConnection());

function runner(overrides: Partial<RunnerStatus> = {}): RunnerStatus {
  return {
    id: 'gpu-box', kind: 'remote', builtIn: false, enabled: true, name: 'GPU box', os: 'linux', arch: 'amd64', emulated: false,
    connection: 'connected', lastSeenAt: null, capabilities: [], limits: { inferred: 4, inferredSource: null, operator: 2, effective: 2 },
    running: 2, waiting: 1, waitReasons: { globalLimit: 0, agentCeiling: 0, runnerLimit: 1, recovering: 0, starting: 0 },
    rate: null, rateSource: 'none', hourlyUsd: null, packages: null, load: null, enrolment: null, provider: null, machines: [],
    usedBy: ['claude-prod'], health: 'ok', atLimitSince: null, ...overrides,
  };
}

function recorder() {
  const record: { status: number; body?: unknown } = { status: 200 };
  const response = {
    status(code: number) { record.status = code; return response; },
    json(body: unknown) { record.body = body; return response; },
    end() { return response; },
  } as unknown as Response;
  return { record, response };
}

const admin = { id: '1', username: 'admin' };

function fakeOperations(calls: unknown[][]): RunnerStatusService {
  return {
    list: async () => [runner()],
    get: async (id: string) => runner({ id }),
    providerTypes: async () => [],
    setLimit: async (id: string, limit: unknown) => { calls.push(['limit', id, limit]); return runner({ id }); },
    setRate: async (id: string, rate: unknown) => { calls.push(['rate', id, rate]); return runner({ id }); },
    setProviderSettings: async (id: string, input: unknown, actor: unknown) => { calls.push(['settings', id, input, actor]); return { runner: runner({ id, kind: 'plugin' }), changed: true }; },
    setEnabled: async (id: string, enabled: boolean) => { calls.push(['enabled', id, enabled]); return runner({ id, enabled }); },
    addProviderRunner: async (input: unknown) => { calls.push(['provider', input]); return runner({ id: 'cloud', kind: 'plugin' }); },
    idForRemoteAdd: async (id: string) => id,
    defineRemoteRunner: async (created: { id: string }) => { calls.push(['define', created.id]); },
    testConnection: async (id: string) => ({ runner: id, ok: true, detail: 'connected', testedAt: 'now' }),
  } as unknown as RunnerStatusService;
}

test('the runner routes serve the status and apply limits, rates, enabled state and tests', async () => {
  const calls: unknown[][] = [];
  const service = {
    createRunner: async (_actor: unknown, input: { name: string; id?: string }) => ({
      runner: { id: input.id ?? 'new-box', kind: 'remote' }, enrolment: { token: 'prre_new-box.secret', expiresAt: '2026-12-13T13:00:00.000Z' },
    }),
  };
  const routes = createRunnerRoutes({ service: service as never, operations: fakeOperations(calls), environment: { API_PUBLIC_URL: 'https://propr.example.com' } });

  const status = recorder();
  await routes.status({} as Request, status.response);
  assert.equal((status.record.body as { runners: RunnerStatus[] }).runners[0].id, 'gpu-box');
  assert.equal((status.record.body as { atLimitAlertSeconds: number }).atLimitAlertSeconds, 300);

  const added = recorder();
  await routes.addRemote({ user: admin, body: { name: 'New box', id: 'new-box', sshTarget: 'ops@build-1' } } as unknown as Request, added.response);
  assert.equal(added.record.status, 201);
  const join = (added.record.body as { join: { command: string; sshCommand: string; token: string } }).join;
  assert.equal(join.token, 'prre_new-box.secret');
  assert.match(join.command, /^propr runner join 'https:\/\/propr\.example\.com' --token 'prre_new-box\.secret'/);
  assert.match(join.sshCommand, /^ssh ops@build-1 /);
  assert.deepEqual(calls.shift(), ['define', 'new-box'], 'agents can name the new runner');

  const unsetUrl = createRunnerRoutes({ service: service as never, operations: fakeOperations(calls), environment: {} });
  const refused = recorder();
  await unsetUrl.addRemote({ user: admin, body: { name: 'x' } } as unknown as Request, refused.response);
  assert.equal(refused.record.status, 409);

  const limit = recorder();
  await routes.setLimit({ user: admin, params: { runnerId: 'gpu-box' }, body: { limit: 3 } } as unknown as Request, limit.response);
  const missing = recorder();
  await routes.setLimit({ user: admin, params: { runnerId: 'gpu-box' }, body: {} } as unknown as Request, missing.response);
  assert.equal(missing.record.status, 400);
  await routes.setRate({ user: admin, params: { runnerId: 'gpu-box' }, body: { rate: null } } as unknown as Request, recorder().response);
  await routes.disable({ user: admin, params: { runnerId: 'gpu-box' }, body: {} } as unknown as Request, recorder().response);
  await routes.addProvider({ user: admin, body: { id: 'cloud', plugin: 'acme', provider: 'vm', maxMachines: 2 } } as unknown as Request, recorder().response);
  assert.deepEqual(calls, [
    ['limit', 'gpu-box', 3], ['rate', 'gpu-box', null], ['enabled', 'gpu-box', false],
    ['provider', { id: 'cloud', plugin: 'acme', provider: 'vm', maxMachines: 2 }],
  ]);
  const tested = recorder();
  await routes.test({ user: admin, params: { runnerId: 'gpu-box' } } as unknown as Request, tested.response);
  assert.equal((tested.record.body as { ok: boolean }).ok, true);

  const anonymous = recorder();
  await routes.setLimit({ params: { runnerId: 'gpu-box' }, body: { limit: 1 } } as unknown as Request, anonymous.response);
  assert.equal(anonymous.record.status, 401);
});

test('the settings route hands the body and the acting administrator to the service, and refuses anonymous or malformed requests', async () => {
  const calls: unknown[][] = [];
  const routes = createRunnerRoutes({ service: {} as never, operations: fakeOperations(calls), environment: {} });
  const body = { maxMachines: 3, minWarm: 0, settings: { serverType: 'cx32', location: 'hel1' } };
  const saved = recorder();
  await routes.setSettings({ user: admin, params: { runnerId: 'cloud' }, body } as unknown as Request, saved.response);
  assert.equal(saved.record.status, 200);
  assert.equal((saved.record.body as { changed: boolean }).changed, true);
  assert.deepEqual(calls, [['settings', 'cloud', body, admin]]);
  const anonymous = recorder();
  await routes.setSettings({ params: { runnerId: 'cloud' }, body } as unknown as Request, anonymous.response);
  assert.equal(anonymous.record.status, 401);
  const malformed = recorder();
  await routes.setSettings({ user: admin, params: { runnerId: 'cloud' }, body: [1] } as unknown as Request, malformed.response);
  assert.equal(malformed.record.status, 400);
  assert.equal(calls.length, 1);
});

test('only sockets that may see instance settings receive runner updates; loads are kept for the first read', async () => {
  const http = createServer();
  const io = new Server(http, { transports: ['websocket'] });
  const service = Object.create(SocketService.prototype);
  Object.assign(service, { io });
  const manager = new SocketSubscriptionManager({ getQueueDependencies: () => null, getQueueBroadcaster: () => null, taskWatcherManager: {} as never });
  let next = 0;
  io.on('connection', socket => {
    const permissions = next++ === 0 ? ['instance.manage_settings'] : [];
    socket.data.principal = { user: { id: `user-${next}` }, authorization: { permissions } };
    socket.data.revalidateAuthentication = async () => true;
    manager.setup(socket);
  });
  http.listen(0, '127.0.0.1'); await once(http, 'listening');
  const origin = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  const adminClient = connect(origin, { transports: ['websocket'] });
  await once(adminClient, 'connect');
  const memberClient = connect(origin, { transports: ['websocket'] });
  await once(memberClient, 'connect');
  try {
    adminClient.emit('subscribe:runners');
    const refused = once(memberClient, 'subscription:error');
    memberClient.emit('subscribe:runners');
    assert.deepEqual((await refused)[0], { event: 'subscribe:runners', code: 'FORBIDDEN' });
    while ((io.sockets.adapter.rooms.get(RUNNERS_ROOM)?.size ?? 0) < 1) await new Promise(resolve => setTimeout(resolve, 5));
    let memberGot = false;
    memberClient.on(RUNNER_UPDATE, () => { memberGot = true; });
    const received = once(adminClient, RUNNER_UPDATE);
    const load = { cpuCores: 1.5, cpuTotal: 8, memoryBytes: 1, memoryTotalBytes: 2, sampledAt: new Date().toISOString() };
    service.handleEvent('propr:events:runners', { eventType: RUNNER_UPDATE, runnerId: 'gpu-box', change: 'load', load, occurredAt: load.sampledAt });
    assert.equal(((await received)[0] as RunnerUpdatePayload).load?.cpuCores, 1.5);
    assert.equal(latestRunnerLoad('gpu-box')?.cpuCores, 1.5);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(memberGot, false);
  } finally {
    adminClient.close(); memberClient.close();
    await new Promise(resolve => io.close(() => resolve(undefined)));
  }
});

test('the monitor sends counts only on change, and zeroes a runner that left the ledger', async () => {
  const frames: RunnerUpdatePayload[] = [];
  let counts = [{ runner: 'gpu-box', running: 1, waiting: 0 }];
  let subscribers = true;
  const monitor = new RunnerMonitor({
    operations: () => ({ list: async () => [] }) as never, emit: frame => frames.push(frame), hasSubscribers: () => subscribers, readCounts: async () => counts,
  });
  await monitor.pollCounts();
  await monitor.pollCounts();
  counts = [];
  await monitor.pollCounts();
  subscribers = false;
  counts = [{ runner: 'gpu-box', running: 5, waiting: 5 }];
  assert.deepEqual(await monitor.pollCounts(), [], 'nobody watches');
  assert.deepEqual(frames.map(frame => [frame.change, frame.runnerId, frame.running, frame.waiting]), [['counts', 'gpu-box', 1, 0], ['counts', 'gpu-box', 0, 0]]);
});

test('status rows warn only for runners agents depend on, and runner health moves the health fingerprint', () => {
  const { rows, warnings } = runnerStatusRows([
    runner({ health: 'disconnected', connection: 'disconnected' }),
    runner({ id: 'spare', health: 'disconnected', usedBy: [] }),
    runner({ id: 'busy', health: 'at_limit', atLimitSince: '2026-12-13T11:00:00.000Z' }),
  ]);
  assert.deepEqual(rows.map(row => [row.id, row.health, row.effectiveLimit]), [['gpu-box', 'disconnected', 2], ['spare', 'disconnected', 2], ['busy', 'at_limit', 2]]);
  assert.deepEqual(warnings.map(warning => warning.type), ['runner_disconnected', 'runner_at_limit']);
  assert.match(warnings[0].message, /agents claude-prod depend on it/);
  const base = { timestamp: 'x', runners: [{ id: 'gpu-box', health: 'ok', connection: 'connected', running: 1 }] };
  assert.equal(healthFingerprint(base), healthFingerprint({ ...base, runners: [{ id: 'gpu-box', health: 'ok', connection: 'connected', running: 3 }] }), 'counts are not health');
  assert.notEqual(healthFingerprint(base), healthFingerprint({ ...base, runners: [{ id: 'gpu-box', health: 'disconnected', connection: 'disconnected' }] }));
});

test('the MCP runner tools list runners and set a limit under the operator permissions', async () => {
  const calls: unknown[][] = [];
  const tools: McpTool[] = [];
  addRunnerTools(tools, { db: {} as never, runnerOperations: fakeOperations(calls) } as unknown as ToolDeps);
  const list = tools.find(tool => tool.name === 'list_runners')!;
  const set = tools.find(tool => tool.name === 'set_runner_limit')!;
  assert.equal(list.permission, 'instance.manage_settings');
  assert.equal(list.readOnly, true);
  assert.equal(set.permission, 'instance.manage_members');
  const result = await list.run({ principal: {}, args: {} } as never);
  const summary = presentResult(list, {}, result.data as never, {} as never).summary;
  assert.equal(summary, '1 runner.');
  assert.ok(set.schema.safeParse({ idempotencyKey: 'key-12345', runner: 'gpu-box', limit: null }).success);
  assert.ok(!set.schema.safeParse({ idempotencyKey: 'key-12345', runner: 'gpu-box', limit: 0 }).success);
});
