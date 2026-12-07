import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { describe, test } from 'node:test';
import {
  FLY_PREVIOUS_IMAGE_METADATA_KEY,
  buildFlyMachineImageUpdate,
  type FlyMachineImageUpdate,
  type FlyMachineSnapshot,
} from '@propr/shared';
import {
  ROLLBACK_GUARD_ENTRY,
  ROLLBACK_GUARD_TOKEN_PATH,
  buildRollbackGuardMachine,
  createRollbackGuard,
  hashRollbackKey,
  launchRollbackGuard,
  serveRollbackGuard,
  type FlyAppMachinesClient,
  type RollbackGuardConfig,
} from '../services/proprUpdate/rollbackGuard.js';
import { createFlySelfUpdate, reconcileFlyUpdateAtBoot } from '../services/proprUpdate/flySelfUpdate.js';
import { runFlyUpdate } from '../../cli/src/commands/deploy/flyUpdate.js';
import { harness, rejectsWith } from './proprUpdateTestHelpers.js';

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

function guardHarness(options: { instanceVersion?: string | null; machine?: FlyMachineSnapshot; now?: number } = {}) {
  const updates: FlyMachineImageUpdate['body'][] = [];
  const machine = options.machine ?? updatedMachine();
  let version = options.instanceVersion ?? null;
  const guard = createRollbackGuard({
    config,
    client: {
      getMachine: async () => structuredClone(machine),
      updateMachine: async body => { updates.push(body); return { id: machine.id, config: body.config }; },
    },
    instanceVersion: async () => version,
    now: () => options.now ?? Date.parse('2026-12-07T12:06:00.000Z'),
    log: () => undefined,
  });
  return { guard, updates, setVersion: (value: string | null) => { version = value; } };
}

describe('rollback guard Machine', () => {
  test('runs the previous image, joins the HTTP service without health checks, and reads the token from a file', () => {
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
    assert.deepEqual(machineConfig.files, [{ guest_path: ROLLBACK_GUARD_TOKEN_PATH, secret_name: 'PROPR_FLY_UPDATE_TOKEN' }]);
    const env = machineConfig.env as Record<string, string>;
    assert.equal(JSON.parse(env.PROPR_UPDATE_GUARD).port, 4000);
    assert.doesNotMatch(JSON.stringify(built.body), /one-time-key/, 'only the key hash leaves the instance');

    const stored = buildRollbackGuardMachine({ machine: updatedMachine(), token: { value: 'FlyV1 stored' }, config });
    assert.deepEqual((stored?.body.config as { files: unknown }).files, [{ guest_path: ROLLBACK_GUARD_TOKEN_PATH, raw_value: Buffer.from('FlyV1 stored').toString('base64') }]);

    assert.equal(buildRollbackGuardMachine({ machine: { id: 'm-123', config: { image: TO } }, token: { value: 'x' }, config }), null);
  });

  test('is started and running before the update switches; a guard that never starts is removed', async () => {
    const calls: string[] = [];
    const bodies: Array<Record<string, unknown>> = [];
    const client = (startFails: boolean): FlyAppMachinesClient => ({
      createMachine: async body => { calls.push('create'); bodies.push(body); return { id: 'guard-1', instance_id: 'i-1' }; },
      waitStarted: async () => { calls.push('wait'); if (startFails) throw new Error('timed out'); },
      destroyMachine: async id => { calls.push(`destroy:${id}`); },
    });
    const input = { app: 'my-propr', machine: updatedMachine(), fromImage: FROM, toImage: TO, fromVersion: '0.9.4', toVersion: '0.10.0', token: { value: 't' }, now: 0 };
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
    assert.equal(g.updates[0].config.image, FROM);
    assert.deepEqual(g.updates[0].config.metadata, { fly_process_group: 'app' }, 'the recorded previous image is consumed');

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

  test('turns other requests away and exits once the instance settles or at its deadline', async () => {
    const g = guardHarness();
    assert.equal((await g.guard.handle({ method: 'GET', path: '/api/admin/updates', body: null })).status, 503);
    assert.equal(await g.guard.watch(), false);
    g.setVersion('0.10.0');
    assert.equal(await g.guard.watch(), true, 'the update came up');

    const rolled = guardHarness();
    await rolled.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback', body: { key: 'one-time-key' } });
    rolled.setVersion('0.10.0');
    assert.equal(await rolled.guard.watch(), false);
    rolled.setVersion('0.9.4');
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
      assert.equal(g.updates[0].config.image, FROM);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('update with a rollback guard', () => {
  test('returns the guard to the page; an update whose guard cannot start is not started', async () => {
    const h = harness();
    const started = await createFlySelfUpdate(h.deps).start({});
    assert.deepEqual(started.guard, { machineId: 'guard-1', url: 'https://my-propr.fly.dev', key: 'one-time-key', expiresAt: started.guard?.expiresAt });
    assert.equal(JSON.stringify(h.store.readRecord()).includes('one-time-key'), false, 'the key is never stored');

    const failing = harness();
    failing.deps.launchGuard = async () => { throw new Error('HTTP 422'); };
    await rejectsWith(createFlySelfUpdate(failing.deps).start({}), 'ROLLBACK_GUARD_FAILED');
    assert.deepEqual(failing.events, [], 'no hold, no switch');
  });

  test('the process that boots on the previous image after a guard rollback records the failed update', async () => {
    const h = harness({ machine: { id: 'm-123', config: { image: FROM, metadata: {} } } });
    h.store.writeRecord({ phase: 'restarting', action: 'update', fromImage: FROM, toImage: TO, fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: '2026-12-07T12:00:00.000Z' });
    const record = reconcileFlyUpdateAtBoot(h.store, { currentVersion: '0.9.4' });
    assert.equal(record?.phase, 'failed');
    assert.match(record?.message ?? '', /did not come up; the Machine was rolled back to 0\.9\.4/);
    assert.equal((await createFlySelfUpdate(h.deps).status()).rollbackImage, null);
  });
});

describe('rollback target after `propr deploy fly --update`', () => {
  test('Settings offers the rollback the CLI recorded, and the rollback switches to that same image', async () => {
    // The CLI updates the Machine; it writes the previous image to the Machine metadata only, no volume record.
    const machine: FlyMachineSnapshot = { id: 'm-123', region: 'iad', state: 'started', config: { image: FROM, metadata: { fly_process_group: 'app' } } };
    await runFlyUpdate({ app: 'my-propr', yes: true }, {
      listMachines: async () => [machine],
      updateMachine: async (_app, _id, body) => { machine.config = body.config; return machine; },
      waitStarted: async () => undefined,
      latestRelease: async () => ({ version: '0.10.0', releaseNotesUrl: 'https://github.com/integry/propr/releases/tag/v0.10.0', publishedAt: null }),
      imageExists: async () => true,
      healthVersion: async () => '0.10.0',
      runningWork: async () => [],
      holdRestart: async () => null,
      log: () => undefined,
    });
    assert.equal((machine.config?.metadata as Record<string, string>)[FLY_PREVIOUS_IMAGE_METADATA_KEY], FROM);

    // The restarted instance has no volume record; boot reconciliation finds nothing to do.
    const h = harness({ machine });
    h.deps.currentVersion = '0.10.0';
    assert.equal(reconcileFlyUpdateAtBoot(h.store, { currentVersion: '0.10.0' }), null);
    const update = createFlySelfUpdate(h.deps);
    assert.equal((await update.status()).rollbackImage, FROM);
    const record = await update.rollback();
    assert.equal(record.toImage, FROM);
    assert.equal(h.updates[0].config.image, FROM);
  });

  test('an older volume record does not show a different target than the metadata the rollback uses', async () => {
    const machine = { id: 'm-123', config: { image: 'docker.io/propr/app:0.11.0', metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: TO } } };
    const h = harness({ machine });
    // From an earlier update in Settings (0.9.4 → 0.10.0); the CLI has since updated 0.10.0 → 0.11.0.
    h.store.writeRecord({ phase: 'completed', action: 'update', fromImage: FROM, toImage: TO, fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: '2026-12-07T12:00:00.000Z' });
    const update = createFlySelfUpdate(h.deps);
    assert.equal((await update.status()).rollbackImage, TO);
    assert.equal((await update.rollback()).toImage, TO);
  });

  test('without a readable Machine, the record alone decides', async () => {
    const h = harness({ env: { PROPR_FLY_UPDATE_TOKEN: '' } });
    h.store.writeRecord(buildRecord());
    assert.equal((await createFlySelfUpdate(h.deps).status()).rollbackImage, FROM);
  });
});

function buildRecord() {
  const update = buildFlyMachineImageUpdate({ id: 'm-123', config: { image: FROM } }, TO);
  return { phase: 'completed' as const, action: 'update' as const, fromImage: update.fromImage, toImage: update.toImage, fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: '2026-12-07T12:00:00.000Z' };
}
