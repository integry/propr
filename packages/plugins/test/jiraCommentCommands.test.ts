import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validatePluginSettings, type PluginWebhookInput } from '@propr/shared';
import { ticketKey } from '../_shared/trackerRecords.js';
import { getOfficialPlugin } from '../src/index.js';
import { createTestPluginContext } from '../testing/index.js';
import { assertTrackerComments, type Options } from './helpers/trackerCommentChecks.js';
import { onJiraWebhook } from '../jira/handlers.js';
const site = 'https://acme.atlassian.net';
const jiraUser = '712020:52b94e15-b71e-419d-b7b1-96c33be604bb';
const repo = 'example/service';
function setup(options: Options = {}) {
  const grant = options.grant ?? 'both';
  const user = jiraUser;
  const settings = {
    siteUrl: site, repositoryProjects: { [options.mapped === false ? 'example/other' : repo]: 'ENG' },
    ...(['both', 'status'].includes(grant) && { repositoryStatusAuthors: { [repo]: user } }),
    ...(['both', 'followup'].includes(grant) && { repositoryFollowupAuthors: { [repo]: user } }),
  };
  const manifest = getOfficialPlugin('jira')!.manifest;
  assert.ok(validatePluginSettings(manifest.settings, settings).ok);
  const id = 'acme.atlassian.net/111';
  const seen = new Set<string>();
  const k = createTestPluginContext({
    pluginId: 'jira', settings, repositories: options.repositories ?? [repo],
    grantedPermissions: options.permissions ?? manifest.permissions,
    state: options.linked === false ? {} : { [ticketKey(id)]: [{ t: id, k: 'ENG-7', r: repo, s: 'created', n: 37, at: Date.now() }] },
    propr: {
      getLinkedWork: () => { options.beforeStatus?.(); return { state: options.active ?? 'active' }; },
      followUpLinkedWork: async (_r, _k, _n, _body, source) => {
        await options.beforeFollowup?.();
        if (seen.has(source)) return { state: 'duplicate' };
        seen.add(source); return { state: 'queued' };
      },
    },
  });
  const acks: string[] = [];
  k.respond(site + '/rest/api/3/issue/111?', () => ({ json: { id: '111', key: 'ENG-7', fields: { project: { id: options.changedAudience?.() ? '10099' : '10000', key: 'ENG', projectTypeKey: options.moved?.() ? 'service_desk' : 'software' } } } }));
  k.respond(site + '/rest/api/3/issue/111/comment', (_url, init) => { acks.push(JSON.stringify(init.json)); return { status: 201, json: { id: '112' } }; });
  const fire = async (payload: unknown, delivery: number = 1) => {
    const input: PluginWebhookInput = { kind: 'webhook', webhook: 'issues', headers: {}, body: JSON.stringify(payload), receivedAt: Date.now(), deliveryId: 'delivery-' + delivery, attempt: 1 };
    return onJiraWebhook(input, k.ctx);
  };
  return { ...k, fire, acks, seen };
}
function jira(text: unknown = '@ProPR status') {
  const author = { accountType: 'atlassian', accountId: jiraUser, active: true };
  const date = new Date().toISOString();
  return { webhookEvent: 'comment_created', user: author,
    comment: { self: site + '/rest/api/2/issue/111/comment/999', id: '999', author, created: date, updated: date, body: text } };
}
assertTrackerComments('jira', setup, jira);
test('Jira: valid ADF literal prefix works without issue object; quotes, marks, restricted, stale, mismatched and bot payloads are ignored', async () => {
  const doc = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: '@ProPR status' }] }] };
  const pass = setup(); await pass.fire(jira(doc)); assert.equal(pass.acks.length, 1);
  const e = jira(); const k = setup();
  for (const payload of [
    { ...e, webhookEvent: 'comment_updated' }, { ...e, issue: { id: '9999' } }, { ...e, user: { ...e.user, accountId: 'another' } },
    ...[{ self: 'https://other.atlassian.net/rest/api/2/issue/111/comment/999' }, { self: site + '/rest/api/2/issue/111/comment/1000' },
      { author: { ...e.comment.author, accountType: 'app' } }, { jsdPublic: false }, { visibility: { type: 'role' } },
      { created: '2020-01-01T00:00:00Z' }, { updated: '2020-01-01T00:00:00Z' }].map(p => ({ ...e, comment: { ...e.comment, ...p } })),
    jira({ ...doc, content: [{ type: 'blockquote', content: doc.content }] }),
    jira({ ...doc, content: [{ type: 'paragraph', content: [{ type: 'text', text: '@ProPR status', marks: [{ type: 'code' }] }] }] }),
  ]) await k.fire(payload);
  assert.equal(k.calls.length, 0); assert.equal(k.requests.length, 0);
});
test('Jira: a numeric ID or a unique current linked key in the signed comment URL; an old or ambiguous key never routes', async () => {
  const e = jira();
  const keyed = { ...e, comment: { ...e.comment, self: site + '/rest/api/3/issue/ENG-7/comment/999' } };
  const yes = setup(); await yes.fire(keyed); assert.equal(yes.acks.length, 1);
  const old = setup(); await old.fire({ ...keyed, issue: { id: '111' }, comment: { ...e.comment, self: site + '/rest/api/3/issue/OLD-7/comment/999' } });
  assert.equal(old.calls.length, 0); assert.equal(old.acks.length, 0);
  const ambiguous = setup(); const id = 'acme.atlassian.net/222'; const k = ticketKey(id);
  const entries = ambiguous.state.get(k);
  ambiguous.state.set(k, [...(Array.isArray(entries) ? entries : []), { t: id, k: 'ENG-7', r: repo, s: 'created', n: 99, at: Date.now() }]);
  await ambiguous.fire(keyed); assert.equal(ambiguous.requests.length, 0);
});
test('Jira retries an explicitly throttled acknowledgment after a follow-up is accepted without queuing it again', async () => {
  const k = setup(); const e = jira('@ProPR Check mobile'); let n = 0;
  k.respond(site + '/rest/api/3/issue/111/comment', () => ++n === 1 ? { status: 429, headers: { 'retry-after': '5' } } : { status: 201, json: { id: '113' } });
  await assert.rejects(() => k.fire(e), /RATE_LIMITED/);
  await k.fire(e, 2); await k.fire(e, 3); assert.equal(n, 2); assert.equal(k.calls.length, 1); assert.equal(k.seen.size, 1);
});
test('Jira does not retry an uncertain post or conceal it as a success', async () => {
  const k = setup(); let n = 0;
  k.respond(site + '/rest/api/3/issue/111/comment', () => { n++; return { status: 502 }; });
  const e = jira(); await assert.rejects(() => k.fire(e), /may have received/);
  await assert.rejects(() => k.fire(e, 2), /may have received/); assert.equal(n, 1);
});

test('Jira requires verified Software project type; a Service Management internal note with no visibility marker never acts', async () => {
  for (const projectTypeKey of ['service_desk', 'business', undefined]) {
    const k = setup();
    k.respond(site + '/rest/api/3/issue/111?', { json: { id: '111', key: 'ENG-7', fields: { project: { id: '10000', key: 'ENG',
      ...(projectTypeKey && { projectTypeKey }) } } } });
    k.respond(site + '/rest/api/3/project/search?id=10000&maxResults=1', { status: 403 });
    await k.fire(jira('@ProPR Check mobile')); assert.equal(k.calls.length, 0); assert.equal(k.acks.length, 0);
  }
});

test('Jira cannot post a cached status to a new audience even when the new project maps to the same repository', async () => {
  let moved = false;
  const k = setup({ changedAudience: () => moved }); let attempts = 0;
  k.respond(site + '/rest/api/3/issue/111/comment', () => { attempts++; return { status: 429 }; });
  const e = jira('@ProPR status'); await assert.rejects(() => k.fire(e), /RATE_LIMITED/);
  moved = true; await k.fire(e, 2);
  assert.equal(attempts, 1); assert.equal(k.calls.length, 1);
});
