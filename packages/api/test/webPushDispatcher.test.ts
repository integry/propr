/* eslint-disable max-lines -- dispatcher policy and delivery regressions share one fixture */
import assert from 'node:assert/strict';
import { createECDH, createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import webPush from 'web-push';
import { resolveInstanceWebPushConfiguration } from '../services/instanceWebPushConfiguration.js';
import { createNotificationRoutes } from '../routes/notificationRoutes.js';
import { createServer } from 'node:http';
import { after, afterEach, beforeEach, describe, test } from 'node:test';
import knex, { type Knex } from 'knex';
import type { SendResult } from 'web-push';
import { closeConnection, type BetterSqliteConnection } from '../../core/src/db/connection.js';
import { closeEventPublisher } from '../../core/src/utils/eventPublisher.js';
import { up as createNotificationSchema } from '../../core/src/db/migrations/20260802000000_create_notification_schema.js';
import { up as addPreferenceApis } from '../../core/src/db/migrations/20260802010000_add_notification_preference_apis.js';
import { up as addAdvertisedActions } from '../../core/src/db/migrations/20260824020000_add_notification_advertised_actions.js';
import { NotificationService } from '../../core/src/services/notificationService.js';
import { WebPushDispatcher } from '../services/webPushDispatcher.js';

const success: SendResult = { statusCode: 201, body: '', headers: {} };
const HISTORICAL_FIXTURE_TIME = Date.parse('2020-01-01T00:00:00.000Z');
const DISPATCH_FIXTURE_TIME = HISTORICAL_FIXTURE_TIME + 60_000;
const ISO_TIMESTAMP_FORMAT = '%Y-%m-%dT%H:%M:%fZ';
let sqliteFixtureTime = DISPATCH_FIXTURE_TIME;

interface TestSqliteConnection extends BetterSqliteConnection {
  function(
    name: string,
    options: { varargs: true },
    callback: (...values: unknown[]) => string | null,
  ): void;
}

function historicalFixtureTime(): Date {
  return new Date(HISTORICAL_FIXTURE_TIME);
}

function dispatchFixtureTime(): Date {
  return new Date(DISPATCH_FIXTURE_TIME);
}

function fixtureStrftime(format: unknown, value: unknown, ...modifiers: unknown[]): string | null {
  if (format !== ISO_TIMESTAMP_FORMAT) return null;
  let timestamp = value === 'now'
    ? sqliteFixtureTime
    : Date.parse(String(value));
  if (!Number.isFinite(timestamp)) return null;
  for (const modifier of modifiers) {
    const seconds = /^([+-]\d+(?:\.\d+)?) seconds$/.exec(String(modifier));
    if (!seconds) return null;
    timestamp += Number(seconds[1]) * 1_000;
  }
  return new Date(timestamp).toISOString();
}

function createDatabase(): Knex {
  return knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: {
      afterCreate(
        connection: TestSqliteConnection,
        done: (error: Error | null, connection: TestSqliteConnection) => void,
      ) {
        // Keep SQLite claim/lease checks on the dispatcher's fixed fixture clock.
        connection.function('strftime', { varargs: true }, fixtureStrftime);
        connection.pragma('foreign_keys = ON');
        connection.pragma('recursive_triggers = ON');
        done(null, connection);
      },
    },
  });
}

function vapidConfiguration() {
  // Keep the fixture full-width because getPrivateKey() can omit leading zero bytes.
  const privateKey = Buffer.alloc(32);
  privateKey[31] = 1;
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(privateKey);
  return {
    subject: 'mailto:notifications@example.com',
    publicKey: ecdh.getPublicKey(undefined, 'uncompressed').toString('base64url'),
    privateKey: privateKey.toString('base64url'),
  };
}

function browserPublicKey(privateKeyValue = 7): string {
  const privateKey = Buffer.alloc(32);
  privateKey[31] = privateKeyValue;
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(privateKey);
  return ecdh.getPublicKey(undefined, 'uncompressed').toString('base64url');
}

let database: Knex;
let notifications: NotificationService;
let userSequence = 0;

beforeEach(async () => {
  sqliteFixtureTime = DISPATCH_FIXTURE_TIME;
  database = createDatabase();
  await createNotificationSchema(database);
  await addPreferenceApis(database);
  await addAdvertisedActions(database);
  notifications = new NotificationService({
    database,
    now: historicalFixtureTime,
    publishUpdate: async () => undefined,
  });
});

afterEach(async () => database.destroy());
after(async () => {
  await closeConnection();
  // Notification writes now publish a push event; close the publisher's Redis
  // client so a test process is not held open by best-effort telemetry.
  await closeEventPublisher();
});

async function queuedEvent(options: {
  pushEnabled?: boolean;
  quietHours?: { start: string; end: string; timezone: string };
  body?: string;
  endpoint?: string;
  service?: NotificationService;
  badgeEnabled?: boolean;
  advertiseStop?: boolean;
  prNumber?: number;
} = {}) {
  const service = options.service ?? notifications;
  userSequence += 1;
  const userId = `push-user-${userSequence}`;
  await service.updateNotificationPreferences(userId, {
    preferences: { task: { pushEnabled: options.pushEnabled ?? true } },
    ...(options.quietHours === undefined ? {} : { quietHours: options.quietHours }),
    ...(options.badgeEnabled === undefined ? {} : { badgeEnabled: options.badgeEnabled }),
  });
  const subscription = await service.upsertPushSubscription(userId, {
    endpoint: options.endpoint ?? `https://fcm.googleapis.com/fcm/send/${userId}`,
    expirationTime: null,
    keys: { p256dh: browserPublicKey(), auth: 'A'.repeat(22) },
  });
  const event = await service.createNotificationEvent({
    deduplicationKey: `dispatcher:${userId}`,
    kind: 'task',
    severity: 'error',
    target: { type: 'task', repository: 'integry/propr', taskId: `task-${userId}`, ...(options.prNumber === undefined ? {} : { prNumber: options.prNumber }) },
    title: 'Sensitive custom title',
    body: options.body ?? 'SECRET prompt text must stay out of the lock screen payload',
    actions: options.advertiseStop ? ['stop', 'dismiss'] : [],
    recipients: [{ userId, pushEnabled: true }],
  });
  return { userId, subscription, event };
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function dispatcher(sender: {
  sendNotification: (...args: Parameters<NonNullable<ConstructorParameters<typeof WebPushDispatcher>[0]['sender']>['sendNotification']>) => Promise<SendResult>;
}, overrides: Partial<ConstructorParameters<typeof WebPushDispatcher>[0]> = {}) {
  return new WebPushDispatcher({
    database,
    configuration: vapidConfiguration(),
    sender,
    frontendUrl: 'https://app.example.com/?tenant=installation-1',
    apiBaseUrl: 'https://api.example.com',
    leaseMs: 5_000,
    requestTimeoutMs: 1_000,
    now: dispatchFixtureTime,
    ...overrides,
  });
}

describe('Web Push dispatcher', { concurrency: false }, () => {
  test('automatic startup advertises the same key that verifies actual dispatcher VAPID signing', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'propr-push-signing-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const resolved = resolveInstanceWebPushConfiguration({ DATA_DIR: directory, API_PUBLIC_URL: 'https://api.example.com' });
    assert.ok(resolved.configured);
    let advertised: { push: { configured: boolean; vapidPublicKey: string } } | undefined;
    const routes = createNotificationRoutes({
      resolvedWebPushConfiguration: resolved,
      webPushDispatcherConfigured: true,
      getWebPushConfiguration: () => { throw new Error('must not reread environment'); },
    });
    const response = { json: (value: typeof advertised) => { advertised = value; } } as Response;
    await routes.getConfiguration({ user: { id: 'user' } } as Request, response);
    assert.ok(advertised?.push.configured);
    assert.equal(JSON.stringify(advertised).includes(resolved.privateKey), false);
    await queuedEvent();
    let signed = false;
    const worker = dispatcher({ sendNotification: async (subscription, payload, options) => {
      const request = webPush.generateRequestDetails(subscription, payload, options);
      const authorization = String(request.headers.Authorization);
      const match = /^vapid t=([^,]+), k=(.+)$/.exec(authorization);
      assert.ok(match);
      assert.equal(match[2], advertised!.push.vapidPublicKey);
      const [header, claims, signature] = match[1].split('.');
      const point = Buffer.from(advertised!.push.vapidPublicKey, 'base64url');
      const publicKey = createPublicKey({ format: 'jwk', key: {
        kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url'),
      } });
      assert.ok(verify('sha256', Buffer.from(`${header}.${claims}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
      assert.equal(JSON.parse(Buffer.from(claims, 'base64url').toString()).sub, resolved.subject);
      signed = true;
      return success;
    } }, { resolvedConfiguration: resolved });
    assert.equal(await worker.runOnce(), 1);
    assert.ok(signed);
  });

  test('fans one eligible event out to every active subscription', async () => {
    userSequence += 1;
    const userId = `fanout-user-${userSequence}`;
    await notifications.updateNotificationPreferences(userId, {
      preferences: { task: { pushEnabled: true } },
    });
    for (const suffix of ['desktop', 'mobile']) {
      await notifications.upsertPushSubscription(userId, {
        endpoint: `https://fcm.googleapis.com/fcm/send/${userId}-${suffix}`,
        expirationTime: null,
        keys: { p256dh: browserPublicKey(), auth: 'A'.repeat(22) },
      });
    }
    await notifications.createNotificationEvent({
      deduplicationKey: `fanout:${userId}`,
      kind: 'task',
      target: { type: 'task', repository: 'integry/propr', taskId: userId },
      title: 'Task update',
      body: 'A task update is ready.',
      recipients: [{ userId, pushEnabled: true }],
    });

    assert.equal(Number((await database('push_delivery_jobs').count('* as count').first())?.count), 2);
  });

  test('delivers an allowed event with a lock-screen-safe payload', async () => {
    const { event } = await queuedEvent();
    const payloads: string[] = [];
    const worker = dispatcher({
      sendNotification: async (_subscription, payload) => {
        payloads.push(payload);
        return success;
      },
    });

    assert.equal(await worker.runOnce(), 1);
    assert.equal(payloads.length, 1);
    const payload = JSON.parse(payloads[0]) as Record<string, unknown>;
    assert.equal(payload.eventId, event.id);
    assert.equal(payload.unreadCount, 1);
    assert.equal(payload.apiBaseUrl, 'https://api.example.com/');
    assert.match(String(payload.deepLink), /^https:\/\/app\.example\.com\/tasks\//);
    assert.match(String(payload.deepLink), /tenant=installation-1/);
    assert.equal(payloads[0].includes('Sensitive custom title'), false);
    assert.equal(payloads[0].includes('SECRET prompt text'), false);
    assert.ok(Array.isArray(payload.actions));
    assert.ok(payload.actions.length <= 2);

    const job = await database('push_delivery_jobs').first();
    assert.equal(job.status, 'delivered');
    assert.equal(job.attempt_count, 1);
  });

  for (const completionType of ['implementation', 'fix', 'ultrafix', 'merge', 'switch', 'goal', 'legacy']) {
    test(`push opens the ${completionType} producer, including its View details action`, async () => {
      const userId = `producer-${completionType}`;
      await notifications.updateNotificationPreferences(userId, {
        preferences: { pull_request: { pushEnabled: true } },
      });
      await notifications.upsertPushSubscription(userId, {
        endpoint: `https://fcm.googleapis.com/fcm/send/${userId}`,
        expirationTime: null, keys: { p256dh: browserPublicKey(), auth: 'A'.repeat(22) },
      });
      await notifications.createNotificationEvent({
        deduplicationKey: userId, kind: 'pull_request',
        target: { type: 'pull_request', repository: 'integry/propr', prNumber: 42 },
        metadata: completionType === 'legacy' ? {} : {
          completedImplementationTaskId: `${completionType}-task`, completionType,
          ...(completionType === 'goal' ? { goalId: 'goal-1' } : {}),
        },
        action: { type: 'external_link', label: 'Open PR', href: 'https://github.com/integry/propr/pull/42' },
        title: 'PR update', body: 'Completed', recipients: [{ userId, pushEnabled: true }],
      });
      const payloads: string[] = [];
      const worker = dispatcher({ sendNotification: async (_subscription, payload) => {
        payloads.push(payload); return success;
      } });
      assert.equal(await worker.runOnce(), 1);
      const payload = JSON.parse(payloads[0]);
      const expected = completionType === 'legacy' ? 'https://github.com/integry/propr/pull/42'
        : `https://app.example.com/${completionType === 'goal' ? 'goals/goal-1' : `tasks/${completionType}-task`}?tenant=installation-1`;
      assert.equal(payload.deepLink, expected);
      assert.equal(payload.actions[0].url, expected);
    });
  }

  test('keeps the indexing branch in the web-push Browse deep link', async () => {
    userSequence += 1;
    const userId = `indexing-push-user-${userSequence}`;
    await notifications.updateNotificationPreferences(userId, {
      preferences: { indexing: { pushEnabled: true } },
    });
    await notifications.upsertPushSubscription(userId, {
      endpoint: `https://fcm.googleapis.com/fcm/send/${userId}`,
      expirationTime: null,
      keys: { p256dh: browserPublicKey(), auth: 'A'.repeat(22) },
    });
    await notifications.createNotificationEvent({
      deduplicationKey: `indexing-dispatcher:${userId}`,
      kind: 'indexing',
      severity: 'error',
      target: { type: 'indexing', repository: 'integry/propr', branch: 'release/2026 Q1' },
      title: 'Repository indexing failed',
      body: 'Indexing failed.',
      actions: [],
      recipients: [{ userId, pushEnabled: true }],
    });

    const payloads: string[] = [];
    const worker = dispatcher({
      sendNotification: async (_subscription, payload) => {
        payloads.push(payload);
        return success;
      },
    });

    assert.equal(await worker.runOnce(), 1);
    const deepLink = new URL((JSON.parse(payloads[0]) as { deepLink: string }).deepLink);
    assert.equal(deepLink.pathname, '/summaries/integry/propr');
    assert.equal(deepLink.searchParams.get('branch'), 'release/2026 Q1');
  });

  test('appends the indexing branch to branchless Browse navigate actions', async () => {
    userSequence += 1;
    const userId = `indexing-action-user-${userSequence}`;
    await notifications.updateNotificationPreferences(userId, {
      preferences: { indexing: { pushEnabled: true } },
    });
    await notifications.upsertPushSubscription(userId, {
      endpoint: `https://fcm.googleapis.com/fcm/send/${userId}`,
      expirationTime: null,
      keys: { p256dh: browserPublicKey(), auth: 'A'.repeat(22) },
    });
    await notifications.createNotificationEvent({
      deduplicationKey: `indexing-action-dispatcher:${userId}`,
      kind: 'indexing',
      severity: 'error',
      target: { type: 'indexing', repository: 'integry/propr', branch: 'release/2026' },
      title: 'Repository indexing failed',
      body: 'Indexing failed.',
      action: { type: 'navigate', label: 'Browse summaries', href: '/summaries/integry/propr' },
      actions: [],
      recipients: [{ userId, pushEnabled: true }],
    });

    const payloads: string[] = [];
    const worker = dispatcher({
      sendNotification: async (_subscription, payload) => {
        payloads.push(payload);
        return success;
      },
    });

    assert.equal(await worker.runOnce(), 1);
    const payload = JSON.parse(payloads[0]) as {
      deepLink: string;
      actions: Array<{ url: string }>;
    };
    const deepLink = new URL(payload.deepLink);
    assert.equal(deepLink.pathname, '/summaries/integry/propr');
    assert.equal(deepLink.searchParams.get('branch'), 'release/2026');
    assert.equal(deepLink.searchParams.get('tenant'), 'installation-1');
    const actionUrl = new URL(payload.actions[0].url);
    assert.equal(actionUrl.pathname, '/summaries/integry/propr');
    assert.equal(actionUrl.searchParams.get('branch'), 'release/2026');
  });

  test('never turns an advertised stop into a push-click action', async () => {
    await queuedEvent({ advertiseStop: true });
    const payloads: string[] = [];
    const worker = dispatcher({
      sendNotification: async (_subscription, payload) => {
        payloads.push(payload);
        return success;
      },
    });

    assert.equal(await worker.runOnce(), 1);
    const payload = JSON.parse(payloads[0]) as { actions?: Array<{ action?: string }> };
    assert.equal(payload.actions?.some(action => action.action === 'stop'), false);
  });

  test('turns plan actions into intent-only Planner Studio links', async () => {
    userSequence += 1;
    const userId = `plan-push-user-${userSequence}`;
    await notifications.updateNotificationPreferences(userId, {
      preferences: { plan: { pushEnabled: true } },
    });
    await notifications.upsertPushSubscription(userId, {
      endpoint: `https://fcm.googleapis.com/fcm/send/${userId}`,
      expirationTime: null,
      keys: { p256dh: browserPublicKey(), auth: 'A'.repeat(22) },
    });
    await notifications.createNotificationEvent({
      deduplicationKey: `plan-dispatcher:${userId}`,
      kind: 'plan',
      severity: 'success',
      target: { type: 'plan', repository: 'integry/propr', draftId: 'draft-1' },
      title: 'Plan ready',
      body: 'A plan is ready.',
      actions: ['refine', 'approve_execute', 'dismiss'],
      recipients: [{ userId, pushEnabled: true }],
    });
    const payloads: string[] = [];
    const worker = dispatcher({
      sendNotification: async (_subscription, payload) => {
        payloads.push(payload);
        return success;
      },
    });

    assert.equal(await worker.runOnce(), 1);
    const payload = JSON.parse(payloads[0]) as {
      deepLink: string;
      actions: Array<{ action: string; url: string }>;
    };
    assert.equal(new URL(payload.deepLink).searchParams.has('intent'), false);
    assert.deepEqual(payload.actions.map(action => action.action), ['refine', 'approve-execute']);
    assert.equal(new URL(payload.actions[0].url).searchParams.get('intent'), 'refine');
    assert.equal(new URL(payload.actions[1].url).searchParams.get('intent'), 'approve_execute');
  });

  test('keeps the Inbox event but creates no job when the category is disabled', async () => {
    const { userId } = await queuedEvent({ pushEnabled: false });

    assert.equal((await notifications.listNotifications(userId)).notifications.length, 1);
    assert.equal(Number((await database('push_delivery_jobs').count('* as count').first())?.count), 0);
  });

  test('omits unread badge counts when the user disables app badging', async () => {
    await queuedEvent({ badgeEnabled: false });
    const payloads: string[] = [];
    const worker = dispatcher({
      sendNotification: async (_subscription, payload) => {
        payloads.push(payload);
        return success;
      },
    });

    assert.equal(await worker.runOnce(), 1);
    assert.equal((JSON.parse(payloads[0]) as { unreadCount: unknown }).unreadCount, null);
  });

  test('does not claim work during quiet hours', async () => {
    const now = dispatchFixtureTime();
    const start = `${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}`;
    const endDate = new Date(now.getTime() + 60_000);
    const end = `${String(endDate.getUTCHours()).padStart(2, '0')}:${String(endDate.getUTCMinutes()).padStart(2, '0')}`;
    await queuedEvent({ quietHours: { start, end, timezone: 'UTC' } });
    let calls = 0;
    const worker = dispatcher({
      sendNotification: async () => { calls += 1; return success; },
    });

    assert.equal(await worker.runOnce(), 0);
    assert.equal(calls, 0);
    assert.equal((await database('push_delivery_jobs').first()).status, 'pending');
  });

  test('cancels handled quiet-hour jobs for the exact recipient across subscriptions', async () => {
    const quietHours = { start: '00:00', end: '00:02', timezone: 'UTC' };
    const untouched = await queuedEvent({ quietHours });
    const read = await queuedEvent({ quietHours });
    const dismissed = await queuedEvent({ quietHours });
    await notifications.upsertPushSubscription(read.userId, {
      endpoint: 'https://fcm.googleapis.com/fcm/send/second-read-device',
      expirationTime: null,
      keys: { p256dh: browserPublicKey(8), auth: 'A'.repeat(22) },
    });
    const shared = await notifications.createNotificationEvent({
      deduplicationKey: 'quiet-shared',
      kind: 'task',
      target: { type: 'task', repository: 'fixture/repo', taskId: 'quiet-shared' },
      title: 'Shared fixture', body: 'Shared fixture',
      recipients: [read.userId, untouched.userId].map(userId => ({ userId, pushEnabled: true })),
    });
    const sent: string[] = [];
    const worker = dispatcher({ sendNotification: async (_subscription, payload) => {
      sent.push(JSON.parse(payload).eventId);
      return success;
    } }, { now: () => new Date(sqliteFixtureTime) });
    assert.equal(await worker.runOnce(), 0);
    await notifications.markNotificationRead(read.userId, read.event.id);
    await notifications.markNotificationRead(read.userId, shared.id);
    await notifications.dismissNotification(dismissed.userId, dismissed.event.id);
    // Cleanup must work even before the quiet period has ended.
    assert.equal(await worker.runOnce(), 0);
    assert.equal(await database('push_delivery_jobs').where('status', 'cancelled').then(rows => rows.length), 4);
    sqliteFixtureTime += 60_000;
    assert.equal(await worker.runOnce(), 2);
    assert.deepEqual(sent.sort(), [untouched.event.id, shared.id].sort());
    const jobs = await database('push_delivery_jobs').select('user_id', 'status');
    assert.equal(jobs.filter(job => job.user_id === read.userId && job.status === 'cancelled').length, 3);
    assert.equal(jobs.filter(job => job.user_id === dismissed.userId && job.status === 'cancelled').length, 1);
    assert.equal(jobs.filter(job => job.user_id === untouched.userId && job.status === 'delivered').length, 2);
  });

  test('cancels an automatically dismissed receipt and leaves an unread retry deliverable', async () => {
    const dismissed = await queuedEvent({ prNumber: 42 });
    const untouched = await queuedEvent();
    let fail = true;
    const sent: string[] = [];
    const worker = dispatcher({ sendNotification: async (_subscription, payload) => {
      sent.push(JSON.parse(payload).eventId);
      if (fail) throw { statusCode: 503 };
      return success;
    } }, { retryBaseMs: 10, retryCapMs: 10, now: () => new Date(sqliteFixtureTime) });
    assert.equal(await worker.runOnce(), 2);
    assert.equal(await notifications.dismissNotificationsForPullRequest('integry/propr', 42), 1);
    const retry = await database('push_delivery_jobs').where('event_id', dismissed.event.id).first();
    assert.equal(retry.status, 'retryable');
    sqliteFixtureTime += 10;
    fail = false;
    sent.length = 0;
    assert.equal(await worker.runOnce(), 1);
    assert.deepEqual(sent, [untouched.event.id]);
    const skipped = await database('push_delivery_jobs').where('event_id', dismissed.event.id).first();
    assert.equal(skipped.status, 'cancelled');
    assert.equal(skipped.attempt_count, 1);
    assert.equal(skipped.next_retry_at, null);
  });

  test('does not claim a pending candidate read after the scan', async t => {
    const queued = await queuedEvent();
    const worker = dispatcher({ sendNotification: async () => assert.fail('stale candidate sent') });
    const boundary = worker as unknown as { claim: (jobId: string, at: Date) => Promise<unknown> };
    const claim = boundary.claim.bind(worker);
    t.mock.method(boundary, 'claim', async (jobId, at) => {
      await notifications.markNotificationRead(queued.userId, queued.event.id);
      return claim(jobId, at);
    });
    assert.equal(await worker.runOnce(), 0);
    assert.equal(await worker.runOnce(), 0);
    assert.equal((await database('push_delivery_jobs').first()).status, 'cancelled');
  });

  test('skips a receipt read after claim and safely reaps the expired lease', async t => {
    const queued = await queuedEvent();
    let calls = 0;
    const worker = dispatcher({ sendNotification: async () => { calls += 1; return success; } },
      { now: () => new Date(sqliteFixtureTime) });
    // The test intercepts the live receipt check after the atomic claim; it
    // uses the real Inbox service and original lookup rather than faking rows.
    const boundary = worker as unknown as { liveDelivery: (claimed: unknown) => Promise<unknown> };
    const live = boundary.liveDelivery.bind(worker);
    const hook = t.mock.method(boundary, 'liveDelivery', async claimed => {
      await notifications.markNotificationRead(queued.userId, queued.event.id);
      return live(claimed);
    });
    assert.equal(await worker.runOnce(), 1);
    assert.equal(calls, 0);
    hook.mock.restore();
    sqliteFixtureTime += 6_000;
    assert.equal(await worker.runOnce(), 0);
    const job = await database('push_delivery_jobs').first();
    assert.equal(job.status, 'cancelled');
    assert.equal(job.attempt_count, 0);
  });

  test('skips a receipt dismissed during payload preparation before renewal', async t => {
    const queued = await queuedEvent();
    let calls = 0;
    const worker = dispatcher({ sendNotification: async () => { calls += 1; return success; } },
      { now: () => new Date(sqliteFixtureTime) });
    const boundary = worker as unknown as { unreadCount: (userId: string) => Promise<number> };
    const count = boundary.unreadCount.bind(worker);
    t.mock.method(boundary, 'unreadCount', async userId => {
      const result = await count(userId);
      await notifications.dismissNotification(queued.userId, queued.event.id);
      return result;
    });
    assert.equal(await worker.runOnce(), 1);
    assert.equal(calls, 0);
    sqliteFixtureTime += 6_000;
    assert.equal(await worker.runOnce(), 0);
    assert.equal((await database('push_delivery_jobs').first()).status, 'cancelled');
    assert.equal(Number((await database('push_delivery_attempts').count('* as count').first())?.count), 0);
  });

  test('paginates past a quiet-hour prefix larger than the scan window', async () => {
    const fixtureBaseTime = HISTORICAL_FIXTURE_TIME;
    let fixtureTick = 0;
    const fixtureService = new NotificationService({
      database,
      now: () => new Date(fixtureBaseTime + fixtureTick++),
      publishUpdate: async () => undefined,
    });
    const quietUsers: string[] = [];
    for (let index = 0; index < 21; index += 1) {
      const queued = await queuedEvent({
        service: fixtureService,
        quietHours: { start: '00:00', end: '23:59', timezone: 'UTC' },
      });
      quietUsers.push(queued.userId);
    }
    const eligible = await queuedEvent({ service: fixtureService });
    const dispatchAt = dispatchFixtureTime();
    const currentMinute = dispatchAt.getUTCHours() * 60 + dispatchAt.getUTCMinutes();
    const formatMinute = (minute: number) => {
      const normalized = (minute + 24 * 60) % (24 * 60);
      return `${String(Math.floor(normalized / 60)).padStart(2, '0')}:${
        String(normalized % 60).padStart(2, '0')
      }`;
    };
    await database('notification_preference_settings')
      .whereIn('user_id', quietUsers)
      .update({
        quiet_hours_start: formatMinute(currentMinute - 1),
        quiet_hours_end: formatMinute(currentMinute + 1),
      });
    const deliveredEventIds: string[] = [];
    const worker = dispatcher({
      sendNotification: async (_subscription, payload) => {
        deliveredEventIds.push((JSON.parse(payload) as { eventId: string }).eventId);
        return success;
      },
    }, {
      batchSize: 1,
      leaseMs: 30_000,
      now: () => dispatchAt,
    });

    assert.equal(await worker.runOnce(), 1);
    assert.deepEqual(deliveredEventIds, [eligible.event.id]);
    assert.equal(Number((await database('push_delivery_jobs')
      .where({ status: 'pending' })
      .count('* as count')
      .first())?.count), 21);
  });

  test('revokes and erases a subscription after a 410 response', async () => {
    const { subscription } = await queuedEvent();
    const worker = dispatcher({
      sendNotification: async () => Promise.reject({ statusCode: 410 }),
    });

    assert.equal(await worker.runOnce(), 1);
    const stored = await database('push_subscriptions')
      .where({ subscription_id: subscription.id })
      .first();
    assert.ok(stored.revoked_at);
    assert.equal(stored.p256dh_key, null);
    assert.equal(stored.auth_key, null);
    assert.equal((await database('push_delivery_jobs').first()).status, 'failed');
  });

  test('does not revoke credentials refreshed while a 410 request is in flight', async () => {
    const { subscription } = await queuedEvent();
    const original = await database('push_subscriptions')
      .where({ subscription_id: subscription.id })
      .first();
    const refreshedPublicKey = browserPublicKey(8);
    const refreshedAuthKey = 'B'.repeat(21) + 'A';
    let requestStarted!: () => void;
    let returnStaleResponse!: () => void;
    const started = new Promise<void>(resolve => { requestStarted = resolve; });
    const pendingResponse = new Promise<void>(resolve => { returnStaleResponse = resolve; });
    const worker = dispatcher({
      sendNotification: async () => {
        requestStarted();
        await pendingResponse;
        return Promise.reject({ statusCode: 410 });
      },
    });

    const run = worker.runOnce();
    await started;
    try {
      await database('push_subscriptions')
        .where({ subscription_id: subscription.id })
        .update({
          p256dh_key: refreshedPublicKey,
          auth_key: refreshedAuthKey,
        });
    } finally {
      // Never strand the dispatcher behind the test gate when the concurrent
      // database update fails; teardown would otherwise wait for it forever.
      returnStaleResponse();
    }
    assert.equal(await run, 1);
    const stored = await database('push_subscriptions')
      .where({ subscription_id: subscription.id })
      .first();
    assert.notEqual(stored.updated_at, original.updated_at);
    assert.equal(stored.revoked_at, null);
    assert.equal(stored.p256dh_key, refreshedPublicKey);
    assert.equal(stored.auth_key, refreshedAuthKey);
    assert.equal((await database('push_delivery_jobs').first()).status, 'failed');
    assert.equal((await database('push_delivery_attempts').first()).response_status, 410);
  });

  test('delivers to an HTTP loopback endpoint in guarded local mode', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalApiPublicUrl = process.env.API_PUBLIC_URL;
    const originalOptIn = process.env.PROPR_ALLOW_INSECURE_LOCAL_WEB_PUSH;
    process.env.NODE_ENV = 'development';
    process.env.API_PUBLIC_URL = 'http://127.0.0.1:4000';
    process.env.PROPR_ALLOW_INSECURE_LOCAL_WEB_PUSH = 'true';
    let requestBodyBytes = 0;
    let contentEncoding: string | undefined;
    const server = createServer((request, response) => {
      contentEncoding = request.headers['content-encoding'];
      request.on('data', chunk => { requestBodyBytes += Buffer.byteLength(chunk); });
      request.on('end', () => {
        response.statusCode = 201;
        response.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });

    try {
      const address = server.address();
      assert.ok(address !== null && typeof address !== 'string');
      const localNotifications = new NotificationService({
        database,
        now: historicalFixtureTime,
        publishUpdate: async () => undefined,
        allowInsecureLocalhost: true,
      });
      await queuedEvent({
        service: localNotifications,
        endpoint: `http://127.0.0.1:${address.port}/push/browser`,
      });
      const worker = new WebPushDispatcher({
        database,
        configuration: vapidConfiguration(),
        frontendUrl: 'http://localhost:5173',
        apiBaseUrl: 'http://127.0.0.1:4000',
        leaseMs: 5_000,
        requestTimeoutMs: 1_000,
        now: dispatchFixtureTime,
      });

      assert.equal(await worker.runOnce(), 1);
      assert.equal((await database('push_delivery_jobs').first()).status, 'delivered');
      assert.equal(contentEncoding, 'aes128gcm');
      assert.ok(requestBodyBytes > 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => {
        if (error) reject(error);
        else resolve();
      }));
      restoreEnvironment('NODE_ENV', originalNodeEnv);
      restoreEnvironment('API_PUBLIC_URL', originalApiPublicUrl);
      restoreEnvironment('PROPR_ALLOW_INSECURE_LOCAL_WEB_PUSH', originalOptIn);
    }
  });

  test('rejects HTTP loopback delivery when production disables the local guard', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalApiPublicUrl = process.env.API_PUBLIC_URL;
    const originalOptIn = process.env.PROPR_ALLOW_INSECURE_LOCAL_WEB_PUSH;
    process.env.NODE_ENV = 'development';
    process.env.API_PUBLIC_URL = 'http://localhost:4000';
    const localNotifications = new NotificationService({
      database,
      now: historicalFixtureTime,
      publishUpdate: async () => undefined,
      allowInsecureLocalhost: true,
    });
    await queuedEvent({
      service: localNotifications,
      endpoint: 'http://localhost:4173/push/browser',
    });
    process.env.NODE_ENV = 'production';
    process.env.PROPR_ALLOW_INSECURE_LOCAL_WEB_PUSH = 'true';
    let calls = 0;

    try {
      const worker = dispatcher({
        sendNotification: async () => { calls += 1; return success; },
      }, { allowInsecureLocalhost: true });
      assert.equal(await worker.runOnce(), 1);
      assert.equal(calls, 0);
    } finally {
      restoreEnvironment('NODE_ENV', originalNodeEnv);
      restoreEnvironment('API_PUBLIC_URL', originalApiPublicUrl);
      restoreEnvironment('PROPR_ALLOW_INSECURE_LOCAL_WEB_PUSH', originalOptIn);
    }
  });

  test('schedules 429 and 5xx responses, then retains a safe terminal summary', async () => {
    await queuedEvent();
    const retrying = dispatcher({
      sendNotification: async () => Promise.reject({
        statusCode: 429,
        endpoint: 'SECRET endpoint must not be persisted',
        body: 'SECRET provider body',
      }),
    }, { retryBaseMs: 10, retryCapMs: 10 });

    await retrying.runOnce();
    const retryable = await database('push_delivery_jobs').first();
    assert.equal(retryable.status, 'retryable');
    const firstAttempt = await database('push_delivery_attempts').first();
    assert.equal(firstAttempt.next_retry_at, retryable.next_retry_at);
    assert.equal(
      Date.parse(retryable.next_retry_at) - Date.parse(firstAttempt.attempted_at),
      10,
    );
    assert.equal(firstAttempt.error_code, 'http_429');
    assert.doesNotMatch(JSON.stringify(firstAttempt), /SECRET/);

    await database.destroy();
    database = createDatabase();
    await createNotificationSchema(database);
    await addPreferenceApis(database);
    await addAdvertisedActions(database);
    notifications = new NotificationService({ database, now: historicalFixtureTime, publishUpdate: async () => undefined });
    await queuedEvent();
    const exhausted = dispatcher({
      sendNotification: async () => Promise.reject({ statusCode: 503, body: 'SECRET' }),
    }, { maxAttempts: 1 });
    await exhausted.runOnce();
    const terminal = await database('push_delivery_jobs').first();
    const terminalAttempt = await database('push_delivery_attempts').first();
    assert.equal(terminal.status, 'failed');
    assert.equal(terminalAttempt.error_code, 'retry_exhausted');
    assert.doesNotMatch(JSON.stringify(terminalAttempt), /SECRET/);
  });

  test('a database lease prevents concurrent dispatcher instances from sending twice', async () => {
    await queuedEvent();
    let release!: () => void;
    let started!: () => void;
    const requestStarted = new Promise<void>(resolve => { started = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const sender = {
      sendNotification: async () => {
        calls += 1;
        started();
        await pending;
        return success;
      },
    };
    const first = dispatcher(sender);
    const second = dispatcher(sender);
    const firstRun = first.runOnce();
    await requestStarted;
    assert.equal(await second.runOnce(), 0);
    release();
    await firstRun;
    assert.equal(calls, 1);
  });

  test('renews the current claim to cover the request timeout and safety margin', async () => {
    await queuedEvent();
    const baseTime = DISPATCH_FIXTURE_TIME - 4_000;
    let nowCalls = 0;
    let lastNow = baseTime;
    const requestTimeoutMs = 4_999;
    const worker = dispatcher({
      sendNotification: async () => {
        const job = await database('push_delivery_jobs').first();
        assert.ok(Date.parse(job.lease_expires_at) - lastNow >= requestTimeoutMs + 5_000);
        return success;
      },
    }, {
      leaseMs: 5_000,
      requestTimeoutMs,
      now: () => {
        lastNow = baseTime + nowCalls * 1_000;
        nowCalls += 1;
        return new Date(lastNow);
      },
    });

    assert.equal(await worker.runOnce(), 1);
    assert.equal((await database('push_delivery_jobs').first()).status, 'delivered');
  });

  test('skips network I/O when the claim expires during delivery preparation', async () => {
    await queuedEvent();
    const baseTime = DISPATCH_FIXTURE_TIME - 1_000;
    const leaseMs = 30_000;
    let nowCalls = 0;
    let sends = 0;
    const worker = dispatcher({
      sendNotification: async () => { sends += 1; return success; },
    }, {
      leaseMs,
      requestTimeoutMs: leaseMs - 1,
      // Keep the initial claim ahead of SQLite's fixture clock, then expire it before renewal.
      now: () => new Date(baseTime + (nowCalls++ >= 3 ? leaseMs + 1_000 : 0)),
    });

    assert.equal(await worker.runOnce(), 1);
    assert.equal(sends, 0);
    assert.equal((await database('push_delivery_jobs').first()).status, 'processing');
    assert.equal(Number((await database('push_delivery_attempts')
      .count('* as count').first())?.count), 0);
  });

  test('missing VAPID configuration disables startup with one sanitized warning', () => {
    const warnings: string[] = [];
    const worker = new WebPushDispatcher({
      database,
      configuration: {},
      logger: { info: () => undefined, warn: message => warnings.push(message) },
    });

    assert.deepEqual(worker.start(), { configured: false, publicKey: null });
    assert.deepEqual(worker.start(), { configured: false, publicKey: null });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /dispatcher disabled/i);
  });
});
