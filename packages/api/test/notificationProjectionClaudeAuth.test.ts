import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, describe, test } from 'node:test';
import type { Knex } from 'knex';
import { closeConnection, closeEventPublisher, NotificationService } from '@propr/core';
import { NotificationProjectionService } from '../services/notificationProjectionService.js';
import {
  countNotificationEvents,
  countUndismissedNotificationReceipts,
  createNotificationProjectionTestHarness,
} from './notificationProjectionTestHarness.js';

let database: Knex;
let clock: number;
let projection: NotificationProjectionService;

const iso = (): string => new Date(clock).toISOString();

beforeEach(async () => {
  clock = Date.now() - 60_000;
  ({ database, projection } = await createNotificationProjectionTestHarness(
    () => new Date(clock),
  ));
});

afterEach(async () => {
  projection.close();
  await database.destroy();
});

after(async () => {
  await closeConnection();
  // Notification writes now publish a push event; close the publisher's Redis
  // client so a test process is not held open by best-effort telemetry.
  await closeEventPublisher();
});

const claude = { id: 'claude-1', type: 'claude', alias: 'claude-production' };

describe('Agent auth health projection', { concurrency: false }, () => {
  test('a fresh instance or unavailable configuration raises no auth failure', async () => {
    await projection.projectSystemSnapshot({ timestamp: iso(), claudeAuth: 'disconnected', agentAuth: [] });
    await projection.projectSystemSnapshot({ timestamp: iso(), claudeAuth: 'unknown' });
    assert.equal(await countNotificationEvents(database), 0);
  });

  test('agents still being set up do not create system failures', async () => {
    const types = ['claude', 'codex', 'pi', 'opencode', 'vibe', 'antigravity'];
    await projection.projectSystemSnapshot({
      timestamp: iso(), claudeAuth: 'disconnected',
      agentAuth: types.map(type => ({ id: type, alias: type, type, status: 'not_signed_in' })),
    });
    assert.equal(await countNotificationEvents(database), 0);
  });

  test('names the agent with the expired login and dismisses its alert on recovery or disable', async () => {
    const project = async (agentAuth: Array<Record<string, string>>) => {
      clock += 1_000;
      await projection.projectSystemSnapshot({ timestamp: iso(), agentAuth });
    };
    const expired = { ...claude, status: 'expired' };
    const ready = { ...claude, status: 'ready' };
    const anotherClaude = { ...ready, id: 'claude-2', alias: 'claude-backup' };
    await project([ready, anotherClaude]);
    await project([expired, anotherClaude]);
    await project([expired, anotherClaude]);
    const event = await database('notification_events').first();
    assert.equal(event.title, 'Claude agent “claude-production” needs sign-in');
    assert.match(event.body, /login.+has expired/);
    assert.equal(JSON.parse(event.metadata_json).componentLabel, 'Agent sign-in');
    assert.equal(await countNotificationEvents(database), 1);
    assert.equal(await countUndismissedNotificationReceipts(database, 'system_failure'), 1);

    await projection.projectSystemSnapshot({ timestamp: iso(), claudeAuth: 'unknown' });
    await project([{ ...claude, status: 'unknown' }, anotherClaude]);
    assert.equal(await countUndismissedNotificationReceipts(database, 'system_failure'), 1);
    await project([ready, anotherClaude]);
    assert.equal(await countUndismissedNotificationReceipts(database, 'system_failure'), 0);

    await project([expired, anotherClaude]);
    assert.equal(await countNotificationEvents(database), 2);
    assert.equal(await countUndismissedNotificationReceipts(database, 'system_failure'), 1);
    await project([anotherClaude]);
    assert.equal(await countNotificationEvents(database), 2);
    assert.equal(await countUndismissedNotificationReceipts(database, 'system_failure'), 0);
  });

  test('a complete snapshot retires a healthy agent before an older expired observation arrives', async () => {
    const readyAt = iso();
    clock += 1_000;
    const expiredAt = iso();
    clock += 1_000;
    const removedAt = iso();
    await projection.projectSystemSnapshot({
      timestamp: readyAt, agentAuth: [{ ...claude, status: 'ready' }],
    });
    await projection.projectSystemSnapshot({ timestamp: removedAt, agentAuth: [] });
    await projection.projectSystemSnapshot({
      timestamp: expiredAt, agentAuth: [{ ...claude, status: 'expired' }],
    });

    const state = await database('notification_system_failure_state')
      .where('component', 'like', 'agent-auth:%').whereNot('component', 'agent-auth:').first();
    assert.equal(state.last_snapshot_at, removedAt);
    assert.equal(state.failure_status, null);
    assert.equal(await countNotificationEvents(database), 0);

    clock += 1_000;
    await projection.projectSystemSnapshot({
      timestamp: iso(), agentAuth: [{ ...claude, status: 'expired' }],
    });
    assert.equal(await countUndismissedNotificationReceipts(database, 'system_failure'), 1);
  });

  test('a newer response timestamp cannot revive a retired agent from cached auth data', async () => {
    const expired = [{ ...claude, status: 'expired' }];
    const expiredAt = iso();
    await projection.projectSystemSnapshot({ timestamp: expiredAt, agentAuth: expired });
    clock += 1_000;
    await projection.projectSystemSnapshot({ timestamp: iso(), agentAuth: [] });
    clock += 1_000;
    await projection.projectSystemSnapshot({
      timestamp: iso(), agentAuthObservedAt: expiredAt, agentAuth: expired,
    });

    assert.equal(await countNotificationEvents(database), 1);
    assert.equal(await countUndismissedNotificationReceipts(database, 'system_failure'), 0);
  });

  test('a complete removal fences the first expired observation across projection instances', async () => {
    const expiredAt = iso();
    const expired = [{ ...claude, status: 'expired' }];
    clock += 1_000;
    await projection.projectSystemSnapshot({ timestamp: iso(), agentAuth: [] });

    const nextProjection = new NotificationProjectionService({ database, now: () => new Date(clock) });
    try {
      clock += 1_000;
      await nextProjection.projectSystemSnapshot({
        timestamp: iso(), agentAuthObservedAt: expiredAt, agentAuth: expired,
      });
      assert.equal(await countNotificationEvents(database), 0);
      assert.equal(await countUndismissedNotificationReceipts(database, 'system_failure'), 0);

      await nextProjection.projectSystemSnapshot({ timestamp: iso(), agentAuth: expired });
      assert.equal(await countNotificationEvents(database), 1);
      await projection.projectSystemSnapshot({ timestamp: expiredAt, agentAuth: [] });
      assert.equal(await countUndismissedNotificationReceipts(database, 'system_failure'), 1);
    } finally {
      nextProjection.close();
    }
  });

  test('a snapshot without auth data does not advance the auth watermark', async () => {
    const expiredAt = iso();
    clock += 1_000;
    await projection.projectSystemSnapshot({ timestamp: iso(), claudeAuth: 'unknown' });
    await projection.projectSystemSnapshot({
      timestamp: expiredAt, agentAuth: [{ ...claude, status: 'expired' }],
    });

    assert.equal(await countUndismissedNotificationReceipts(database, 'system_failure'), 1);
  });

  test('a failed auth projection rolls back its watermark and earlier transitions', async () => {
    const expiredAt = iso();
    const expired = { ...claude, status: 'expired' };
    await database.raw(`
      CREATE TRIGGER reject_backup_alert BEFORE INSERT ON notification_events
      WHEN NEW.title LIKE '%claude-backup%'
      BEGIN SELECT RAISE(ABORT, 'backup alert failed'); END
    `);
    clock += 1_000;
    await assert.rejects(projection.projectSystemSnapshot({
      timestamp: iso(),
      agentAuth: [expired, { ...expired, id: 'claude-2', alias: 'claude-backup' }],
    }), /backup alert failed/);
    assert.equal(await countNotificationEvents(database), 0);

    await projection.projectSystemSnapshot({ timestamp: expiredAt, agentAuth: [expired] });
    assert.equal(await countUndismissedNotificationReceipts(database, 'system_failure'), 1);
  });

  test('reconciles a legacy stale card without changing unrelated inbox history', async () => {
    const notifications = new NotificationService({ database, now: () => new Date(clock) });
    await notifications.createNotificationEvent({
      deduplicationKey: 'legacy-claude-auth-failure',
      kind: 'system_failure',
      severity: 'error',
      target: { type: 'system_failure', component: 'claudeAuth' },
      title: 'System component unhealthy',
      body: 'claudeAuth is not reporting a healthy status.',
      actions: ['dismiss'],
      occurredAt: iso(),
    }, ['admin-user']);
    await notifications.createNotificationEvent({
      deduplicationKey: 'unrelated-redis-failure',
      kind: 'system_failure',
      severity: 'error',
      target: { type: 'system_failure', component: 'redis' },
      title: 'System component unhealthy',
      body: 'redis is not reporting a healthy status.',
      actions: ['dismiss'],
      occurredAt: iso(),
    }, ['admin-user']);

    clock += 1_000;
    await projection.projectSystemSnapshot({ timestamp: iso(), claudeAuth: 'not_applicable' });

    const receipts = await database('notification_user_states as receipt')
      .join('notification_events as event', 'event.event_id', 'receipt.event_id')
      .select('event.deduplication_key', 'receipt.dismissed_at')
      .orderBy('event.deduplication_key');
    assert.equal(await countNotificationEvents(database), 2, 'audit events are retained');
    assert.equal(
      receipts.find(receipt => receipt.deduplication_key === 'legacy-claude-auth-failure')?.dismissed_at !== null,
      true,
    );
    assert.equal(
      receipts.find(receipt => receipt.deduplication_key === 'unrelated-redis-failure')?.dismissed_at,
      null,
    );
  });
});
