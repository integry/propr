import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, test } from 'node:test';
import { db } from '@propr/core';
import {
  FLY_PREVIOUS_IMAGE_METADATA_KEY,
  FlyUpdateApiError,
  buildFlyRollbackRestoreAbort,
  flyRollbackRestorePlan,
  buildFlyMachineImageUpdate,
  type FlyMachineImageUpdate,
  type FlyMachineSnapshot,
} from '@propr/shared';
import {
  FLY_REPLAY_MAX_BODY_BYTES,
  ROLLBACK_GUARD_ENTRY,
  readFlyTokenSecret,
  buildRollbackGuardMachine,
  createRollbackGuard,
  hashRollbackKey,
  launchRollbackGuard,
  type FlyAppMachinesClient,
  type RollbackGuardConfig,
} from '../services/proprUpdate/rollbackGuard.js';
import { serveRollbackGuard } from '../services/proprUpdate/rollbackGuardServer.js';
import { createFlySelfUpdate, reconcileFlyUpdateAtBoot, selectRollbackTarget } from '../services/proprUpdate/flySelfUpdate.js';
import { runFlyUpdate } from '../../cli/src/commands/deploy/flyUpdate.js';
import { afterRestoreBoot, asRead, harness, prepareAndStart, rejectsWith, runningImage } from './proprUpdateTestHelpers.js';

// Importing @propr/core (through the update service) opens its database connection.
after(async () => { await db.destroy(); });

const FROM = 'docker.io/propr/app:0.9.4';
const TO = 'docker.io/propr/app:0.10.0';
const SERVICE = {
  protocol: 'tcp', internal_port: 4000, autostop: 'off', autostart: true, min_machines_running: 1,
  ports: [{ port: 443, handlers: ['tls', 'http'] }],
  checks: [{ type: 'http', port: 4000, method: 'GET', path: '/health' }],
};

function updatedMachine(metadata: Record<string, string> = { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: FROM }): FlyMachineSnapshot {
  return { id: 'm-123', region: 'iad', config: { image: TO, services: [SERVICE], metadata: { fly_process_group: 'app', ...metadata } } };
}

const config: RollbackGuardConfig = {
  app: 'my-propr', machineId: 'm-123', fromImage: FROM, toImage: TO, fromVersion: '0.9.4', toVersion: '0.10.0',
  keyHash: hashRollbackKey('one-time-key'), port: 4000, deadlineAt: Date.parse('2026-12-07T12:30:00.000Z'),
};

function guardHarness(options: { instanceVersion?: string | null; machine?: FlyMachineSnapshot; now?: number; config?: RollbackGuardConfig; healthy?: boolean } = {}) {
  const updates: FlyMachineImageUpdate['body'][] = [];
  let machine = options.machine ?? updatedMachine();
  let version = options.instanceVersion ?? null;
  let healthy = options.healthy ?? false;
  let clock = options.now ?? Date.parse('2026-12-07T12:06:00.000Z');
  const guard = createRollbackGuard({
    config: options.config ?? config,
    client: {
      getMachine: async () => structuredClone(machine),
      updateMachine: async body => { updates.push(body); return { id: machine.id, config: body.config }; },
    },
    token: { secretName: 'PROPR_FLY_UPDATE_TOKEN' },
    instanceVersion: async () => version,
    instanceHealthy: async () => healthy,
    now: () => clock,
    log: () => undefined,
  });
  return {
    guard, updates,
    setVersion: (value: string | null) => { version = value; },
    setHealthy: (value: boolean) => { healthy = value; },
    setMachine: (value: FlyMachineSnapshot) => { machine = value; },
    machine: () => machine,
    advance: (ms: number) => { clock += ms; },
  };
}

describe('rollback guard Machine', () => {
  test('runs the previous image, joins the HTTP service without health checks, and reads the token from a Fly secret in its env', () => {
    const built = buildRollbackGuardMachine({
      machine: updatedMachine(),
      token: { secretName: 'PROPR_FLY_UPDATE_TOKEN' },
      config: { ...config, port: undefined as never },
    });
    assert.ok(built);
    const machineConfig = built.body.config as Record<string, unknown>;
    assert.equal(machineConfig.image, FROM, 'the image known to boot');
    assert.deepEqual(machineConfig.init, { exec: ['node', ROLLBACK_GUARD_ENTRY] });
    assert.equal(machineConfig.auto_destroy, true);
    assert.deepEqual(machineConfig.restart, { policy: 'no' });
    const [service] = machineConfig.services as Array<Record<string, unknown>>;
    assert.equal('checks' in service, false, 'the proxy routes to the guard while the instance is down');
    assert.equal(service.internal_port, 4000);
    assert.equal(service.autostart, false);
    // Fly decodes a files[].secret_name secret as base64 and destroyed the guard for a raw token: it reads the env var instead.
    assert.equal('files' in machineConfig, false, 'no secret is mounted as a file');
    const env = machineConfig.env as Record<string, string>;
    assert.equal(JSON.parse(env.PROPR_UPDATE_GUARD).port, 4000);
    assert.doesNotMatch(JSON.stringify(built.body), /one-time-key/, 'only the key hash leaves the instance');

    // A token pasted in Settings is read from the Fly secret it was copied to: never a value in the config (S2).
    const stored = buildRollbackGuardMachine({ machine: updatedMachine(), token: { secretName: 'PROPR_FLY_SETTINGS_TOKEN' }, config });
    assert.equal('files' in (stored?.body.config as Record<string, unknown>), false);
    assert.equal(JSON.parse((stored?.body.config as { env: Record<string, string> }).env.PROPR_UPDATE_GUARD).tokenSecret, 'PROPR_FLY_SETTINGS_TOKEN');
    assert.throws(() => buildRollbackGuardMachine({ machine: updatedMachine(), token: { value: 'FlyV1 stored' } as never, config }), /from a Fly secret/);

    assert.equal(buildRollbackGuardMachine({ machine: { id: 'm-123', config: { image: TO } }, token: { secretName: 'PROPR_FLY_UPDATE_TOKEN' }, config }), null);
  });

  test('reads the token from the env var Fly sets from the named app secret', () => {
    assert.equal(readFlyTokenSecret({ PROPR_FLY_SETTINGS_TOKEN: ' FlyV1 fm2_abc \n' }, 'PROPR_FLY_SETTINGS_TOKEN'), 'FlyV1 fm2_abc');
    assert.throws(() => readFlyTokenSecret({}, 'PROPR_FLY_UPDATE_TOKEN'), /PROPR_FLY_UPDATE_TOKEN is not set/);
  });

  test('joins only the service on the port it listens on', () => {
    const metrics = { protocol: 'tcp', internal_port: 9091, ports: [{ port: 9091, handlers: ['http'] }] };
    const machine: FlyMachineSnapshot = { id: 'm-123', config: { image: TO, services: [SERVICE, metrics] } };
    const built = buildRollbackGuardMachine({ machine, token: { secretName: 'PROPR_FLY_UPDATE_TOKEN' }, config });
    const services = (built?.body.config as { services: Array<{ internal_port: number }> }).services;
    assert.deepEqual(services.map(service => service.internal_port), [4000], 'a port the guard does not answer on would only take traffic from the instance');
  });

  test('is started and running before the update switches; a guard that never starts is removed', async () => {
    const calls: string[] = [];
    const bodies: Array<Record<string, unknown>> = [];
    const client = (startFails: boolean): FlyAppMachinesClient => ({
      createMachine: async body => { calls.push('create'); bodies.push(body); return { id: 'guard-1', instance_id: 'i-1' }; },
      waitStarted: async () => { calls.push('wait'); if (startFails) throw new Error('timed out'); },
      destroyMachine: async id => { calls.push(`destroy:${id}`); },
    });
    const input = { app: 'my-propr', machine: updatedMachine(), fromImage: FROM, toImage: TO, fromVersion: '0.9.4', toVersion: '0.10.0', token: { secretName: 'PROPR_FLY_UPDATE_TOKEN' }, now: 0 };
    const handle = await launchRollbackGuard({ ...input, client: client(false) });
    assert.equal(handle?.machineId, 'guard-1');
    assert.equal(handle?.url, 'https://my-propr.fly.dev');
    const sent = JSON.parse((bodies[0].config as { env: Record<string, string> }).env.PROPR_UPDATE_GUARD) as RollbackGuardConfig;
    assert.equal(sent.keyHash, hashRollbackKey(handle?.key ?? ''), 'the guard holds the hash of the key the page gets');
    assert.deepEqual(calls, ['create', 'wait']);
    calls.length = 0;
    await assert.rejects(launchRollbackGuard({ ...input, client: client(true) }), /timed out/);
    assert.deepEqual(calls, ['create', 'wait', 'destroy:guard-1']);
  });

  test('rolls the instance back to the previous image while it is down, with the one-time key only', async () => {
    const g = guardHarness();
    const wrong = await g.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback', body: { key: 'guess' } });
    assert.equal(wrong.status, 403);
    assert.equal(g.updates.length, 0);

    const accepted = await g.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback', body: { key: 'one-time-key' } });
    assert.equal(accepted.status, 202);
    assert.deepEqual((accepted.body as { update: { toImage: string; toVersion: string } }).update.toImage, FROM);
    assert.equal(g.updates.length, 1);
    // The update may have migrated the database before it failed: the update's own image restores the copy it took first,
    // in a restore-only boot, and only then switches to the previous image. The previous image needs nothing new.
    assert.equal(g.updates[0].config.image, TO);
    assert.equal(flyRollbackRestorePlan(g.updates[0].config)?.toImage, FROM);
    assert.equal(flyRollbackRestorePlan(g.updates[0].config)?.tokenSecret, 'PROPR_FLY_UPDATE_TOKEN');
    assert.equal('files' in g.updates[0].config, false);
    const switched = afterRestoreBoot(g.updates[0]);
    assert.equal(switched.config.image, FROM);
    assert.deepEqual(switched.config.metadata, { fly_process_group: 'app' }, 'the recorded previous image is consumed');

    // A retry gets the same answer and switches nothing again.
    const retry = await g.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback', body: { key: 'one-time-key' } });
    assert.equal(retry.status, 202);
    assert.equal(g.updates.length, 1);
  });

  test('refuses when the update came up, or when the Machine was changed since', async () => {
    const up = guardHarness({ instanceVersion: '0.10.0' });
    const refused = await up.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback', body: { key: 'one-time-key' } });
    assert.equal(refused.status, 409);
    assert.equal((refused.body as { code: string }).code, 'UPDATE_RUNNING');

    const moved = guardHarness({ machine: { id: 'm-123', config: { image: 'docker.io/propr/app:0.11.0', services: [SERVICE] } } });
    const changed = await moved.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback', body: { key: 'one-time-key' } });
    assert.equal((changed.body as { code: string }).code, 'MACHINE_CHANGED');
    assert.equal(up.updates.length + moved.updates.length, 0);
  });

  test('replays ordinary requests to the instance and exits once the instance settles or at its deadline', async () => {
    const g = guardHarness();
    const ordinary = await g.guard.handle({ method: 'POST', path: '/api/webhooks/github', body: null });
    assert.equal(ordinary.headers?.['fly-replay'], 'instance=m-123', 'the Fly proxy replays it to the instance');
    assert.equal(ordinary.status, 503, 'only seen if the proxy cannot replay it');
    assert.equal(await g.guard.watch(), false);
    g.setVersion('0.10.0');
    assert.equal(await g.guard.watch(), true, 'the update came up');

    const rolled = guardHarness();
    await rolled.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback', body: { key: 'one-time-key' } });
    rolled.setMachine({ ...rolled.machine(), state: 'started', config: rolled.updates[0].config });
    assert.equal(await rolled.guard.watch(), false, 'restoring');
    // The restore-only boot switched the Machine to 0.9.4, which reports no version: the Machine and /health tell.
    rolled.setMachine({ ...rolled.machine(), config: afterRestoreBoot(rolled.updates[0]).config });
    rolled.setHealthy(true);
    assert.equal(await rolled.guard.watch(), false, 'kept up a minute for the page to read how it ended');
    rolled.advance(60_000);
    assert.equal(await rolled.guard.watch(), true, 'the rollback came up');

    assert.equal(await guardHarness({ now: config.deadlineAt }).guard.watch(), true);
  });

  test('answers the page over HTTP, cross-origin, at the app address', async () => {
    const g = guardHarness();
    const server = serveRollbackGuard(g.guard, { port: 0, host: '127.0.0.1', watchIntervalMs: 60_000, exit: () => undefined });
    try {
      await new Promise(resolve => server.once('listening', resolve));
      const { port } = server.address() as AddressInfo;
      const preflight = await fetch(`http://127.0.0.1:${port}/api/updates/fly/guard/rollback`, { method: 'OPTIONS' });
      assert.equal(preflight.status, 204);
      assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /fly-force-instance-id/);
      const response = await fetch(`http://127.0.0.1:${port}/api/updates/fly/guard/rollback`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'one-time-key' }),
      });
      assert.equal(response.status, 202);
      assert.equal(response.headers.get('access-control-allow-origin'), '*');
      assert.equal(flyRollbackRestorePlan(g.updates[0].config)?.toImage, FROM);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test('ordinary traffic reaching the guard while the instance is healthy still reaches the instance', async () => {
    const received: Array<{ method?: string; url?: string; bytes: number; signature?: string }> = [];
    const instance = createServer((req: IncomingMessage, res) => {
      let bytes = 0;
      req.on('data', (chunk: Buffer) => { bytes += chunk.length; });
      req.on('end', () => {
        received.push({ method: req.method, url: req.url, bytes, signature: req.headers['x-hub-signature-256'] as string | undefined });
        res.writeHead(202, { 'Content-Type': 'application/json', 'X-Instance': 'yes' }).end('{"ok":true}');
      });
    });
    instance.listen(0, '127.0.0.1');
    await new Promise(resolve => instance.once('listening', resolve));
    const g = guardHarness();
    const server = serveRollbackGuard(g.guard, {
      port: 0, host: '127.0.0.1', watchIntervalMs: 60_000, exit: () => undefined,
      upstream: { host: '127.0.0.1', port: (instance.address() as AddressInfo).port },
    });
    try {
      await new Promise(resolve => server.once('listening', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      // API calls, preflights and small webhooks: the proxy replays them to the instance.
      const ordinaryRequests: RequestInit[] = [
        { method: 'GET' },
        { method: 'OPTIONS', headers: { Origin: 'https://example.test', 'Access-Control-Request-Method': 'POST' } },
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"action":"opened"}' },
      ];
      for (const init of ordinaryRequests) {
        const response = await fetch(`${base}/api/tasks?limit=5`, init);
        assert.equal(response.headers.get('fly-replay'), 'instance=m-123', `${init.method} is replayed to the instance`);
        assert.equal(response.headers.get('access-control-allow-origin'), null, 'the guard does not answer CORS for the instance');
        await response.arrayBuffer();
      }
      assert.equal(received.length, 0, 'replayed by the proxy, not forwarded by the guard');

      // A body the proxy cannot replay is forwarded intact over the private network.
      const large = Buffer.alloc(FLY_REPLAY_MAX_BODY_BYTES + 10, 'a');
      const forwarded = await fetch(`${base}/api/webhooks/github?x=1`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=abc' }, body: large,
      });
      assert.equal(forwarded.status, 202);
      assert.equal(forwarded.headers.get('x-instance'), 'yes');
      assert.equal(forwarded.headers.get('fly-replay'), null);
      assert.deepEqual(await forwarded.json(), { ok: true });
      assert.deepEqual(received, [{ method: 'POST', url: '/api/webhooks/github?x=1', bytes: large.length, signature: 'sha256=abc' }]);

      // The instance is down (restarting): only then the guard answers that it is.
      instance.closeAllConnections();
      await new Promise(resolve => instance.close(resolve));
      const down = await fetch(`${base}/api/webhooks/github`, { method: 'POST', body: large });
      assert.equal(down.status, 503);
      assert.equal(down.headers.get('retry-after'), '5');
    } finally {
      server.closeAllConnections();
      server.close();
      instance.closeAllConnections();
      instance.close();
    }
  });
});

describe('an update whose switch never happened (M2)', () => {
  test('the next boot on the same version says the switch was not applied, not that it was rolled back', () => {
    const store = harness().store;
    store.writeRecord({ phase: 'restarting', action: 'update', fromImage: FROM, toImage: TO, fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: '2026-12-07T12:00:00.000Z' });
    const record = reconcileFlyUpdateAtBoot(store, { currentVersion: '0.9.4' });
    assert.equal(record?.phase, 'failed');
    assert.match(record?.message ?? '', /never took effect: the Machine still runs 0\.9\.4, and no rollback was made/);
    assert.doesNotMatch(record?.message ?? '', /rolled back to/);
  });
});

describe('update with a rollback guard', () => {
  test('returns the guard to the page; an update whose guard cannot start is not started', async () => {
    const h = harness();
    const started = await prepareAndStart(createFlySelfUpdate(h.deps), {});
    assert.deepEqual(started.guard, { machineId: 'guard-1', url: 'https://my-propr.fly.dev', key: 'one-time-key', expiresAt: started.guard?.expiresAt });
    assert.equal(JSON.stringify(h.store.readRecord()).includes('one-time-key'), false, 'the key is never stored');

    const failing = harness();
    failing.deps.launchGuard = async () => { throw new Error('HTTP 422'); };
    await rejectsWith(prepareAndStart(createFlySelfUpdate(failing.deps), {}), 'ROLLBACK_GUARD_FAILED');
    assert.deepEqual(failing.events, [], 'no hold, no switch');
  });

  test('the process that boots on the previous image after a guard rollback records the failed update', async () => {
    const h = harness({ machine: { id: 'm-123', config: { image: FROM, metadata: {} } } });
    // The rollback's restore-only boot marked the update it undid.
    h.store.writeRecord({ phase: 'restarting', action: 'update', fromImage: FROM, toImage: TO, fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: '2026-12-07T12:00:00.000Z', rolledBackAt: '2026-12-07T12:03:00.000Z' });
    const record = reconcileFlyUpdateAtBoot(h.store, { currentVersion: '0.9.4' });
    assert.equal(record?.phase, 'failed');
    assert.match(record?.message ?? '', /did not come up; the Machine was rolled back to 0\.9\.4/);
    assert.equal((await createFlySelfUpdate(h.deps).status()).rollbackImage, null);
  });
});

describe('rollback target after `propr deploy fly --update`', () => {
  test('Settings offers the rollback the CLI recorded, and the rollback switches to that same image', async () => {
    // The CLI updates the Machine; it writes the previous image to the Machine metadata only, no volume record.
    const machine: FlyMachineSnapshot = asRead({ id: 'm-123', region: 'iad', state: 'started', config: { image: FROM, metadata: { fly_process_group: 'app' } } });
    // Recorded as the digest the Machine ran (S1), not as its tag.
    const ran = runningImage('0.9.4');
    await runFlyUpdate({ app: 'my-propr', yes: true }, {
      listMachines: async () => [machine],
      updateMachine: async (_app, _id, body) => { machine.config = body.config; return machine; },
      waitStarted: async () => undefined,
      latestRelease: async () => ({ version: '0.10.0', releaseNotesUrl: 'https://github.com/integry/propr/releases/tag/v0.10.0', publishedAt: null }),
      imageDigest: async () => `sha256:${'0a'.repeat(32)}`,
      shipsRollbackRestore: async () => true,
      healthVersion: async () => '0.10.0',
      healthy: async () => true,
      runningWork: async () => [],
      holdRestart: async () => null,
      log: () => undefined,
    });
    assert.equal((machine.config?.metadata as Record<string, string>)[FLY_PREVIOUS_IMAGE_METADATA_KEY], ran);

    // The restarted instance has no volume record; boot reconciliation finds nothing to do.
    const h = harness({ machine: { id: machine.id, region: machine.region, state: machine.state, config: machine.config } });
    h.deps.currentVersion = '0.10.0';
    assert.equal(reconcileFlyUpdateAtBoot(h.store, { currentVersion: '0.10.0' }), null);
    const update = createFlySelfUpdate(h.deps);
    assert.equal((await update.status()).rollbackImage, ran);
    const { record } = await update.rollback();
    assert.equal(record.toImage, ran);
    assert.equal(afterRestoreBoot(h.updates[0]).config.image, ran);
  });

  test('an older volume record does not show a different target than the metadata the rollback uses', async () => {
    const machine = { id: 'm-123', config: { image: 'docker.io/propr/app:0.11.0', metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: TO } } };
    const h = harness({ machine });
    // From an earlier update in Settings (0.9.4 → 0.10.0); the CLI has since updated 0.10.0 → 0.11.0.
    h.store.writeRecord({ phase: 'completed', action: 'update', fromImage: FROM, toImage: TO, fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: '2026-12-07T12:00:00.000Z' });
    const update = createFlySelfUpdate(h.deps);
    assert.equal((await update.status()).rollbackImage, TO);
    assert.equal((await update.rollback()).record.toImage, TO);
  });

  test('without a readable Machine, the record alone decides', async () => {
    const h = harness({ env: { PROPR_FLY_UPDATE_TOKEN: '' } });
    h.store.writeRecord(buildRecord());
    // The process runs the update's version: the record still owes the rollback to 0.9.4.
    assert.equal((await createFlySelfUpdate({ ...h.deps, currentVersion: '0.10.0' }).status()).rollbackImage, runningImage('0.9.4'));
  });

  test('a target the Machine already runs is consumed: no rollback to the running version is offered', async () => {
    // A rollback to 0.9.4 finished, then a plain `fly deploy` of 0.9.4 (another tag or digest) left the metadata and the record behind.
    const h = harness({
      machine: { id: 'm-123', config: { image: 'docker.io/propr/app:0.9.4', metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: runningImage('0.9.4') } } },
    });
    h.store.writeRecord(buildRecord());
    assert.equal((await createFlySelfUpdate(h.deps).status()).rollbackImage, null, 'read from the Machine');
    const unread = harness({ env: { PROPR_FLY_UPDATE_TOKEN: '' } });
    unread.store.writeRecord(buildRecord());
    assert.equal((await createFlySelfUpdate(unread.deps).status()).rollbackImage, null, 'without the Machine: this process runs 0.9.4');
    assert.equal(selectRollbackTarget({ image: 'docker.io/propr/app:0.9.4' }, buildRecord(), '0.9.4'), null);
  });
});

function buildRecord() {
  const update = buildFlyMachineImageUpdate(asRead({ id: 'm-123', config: { image: FROM } }), TO);
  return { phase: 'completed' as const, action: 'update' as const, fromImage: update.fromImage, toImage: update.toImage, fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: '2026-12-07T12:00:00.000Z' };
}

describe('how a rollback ended, for the page, when the image rolled back to cannot say (F26)', () => {
  const status = (g: ReturnType<typeof guardHarness>, key = 'one-time-key') =>
    g.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback/status', body: { key } });

  test('a rollback the guard ran: rolling back, then rolled back once the Machine runs the earlier image, is started and /health answers', async () => {
    const g = guardHarness();
    assert.deepEqual(((await status(g)).body as { rollback: unknown }).rollback, null, 'nothing rolled back yet');
    assert.equal((await status(g, 'wrong')).status, 403);
    await g.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback', body: { key: 'one-time-key' } });
    g.setMachine({ ...g.machine(), state: 'started', config: g.updates[0].config });
    assert.deepEqual(((await status(g)).body as { rollback: unknown }).rollback, { phase: 'rolling_back', image: TO });
    g.setMachine({ ...g.machine(), state: 'started', config: afterRestoreBoot(g.updates[0]).config });
    assert.equal(((await status(g)).body as { rollback: { phase: string } }).rollback.phase, 'rolling_back', '/health does not answer yet');
    g.setHealthy(true);
    // 0.9.4 reports no version in /health and has no update endpoints: never asked for either.
    g.setVersion(null);
    assert.deepEqual(((await status(g)).body as { rollback: unknown }).rollback, { phase: 'rolled_back', image: FROM });
  });

  test('a restore-only boot that refused the database (the Machine back on the update) is reported as failed', async () => {
    const g = guardHarness();
    await g.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback', body: { key: 'one-time-key' } });
    const restoring = { ...g.machine(), state: 'started', config: g.updates[0].config };
    g.setMachine({ ...restoring, config: buildFlyRollbackRestoreAbort(restoring).config });
    const body = (await status(g)).body as { rollback: { phase: string; message: string } };
    assert.equal(body.rollback.phase, 'failed');
    assert.match(body.rollback.message, /rollback to docker\.io\/propr\/app:0\.9\.4 was not made/);
  });

  test('a guard watching a rollback from Settings: not failed before the switch, failed only once the Machine restarted', async () => {
    const watching: RollbackGuardConfig = { ...config, image: TO, watch: { rollbackStartedAt: '2026-12-07T12:06:00.000Z', instanceId: 'inst-1' } };
    const g = guardHarness({ config: watching, machine: { ...updatedMachine(), state: 'started', instance_id: 'inst-1' } });
    // Its POST rollback answers that the rollback is under way; it never switches anything itself.
    assert.equal((await g.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback', body: { key: 'one-time-key' } })).status, 202);
    assert.equal(g.updates.length, 0);
    assert.equal(((await status(g)).body as { rollback: { phase: string } }).rollback.phase, 'rolling_back', 'the instance has not switched yet');
    g.setMachine({ ...g.machine(), instance_id: 'inst-3' });
    assert.equal(((await status(g)).body as { rollback: { phase: string } }).rollback.phase, 'failed', 'restarted and back on the update: refused');

    const ok = guardHarness({ config: watching, machine: { ...updatedMachine(), state: 'started', instance_id: 'inst-1' }, healthy: true });
    ok.setMachine({ ...ok.machine(), instance_id: 'inst-2', config: { image: FROM, services: [SERVICE], metadata: { fly_process_group: 'app' } } });
    assert.deepEqual(((await status(ok)).body as { rollback: unknown }).rollback, { phase: 'rolled_back', image: FROM });
  });

  test('the guard a rollback from Settings starts runs the image rolled back from, which has this code', () => {
    const built = buildRollbackGuardMachine({
      machine: updatedMachine(),
      token: { secretName: 'PROPR_FLY_UPDATE_TOKEN' },
      config: { ...config, image: TO, watch: { rollbackStartedAt: '2026-12-07T12:06:00.000Z', instanceId: null }, port: undefined as never },
    });
    assert.equal((built?.body.config as { image: string }).image, TO);
  });

  test('a rollback from Settings starts that guard before the switch and returns it; a refused rollback removes it', async () => {
    const machine = { id: 'm-123', config: { image: TO, metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: FROM } } };
    const h = harness({ machine });
    const launched: Array<{ fromImage: string; toImage: string; watchRollback?: boolean }> = [];
    const launch = h.deps.launchGuard as NonNullable<typeof h.deps.launchGuard>;
    h.deps.launchGuard = async input => { launched.push(input); return launch(input); };
    h.deps.currentVersion = '0.10.0';
    const started = await createFlySelfUpdate(h.deps).rollback();
    assert.equal(started.guard?.machineId, 'guard-1');
    assert.deepEqual(launched.map(({ fromImage, toImage, watchRollback }) => ({ fromImage, toImage, watchRollback })), [{ fromImage: FROM, toImage: TO, watchRollback: true }]);
    assert.deepEqual(h.events, ['guard', 'hold', 'switch']);

    const refused = harness({ machine });
    refused.deps.currentVersion = '0.10.0';
    refused.deps.createClient = () => ({ getMachine: async () => machine, updateMachine: async () => { throw new FlyUpdateApiError(422, 'invalid config'); } });
    await rejectsWith(createFlySelfUpdate(refused.deps).rollback(), 'FLY_API_FAILED');
    assert.ok(refused.events.includes('guard-destroyed'));
  });
});
