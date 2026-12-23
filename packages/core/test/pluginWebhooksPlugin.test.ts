import test, { mock, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { defaultPluginSettings, PluginSdkError, type PluginEventInput, type PluginHandlerInput, type PluginHandlerModule, type PluginContext } from '@propr/shared';

/**
 * The official `webhooks` plugin end to end against SQLite: installed through
 * the real plugin store (save-time URL checks), run through the real handler
 * runner and `ctx.http` (call-time host checks and signing) and delivered by
 * the real dispatcher (Retry-After and permanent failures). Journal appends
 * publish no activity event (no Redis in tests).
 */
await mock.module('../src/utils/eventPublisher.js', { namedExports: { getEventPublisher: () => ({ publishActivity: async () => true }) } });
const { getOfficialPlugin, loadPluginHandlers } = await import('../../plugins/src/index.js');
const { extensionTestResources } = await import('./helpers/extensionTestResources.js');
const { drain } = await import('./helpers/pluginDispatcherFixture.js');
const { changeOutboundWebhookEndpoint } = await import('../src/plugins/outboundWebhookEndpoints.js');
const { PluginError, PluginStore } = await import('../src/plugins/pluginStore.js');
const { PluginDispatcher } = await import('../src/plugins/pluginDispatcher.js');
const { runPluginHandler } = await import('../src/plugins/pluginHandlerRunner.js');
const { handlerSettings } = await import('../src/plugins/pluginContext.js');
const { listPluginActivity, retryPluginDelivery } = await import('../src/plugins/pluginDeliveries.js');
const { appendRepositoryEvent } = await import('../src/services/repositoryEventJournal.js');
const { down: rollbackDestinations } = await import('../src/db/migrations/20261219170000_create_plugin_webhook_destinations.js');
const migrations = await Promise.all([
  '20251217000000_add_system_configs', '20261013210000_extension_profiles', '20261013220000_extension_grant_network', '20261113000000_extension_library', '20261113120000_extension_oauth',
  '20261114000000_plugin_installations', '20261114180000_plugin_state', '20261112160000_create_repository_events', '20261114120000_add_task_repository_event_domain',
  '20261115000000_plugin_event_deliveries', '20261116000000_plugin_webhook_keys', '20261116120000_plugin_command_settings', '20261219170000_create_plugin_webhook_destinations',
].map(name => import(`../src/db/migrations/${name}.js`) as Promise<{ up: (database: unknown) => Promise<void> }>));

const ID = 'webhooks';
const SECRET = 'whsec-core-test-0123456789abcdef0123456789';
const ENVIRONMENT = { SYSTEM_TASK_SECRET: 'plugin-webhooks-test-root' };
const manifest = getOfficialPlugin(ID, { includeDevelopment: false })!.manifest;
const catalog = async () => [manifest];

/** Hosts the fake resolver knows: three public, one private. */
const ADDRESSES: Record<string, string> = { 'hooks.public.example': '93.184.216.34', 'hooks.second.example': '93.184.216.35', 'hooks.third.example': '93.184.216.36', 'hooks.private.example': '10.0.0.5' };

interface Sent { url: string; host: string; address: string; headers: Record<string, string>; body: string }

async function setup(t: TestContext) {
  const database = extensionTestResources(t).database();
  await database.schema.createTable('instance_members', c => { c.string('github_user_id').primary(); c.string('role'); });
  await database('instance_members').insert([{ github_user_id: '1', role: 'admin' }, { github_user_id: '2', role: 'member' }]);
  await database.schema.createTable('agent_definitions', c => { c.string('id').primary(); c.string('name'); });
  for (const { up } of migrations) await up(database);
  const addresses = { ...ADDRESSES };
  const lookups: string[] = [];
  const lookup = async (host: string) => {
    lookups.push(host);
    if (!addresses[host]) throw new Error('ENOTFOUND');
    return [{ address: addresses[host], family: 4 }];
  };
  const store = new PluginStore(database, ENVIRONMENT, catalog);
  store.hostLookup = lookup;
  const sent: Sent[] = [];
  let answer: { status: number; headers?: Record<string, string> } = { status: 204 };
  /** Answers of particular hosts, ahead of `answer`. */
  const hostAnswers: Record<string, { status: number; headers?: Record<string, string> }> = {};
  /** How long particular hosts take to answer (cut short when the run ends). */
  const hostDelays: Record<string, number> = {};
  const options = {
    database, environment: ENVIRONMENT, catalog, lookup,
    handlers: (id: string) => loadPluginHandlers(id, { includeDevelopment: false }),
    transport: async (request: { url: URL; address: string; headers: Record<string, string>; body?: Buffer }) => {
      sent.push({ url: request.url.href, host: request.url.hostname, address: request.address, headers: { ...request.headers }, body: request.body?.toString('utf8') ?? '' });
      const reply = hostAnswers[request.url.hostname] ?? answer;
      const delay = hostDelays[request.url.hostname];
      if (delay) await new Promise<void>(resolve => { const timer = setTimeout(resolve, delay); request.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
      return { status: reply.status, headers: reply.headers ?? {}, body: Buffer.from('ok') };
    },
  };
  const answerWith = (next: typeof answer) => { answer = next; };
  return { database, store, lookups, addresses, sent, options, answerWith, hostAnswers, hostDelays };
}

const refused = (status: number, pattern: RegExp) => (error: unknown) => {
  assert.ok(error instanceof PluginError, String(error));
  assert.equal(error.status, status, error.message);
  assert.match(error.message, pattern);
  return true;
};
const verifies = (sent: Sent, secret = SECRET) => sent.headers['x-propr-signature'] === `sha256=${createHmac('sha256', secret).update(`${sent.headers['x-propr-timestamp']}.${sent.body}`).digest('hex')}`;

test('a target URL to a private address or plain HTTP is refused at save time', async t => {
  const s = await setup(t);
  await s.store.install('1', ID);
  for (const [url, pattern] of [
    ['http://hooks.public.example/propr', /^target1Url must be an https:\/\/ URL, not http$/],
    ['https://10.0.0.5/propr', /^target1Url must name a public host such as hooks\.example\.com, not an IP address$/],
    ['https://localhost/propr', /^target1Url must name a public host/],
    ['https://hooks.private.example/propr', /^target1Url must point to a public address: hooks\.private\.example resolves to a private, loopback or reserved address$/],
    ['https://hooks.unknown.example/propr', /^target1Url could not be checked: hooks\.unknown\.example could not be resolved$/],
  ] as const) {
    await assert.rejects(s.store.updateSettings('1', ID, { target1Url: url }), refused(400, pattern), url);
  }
  // A non-administrator causes no lookup.
  const before = s.lookups.length;
  await assert.rejects(s.store.updateSettings('2', ID, { target1Url: 'https://hooks.second.example/x' }), refused(403, /administrator/));
  assert.equal(s.lookups.length, before);

  const view = await s.store.updateSettings('1', ID, { target1Url: 'https://hooks.public.example/propr', target2Url: 'https://hooks.second.example/in' });
  assert.equal(view.installation!.settings.target1Url, 'https://hooks.public.example/propr');
  assert.deepEqual(view.manifest!.outboundHostsFromSettings, ['target1Url', 'target2Url', 'target3Url']);

  // A URL saved before is not looked up again, so a DNS failure never blocks saving another setting.
  delete s.addresses['hooks.public.example']; delete s.addresses['hooks.second.example'];
  const lookups = s.lookups.length;
  await s.store.updateSettings('1', ID, { target1Url: 'https://hooks.public.example/propr', target2Url: 'https://hooks.second.example/in', target1Events: ['task.completed'] });
  assert.equal(s.lookups.length, lookups);
});

async function enabled(s: Awaited<ReturnType<typeof setup>>, settings: Record<string, unknown> = { target1Url: 'https://hooks.public.example/propr' }) {
  await s.store.install('1', ID);
  await s.store.updateSettings('1', ID, settings);
  await s.store.setConnection('1', ID, 'target-1-secret', SECRET);
  await s.store.setEnabled('1', ID, true);
}

const merged = (seq: number): PluginEventInput => ({
  kind: 'event', deliveryId: `evt-${seq}-deliver`, attempt: 1,
  event: { seq, repository: 'acme/api', domain: 'pull_request', type: 'merged', entityId: '12', prNumber: 12, issueNumber: null, planId: null, headSha: null, payload: {}, occurredAt: '2026-11-16T12:00:00.000Z' },
});

test('the real ctx.http signs each delivery with the target secret and reaches only hosts derived from the settings', async t => {
  const s = await setup(t);
  await enabled(s);
  const run = await runPluginHandler(ID, 'deliver', merged(9), s.options);
  assert.equal(run.outcome, 'succeeded', run.error ?? '');
  assert.deepEqual(run.result, { event: 'pull_request.merged', delivered: ['target-1'] });
  assert.equal(s.sent.length, 1);
  const [request] = s.sent;
  assert.equal(request.host, 'hooks.public.example'); assert.equal(request.address, '93.184.216.34', 'the checked address is dialled');
  assert.ok(verifies(request), 'the signature verifies with the documented algorithm');
  assert.equal(request.headers.authorization, undefined, 'a signing secret is never sent as a credential');
  assert.equal(JSON.stringify(request).includes(SECRET), false);
  assert.equal(JSON.parse(request.body).id, 'evt-9-deliver.target-1');
  assert.equal(JSON.stringify(run).includes(SECRET), false);

  // A handler of the plugin trying other hosts, unsigned requests or a signature without a signing connection.
  const probe = async (call: (ctx: PluginContext) => Promise<unknown>) => {
    let code: string | undefined;
    const handlers = async (): Promise<PluginHandlerModule> => ({ probe: async (_input: PluginHandlerInput, ctx: PluginContext) => { try { await call(ctx); code = 'sent'; } catch (error) { code = error instanceof PluginSdkError ? error.code : String(error); } } });
    const result = await runPluginHandler(ID, 'probe', { kind: 'invoke', payload: {} }, { ...s.options, handlers });
    assert.equal(result.outcome, 'succeeded', result.error ?? '');
    return code;
  };
  const signature = { header: 'x-sig' };
  assert.equal(await probe(ctx => ctx.http('target-1-secret')('https://hooks.second.example/in', { method: 'POST', body: '{}', signature })), 'host_not_allowed', 'a host not derived from the settings is refused at call time');
  assert.equal(await probe(ctx => ctx.http('target-1-secret')('http://hooks.public.example/propr', { method: 'POST', body: '{}', signature })), 'insecure_url');
  assert.equal(await probe(ctx => ctx.http('target-1-secret')('https://hooks.public.example/propr', { method: 'POST', body: '{}' })), 'invalid_input', 'a signing connection needs a signature');
  assert.equal(await probe(ctx => ctx.http()('https://hooks.public.example/propr', { method: 'POST', body: '{}', signature })), 'invalid_input', 'a signature needs a signing connection');
  assert.equal(await probe(ctx => ctx.http('target-1-secret')('https://hooks.public.example/propr', { method: 'POST', body: '{}', headers: { 'x-sig': 'mine' }, signature })), 'invalid_input', 'the handler cannot set the signature header');
  assert.equal(await probe(ctx => ctx.http('target-2-secret')('https://hooks.public.example/propr', { method: 'POST', body: '{}', signature })), 'connection_unavailable', 'an unset secret sends nothing');
  // The host now resolves to a private address: refused on the request, as the endpoint policy requires.
  s.addresses['hooks.public.example'] = '127.0.0.1';
  assert.equal(await probe(ctx => ctx.http('target-1-secret')('https://hooks.public.example/propr', { method: 'POST', body: '{}', signature })), 'private_address');
  assert.equal(s.sent.length, 1, 'none of the refused requests was sent');
});

test('Activity distinguishes a filtered PR event from an actual webhook delivery, without masking endpoint failures', async t => {
  const s = await setup(t);
  await s.store.install('1', ID);
  await changeOutboundWebhookEndpoint(s.store, '1', {
    type: 'create', input: { url: 'https://hooks.public.example/events', events: ['pull_request.opened'], repositories: [], signingSecret: SECRET },
  });
  await s.store.setEnabled('1', ID, true);
  const dispatcher = new PluginDispatcher({ ...s.options, notify: async () => undefined });
  t.after(() => dispatcher.stop());
  const dispatch = async (type: 'opened' | 'closed', pr: number) => {
    await appendRepositoryEvent(s.database, { repository: 'acme/api', domain: 'pull_request', type, entityId: pr, prNumber: pr, payload: {} }, { publish: false });
    assert.equal(await drain(dispatcher), 1);
    return listPluginActivity(s.database, ID);
  };
  s.answerWith({ status: 410 });
  assert.equal((await dispatch('opened', 1)).deliveries[0].status, 'failed');
  const activity = await dispatch('closed', 1);
  const [skipped] = activity.deliveries;
  assert.equal(skipped.status, 'skipped'); assert.equal(skipped.error, null); assert.equal(skipped.nextAttemptAt, null);
  assert.match(skipped.logs[0].message, /No webhook endpoint matched this event/);
  assert.equal(activity.health.consecutiveFailures, 1, 'a filtered event says nothing about endpoint health');
  assert.equal(s.sent.length, 1, 'closing the PR caused no second HTTP request');
  s.answerWith({ status: 204 });
  const next = await dispatch('opened', 2);
  assert.equal(next.deliveries[0].status, 'succeeded'); assert.equal(next.health.consecutiveFailures, 0);
  assert.equal(s.sent.length, 2, 'the cursor advanced and the next matching PR reached the endpoint');
});

test('through the dispatcher, a 429 with Retry-After is retried after the delay and a permanent error fails the delivery at once', async t => {
  const s = await setup(t);
  await enabled(s);
  const clock = { now: 1_800_000_000_000 };
  const dispatcher = new PluginDispatcher({ ...s.options, now: () => clock.now, timeoutMs: 5_000, pauseAfterFailures: 100, notify: async () => undefined });
  const append = async (type: string, prNumber: number) => {
    const result = await appendRepositoryEvent(s.database, { repository: 'acme/api', domain: 'pull_request', type, entityId: prNumber, prNumber, payload: {} }, { publish: false });
    return (result as { seq: number }).seq;
  };
  const deliveries = async () => (await listPluginActivity(s.database, ID)).deliveries;

  const seq = await append('merged', 12);
  s.answerWith({ status: 429, headers: { 'retry-after': '90' } });
  assert.equal(await drain(dispatcher), 1);
  let [record] = await deliveries();
  assert.equal(record.status, 'retrying'); assert.equal(record.attempt, 1);
  assert.equal(record.nextAttemptAt, clock.now + 90_000, 'the next attempt waits for the target\'s Retry-After, not the 1 minute schedule');
  assert.equal(record.error, 'Target 1 (hooks.public.example) answered HTTP 429; it asked to retry after 90 s');
  clock.now += 89_999;
  assert.equal(await drain(dispatcher), 0, 'nothing is sent before the delay');
  clock.now += 1;
  s.answerWith({ status: 200 });
  assert.equal(await drain(dispatcher), 1);
  [record] = await deliveries();
  assert.equal(record.status, 'succeeded'); assert.equal(record.attempt, 2);
  assert.equal(s.sent.length, 2);
  assert.deepEqual(s.sent.map(r => r.headers['x-propr-delivery']), [`evt-${seq}-deliver.target-1`, `evt-${seq}-deliver.target-1`], 'the same delivery id on the retry');
  assert.ok(s.sent.every(r => verifies(r)));

  // Unselected events produce nothing: head_changed is not subscribed.
  await append('head_changed', 12);
  assert.equal(await drain(dispatcher), 0);

  s.answerWith({ status: 410 });
  await append('closed', 13);
  assert.equal(await drain(dispatcher), 1);
  const failed = (await deliveries()).find(d => d.eventType === 'pull_request.closed')!;
  assert.equal(failed.status, 'failed'); assert.equal(failed.attempt, 1); assert.equal(failed.nextAttemptAt, null);
  assert.equal(failed.error, 'Target 1 (hooks.public.example) refused the delivery with HTTP 410; it is not retried. Check the target URL and the endpoint\'s configuration');
  assert.equal(await drain(dispatcher), 0, 'a permanent failure is not retried');
  await dispatcher.stop();
});

test('through the dispatcher, a manual Retry asks again the target that refused and skips the one that has the event', async t => {
  const s = await setup(t);
  await enabled(s, { target1Url: 'https://hooks.public.example/propr', target2Url: 'https://hooks.second.example/in' });
  await s.store.setConnection('1', ID, 'target-2-secret', SECRET);
  const clock = { now: 1_800_000_000_000 };
  const dispatcher = new PluginDispatcher({ ...s.options, now: () => clock.now, timeoutMs: 5_000, pauseAfterFailures: 100, notify: async () => undefined });
  await appendRepositoryEvent(s.database, { repository: 'acme/api', domain: 'pull_request', type: 'merged', entityId: 12, prNumber: 12, payload: {} }, { publish: false });
  s.hostAnswers['hooks.second.example'] = { status: 410 };
  assert.equal(await drain(dispatcher), 1);
  const [failed] = (await listPluginActivity(s.database, ID)).deliveries;
  assert.equal(failed.status, 'failed'); assert.match(failed.error!, /^Target 2 \(hooks\.second\.example\) refused the delivery with HTTP 410/);
  assert.deepEqual(s.sent.map(r => r.host), ['hooks.public.example', 'hooks.second.example']);

  // The administrator fixes target 2 and selects Retry.
  s.hostAnswers['hooks.second.example'] = { status: 200 };
  await retryPluginDelivery(s.database, ID, String(failed.id), '1', clock.now);
  assert.equal(await drain(dispatcher), 1);
  const [done] = (await listPluginActivity(s.database, ID)).deliveries;
  assert.equal(done.status, 'succeeded'); assert.equal(done.attempt, 2);
  assert.deepEqual(s.sent.map(r => r.host), ['hooks.public.example', 'hooks.second.example', 'hooks.second.example'], 'target 1 already had it');
  await dispatcher.stop();
});

test('targets that accepted before the run reached its time limit are skipped by the next attempt', async t => {
  const s = await setup(t);
  await enabled(s, { target1Url: 'https://hooks.public.example/propr', target2Url: 'https://hooks.second.example/in', target3Url: 'https://hooks.third.example/x' });
  await s.store.setConnection('1', ID, 'target-2-secret', SECRET);
  await s.store.setConnection('1', ID, 'target-3-secret', SECRET);
  // Each target answers within the per-request limit, but together they take longer than the handler may run.
  s.hostDelays['hooks.public.example'] = 150; s.hostDelays['hooks.second.example'] = 150; s.hostDelays['hooks.third.example'] = 150;
  const input = merged(21);
  const options = { ...s.options, timeoutMs: 400 };
  const first = await runPluginHandler(ID, 'deliver', input, options);
  assert.equal(first.outcome, 'failed'); assert.equal(first.timedOut, true, first.error ?? '');
  assert.deepEqual(s.sent.map(r => r.host), ['hooks.public.example', 'hooks.second.example', 'hooks.third.example']);

  // The next attempt sends only to target 3, which was still answering when the run was cut off.
  const second = await runPluginHandler(ID, 'deliver', { ...input, attempt: 2 }, options);
  assert.equal(second.outcome, 'succeeded', second.error ?? '');
  assert.deepEqual(second.result, { event: 'pull_request.merged', delivered: ['target-1', 'target-2', 'target-3'] });
  assert.deepEqual(s.sent.map(r => r.host), ['hooks.public.example', 'hooks.second.example', 'hooks.third.example', 'hooks.third.example']);
  assert.equal(await s.database('plugin_state').where({ plugin_id: ID }).count({ n: '*' }).first().then(r => Number(r?.n)), 0, 'nothing is kept once every target has it');
});

test('fresh endpoint management is bounded, admin-only, sealed and independent of a numbered first slot', async t => {
  const s = await setup(t);
  const initial = await s.store.install('1', ID);
  assert.deepEqual(initial.outboundWebhookEndpoints?.endpoints, []);
  await assert.rejects(s.store.setEnabled('1', ID, true), refused(409, /Add an HTTPS endpoint/));
  const destination = (url: string) => ({
    type: 'create' as const, input: { url, events: ['pull_request.merged'], repositories: ['Acme/API'], signingSecret: SECRET },
  });
  const firstUrl = 'https://hooks.public.example/propr';
  const refusedLookups = s.lookups.length;
  await assert.rejects(changeOutboundWebhookEndpoint(s.store, '2', destination(firstUrl)), refused(403, /administrator/));
  assert.equal(s.lookups.length, refusedLookups);
  await assert.rejects(changeOutboundWebhookEndpoint(s.store, '1', destination('http://hooks.public.example/propr')), refused(400, /HTTPS|https/));
  const applied = await changeOutboundWebhookEndpoint(s.store, '1', destination(firstUrl));
  const first = applied.outboundWebhookEndpoints!.endpoints[0];
  assert.match(first.id, /^destination-[a-f0-9]{24}$/);
  assert.deepEqual(first, { id: first.id, url: firstUrl, events: ['pull_request.merged'], repositories: ['acme/api'], hasSigningSecret: true });
  assert.equal(JSON.stringify(applied).includes(SECRET), false);
  assert.equal(JSON.stringify(await s.database('plugin_secrets').select('sealed')).includes(SECRET), false);
  assert.equal((await s.store.setEnabled('1', ID, true)).installation?.enabled, true);
  await assert.rejects(changeOutboundWebhookEndpoint(s.store, '1', destination(firstUrl)), refused(409, /already configured/));
  for (let i = 1; i < applied.outboundWebhookEndpoints!.limit; i++) {
    await changeOutboundWebhookEndpoint(s.store, '1', destination('https://hooks.public.example/webhook-' + i));
  }
  await assert.rejects(changeOutboundWebhookEndpoint(s.store, '1', destination('https://hooks.public.example/overflow')), refused(409, /up to 8/));
  delete s.addresses['hooks.public.example'];
  const edited = await changeOutboundWebhookEndpoint(s.store, '1', { type: 'edit', endpointId: first.id,
    input: { url: firstUrl, events: [], repositories: [] } });
  assert.deepEqual(edited.outboundWebhookEndpoints?.endpoints.find(row => row.id === first.id)?.events, []);
  assert.equal(await s.store.connectionSecret(ID, first.id + '-secret'), SECRET, 'an unchanged secret is kept, without a DNS lookup on unchanged URLs');
  await changeOutboundWebhookEndpoint(s.store, '1', { type: 'remove', endpointId: first.id });
  assert.equal(await s.store.connectionSecret(ID, first.id + '-secret'), null);
  await assert.rejects(changeOutboundWebhookEndpoint(s.store, '1', { type: 'remove', endpointId: first.id }), refused(404, /not found/));
  s.addresses['hooks.public.example'] = ADDRESSES['hooks.public.example'];
  const recreated = await changeOutboundWebhookEndpoint(s.store, '1', destination(firstUrl));
  assert.notEqual(recreated.outboundWebhookEndpoints?.endpoints.find(row => row.url === firstUrl)?.id, first.id);
  await s.store.uninstall('1', ID, ID);
  assert.deepEqual(await s.database('plugin_webhook_destinations').select(), []);
  assert.deepEqual(await s.database('plugin_secrets').select(), []);
});

// Before the runner-event expansion, all three 1.0.0 slots persisted twelve
// default subscriptions even when the administrator never opened their forms.
async function installPreRunnerWebhooks(s: Awaited<ReturnType<typeof setup>>) {
  const old = structuredClone(manifest);
  old.version = '1.0.0';
  const events = old.contributes.subscriptions.map(sub => sub.on).filter(event => !event.startsWith('runner.'));
  assert.equal(events.length, 12);
  for (const slot of [1, 2, 3]) {
    const prop = old.settings.properties[`target${slot}Events`];
    assert.ok(prop.type === 'array');
    prop.default = [...events];
  }
  const oldStore = new PluginStore(s.database, ENVIRONMENT, async () => [old]);
  oldStore.hostLookup = s.store.hostLookup;
  await oldStore.install('1', ID);
  // Reproduce the historical writer which persisted these defaults at install.
  await s.database('plugin_installations').where({ plugin_id: ID }).update({ settings: JSON.stringify(defaultPluginSettings(old.settings)) });
  return { oldStore, events };
}
const { up: normalizeUnusedSlots } = await import('../src/db/migrations/20261223000000_normalize_unused_webhook_slots.js');

test('new installs and removed numbered endpoints inherit changing defaults without phantom rows', async t => {
  const s = await setup(t);
  await s.store.install('1', ID);
  const detail = async () => s.store.get('1', ID);
  assert.deepEqual((await detail()).outboundWebhookEndpoints!.endpoints, []);
  assert.deepEqual((await detail()).installation!.settings, {});

  // Simulate a later manifest expanding the defaults, without publishing an
  // invalid catalog event: runner.connected already exists, but is opt-in.
  const future = structuredClone(manifest);
  for (const slot of [1, 2, 3]) {
    const prop = future.settings.properties[`target${slot}Events`];
    assert.ok(prop.type === 'array' && Array.isArray(prop.default));
    assert.ok(!prop.default.includes('runner.connected'));
    prop.default.push('runner.connected');
  }
  const updated = new PluginStore(s.database, ENVIRONMENT, async () => [future]);
  const untouched = await updated.get('1', ID);
  assert.deepEqual(untouched.outboundWebhookEndpoints!.endpoints, [], 'an untouched fresh install stays empty after defaults change');
  assert.deepEqual(handlerSettings(future, untouched.installation!), defaultPluginSettings(future.settings), 'missing selectors inherit all runtime defaults');

  // Set a genuine legacy URL plus event and repository drafts in another slot.
  // Editing or removing the first slot must never alter the unrelated draft.
  await s.store.updateSettings('1', ID, { target1Url: 'https://hooks.public.example/legacy', target2Events: [], target2Repositories: ['acme/api'] });
  await changeOutboundWebhookEndpoint(s.store, '1', { type: 'edit', endpointId: 'target-1', input: {
    url: 'https://hooks.public.example/legacy', events: ['task.failed'], repositories: [], signingSecret: SECRET,
  } });
  assert.deepEqual((await detail()).installation!.settings.target2Events, []);
  await changeOutboundWebhookEndpoint(s.store, '1', { type: 'remove', endpointId: 'target-1' });
  assert.deepEqual((await detail()).installation!.settings, { target2Events: [], target2Repositories: ['acme/api'] });

  const view = await updated.get('1', ID);
  assert.deepEqual(view.outboundWebhookEndpoints!.endpoints.map(endpoint => endpoint.id), ['target-2']);
  assert.deepEqual(view.outboundWebhookEndpoints!.endpoints[0].events, []);
  assert.deepEqual(view.outboundWebhookEndpoints!.endpoints[0].repositories, ['acme/api']);
  await changeOutboundWebhookEndpoint(updated, '1', { type: 'remove', endpointId: 'target-2' });
  assert.deepEqual((await updated.get('1', ID)).outboundWebhookEndpoints!.endpoints, []);
});

test('upgrading an untouched twelve-event install restores the empty detail view and all admission capacity', async t => {
  const s = await setup(t);
  await installPreRunnerWebhooks(s);
  const detail = async () => (await s.store.get('1', ID)).outboundWebhookEndpoints!;
  assert.deepEqual((await detail()).endpoints.map(endpoint => endpoint.events.length), [12, 12, 12]);
  await s.database.transaction(trx => normalizeUnusedSlots(trx));
  await s.database.transaction(trx => normalizeUnusedSlots(trx));
  assert.deepEqual((await detail()).endpoints, []);
  const create = (i: number) => changeOutboundWebhookEndpoint(s.store, '1', { type: 'create', input: {
    url: `https://hooks.public.example/actual-${i}`, events: ['task.failed'], repositories: [], signingSecret: SECRET,
  } });
  const { limit } = await detail();
  for (let i = 0; i < limit; i++) await create(i);
  await assert.rejects(create(limit), refused(409, /Add up to/));
  assert.equal((await detail()).endpoints.length, limit);
});

const historicalFifteenEvents = [
  'pull_request.opened', 'pull_request.review_scored', 'pull_request.ultrafix_ended', 'pull_request.merged', 'pull_request.closed',
  'task.queued', 'task.started', 'task.completed', 'task.failed', 'task.cancelled', 'epic_queue.blocked', 'epic_queue.completed',
  'runner.disconnected', 'runner.at_limit', 'runner.provision_failed',
];
async function historical1_1Install(s: Awaited<ReturnType<typeof setup>>, version = '1.1.0') {
  const historical = structuredClone(manifest);
  historical.version = version;
  for (const slot of [1, 2, 3]) {
    const prop = historical.settings.properties[`target${slot}Events`];
    assert.ok(prop.type === 'array');
    prop.default = [...historicalFifteenEvents];
  }
  const store = new PluginStore(s.database, ENVIRONMENT, async () => [historical]);
  store.hostLookup = s.store.hostLookup;
  await store.install('1', ID);
  await s.database('plugin_installations').where({ plugin_id: ID }).update({ settings: JSON.stringify(defaultPluginSettings(historical.settings)) });
  const future = structuredClone(historical);
  for (const slot of [1, 2, 3]) {
    const prop = future.settings.properties[`target${slot}Events`];
    assert.ok(prop.type === 'array' && Array.isArray(prop.default));
    prop.default.push('runner.connected');
  }
  return { store, future: new PluginStore(s.database, ENVIRONMENT, async () => [future]) };
}

test('already installed 1.1.0 defaults are normalized before future manifest expansion; unknown versions are not guessed', async t => {
  const s = await setup(t);
  const { store, future } = await historical1_1Install(s);
  assert.deepEqual((await store.get('1', ID)).outboundWebhookEndpoints!.endpoints, []);
  assert.equal((await future.get('1', ID)).outboundWebhookEndpoints!.endpoints.length, 3);
  await s.database.transaction(trx => normalizeUnusedSlots(trx));
  assert.deepEqual((await future.get('1', ID)).outboundWebhookEndpoints!.endpoints, []);
  await store.uninstall('1', ID, ID);
  const unknown = await historical1_1Install(s, '1.2.0');
  await s.database.transaction(trx => normalizeUnusedSlots(trx));
  assert.equal((await unknown.future.get('1', ID)).outboundWebhookEndpoints!.endpoints.length, 3);
});

test('explicit pre-fix removal clears earlier intent, but later selector or credential edits are preserved', async t => {
  const s = await setup(t);
  const { store, future } = await historical1_1Install(s);
  const eventDefaults = { target1Events: historicalFifteenEvents, target2Events: historicalFifteenEvents, target3Events: historicalFifteenEvents };
  await store.updateSettings('1', ID, { ...eventDefaults, target1Url: 'https://hooks.public.example/one', target2Url: 'https://hooks.public.example/two', target3Url: 'https://hooks.public.example/three' });
  for (const slot of [1, 2, 3]) await changeOutboundWebhookEndpoint(store, '1', { type: 'remove', endpointId: `target-${slot}` });
  // Reproduce the historical removal writer: it persisted the fifteen defaults
  // rather than deleting the selector. The real removal audit remains intact.
  await s.database('plugin_installations').where({ plugin_id: ID }).update({ settings: JSON.stringify(eventDefaults) });
  await store.setConnection('1', ID, 'target-2-secret', SECRET);
  await store.setConnection('1', ID, 'target-2-secret', null);
  await store.updateSettings('1', ID, { ...eventDefaults, target3Events: [] });
  await store.updateSettings('1', ID, eventDefaults);
  await s.database.transaction(trx => normalizeUnusedSlots(trx));
  assert.deepEqual((await future.get('1', ID)).outboundWebhookEndpoints!.endpoints.map(endpoint => endpoint.id), ['target-2', 'target-3']);
});

test('old-shaped selections explicitly restored by an admin and partial slots survive; unrelated old defaults disappear', async t => {
  const s = await setup(t);
  const { oldStore, events } = await installPreRunnerWebhooks(s);
  const defaults = { target1Events: events, target2Events: events, target3Events: events };
  await oldStore.updateSettings('1', ID, { ...defaults, target1Events: ['task.failed'] });
  await oldStore.updateSettings('1', ID, defaults);
  await oldStore.setConnection('1', ID, 'target-2-secret', SECRET);
  const secrets = () => s.database('plugin_secrets').where({ plugin_id: ID }).select();
  const saved = await secrets();
  await s.database.transaction(trx => normalizeUnusedSlots(trx));
  const { endpoints } = (await s.store.get('1', ID)).outboundWebhookEndpoints!;
  assert.deepEqual(endpoints.map(e => [e.id, e.events, e.hasSigningSecret]), [['target-1', events, false], ['target-2', events, true]]);
  assert.deepEqual(await secrets(), saved);
});

test('cleanup beside a pending delivery preserves its receipt, retry, cursor, ciphertext and destination IDs', async t => {
  const s = await setup(t);
  const { oldStore, events } = await installPreRunnerWebhooks(s);
  await oldStore.updateSettings('1', ID, { target1Events: events, target2Events: events, target3Events: events,
    target1Url: 'https://hooks.public.example/ok', target2Url: 'https://hooks.second.example/retry' });
  for (const id of ['target-1-secret', 'target-2-secret']) await oldStore.setConnection('1', ID, id, SECRET);
  await oldStore.setEnabled('1', ID, true);
  const clock = { now: Date.now() };
  const dispatcher = new PluginDispatcher({ ...s.options, now: () => clock.now, timeoutMs: 5_000, pauseAfterFailures: 100, notify: async () => undefined });
  await appendRepositoryEvent(s.database, { repository: 'acme/api', domain: 'pull_request', type: 'merged', entityId: 12, prNumber: 12, payload: {} }, { publish: false });
  s.hostAnswers['hooks.second.example'] = { status: 429, headers: { 'retry-after': '90' } };
  assert.equal(await drain(dispatcher), 1);
  const tables = ['plugin_dispatch', 'plugin_delivery_cursors', 'plugin_deliveries', 'plugin_state', 'plugin_secrets', 'plugin_audit'];
  const snapshot = () => Promise.all(tables.map(table => s.database(table).where({ plugin_id: ID }).select()));
  const before = await snapshot();
  assert.ok(before[3].length, 'target 1 acceptance is checkpointed');
  await s.database.transaction(trx => normalizeUnusedSlots(trx));
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual((await s.store.get('1', ID)).outboundWebhookEndpoints!.endpoints.map(endpoint => endpoint.id), ['target-1', 'target-2']);
  s.sent.length = 0;
  delete s.hostAnswers['hooks.second.example'];
  clock.now += 90_000;
  assert.equal(await drain(dispatcher), 1);
  assert.deepEqual(s.sent.map(send => send.host), ['hooks.second.example'], 'only the failed recipient is retried');
});

test('URL-only, repository-only and explicitly empty event drafts are not placeholders', async t => {
  const s = await setup(t);
  const { oldStore } = await installPreRunnerWebhooks(s);
  await oldStore.updateSettings('1', ID, { target1Url: 'https://hooks.public.example/draft', target2Repositories: ['acme/api'], target3Events: [] });
  const before = (await s.store.get('1', ID)).outboundWebhookEndpoints;
  await s.database.transaction(trx => normalizeUnusedSlots(trx));
  assert.equal(before?.endpoints.length, 3);
  assert.deepEqual((await s.store.get('1', ID)).outboundWebhookEndpoints, before);
});

test('missing or ambiguous provenance never discards an old-shaped event-only draft', async t => {
  const s = await setup(t);
  await installPreRunnerWebhooks(s);
  await s.database('plugin_audit').insert({ plugin_id: ID, action: 'update_settings', actor: '1', at: Date.now(), detail: '{}' });
  const read = async () => (await s.store.get('1', ID)).outboundWebhookEndpoints!.endpoints;
  await s.database.transaction(trx => normalizeUnusedSlots(trx));
  assert.equal((await read()).length, 3);
  await s.database('plugin_audit').where({ plugin_id: ID }).delete();
  await s.database.transaction(trx => normalizeUnusedSlots(trx));
  assert.equal((await read()).length, 3);
});

test('legacy slots and receipts stay byte-for-byte; added endpoints get only future events and retain stable IDs on retry', async t => {
  const s = await setup(t);
  const targetOne = 'https://hooks.public.example/propr';
  const targetTwo = 'https://hooks.second.example/in';
  const targetThree = 'https://hooks.third.example/x';
  await enabled(s, { target1Url: targetOne, target2Url: targetTwo, target3Url: targetThree });
  for (const id of ['target-2-secret', 'target-3-secret']) await s.store.setConnection('1', ID, id, SECRET);
  assert.deepEqual((await s.store.get('1', ID)).outboundWebhookEndpoints?.endpoints.map(endpoint => endpoint.id), ['target-1', 'target-2', 'target-3']);
  const secrets = () => s.database('plugin_secrets').whereIn('connection_name', ['target-1-secret', 'target-2-secret', 'target-3-secret']).orderBy('connection_name');
  const storedLegacy = await secrets();
  const old = await appendRepositoryEvent(s.database, { repository: 'acme/api', domain: 'pull_request', type: 'merged', entityId: 7, prNumber: 7, payload: {} }, { publish: false });
  s.hostAnswers['hooks.second.example'] = { status: 429 };
  assert.equal((await runPluginHandler(ID, 'deliver', merged(old!.seq), s.options)).outcome, 'failed');
  assert.equal(s.sent.length, 3);
  assert.deepEqual(s.sent.map(send => JSON.parse(send.body).id.split('.').at(-1)), ['target-1', 'target-2', 'target-3']);

  const newSecret = 'synthetic-only-other-endpoint-signing-secret';
  const fourth = 'hooks.fourth.example';
  s.addresses[fourth] = '93.184.216.37';
  const added = await changeOutboundWebhookEndpoint(s.store, '1', { type: 'create',
    input: { url: 'https://' + fourth + '/events', events: ['pull_request.merged'], repositories: ['acme/api'], signingSecret: newSecret } });
  const nextId = added.outboundWebhookEndpoints!.endpoints.find(endpoint => endpoint.url.includes(fourth))!.id;
  assert.deepEqual(await secrets(), storedLegacy);
  s.hostAnswers['hooks.second.example'] = { status: 204 };
  s.sent.length = 0;
  assert.equal((await runPluginHandler(ID, 'deliver', { ...merged(old!.seq), attempt: 2 }, s.options)).outcome, 'succeeded');
  assert.deepEqual(s.sent.map(send => send.host), ['hooks.second.example'], 'the new endpoint never receives old pending events and old siblings keep receipts');

  const next = await appendRepositoryEvent(s.database, { repository: 'acme/api', domain: 'pull_request', type: 'merged', entityId: 8, prNumber: 8, payload: {} }, { publish: false });
  s.hostAnswers[fourth] = { status: 429 };
  s.sent.length = 0;
  assert.equal((await runPluginHandler(ID, 'deliver', merged(next!.seq), s.options)).outcome, 'failed');
  const firstAttempt = s.sent.find(send => send.host === fourth)!;
  assert.ok(verifies(firstAttempt, newSecret));
  assert.equal(firstAttempt.headers.authorization, undefined);
  assert.equal(JSON.parse(firstAttempt.body).id, merged(next!.seq).deliveryId + '.' + nextId);
  await changeOutboundWebhookEndpoint(s.store, '1', { type: 'edit', endpointId: nextId,
    input: { url: 'https://' + fourth + '/updated', events: ['pull_request.merged'], repositories: ['acme/api'] } });
  s.hostAnswers[fourth] = { status: 204 };
  s.sent.length = 0;
  assert.equal((await runPluginHandler(ID, 'deliver', { ...merged(next!.seq), attempt: 2 }, s.options)).outcome, 'succeeded');
  assert.deepEqual(s.sent.map(send => send.host), [fourth]);
  assert.equal(s.sent[0].headers['x-propr-delivery'], firstAttempt.headers['x-propr-delivery']);
  assert.equal(s.sent[0].url, 'https://' + fourth + '/updated');
  await changeOutboundWebhookEndpoint(s.store, '1', { type: 'remove', endpointId: 'target-1' });
  assert.equal(await s.store.connectionSecret(ID, 'target-1-secret'), null);
  assert.equal((await s.store.get('1', ID)).installation?.enabled, true);
  assert.deepEqual((await s.store.get('1', ID)).outboundWebhookEndpoints?.endpoints.map(endpoint => endpoint.id), ['target-2', 'target-3', nextId]);
});

test('real dispatcher keeps journal cursors and pending deliveries when a managed destination is removed', async t => {
  const s = await setup(t);
  await s.store.install('1', ID);
  const create = (domain: string) => changeOutboundWebhookEndpoint(s.store, '1', {
    type: 'create', input: { url: 'https://' + domain + '/events', events: ['pull_request.merged'], repositories: ['acme/api'], signingSecret: SECRET },
  });
  const primary = 'hooks.public.example', removed = 'hooks.second.example', next = 'hooks.third.example';
  await create(primary);
  const targets = await create(removed);
  const removeId = targets.outboundWebhookEndpoints!.endpoints.find(row => row.url.includes(removed))!.id;
  await s.store.setEnabled('1', ID, true);
  const clock = { now: 1_800_000_000_000 };
  const dispatcher = new PluginDispatcher({ ...s.options, now: () => clock.now, timeoutMs: 5_000, pauseAfterFailures: 100, notify: async () => undefined });
  const append = (repo: string, prNumber: number) => appendRepositoryEvent(s.database, {
    repository: repo, domain: 'pull_request', type: 'merged', entityId: prNumber, prNumber, payload: {},
  }, { publish: false });
  await append('acme/api', 12);
  s.hostAnswers[removed] = { status: 429, headers: { 'retry-after': '5' } };
  assert.equal(await drain(dispatcher), 1);
  const [delaying] = (await listPluginActivity(s.database, ID)).deliveries;
  assert.equal(delaying.status, 'retrying');
  const sentBeforeEdit = s.sent.map(send => send.host).sort();
  assert.deepEqual(sentBeforeEdit, [primary, removed].sort());
  const cursors = await s.database('plugin_delivery_cursors').orderBy('repository');
  await changeOutboundWebhookEndpoint(s.store, '1', { type: 'remove', endpointId: removeId });
  await create(next);
  assert.deepEqual(await s.database('plugin_delivery_cursors').orderBy('repository'), cursors);
  assert.deepEqual((await listPluginActivity(s.database, ID)).deliveries, [delaying]);
  s.sent.length = 0;
  clock.now += 6_000;
  assert.equal(await drain(dispatcher), 1);
  assert.deepEqual(s.sent, [], 'retry does not resend a successful target, resurrect the removed one or backfill the new one');
  const [settled] = (await listPluginActivity(s.database, ID)).deliveries;
  assert.equal(settled.status, 'succeeded');
  assert.equal(settled.deliveryId, delaying.deliveryId);
  await append('acme/other', 13);
  await append('acme/api', 14);
  assert.equal(await drain(dispatcher), 2);
  assert.deepEqual(s.sent.map(send => send.host).sort(), [primary, next].sort());
  assert.ok(s.sent.every(send => JSON.parse(send.body).pullRequest.number === 14));
});

for (const scenario of ['accepted endpoint deselected', 'accepted endpoint removed', 'accepted endpoint retained', 'nothing accepted', 'refused remaining endpoint'] as const) {
  test(`Activity settles a retry with accurate receipt history (${scenario})`, async t => {
    const s = await setup(t);
    await s.store.install('1', ID);
    const primary = 'hooks.public.example', secondary = 'hooks.second.example';
    const create = (host: string) => changeOutboundWebhookEndpoint(s.store, '1', {
      type: 'create', input: { url: `https://${host}/events`, events: ['pull_request.opened'], repositories: [], signingSecret: SECRET },
    });
    const first = (await create(primary)).outboundWebhookEndpoints!.endpoints[0].id;
    const second = (await create(secondary)).outboundWebhookEndpoints!.endpoints.find(row => row.url.includes(secondary))!.id;
    await s.store.setEnabled('1', ID, true);
    const clock = { now: 1_800_000_000_000 };
    const dispatcher = new PluginDispatcher({ ...s.options, now: () => clock.now, notify: async () => undefined });
    t.after(() => dispatcher.stop());
    const append = (type: 'opened' | 'closed', n: number) => appendRepositoryEvent(s.database, {
      repository: 'acme/api', domain: 'pull_request', type, entityId: n, prNumber: n, payload: {},
    }, { publish: false });
    const selectClosed = (endpointId: string, host: string) => changeOutboundWebhookEndpoint(s.store, '1', {
      type: 'edit', endpointId, input: { url: `https://${host}/events`, events: ['pull_request.closed'], repositories: [] },
    });
    const remove = (endpointId: string) => changeOutboundWebhookEndpoint(s.store, '1', { type: 'remove', endpointId });
    const progress = (deliveryId: string) => s.database('plugin_state').where({ plugin_id: ID, state_key: `progress:${deliveryId}` }).first('value');
    const rateLimit = { status: 429, headers: { 'retry-after': '5' } };
    s.hostAnswers[secondary] = rateLimit;
    if (scenario === 'nothing accepted') s.hostAnswers[primary] = rateLimit;
    await append('opened', 1);
    assert.equal(await drain(dispatcher), 1);
    const [retrying] = (await listPluginActivity(s.database, ID)).deliveries;
    assert.equal(retrying.status, 'retrying');
    assert.deepEqual(s.sent.map(request => request.host).sort(), [primary, secondary].sort());
    assert.deepEqual(JSON.parse((await progress(retrying.deliveryId))!.value).sent, scenario === 'nothing accepted' ? [] : [first]);

    if (scenario === 'accepted endpoint removed') {
      await remove(first);
      await selectClosed(second, secondary);
    } else {
      if (scenario !== 'accepted endpoint retained') await selectClosed(first, primary);
      if (scenario !== 'refused remaining endpoint') await remove(second);
      else s.hostAnswers[secondary] = { status: 410 };
    }
    const before = s.sent.length;
    clock.now += 6_000;
    assert.equal(await drain(dispatcher), 1);
    const activity = await listPluginActivity(s.database, ID);
    const [settled] = activity.deliveries;
    assert.equal(settled.deliveryId, retrying.deliveryId);
    assert.equal(settled.attempt, 2);
    assert.equal(settled.nextAttemptAt, null);
    if (scenario === 'refused remaining endpoint') {
      assert.equal(settled.status, 'failed');
      assert.deepEqual(s.sent.slice(before).map(request => request.host), [secondary]);
      assert.deepEqual(JSON.parse((await progress(retrying.deliveryId))!.value).sent, [first], 'the deselected accepted endpoint receipt survives a remaining permanent refusal');
      await remove(second);
      await retryPluginDelivery(s.database, ID, String(settled.id), '1', clock.now);
      assert.equal(await drain(dispatcher), 1);
      const [manual] = (await listPluginActivity(s.database, ID)).deliveries;
      assert.equal(manual.status, 'succeeded');
      assert.match(manual.logs[0].message, /already delivered on an earlier attempt/);
      assert.equal(s.sent.length, before + 1);
    } else {
      assert.equal(settled.status, scenario === 'nothing accepted' ? 'skipped' : 'succeeded');
      assert.match(settled.logs[0].message, scenario === 'nothing accepted' ? /No webhook endpoint matched/ : /already delivered on an earlier attempt/);
      assert.equal(activity.health.consecutiveFailures, scenario === 'nothing accepted' ? 1 : 0);
      assert.equal(s.sent.length, before, 'retry makes no additional request');
    }
    assert.equal(await progress(retrying.deliveryId), undefined, 'settled delivery clears its receipts');
    assert.equal(await drain(dispatcher), 0);
    s.hostAnswers[primary] = { status: 204 };
    s.hostAnswers[secondary] = { status: 204 };
    await append(scenario === 'accepted endpoint retained' ? 'opened' : 'closed', 2);
    assert.equal(await drain(dispatcher), 1);
    const next = s.sent.slice(scenario === 'refused remaining endpoint' ? before + 1 : before);
    assert.deepEqual(next.map(request => request.host), [scenario === 'accepted endpoint removed' ? secondary : primary]);
    assert.equal(JSON.parse(next[0].body).pullRequest.number, 2, 'the cursor advanced to the next selected event');
    assert.equal((await listPluginActivity(s.database, ID)).health.consecutiveFailures, 0);
  });
}

/** Pause one functional delivery before the final authorization but after taking the handler's settings snapshot. */
function pauseEndpointLookup(s: Awaited<ReturnType<typeof setup>>, targetHost: string) {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  return {
    started: started.promise, release: () => resume.resolve(),
    lookup: async (host: string) => {
      if (host === targetHost) { started.resolve(); await resume.promise; }
      return s.options.lookup(host);
    },
  };
}

for (const kind of ['managed', 'legacy'] as const) {
  for (const change of ['events', 'repositories', 'removed', 'still selected'] as const) {
    test(`an in-flight ${kind} endpoint rechecks selection before send (${change})`, { timeout: 10_000 }, async t => {
      const s = await setup(t);
      const host = 'hooks.public.example', sibling = 'hooks.second.example';
      const url = `https://${host}/events`;
      const events = ['pull_request.merged', 'pull_request.closed'];
      const repositories = ['acme/api', 'acme/other'];
      let endpointId = 'target-1';
      if (kind === 'legacy') {
        await enabled(s, { target1Url: url, target1Events: events, target1Repositories: repositories });
      } else {
        await s.store.install('1', ID);
        const existing = await changeOutboundWebhookEndpoint(s.store, '1', {
          type: 'create', input: { url, events, repositories, signingSecret: SECRET },
        });
        endpointId = existing.outboundWebhookEndpoints!.endpoints[0].id;
      }
      await changeOutboundWebhookEndpoint(s.store, '1', {
        type: 'create', input: { url: `https://${sibling}/events`, events, repositories: [], signingSecret: SECRET },
      });
      if (kind === 'managed') await s.store.setEnabled('1', ID, true);
      const gate = pauseEndpointLookup(s, host);
      const dispatcher = new PluginDispatcher({ ...s.options, lookup: gate.lookup, timeoutMs: 5_000, pauseAfterFailures: 100, notify: async () => undefined });
      t.after(async () => { gate.release(); await dispatcher.stop(); });
      await appendRepositoryEvent(s.database, {
        repository: 'acme/api', domain: 'pull_request', type: 'merged', entityId: 12, prNumber: 12, payload: {},
      }, { publish: false });

      const inFlight = drain(dispatcher);
      await Promise.race([gate.started, inFlight.then(() => assert.fail('The delivery finished before the destination lookup'))]);
      try {
        await changeOutboundWebhookEndpoint(s.store, '1', change === 'removed' ? { type: 'remove', endpointId } : {
          type: 'edit', endpointId, input: {
            url,
            events: change === 'events' ? ['pull_request.closed'] : ['pull_request.merged'],
            repositories: change === 'repositories' ? ['acme/other'] : ['Acme/API'],
          },
        });
      } finally { gate.release(); }
      assert.equal(await inFlight, 1);
      const [row] = (await listPluginActivity(s.database, ID)).deliveries;
      assert.equal(row.status, 'succeeded');
      assert.equal(row.error, null);
      assert.equal(row.nextAttemptAt, null);
      assert.deepEqual(s.sent.map(request => request.host).sort(), (change === 'still selected' ? [host, sibling] : [sibling]).sort());
    });
  }
}

test('repairing the URL during a queued attempt keeps the same target ID and retries without resending the successful sibling', { timeout: 10_000 }, async t => {
  const s = await setup(t);
  await s.store.install('1', ID);
  const old = 'hooks.public.example', replacement = 'hooks.third.example', sibling = 'hooks.second.example';
  const create = (host: string) => changeOutboundWebhookEndpoint(s.store, '1', {
    type: 'create', input: { url: `https://${host}/events`, events: ['pull_request.merged'], repositories: ['acme/api'], signingSecret: SECRET },
  });
  const first = await create(old);
  const endpointId = first.outboundWebhookEndpoints!.endpoints[0].id;
  await create(sibling);
  await s.store.setEnabled('1', ID, true);
  const gate = pauseEndpointLookup(s, old);
  const clock = { now: 1_800_000_000_000 };
  const dispatcher = new PluginDispatcher({ ...s.options, lookup: gate.lookup, now: () => clock.now,
    timeoutMs: 5_000, retryDelaysMs: [1_000], pauseAfterFailures: 100, notify: async () => undefined });
  t.after(async () => { gate.release(); await dispatcher.stop(); });
  await appendRepositoryEvent(s.database, {
    repository: 'acme/api', domain: 'pull_request', type: 'merged', entityId: 15, prNumber: 15, payload: {},
  }, { publish: false });
  const inFlight = drain(dispatcher);
  await Promise.race([gate.started, inFlight.then(() => assert.fail('The delivery finished before the destination lookup'))]);
  try {
    await changeOutboundWebhookEndpoint(s.store, '1', { type: 'edit', endpointId,
      input: { url: `https://${replacement}/repaired`, events: ['pull_request.merged'], repositories: ['acme/api'] } });
  } finally { gate.release(); }
  assert.equal(await inFlight, 1);
  const [delayed] = (await listPluginActivity(s.database, ID)).deliveries;
  assert.equal(delayed.status, 'retrying');
  assert.match(delayed.error!, /URL changed; retry with the current URL/);
  assert.deepEqual(s.sent.map(request => request.host), [sibling]);
  clock.now = delayed.nextAttemptAt!;
  assert.equal(await drain(dispatcher), 1);
  assert.deepEqual(s.sent.map(request => request.host), [sibling, replacement]);
  assert.equal(s.sent[1].url, `https://${replacement}/repaired`);
  assert.equal(s.sent[1].headers['x-propr-delivery'], `${delayed.deliveryId}.${endpointId}`);
  const [done] = (await listPluginActivity(s.database, ID)).deliveries;
  assert.equal(done.status, 'succeeded');
  assert.equal(done.deliveryId, delayed.deliveryId);
  assert.equal(done.attempt, 2);
});


test('the destination migration refuses populated rollback, but leaves legacy configured slots intact on empty rollback', async t => {
  const s = await setup(t);
  await enabled(s);
  const added = await changeOutboundWebhookEndpoint(s.store, '1', {
    type: 'create', input: {
      url: 'https://hooks.second.example/events', events: ['pull_request.merged'], repositories: ['acme/api'], signingSecret: SECRET,
    },
  });
  const endpointId = added.outboundWebhookEndpoints!.endpoints.find(row => row.id !== 'target-1')!.id;
  const destinations = () => s.database('plugin_webhook_destinations').select();
  const secrets = () => s.database('plugin_secrets').orderBy('connection_name');
  const before = { destinations: await destinations(), secrets: await secrets() };
  const rollback = () => s.database.transaction(trx => rollbackDestinations(trx));

  await assert.rejects(rollback, /Cannot roll back while named webhook destinations are configured/);
  assert.deepEqual(await destinations(), before.destinations);
  assert.deepEqual(await secrets(), before.secrets);

  await changeOutboundWebhookEndpoint(s.store, '1', { type: 'remove', endpointId });
  await rollback();
  assert.equal(await s.database.schema.hasTable('plugin_webhook_destinations'), false);
  assert.deepEqual(await secrets(), before.secrets.filter(row => row.connection_name === 'target-1-secret'));
  const legacy = await s.store.get('1', ID);
  assert.equal(legacy.installation?.enabled, true);
  assert.deepEqual(legacy.outboundWebhookEndpoints?.endpoints, added.outboundWebhookEndpoints?.endpoints.filter(row => row.id === 'target-1'));
});

for (const scenario of ['withdrawn during lookup', 'selected during lookup', 'withdrawn after handoff'] as const) {
  test(`only obsolete preparation errors are skipped (${scenario})`, { timeout: 10_000 }, async t => {
    const s = await setup(t);
    await s.store.install('1', ID);
    const target = 'hooks.public.example', sibling = 'hooks.second.example';
    const create = (host: string) => changeOutboundWebhookEndpoint(s.store, '1', {
      type: 'create', input: { url: `https://${host}/events`, events: ['pull_request.merged'], repositories: [], signingSecret: SECRET },
    });
    const destination = (await create(target)).outboundWebhookEndpoints!.endpoints[0];
    await create(sibling);
    await s.store.setEnabled('1', ID, true);
    const settled = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const afterHandoff = scenario === 'withdrawn after handoff';
    const dispatcher = new PluginDispatcher({
      ...s.options, timeoutMs: 5_000, degradedAfterFailures: 1, pauseAfterFailures: 1,
      notify: async () => undefined,
      lookup: async host => {
        if (host === target && !afterHandoff) {
          entered.resolve(); await settled.promise;
          throw new Error('Synthetic resolver failure');
        }
        return s.options.lookup(host);
      },
      transport: async request => {
        const response = await s.options.transport(request);
        if (request.url.hostname === target && afterHandoff) {
          entered.resolve(); await settled.promise;
          throw new Error('Synthetic transport response failure after handoff');
        }
        return response;
      },
    });
    t.after(async () => { settled.resolve(); await dispatcher.stop(); });
    await appendRepositoryEvent(s.database, {
      repository: 'acme/api', domain: 'pull_request', type: 'merged', entityId: 16, prNumber: 16, payload: {},
    }, { publish: false });
    const inFlight = drain(dispatcher);
    await Promise.race([entered.promise, inFlight.then(() => assert.fail('The delivery finished before the test gate'))]);
    try {
      if (scenario !== 'selected during lookup') await changeOutboundWebhookEndpoint(s.store, '1', { type: 'remove', endpointId: destination.id });
    } finally { settled.resolve(); }
    assert.equal(await inFlight, 1);
    const activity = await listPluginActivity(s.database, ID);
    const [row] = activity.deliveries;
    const skipped = scenario === 'withdrawn during lookup';
    assert.equal(activity.health.state, skipped ? 'healthy' : 'paused');
    assert.equal(activity.health.consecutiveFailures, skipped ? 0 : 1);
    assert.equal(row.status, skipped ? 'succeeded' : 'retrying');
    if (skipped) assert.equal(row.error, null);
    else assert.match(row.error!, afterHandoff ? /Request to hooks.public.example failed/ : /hooks.public.example could not be resolved/);
    assert.deepEqual(s.sent.map(request => request.host).sort(), (afterHandoff ? [target, sibling] : [sibling]).sort());
  });
}

test('instance admission limits can grow and shrink without truncating delivery, authorizing empty legacy slots or discarding credentials', async t => {
  const s = await setup(t);
  const policy = async (limit: number) => {
    await s.database('system_configs').insert({ key: 'settings', value: JSON.stringify({ plugin_outbound_endpoint_limit: limit }) }).onConflict('key').merge();
  };
  await s.store.install('1', ID);
  await policy(10);
  const add = (i: number) => changeOutboundWebhookEndpoint(s.store, '1', {
    type: 'create', input: { url: 'https://hooks.public.example/' + i, signingSecret: SECRET, events: ['pull_request.merged'], repositories: [] },
  });
  for (let i = 0; i < 10; i++) await add(i);
  const saved = await s.database('plugin_secrets').orderBy('connection_name').select('connection_name', 'sealed');
  await policy(2);
  const { outboundWebhookEndpoints: list } = await s.store.setEnabled('1', ID, true);
  assert.equal(list?.limit, 2);
  assert.equal(list?.endpoints.length, 10);
  const before = s.lookups.length;
  await assert.rejects(add(11), refused(409, /up to 2/));
  assert.equal(s.lookups.length, before, 'at cap the create performs no DNS lookup');
  await assert.rejects(s.store.updateSettings('1', ID, { target1Url: 'https://hooks.public.example/new' }), refused(409, /up to 2/));
  await assert.rejects(s.store.setConnection('1', ID, 'target-1-secret', SECRET), refused(409, /up to 2/));
  assert.deepEqual(await s.database('plugin_secrets').orderBy('connection_name').select('connection_name', 'sealed'), saved);

  // Deterministic gate: the first eight mock transports occupy all lanes. An old eight-row
  // parser loses the last two; unbounded dispatch sends them before a lane has finished.
  const gate = Promise.withResolvers<void>();
  let active = 0; let high = 0;
  const paths: string[] = [];
  const response = await runPluginHandler(ID, 'deliver', merged(120), { ...s.options,
    transport: async request => {
      active++; high = Math.max(high, active); paths.push(request.url.pathname);
      if (paths.length === 8) setImmediate(gate.resolve);
      await gate.promise;
      active--; return { status: 204, headers: {}, body: Buffer.alloc(0) };
    },
  });
  assert.equal(response.outcome, 'succeeded', response.error ?? '');
  assert.equal(high, 8);
  assert.deepEqual(paths.sort(), Array.from({ length: 10 }, (_, i) => '/' + i));
  const first = list!.endpoints[0];
  const edited = await changeOutboundWebhookEndpoint(s.store, '1', { type: 'edit', endpointId: first.id,
    input: { url: first.url, events: [], repositories: [] } });
  assert.equal(edited.outboundWebhookEndpoints?.endpoints.length, 10);
  const removed = await changeOutboundWebhookEndpoint(s.store, '1', { type: 'remove', endpointId: first.id });
  assert.equal(removed.outboundWebhookEndpoints?.endpoints.length, 9);
  await assert.rejects(add(11), refused(409, /up to 2/));
});
