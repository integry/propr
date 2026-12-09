/**
 * #4118 rollback decision, continued from proprUpdateAutoRollback.test.ts:
 * the database is always restored before switching back (also when the guard
 * takes over a failed restore-only boot), what Settings and the notification
 * say afterwards, and the standalone rollback page's pure helpers.
 *
 * Run with: NODE_ENV=test npx tsx --test packages/api/test/proprUpdateAutoRollbackRestore.test.ts
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import {
  FLY_ROLLBACK_REFUSED_METADATA_KEY,
  buildFlyRollbackRestoreBoot,
  flyMachineAppImage,
  flyRollbackRestorePlan,
  type FlyMachineImageUpdate,
  type FlyMachineSnapshot,
} from '@propr/shared';
import { isTopLevelNavigation } from '../services/proprUpdate/rollbackGuardServer.js';
import { renderRollbackGuardPage } from '../services/proprUpdate/rollbackGuardPage.js';
import { restoreDatabaseForTakeover, runRollbackTakeover } from '../services/proprUpdate/rollbackTakeover.js';
import { markUpdateRolledBack } from '../services/proprUpdate/rollbackRestoreRecord.js';
import { notifyFlyUpdateOutcome, reconcileFlyUpdateAtBoot } from '../services/proprUpdate/reconcileAtBoot.js';
import { createUpdateStore, type FlyUpdateRecord } from '../services/proprUpdate/updateStore.js';

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const OLD = 'docker.io/propr/app:0.9.91@sha256:' + '1a'.repeat(32);
const NEW = 'docker.io/propr/app:0.9.92@sha256:' + '2b'.repeat(32);
const SERVICE = { protocol: 'tcp', internal_port: 4000, ports: [{ port: 443, handlers: ['tls', 'http'] }], checks: [{ type: 'http', port: 4000, path: '/health' }] };
const TOKEN = { secretName: 'PROPR_FLY_UPDATE_TOKEN' };

describe('the standalone rollback page: escaping and page-load detection', () => {
  test('the page escapes what it embeds', () => {
    const html = renderRollbackGuardPage({ app: 'a</script><b>', machineId: 'g', fromVersion: '0.9.91', toVersion: '0.9.92' });
    assert.equal(html.includes('a</script><b>'), false);
  });

  test('page loads are told from API calls and assets by navigate mode or an Accept with text/html (G5)', () => {
    assert.equal(isTopLevelNavigation({ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }), true);
    // A service worker passing the page load on with fetch(request): Chrome sends it with dest `empty`.
    assert.equal(isTopLevelNavigation({ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'empty', accept: 'text/html,*/*;q=0.8' }), true);
    assert.equal(isTopLevelNavigation({ 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', accept: 'text/html' }), true);
    assert.equal(isTopLevelNavigation({ accept: 'text/html,application/xhtml+xml' }), true);
    assert.equal(isTopLevelNavigation({ accept: 'application/json' }), false);
    assert.equal(isTopLevelNavigation({ 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script', accept: '*/*' }), false);
  });
});

describe('the database is always restored before switching back', () => {
  /** A volume as @propr/core leaves it: the live database, and the copy 0.9.92 took before it migrated. */
  function volume(options: { copy?: 'ok' | 'missing' | 'garbage'; takenBy?: string } = {}) {
    const dataDir = tempDir('propr-takeover-');
    const dbFilename = join(dataDir, 'propr.sqlite');
    const dir = join(dataDir, 'propr-update');
    mkdirSync(dir, { recursive: true });
    const sqlite = (marker: string) => Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(600, marker)]);
    writeFileSync(dbFilename, sqlite('m'));
    writeFileSync(`${dbFilename}-wal`, 'wal of the migrated database');
    const copy = 'pre-migration-database-abc.sqlite';
    if ((options.copy ?? 'ok') === 'ok') writeFileSync(join(dir, copy), sqlite('o'));
    if (options.copy === 'garbage') writeFileSync(join(dir, copy), 'not a database');
    writeFileSync(join(dir, 'pre-migration-database.json'), JSON.stringify({
      id: 'abc', file: copy, takenAt: '2026-12-09T09:59:00.000Z', takenBy: options.takenBy ?? '0.9.92',
      migrations: ['001_init.js'], pending: ['002_test_only_crash_probe.js'],
    }));
    return { dataDir, dbFilename, dir, sqlite };
  }

  test('the file-system restore keeps the migrated database (with its WAL) and puts the copy back', () => {
    const v = volume();
    const outcome = restoreDatabaseForTakeover({ dbFilename: v.dbFilename, leaving: '0.9.92', target: '0.9.91' });
    assert.equal(outcome.status, 'restored');
    const kept = join(v.dir, 'rolled-back-database-abc.sqlite');
    assert.deepEqual(readFileSync(v.dbFilename), v.sqlite('o'), 'the database as 0.9.91 left it');
    assert.deepEqual(readFileSync(kept), v.sqlite('m'), 'the migrated database is kept');
    assert.equal(readFileSync(`${kept}-wal`, 'utf8'), 'wal of the migrated database');
    assert.equal(existsSync(`${v.dbFilename}-wal`), false);
    assert.ok(JSON.parse(readFileSync(join(v.dir, 'pre-migration-database.json'), 'utf8')).restoredAt);
    // Run again (a retry): nothing more to restore.
    assert.equal(restoreDatabaseForTakeover({ dbFilename: v.dbFilename, leaving: '0.9.92', target: '0.9.91' }).status, 'compatible');
  });

  test('a version that failed before it migrated needs no restore', () => {
    const v = volume({ takenBy: '0.9.91' });
    assert.equal(restoreDatabaseForTakeover({ dbFilename: v.dbFilename, leaving: '0.9.92', target: '0.9.91' }).status, 'compatible');
  });

  for (const copy of ['missing', 'garbage'] as const) {
    test(`a ${copy} copy is refused, and the database left as it is`, () => {
      const v = volume({ copy });
      const outcome = restoreDatabaseForTakeover({ dbFilename: v.dbFilename, leaving: '0.9.92', target: '0.9.91' });
      assert.equal(outcome.status, 'refused');
      assert.deepEqual(readFileSync(v.dbFilename), v.sqlite('m'));
    });
  }

  /** The Machine as the guard's takeover set it up: on NEW, the takeover boot planned. */
  function takenOver() {
    const machine: FlyMachineSnapshot = { id: 'm-1', region: 'iad', config: { image: NEW, services: [SERVICE], env: {}, metadata: {} } };
    const requestedAt = '2026-12-09T10:20:00.000Z';
    const body = buildFlyRollbackRestoreBoot(machine, { toImage: OLD, token: TOKEN, requestedAt, takeover: { reason: 'the restore-only boot failed 3 times' }, automatic: { reason: 'the new version crashed 3 times on boot' } }).body;
    let current: FlyMachineSnapshot = { ...machine, config: body.config };
    const updates: FlyMachineImageUpdate['body'][] = [];
    const metadata: Record<string, string> = {};
    return {
      plan: flyRollbackRestorePlan(body.config)!,
      updates, metadata,
      client: {
        getMachine: async () => structuredClone(current),
        updateMachine: async (next: FlyMachineImageUpdate['body']) => { updates.push(next); current = { ...current, config: next.config }; return current; },
        setMetadata: async (key: string, value: string) => { metadata[key] = value; },
      },
    };
  }

  test('guard takeover after a broken restore boot restores the database, then switches to the previous image', async () => {
    const v = volume();
    const store = createUpdateStore({ DATA_DIR: v.dataDir });
    store.writeRecord({ phase: 'restarting', action: 'update', fromImage: OLD, toImage: NEW, fromVersion: '0.9.91', toVersion: '0.9.92', startedAt: '2026-12-09T10:00:00.000Z' });
    const t = takenOver();
    const result = await runRollbackTakeover({ plan: t.plan, client: t.client, dbFilename: v.dbFilename, app: 'my-propr', store, log: () => undefined });
    assert.deepEqual(result, { status: 'switched', database: 'restored' });
    assert.deepEqual(readFileSync(v.dbFilename), v.sqlite('o'), 'restored before the switch');
    assert.equal(t.updates.length, 1);
    assert.equal(flyMachineAppImage(t.updates[0].config), OLD);
    assert.equal(flyRollbackRestorePlan(t.updates[0].config), null, 'the app command, no restore plan');
    const record = store.readRecord() as FlyUpdateRecord;
    assert.equal(record.keptDatabase, join(v.dir, 'rolled-back-database-abc.sqlite'));
    assert.equal(record.automaticRollback?.reason, 'the new version crashed 3 times on boot');
    assert.equal(record.notifyPending, true);
  });

  test('a missing pre-update copy causes no switch, and a clear report on the volume and the Machine', async () => {
    const v = volume({ copy: 'missing' });
    const store = createUpdateStore({ DATA_DIR: v.dataDir });
    const t = takenOver();
    const result = await runRollbackTakeover({ plan: t.plan, client: t.client, dbFilename: v.dbFilename, app: 'my-propr', store, log: () => undefined });
    assert.equal(result.status, 'refused');
    assert.equal(t.updates.length, 0, 'never switched to an image that would refuse the database');
    const refusal = t.metadata[FLY_ROLLBACK_REFUSED_METADATA_KEY];
    assert.match(refusal, /is missing/);
    assert.match(refusal, /propr deploy fly --update --rollback --app my-propr/);
    const record = store.readRecord() as FlyUpdateRecord;
    assert.equal(record.phase, 'failed');
    assert.equal(record.notifyPending, true);
    assert.match(record.message ?? '', /needs|missing/);
  });
});

describe('afterwards: Settings and the notification', () => {
  test('the version rolled back to says it was rolled back automatically, why, where the database is kept, and notifies once', async () => {
    const dataDir = tempDir('propr-auto-record-');
    const store = createUpdateStore({ DATA_DIR: dataDir });
    store.writeRecord({ phase: 'restarting', action: 'update', fromImage: OLD, toImage: NEW, fromVersion: '0.9.91', toVersion: '0.9.92', startedAt: '2026-12-09T10:00:00.000Z' });
    const plan = flyRollbackRestorePlan(buildFlyRollbackRestoreBoot(
      { id: 'm-1', config: { image: NEW, env: {} } },
      { toImage: OLD, token: TOKEN, requestedAt: '2026-12-09T10:05:00.000Z', automatic: { reason: 'the new version crashed 3 times on boot' } },
    ).body.config)!;
    markUpdateRolledBack({ plan, store }, () => Date.parse('2026-12-09T10:05:30.000Z'), '/data/propr-update/rolled-back-database-abc.sqlite');
    const settled = reconcileFlyUpdateAtBoot(store, { currentVersion: '0.9.91', log: () => undefined });
    assert.equal(settled?.message,
      'Automatically rolled back from 0.9.92 to 0.9.91 because the new version crashed 3 times on boot. '
      + 'The database was restored from the copy taken before the update; the one 0.9.92 left (with its migrations) is kept at /data/propr-update/rolled-back-database-abc.sqlite.');
    const sent: Array<{ title: string; body: string }> = [];
    assert.equal(await notifyFlyUpdateOutcome(store, async notice => { sent.push(notice); }), true);
    assert.equal(await notifyFlyUpdateOutcome(store, async notice => { sent.push(notice); }), false, 'once');
    assert.equal(sent.length, 1);
    assert.match(sent[0].title, /rolled back automatically from 0\.9\.92/);
    assert.match(sent[0].body, /crashed 3 times on boot/);
  });
});
