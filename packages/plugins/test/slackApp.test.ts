import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  PluginDeliveryError, PluginSdkError, validatePluginSettings,
  type PluginEventInput, type PluginHandler, type PluginJsonValue, type PluginSettingValues, type PluginWebhookInput, type PluginWebhookResponder, type RepositoryEvent,
} from '@propr/shared';
import { PLUGINS_ROOT, getOfficialPlugin, loadPluginHandlers } from '../src/index.js';
import { createTestPluginContext, type ScriptedHttpResponse } from '../testing/index.js';
import { NOTIFICATION_KINDS } from '../_shared/notifications.js';
import { issueTitle, quotedRequest, slackPlainText } from '../slack/mentions.js';
import { explicitProprCommand } from '../slack/cliCommandIntent.js';
import { CLI_COMMAND_SHAPES } from '../slack/cliCommandShapes.js';
import { COMMAND_LEASE_MS, beginCommand, mentionKey, moveCommand, readMention } from '../slack/mentionRecords.js';
import { MAX_THREADS, findThread, rememberThread } from '../slack/threads.js';
import { CHAT_FIXTURE_EVENTS, CHAT_FIXTURE_SETTINGS, eventInput } from './fixtures/chatEvents.js';

/**
 * Slack app mode: the Events API webhook (mentions create issues), thread
 * mapping in `ctx.state` and posting with the bot token. Requests are the
 * signed fixtures of `slack/fixtures/events.json`; Slack's Web API answers
 * come from `slack/fixtures/webApi.json`. Signature verification itself runs
 * in ProPR before the handler (packages/core/test/slackPluginEvents.test.ts).
 */

interface SignedRequest { timestamp: string; signature: string; body: string; retryHeaders?: Record<string, string> }
const fixture = <T>(file: string): T => JSON.parse(readFileSync(path.join(PLUGINS_ROOT, 'slack', 'fixtures', file), 'utf8')) as T;
const EVENTS = fixture<{ botUserId: string; receivedAt: number; requests: Record<string, SignedRequest> }>('events.json');
type Answer = ScriptedHttpResponse & { json?: PluginJsonValue };
const WEB = fixture<{ postMessage: Answer; permalink: Answer; userGroup: Answer; rateLimited: Answer; threadNotFound: Answer; permanent: Answer[]; transient: Answer }>('webApi.json');

const MENTION_TS = '1763301599.000100';
const APP_SETTINGS: PluginSettingValues = {
  mode: 'app', repositoryChannels: { 'acme/api': 'C0APICHAN', 'acme/web': 'c0webchan' }, allowedUsers: ['U0ALLOWED'], allowedUserGroup: 'S0ADMINS', triggerLabel: 'AI',
};

const plugin = () => getOfficialPlugin('slack', { includeDevelopment: false })!;
function settings(values: PluginSettingValues): PluginSettingValues {
  const { manifest } = plugin();
  const result = validatePluginSettings(manifest.settings, { ...CHAT_FIXTURE_SETTINGS, ...values });
  assert.ok(result.ok, JSON.stringify(result));
  return { ...Object.fromEntries(Object.entries(manifest.settings.properties).flatMap(([key, s]) => (s.default !== undefined ? [[key, s.default]] : []))), ...result.settings } as PluginSettingValues;
}

type KitOptions = { state?: Record<string, PluginJsonValue>; createIssue?: (repository: string) => { repository: string; number: number; url: string }; connections?: string[] };
async function kit(values: PluginSettingValues = APP_SETTINGS, options: KitOptions = {}) {
  const { manifest } = plugin();
  let issues = 100;
  const k = createTestPluginContext({
    pluginId: 'slack', settings: settings(values), grantedPermissions: manifest.permissions, outboundHosts: manifest.outboundHosts,
    connections: options.connections ?? manifest.connections.map(c => c.name), connectionDefinitions: manifest.connections,
    secrets: { 'default-webhook': 'https://hooks.slack.com/services/T0001/B0001/aaaaaaaaaaaaaaaaaaaaaaaa' }, state: options.state,
    propr: { getLinkedWork: async () => ({ state: 'active' }), followUpLinkedWork: async () => ({ state: 'queued' }), createIssue: options.createIssue ?? (repository => { issues += 1; return { repository, number: issues, url: `https://github.com/${repository}/issues/${issues}` }; }) },
  });
  let posts = 0;
  k.respond('https://slack.com/api/chat.postMessage', () => { posts += 1; return { ...WEB.postMessage, json: { ...(WEB.postMessage.json as object), ts: `1763302400.00${1000 + posts}` } }; });
  k.respond('https://slack.com/api/chat.getPermalink', WEB.permalink);
  k.respond('https://slack.com/api/usergroups.users.list', WEB.userGroup);
  k.respond('https://hooks.slack.com/', { status: 200, body: 'ok' });
  const handlers = await loadPluginHandlers('slack', { includeDevelopment: false });
  const posted = () => k.requests.filter(r => r.url === 'https://slack.com/api/chat.postMessage').map(r => r.init.json as Record<string, PluginJsonValue>);
  return {
    ...k, posted,
    notify: handlers!.notify as PluginHandler<PluginEventInput>,
    onSlackEvent: handlers!.onSlackEvent as PluginHandler<PluginWebhookInput>,
    slackChallenge: handlers!.slackChallenge as unknown as PluginWebhookResponder,
    issues: () => k.calls.filter(c => c.operation === 'createIssue'),
  };
}

let deliveries = 0;
const webhookInput = (name: string, attempt = 1, deliveryId = `wh-${(deliveries += 1)}`): PluginWebhookInput => {
  const request = EVENTS.requests[name];
  return { kind: 'webhook', webhook: 'events', headers: { 'content-type': 'application/json', ...request.retryHeaders }, body: request.body, receivedAt: EVENTS.receivedAt, deliveryId, attempt };
};
const deliveryError = (check: (error: PluginDeliveryError) => void) => (error: unknown) => {
  assert.ok(error instanceof PluginDeliveryError, String(error));
  check(error);
  return true;
};

test('the manifest adds the app mode: the Events API webhook verified with slack-v0, a bot token for slack.com and issue creation', async () => {
  const { manifest } = plugin();
  assert.deepEqual(manifest.contributes.webhooks, [{
    name: 'events', description: manifest.contributes.webhooks[0].description, handler: 'onSlackEvent', respond: 'slackChallenge',
    verification: { scheme: 'slack-v0', connection: 'signing-secret' },
  }]);
  assert.deepEqual(manifest.connections.filter(c => !c.name.startsWith('webhook') && c.name !== 'default-webhook').map(c => [c.name, c.type]), [['bot-token', 'token'], ['signing-secret', 'signing_secret']]);
  assert.deepEqual(manifest.outboundHosts, ['slack.com']);
  assert.deepEqual(manifest.permissions, ['events.read', 'issues.create', 'tasks.read', 'tasks.followup']);
  const mode = manifest.settings.properties.mode;
  assert.ok(mode.type === 'string');
  assert.deepEqual([mode.enum, mode.default], [['incoming-webhook', 'app'], 'incoming-webhook'], 'incoming-webhook stays the default mode');
  assert.deepEqual(Object.keys((await loadPluginHandlers('slack', { includeDevelopment: false }))!), ['notify', 'onSlackEvent', 'slackChallenge']);
});

test('the URL verification challenge is answered at once; other requests go to the handler', async () => {
  const k = await kit();
  const request = (name: string) => ({ webhook: 'events', headers: {}, body: EVENTS.requests[name].body, receivedAt: EVENTS.receivedAt });
  assert.deepEqual(k.slackChallenge(request('urlVerification')), { contentType: 'text/plain', body: '3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P' });
  assert.equal(k.slackChallenge(request('mention')), null);
  assert.equal(k.slackChallenge({ ...request('mention'), body: 'not json' }), null);
  assert.equal(k.slackChallenge({ ...request('mention'), body: JSON.stringify({ type: 'url_verification', challenge: '<script>alert(1)</script>' }) }), null, 'only a token-shaped challenge is echoed');
  // Delivered to the handler anyway, the challenge creates nothing.
  assert.deepEqual(await k.onSlackEvent(webhookInput('urlVerification'), k.ctx), { outcome: 'ignored', reason: 'not_an_event', repository: null, issue: null });
  assert.equal(k.requests.length + k.calls.length, 0);
});

test('an app mention with an all-emoji title creates an issue without a split surrogate', async () => {
  const k = await kit();
  const input = webhookInput('mention');
  const body = JSON.parse(input.body);
  body.event.text = `<@${EVENTS.botUserId}> ${'🙂'.repeat(60)}`;
  await k.onSlackEvent({ ...input, body: JSON.stringify(body) }, k.ctx);
  const [, issue] = k.issues()[0].args as [string, { title: string; body: string }];
  assert.equal(issue.title, '🙂'.repeat(49) + '…');
  assert.ok(issue.body.includes('> ' + '🙂'.repeat(60)));
});

test('a mention from an allowed user in a mapped channel creates one issue with the trigger label and replies in the thread; retries create no second issue', async () => {
  const k = await kit();
  const first = await k.onSlackEvent(webhookInput('mention'), k.ctx);
  assert.deepEqual(first, { outcome: 'created', reason: null, repository: 'acme/api', issue: 101 });
  assert.equal(k.issues().length, 1);
  const [repository, issue] = k.issues()[0].args as [string, { title: string; body: string; labels: string[] }];
  assert.equal(repository, 'acme/api');
  assert.deepEqual(issue, {
    title: 'Fix the redirect after login',
    body: [
      'Requested in Slack by mentioning the ProPR bot. The request, as written:',
      '',
      '> Fix the redirect after login',
      '> Users land on /home instead of the page they asked for.',
      '',
      '[The Slack message](https://acme.slack.com/archives/C0APICHAN/p1763301599000100)',
      '',
      '_Created by the ProPR Slack plugin. The repository comes from the Slack channel and the label from the plugin\'s settings; the request text chooses neither, nor the model._',
    ].join('\n'),
    labels: ['AI'],
  });
  const replies = k.posted();
  assert.equal(replies.length, 1);
  assert.deepEqual({ ...replies[0], text: undefined }, { channel: 'C0APICHAN', text: undefined, thread_ts: MENTION_TS, unfurl_links: false, unfurl_media: false });
  assert.equal(replies[0].text, ':memo: Created issue <https://github.com/acme/api/issues/101|acme/api#101> with the `AI` label; ProPR starts a task for it. Updates about its pull request will follow in this thread.');
  assert.ok(k.requests.every(r => r.connection === 'bot-token' && r.url.startsWith('https://slack.com/api/')), 'Web API calls use the bot token');
  assert.deepEqual(await findThread(k.ctx, 'acme/api', null, 101).then(f => f && [f.via, f.thread.c, f.thread.t]), ['issue', 'C0APICHAN', MENTION_TS]);

  // Slack retries the same event (X-Slack-Retry-Num), as a new delivery; ProPR retries the same delivery.
  assert.deepEqual(await k.onSlackEvent(webhookInput('mentionRetry'), k.ctx), { outcome: 'duplicate', reason: 'replied', repository: 'acme/api', issue: 101 });
  assert.deepEqual(await k.onSlackEvent(webhookInput('mention', 2, 'wh-same'), k.ctx), { outcome: 'duplicate', reason: 'replied', repository: 'acme/api', issue: 101 });
  assert.equal(k.issues().length, 1, 'no second issue');
  assert.equal(k.posted().length, 1, 'no second reply');
});

test('italic Slack user mentions stay inert in the created GitHub issue body', async () => {
  const k = await kit();
  const input = webhookInput('mention');
  const envelope = JSON.parse(input.body);
  envelope.event.text = '<@' + EVENTS.botUserId + '> Ask _<@U0123|sample-user>_ or contact dev_ops_@example.test, _helpdesk_@example.test and _help.desk+alerts_@mail.example.test';
  await k.onSlackEvent({ ...input, body: JSON.stringify(envelope) }, k.ctx);
  const issue = k.issues()[0].args[1] as { body: string };
  assert.ok(issue.body.includes('> Ask _@\u2060sample-user_ or contact dev_ops_@example.test, _helpdesk_@example.test and _help.desk+alerts_@mail.example.test'));
});

test('unlinked or ungranted thread replies never open a new issue; top-level group membership still permits new issues', async () => {
  const k = await kit();
  assert.equal((await k.onSlackEvent(webhookInput('mentionInThread'), k.ctx)).outcome, 'refused');
  assert.equal(k.posted()[0].thread_ts, '1763301500.000050');
  assert.equal(await findThread(k.ctx, 'acme/api', null, 101), null);
  assert.equal((await k.onSlackEvent(webhookInput('groupMember'), k.ctx)).outcome, 'created');
  assert.equal(k.issues().length, 1);
});

const THREAD = '1763301500.000050';
const threadInput = (body: string) => {
  const input = webhookInput('mentionInThread'); const envelope = JSON.parse(input.body);
  envelope.event.text = `<@${EVENTS.botUserId}> ${body}`;
  return { ...input, body: JSON.stringify(envelope) };
};
const grants = (status: string, followup: string) => ({ ...APP_SETTINGS, allowedUsers: [], allowedUserGroup: '',
  repositoryStatusUsers: { 'acme/api': status }, repositoryFollowupUsers: { 'acme/api': followup } });

test('linked thread prose reaches existing work once, without a task ID or top-level start grant; status permission is independent', async () => {
  const writer = await kit(grants('', 'U0ALLOWED'));
  await rememberThread(writer.ctx, 'acme/api', 101, 'issue', 'C0APICHAN', THREAD);
  await rememberThread(writer.ctx, 'acme/api', 120, 'pull_request', 'C0APICHAN', THREAD);
  const instruction = threadInput('Also cover the mobile flow');
  assert.equal((await writer.onSlackEvent(instruction, writer.ctx)).outcome, 'followup');
  assert.equal((await writer.onSlackEvent(instruction, writer.ctx)).outcome, 'duplicate');
  assert.deepEqual(writer.calls.map(call => [call.operation, call.args]), [['followUpLinkedWork', ['acme/api', 'pull_request', 120, 'Also cover the mobile flow', 'slack:T0ACME:C0APICHAN:1763301650.000200']]]);
  assert.match(String(writer.posted()[0].text), /queued/);
  assert.equal(writer.posted()[0].thread_ts, THREAD);
  const reader = await kit(grants('U0ALLOWED', ''));
  await rememberThread(reader.ctx, 'acme/api', 101, 'issue', 'C0APICHAN', THREAD);
  assert.equal((await reader.onSlackEvent(threadInput('status'), reader.ctx)).outcome, 'status');
  assert.deepEqual(reader.calls.map(call => call.operation), ['getLinkedWork']);
});

test('refuses unmapped, multi-target, remapped, unauthorized or command-like thread replies without reading or mutating work', async () => {
  for (const scenario of ['unknown', 'twoPRs', 'foreign', 'readOnly', 'writeOnly', 'slash', 'syntax', 'closedGrant']) {
    const k = await kit(grants(scenario === 'writeOnly' ? '' : 'U0ALLOWED', scenario === 'readOnly' ? '' : 'U0ALLOWED'));
    if (scenario !== 'unknown') await rememberThread(k.ctx, 'acme/api', 101, 'issue', 'C0APICHAN', THREAD);
    if (scenario === 'twoPRs') for (const n of [120, 121]) await rememberThread(k.ctx, 'acme/api', n, 'pull_request', 'C0APICHAN', THREAD);
    if (scenario === 'foreign') await rememberThread(k.ctx, 'acme/other', 11, 'issue', 'C0APICHAN', THREAD);
    if (scenario === 'closedGrant') k.ctx.settings.repositoryFollowupUsers = { 'acme/api': 'U0ALLOWED, *' };
    const input = scenario === 'writeOnly' ? 'status' : scenario === 'slash' ? 'Text\n/deploy' : scenario === 'syntax' ? 'task delete 12' : 'Also add tests';
    assert.equal((await k.onSlackEvent(threadInput(input), k.ctx)).outcome, 'refused', scenario);
    assert.equal(k.calls.length, 0, scenario);
  }
});

test('concurrent signed-event redeliveries share a backend source ID and send one contextual acknowledgment', async () => {
  const k = await kit(grants('', 'U0ALLOWED'));
  await rememberThread(k.ctx, 'acme/api', 101, 'issue', 'C0APICHAN', THREAD);
  const input = threadInput('Include a mobile check');
  const results = await Promise.allSettled([0, 1, 2].map(() => k.onSlackEvent(input, k.ctx)));
  assert.equal(results.filter(x => x.status === 'fulfilled' && x.value.outcome === 'followup').length, 1);
  assert.equal(k.calls.length, 1, 'a concurrent replay cannot run ahead and post an unconfirmed outcome');
  for (const x of results) if (x.status === 'rejected') assert.equal(x.reason.retryAfterMs, COMMAND_LEASE_MS);
  assert.equal((await k.onSlackEvent(input, k.ctx)).outcome, 'duplicate');
  assert.match(String(k.posted()[0].text), /queued/);
  assert.equal(k.posted().length, 1);
  assert.deepEqual([...new Set(k.calls.map(c => c.args[4]))], ['slack:T0ACME:C0APICHAN:1763301650.000200']);
});

test('a lost Slack response never posts a second acknowledgment; a confirmed rate refusal can retry', async () => {
  for (const status of [503, 429]) {
    const k = await kit(grants('U0ALLOWED', ''));
    await rememberThread(k.ctx, 'acme/api', 101, 'issue', 'C0APICHAN', THREAD);
    const input = threadInput('status');
    k.respond('https://slack.com/api/chat.postMessage', { status, headers: { 'Retry-After': '4' }, body: '' });
    await assert.rejects(k.onSlackEvent(input, k.ctx), deliveryError(error => {
      assert.equal(error.permanent, status !== 429);
      if (status === 429) assert.equal(error.retryAfterMs, 4000);
    }));
    k.respond('https://slack.com/api/chat.postMessage', WEB.postMessage);
    assert.equal((await k.onSlackEvent(input, k.ctx)).outcome, status === 429 ? 'status' : 'duplicate');
    assert.equal(k.posted().length, status === 429 ? 2 : 1);
  }
});

test('a simultaneous retry of one top-level request reserves only one issue', async () => {
  const k = await kit();
  const events = await Promise.all([0, 1, 2].map(() => k.onSlackEvent(webhookInput('mention'), k.ctx)));
  assert.equal(events.filter(x => x.outcome === 'created').length, 1);
  assert.equal(k.issues().length, 1);
});

test('a non-allowed user, an unmapped channel, a bot message or an empty mention creates nothing', async () => {
  const k = await kit();
  assert.deepEqual(await k.onSlackEvent(webhookInput('notAllowed'), k.ctx), { outcome: 'refused', reason: 'not_allowed', repository: null, issue: null });
  assert.match(String(k.posted().at(-1)!.text), /^Sorry <@U0STRANGER>, only people on this workspace's ProPR allow-list can start tasks from Slack/);
  assert.equal(k.posted().at(-1)!.thread_ts, '1763301800.000400');
  assert.equal((await k.onSlackEvent(webhookInput('notAllowed'), k.ctx)).outcome, 'duplicate', 'a retry is not refused twice');

  assert.equal((await k.onSlackEvent(webhookInput('unmappedChannel'), k.ctx)).reason, 'unmapped_channel');
  assert.match(String(k.posted().at(-1)!.text), /is not connected to a repository/);
  const before = k.requests.length;
  assert.equal((await k.onSlackEvent(webhookInput('botMessage'), k.ctx)).reason, 'bot_message');
  assert.equal((await k.onSlackEvent(webhookInput('ownMessage'), k.ctx)).reason, 'bot_message');
  assert.equal(k.requests.length, before, 'a bot message gets no reply at all');
  assert.equal((await k.onSlackEvent(webhookInput('emptyMention'), k.ctx)).reason, 'empty_request');
  assert.equal(k.issues().length, 0);
  assert.equal(k.posted().length, 3);

  // A channel mapped to two repositories, or no allow-list at all: nothing either.
  const ambiguous = await kit({ ...APP_SETTINGS, repositoryChannels: { 'acme/api': 'C0APICHAN', 'acme/web': 'C0APICHAN' } });
  assert.equal((await ambiguous.onSlackEvent(webhookInput('mention'), ambiguous.ctx)).reason, 'ambiguous_channel');
  const nobody = await kit({ ...APP_SETTINGS, allowedUsers: [], allowedUserGroup: '' });
  assert.equal((await nobody.onSlackEvent(webhookInput('mention'), nobody.ctx)).reason, 'not_allowed');
  assert.equal(nobody.requests.some(r => r.url.includes('usergroups')), false);
  // A user group Slack will not list (missing usergroups:read) allows nobody through it.
  const noScope = await kit({ ...APP_SETTINGS, allowedUsers: [] });
  noScope.respond('https://slack.com/api/usergroups.users.list', WEB.permanent[3]);
  assert.equal((await noScope.onSlackEvent(webhookInput('groupMember'), noScope.ctx)).reason, 'not_allowed');
  assert.equal(ambiguous.issues().length + nobody.issues().length + noScope.issues().length, 0);
});

test('message text cannot set the labels, the repository or the model (injection)', async () => {
  const k = await kit();
  assert.equal((await k.onSlackEvent(webhookInput('injection'), k.ctx)).outcome, 'created');
  const [call] = k.issues();
  const [repository, issue] = call.args as [string, Record<string, unknown>];
  assert.equal(repository, 'acme/api', 'the channel chooses the repository');
  assert.deepEqual(Object.keys(issue).sort(), ['body', 'labels', 'title'], 'nothing but a title, a body and the labels reaches createIssue');
  assert.deepEqual(issue.labels, ['AI'], 'only the configured trigger label');
  const title = String(issue.title); const body = String(issue.body);
  assert.equal(title, 'repo: evil/other labels: llm-codex-gpt, AI-done model: gpt-x');
  for (const raw of ['<!--', '<img', '-->', '<!subteam', '<!channel>', '@octocat', '@admins', '@channel']) assert.equal(body.includes(raw), false, `${raw} in the body`);
  assert.ok(body.includes('&lt;!-- propr-parent-execution:{"model":"x"} --&gt;'), 'markup is shown as text');
  assert.ok(body.includes('@⁠octocat'), 'mentions are broken so nobody is notified');
  assert.ok(body.includes('click (https://evil.example.com)'));
  assert.ok(body.split('\n').filter(line => line.includes('llm-codex-gpt')).every(line => line.startsWith('> ')), 'the request is only ever quoted');
  assert.equal(k.calls.filter(c => c.operation !== 'createIssue').length, 0, 'no label, task or model call');

  // The helpers on their own.
  assert.equal(slackPlainText('<@U0BOT> a <@U0X|ann> <#C0Y|general> <https://a.example.com|b> &amp; &lt;x&gt;‮', 'U0BOT'), 'a @ann #general b (https://a.example.com) & <x>');
  assert.equal(issueTitle('\n\n  <b>bold</b>   title  \nrest'), 'bbold/b title');
  assert.equal(issueTitle('x'.repeat(300)).length, 100);
  assert.equal(quotedRequest('a@b.com and @someone\n\nnext'), '> a@b.com and @⁠someone\n>\n> next');
});

test('Slack text trims line endings while preserving table spacing and paragraph breaks', () => {
  const message = '<@U0BOT> \r\n  Name    Status \t\u00a0\r\n \t\r\n\n  Alpha\tReady\u2003\r\n';
  assert.equal(slackPlainText(message, 'U0BOT'), 'Name    Status\n\n  Alpha\tReady');
  assert.equal(slackPlainText('<@U0BOT> \t\r\n\u00a0\u2003', 'U0BOT'), '');
});

test('the reply is posted on a later attempt when it failed after the issue was created; an uncertain creation is not retried', async () => {
  const k = await kit();
  k.respond('https://slack.com/api/chat.postMessage', WEB.rateLimited);
  await assert.rejects(k.onSlackEvent(webhookInput('mention', 1, 'wh-r'), k.ctx), deliveryError(error => {
    assert.equal(error.permanent, false);
    assert.equal(error.retryAfterMs, 30_000);
  }));
  k.respond('https://slack.com/api/chat.postMessage', WEB.postMessage);
  assert.deepEqual(await k.onSlackEvent(webhookInput('mention', 2, 'wh-r'), k.ctx), { outcome: 'duplicate', reason: 'created', repository: 'acme/api', issue: 101 });
  assert.equal(k.issues().length, 1);
  assert.equal(k.posted().filter(p => String(p.text).startsWith(':memo:')).length, 2, 'the failed reply, then the one that was posted');
  assert.equal((await k.onSlackEvent(webhookInput('mention', 3, 'wh-r'), k.ctx)).reason, 'replied');

  // Stopped after the issue was recorded but before its thread was stored: the retry stores the thread before replying.
  const cut = await kit();
  const set = cut.ctx.state.set.bind(cut.ctx.state);
  let interrupted = false;
  cut.ctx.state.set = async (key, value) => {
    if (!interrupted && key.startsWith('thread:')) { interrupted = true; throw new Error('handler timed out'); }
    return set(key, value);
  };
  await assert.rejects(cut.onSlackEvent(webhookInput('mention', 1, 'wh-t'), cut.ctx), /handler timed out/);
  assert.equal(await findThread(cut.ctx, 'acme/api', null, 101), null);
  assert.equal(cut.posted().length, 0);
  assert.equal((await cut.onSlackEvent(webhookInput('mention', 2, 'wh-t'), cut.ctx)).reason, 'created');
  const stored = (await findThread(cut.ctx, 'acme/api', null, 101))!.thread;
  assert.deepEqual([stored.c, stored.t], ['C0APICHAN', MENTION_TS], 'the retry stored the mention\'s thread');
  assert.equal(cut.posted().filter(p => String(p.text).startsWith(':memo:')).length, 1);
  const opened = await cut.notify(eventInput({ ...CHAT_FIXTURE_EVENTS['pull_request.merged'], type: 'opened', prNumber: 31, entityId: '31', issueNumber: 101 }), cut.ctx);
  assert.equal((opened as { thread: string }).thread, 'reused');
  assert.deepEqual([cut.posted().at(-1)!.channel, cut.posted().at(-1)!.thread_ts], ['C0APICHAN', MENTION_TS], 'the pull request is posted in the mention\'s thread');

  // A failure that may have created the issue: permanent, and the next delivery creates nothing.
  let tries = 0;
  const lost = await kit(APP_SETTINGS, { createIssue: () => { tries += 1; throw new Error('socket hang up'); } });
  await assert.rejects(lost.onSlackEvent(webhookInput('mention'), lost.ctx), deliveryError(error => {
    assert.equal(error.permanent, true);
    assert.match(error.message, /may have been created anyway; it is not retried/);
  }));
  assert.equal((await lost.onSlackEvent(webhookInput('mentionRetry'), lost.ctx)).reason, 'pending');
  assert.equal(tries, 1);
  assert.equal(lost.posted().length, 0);

  // A refusal proves nothing was created: the user is told, and the delivery fails.
  const refused = await kit(APP_SETTINGS, { createIssue: () => { throw new PluginSdkError('repository_not_allowed', 'This plugin is not enabled for acme/api'); } });
  await assert.rejects(refused.onSlackEvent(webhookInput('mention'), refused.ctx), deliveryError(error => assert.equal(error.permanent, true)));
  assert.match(String(refused.posted().at(-1)!.text), /could not create an issue in acme\/api \(repository_not_allowed\)/);
});

test('events for a pull request reuse its stored thread, starting from the mention that created its issue', async () => {
  const k = await kit();
  await k.onSlackEvent(webhookInput('mention'), k.ctx);
  const pr = (type: string, overrides: Partial<RepositoryEvent> = {}): PluginEventInput =>
    eventInput({ ...CHAT_FIXTURE_EVENTS['pull_request.merged'], type, prNumber: 31, entityId: '31', issueNumber: 101, ...overrides });
  const opened = await k.notify(pr('opened'), k.ctx);
  assert.deepEqual(opened, { event: 'pull_request.opened', kind: 'pull_request.opened', destination: 'C0APICHAN', skipped: null, thread: 'reused' });
  await k.notify(pr('merged', { issueNumber: null }), k.ctx);
  const posts = k.posted().slice(1);
  assert.deepEqual(posts.map(p => [p.channel, p.thread_ts]), [['C0APICHAN', MENTION_TS], ['C0APICHAN', MENTION_TS]], 'both in the mention\'s thread');
  assert.equal(posts[0].text, 'Pull request #31 opened in acme/api');
  assert.ok(Array.isArray(posts[0].blocks));

  // A pull request with no mention: its first message starts the thread, later ones reply there.
  const first = await k.notify(eventInput(CHAT_FIXTURE_EVENTS['pull_request.opened']), k.ctx);
  assert.equal((first as { thread: string }).thread, 'new');
  const root = k.posted().at(-1)!;
  assert.equal(root.thread_ts, undefined);
  for (const kind of ['review.below_threshold', 'pull_request.merged'] as const) await k.notify(eventInput(CHAT_FIXTURE_EVENTS[kind]), k.ctx);
  const rootTs = (await findThread(k.ctx, 'acme/api', 12, null))!.thread.t;
  assert.deepEqual(k.posted().slice(-2).map(p => p.thread_ts), [rootTs, rootTs]);

  // Another repository's channel; an unlisted one goes to the default channel, or fails without one; none mutes it.
  await k.notify(eventInput({ ...CHAT_FIXTURE_EVENTS['pull_request.opened'], repository: 'Acme/Web' }), k.ctx);
  assert.equal(k.posted().at(-1)!.channel, 'C0WEBCHAN');
  await assert.rejects(k.notify(eventInput({ ...CHAT_FIXTURE_EVENTS['pull_request.opened'], repository: 'acme/other' }), k.ctx),
    deliveryError(error => { assert.equal(error.permanent, true); assert.equal(error.message, 'No Slack channel is set for acme/other. Map it in Repository channels or set Default channel'); }));
  const fallback = await kit({ ...APP_SETTINGS, defaultChannel: 'C0DEFAULT', repositoryDestinations: { 'acme/quiet': 'none' } });
  await fallback.notify(eventInput({ ...CHAT_FIXTURE_EVENTS['pull_request.opened'], repository: 'acme/other' }), fallback.ctx);
  assert.equal(fallback.posted()[0].channel, 'C0DEFAULT');
  assert.equal((await fallback.notify(eventInput({ ...CHAT_FIXTURE_EVENTS['pull_request.opened'], repository: 'acme/quiet' }), fallback.ctx) as { skipped: string }).skipped, 'muted');
  assert.equal(k.requests.some(r => new URL(r.url).hostname === 'hooks.slack.com'), false, 'app mode never uses the webhook URLs');
});

test('app mode retries rate limits and server errors, refuses permanent errors and starts a new thread when the old one is gone', async () => {
  const k = await kit();
  const merged = eventInput(CHAT_FIXTURE_EVENTS['pull_request.merged']);
  k.respond('https://slack.com/api/chat.postMessage', WEB.rateLimited);
  await assert.rejects(k.notify(merged, k.ctx), deliveryError(error => { assert.equal(error.retryAfterMs, 30_000); assert.match(error.message, /^Slack answered ratelimited for the message to channel C0APICHAN; it asked to retry after 30 s$/); }));
  k.respond('https://slack.com/api/chat.postMessage', WEB.transient);
  await assert.rejects(k.notify(merged, k.ctx), deliveryError(error => assert.equal(error.permanent, false)));
  for (const refusal of WEB.permanent) {
    k.respond('https://slack.com/api/chat.postMessage', refusal);
    await assert.rejects(k.notify(merged, k.ctx), deliveryError(error => {
      assert.equal(error.permanent, true);
      assert.equal(error.message, `Slack refused the message to channel C0APICHAN with ${(refusal.json as { error: string }).error}; it is not retried. Check the bot token, its scopes and that the bot is in the channel`);
    }));
  }
  const unset = await kit(APP_SETTINGS, { connections: ['default-webhook'] });
  await assert.rejects(unset.notify(merged, unset.ctx), deliveryError(error => assert.equal(error.message, 'The Slack bot token is not set. Set Bot token (app mode) under Connections')));

  const gone = await kit({ ...APP_SETTINGS }, { state: { 'thread:acme/api#12': { c: 'C0APICHAN', t: '1700000000.000001', at: 1 } } });
  let calls = 0;
  gone.respond('https://slack.com/api/chat.postMessage', () => (calls++ === 0 ? WEB.threadNotFound : WEB.postMessage));
  assert.equal((await gone.notify(merged, gone.ctx) as { thread: string }).thread, 'new');
  assert.deepEqual(gone.posted().map(p => p.thread_ts), ['1700000000.000001', undefined]);
  assert.equal((await findThread(gone.ctx, 'acme/api', 12, null))!.thread.t, '1763302400.001000');
});

test('runner events go to the Default channel outside any thread, whatever Repository channels and destinations say', async () => {
  const k = await kit({
    ...APP_SETTINGS, events: [...NOTIFICATION_KINDS], defaultChannel: 'c0default',
    repositoryChannels: { ...APP_SETTINGS.repositoryChannels as Record<string, string>, '_instance/runners': 'C0APICHAN' }, repositoryDestinations: { '_instance/runners': 'none' },
  });
  // `destination` is the channel of Slack's answer (the fixture's); the request's channel is checked below.
  for (const kind of NOTIFICATION_KINDS.filter(name => name.startsWith('runner.'))) {
    assert.deepEqual(await k.notify(eventInput(CHAT_FIXTURE_EVENTS[kind]), k.ctx), { event: kind, kind, destination: 'C0APICHAN', skipped: null, thread: 'new' });
  }
  assert.deepEqual(k.posted().map(p => [p.channel, p.thread_ts]), Array(4).fill(['C0DEFAULT', undefined]));
  assert.equal([...k.state.keys()].some(key => key.startsWith('thread:')), false, 'no thread is remembered');
  assert.equal(k.posted()[1].text, 'Runner `gpu-box` disconnected (used by claude-prod, codex)');

  const unset = await kit({ ...APP_SETTINGS, events: ['runner.disconnected'] });
  await assert.rejects(unset.notify(eventInput(CHAT_FIXTURE_EVENTS['runner.disconnected']), unset.ctx),
    deliveryError(error => { assert.equal(error.permanent, true); assert.equal(error.message, 'No Slack channel is set for runner events. Set Default channel'); }));
});

test('the incoming-webhook mode keeps working beside the app mode settings and connections', async () => {
  const k = await kit({ ...APP_SETTINGS, mode: 'incoming-webhook' });
  const result = await k.notify(eventInput(CHAT_FIXTURE_EVENTS['pull_request.merged']), k.ctx);
  assert.deepEqual(result, { event: 'pull_request.merged', kind: 'pull_request.merged', destination: 'default-webhook', skipped: null });
  assert.deepEqual(k.requests.map(r => [r.connection, r.url]), [['default-webhook', 'https://hooks.slack.com/services/T0001/B0001/aaaaaaaaaaaaaaaaaaaaaaaa']]);
  assert.equal(k.state.size, 0, 'no thread state in webhook mode');
});

test('thread mappings stay within the state limits: the oldest are forgotten', async () => {
  const k = await kit();
  for (let n = 1; n <= MAX_THREADS + 5; n += 1) await rememberThread(k.ctx, 'acme/api', n, 'pull_request', 'C0APICHAN', `1.${n}`);
  const keys = [...k.state.keys()].filter(key => key.startsWith('thread:'));
  assert.ok(keys.length <= MAX_THREADS, String(keys.length));
  assert.equal(await findThread(k.ctx, 'acme/api', 1, null), null);
  assert.ok(await findThread(k.ctx, 'acme/api', MAX_THREADS + 5, null));
  for (let n = 0; n < 80; n += 1) await k.onSlackEvent({ ...webhookInput('notAllowed'), body: EVENTS.requests.notAllowed.body.replace('1763301800.000400', `1763301800.${String(n).padStart(6, '0')}`) }, k.ctx);
  for (const key of [...k.state.keys()].filter(name => name.startsWith('mentions:'))) assert.ok(Buffer.byteLength(JSON.stringify(k.state.get(key))) <= 16 * 1024, key);
});

test('no message contains code, logs, prompt text, tool output or credentials (sentinel)', async () => {
  const SENTINEL = 'SENTINEL-c0de-l0g-pr0mpt';
  const prose = `Traceback (most recent call last): ${SENTINEL} diff --git a/x b/x`;
  const leaky = {
    body: SENTINEL, title: SENTINEL, prompt: `${SENTINEL} prompt`, logs: [SENTINEL], diff: `+${SENTINEL}`, toolOutput: { stdout: SENTINEL }, code: `const x = '${SENTINEL}'`,
    token: `xoxb-${SENTINEL}`, reason: prose, blockedReason: prose, terminalReason: prose, failureCategory: prose, model: prose, agent: prose, kind: prose,
    reviewerModel: prose, source: prose, outcome: prose, baseRef: prose, taskId: prose, nested: { secret: SENTINEL },
  };
  const k = await kit({ ...APP_SETTINGS, reviewThreshold: 5, events: [...NOTIFICATION_KINDS], defaultChannel: 'C0DEFAULT' });
  const results: unknown[] = [];
  // A mention whose request is the sentinel: it goes into the issue, never into a Slack message, a log line or a result.
  const body = EVENTS.requests.mention.body.replace('Fix the redirect after login', `Fix ${SENTINEL} <https://x.example.com|${SENTINEL}>`);
  results.push(await k.onSlackEvent({ ...webhookInput('mention'), body }, k.ctx));
  assert.ok(String((k.issues()[0].args[1] as { body: string }).body).includes(SENTINEL), 'the request is the issue body');
  for (const kind of NOTIFICATION_KINDS) {
    const event = { ...CHAT_FIXTURE_EVENTS[kind], issueNumber: 101, payload: kind.startsWith('review') ? { ...leaky, score: kind === 'review.below_threshold' ? 1 : 9 } : leaky, entityId: kind === 'task.failed' ? prose : CHAT_FIXTURE_EVENTS[kind].entityId };
    results.push(await k.notify(eventInput(event), k.ctx));
  }
  assert.equal(k.posted().length, NOTIFICATION_KINDS.length + 1, 'the reply and every event were posted');
  for (const request of k.requests) {
    const sent = JSON.stringify({ url: request.url, headers: request.init.headers, body: request.init.json ?? request.init.body ?? null });
    assert.equal(sent.includes(SENTINEL), false, sent);
    for (const word of ['Traceback', 'xoxb-', 'diff --git', 'prompt', 'Users land on']) assert.equal(sent.includes(word), false, `${word} in ${sent}`);
  }
  assert.equal(JSON.stringify({ logs: k.logs, results, state: [...k.state] }).includes(SENTINEL), false, 'nor the log lines, results or state');
});

test('top-level command intent uses complete registered CLI paths and bounded positional syntax, not bare family prefixes', () => {
  for (const [command, [required, slots]] of Object.entries(CLI_COMMAND_SHAPES)) {
    assert.equal(explicitProprCommand('propr ' + command), true, command);
    assert.equal(explicitProprCommand('propr help ' + command), true, command);
    if (command === 'help') continue;
    if (required) {
      const invocation = ['propr', command, ...Array(required).fill('"example value"')].join(' ');
      assert.equal(explicitProprCommand(invocation), true, invocation);
    }
    const prose = ['propr', command, ...Array(slots + 1).fill('example-prose')].join(' ');
    assert.equal(explicitProprCommand(prose), false, prose);
  }
  for (const phrase of ['propr integration fails', 'propr task list UI needs pagination', 'propr repo status badge is wrong', 'propr plan create button is broken',
    'propr help with onboarding', 'propr task list UI breaks --json', 'propr - integration fails', 'propr __proto__', 'propr constructor']) {
    assert.equal(explicitProprCommand(phrase), false, phrase);
  }
  for (const command of ['propr plugin list', 'propr plan list', 'propr todo list', 'propr help plugin', 'propr logout', 'propr task delete 12',
    'propr task followup 12 "Add tests"', 'propr repo status owner/repo', 'propr task list --json', 'propr -p owner/repo task list', 'propr help runner status']) {
    assert.equal(explicitProprCommand(command), true, command);
  }
});

test('a linked commands message must directly address the uniquely authorized workspace bot before any work or reply', async () => {
  for (const variant of ['quote', 'third-person', 'wrong-bot', 'missing', 'wrong-team', 'ambiguous', 'code']) {
    const k = await kit(grants('U0ALLOWED', 'U0ALLOWED'));
    await rememberThread(k.ctx, 'acme/api', 101, 'issue', 'C0APICHAN', THREAD);
    const input = threadInput('status?'), body = JSON.parse(input.body);
    if (variant === 'quote') body.event.text = '> ' + body.event.text;
    if (variant === 'third-person') body.event.text = 'You can ask ' + body.event.text;
    if (variant === 'code') body.event.text = '`' + body.event.text + '`';
    if (variant === 'wrong-bot') body.event.text = '<@U0OTHER> ' + body.event.text;
    if (variant === 'missing') body.authorizations = [];
    if (variant === 'wrong-team') body.authorizations[0].team_id = 'T0OTHER';
    if (variant === 'ambiguous') body.authorizations.push({ ...body.authorizations[0], user_id: 'U0OTHER' });
    assert.equal((await k.onSlackEvent({ ...input, body: JSON.stringify(body) }, k.ctx)).outcome, 'ignored', variant);
    assert.equal(k.calls.length + k.requests.length, 0, variant);
  }
  for (const [phrase, expected] of [['status?', 'status'], ['what is the status?', 'status'], ['help!', 'help'], ['> status', 'refused'], ['`status`', 'refused'], ['status?! task', 'refused'], ['Can you add a regression test?', 'followup']]) {
    const k = await kit(grants('U0ALLOWED', 'U0ALLOWED'));
    await rememberThread(k.ctx, 'acme/api', 101, 'issue', 'C0APICHAN', THREAD);
    assert.equal((await k.onSlackEvent(threadInput(phrase), k.ctx)).outcome, expected, phrase);
    assert.equal(k.calls.filter(c => c.operation === 'followUpLinkedWork').length, Number(expected === 'followup'), phrase);
  }
});

test('a stalled command can be recovered before posting and cannot be acknowledged by its old owner', async () => {
  const k = await kit(grants('U0ALLOWED', ''));
  const m = 'C0APICHAN:1763301650.000200', r = 'acme/api';
  await rememberThread(k.ctx, r, 101, 'issue', 'C0APICHAN', THREAD);
  assert.equal(await beginCommand(k.ctx, m, r, 'first'), 'acquired');
  assert.equal(await beginCommand(k.ctx, m, r, 'other'), 'busy');
  const stalled = await readMention(k.ctx, m);
  await k.ctx.state.set(mentionKey(m), [{ ...stalled, at: Date.now() - COMMAND_LEASE_MS - 1 }] as unknown as PluginJsonValue);
  assert.equal(await beginCommand(k.ctx, m, 'acme/other', 'foreign'), 'duplicate');
  assert.equal((await k.onSlackEvent(threadInput('status'), k.ctx)).outcome, 'status');
  assert.equal(await moveCommand(k.ctx, m, 'first', 'executing', 'release'), false);
  assert.equal(await moveCommand(k.ctx, m, 'first', 'executing', 'posting'), false);
  assert.equal(k.calls.length, 1);
  assert.equal(k.posted().length, 1);
});
