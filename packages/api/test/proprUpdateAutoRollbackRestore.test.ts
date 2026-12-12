/**
 * #4118 rollback decision, continued from proprUpdateAutoRollback.test.ts:
 * what Settings and the notification say after an automatic rollback, and
 * the standalone rollback page's pure helpers.
 *
 * Run with: NODE_ENV=test npx tsx --test packages/api/test/proprUpdateAutoRollbackRestore.test.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { buildFlyRollbackRestoreBoot, flyRollbackRestorePlan } from '@propr/shared';
import { isTopLevelNavigation } from '../services/proprUpdate/rollbackGuardServer.js';
import { renderRollbackGuardPage } from '../services/proprUpdate/rollbackGuardPage.js';
import { markUpdateRolledBack } from '../services/proprUpdate/rollbackRestoreRecord.js';
import { notifyFlyUpdateOutcome, reconcileFlyUpdateAtBoot } from '../services/proprUpdate/reconcileAtBoot.js';
import { createUpdateStore } from '../services/proprUpdate/updateStore.js';

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const OLD = 'docker.io/propr/app:0.9.91@sha256:' + '1a'.repeat(32);
const NEW = 'docker.io/propr/app:0.9.92@sha256:' + '2b'.repeat(32);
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

  test('a notification finishing after a newer update started leaves that update\'s record unchanged (F39)', async () => {
    const store = createUpdateStore({ DATA_DIR: tempDir('propr-auto-notify-race-') });
    store.writeRecord({
      phase: 'failed', action: 'update', fromImage: OLD, toImage: NEW, fromVersion: '0.9.91', toVersion: '0.9.92',
      startedAt: '2026-12-09T10:00:00.000Z', finishedAt: '2026-12-09T10:06:00.000Z', rolledBackAt: '2026-12-09T10:05:30.000Z',
      automaticRollback: { reason: 'the new version crashed 3 times on boot', at: '2026-12-09T10:05:30.000Z' }, notifyPending: true,
    });
    let deliver!: () => void;
    const delivered = new Promise<void>(resolve => { deliver = resolve; });
    const notifying = notifyFlyUpdateOutcome(store, async () => { await delivered; });
    // Update B is recorded (switchMachine writes it right before the switch) while A's notice is being sent.
    const updateB = { phase: 'restarting' as const, action: 'update' as const, fromImage: OLD, toImage: NEW, fromVersion: '0.9.91', toVersion: '0.9.92', startedAt: '2026-12-09T11:00:00.000Z' };
    store.writeRecord(updateB);
    deliver();
    assert.equal(await notifying, true);
    assert.deepEqual(store.readRecord(), updateB);
    // B's own rollback can still annotate its record.
    const plan = flyRollbackRestorePlan(buildFlyRollbackRestoreBoot(
      { id: 'm-1', config: { image: NEW, env: {} } },
      { toImage: OLD, token: TOKEN, requestedAt: '2026-12-09T11:05:00.000Z', automatic: { reason: 'it did not report healthy' } },
    ).body.config)!;
    markUpdateRolledBack({ plan, store }, () => Date.parse('2026-12-09T11:05:30.000Z'));
    assert.equal(store.readRecord()?.startedAt, updateB.startedAt);
    assert.equal(store.readRecord()?.notifyPending, true);
  });

  test('the same record, still pending after delivery, is marked told', async () => {
    const store = createUpdateStore({ DATA_DIR: tempDir('propr-auto-notify-same-') });
    const pending = {
      phase: 'failed' as const, action: 'rollback' as const, fromImage: NEW, toImage: OLD, fromVersion: '0.9.92', toVersion: '0.9.91',
      startedAt: '2026-12-09T10:00:00.000Z', finishedAt: '2026-12-09T10:06:00.000Z', message: 'refused', notifyPending: true,
    };
    store.writeRecord(pending);
    assert.equal(await notifyFlyUpdateOutcome(store, async () => true), true);
    assert.deepEqual(store.readRecord(), { ...pending, notifyPending: false });
  });
});
