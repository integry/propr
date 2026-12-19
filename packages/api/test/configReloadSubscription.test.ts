import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkCommentTrigger, closeConnection, db, getFollowupKeywords, loadSettingsFromConfig } from '@propr/core';
import { setPersistedConfig } from '../../../test/fixtures/persistedConfig.js';
import { createConfigRoutes } from '../routes/configRoutes.js';
import {
  CONFIG_EVENT_CHANNEL,
  startConfigReloadSubscription,
} from '../services/configReloadSubscription.js';

class FakeSubscriber {
  listener?: (message: string) => void;
  calls: string[] = [];
  errors: unknown[] = [];

  on(_event: 'error', listener: (error: Error) => void): void {
    this.errors.push(listener);
  }

  async connect(): Promise<void> { this.calls.push('connect'); }

  async subscribe(channel: string, listener: (message: string) => void): Promise<void> {
    this.calls.push(`subscribe:${channel}`);
    this.listener = listener;
  }

  async unsubscribe(channel: string): Promise<void> { this.calls.push(`unsubscribe:${channel}`); }

  async quit(): Promise<void> { this.calls.push('quit'); }
}

test('API config subscription serializes the startup reload with settings updates', async () => {
  const subscriber = new FakeSubscriber();
  const order: string[] = [];
  let releaseFirst: (() => void) | undefined;
  const firstReload = new Promise<void>(resolve => { releaseFirst = resolve; });
  let reloadCount = 0;
  const subscription = await startConfigReloadSubscription(
    { duplicate: () => subscriber },
    async () => {
      reloadCount += 1;
      const current = reloadCount;
      order.push(`start:${current}`);
      if (current === 1) await firstReload;
      order.push(`finish:${current}`);
    },
  );

  const startupReload = subscription.reload();
  subscriber.listener?.(JSON.stringify({ type: 'config_update', subtype: 'settings_update' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['start:1']);

  releaseFirst?.();
  await startupReload;
  await subscription.close();

  assert.deepEqual(order, ['start:1', 'finish:1', 'start:2', 'finish:2']);
  assert.deepEqual(subscriber.calls, [
    'connect',
    `subscribe:${CONFIG_EVENT_CHANNEL}`,
    `unsubscribe:${CONFIG_EVENT_CHANNEL}`,
    'quit',
  ]);
});

test('API config subscription reloads repository updates', async () => {
  const subscriber = new FakeSubscriber();
  let reloads = 0;

  const subscription = await startConfigReloadSubscription(
    { duplicate: () => subscriber },
    async () => { reloads += 1; },
  );
  await subscription.reload();
  subscriber.listener?.(JSON.stringify({ type: 'config_update', subtype: 'repos_update' }));
  await subscription.close();

  assert.equal(reloads, 2);
});

test('saving follow-up keywords changes subsequent API comment trigger decisions', async t => {
  t.after(closeConnection);
  await setPersistedConfig(db, 'followup_keywords', ['!old']);
  const subscriber = new FakeSubscriber();
  const redisClient = {
    duplicate: () => subscriber,
    set: async () => 'OK',
    eval: async () => 1,
    publish: async (channel: string, message: string) => {
      assert.equal(channel, CONFIG_EVENT_CHANNEL);
      subscriber.listener?.(message);
      return 1;
    },
  };
  const subscription = await startConfigReloadSubscription(redisClient, loadSettingsFromConfig);
  t.after(() => subscription.close());
  await subscription.reload();
  const triggers = (body: string) => checkCommentTrigger(body, null, getFollowupKeywords()).isTriggered;
  assert.equal(triggers('Please follow up !old'), true);
  assert.equal(triggers('Please follow up !new'), false);

  const routes = createConfigRoutes({ redisClient: redisClient as never });
  let status: number | undefined;
  const response = { status: (code: number) => { status = code; return { json() {} }; } };
  await routes.postFollowupKeywords({ body: { followup_keywords: ['!new'] } } as never, response as never);
  assert.equal(status, 200);
  // Drain the notification reload without invoking a manual reload.
  await subscription.close();
  assert.equal(triggers('Please follow up !old'), false);
  assert.equal(triggers('Please follow up !new'), true);
});

test('API config subscription ignores unrelated and malformed events', async () => {
  const subscriber = new FakeSubscriber();
  let reloads = 0;
  const errors: unknown[] = [];
  const subscription = await startConfigReloadSubscription(
    { duplicate: () => subscriber },
    async () => { reloads += 1; },
    { error: (_message, error) => { errors.push(error); } },
  );

  subscriber.listener?.('{bad json');
  subscriber.listener?.(JSON.stringify({ type: 'config_update', subtype: 'agents_update' }));
  await subscription.close();

  assert.equal(reloads, 0);
  assert.equal(errors.length, 1);
});

test('API config subscription exposes agent updates for status-cache invalidation', async () => {
  const subscriber = new FakeSubscriber();
  const updates: string[] = [];
  const subscription = await startConfigReloadSubscription(
    { duplicate: () => subscriber },
    async () => undefined,
    console,
    subtype => { updates.push(subtype); },
  );

  subscriber.listener?.(JSON.stringify({ type: 'config_update', subtype: 'agents_update' }));
  subscriber.listener?.(JSON.stringify({ type: 'config_update', subtype: 'synthetic_agents_update' }));
  subscriber.listener?.(JSON.stringify({ type: 'config_update', subtype: 'agent_runtime_update' }));
  await subscription.close();

  assert.deepEqual(updates, ['agents_update', 'synthetic_agents_update', 'agent_runtime_update']);
});

test('API serializes runtime-specific reloads behind earlier configuration changes', async () => {
  const subscriber = new FakeSubscriber();
  const first = Promise.withResolvers<void>();
  const seen: (string | undefined)[] = [];
  const subscription = await startConfigReloadSubscription({ duplicate: () => subscriber }, async subtype => {
    seen.push(subtype);
    if (subtype === 'settings_update') await first.promise;
  });
  subscriber.listener?.(JSON.stringify({ type: 'config_update', subtype: 'settings_update' }));
  subscriber.listener?.(JSON.stringify({ type: 'config_update', subtype: 'agent_runtime_update' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen, ['settings_update']);
  first.resolve();
  await subscription.close();
  assert.deepEqual(seen, ['settings_update', 'agent_runtime_update']);
});

test('a failed API settings reload does not block the next notification', async () => {
  const subscriber = new FakeSubscriber();
  let reloads = 0;
  const errors: unknown[] = [];
  const subscription = await startConfigReloadSubscription(
    { duplicate: () => subscriber },
    async () => {
      reloads += 1;
      if (reloads === 1) throw new Error('temporary reload failure');
    },
    { error: (_message, error) => { errors.push(error); } },
  );

  subscriber.listener?.(JSON.stringify({ type: 'config_update', subtype: 'settings_update' }));
  subscriber.listener?.(JSON.stringify({ type: 'config_update', subtype: 'settings_update' }));
  await subscription.close();

  assert.equal(reloads, 2);
  assert.equal(errors.length, 1);
});
