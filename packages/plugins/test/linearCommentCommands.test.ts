import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validatePluginSettings, type PluginJsonValue, type PluginWebhookInput } from '@propr/shared';
import { ticketKey } from '../_shared/trackerRecords.js';
import { getOfficialPlugin } from '../src/index.js';
import { createTestPluginContext } from '../testing/index.js';
import { assertTrackerComments, type Options } from './helpers/trackerCommentChecks.js';
import { onLinearWebhook } from '../linear/handlers.js';
const linearOrg = '8e492aad-15d8-458f-99ba-09ead9b73e32';
const linearIssue = '7eb207a6-687b-4ce0-aec7-51649e61e2ac';
const linearComment = '65af3910-328a-4f4a-afb5-808feb8274ed';
const linearUser = '60e00996-372e-43f9-ae63-3a1db3e565db';
const repo = 'example/service';
function setup(options: Options = {}) {
  const grant = options.grant ?? 'both';
  const user = linearUser;
  const settings = {
    repositoryTeams: { [options.mapped === false ? 'example/other' : repo]: 'ENG' },
    ...(['both', 'status'].includes(grant) && { repositoryStatusAuthors: { [repo]: user } }),
    ...(['both', 'followup'].includes(grant) && { repositoryFollowupAuthors: { [repo]: user } }),
  };
  const manifest = getOfficialPlugin('linear')!.manifest;
  assert.ok(validatePluginSettings(manifest.settings, settings).ok);
  const id = linearIssue;
  const seen = new Set<string>();
  const k = createTestPluginContext({
    pluginId: 'linear', settings, repositories: options.repositories ?? [repo],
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
  k.respond('https://api.linear.app/graphql', (_url, init) => {
    const gql = init.json as { query: string; variables: Record<string, PluginJsonValue> };
    if (gql.query.includes('commentCreate')) {
      acks.push(String(gql.variables.body));
      return { json: { data: { commentCreate: { success: true } } } };
    }
    assert.equal(gql.variables.id, linearIssue);
    return { json: { data: { issue: { id: linearIssue, identifier: 'ENG-7', team: options.moved?.() ? { id: 'ops-id', key: 'OPS' } : { id: 'eng-id', key: 'ENG' }, project: options.changedAudience?.() ? { id: 'new-project-id' } : null } } } };
  });
  const fire = async (payload: unknown, delivery: number = 1) => {
    const input: PluginWebhookInput = { kind: 'webhook', webhook: 'issues', headers: {}, body: JSON.stringify(payload), receivedAt: Date.now(), deliveryId: 'delivery-' + delivery, attempt: 1 };
    return onLinearWebhook(input, k.ctx);
  };
  return { ...k, fire, acks, seen };
}
function linear(body = '@ProPR status') {
  const now = Date.now();
  return { action: 'create', type: 'Comment', actor: { type: 'user', id: linearUser }, webhookTimestamp: now, organizationId: linearOrg,
    data: { id: linearComment, issueId: linearIssue, userId: linearUser, createdAt: new Date(now).toISOString(), edited: false, body } };
}

assertTrackerComments('linear', setup, linear);
test('Linear: genuine recent comment creation by same human actor only; integrations, edits and stale deliveries ignored', async () => {
  const k = setup(); const e = linear();
  for (const payload of [
    { ...e, action: 'update' }, { ...e, actor: { ...e.actor, type: 'application' } }, { ...e, actor: null }, { ...e, actor: { ...e.actor, id: linearComment } },
    { ...e, webhookTimestamp: Date.now() - 70_000 }, { ...e, organizationId: null },
    ...[{ edited: true }, { archivedAt: '2026-01-01' }, { createdAt: '2020-01-01' }, { botActor: { id: 'bot' } }, { issueId: 'untrusted' }]
      .map(d => ({ ...e, data: { ...e.data, ...d } })),
  ]) await k.fire(payload);
  assert.equal(k.calls.length, 0); assert.equal(k.requests.length, 0);
});
test('Linear retries an explicitly throttled GraphQL acknowledgment without duplicating a status answer', async () => {
  const k = setup(); let n = 0; const e = linear();
  k.respond((_url, init) => JSON.stringify(init.json).includes('commentCreate'), () =>
    ++n === 1 ? { status: 429, headers: { 'retry-after': '3' } } : { json: { data: { commentCreate: { success: true } } } });
  await assert.rejects(() => k.fire(e), /RATELIMITED/);
  await k.fire(e, 2); await k.fire(e, 3); assert.equal(n, 2); assert.equal(k.calls.length, 1);
});
test('Linear reserves space for the acknowledgment before ever touching work', async () => {
  const k = setup(); const data: Record<string, PluginJsonValue> = {};
  for (let i = 0; i < 145; ++i) data['linear:' + 'abcdef'.repeat(13) + i] = { phase: 'done', at: Date.now() };
  k.state.set('ticket-command-replies', data);
  await assert.rejects(() => k.fire(linear('@ProPR Add tests')), /receipts are temporarily full/);
  assert.equal(k.calls.length, 0); assert.equal(k.acks.length, 0);
});
