import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { checkCommentTrigger, closeConnection, db, enableConfigReadCache, getAiPrimaryTag, getFollowupKeywords, getPrimaryProcessingLabels, invalidateConfigReadCache, loadSettingsFromConfig, processDetectedIssue, reloadConfigs } from '@propr/core';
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

after(closeConnection);

test('saving follow-up keywords changes subsequent API comment trigger decisions', async t => {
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

// Read the actual webhook issue admission result without permitting work:
// a denied actor deliberately stops processing before GitHub or the queue,
// but only after the current exact processing-label gate passes.
const issueRedis = new Proxy({}, {
  get() { throw new Error('Issue label test must not access Redis'); },
}) as Parameters<typeof processDetectedIssue>[2];

async function checkIssueLabel(label: string) {
  const timestamp = '2026-01-01T00:00:00.000Z';
  return processDetectedIssue({
    id: 1, number: 1, title: 'Fixture', url: 'https://github.com/fixture/repo/issues/1',
    repoOwner: 'fixture', repoName: 'repo', labels: [label], createdAt: timestamp,
    updatedAt: timestamp, source: 'webhook', triggeredBy: 'fixture-denied',
  }, 'config-reload-fixture', issueRedis);
}

const missingLabel = { status: 'ignored', reason: 'no_processing_label' };
const deniedActor = { status: 'ignored', reason: 'user_not_allowed' };

async function setupLabelReload(t: TestContext) {
  await setPersistedConfig(db, 'settings', { github_user_whitelist: ['fixture-allowed'] });
  enableConfigReadCache();
  const subscriber = new FakeSubscriber();
  const updates: string[] = [];
  const redisClient = {
    duplicate: () => subscriber,
    set: async () => 'OK',
    eval: async () => 1,
    lPush: async () => 1,
    lTrim: async () => 'OK',
    publish: async (channel: string, message: string) => {
      assert.equal(channel, CONFIG_EVENT_CHANNEL);
      subscriber.listener?.(message);
      return 1;
    },
  };
  // Match the API's actual settings read-cache invalidation + reload path.
  const subscription = await startConfigReloadSubscription(redisClient, async subtype => {
    invalidateConfigReadCache();
    await reloadConfigs();
    if (subtype) updates.push(subtype);
  });
  t.after(() => subscription.close());
  await subscription.reload();
  const routes = createConfigRoutes({ redisClient: redisClient as never });
  return { subscription, routes, updates };
}

function postResponse() {
  let status: number | undefined;
  const response = { status: (code: number) => { status = code; return { json() {} }; } };
  return { response: response as never, status: () => status };
}

test('saving primary processing labels reloads the direct issue label gate without restart', async t => {
  await setPersistedConfig(db, 'primary_processing_labels', ['old-label']);
  const { subscription, routes, updates } = await setupLabelReload(t);
  assert.deepEqual(await checkIssueLabel('old-label'), deniedActor);
  assert.deepEqual(await checkIssueLabel('new-label'), missingLabel);

  const { response, status } = postResponse();
  await routes.postPrimaryProcessingLabels({ body: { primary_processing_labels: ['new-label', 'another-label'] } } as never, response);
  assert.equal(status(), 200);
  // Drain only the notification-triggered reload, not a manual reload.
  await subscription.close();
  assert.deepEqual(updates, ['primary_processing_labels_update']);
  assert.deepEqual(getPrimaryProcessingLabels(), ['new-label', 'another-label']);
  assert.deepEqual(await checkIssueLabel('old-label'), missingLabel);
  assert.deepEqual(await checkIssueLabel('new-label'), deniedActor);
  assert.deepEqual(await checkIssueLabel('another-label'), deniedActor);
  assert.deepEqual(await checkIssueLabel('New-label'), missingLabel);
});

test('saving an AI primary tag reloads the fallback processing label when no explicit labels are configured', async t => {
  await setPersistedConfig(db, 'primary_processing_labels', null);
  await setPersistedConfig(db, 'ai_primary_tag', 'old-tag');
  const { subscription, routes, updates } = await setupLabelReload(t);
  assert.equal(getAiPrimaryTag(), 'old-tag');
  assert.deepEqual(await checkIssueLabel('old-tag'), deniedActor);
  assert.deepEqual(await checkIssueLabel('new-tag'), missingLabel);

  const { response, status } = postResponse();
  await routes.postAiPrimaryTag({ body: { ai_primary_tag: 'new-tag' } } as never, response);
  assert.equal(status(), 200);
  await subscription.close();
  assert.deepEqual(updates, ['ai_primary_tag_update']);
  assert.equal(getAiPrimaryTag(), 'new-tag');
  assert.deepEqual(getPrimaryProcessingLabels(), ['new-tag']);
  assert.deepEqual(await checkIssueLabel('old-tag'), missingLabel);
  assert.deepEqual(await checkIssueLabel('new-tag'), deniedActor);
});

test('saving an AI primary tag preserves explicitly configured processing labels', async t => {
  await setPersistedConfig(db, 'primary_processing_labels', ['explicit-label']);
  await setPersistedConfig(db, 'ai_primary_tag', 'old-tag');
  const { subscription, routes, updates } = await setupLabelReload(t);
  const { response, status } = postResponse();
  await routes.postAiPrimaryTag({ body: { ai_primary_tag: 'new-tag' } } as never, response);
  assert.equal(status(), 200);
  await subscription.close();
  assert.deepEqual(updates, ['ai_primary_tag_update']);
  assert.equal(getAiPrimaryTag(), 'new-tag');
  assert.deepEqual(getPrimaryProcessingLabels(), ['explicit-label']);
  assert.deepEqual(await checkIssueLabel('explicit-label'), deniedActor);
  assert.deepEqual(await checkIssueLabel('old-tag'), missingLabel);
  assert.deepEqual(await checkIssueLabel('new-tag'), missingLabel);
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
