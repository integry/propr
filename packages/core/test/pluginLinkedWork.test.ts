import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Knex } from 'knex';
import type { Redis } from 'ioredis';
import type { PluginPermission } from '@propr/shared';
import { up as migrate } from '../src/db/migrations/20261224000000_add_plugin_linked_followup_receipts.js';
import { resolvePluginLinkedWork, sendLinkedFollowup, type LinkedMutation } from '../src/plugins/pluginLinkedWork.js';
import { linkedPluginWork, type LinkedDispatchDeps } from '../src/plugins/pluginLinkedWorkDispatch.js';
import { contextualAuthorization } from '../src/plugins/pluginInteractiveAuthorization.js';
import { scopedProprClient, type PluginProprBackend } from '../src/plugins/pluginProprClient.js';
import type { PluginInstallationTarget } from '../src/plugins/pluginContext.js';
import { extensionTestResources } from './helpers/extensionTestResources.js';

const installation = { pluginId: 'slack', installedAt: 123 };
const repository = 'owner/Repo';
const target = { repository, kind: 'issue' as const, number: 7 };
const mutation: LinkedMutation = { target, body: 'Please add tests', sourceId: 'source-1', actor: 'plugin:slack' };
const noop = async () => {};
async function setup(t: TestContext) {
  const db = extensionTestResources(t).database();
  await db.schema.createTable('plugin_installations', c => { c.string('plugin_id').primary(); c.integer('installed_at'); c.integer('updated_at'); c.boolean('enabled'); c.string('settings'); c.string('repositories'); c.string('granted_permissions'); });
  await db('plugin_installations').insert({ plugin_id: 'slack', installed_at: 123, updated_at: 456, enabled: true, settings: '{"a":1}', repositories: null, granted_permissions: '["tasks.followup"]' });
  await db.schema.createTable('tasks', c => { c.string('task_id').primary(); c.string('task_type'); c.integer('issue_number'); c.integer('pr_number'); c.string('repository'); c.integer('created_at'); });
  await db.schema.createTable('task_history', c => { c.increments('history_id'); c.string('task_id'); c.string('state'); });
  await migrate(db);
  return db;
}
async function task(db: Knex, id: string, state: string | null, fields: Record<string, unknown> = {}) {
  await db('tasks').insert({ task_id: id, task_type: 'issue', repository: 'OWNER/repo', issue_number: 7, created_at: 100, ...fields });
  if (state !== null) await db('task_history').insert({ task_id: id, state });
}
test('exact kind, repo and newest state bind safe statuses; old legacy PR comments are not issue tasks', async t => {
  const db = await setup(t);
  await task(db, 'pr-comments-123', 'completed');
  await task(db, 'foreign', 'processing', { repository: 'other/Repo' });
  assert.deepEqual(await resolvePluginLinkedWork(db, target), { state: 'none' });
  assert.deepEqual((await resolvePluginLinkedWork(db, { ...target, kind: 'pull_request' })).state, 'completed');
  await task(db, 'local', null, { task_type: 'implementation' });
  assert.equal((await resolvePluginLinkedWork(db, target)).state, 'queued');
  await db('task_history').insert([{ task_id: 'local', state: 'processing' }, { task_id: 'local', state: 'post_processing' }]);
  assert.deepEqual(await resolvePluginLinkedWork(db, target), { state: 'active', destination: { kind: 'issue', number: 7, task: 'local' } });
  await db('task_history').insert({ task_id: 'local', state: 'cancelled' });
  assert.deepEqual(await resolvePluginLinkedWork(db, target), { state: 'cancelled' });
});
test('many historical records cannot mask active work; multiple active or multiple output PRs never guess', async t => {
  const db = await setup(t);
  for (let i = 0; i < 105; i++) await task(db, 'done-' + i, 'completed', { created_at: 120 });
  await task(db, 'live', 'queued');
  assert.equal((await resolvePluginLinkedWork(db, target)).destination?.task, 'live');
  await task(db, 'sibling', 'processing');
  assert.deepEqual(await resolvePluginLinkedWork(db, target), { state: 'ambiguous' });
  await db('task_history').insert([{ task_id: 'live', state: 'completed' }, { task_id: 'sibling', state: 'completed' }]);
  await db('tasks').where('task_id', 'live').update({ pr_number: 8 });
  await db('tasks').where('task_id', 'sibling').update({ pr_number: 9 });
  assert.deepEqual(await resolvePluginLinkedWork(db, target), { state: 'ambiguous' });
  assert.equal((await resolvePluginLinkedWork(db, { ...target, kind: 'pull_request', number: 9 })).destination?.task, 'sibling');
});
test('concurrent replay, edits, repo or target remap consume at most one source per installation', async t => {
  const db = await setup(t); await task(db, 'a', 'processing');
  let writes = 0;
  const deps = { database: db, installation, authorize: noop, publish: async () => { writes++; return { state: 'recorded' as const }; } };
  const outcomes = await Promise.all(Array.from({ length: 5 }, () => sendLinkedFollowup(deps, mutation)));
  assert.equal(writes, 1); assert.equal(outcomes.filter(r => r.state === 'recorded').length, 1);
  assert.equal((await sendLinkedFollowup(deps, mutation)).state, 'duplicate');
  for (const edit of [{ body: 'changed' }, { target: { ...target, number: 8 } }, { target: { ...target, repository: 'other/Repo' } }]) {
    assert.equal((await sendLinkedFollowup(deps, { ...mutation, ...edit })).state, 'unavailable');
  }
  assert.equal(writes, 1);
  assert.doesNotMatch(JSON.stringify(await db('plugin_linked_followup_receipts').select('*')), /source-1|Please add|owner\/Repo/);
});
test('lost response and changing target never cause a second dispatch', async t => {
  const db = await setup(t); await task(db, 'a', 'processing');
  let writes = 0;
  const deps = { database: db, installation, authorize: noop, publish: async () => { writes++; throw new Error('transport'); } };
  assert.deepEqual(await sendLinkedFollowup(deps, mutation), { state: 'unknown' });
  assert.deepEqual(await sendLinkedFollowup(deps, mutation), { state: 'unknown' });
  const changing = { ...deps, authorize: async () => { await task(db, 'second', 'queued'); } };
  assert.deepEqual(await sendLinkedFollowup(changing, { ...mutation, sourceId: 'another' }), { state: 'ambiguous' });
  assert.equal(writes, 1);
});
test('real issue dispatch journals only an open, live, unpublished issue; report recorded not queued', async t => {
  const db = await setup(t); await task(db, 'a', 'processing');
  const records: unknown[][] = [];
  let pointer = false, open = true, ready = true;
  const deps: LinkedDispatchDeps = { installation, database: db, authorize: noop,
    request: async <T>() => ({ number: 7, state: open ? 'open' : 'closed' } as T),
    redis: async () => ({ zrangebyscore: async () => ready ? ['w|ready'] : [], eval: async (...args: unknown[]) => { if (!pointer) records.push(args); return pointer ? 0 : 1; } }) as unknown as Redis };
  const api = linkedPluginWork(deps);
  assert.deepEqual(await api.getLinkedWork(target), { state: 'active' });
  assert.deepEqual(await api.followUpLinkedWork(mutation), { state: 'recorded' });
  assert.equal(records.length, 1); assert.equal(records[0]![2], 'issue-updates:v1:owner/repo#7');
  const entry = JSON.parse(String(records[0]![5])); assert.equal(entry.actor, 'plugin:slack'); assert.equal(entry.text, mutation.body);
  assert.notEqual(entry.id, mutation.sourceId);
  pointer = true; assert.deepEqual(await api.followUpLinkedWork({ ...mutation, sourceId: 'late' }), { state: 'unavailable' });
  pointer = false; open = false; assert.deepEqual(await api.followUpLinkedWork({ ...mutation, sourceId: 'closed' }), { state: 'unavailable' });
  open = true; ready = false; assert.deepEqual(await api.followUpLinkedWork({ ...mutation, sourceId: 'paused' }), { state: 'unavailable' });
  assert.equal(records.length, 1);
});
test('PR follow-ups use registered prose and synthetic attribution; assigned or forked or closed PRs cannot be dispatched', async t => {
  const db = await setup(t); await task(db, 'a', 'completed', { pr_number: 8 });
  let fork = false, open = true, assigned = false, allowed = true, revokeAfterPost = false, removeBeforePost = false, removeAfterPost = false, labels = [{ name: 'AI' }], posted = 0, queued = 0;
  const auth = async () => { if (!allowed) throw new Error('revoked'); };
  const deps: LinkedDispatchDeps = { installation, database: db, authorize: auth, assignedOnly: async () => true,
    hasProcessingLabel: async (actual, options) => { assert.equal(options?.fresh, true); return Boolean(actual?.some(label => typeof label !== 'string' && label.name === 'AI')); },
    redis: async () => ({ zrangebyscore: async () => ['w|ready'] }) as unknown as Redis,
    request: async <T>(_t: unknown, route: string, args: Record<string, unknown>) => {
      if (route.startsWith('GET') && route.includes('/issues/')) return { state: 'open', number: 7 } as T;
      if (route.startsWith('GET')) return { state: open ? 'open' : 'closed', number: 8, head: { ref: 'branch', repo: { full_name: fork ? 'fork/Repo' : repository } }, base: { ref: 'main', repo: { full_name: repository } }, assignees: assigned ? [{}] : [], labels } as T;
      assert.equal(args.issue_number, 8); assert.match(String(args.body), /^Follow-up from plugin:slack:\n\n> Please add tests/);
      assert.match(String(args.body), /registration$/); posted++; if (removeAfterPost) labels = []; if (revokeAfterPost) allowed = false; return { id: 89, created_at: 'date', updated_at: 'date' } as T;
    },
    postedFollowups: async () => ({
      prepareApiFollowup: async (_r, context, body) => { assert.equal(context.prNumber, 8); if (removeBeforePost) labels = []; return body + ' registration'; },
      dispatchPostedFollowup: async (input, _cid, config) => {
        assert.equal(input.userId, 'plugin:slack'); assert.equal(input.comment.user.login, 'plugin:slack');
        assert.equal(config.jobId, 'pr-plugin-followup-89'); assert.ok(config.requiresProcessingLabel); assert.ok(config.beforeSubmission); await config.beforeSubmission(); queued++;
        return { state: 'queued', message: 'queued' };
      },
    }) };
  const api = linkedPluginWork(deps);
  open = false; assert.equal((await api.followUpLinkedWork(mutation)).state, 'unavailable');
  open = true; fork = true; assert.equal((await api.followUpLinkedWork({ ...mutation, sourceId: 'fork' })).state, 'unavailable');
  fork = false; assigned = true; assert.equal((await api.followUpLinkedWork({ ...mutation, sourceId: 'assignee' })).state, 'unavailable');
  assigned = false;
  labels = []; assert.equal((await api.followUpLinkedWork({ ...mutation, sourceId: 'unlabelled' })).state, 'unavailable');
  assert.equal(posted, 0);
  labels = [{ name: 'review' }]; assert.equal((await api.followUpLinkedWork({ ...mutation, sourceId: 'explicit-review-created-pr' })).state, 'unavailable');
  labels = [{ name: 'AI' }]; removeBeforePost = true;
  assert.equal((await api.followUpLinkedWork({ ...mutation, sourceId: 'withdraw-before-post' })).state, 'unavailable');
  assert.equal(posted, 0);
  removeBeforePost = false; labels = [{ name: 'AI' }]; removeAfterPost = true;
  assert.equal((await api.followUpLinkedWork({ ...mutation, sourceId: 'withdraw-after-post' })).state, 'unknown');
  assert.equal(posted, 1); assert.equal(queued, 0);
  removeAfterPost = false; labels = [{ name: 'AI' }];
  assert.equal((await api.followUpLinkedWork({ ...mutation, sourceId: 'ok' })).state, 'queued');
  revokeAfterPost = true;
  assert.equal((await api.followUpLinkedWork({ ...mutation, sourceId: 'revoked-after-post' })).state, 'unknown');
  allowed = false; await assert.rejects(api.followUpLinkedWork({ ...mutation, sourceId: 'no' }), /revoked/);
  assert.equal(posted, 3); assert.equal(queued, 1);
});
test('interactive invocation rejects changed actor ACL even if database timestamp did not change; no stale outbound ack', async t => {
  const db = await setup(t);
  const target = { pluginId: 'slack', manifest: { contributes: { webhooks: [{ handler: 'onMessage' }] } }, record: {
    installedAt: 123, updatedAt: 456, settings: { a: 1 }, repositories: null, grantedPermissions: ['tasks.followup'],
  } } as unknown as PluginInstallationTarget;
  const guard = contextualAuthorization(target, 'onMessage', db, { request: noop, call: noop });
  const scope = { repository, permission: 'tasks.followup' as const };
  await guard.call(scope); await guard.request(); await db('plugin_installations').update({ settings: '{"a":2}' });
  await assert.rejects(guard.call(scope), /configuration changed/); await assert.rejects(guard.request(), /configuration changed/);
  await contextualAuthorization(target, 'sendNotification', db, { request: noop, call: noop }).request();
  await db('plugin_installations').update({ settings: '{"a":1}', enabled: false }); await assert.rejects(guard.request());
  await db('plugin_installations').update({ enabled: true, installed_at: 789 }); await assert.rejects(guard.call(scope));
});
test('read and follow-up are independent of issue creation; explicit repo grant and ordinary body enforced', async () => {
  let writes = 0;
  const client = (permissions: PluginPermission[]) => scopedProprClient({ pluginId: 'slack', repositories: [repository],
    grantedPermissions: permissions, record: noop, backend: { getLinkedWork: async () => ({ state: 'queued' }),
      followUpLinkedWork: async () => { writes++; return { state: 'recorded' }; } } as PluginProprBackend });
  assert.deepEqual(await client(['tasks.read']).getLinkedWork(repository, 'issue', 7), { state: 'queued' });
  for (const grant of ['tasks.read', 'tasks.create', 'issues.create'] as const) {
    await assert.rejects(client([grant]).followUpLinkedWork(repository, 'issue', 7, 'ordinary', 'source'), /permission/);
  }
  await assert.rejects(client(['tasks.followup']).getLinkedWork(repository, 'issue', 7), /permission/);
  await assert.rejects(client(['tasks.followup']).followUpLinkedWork('unmapped/repo', 'issue', 7, 'ordinary', 'source'), /not enabled/);
  for (const body of ['/deploy', '<!-- propr-command -->', '']) await assert.rejects(client(['tasks.followup']).followUpLinkedWork(repository, 'issue', 7, body, 'source'));
  assert.equal(writes, 0);
});
