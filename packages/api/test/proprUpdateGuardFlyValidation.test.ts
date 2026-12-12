/**
 * #4118, Fly validation of the automatic rollback (G1, G2, G4, G5):
 *
 *  - G1: the Machines API lists only a Machine's last 5 events, so a crash
 *    loop (exit, restart, start per cycle) never shows more than 2 exits at
 *    once; the guard counts the exits it saw across reads.
 *  - G2: a Machine read before Fly applied the rollback's restore-only boot
 *    (still on the update's image, with no plan) is not a rollback put back.
 *  - G5: an instance that hangs (accepts connections, never answers) gets
 *    nothing replayed to it; every request through the guard is answered at
 *    once.
 *  - G4: the administrators told about an automatic rollback include the
 *    bootstrap administrators of PROPR_ADMIN_USERS; with nobody to tell, the
 *    record stays pending.
 *
 * Run with: NODE_ENV=test npx tsx --test packages/api/test/proprUpdateGuardFlyValidation.test.ts
 */
import assert from 'node:assert/strict';
import { request, type IncomingHttpHeaders, type Server } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import type { Knex } from 'knex';
import {
  buildFlyMachineImageUpdate,
  buildFlyMachineRollbackSwitch,
  flyRollbackRestorePlan,
  type FlyMachineEvent,
  type FlyMachineImageUpdate,
  type FlyMachineSnapshot,
} from '@propr/shared';
import {
  GUARD_LISTENING_CHECK,
  buildRollbackGuardMachine,
  createFlyExitLedger,
  createRollbackGuard,
  flyMachineFailedExitsSince,
  hashRollbackKey,
  type RollbackGuardConfig,
  type RollbackGuardDeps,
} from '../services/proprUpdate/rollbackGuard.js';
import { instanceProbes, serveRollbackGuard } from '../services/proprUpdate/rollbackGuardServer.js';
import { notifyAdministratorsOfFlyUpdate } from '../services/proprUpdate/flyUpdateNotice.js';
import { notifyFlyUpdateOutcome } from '../services/proprUpdate/reconcileAtBoot.js';
import { createUpdateStore } from '../services/proprUpdate/updateStore.js';

const OLD = 'docker.io/propr/app:0.9.91@sha256:' + '1a'.repeat(32);
const NEW = 'docker.io/propr/app:0.9.92@sha256:' + '2b'.repeat(32);
const SERVICE = { protocol: 'tcp', internal_port: 4000, ports: [{ port: 443, handlers: ['tls', 'http'] }] };
const START = Date.parse('2026-12-09T18:00:00.000Z');
const KEY = 'one-time-key';

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const exitEvent = (at: number, code: number, requested = false): FlyMachineEvent => ({
  type: 'exit', status: 'stopped', source: 'flyd', timestamp: at,
  request: { exit_event: { exit_code: code, requested_stop: requested, restarting: !requested } },
});

function harness(probes: Partial<Pick<RollbackGuardDeps, 'instanceVersion' | 'instanceHealthy' | 'instanceReachable'>> = {}) {
  let clock = START;
  let healthy = false;
  let machine: FlyMachineSnapshot = { id: 'm-1', state: 'started', instance_id: 'inst-1', config: { image: OLD, services: [SERVICE], metadata: {} } };
  const updates: FlyMachineImageUpdate['body'][] = [];
  const logs: string[] = [];
  const config: RollbackGuardConfig = {
    app: 'my-propr', machineId: 'm-1', fromImage: OLD, toImage: NEW, fromVersion: '0.9.91', toVersion: '0.9.92',
    keyHash: hashRollbackKey(KEY), port: 4000, deadlineAt: START + 30 * 60_000,
  };
  const guard = createRollbackGuard({
    config,
    client: {
      getMachine: async () => structuredClone(machine),
      updateMachine: async body => { updates.push(body); return { ...machine, config: body.config }; },
    },
    token: { secretName: 'PROPR_FLY_UPDATE_TOKEN' },
    instanceVersion: probes.instanceVersion ?? (async () => null),
    instanceHealthy: probes.instanceHealthy ?? (async () => healthy),
    instanceReachable: probes.instanceReachable ?? (async () => false),
    now: () => clock,
    log: message => logs.push(message),
  });
  return {
    guard, updates, logs,
    advance: (ms: number) => { clock += ms; },
    now: () => clock,
    machine: () => machine,
    setMachine: (value: FlyMachineSnapshot) => { machine = value; },
    setHealthy: (value: boolean) => { healthy = value; },
  };
}

describe('a crash loop is counted across reads of the Machine (G1)', () => {
  test('the ledger counts each exit once, however often a window lists it', () => {
    const ledger = createFlyExitLedger();
    const window1: FlyMachineSnapshot = { id: 'm', events: [exitEvent(3_000, 1), { type: 'start', timestamp: 2_000 }, exitEvent(1_000, 1)] };
    const window2: FlyMachineSnapshot = { id: 'm', events: [exitEvent(5_000, 1), exitEvent(4_000, 0), exitEvent(3_500, 1, true), exitEvent(3_000, 1)] };
    ledger.observe(window1);
    ledger.observe(window1);
    ledger.observe(window2);
    assert.equal(ledger.countSince(0), 3, 'exits 1, 3 and 5 s; an exit 0 and a requested stop are not failures');
    assert.equal(ledger.countSince(2_000), 2);
  });

  test('a long crash loop whose every read lists only the last 5 events is rolled back at the third exit', async () => {
    const g = harness();
    // The instance switches its own Machine; Fly stops it for that (a requested stop, never counted).
    const history: FlyMachineEvent[] = [exitEvent(g.now(), 143, true)];
    g.setMachine({ ...g.machine(), config: buildFlyMachineImageUpdate(g.machine(), NEW).body.config, events: history.slice(0, 5) });
    // One crash cycle took about 15 s on Fly: exit, then restart, then start. Read as the guard's server does:
    // sampling every 2.5 s, a watch step every 5 s.
    let thirdExitAt: number | null = null;
    let exits = 0;
    for (let step = 0; step < 60 && g.updates.length === 0; step++) {
      g.advance(2_500);
      const at = g.now();
      const phase = step % 6;
      if (phase === 0) {
        history.unshift(exitEvent(at, 1));
        exits += 1;
        if (exits === 3) thirdExitAt = at;
      }
      if (phase === 1) history.unshift({ type: 'restart', status: 'starting', source: 'flyd', timestamp: at });
      if (phase === 2) history.unshift({ type: 'start', status: 'started', source: 'flyd', timestamp: at });
      g.setMachine({ ...g.machine(), events: history.slice(0, 5) });
      assert.ok(flyMachineFailedExitsSince(g.machine(), 0) <= 2, 'no single read ever shows 3 exits');
      await g.guard.sample();
      if (step % 2 === 1) await g.guard.watch();
    }
    assert.equal(g.updates.length, 1, 'rolled back by itself');
    assert.ok(thirdExitAt !== null && g.now() - thirdExitAt <= 5_000, 'at the watch step after the third exit, not at the 10-minute deadline');
    const plan = flyRollbackRestorePlan(g.updates[0].config);
    assert.equal(plan?.toImage, OLD);
    assert.match(plan?.automatic?.reason ?? '', /crashed 3 times/);
  });
});

describe('a rollback is failed only once its restore-only boot was seen and then left (G2)', () => {
  test('a Machine read before Fly applied the restore-only boot is not a rollback put back', async () => {
    const g = harness();
    g.setMachine({ ...g.machine(), config: buildFlyMachineImageUpdate(g.machine(), NEW).body.config });
    const onUpdate = g.machine();
    const status = async () => ((await g.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback/status', body: { key: KEY } })).body as {
      rollback: { phase: string } | null;
    }).rollback?.phase;
    assert.equal((await g.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback', body: { key: KEY } })).status, 202);
    // Fly accepted the update, but the Machine still reads as it was: on the update's image, with no plan.
    assert.equal(await status(), 'rolling_back');
    g.advance(2_000);
    await g.guard.sample();
    assert.equal(await g.guard.watch(), false);
    assert.equal(await status(), 'rolling_back', 'still not failed on later reads');
    assert.equal(g.logs.some(line => /was not made/.test(line)), false, 'no false failure logged');
    // Then the restore-only boot is set up, restores the database and switches: rolled back.
    g.setMachine({ ...onUpdate, config: g.updates[0].config });
    assert.equal(await status(), 'rolling_back');
    // The restore-only boot's own switch to the previous image (not imported from the update helpers: they keep the process up).
    g.setMachine({ ...onUpdate, config: buildFlyMachineRollbackSwitch({ id: 'm-1', config: g.updates[0].config }, OLD).body.config });
    g.setHealthy(true);
    assert.equal(await status(), 'rolled_back');
  });
});

describe('the guard Machine takes traffic only once it listens', () => {
  test('joins only the service on the port it listens on, with a TCP check of its own instead of the instance health check', () => {
    const http = { ...SERVICE, checks: [{ type: 'http', port: 4000, path: '/health' }] };
    const metrics = { protocol: 'tcp', internal_port: 9091, ports: [{ port: 9091, handlers: ['http'] }] };
    const machine: FlyMachineSnapshot = { id: 'm-1', config: { image: OLD, services: [http, metrics] } };
    const config = { app: 'my-propr', machineId: 'm-1', fromImage: OLD, toImage: NEW, fromVersion: '0.9.91', toVersion: '0.9.92', keyHash: hashRollbackKey(KEY), deadlineAt: START };
    const built = buildRollbackGuardMachine({ machine, token: { secretName: 'PROPR_FLY_UPDATE_TOKEN' }, config });
    const services = (built?.body.config as { services: Array<{ internal_port: number; checks: unknown }> }).services;
    assert.deepEqual(services.map(service => service.internal_port), [4000], 'a port the guard does not answer on would only take traffic from the instance');
    assert.deepEqual(services[0].checks, [GUARD_LISTENING_CHECK]);
    assert.equal(GUARD_LISTENING_CHECK.type, 'tcp');
  });
});

/** A server that accepts connections and never answers: an instance that hangs rather than refusing. */
async function hangingServer(): Promise<{ port: number; close(): void }> {
  const sockets: Socket[] = [];
  const server = createNetServer(socket => { sockets.push(socket); socket.on('error', () => undefined); });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

interface Answer { status: number; ms: number; headers: IncomingHttpHeaders; body: string }

function send(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Answer> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: options.method ?? 'GET', headers: options.headers }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, ms: Date.now() - startedAt, headers: res.headers, body }));
    });
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

describe('an instance that hangs gets nothing replayed to it (G5)', () => {
  test('over HTTP: page loads, API calls, assets, the service worker and large bodies are all answered at once', async () => {
    const hung = await hangingServer();
    const g = harness(instanceProbes(`http://127.0.0.1:${hung.port}/health`));
    const server: Server = serveRollbackGuard(g.guard, {
      port: 0, host: '127.0.0.1', watchIntervalMs: 60_000, sampleIntervalMs: 60_000, exit: () => undefined,
      upstream: { host: '127.0.0.1', port: hung.port },
    });
    await new Promise(resolve => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    const navigate = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', accept: 'text/html' };
    const batch = () => Promise.all([
      send(port, '/settings', { headers: navigate }),
      send(port, '/health', { headers: navigate }),
      send(port, '/api/auth/me', { headers: { accept: 'application/json', 'sec-fetch-mode': 'cors' } }),
      send(port, '/service-worker.js', { headers: { 'sec-fetch-mode': 'same-origin', 'sec-fetch-dest': 'serviceworker' } }),
      send(port, '/assets/index.js', { headers: { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'script' } }),
      send(port, '/manifest.webmanifest', { headers: { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'manifest' } }),
      // A body the proxy cannot replay (unknown length) would be forwarded: not to an instance that hangs.
      send(port, '/api/webhooks/github', { method: 'POST', headers: { 'transfer-encoding': 'chunked', 'content-type': 'application/json' }, body: '{}' }),
    ]);
    try {
      // The first requests wait for the one probe of the instance (it gives up after 2.5 s), no longer.
      const first = await batch();
      const [page, health, api, worker, asset, manifest, large] = first;
      for (const answer of first) {
        assert.ok(answer.ms < 4_500, `answered in ${answer.ms} ms`);
        assert.equal(answer.status, 503);
        assert.equal(answer.headers['fly-replay'], undefined, 'never replayed to the hung instance');
      }
      assert.match(String(page.headers['content-type']), /text\/html/);
      assert.match(page.body, /Roll back now/);
      assert.match(health.body, /Roll back now/);
      assert.match(String(api.headers['content-type']), /application\/json/);
      assert.match(api.body, /restarting/);
      for (const empty of [worker, asset, manifest]) assert.equal(empty.body, '');
      assert.match(large.body, /restarting/);
      // Afterwards nobody waits on the probe at all.
      for (const answer of await batch()) assert.ok(answer.ms < 1_000, `answered in ${answer.ms} ms`);
    } finally {
      server.closeAllConnections();
      server.close();
      hung.close();
    }
  });
});

/** A Knex stand-in for `instance_members`: only the admin lookup is used. */
function membersDb(adminIds: string[]): Knex {
  return ((table: string) => {
    assert.equal(table, 'instance_members');
    return { distinct: () => ({ where: async () => adminIds.map(github_user_id => ({ github_user_id })) }) };
  }) as unknown as Knex;
}

describe('the administrators told about an automatic rollback (G4)', () => {
  const pendingStore = () => {
    const dir = mkdtempSync(join(tmpdir(), 'propr-notify-'));
    dirs.push(dir);
    const store = createUpdateStore({ DATA_DIR: dir });
    store.writeRecord({
      phase: 'failed', action: 'update', fromImage: OLD, toImage: NEW, fromVersion: '0.9.91', toVersion: '0.9.92',
      startedAt: '2026-12-09T18:30:00.000Z', rolledBackAt: '2026-12-09T18:43:32.000Z',
      automaticRollback: { reason: 'the new version was not healthy within 10 minutes', at: '2026-12-09T18:43:32.000Z' },
      message: 'Automatically rolled back from 0.9.92 to 0.9.91.', notifyPending: true,
    });
    return store;
  };

  test('a Fly-launched instance with no instance_members: the PROPR_ADMIN_USERS administrators are told', async () => {
    const store = pendingStore();
    const sent: Array<{ event: Record<string, unknown>; recipients: Array<{ userId: string }> }> = [];
    const notify = notifyAdministratorsOfFlyUpdate(membersDb([]), {
      env: { PROPR_ADMIN_USERS: 'Octo-Admin, second' },
      resolveLogin: async login => ({ 'octo-admin': { id: '101', login: 'Octo-Admin' }, second: { id: '202', login: 'second' } })[login] ?? null,
      send: async (event, recipients) => { sent.push({ event, recipients }); },
      log: () => undefined,
    });
    assert.equal(await notifyFlyUpdateOutcome(store, notify), true);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].recipients.map(recipient => recipient.userId).sort(), ['101', '202']);
    assert.match(String(sent[0].event.title), /rolled back automatically from 0\.9\.92/);
    assert.equal(store.readRecord()?.notifyPending, false);
  });

  test('durable and bootstrap administrators together, each once', async () => {
    const sent: Array<Array<{ userId: string }>> = [];
    const notify = notifyAdministratorsOfFlyUpdate(membersDb(['101', '303']), {
      env: { PROPR_ADMIN_USERS: 'octo-admin' },
      resolveLogin: async () => ({ id: '101', login: 'octo-admin' }),
      send: async (_event, recipients) => { sent.push(recipients); },
      log: () => undefined,
    });
    assert.equal(await notify({ key: 'k', title: 't', body: 'b' }), true);
    assert.deepEqual(sent[0].map(recipient => recipient.userId).sort(), ['101', '303']);
  });

  test('with nobody to tell, the record stays pending and a warning is logged', async () => {
    const store = pendingStore();
    const logs: string[] = [];
    let sent = 0;
    const notify = notifyAdministratorsOfFlyUpdate(membersDb([]), {
      env: { PROPR_ADMIN_USERS: 'ghost' },
      resolveLogin: async () => null,
      send: async () => { sent += 1; },
      log: message => logs.push(message),
    });
    assert.equal(await notifyFlyUpdateOutcome(store, notify), false);
    assert.equal(sent, 0);
    assert.equal(store.readRecord()?.notifyPending, true, 'told at the next start');
    assert.ok(logs.some(line => /No administrator could be resolved/.test(line)));
  });
});
