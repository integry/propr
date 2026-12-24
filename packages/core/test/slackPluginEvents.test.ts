import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { IncomingHttpHeaders } from 'node:http';
import { PLUGINS_ROOT, loadPluginHandlers } from '../../plugins/src/index.js';
import { pluginHandlerFixture } from './helpers/pluginHandlerFixture.js';
import { pluginWebhookEndpoints, verifyPluginWebhook } from '../src/plugins/pluginWebhooks.js';
import { PluginWebhookRunner } from '../src/plugins/pluginWebhookRunner.js';
import { PluginWebhookReceiver } from '../src/plugins/pluginWebhookReceiver.js';
import { pluginStateStore } from '../src/plugins/pluginStateStore.js';
import { listPluginActivity } from '../src/plugins/pluginDeliveries.js';
import type { PluginHttpTransport, PluginHttpTransportRequest } from '../src/plugins/pluginHttp.js';

/**
 * The official Slack plugin's Events API webhook through ProPR's real
 * receiver: the `slack-v0` signature and timestamp check against the signed
 * fixtures of packages/plugins/slack/fixtures/events.json, the URL
 * verification challenge, and a verified mention running the handler with a
 * real `ctx` (the bot token injected for slack.com only, the issue created
 * through the ProPR backend).
 */

interface SignedRequest { timestamp: string; signature: string; body: string; retryHeaders?: Record<string, string> }
const EVENTS = JSON.parse(readFileSync(path.join(PLUGINS_ROOT, 'slack', 'fixtures', 'events.json'), 'utf8')) as { signingSecret: string; receivedAt: number; requests: Record<string, SignedRequest> };
const BOT_TOKEN = 'xoxb-1111-2222-SENTINELbottoken';
const headers = (request: SignedRequest, extra: IncomingHttpHeaders = {}): IncomingHttpHeaders => ({
  'content-type': 'application/json', 'x-slack-request-timestamp': request.timestamp, 'x-slack-signature': request.signature, ...request.retryHeaders, ...extra,
});

function slackTransport() {
  const requests: PluginHttpTransportRequest[] = [];
  let posts = 0;
  const transport: PluginHttpTransport = async request => {
    requests.push(request);
    const method = request.url.pathname.replace('/api/', '');
    const json = method === 'chat.postMessage' ? { ok: true, channel: 'C0APICHAN', ts: `1763302400.00${1000 + (posts += 1)}` }
      : method === 'chat.getPermalink' ? { ok: true, channel: 'C0APICHAN', permalink: 'https://acme.slack.com/archives/C0APICHAN/p1763301599000100' }
        : { ok: false, error: 'unknown_method' };
    return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(json)) };
  };
  return { transport, requests };
}

async function setup(t: TestContext, mentionsOnly = false) {
  const f = await pluginHandlerFixture(t, { pluginId: 'slack', official: true, repositories: null, enabled: false });
  await f.store.setConnection('1', 'slack', 'signing-secret', EVENTS.signingSecret);
  await f.store.setConnection('1', 'slack', 'bot-token', BOT_TOKEN);
  await f.store.updateSettings('1', 'slack', { mode: mentionsOnly ? 'incoming-webhook' : 'app', events: mentionsOnly ? [] : ['pull_request.opened', 'pull_request.merged'], repositoryChannels: { 'owner/allowed': 'C0APICHAN' }, allowedUsers: ['U0ALLOWED'], triggerLabel: 'AI' });
  await f.store.setEnabled('1', 'slack', true);
  const slack = slackTransport();
  const clock = { now: EVENTS.receivedAt };
  const handlers = (id: string) => loadPluginHandlers(id, { includeDevelopment: false });
  const options = { ...f.options, handlers, transport: slack.transport, lookup: async (host: string) => (host === 'slack.com' ? [{ address: '52.0.0.1', family: 4 }] : Promise.reject(new Error('ENOTFOUND'))) };
  const runner = new PluginWebhookRunner({ ...options, now: () => clock.now, timeoutMs: 5_000, retryDelaysMs: [5, 5], persistRetryMs: [5] });
  t.after(() => runner.stop());
  const receiver = new PluginWebhookReceiver({ database: f.database, runner, catalog: f.options.catalog, handlers, environment: f.options.environment, now: () => clock.now });
  const { webhooks } = await pluginWebhookEndpoints(f.database, 'slack', { manifest: f.manifest, origin: 'https://propr.example.com' });
  assert.deepEqual(webhooks.map(w => [w.name, w.scheme]), [['events', 'slack-v0']]);
  const key = webhooks[0].path.split('/')[3];
  const send = (body: string, h: IncomingHttpHeaders) => receiver.receive({ key, name: 'events', headers: h, body: Buffer.from(body) });
  return { f, slack, clock, runner, send };
}

test('the Slack manifest\'s slack-v0 verification accepts the signed fixtures and refuses a tampered body, a wrong secret or a stale timestamp', async t => {
  const { f } = await setup(t);
  const { verification } = f.manifest.contributes.webhooks[0];
  assert.deepEqual(verification, { scheme: 'slack-v0', connection: 'signing-secret' });
  const now = EVENTS.receivedAt;
  for (const [name, request] of Object.entries(EVENTS.requests)) {
    const verify = (body: string, h: IncomingHttpHeaders, secret = EVENTS.signingSecret, at = now) => verifyPluginWebhook({ verification, secret, headers: h, body: Buffer.from(body), now: at });
    assert.deepEqual(verify(request.body, headers(request)), { ok: true }, name);
    assert.deepEqual(verify(`${request.body} `, headers(request)), { ok: false, reason: 'bad_signature' }, `${name}: tampered`);
    assert.deepEqual(verify(request.body, headers(request), 'another secret'), { ok: false, reason: 'bad_signature' }, `${name}: wrong secret`);
    assert.deepEqual(verify(request.body, headers(request), EVENTS.signingSecret, now + 301_000), { ok: false, reason: 'stale_timestamp' }, `${name}: stale`);
    assert.deepEqual(verify(request.body, { 'x-slack-signature': request.signature }), { ok: false, reason: 'missing_signature' }, `${name}: no timestamp`);
  }
});

test('the receiver answers the URL verification challenge, refuses unsigned or stale requests, and a verified mention creates one issue and replies in its thread with outbound delivery off', async t => {
  const s = await setup(t, true);
  const challenge = EVENTS.requests.urlVerification;
  assert.deepEqual(await s.send(challenge.body, headers(challenge)), { status: 200, contentType: 'text/plain', body: '3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P' });
  const forged = await s.send(challenge.body, headers(challenge, { 'x-slack-signature': `v0=${'0'.repeat(64)}` }));
  assert.equal(forged.status, 401, 'an unsigned challenge is not answered');
  s.clock.now += 6 * 60_000;
  assert.equal((await s.send(challenge.body, headers(challenge))).status, 401, 'a stale timestamp is refused');
  s.clock.now = EVENTS.receivedAt;

  const mention = EVENTS.requests.mention;
  const accepted = await s.send(mention.body, headers(mention));
  assert.equal(accepted.status, 202);
  await s.runner.idle();
  // Slack retries the event (it timed out waiting): a new delivery, the same message.
  const retry = EVENTS.requests.mentionRetry;
  assert.equal((await s.send(retry.body, headers(retry))).status, 202);
  await s.runner.idle();

  const issues = s.f.calls.filter(c => c.operation === 'createIssue');
  assert.equal(issues.length, 1, 'one issue for the event and its retry');
  const [repository, issue] = issues[0].args as [string, { title: string; body: string; labels: string[] }];
  assert.equal(repository, 'owner/allowed');
  assert.equal(issue.title, 'Fix the redirect after login');
  assert.deepEqual(issue.labels, ['AI']);
  assert.match(issue.body, /^Requested in Slack by mentioning the ProPR bot/);
  assert.match(issue.body, /<!-- propr-plugin:slack -->$/, 'attributed to the plugin');

  const posts = s.slack.requests.filter(r => r.url.pathname === '/api/chat.postMessage');
  assert.equal(posts.length, 1, 'one reply');
  const reply = JSON.parse(posts[0].body!.toString()) as { channel: string; thread_ts: string; text: string };
  assert.deepEqual([reply.channel, reply.thread_ts], ['C0APICHAN', '1763301599.000100']);
  assert.match(reply.text, /owner\/allowed#11/);
  for (const request of s.slack.requests) {
    assert.equal(request.url.hostname, 'slack.com');
    assert.equal(request.headers.authorization, `Bearer ${BOT_TOKEN}`, 'the bot token is injected by ProPR');
  }
  const deliveries = (await listPluginActivity(s.f.database, 'slack')).deliveries;
  assert.deepEqual(deliveries.map(d => [d.kind, d.status, d.handler]), [['webhook', 'succeeded', 'onSlackEvent'], ['webhook', 'succeeded', 'onSlackEvent']]);
  assert.equal(JSON.stringify(deliveries).includes(BOT_TOKEN), false);
  assert.equal(JSON.stringify(deliveries).includes('Users land on'), false, 'the request text is not in Activity');
});


/** Sign a fresh event with the local synthetic fixture secret; no live Slack calls. */
function signedMention(text: string, index: number, user = 'U0ALLOWED', inThread = false): SignedRequest {
  const request = EVENTS.requests[inThread ? 'mentionInThread' : 'mention'];
  const envelope = JSON.parse(request.body);
  envelope.event_id = `EvTEST${index}`;
  envelope.event.user = user;
  envelope.event.ts = `1763301599.${String(200 + index).padStart(6, '0')}`;
  envelope.event.text = envelope.event.text.replace(/>.*$/s, '> ' + text);
  const body = JSON.stringify(envelope);
  return { timestamp: request.timestamp, body, signature: 'v0=' + createHmac('sha256', EVENTS.signingSecret).update(`v0:${request.timestamp}:${body}`).digest('hex') };
}

test('signed top-level prose beginning with a CLI-family word creates exactly one issue per message', async t => {
  const s = await setup(t);
  const requests = ['Deploy script fails', 'Status badge wrong', 'Cancel button does nothing', 'PR review fails', 'Task status button is wrong', 'Runner configuration disappears', 'Help with the onboarding flow', 'ProPR integration fails',
    'Status\nBadge shows stale values.', 'Help\nThe onboarding flow fails on submit.', 'propr integration fails', 'propr task status button is wrong', 'propr help with onboarding', 'propr status\nBadge is wrong.', 'propr - integration fails', 'propr task list UI needs pagination', 'propr repo status badge is wrong', 'propr goal create button is broken', 'propr task list UI breaks --json'];
  for (const [index, request] of requests.entries()) {
    const event = signedMention(request, index);
    for (let retry = 0; retry < 2; retry++) {
      assert.equal((await s.send(event.body, headers(event))).status, 202);
      await s.runner.idle();
    }
  }
  assert.deepEqual(s.f.calls.map(c => [c.operation, (c.args[1] as { title: string }).title]), requests.map(request => ['createIssue', request.split('\n')[0]]));
  for (const [index, request] of requests.entries()) {
    const body = (s.f.calls[index].args[1] as { body: string }).body;
    assert.ok(body.includes(request.split('\n').map(line => '> ' + line).join('\n')), 'the complete work request is retained in the issue');
  }
  const posts = s.slack.requests.filter(r => r.url.pathname === '/api/chat.postMessage');
  assert.equal(posts.length, requests.length, 'only one issue link per signed message including its retry');
  assert.ok(posts.every(p => JSON.parse(p.body!.toString()).text.includes('Created issue')));
});

test('signed top-level explicit commands and unauthorized prose start no work; linked threads stay fail closed', async t => {
  const s = await setup(t);
  await s.f.store.updateSettings('1', 'slack', { mode: 'app', repositoryChannels: { 'owner/allowed': 'C0APICHAN' }, allowedUsers: ['U0ALLOWED'], repositoryStatusUsers: { 'owner/allowed': 'U0ALLOWED' }, repositoryFollowupUsers: { 'owner/allowed': 'U0ALLOWED' } });
  await pluginStateStore(s.f.database, 'slack').set('thread:owner/allowed!11', { c: 'C0APICHAN', t: '1763301500.000050', at: EVENTS.receivedAt });
  const commands = ['/deploy production', '/unknown', 'propr-cli task delete 12', 'propr task delete 12', 'propr --help', 'propr status', 'propr repo list', 'propr help task', 'propr plugin list', 'propr plan list', 'propr todo list', 'propr help plugin', 'propr logout', 'propr task delete', 'propr goal create "Improve dashboard"', 'propr task followup 12 "Add tests"', 'propr repo status owner/repo', 'propr task list --json', 'propr -p owner/repo task list', 'propr help runner status', 'help', '?', 'status?', 'status\nupdate', 'what is the status?', 'any updates?'];
  for (const [index, input] of commands.entries()) {
    const event = signedMention(input, index);
    assert.equal((await s.send(event.body, headers(event))).status, 202);
    await s.runner.idle();
  }
  const unauthorized = signedMention('Deploy script fails', 50, 'U0STRANGER');
  assert.equal((await s.send(unauthorized.body, headers(unauthorized))).status, 202);
  await s.runner.idle();
  const thread = signedMention('task delete 12', 51, 'U0ALLOWED', true);
  assert.equal((await s.send(thread.body, headers(thread))).status, 202);
  await s.runner.idle();
  assert.deepEqual(s.f.calls, [], 'no issue or linked-task mutation/read from these messages');
  const posts = s.slack.requests.filter(r => r.url.pathname === '/api/chat.postMessage');
  assert.equal(posts.length, commands.length + 2, 'each signed command/prose refusal receives a reply');
  assert.match(JSON.parse(posts.at(-2)!.body!.toString()).text, /allow-list/);
  assert.match(JSON.parse(posts.at(-1)!.body!.toString()).text, /Unsupported ProPR command/);
});

test('a signed Slack thread mention adds instructions only with a grant on its mapped repository', async t => {
  const s = await setup(t);
  const state = pluginStateStore(s.f.database, 'slack');
  await state.set('thread:owner/allowed!11', { c: 'C0APICHAN', t: '1763301500.000050', at: EVENTS.receivedAt });
  const mention = EVENTS.requests.mentionInThread;
  assert.equal((await s.send(mention.body, headers(mention))).status, 202);
  await s.runner.idle();
  assert.deepEqual(s.f.calls, [], 'start permission alone cannot update existing work');
  const s2 = await setup(t);
  await s2.f.store.updateSettings('1', 'slack', { mode: 'app', repositoryChannels: { 'owner/allowed': 'C0APICHAN' }, allowedUsers: [], repositoryFollowupUsers: { 'owner/allowed': 'U0ALLOWED' } });
  await pluginStateStore(s2.f.database, 'slack').set('thread:owner/allowed!11', { c: 'C0APICHAN', t: '1763301500.000050', at: EVENTS.receivedAt });
  for (let retry = 0; retry < 2; retry++) {
    assert.equal((await s2.send(mention.body, headers(mention))).status, 202);
    await s2.runner.idle();
  }
  assert.deepEqual(s2.f.calls.map(c => c.operation), ['followUpLinkedWork']);
  assert.deepEqual((s2.f.calls[0].args[0] as { target: unknown }).target, { repository: 'owner/allowed', kind: 'issue', number: 11 });
  assert.match(JSON.stringify(s2.slack.requests.map(r => String(r.body))), /[Ff]ollow-up|[Ii]nstructions/);
});
