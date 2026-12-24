import test, { mock, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PLUGIN_CONNECTION_URL, PluginSdkError, type PluginContext, type PluginEventInput, type PluginHandlerInput, type PluginHandlerModule } from '@propr/shared';

/**
 * The chat notification plugins (Slack, Discord, Microsoft Teams) end to end
 * against SQLite: webhook URLs stored as secret URL `token` connections
 * through the real plugin store (save-time host checks), sent through the
 * real handler runner and `ctx.http` (the stored URL is the request's URL;
 * the handler never sees it) and delivered by the real dispatcher
 * (Retry-After and permanent failures).
 */
await mock.module('../src/utils/eventPublisher.js', { namedExports: { getEventPublisher: () => ({ publishActivity: async () => true }) } });
const { getOfficialPlugin, loadPluginHandlers } = await import('../../plugins/src/index.js');
const { extensionTestResources } = await import('./helpers/extensionTestResources.js');
const { drain } = await import('./helpers/pluginDispatcherFixture.js');
const { changeChatWebhookDestination } = await import('../src/plugins/chatWebhookDestinations.js');
const { PluginError, PluginStore } = await import('../src/plugins/pluginStore.js');
const { PluginDispatcher } = await import('../src/plugins/pluginDispatcher.js');
const { runPluginHandler } = await import('../src/plugins/pluginHandlerRunner.js');
const { listPluginActivity } = await import('../src/plugins/pluginDeliveries.js');
const { appendRepositoryEvent } = await import('../src/services/repositoryEventJournal.js');
const migrations = await Promise.all([
  '20251217000000_add_system_configs', '20261013210000_extension_profiles', '20261013220000_extension_grant_network', '20261113000000_extension_library', '20261113120000_extension_oauth',
  '20261114000000_plugin_installations', '20261114180000_plugin_state', '20261112160000_create_repository_events', '20261114120000_add_task_repository_event_domain',
  '20261115000000_plugin_event_deliveries', '20261116000000_plugin_webhook_keys', '20261116120000_plugin_command_settings',
  '20261219170000_create_plugin_webhook_destinations', '20261220010000_bind_named_chat_delivery_destination',
].map(name => import(`../src/db/migrations/${name}.js`) as Promise<{ up: (database: unknown) => Promise<void> }>));

const ENVIRONMENT = { SYSTEM_TASK_SECRET: 'plugin-chat-test-root' };
const manifests = ['slack', 'discord', 'teams'].map(id => getOfficialPlugin(id, { includeDevelopment: false })!.manifest);
const catalog = async () => manifests;
const SLACK_URL = 'https://hooks.slack.com/services/T0001/B0001/secretpart0123456789abcd';
const SLACK_URL_2 = 'https://hooks.slack.com/services/T0001/B0002/otherpart0123456789abcd';

interface Sent { url: string; address: string; headers: Record<string, string>; body: string }

async function setup(t: TestContext) {
  const database = extensionTestResources(t).database();
  await database.schema.createTable('instance_members', c => { c.string('github_user_id').primary(); c.string('role'); });
  await database('instance_members').insert([{ github_user_id: '1', role: 'admin' }, { github_user_id: '2', role: 'member' }]);
  await database.schema.createTable('agent_definitions', c => { c.string('id').primary(); c.string('name'); });
  for (const { up } of migrations) await up(database);
  const addresses: Record<string, string> = { 'hooks.slack.com': '34.192.0.10', 'discord.com': '34.192.0.11', 'fixture.logic.azure.com': '34.192.0.12' };
  const lookup = async (host: string) => {
    if (!addresses[host]) throw new Error('ENOTFOUND');
    return [{ address: addresses[host], family: 4 }];
  };
  const store = new PluginStore(database, ENVIRONMENT, catalog);
  store.hostLookup = lookup;
  const sent: Sent[] = [];
  let answer: { status: number; headers?: Record<string, string>; body?: string } = { status: 200, body: 'ok' };
  const options = {
    database, environment: ENVIRONMENT, catalog, lookup,
    handlers: (id: string) => loadPluginHandlers(id, { includeDevelopment: false }),
    transport: async (request: { url: URL; address: string; headers: Record<string, string>; body?: Buffer }) => {
      sent.push({ url: request.url.toString(), address: request.address, headers: { ...request.headers }, body: request.body?.toString('utf8') ?? '' });
      return { status: answer.status, headers: answer.headers ?? {}, body: Buffer.from(answer.body ?? '') };
    },
  };
  return { database, store, sent, addresses, options, answerWith: (next: typeof answer) => { answer = next; } };
}

const refused = (status: number, pattern: RegExp) => (error: unknown) => {
  assert.ok(error instanceof PluginError, String(error));
  assert.equal(error.status, status, error.message);
  assert.match(error.message, pattern);
  return true;
};

const merged = (seq: number, repository = 'acme/api'): PluginEventInput => ({
  kind: 'event', deliveryId: `evt-${seq}-notify`, attempt: 1,
  event: { seq, repository, domain: 'pull_request', type: 'merged', entityId: '12', prNumber: 12, issueNumber: null, planId: null, headSha: null, payload: {}, occurredAt: '2026-11-16T12:00:00.000Z' },
});

test('a webhook URL is stored only on the vendor\'s documented host and path, and is never shown again', async t => {
  const s = await setup(t);
  for (const [id, good, bad, pattern] of [
    ['slack', SLACK_URL, 'https://hooks.example.com/services/T/B/x', /^Default webhook URL: The URL must be on one of hooks\.slack\.com, hooks\.slack-gov\.com, not hooks\.example\.com$/],
    ['discord', 'https://discord.com/api/webhooks/1/tok', 'https://discord.com/api/v10/channels/1/messages', /^Default webhook URL: The URL's path must start with \/api\/webhooks\/ or \/api\/v10\/webhooks\/$/],
    ['teams', 'https://default01.cd.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/a/triggers/manual/paths/invoke?sig=s', 'https://contoso.webhook.office.com/webhookb2/x',
      /^Default webhook URL: The URL must be on one of \*\.environment\.api\.powerplatform\.com, \*\.logic\.azure\.com, not contoso\.webhook\.office\.com$/],
  ] as const) {
    await s.store.install('1', id);
    await assert.rejects(s.store.setConnection('1', id, 'default-webhook', bad), refused(400, pattern), id);
    await assert.rejects(s.store.setConnection('1', id, 'default-webhook', good.replace('https:', 'http:')), refused(400, /^Default webhook URL: The URL must be an https:\/\/ URL$/));
    const view = await s.store.setConnection('1', id, 'default-webhook', good);
    const connection = view.connections.find(c => c.name === 'default-webhook')!;
    assert.equal(connection.state, 'connected');
    assert.equal(JSON.stringify(view).includes(good), false, 'the stored URL is never part of the view');
    assert.equal(JSON.stringify(await s.store.get('1', id)).includes(good), false);
  }
});

test('Discord and Teams need their default webhook URL to be enabled and while enabled; the other webhook URLs are optional', async t => {
  const s = await setup(t);
  for (const [id, url] of [['discord', 'https://discord.com/api/webhooks/1/tok'], ['teams', 'https://default01.cd.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/a/triggers/manual/paths/invoke?sig=s']] as const) {
    const installed = await s.store.install('1', id);
    assert.deepEqual(installed.enableBlockers, ['Connection Default webhook URL (default-webhook) is not set'], id);
    assert.deepEqual(installed.connections.filter(c => c.required).map(c => c.name), ['default-webhook'], `${id}: webhook-2..4 are optional`);
    await assert.rejects(s.store.setEnabled('1', id, true), refused(409, /Connection Default webhook URL \(default-webhook\) is not set/), id);
    await s.store.setConnection('1', id, 'default-webhook', url);
    assert.equal((await s.store.setEnabled('1', id, true)).state, 'enabled', `${id}: enabled with only the default webhook set`);
    await assert.rejects(s.store.setConnection('1', id, 'default-webhook', null), refused(409, /required while the plugin is enabled/), id);
  }
  // Slack is not marked: in app mode it posts with the bot token and needs no webhook URL.
  assert.match((await s.store.install('1', 'slack')).enableBlockers.join(' '), /Default webhook URL/);
});

test('Slack requires a usable route before enabling, with no webhook secret or traffic exposed', async t => {
  const s = await setup(t);
  const added = await s.store.install('1', 'slack');
  assert.match(added.enableBlockers.join(' '), /Default webhook URL/);
  await s.store.updateSettings('1', 'slack', { events: ['pull_request.merged'] });
  const audit = await s.database('plugin_audit').count({ n: '*' }).first();
  await assert.rejects(s.store.setEnabled('1', 'slack', true), refused(409, /Default webhook URL/));
  assert.deepEqual(await s.database('plugin_audit').count({ n: '*' }).first(), audit);
  const next = await changeChatWebhookDestination(s.store, '1', 'slack', { type: 'create', input: { name: 'Release notes', url: SLACK_URL_2 } });
  const [named] = next.chatWebhookDestinations!.destinations;
  assert.match(next.enableBlockers.join(' '), /Repository destinations/);
  await s.store.setRepositories('1', 'slack', ['Acme/routed']);
  assert.match((await s.store.updateSettings('1', 'slack', { events: ['pull_request.merged'], repositoryDestinations: { 'acme/other': named.id } })).enableBlockers.join(' '), /included repository/);
  const firstMappingWins = await s.store.updateSettings('1', 'slack', { events: ['pull_request.merged'],
    repositoryDestinations: { 'Acme/routed': 'none', 'acme/routed': named.id } });
  assert.match(firstMappingWins.enableBlockers.join(' '), /included repository/);
  const valid = await s.store.updateSettings('1', 'slack', { events: ['pull_request.merged'], repositoryDestinations: { 'aCME/routed': named.id } });
  assert.deepEqual(valid.enableBlockers, []);
  const enabled = await s.store.setEnabled('1', 'slack', true);
  assert.equal(enabled.installation?.enabled, true);
  assert.equal(JSON.stringify(enabled).includes('otherpart'), false, 'the webhook secret is never part of the view');
  assert.equal(s.sent.length, 0, 'Enable checks only saved configuration');
  const response = await runPluginHandler('slack', 'notify', merged(6, 'acme/routed'), s.options);
  assert.equal(response.outcome, 'succeeded', response.error ?? '');
  assert.deepEqual(s.sent.map(request => request.url), [SLACK_URL_2]);

  await s.store.setEnabled('1', 'slack', false);
  await s.store.setConnection('1', 'slack', 'webhook-2', SLACK_URL);
  const legacy = await s.store.updateSettings('1', 'slack', { events: ['pull_request.merged'], repositoryDestinations: { 'acme/routed': 'webhook-2' } });
  assert.deepEqual(legacy.enableBlockers, []);
  const runnersOnly = await s.store.updateSettings('1', 'slack', { events: ['runner.at_limit'], repositoryDestinations: { 'acme/routed': named.id } });
  assert.match(runnersOnly.enableBlockers.join(' '), /runner events/);
  await s.store.setConnection('1', 'slack', 'default-webhook', SLACK_URL);
  assert.deepEqual((await s.store.setEnabled('1', 'slack', true)).enableBlockers, []);
});

test('Slack app outbound and signed-mention-only setups are independent of the webhook and each other', async t => {
  const s = await setup(t);
  await s.store.install('1', 'slack');
  const bot = 'xoxb-12345-12345-test-only-token';
  const channelMap = { 'acme/routed': 'C0123CHANNEL' };
  const enabled = (value: boolean) => s.store.setEnabled('1', 'slack', value);
  const configure = (settings: Record<string, unknown>) => s.store.updateSettings('1', 'slack', settings);

  await configure({ mode: 'app', events: ['pull_request.merged'], repositoryChannels: channelMap });
  await assert.rejects(enabled(true), refused(409, /Bot token/));
  await s.store.setConnection('1', 'slack', 'bot-token', bot);
  await configure({ mode: 'app', events: ['pull_request.merged'], repositoryChannels: { 'acme/routed': 'not-channel' } });
  await assert.rejects(enabled(true), refused(409, /valid Default channel/));
  await configure({ mode: 'app', events: ['pull_request.merged'], repositoryChannels: channelMap });
  assert.equal((await enabled(true)).installation?.enabled, true, 'outbound app mode needs neither webhook URL nor signing secret');
  await enabled(false);

  await configure({ mode: 'incoming-webhook', events: [], repositoryChannels: channelMap, allowedUsers: ['U123USER'] });
  await assert.rejects(enabled(true), refused(409, /Signing secret/));
  await s.store.setConnection('1', 'slack', 'signing-secret', 'fixture-signing-secret');
  await s.store.setRepositories('1', 'slack', ['acme/routed']);
  await configure({ mode: 'incoming-webhook', events: [], repositoryChannels: { ...channelMap, 'acme/other': 'c0123channel' }, allowedUsers: ['U123USER'] });
  await assert.rejects(enabled(true), refused(409, /exactly one included repository/));
  await configure({ mode: 'incoming-webhook', events: [], repositoryChannels: channelMap, allowedUsers: ['oops'] });
  await assert.rejects(enabled(true), refused(409, /Slack user or user group/));
  await configure({ mode: 'app', events: [], repositoryChannels: channelMap, repositoryStatusUsers: { 'acme/other': 'U123USER' } });
  await assert.rejects(enabled(true), refused(409, /Slack user or user group/), 'grant in unrelated repository does not enable inbound access');
  await configure({ mode: 'app', events: [], repositoryChannels: channelMap, repositoryStatusUsers: { 'acme/routed': 'U123USER' } });
  assert.equal((await enabled(true)).installation?.enabled, true, 'read-only thread access needs no task-creation grant');
  await enabled(false);
  await configure({ mode: 'app', events: [], repositoryChannels: channelMap, allowedUserGroup: 'S123ALLOWED' });
  assert.equal((await enabled(true)).installation?.enabled, true, 'mentions-only is also ready in app mode');
  await enabled(false);
  await configure({ mode: 'incoming-webhook', events: [], repositoryChannels: channelMap, allowedUsers: ['U123USER'] });
  assert.equal((await enabled(true)).installation?.enabled, true, 'mentions-only works without any webhook URL');
  const output = await runPluginHandler('slack', 'notify', merged(9, 'acme/routed'), s.options);
  assert.equal(output.outcome, 'succeeded', output.error ?? '');
  assert.equal((output.result as { skipped: string })?.skipped, 'not_selected');
  assert.equal(s.sent.length, 0);
});

test('the real ctx.http posts to the stored URL without a credential header, and the handler never sees the URL', async t => {
  const s = await setup(t);
  await s.store.install('1', 'slack');
  await s.store.setConnection('1', 'slack', 'default-webhook', SLACK_URL);
  await s.store.setConnection('1', 'slack', 'webhook-2', SLACK_URL_2);
  await s.store.updateSettings('1', 'slack', { repositoryDestinations: { 'acme/web': 'webhook-2' } });
  await s.store.setEnabled('1', 'slack', true);

  const run = await runPluginHandler('slack', 'notify', merged(9), s.options);
  assert.equal(run.outcome, 'succeeded', run.error ?? '');
  assert.deepEqual(run.result, { event: 'pull_request.merged', kind: 'pull_request.merged', destination: 'default-webhook', skipped: null });
  const web = await runPluginHandler('slack', 'notify', merged(10, 'acme/web'), s.options);
  assert.equal(web.outcome, 'succeeded', web.error ?? '');
  assert.deepEqual(s.sent.map(r => r.url), [SLACK_URL, SLACK_URL_2]);
  const [request] = s.sent;
  assert.equal(request.address, '34.192.0.10', 'the checked address is dialled');
  assert.equal(request.headers.authorization, undefined, 'a webhook URL is never sent as a credential');
  assert.equal(JSON.parse(request.body).text, 'Pull request #12 merged in acme/api');
  assert.equal(JSON.stringify([run, web]).includes('secretpart'), false, 'the URL is in neither the result nor the logs');

  const probe = async (call: (ctx: PluginContext) => Promise<unknown>) => {
    let outcome: unknown;
    const handlers = async (): Promise<PluginHandlerModule> => ({ probe: async (_input: PluginHandlerInput, ctx: PluginContext) => {
      try { outcome = await call(ctx); } catch (error) { outcome = error instanceof PluginSdkError ? error.code : String(error); }
    } });
    const result = await runPluginHandler('slack', 'probe', { kind: 'invoke', payload: {} }, { ...s.options, handlers });
    assert.equal(result.outcome, 'succeeded', result.error ?? '');
    return { outcome, result };
  };
  // A response echoing the URL (or its path) reaches the handler scrubbed, and names the placeholder, not the URL.
  s.answerWith({ status: 200, headers: { 'x-echo': SLACK_URL }, body: `posted to ${SLACK_URL} at ${new URL(SLACK_URL).pathname}` });
  const echoed = await probe(async ctx => {
    const response = await ctx.http('default-webhook')(PLUGIN_CONNECTION_URL, { method: 'POST', body: '{}' });
    ctx.log.info(`got ${await response.text()}`);
    return { url: response.url, header: response.headers['x-echo'], text: await response.text() };
  });
  assert.deepEqual(echoed.outcome, { url: PLUGIN_CONNECTION_URL, header: '[REDACTED]', text: 'posted to [REDACTED] at [REDACTED]' });
  assert.equal(JSON.stringify(echoed.result).includes('secretpart'), false);

  const before = s.sent.length;
  assert.equal((await probe(ctx => ctx.http('default-webhook')(SLACK_URL, { method: 'POST', body: '{}' }))).outcome, 'invalid_input', 'a webhook connection sends only to its stored URL');
  assert.equal((await probe(ctx => ctx.http('default-webhook')(PLUGIN_CONNECTION_URL, { method: 'POST', body: '{}', signature: { header: 'x-sig' } }))).outcome, 'invalid_input');
  assert.equal((await probe(ctx => ctx.http()('https://hooks.slack.com/services/T/B/x', { method: 'POST', body: '{}' }))).outcome, 'host_not_allowed', 'without the connection no host is allowed');
  assert.equal((await probe(ctx => ctx.http('webhook-3')(PLUGIN_CONNECTION_URL, { method: 'POST', body: '{}' }))).outcome, 'connection_unavailable');
  s.addresses['hooks.slack.com'] = '10.0.0.5';
  assert.equal((await probe(ctx => ctx.http('default-webhook')(PLUGIN_CONNECTION_URL, { method: 'POST', body: '{}' }))).outcome, 'private_address', 'the stored URL\'s host must still resolve publicly');
  assert.equal(s.sent.length, before, 'none of the refused requests was sent');
});

test('a query-bearing Teams URL echoed as separate path, query and signature fields reaches neither the handler nor its logs', async t => {
  const s = await setup(t);
  const workflow = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const sig = 'SiGnAtUrE_0123456789abcdefGHIJKLmnopqrstuvwx';
  const teamsUrl = `https://prod-12.westus.logic.azure.com:443/workflows/${workflow}/triggers/manual/paths/invoke?api-version=2016-06-01&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=${sig}`;
  s.addresses['prod-12.westus.logic.azure.com'] = '20.42.0.10';
  await s.store.install('1', 'teams');
  await s.store.setConnection('1', 'teams', 'default-webhook', teamsUrl);
  await s.store.setEnabled('1', 'teams', true);
  const url = new URL(teamsUrl);
  const echo = { path: url.pathname, query: url.search, rawQuery: url.search.slice(1), sig, sp: url.searchParams.get('sp'), workflow, version: 'api-version=2016-06-01' };
  s.answerWith({ status: 200, headers: { 'content-type': 'application/json', 'x-sig': sig }, body: JSON.stringify(echo) });
  let seen: unknown;
  const handlers = async (): Promise<PluginHandlerModule> => ({ probe: async (_input: PluginHandlerInput, ctx: PluginContext) => {
    const response = await ctx.http('default-webhook')(PLUGIN_CONNECTION_URL, { method: 'POST', body: '{}' });
    const text = await response.text();
    const fields = JSON.parse(text) as Record<string, string>;
    // Logging the separate components, or the raw values, is redacted as well.
    ctx.log.info(`echo ${fields.path} ${fields.query} ${fields.sig}`, { fields });
    ctx.log.info(`raw ${url.pathname} ${url.search.slice(1)} ${sig} ${workflow}`);
    seen = { header: response.headers['x-sig'], fields };
  } });
  const run = await runPluginHandler('teams', 'probe', { kind: 'invoke', payload: {} }, { ...s.options, handlers });
  assert.equal(run.outcome, 'succeeded', run.error ?? '');
  assert.equal(s.sent[0].url, new URL(teamsUrl).href);
  assert.deepEqual(seen, {
    header: '[REDACTED]',
    fields: { path: '[REDACTED]', query: '[REDACTED]', rawQuery: '[REDACTED]', sig: '[REDACTED]', sp: '/triggers/manual/run', workflow: '[REDACTED]', version: 'api-version=2016-06-01' },
  });
  const everything = JSON.stringify([seen, run]);
  for (const secret of [sig, workflow, url.pathname, url.search.slice(1)]) assert.equal(everything.includes(secret), false, `${secret} leaked`);
  const messages = run.logs.map(line => line.message).filter(message => /^(echo|raw) /.test(message));
  assert.equal(messages.length, 2);
  assert.match(messages[0], /^echo \[REDACTED\] \[REDACTED\] \[REDACTED\]$/);
  assert.match(messages[1], /^raw \[REDACTED\] \[REDACTED\] \[REDACTED\] \[REDACTED\]$/);
});

test('through the dispatcher, a 429 with Retry-After is retried after the delay and a permanent error fails the delivery at once', async t => {
  const s = await setup(t);
  await s.store.install('1', 'slack');
  await s.store.setConnection('1', 'slack', 'default-webhook', SLACK_URL);
  await s.store.setEnabled('1', 'slack', true);
  const clock = { now: 1_800_000_000_000 };
  const dispatcher = new PluginDispatcher({ ...s.options, now: () => clock.now, timeoutMs: 5_000, pauseAfterFailures: 100, notify: async () => undefined });
  const append = (type: string, prNumber: number) => appendRepositoryEvent(s.database, { repository: 'acme/api', domain: 'pull_request', type, entityId: prNumber, prNumber, payload: {} }, { publish: false });
  const deliveries = async () => (await listPluginActivity(s.database, 'slack')).deliveries;

  await append('merged', 12);
  s.answerWith({ status: 429, headers: { 'retry-after': '45' }, body: 'rate_limited' });
  assert.equal(await drain(dispatcher), 1);
  let [record] = await deliveries();
  assert.equal(record.status, 'retrying');
  assert.equal(record.nextAttemptAt, clock.now + 45_000, 'the next attempt waits for Slack\'s Retry-After');
  assert.equal(record.error, 'Slack answered HTTP 429 (rate_limited) for the default webhook; it asked to retry after 45 s');
  clock.now += 44_999;
  assert.equal(await drain(dispatcher), 0, 'nothing is sent before the delay');
  clock.now += 1;
  s.answerWith({ status: 200, body: 'ok' });
  assert.equal(await drain(dispatcher), 1);
  [record] = await deliveries();
  assert.equal(record.status, 'succeeded'); assert.equal(record.attempt, 2);
  assert.equal(s.sent.length, 2);

  // head_changed is not subscribed: nothing is delivered.
  await append('head_changed', 12);
  assert.equal(await drain(dispatcher), 0);

  s.answerWith({ status: 404, body: 'no_service' });
  await append('closed', 13);
  assert.equal(await drain(dispatcher), 1);
  const failed = (await deliveries()).find(d => d.eventType === 'pull_request.closed')!;
  assert.equal(failed.status, 'failed'); assert.equal(failed.attempt, 1); assert.equal(failed.nextAttemptAt, null);
  assert.equal(failed.error, 'Slack refused the message to the default webhook with HTTP 404 (no_service); it is not retried. Check its webhook URL and that the channel still exists');
  assert.equal(JSON.stringify(await deliveries()).includes('secretpart'), false);
  await dispatcher.stop();
});

const namedUrls = {
  slack: [SLACK_URL, 'https://hooks.slack.com/services/TEST/ROUTED/synthetic-slack-destination'],
  discord: ['https://discord.com/api/webhooks/100/synthetic-default', 'https://discord.com/api/v10/webhooks/101/synthetic-discord-destination'],
  teams: ['https://fixture.logic.azure.com/workflows/default/invoke?sig=synthetic-default', 'https://fixture.logic.azure.com/workflows/routed/invoke?sig=synthetic-teams-destination'],
} as const;

// Exercise the catalog entry points and the persisted Activity, not only the handler result.
for (const mode of ['discord', 'teams', 'slack', 'slack-app'] as const) test(`${mode}: Activity distinguishes delivered, filtered and muted notifications`, async t => {
  const s = await setup(t);
  const pluginId = mode === 'slack-app' ? 'slack' : mode;
  await s.store.install('1', pluginId);
  const settings = { events: ['pull_request.opened'], repositoryDestinations: { 'acme/quiet': 'none' } };
  if (mode === 'slack-app') {
    s.addresses['slack.com'] = '34.192.0.13';
    await s.store.setConnection('1', pluginId, 'bot-token', 'xoxb-12345-12345-test-only-token');
    await s.store.updateSettings('1', pluginId, { ...settings, mode: 'app', defaultChannel: 'C0123CHANNEL' });
    s.answerWith({ status: 200, body: JSON.stringify({ ok: true, channel: 'C0123CHANNEL', ts: '1700000000.000001' }) });
  } else {
    await s.store.setConnection('1', pluginId, 'default-webhook', namedUrls[pluginId][0]);
    await s.store.updateSettings('1', pluginId, settings);
  }
  await s.store.setEnabled('1', pluginId, true);
  const worker = new PluginDispatcher({ ...s.options, notify: async () => undefined });
  t.after(() => worker.stop());
  const dispatch = async (type: 'opened' | 'closed', repository: string, prNumber: number) => {
    await appendRepositoryEvent(s.database, { repository, domain: 'pull_request', type, entityId: prNumber, prNumber, payload: {} }, { publish: false });
    assert.equal(await drain(worker), 1);
    return listPluginActivity(s.database, pluginId);
  };
  const [delivered] = (await dispatch('opened', 'acme/api', 12)).deliveries;
  assert.equal(delivered.status, 'succeeded', delivered.error ?? '');
  assert.equal(s.sent.length, 1);
  await s.database('plugin_dispatch').where({ plugin_id: pluginId }).update({ consecutive_failures: 2, degraded_at: 1 });
  for (const [type, repository, reason] of [['closed', 'acme/api', /not selected/i], ['opened', 'acme/quiet', /muted/i]] as const) {
    const activity = await dispatch(type, repository, 13);
    const [skipped] = activity.deliveries;
    assert.equal(skipped.status, 'skipped'); assert.equal(skipped.error, null); assert.equal(skipped.nextAttemptAt, null);
    assert.ok(skipped.logs.some(line => reason.test(line.message)));
    assert.equal(activity.health.consecutiveFailures, 2); assert.equal(activity.health.state, 'degraded');
    assert.equal(activity.deliveries.find(row => row.deliveryId === delivered.deliveryId)?.status, 'succeeded');
    assert.equal(s.sent.length, 1, 'no additional HTTP request');
  }
  const next = await dispatch('opened', 'acme/api', 14);
  assert.equal(next.deliveries[0].status, 'succeeded'); assert.equal(next.health.consecutiveFailures, 0);
  assert.equal(s.sent.length, 2, 'the cursor advances past skipped events');
});

test('a rate-limited Discord notification deselected before retry skips without clearing the failure or sending again', async t => {
  const s = await setup(t);
  await s.store.install('1', 'discord');
  await s.store.setConnection('1', 'discord', 'default-webhook', namedUrls.discord[0]);
  await s.store.updateSettings('1', 'discord', { events: ['pull_request.opened'] });
  await s.store.setEnabled('1', 'discord', true);
  let now = 1_800_000_000_000;
  const worker = new PluginDispatcher({ ...s.options, now: () => now });
  t.after(() => worker.stop());
  s.answerWith({ status: 429, headers: { 'retry-after': '45' } });
  await appendRepositoryEvent(s.database, { repository: 'acme/api', domain: 'pull_request', type: 'opened', entityId: 12, prNumber: 12, payload: {} }, { publish: false });
  assert.equal(await drain(worker), 1);
  const [prior] = (await listPluginActivity(s.database, 'discord')).deliveries;
  assert.equal(prior.status, 'retrying'); assert.equal(prior.nextAttemptAt, now + 45_000);
  await s.store.updateSettings('1', 'discord', { events: ['pull_request.closed'] });
  now += 45_000;
  assert.equal(await drain(worker), 1);
  const { deliveries: [last], health } = await listPluginActivity(s.database, 'discord');
  assert.equal(last.deliveryId, prior.deliveryId); assert.equal(last.attempt, 2); assert.equal(last.status, 'skipped');
  assert.equal(last.nextAttemptAt, null); assert.equal(health.consecutiveFailures, 1); assert.equal(s.sent.length, 1);
});

for (const pluginId of Object.keys(namedUrls) as (keyof typeof namedUrls)[]) test(`${pluginId}: add a named write-only URL and deliver through the existing guarded transport`, async t => {
  const s = await setup(t);
  const [fallback, url] = namedUrls[pluginId];
  await s.store.install('1', pluginId);
  await s.store.setConnection('1', pluginId, 'default-webhook', fallback);
  await s.store.setEnabled('1', pluginId, true);
  await assert.rejects(changeChatWebhookDestination(s.store, '2', pluginId, { type: 'create', input: { name: 'Release notes', url } }), refused(403, /administrator/));
  await assert.rejects(changeChatWebhookDestination(s.store, '1', pluginId, {
    type: 'create', input: { name: 'Wrong host', url: 'https://bad.example.test/synthetic-wrong-host-value' },
  }), refused(400, /^Enter a valid HTTPS webhook URL on one of /));
  assert.equal(s.sent.length, 0, 'saving settings never contacts a provider');
  const added = await changeChatWebhookDestination(s.store, '1', pluginId, { type: 'create', input: { name: 'Release notes', url } });
  const [destination] = added.chatWebhookDestinations!.destinations;
  assert.match(destination.id, /^destination-[a-f0-9]{24}$/);
  assert.deepEqual(destination, { id: destination.id, name: 'Release notes' });
  await assert.rejects(changeChatWebhookDestination(s.store, '1', pluginId, { type: 'create', input: { name: 'release notes', url } }), refused(409, /name that is not already in use/));
  assert.ok(!JSON.stringify(added).includes(url));
  const [stored] = await s.database('plugin_webhook_destinations').where({ plugin_id: pluginId }).select('public_url');
  assert.equal(stored.public_url, null);
  const [secret] = await s.database('plugin_secrets').where({ plugin_id: pluginId, connection_name: destination.id }).select('sealed');
  assert.ok(!secret.sealed.includes(url));
  await s.store.updateSettings('1', pluginId, { repositoryDestinations: { 'acme/routed': destination.id, 'acme/quiet': 'none' } });
  const response = await runPluginHandler(pluginId, 'notify', merged(6, 'acme/routed'), s.options);
  assert.equal(response.outcome, 'succeeded', response.error ?? '');
  assert.equal(response.result && typeof response.result === 'object' && !Array.isArray(response.result) && response.result.destination, destination.id);
  assert.deepEqual(s.sent.map(request => request.url), [url]);
  assert.equal(s.sent[0].headers.authorization, undefined);
  assert.ok(!JSON.stringify(response).includes(url));
  await runPluginHandler(pluginId, 'notify', merged(7, 'acme/other'), s.options);
  await runPluginHandler(pluginId, 'notify', merged(8, 'acme/quiet'), s.options);
  assert.deepEqual(s.sent.map(request => request.url), [url, fallback]);

  await assert.rejects(changeChatWebhookDestination(s.store, '1', pluginId, { type: 'remove', id: 'default-webhook' }), refused(404, /not found/));
  const removed = await changeChatWebhookDestination(s.store, '1', pluginId, { type: 'remove', id: destination.id });
  assert.deepEqual(removed.chatWebhookDestinations?.destinations, []);
  assert.equal(removed.installation?.settings.repositoryDestinations && JSON.stringify(removed.installation.settings.repositoryDestinations).includes(destination.id), true);
  assert.equal(await s.store.connectionSecret(pluginId, destination.id), null);
  const unavailable = await runPluginHandler(pluginId, 'notify', merged(9, 'acme/routed'), s.options);
  assert.equal(unavailable.outcome, 'succeeded');
  assert.deepEqual(unavailable.result, { event: 'pull_request.merged', kind: 'pull_request.merged', destination: null, skipped: 'destination_unavailable' });
  assert.deepEqual(s.sent.map(request => request.url), [url, fallback], 'removed explicit route does not use Default');
  const readded = await changeChatWebhookDestination(s.store, '1', pluginId, { type: 'create', input: { name: 'Release notes', url } });
  assert.notEqual(readded.chatWebhookDestinations!.destinations[0].id, destination.id, 'names do not recycle route identity');
});

test('removing a named Slack destination while its guarded request is being prepared cancels that send', async t => {
  const s = await setup(t);
  await s.store.install('1', 'slack');
  await s.store.setConnection('1', 'slack', 'default-webhook', SLACK_URL);
  await s.store.setEnabled('1', 'slack', true);
  const result = await changeChatWebhookDestination(s.store, '1', 'slack', { type: 'create', input: { name: 'Release notes', url: SLACK_URL_2 } });
  const [destination] = result.chatWebhookDestinations!.destinations;
  await s.store.updateSettings('1', 'slack', { repositoryDestinations: { 'acme/routed': destination.id } });
  let removed = false;
  const missed = await runPluginHandler('slack', 'notify', merged(6, 'acme/routed'), { ...s.options, lookup: async host => {
    await changeChatWebhookDestination(s.store, '1', 'slack', { type: 'remove', id: destination.id });
    removed = true;
    return s.options.lookup(host);
  } });
  assert.equal(removed, true, 'the URL had been acquired and the synthetic lookup then removed it');
  assert.deepEqual(missed.result, { event: 'pull_request.merged', kind: 'pull_request.merged', destination: destination.id, skipped: 'destination_changed' });
  assert.equal(s.sent.length, 0);
});

const changesDuringLookup = {
  'repointed repository': async (store: InstanceType<typeof PluginStore>) => store.updateSettings('1', 'slack', { repositoryDestinations: { 'acme/routed': 'webhook-2' } }),
  'muted repository': async (store: InstanceType<typeof PluginStore>) => store.updateSettings('1', 'slack', { repositoryDestinations: { 'acme/routed': 'none' } }),
  'changed repository allowance': async (store: InstanceType<typeof PluginStore>) => store.setRepositories('1', 'slack', ['acme/other']),
  'changed Slack delivery mode': async (store: InstanceType<typeof PluginStore>, id: string) => store.updateSettings('1', 'slack', { mode: 'app', repositoryDestinations: { 'acme/routed': id } }),
  'changed enabled events': async (store: InstanceType<typeof PluginStore>, id: string) => store.updateSettings('1', 'slack', { events: [], repositoryDestinations: { 'acme/routed': id } }),
};

for (const [label, change] of Object.entries(changesDuringLookup)) test(`a prepared named webhook is not sent after ${label}`, async t => {
  const s = await setup(t);
  await s.store.install('1', 'slack');
  await s.store.setConnection('1', 'slack', 'default-webhook', SLACK_URL);
  await s.store.setConnection('1', 'slack', 'webhook-2', SLACK_URL);
  await s.store.setEnabled('1', 'slack', true);
  const added = await changeChatWebhookDestination(s.store, '1', 'slack', { type: 'create', input: { name: 'Release notes', url: SLACK_URL_2 } });
  const [destination] = added.chatWebhookDestinations!.destinations;
  await s.store.updateSettings('1', 'slack', { repositoryDestinations: { 'acme/routed': destination.id } });
  let edited = false;
  const missed = await runPluginHandler('slack', 'notify', merged(6, 'acme/routed'), { ...s.options, lookup: async host => {
    await change(s.store, destination.id);
    edited = true;
    return s.options.lookup(host);
  } });
  assert.equal(edited, true);
  assert.deepEqual(missed.result, { event: 'pull_request.merged', kind: 'pull_request.merged', destination: destination.id, skipped: 'destination_changed' });
  assert.equal(await s.store.connectionSecret('slack', destination.id), SLACK_URL_2, 'the old destination still exists');
  assert.equal(s.sent.length, 0, 'does not send to the previous, new, or default destination');
});

test('a preparation error cannot reschedule a webhook after an operator repoints the repository', async t => {
  const s = await setup(t);
  await s.store.install('1', 'slack');
  await s.store.setConnection('1', 'slack', 'default-webhook', SLACK_URL);
  await s.store.setConnection('1', 'slack', 'webhook-2', SLACK_URL);
  await s.store.setEnabled('1', 'slack', true);
  const result = await changeChatWebhookDestination(s.store, '1', 'slack', { type: 'create', input: { name: 'Release notes', url: SLACK_URL_2 } });
  const [destination] = result.chatWebhookDestinations!.destinations;
  await s.store.updateSettings('1', 'slack', { repositoryDestinations: { 'acme/routed': destination.id } });
  const ordinaryRefusal = await runPluginHandler('slack', 'notify', merged(6, 'acme/routed'), { ...s.options, lookup: async () => { throw new Error('ordinary fixture lookup failure'); } });
  assert.equal(ordinaryRefusal.outcome, 'failed');
  assert.notEqual(ordinaryRefusal.permanent, true, 'unchanged routes still keep the ordinary retry');
  const missed = await runPluginHandler('slack', 'notify', merged(7, 'acme/routed'), { ...s.options, lookup: async () => {
    await s.store.updateSettings('1', 'slack', { events: ['pull_request.merged'], repositoryDestinations: { 'acme/routed': 'webhook-2' } });
    throw new Error('ordinary fixture lookup failure while destination was being prepared');
  } });
  assert.deepEqual(missed.result, { event: 'pull_request.merged', kind: 'pull_request.merged', destination: destination.id, skipped: 'destination_changed' });
  assert.equal(s.sent.length, 0);
});

async function namedDispatcherFixture(t: TestContext) {
  const s = await setup(t);
  await s.store.install('1', 'slack');
  await s.store.setConnection('1', 'slack', 'default-webhook', SLACK_URL);
  const alternate = 'https://hooks.slack.com/services/TEST/ROUTED/synthetic-second-workspace';
  const add = async (name: string, url: string) => {
    const result = await changeChatWebhookDestination(s.store, '1', 'slack', { type: 'create', input: { name, url } });
    return result.chatWebhookDestinations!.destinations.find(destination => destination.name === name)!.id;
  };
  const initialId = await add('Initial channel', SLACK_URL_2);
  const alternateId = await add('Different channel', alternate);
  const route = (id: string, mode = 'incoming-webhook') => s.store.updateSettings('1', 'slack', { mode, repositoryDestinations: { 'acme/api': id } });
  await route(initialId);
  await s.store.setEnabled('1', 'slack', true);
  const clock = { now: 1_800_000_000_000 };
  const invocations: Array<{ id: string; attempt: number }> = [];
  const dispatcher = (extra: Partial<ConstructorParameters<typeof PluginDispatcher>[0]> = {}) => {
    const worker = new PluginDispatcher({ ...s.options, now: () => clock.now, timeoutMs: 5000, notify: async () => undefined, run: (...args) => {
      const input = args[2];
      if (input.kind === 'event') invocations.push({ id: input.deliveryId, attempt: input.attempt });
      return runPluginHandler(...args);
    }, ...extra });
    t.after(() => worker.stop());
    return worker;
  };
  const append = (repo: string, n: number) => appendRepositoryEvent(s.database, { repository: repo, domain: 'pull_request', type: 'merged', entityId: n, prNumber: n, payload: {} }, { publish: false });
  const activity = () => listPluginActivity(s.database, 'slack');
  const retrying = async () => {
    await append('acme/api', 12);
    s.answerWith({ status: 429, headers: { 'retry-after': '2' }, body: 'rate_limited' });
    const worker = dispatcher();
    await drain(worker);
    const [prior] = (await activity()).deliveries;
    assert.equal(prior.status, 'retrying');
    assert.deepEqual(s.sent.map(request => request.url), [SLACK_URL_2]);
    await worker.stop();
    clock.now = prior.nextAttemptAt!;
    s.answerWith({ status: 200, body: 'ok' });
    return prior;
  };
  return { s, alternate, initialId, alternateId, route, dispatcher, invocations, activity, append, retrying };
}

for (const change of ['different named route', 'Default', 'Slack app mode', 'mute', 'unchanged'] as const) test(`a new dispatcher preserves named retry identity after ${change}`, { timeout: 10000 }, async t => {
  const fixture = await namedDispatcherFixture(t);
  const { s, initialId, alternateId, route, invocations, dispatcher, activity } = fixture;
  const prior = await fixture.retrying();
  const [stored] = await s.database('plugin_deliveries').where({ delivery_id: prior.deliveryId }).select('chat_destination_id');
  assert.equal(stored.chat_destination_id, initialId);
  if (change === 'different named route') await route(alternateId);
  if (change === 'Default') await route('default-webhook');
  if (change === 'Slack app mode') await route(initialId, 'app');
  if (change === 'mute') await route('none');
  const worker = dispatcher();
  await drain(worker);
  const [after] = (await activity()).deliveries;
  assert.equal(after.deliveryId, prior.deliveryId);
  assert.equal(after.status, change === 'unchanged' ? 'succeeded' : 'skipped');
  assert.equal(invocations.length, change === 'unchanged' ? 2 : 1, 'a superseded route must not reach the handler, including Slack app');
  assert.deepEqual(s.sent.map(request => request.url), change === 'unchanged' ? [SLACK_URL_2, SLACK_URL_2] : [SLACK_URL_2]);
  if (change === 'different named route') {
    assert.equal((await activity()).health.consecutiveFailures, 1, 'reassignment did not erase the rate limit');
    await fixture.append('acme/api', 13);
    await drain(worker);
    assert.deepEqual(s.sent.map(request => request.url), [SLACK_URL_2, fixture.alternate], 'a new event uses current routing');
    assert.equal((await activity()).health.consecutiveFailures, 0, 'a successful transport clears the streak');
  }
});

test('removing a mapped destination skips events without pausing healthy unrelated routing', { timeout: 10000 }, async t => {
  const fixture = await namedDispatcherFixture(t);
  const { s, initialId, dispatcher, activity, append } = fixture;
  const priorHealth = { consecutive_failures: 9, degraded_at: 1, last_error: 'Earlier real failures', last_error_at: 2 };
  await s.database('plugin_dispatch').where({ plugin_id: 'slack' }).update(priorHealth);
  await changeChatWebhookDestination(s.store, '1', 'slack', { type: 'remove', id: initialId });
  await append('acme/api', 14);
  const worker = dispatcher();
  await drain(worker);
  const before = await activity();
  assert.equal(before.deliveries[0].status, 'skipped');
  assert.equal(before.health.state, 'degraded');
  assert.deepEqual(await s.database('plugin_dispatch').where({ plugin_id: 'slack' }).first(Object.keys(priorHealth)), priorHealth, 'deletion is neutral to existing health');
  assert.equal(s.sent.length, 0);
  assert.deepEqual((await s.store.get('1', 'slack')).installation?.settings.repositoryDestinations, { 'acme/api': initialId });
  await append('acme/other', 15);
  await drain(worker);
  assert.deepEqual(s.sent.map(request => request.url), [SLACK_URL]);
  const after = await activity();
  assert.equal(after.health.state, 'healthy');
  assert.equal(after.health.consecutiveFailures, 0);
});

test('a lost dispatcher leaves its named route bound before the first transport, including across migration down/up', { timeout: 10000 }, async t => {
  const fixture = await namedDispatcherFixture(t);
  const { s, initialId, alternateId, route, dispatcher, activity, append, invocations } = fixture;
  await append('acme/api', 16);
  const first = dispatcher({ transport: async request => {
    const row = await s.database('plugin_deliveries').where({ plugin_id: 'slack' }).first('chat_destination_id', 'status');
    assert.deepEqual(row, { chat_destination_id: initialId, status: 'running' });
    await s.database('plugin_dispatch').where({ plugin_id: 'slack' }).update({ lease_owner: 'fixture-writer-lost', lease_expires_at: 0 });
    return s.options.transport(request);
  } });
  assert.equal((await first.pass()).attempts, 1);
  const [unacknowledged] = (await activity()).deliveries;
  assert.equal(unacknowledged.status, 'running');
  assert.deepEqual(s.sent.map(request => request.url), [SLACK_URL_2]);
  await first.stop();
  const migration = await import('../src/db/migrations/20261220010000_bind_named_chat_delivery_destination.js');
  await migration.down();
  await migration.up(s.database);
  await route(alternateId);
  const second = dispatcher();
  await drain(second);
  const [after] = (await activity()).deliveries;
  assert.equal(after.status, 'skipped');
  assert.equal(after.deliveryId, unacknowledged.deliveryId);
  assert.equal(invocations.length, 1);
  assert.deepEqual(s.sent.map(request => request.url), [SLACK_URL_2]);
});

test('the per-chat limit admits past 25; shrinking retains a mapped URL without sending to Default or other destinations', async t => {
  const s = await setup(t);
  const cap = async (value: number) => {
    await s.database('system_configs').insert({ key: 'settings', value: JSON.stringify({ plugin_chat_destination_limit: value }) }).onConflict('key').merge();
  };
  await cap(26);
  await s.store.install('1', 'slack');
  await s.store.setConnection('1', 'slack', 'default-webhook', SLACK_URL);
  const add = (i: number) => changeChatWebhookDestination(s.store, '1', 'slack', { type: 'create', input: { name: 'Team ' + i, url: SLACK_URL_2 } });
  for (let i = 1; i <= 25; i++) await add(i);
  const last = (await add(26)).chatWebhookDestinations!.destinations.find(d => d.name === 'Team 26')!;
  await cap(1);
  await assert.rejects(add(27), refused(409, /up to 1 /));
  assert.equal((await s.store.get('1', 'slack')).chatWebhookDestinations?.limit, 1);
  await s.store.updateSettings('1', 'slack', { repositoryDestinations: { 'acme/routed': last.id } });
  await s.store.setEnabled('1', 'slack', true);
  const delivered = await runPluginHandler('slack', 'notify', merged(8, 'acme/routed'), s.options);
  assert.equal(delivered.outcome, 'succeeded', delivered.error ?? '');
  assert.deepEqual(s.sent.map(request => request.url), [SLACK_URL_2]);
  const after = await changeChatWebhookDestination(s.store, '1', 'slack', { type: 'remove', id: last.id });
  assert.equal(after.chatWebhookDestinations?.destinations.length, 25);
});
