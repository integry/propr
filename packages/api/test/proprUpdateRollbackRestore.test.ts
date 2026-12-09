import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { db, type RollbackRestoreOutcome } from '@propr/core';
import {
  FLY_PREVIOUS_IMAGE_METADATA_KEY,
  FLY_ROLLBACK_RESTORE_ENTRY,
  FLY_ROLLBACK_RESTORE_ENV,
  FlyUpdateApiError,
  buildFlyMachineImageUpdate,
  buildFlyRollbackRestoreBoot,
  flyRollbackRestorePlan,
  type FlyMachineImageUpdate,
  type FlyMachineSnapshot,
} from '@propr/shared';
import { releaseHeldWorkBeforeSwitch, runRollbackRestore } from '../services/proprUpdate/rollbackRestore.js';
import { asRead, tempStore } from './proprUpdateTestHelpers.js';

// Importing @propr/core opens its database connection.
after(async () => { await db.destroy(); });

const FROM = 'docker.io/propr/app:0.10.0';
const TO = 'docker.io/propr/app:0.9.4';
const REQUESTED_AT = '2026-12-07T12:06:00.000Z';

/** A dashboard-launched Machine and a `propr deploy fly` one (the ProPR app in a container beside Redis). */
const dashboard = (): FlyMachineSnapshot => ({
  id: 'm-123', region: 'iad',
  config: {
    image: FROM, init: { cmd: ['sh', 'scripts/fly-launch-entrypoint.sh'] },
    env: { PROPR_FLY_LAUNCH: '1', DATA_DIR: '/usr/src/app/data' }, metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: TO },
  },
});
const containers = (): FlyMachineSnapshot => ({
  id: 'm-123', region: 'iad',
  config: {
    containers: [
      { name: 'redis', image: 'redis:7-alpine', cmd: ['redis-server'] },
      { name: 'app', image: FROM, cmd: ['node', 'dist/src/allInOne.js'], env: { NODE_ENV: 'production' }, secrets: [{ env_var: 'X', name: 'X' }] },
    ],
    metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: TO },
  },
});

function inRestoreBoot(machine: FlyMachineSnapshot): FlyMachineSnapshot {
  return { ...machine, config: buildFlyRollbackRestoreBoot(machine, { toImage: TO, token: { secretName: 'PROPR_FLY_UPDATE_TOKEN' }, requestedAt: REQUESTED_AT }).body.config };
}

function restoreHarness(machine: FlyMachineSnapshot, database: RollbackRestoreOutcome, options: { failSwitch?: unknown; failRelease?: Error } = {}) {
  const events: string[] = [];
  const updates: FlyMachineImageUpdate['body'][] = [];
  const store = tempStore({ SESSION_SECRET: 's' });
  const plan = flyRollbackRestorePlan(machine.config);
  assert.ok(plan);
  const run = () => runRollbackRestore({
    plan, store, log: () => undefined, now: () => Date.parse('2026-12-07T12:07:00.000Z'),
    client: {
      getMachine: async () => structuredClone(machine),
      updateMachine: async body => {
        events.push('switch');
        updates.push(body);
        if (options.failSwitch) throw options.failSwitch;
        return { id: machine.id, config: body.config };
      },
    },
    restoreDatabase: async () => { events.push('restore'); return database; },
    releaseHeldWork: async () => {
      events.push('release-held-work');
      if (options.failRelease) throw options.failRelease;
    },
  });
  return { run, events, updates, store };
}

describe('the restore-only boot of a rollback (F23)', () => {
  test('keeps the image, runs the boot in place of the app, and puts everything back on the switch (containers)', () => {
    const boot = inRestoreBoot(containers()).config as { containers: Array<Record<string, unknown>> };
    const [redis, app] = boot.containers;
    assert.deepEqual(redis, containers().config?.containers && (containers().config?.containers as unknown[])[0], 'Redis keeps running as it is');
    assert.equal(app.image, FROM, 'the restore runs on the version that migrated, which ships it');
    assert.deepEqual(app.exec, ['node', FLY_ROLLBACK_RESTORE_ENTRY]);
    assert.equal('cmd' in app, false);
    // The token: the app secret exposed to the container as an env var, never a files[].secret_name mount (Fly decodes those as base64).
    assert.equal('files' in app, false);
    assert.deepEqual((app.secrets as Array<Record<string, unknown>>).filter(s => s.name === 'PROPR_FLY_UPDATE_TOKEN'), [{ env_var: 'PROPR_FLY_UPDATE_TOKEN', name: 'PROPR_FLY_UPDATE_TOKEN' }]);
    assert.equal(flyRollbackRestorePlan(boot)?.toImage, TO);

    // An update over a Machine left in the restore-only boot gets the app's own command back, too.
    const update = buildFlyMachineImageUpdate(asRead({ id: 'm-123', config: boot }), 'docker.io/propr/app:0.11.0').body.config as typeof boot;
    assert.deepEqual(update.containers[1], { ...(containers().config?.containers as Array<Record<string, unknown>>)[1], image: 'docker.io/propr/app:0.11.0' });
  });

  test('a dashboard launch keeps its command: its script starts Redis, then the boot', () => {
    const boot = inRestoreBoot(dashboard()).config;
    assert.deepEqual(boot.init, { cmd: ['sh', 'scripts/fly-launch-entrypoint.sh'] });
    assert.equal(typeof (boot.env as Record<string, string>)[FLY_ROLLBACK_RESTORE_ENV], 'string');
  });

  test('restores, resumes held work, then switches to the earlier image with the app command, Redis and secrets as they were', async () => {
    const machine = inRestoreBoot(containers());
    const h = restoreHarness(machine, { status: 'restored', snapshot: {} as never, undone: ['002_b.js'], kept: '/data/propr-update/rolled-back-database-x.sqlite' });
    assert.deepEqual(await h.run(), { status: 'switched', database: 'restored' });
    assert.deepEqual(h.events, ['restore', 'release-held-work', 'switch']);
    assert.deepEqual(h.updates[0].config, {
      containers: [
        (containers().config?.containers as unknown[])[0],
        { ...(containers().config?.containers as Array<Record<string, unknown>>)[1], image: TO },
      ],
      metadata: {},
    });
  });

  test('a rollback of an update marks it, so the boot on the earlier image reports a rollback, not a switch never made (M2)', async () => {
    const machine = inRestoreBoot(dashboard());
    const h = restoreHarness(machine, { status: 'compatible' });
    h.store.writeRecord({ phase: 'restarting', action: 'update', fromImage: TO, toImage: FROM, fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: '2026-12-07T12:00:00.000Z' });
    assert.deepEqual(await h.run(), { status: 'switched', database: 'compatible' });
    assert.equal(h.store.readRecord()?.rolledBackAt, '2026-12-07T12:07:00.000Z');
    assert.equal(h.store.readRecord()?.phase, 'restarting', 'the boot on the earlier image settles it');
  });

  test('a new image that failed before it migrated (no record of its own) is told apart as unknown, not as a database that would not start (B1)', async () => {
    const machine = inRestoreBoot(dashboard());
    const h = restoreHarness(machine, { status: 'refused', reason: 'what 0.10.0 applied to the database is unknown (no record)', unknown: true });
    const result = await h.run();
    assert.equal(result.status, 'aborted');
    assert.match((result as { reason: string }).reason, /whether 0\.9\.4 starts on the database cannot be told/);
    assert.doesNotMatch((result as { reason: string }).reason, /would not start/);
  });

  test('a database that cannot be made to fit switches nothing: the Machine is put back as it was, and Settings is told why', async () => {
    const machine = inRestoreBoot(dashboard());
    const h = restoreHarness(machine, { status: 'refused', reason: '0.10.0 applied 1 migration(s) (latest: 002_b.js) and no copy of the database from before is on the volume' });
    h.store.writeRecord({ phase: 'rolling_back', action: 'rollback', fromImage: FROM, toImage: TO, fromVersion: '0.10.0', toVersion: '0.9.4', startedAt: REQUESTED_AT });
    const result = await h.run();
    assert.equal(result.status, 'aborted');
    assert.deepEqual(h.events, ['restore', 'switch'], 'held work is resumed by the instance that boots again');
    assert.deepEqual(h.updates[0].config, dashboard().config, 'the same image and command as before the rollback');
    const record = h.store.readRecord();
    assert.equal(record?.phase, 'failed');
    assert.equal(record?.action, 'rollback');
    assert.match(record?.message ?? '', /rollback to docker\.io\/propr\/app:0\.9\.4 was not made: 0\.10\.0 applied 1 migration.*Machine was put back on docker\.io\/propr\/app:0\.10\.0/);
  });

  test('a database that could not be kept before the restore (F32) switches nothing, and Settings says nothing was overwritten', async () => {
    const machine = inRestoreBoot(dashboard());
    const h = restoreHarness(machine, { status: 'refused', keepFailed: true, reason: 'the database 0.10.0 left could not be kept on the volume before restoring the copy from before it migrated (SQLITE_FULL)' });
    h.store.writeRecord({ phase: 'rolling_back', action: 'rollback', fromImage: FROM, toImage: TO, fromVersion: '0.10.0', toVersion: '0.9.4', startedAt: REQUESTED_AT });
    const result = await h.run();
    assert.equal(result.status, 'aborted');
    assert.deepEqual(h.events, ['restore', 'switch']);
    assert.deepEqual(h.updates[0].config, dashboard().config);
    const message = h.store.readRecord()?.message ?? '';
    assert.match(message, /was not made: the database 0\.10\.0 left could not be kept .*SQLITE_FULL\), so the restore, which would overwrite it, was not made\. The database is unchanged/);
    assert.doesNotMatch(message, /would not start/);
  });

  test('a refusal after a rollback the CLI started (no record on the volume) is recorded too', async () => {
    const h = restoreHarness(inRestoreBoot(containers()), { status: 'refused', reason: 'what 0.10.0 applied to the database is unknown (no record)' });
    await h.run();
    assert.deepEqual(
      { ...h.store.readRecord(), finishedAt: undefined, message: undefined },
      { phase: 'failed', action: 'rollback', fromImage: FROM, toImage: TO, fromVersion: '0.10.0', toVersion: '0.9.4', startedAt: REQUESTED_AT, finishedAt: undefined, message: undefined },
    );
  });

  test('a Machine that no longer asks for this rollback is left alone', async () => {
    const machine = inRestoreBoot(dashboard());
    const h = restoreHarness(machine, { status: 'compatible' });
    const other = inRestoreBoot(dashboard());
    other.config = buildFlyRollbackRestoreBoot(dashboard(), { toImage: TO, token: { secretName: 'PROPR_FLY_UPDATE_TOKEN' }, requestedAt: '2026-12-07T13:00:00.000Z' }).body.config;
    const stale = runRollbackRestore({
      plan: flyRollbackRestorePlan(machine.config) as never, log: () => undefined,
      client: { getMachine: async () => other, updateMachine: async () => { throw new Error('must not switch'); } },
      restoreDatabase: async () => { throw new Error('must not restore'); },
    });
    assert.deepEqual(await stale, { status: 'stale' });
    assert.deepEqual(h.events, []);
  });

  test('a switch whose answer was lost counts when the Machine shows it; otherwise it fails, for the next boot to retry', async () => {
    const lost = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const machine = inRestoreBoot(dashboard());
    const failing = restoreHarness(machine, { status: 'compatible' }, { failSwitch: lost });
    await assert.rejects(failing.run(), /aborted due to timeout/);
    const refused = restoreHarness(machine, { status: 'compatible' }, { failSwitch: new FlyUpdateApiError(422, 'invalid config') });
    await assert.rejects(refused.run(), /invalid config/);
  });

  test('held queues not all resumed: the Machine is not switched to the earlier image, and the boot fails to be retried (F25)', async () => {
    const machine = inRestoreBoot(dashboard());
    const h = restoreHarness(machine, { status: 'compatible' }, { failRelease: new Error('the queues tasks are still paused') });
    await assert.rejects(h.run(), /could not be resumed \(the queues tasks are still paused\)[\s\S]*not switched to docker\.io\/propr\/app:0\.9\.4/);
    assert.deepEqual(h.events, ['restore', 'release-held-work']);
    assert.equal(h.updates.length, 0);
    // The retried boot: the database is restored already, the queues resume, then the switch.
    const retry = restoreHarness(machine, { status: 'compatible' });
    assert.deepEqual(await retry.run(), { status: 'switched', database: 'compatible' });
    assert.deepEqual(retry.events, ['restore', 'release-held-work', 'switch']);
  });
});

describe('releasing held work before a switch to an earlier image (F25)', () => {
  test('resolves only when every held queue resumed', async () => {
    const lines: string[] = [];
    await releaseHeldWorkBeforeSwitch({ releaseLeftoverHold: async () => ({ resumed: ['tasks'], pending: [] }) }, line => lines.push(line));
    assert.match(lines.join('\n'), /resumed the queues held for the restart: tasks/);
    await releaseHeldWorkBeforeSwitch({ releaseLeftoverHold: async () => ({ resumed: [], pending: [] }) }, () => undefined);
  });

  test('a queue left paused, an unreadable hold, or no answer is not a release', async () => {
    await assert.rejects(releaseHeldWorkBeforeSwitch({ releaseLeftoverHold: async () => ({ resumed: ['a'], pending: ['tasks'] }) }, () => undefined),
      /the queues tasks are still paused/);
    await assert.rejects(releaseHeldWorkBeforeSwitch({ releaseLeftoverHold: async () => { throw new Error('The restart hold could not be read'); } }, () => undefined),
      /could not be read/);
    await assert.rejects(releaseHeldWorkBeforeSwitch({ releaseLeftoverHold: () => new Promise(() => undefined) }, () => undefined, 20),
      /Redis did not answer/);
  });
});

