import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The plan's epic finalization policy (`epicOnComplete`) through the REST surfaces: the planner
 * execution-settings route saves and returns it, the REST implement start stores it with the plan,
 * and both refuse a policy other than `none` on a plan that does not use an epic.
 */
const root = await mkdtemp(path.join(tmpdir(), 'propr-epic-on-complete-'));
process.env.DATA_DIR = root;
process.env.DB_FILENAME = path.join(root, 'test.sqlite');
const eventPublisher = await import('../../core/src/utils/eventPublisher.js');
await mock.module('../../core/src/utils/eventPublisher.js', { namedExports: { ...eventPublisher,
  getEventPublisher: () => ({ publishActivity: async () => true, publishNotificationUpdate: async () => true }),
} });
const core = await import('@propr/core');
await mock.module('@propr/core', { namedExports: { ...core,
  storeIssuePlanBudget: async () => undefined,
  storeIssueCostCapOverride: async () => undefined,
  ensureEpicPR: async () => ({ success: true, labelName: 'base-new-epic', prNumber: 77 }),
  getAuthenticatedOctokit: async () => {
    const call = Object.assign(async () => ({ data: {} }), {});
    const api: object = new Proxy(call, { get: (_target, key) => key === 'then' ? undefined : api });
    return api;
  },
  loadPrimaryProcessingLabels: async () => ['AI'],
  safeAddLabel: async () => true, safeRemoveLabel: async () => true,
  safeUpdateLabels: async () => ({ success: true, removed: [], added: [], errors: [] }),
  getIssueQueue: async () => ({ getJob: async () => undefined, add: async () => ({}) }),
} });
const testAgent = { config: { alias: 'test', type: 'codex', supportedModels: ['model'], defaultModel: 'model', enabled: true } };
const registry = core.AgentRegistry.getInstance();
mock.method(registry, 'ensureInitialized', async () => undefined);
mock.method(registry, 'getAgentByAlias', (alias: string) => alias === 'test' ? testAgent : undefined);
mock.method(registry, 'getAllAgents', () => [testAgent]);
const { createPlannerRoutes } = await import('../routes/plannerRoutes.js');
const { createImplementIssueHandler } = await import('../routes/planIssueHandlers.js');
const database = core.db;
await database.migrate.latest({ directory: fileURLToPath(new URL('../../core/src/db/migrations/', import.meta.url)) });
after(async () => { await core.closeConnection(); await rm(root, { recursive: true, force: true }); });

const repository = 'acme/repo';
const planId = '30000000-0000-4000-8000-000000000003';
const models = [{ agent_alias: 'test', model_name: 'model' }];
const routes = createPlannerRoutes({ db: database });
const contextConfig = async () => JSON.parse((await database('task_drafts').where({ draft_id: planId }).first()).context_config || '{}');

function capture() {
  const response = { status: 200, body: undefined as unknown };
  const res = { status(code: number) { response.status = code; return res; }, json(value: unknown) { response.body = value; return res; } };
  return { response, res };
}
async function patchSettings(body: Record<string, unknown>) {
  const { response, res } = capture();
  await routes.updateExecutionSettings({ params: { id: planId }, user: { id: 'user' }, body } as never, res as never);
  return response;
}
async function startIssue(body: Record<string, unknown>) {
  const { response, res } = capture();
  const handler = createImplementIssueHandler({ verifyOwnership: async () => ({ authorized: true,
    draft: await database('task_drafts').where({ draft_id: planId }).first() }) }, { enqueueEpics: false });
  await handler({ params: { id: planId, issueNumber: '10' }, user: { id: 'user', login: 'owner' }, body } as never, res as never);
  return response;
}

beforeEach(async () => {
  await database('plan_issues').where({ draft_id: planId }).delete();
  await database('task_drafts').where({ draft_id: planId }).delete();
  await database('task_drafts').insert({ draft_id: planId, user_id: 'user', repository, status: 'executed', name: 'Epic plan',
    context_config: JSON.stringify({ baseBranch: 'main' }) });
  await database('plan_issues').insert([10, 20].map(issue_number => ({ draft_id: planId, repository, issue_number, status: 'pending',
    agent_alias: 'test', model_name: 'model' })));
});

test('the execution settings route saves epicOnComplete for an epic plan and reads it back', async () => {
  const saved = await patchSettings({ useEpic: true, epicOnComplete: 'review' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal((saved.body as { epicOnComplete: string }).epicOnComplete, 'review');
  assert.equal((await contextConfig()).epicOnComplete, 'review');
  // Another setting keeps it (as a page reload reads it from the stored plan).
  const other = await patchSettings({ autoMerge: true });
  assert.equal((other.body as { epicOnComplete: string }).epicOnComplete, 'review');
  assert.equal((await contextConfig()).epicOnComplete, 'review');
  await patchSettings({ epicOnComplete: 'merge' });
  assert.equal((await contextConfig()).epicOnComplete, 'merge');
});

test('an unset policy reads back as none', async () => {
  const saved = await patchSettings({ useEpic: true });
  assert.equal((saved.body as { epicOnComplete: string }).epicOnComplete, 'none');
  assert.equal('epicOnComplete' in await contextConfig(), false);
});

test('the execution settings route refuses epicOnComplete on a plan without an epic, and an unknown value', async () => {
  const refused = await patchSettings({ epicOnComplete: 'review' });
  assert.equal(refused.status, 400);
  assert.match((refused.body as { error: string }).error, /only be set on a plan that uses an epic/);
  assert.equal('epicOnComplete' in await contextConfig(), false);
  const turnedOff = await patchSettings({ useEpic: false, epicOnComplete: 'merge' });
  assert.equal(turnedOff.status, 400);
  const unknown = await patchSettings({ useEpic: true, epicOnComplete: 'ship-it' });
  assert.equal(unknown.status, 400);
  assert.match((unknown.body as { error: string }).error, /none, review, merge/);
  // `none` is always accepted.
  assert.equal((await patchSettings({ epicOnComplete: 'none' })).status, 200);
});

test('the REST implement start stores epicOnComplete with the plan', async () => {
  const started = await startIssue({ useEpic: true, epicOnComplete: 'review', models });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const stored = await contextConfig();
  assert.equal(stored.epicOnComplete, 'review');
  assert.equal(stored.useEpic, true);
});

test('the REST implement start refuses epicOnComplete without an epic, before starting anything', async () => {
  const refused = await startIssue({ useEpic: false, epicOnComplete: 'merge', models });
  assert.equal(refused.status, 400);
  assert.match((refused.body as { error: string }).error, /only be set on a plan that uses an epic/);
  assert.equal((await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).first()).status, 'pending');
  assert.equal('epicOnComplete' in await contextConfig(), false);
  const invalid = await startIssue({ useEpic: true, epicOnComplete: 'later', models });
  assert.equal(invalid.status, 400);
});
