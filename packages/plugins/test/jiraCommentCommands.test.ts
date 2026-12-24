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
      getLinkedWork: () => ({ state: options.active ?? 'active' }),
      followUpLinkedWork: (_r, _k, _n, _body, source) => {
        if (seen.has(source)) return { state: 'duplicate' };
        seen.add(source); return { state: 'queued' };
      },
    },
  });
  const acks: string[] = [];
  k.respond(site + '/rest/api/3/issue/111?', { json: { id: '111', key: 'ENG-7', fields: { project: { id: '10000', key: 'ENG' } } } });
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
