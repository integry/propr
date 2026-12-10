/**
 * #4118 rollback decision: the rollback guard rolls an unhealthy update back
 * by itself (3 unrequested exits, or no healthy new version 10 minutes after
 * the switch), with a grace window for an open page ([Roll back now],
 * [Keep waiting] once); and answers a page load while the instance is down
 * with a standalone rollback page. The database restore and what Settings
 * says afterwards are in proprUpdateAutoRollbackRestore.test.ts.
 *
 * Run with: NODE_ENV=test npx tsx --test packages/api/test/proprUpdateAutoRollback.test.ts
 */
import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, test } from 'node:test';
import {
  buildFlyMachineImageUpdate,
  flyMachineAppImage,
  flyRollbackRestorePlan,
  type FlyMachineEvent,
  type FlyMachineImageUpdate,
  type FlyMachineSnapshot,
} from '@propr/shared';
import {
  AUTO_ROLLBACK_CRASH_GRACE_MS,
  AUTO_ROLLBACK_EXTENSION_MS,
  AUTO_ROLLBACK_HEALTH_MS,
  ROLLBACK_GUARD_LINGER_MS,
  createRollbackGuard,
  hashRollbackKey,
  type RollbackGuardConfig,
} from '../services/proprUpdate/rollbackGuard.js';
import { serveRollbackGuard } from '../services/proprUpdate/rollbackGuardServer.js';

const OLD = 'docker.io/propr/app:0.9.91@sha256:' + '1a'.repeat(32);
const NEW = 'docker.io/propr/app:0.9.92@sha256:' + '2b'.repeat(32);
const SERVICE = { protocol: 'tcp', internal_port: 4000, ports: [{ port: 443, handlers: ['tls', 'http'] }], checks: [{ type: 'http', port: 4000, path: '/health' }] };
const START = Date.parse('2026-12-09T10:00:00.000Z');
const KEY = 'one-time-key';
const TOKEN = { secretName: 'PROPR_FLY_UPDATE_TOKEN' };

const exit = (at: number, code: number, requested = false, restarting = !requested): FlyMachineEvent => ({
  type: 'exit', status: 'stopped', source: 'flyd', timestamp: at,
  request: { exit_event: { exit_code: code, requested_stop: requested, restarting } },
});

/** An update's guard, from before the switch: the Machine on OLD, the update to NEW. */
function updateGuard(options: { version?: string | null } = {}) {
  let clock = START;
  let machine: FlyMachineSnapshot = {
    id: 'm-1', region: 'iad', state: 'started', instance_id: 'inst-1',
    config: { image: OLD, services: [SERVICE], metadata: {} },
    image_ref: { registry: 'docker.io', repository: 'propr/app', tag: '0.9.91', digest: 'sha256:' + '1a'.repeat(32) },
  };
  let version: string | null = options.version ?? '0.9.91';
  let reachable = true;
  const updates: FlyMachineImageUpdate['body'][] = [];
  const logs: string[] = [];
  /** Each start request, and how many of the next ones Fly refuses. */
  const starts: number[] = [];
  let failStarts = 0;
  const config: RollbackGuardConfig = {
    app: 'my-propr', machineId: 'm-1', fromImage: OLD, toImage: NEW, fromVersion: '0.9.91', toVersion: '0.9.92',
    keyHash: hashRollbackKey(KEY), port: 4000, deadlineAt: START + 30 * 60_000,
  };
  const guard = createRollbackGuard({
    config,
    client: {
      getMachine: async () => structuredClone(machine),
      // Like Fly: the update of a stopped Machine applies the config but leaves it stopped (G6).
      updateMachine: async body => { updates.push(body); machine = { ...machine, config: body.config }; return machine; },
      startMachine: async () => {
        starts.push(clock);
        if (failStarts > 0) {
          failStarts -= 1;
          throw new Error('Fly Machines API POST machine m-1 start failed with HTTP 500');
        }
        machine = { ...machine, state: 'started' };
      },
    },
    token: TOKEN,
    instanceVersion: async () => version,
    instanceHealthy: async () => version !== null,
    instanceReachable: async () => reachable,
    now: () => clock,
    log: message => logs.push(message),
  });
  const post = async (path: string) => guard.handle({ method: 'POST', path: `/api/updates/fly/guard/${path}`, body: { key: KEY } });
  return {
    guard, updates, logs, config, starts,
    setState: (state: string) => { machine = { ...machine, state }; },
    failNextStarts: (count: number) => { failStarts = count; },
    advance: (ms: number) => { clock += ms; },
    now: () => clock,
    machine: () => machine,
    setVersion: (value: string | null) => { version = value; },
    setReachable: (value: boolean) => { reachable = value; },
    /** The instance switches its own Machine (start), and Fly stops it for that: a requested stop. */
    switchToUpdate: () => {
      machine = { ...machine, config: buildFlyMachineImageUpdate(machine, NEW).body.config, events: [exit(clock, 143, true)] };
      version = null;
    },
    /** An unrequested exit; `finalExit`: Fly's restarts are used up, so it reports `restarting: false`. */
    crash: (finalExit = false) => { machine = { ...machine, events: [exit(clock, 1, false, !finalExit), ...(machine.events ?? [])] }; },
    post,
    status: async () => (await post('rollback/status')).body as {
      rollback: { phase: string; automatic?: string } | null;
      update: { switched: boolean; exits: number; autoRollback: { reason: string; dueInMs: number; close: boolean } | null; canKeepWaiting: boolean; extended: boolean; cli: string };
    },
  };
}

/** Steps the guard's watch every 5 s for `ms`. */
async function run(g: ReturnType<typeof updateGuard>, ms: number): Promise<boolean> {
  for (let elapsed = 0; elapsed < ms; elapsed += 5_000) {
    g.advance(5_000);
    if (await g.guard.watch()) return true;
  }
  return false;
}

describe('the guard rolls an unhealthy update back by itself', () => {
  test('a crash-looping new image (3 exits) is rolled back with no page involved, through the restore-only boot', async () => {
    const g = updateGuard();
    assert.equal(await run(g, 20_000), false);
    assert.equal(g.updates.length, 0, 'nothing before the switch');
    g.switchToUpdate();
    await run(g, 10_000);
    for (let crash = 1; crash < 3; crash++) {
      g.crash();
      await run(g, 10_000);
      assert.equal(g.updates.length, 0, `${crash} exit(s): not yet`);
    }
    g.crash();
    await run(g, 5_000);
    assert.equal(g.updates.length, 1, 'rolled back at once: no page could answer a countdown');
    const plan = flyRollbackRestorePlan(g.updates[0].config);
    assert.equal(flyMachineAppImage(g.updates[0].config), NEW, 'the restore-only boot runs on the update, which restores the database it migrated');
    assert.equal(plan?.toImage, OLD);
    assert.equal(plan?.automatic?.reason, 'the new version crashed 3 times on boot');
    const status = await g.status();
    assert.equal(status.rollback?.phase, 'rolling_back');
    assert.equal(status.rollback?.automatic, 'the new version crashed 3 times on boot');
    assert.ok(g.logs.some(line => /rolling back automatically: the new version crashed 3 times/.test(line)));
  });

  test("Fly's own stop for the switch is not a crash", async () => {
    const g = updateGuard();
    g.switchToUpdate();
    await run(g, 15_000);
    assert.equal((await g.status()).update.exits, 0);
  });

  test('a new image that stays up but never reports healthy is rolled back 10 minutes after the switch, not before', async () => {
    const g = updateGuard();
    g.switchToUpdate();
    await run(g, 5_000);
    await run(g, AUTO_ROLLBACK_HEALTH_MS - 15_000);
    assert.equal(g.updates.length, 0);
    await run(g, 15_000);
    assert.equal(g.updates.length, 1);
    assert.equal(flyRollbackRestorePlan(g.updates[0].config)?.automatic?.reason, 'the new version was not healthy within 10 minutes');
  });

  test('a slow but successful first boot (healthy at 6 minutes) is not rolled back', async () => {
    const g = updateGuard();
    g.switchToUpdate();
    await run(g, 6 * 60_000);
    g.setVersion('0.9.92');
    assert.equal(await run(g, 5_000), true, 'the guard leaves once the instance reports the new version');
    assert.equal(g.updates.length, 0);
  });

  test('a switch that never comes keeps nothing scheduled, and the guard leaves at its deadline', async () => {
    const g = updateGuard();
    assert.equal((await g.status()).update.autoRollback, null);
    assert.equal(await run(g, 31 * 60_000), true);
    assert.equal(g.updates.length, 0);
  });

  test('an update still not up keeps the guard past its own deadline, until its automatic rollback could run', async () => {
    const g = updateGuard();
    await run(g, 25 * 60_000);
    g.switchToUpdate();
    assert.equal(await run(g, 9 * 60_000), false, 'past the 30 minutes the guard was started for');
    await run(g, 2 * 60_000);
    assert.equal(g.updates.length, 1);
  });
});

describe('a rollback that leaves the Machine stopped is started (G6)', () => {
  test('the Machine is stopped before the rollback update and stays stopped after it: the guard starts it', async () => {
    const g = updateGuard();
    g.switchToUpdate();
    await run(g, 5_000);
    // Fly used up restart.max_retries and left the Machine stopped.
    g.crash(true);
    g.setState('stopped');
    assert.equal((await g.post('rollback')).status, 202);
    assert.equal(g.updates.length, 1);
    assert.ok(flyRollbackRestorePlan(g.updates[0].config), 'the restore-only boot is set up');
    assert.equal(g.starts.length, 1, 'started right after the update');
    assert.equal(g.machine().state, 'started');
    assert.ok(g.logs.some(line => /is stopped after the rollback update; starting it/.test(line)));
  });

  test('a start Fly refuses is retried on later watch steps until the Machine runs', async () => {
    const g = updateGuard();
    g.switchToUpdate();
    await run(g, 5_000);
    g.crash();
    g.setState('stopped');
    g.failNextStarts(2);
    assert.equal((await g.post('rollback')).status, 202);
    assert.equal(g.machine().state, 'stopped');
    await run(g, 30_000);
    assert.equal(g.starts.length, 3);
    assert.equal(g.machine().state, 'started');
    await run(g, 30_000);
    assert.equal(g.starts.length, 3, 'nothing more once it runs');
  });

  test('a Machine that reaches stopped during the rollback, before the restore ran, is started again', async () => {
    const g = updateGuard();
    g.switchToUpdate();
    await run(g, 5_000);
    assert.equal((await g.post('rollback')).status, 202);
    assert.equal(g.starts.length, 0, 'running: not started');
    g.crash();
    g.setState('stopped');
    await run(g, 5_000);
    assert.equal(g.starts.length, 1);
    assert.equal(g.machine().state, 'started');
  });

  test('a stuck restore-only boot is reported as failed with the CLI rollback; the guard then leaves the Machine alone and exits', async () => {
    const g = updateGuard();
    g.switchToUpdate();
    await run(g, 5_000);
    assert.equal((await g.post('rollback')).status, 202);
    assert.equal(g.updates.length, 1, 'the restore-only boot is set up');
    for (let crash = 0; crash < 3; crash++) {
      g.crash();
      assert.equal(await run(g, 5_000), false);
    }
    const status = (await g.status()).rollback as { phase: string; message?: string };
    assert.equal(status.phase, 'failed');
    assert.match(status.message ?? '', /The rollback to 0\.9\.91 could not be finished: the restore-only boot failed 3 times\./);
    assert.match(status.message ?? '', /roll back from a terminal with `propr deploy fly --update --rollback --app my-propr`/);
    // Fly gives up on it: the guard neither updates nor starts the Machine now.
    g.setState('stopped');
    const starts = g.starts.length;
    assert.equal(await run(g, ROLLBACK_GUARD_LINGER_MS - 10_000), false, 'stays for the page to read how it ended');
    assert.equal(await run(g, 10_000), true);
    assert.equal(g.updates.length, 1, 'no second Machine update');
    assert.equal(g.starts.length, starts);
  });

  test('after [Keep waiting], a Machine Fly stopped for good is rolled back at once, not at the extended deadline', async () => {
    const g = updateGuard();
    g.switchToUpdate();
    await run(g, 5_000);
    for (let crash = 0; crash < 3; crash++) {
      g.crash();
      await g.status();
      await run(g, 5_000);
    }
    assert.equal((await g.post('keep-waiting')).status, 200);
    await run(g, 60_000);
    assert.equal(g.updates.length, 0, 'extended');
    g.crash(true);
    g.setState('stopped');
    await g.status();
    await run(g, 5_000);
    assert.equal(g.updates.length, 1, 'rolled back without waiting for the extended deadline');
    assert.match(flyRollbackRestorePlan(g.updates[0].config)?.automatic?.reason ?? '', /Fly stopped restarting it/);
    assert.equal(g.machine().state, 'started', 'and started, so the restore-only boot runs');
  });

  test('with a page open, a Machine Fly stopped for good is rolled back without the countdown', async () => {
    const g = updateGuard();
    g.switchToUpdate();
    await run(g, 5_000);
    g.crash(true);
    g.setState('stopped');
    await g.status();
    await run(g, 5_000);
    assert.equal(g.updates.length, 1, 'no grace window: nothing restarts the Machine meanwhile');
    assert.match(flyRollbackRestorePlan(g.updates[0].config)?.automatic?.reason ?? '', /crashed 1 time on boot and Fly stopped restarting it/);
  });

  test('a Machine stopped between a crash and the restart Fly reports for it keeps the threshold and the grace window', async () => {
    const g = updateGuard();
    g.switchToUpdate();
    await run(g, 5_000);
    g.crash();
    g.setState('stopped');
    await g.status();
    await run(g, 15_000);
    assert.equal(g.updates.length, 0, 'one exit awaiting its restart: no rollback');
    const status = await g.status();
    assert.equal(status.update.canKeepWaiting, true);
    assert.doesNotMatch(status.update.autoRollback?.reason ?? '', /Fly stopped restarting it/);
    assert.ok(!g.logs.some(line => /Fly stopped restarting/.test(line)));
  });

  test('after [Keep waiting], a crash Fly is restarting does not override the extended deadline', async () => {
    const g = updateGuard();
    g.switchToUpdate();
    await run(g, 5_000);
    for (let crash = 0; crash < 3; crash++) {
      g.crash();
      await g.status();
      await run(g, 5_000);
    }
    assert.equal((await g.post('keep-waiting')).status, 200);
    await run(g, 60_000);
    g.crash();
    g.setState('stopped');
    await g.status();
    await run(g, 60_000);
    assert.equal(g.updates.length, 0, 'Fly will restart it: the extended deadline stands');
    // Then Fly gives up: its last exit reports it will not restart the Machine.
    g.advance(1_000);
    g.crash(true);
    await g.status();
    await run(g, 5_000);
    assert.equal(g.updates.length, 1, 'rolled back at once once Fly stopped restarting it');
    assert.match(flyRollbackRestorePlan(g.updates[0].config)?.automatic?.reason ?? '', /Fly stopped restarting it/);
  });

  test('a Machine stopped on request (not after a crash) is not a crash loop', async () => {
    const g = updateGuard();
    g.switchToUpdate();
    await run(g, 5_000);
    g.crash();
    g.advance(1_000);
    g.setState('stopped');
    const machine = g.machine();
    machine.events = [exit(g.now(), 143, true), ...(machine.events ?? [])];
    await run(g, 15_000);
    assert.equal(g.updates.length, 0);
  });
});

describe('the grace window while the page is open', () => {
  test('the countdown shows when the deadline is close; [Keep waiting] extends once; [Roll back now] acts at once', async () => {
    const g = updateGuard();
    g.switchToUpdate();
    await run(g, 5_000);
    let status = await g.status();
    assert.equal(status.update.switched, true);
    assert.equal(status.update.autoRollback?.close, false, 'ten minutes away: no countdown yet');
    assert.equal(status.update.cli, 'propr deploy fly --update --rollback --app my-propr');
    await run(g, AUTO_ROLLBACK_HEALTH_MS - 90_000);
    status = await g.status();
    assert.equal(status.update.autoRollback?.close, true);
    assert.ok((status.update.autoRollback?.dueInMs ?? 0) <= 90_000);
    assert.match(status.update.autoRollback?.reason ?? '', /not healthy within 10 minutes/);
    assert.equal(status.update.canKeepWaiting, true);

    assert.equal((await g.post('keep-waiting')).status, 200);
    status = await g.status();
    assert.equal(status.update.extended, true);
    assert.equal(status.update.canKeepWaiting, false);
    assert.ok((status.update.autoRollback?.dueInMs ?? 0) > AUTO_ROLLBACK_EXTENSION_MS - 90_000);
    assert.equal((await g.post('keep-waiting')).status, 409, 'once only');
    assert.equal((await g.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/keep-waiting', body: { key: 'wrong' } })).status, 403);

    await run(g, 2 * 60_000);
    assert.equal(g.updates.length, 0, 'the old deadline passed: extended');
    assert.equal((await g.post('rollback')).status, 202, '[Roll back now]');
    assert.equal(g.updates.length, 1);
    assert.equal(flyRollbackRestorePlan(g.updates[0].config)?.automatic, undefined, 'asked for: not an automatic rollback');
  });

  test('with the page open, a crash loop gets a countdown before the rollback', async () => {
    const g = updateGuard();
    g.switchToUpdate();
    await run(g, 5_000);
    for (let crash = 0; crash < 3; crash++) {
      g.crash();
      await g.status();
      await run(g, 5_000);
    }
    assert.equal(g.updates.length, 0, 'the page sees the countdown first');
    const status = await g.status();
    assert.equal(status.update.autoRollback?.close, true);
    assert.match(status.update.autoRollback?.reason ?? '', /crashed 3 times on boot/);
    await run(g, AUTO_ROLLBACK_CRASH_GRACE_MS);
    assert.equal(g.updates.length, 1);
  });

  test('[Keep waiting] during a crash countdown moves it ten minutes', async () => {
    const g = updateGuard();
    g.switchToUpdate();
    await run(g, 5_000);
    for (let crash = 0; crash < 3; crash++) {
      g.crash();
      await g.status();
      await run(g, 5_000);
    }
    assert.equal((await g.post('keep-waiting')).status, 200);
    await run(g, AUTO_ROLLBACK_EXTENSION_MS - 30_000);
    assert.equal(g.updates.length, 0);
    await run(g, 60_000);
    assert.equal(g.updates.length, 1);
  });
});

describe('the standalone rollback page while the instance is down (F4)', () => {
  test('a top-level page load answers at once with the rollback page when the instance cannot be reached', async () => {
    const g = updateGuard();
    g.setReachable(false);
    const answer = await g.guard.handle({ method: 'GET', path: '/settings', body: null, navigation: true });
    assert.equal(answer.status, 503);
    assert.match(answer.html ?? '', /sessionStorage\.getItem\('propr\.flyUpdate\.wait'\)/);
    assert.match(answer.html ?? '', /\/api\/updates\/fly\/guard\/rollback/);
    assert.match(answer.html ?? '', /fly-force-instance-id/);
    assert.match(answer.html ?? '', /propr deploy fly --update --rollback --app my-propr/);
    assert.equal(answer.headers?.['fly-replay'], undefined, 'never replayed to the dead instance');
    // Nothing else is replayed to it either (the proxy would wait on it): a JSON 503 for the API, an empty one for the rest (G5).
    const api = await g.guard.handle({ method: 'GET', path: '/api/auth/me', body: null, navigation: false });
    assert.equal(api.status, 503);
    assert.equal(api.headers?.['fly-replay'], undefined);
    assert.match(JSON.stringify(api.body), /restarting/);
    for (const path of ['/service-worker.js', '/assets/index.js', '/manifest.webmanifest']) {
      const asset = await g.guard.handle({ method: 'GET', path, body: null, navigation: false });
      assert.equal(asset.status, 503, path);
      assert.equal(asset.empty, true, path);
      assert.equal(asset.headers?.['fly-replay'], undefined, path);
    }
    g.setReachable(true);
    g.advance(10_000);
    assert.match((await g.guard.handle({ method: 'GET', path: '/settings', body: null, navigation: true })).headers?.['fly-replay'] ?? '', /instance=m-1/);
  });

  test('over HTTP: a page load while the instance is down is answered within a few seconds', async () => {
    const g = updateGuard();
    g.setReachable(false);
    const server = serveRollbackGuard(g.guard, { port: 0, host: '127.0.0.1', watchIntervalMs: 60_000, exit: () => undefined });
    await new Promise(resolve => server.once('listening', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const startedAt = Date.now();
      const answer = await new Promise<{ status: number; type: string; body: string }>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path: '/settings?tab=about', headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } }, res => {
          let body = '';
          res.on('data', chunk => { body += chunk; });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type']), body }));
        });
        req.on('error', reject);
        req.end();
      });
      assert.ok(Date.now() - startedAt < 3_000);
      assert.equal(answer.status, 503);
      assert.match(answer.type, /text\/html/);
      assert.match(answer.body, /Roll back now/);
    } finally {
      server.close();
    }
  });
});
