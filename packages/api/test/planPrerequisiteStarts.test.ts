/* eslint-disable max-lines -- one scenario suite: the waiting starts share the real MCP and REST start setup below. */
import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Request, Response } from 'express';
import type { McpTool, ToolDeps } from '../mcp/tools.js';
import type { McpPrincipal, McpPolicy } from '../mcp/policy.js';
import type { createPlannerRoutes } from '../routes/plannerRoutes.js';

/**
 * Plans that wait for prerequisite plans: `implement_plan` and the execution-queue route store the
 * start while a prerequisite has not landed; the landing runs the stored `implement_plan` call
 * through the real runner, once, with the stored issues, models and settings.
 */
const root = await mkdtemp(path.join(tmpdir(), 'propr-plan-prerequisites-'));
process.env.DATA_DIR = root;
process.env.DB_FILENAME = path.join(root, 'test.sqlite');

const budgetStore = await import('../../core/src/budget/runCostCapStore.js');
await mock.module('../../core/src/budget/runCostCapStore.js', { namedExports: { ...budgetStore, storeIssuePlanBudget: async () => {} } });
const auth = await import('../../core/src/auth/githubAuth.js');
await mock.module('../../core/src/auth/githubAuth.js', { namedExports: { ...auth,
  getAuthenticatedOctokit: async () => ({ request: async (route: string, input: Record<string, unknown>) => {
    if (route === 'GET /repos/{owner}/{repo}') return { data: { default_branch: 'main' } };
    if (route.startsWith('GET /repos/{owner}/{repo}/git/ref/')) return { data: { object: { sha: 'main-head' } } };
    if (route.startsWith('GET') && route.includes('/issues/')) return { data: { labels: [] } };
    if (route.startsWith('POST') && route.includes('/labels')) return { data: [] };
    if (route.startsWith('DELETE')) return { data: {} };
    throw new Error(`Unexpected route: ${route} ${JSON.stringify(input)}`);
  }, graphql: async () => ({}) }),
} });
const eventPublisher = await import('../../core/src/utils/eventPublisher.js');
await mock.module('../../core/src/utils/eventPublisher.js', { namedExports: { ...eventPublisher,
  getEventPublisher: () => ({ publishActivity: async () => true, publishNotificationUpdate: async () => true }),
} });
const queuedJobs: number[] = [];
const core = await import('@propr/core');
await mock.module('@propr/core', { namedExports: { ...core,
  loadAgents: async () => [{ enabled: true, alias: 'test', supportedModels: ['model'] }],
  loadSyntheticAgents: async () => [],
  ensureEpicPR: async () => ({ success: true, labelName: 'base-epic', prNumber: 999 }),
  getIssueQueue: async () => ({ add: async (_name: string, job: { number: number }) => { queuedJobs.push(job.number); } }),
} });
const registry = core.AgentRegistry.getInstance();
mock.method(registry, 'ensureInitialized', async () => undefined);
mock.method(registry, 'getAgentByAlias', (alias: string) => alias === 'test' ? {
  config: { alias: 'test', type: 'codex', supportedModels: ['model'], defaultModel: 'model', enabled: true },
} : undefined);
const issueHelpers = await import('../routes/planIssueHelpers.js');
await mock.module('../routes/planIssueHelpers.js', { namedExports: { ...issueHelpers, getLlmLabel: async (model: string | null) => model ? `llm-${model}` : 'llm-old',
  getAttachedLlmLabels: async (model: string | null) => [model ? `llm-${model}` : 'llm-old'],
} });
const { createUpdateIssueHandler, createImplementIssueHandler } = await import('../routes/planIssueHandlers.js');
const { createQueueRemainingHandler, createCancelPendingStartHandler, runStoredQueueStart } = await import('../routes/planExecutionQueueHandlers.js');
const { verifyDraftOwnership } = await import('../routes/plannerHelpers/auth.js');
const { addPlanningTools } = await import('../mcp/toolsPlanning.js');
const { McpError } = await import('../mcp/config.js');
const { setMcpStartContext, runStoredMcpStart } = await import('../mcp/planStartRunner.js');
const { listRepositoryEventsAfterCursor } = await import('../services/repositoryEventWait.js');
const database = core.db;
await database.migrate.latest({ directory: fileURLToPath(new URL('../../core/src/db/migrations/', import.meta.url)) });
after(async () => { await core.closeConnection(); await rm(root, { recursive: true, force: true }); });

const repository = 'acme/repo';
const planB = '20000000-0000-4000-8000-00000000000b';
const planA = '20000000-0000-4000-8000-00000000000a';
const planC = '20000000-0000-4000-8000-00000000000c';
const models = [{ agent_alias: 'test', model_name: 'model' }];
const dispatches: number[] = [];
const PREFLIGHT_READY_BODY = `${'Describe the change in enough detail for an unattended run. '.repeat(4)}\n\n## Acceptance criteria\n\n- [ ] It works.\n`;

const principal = { user: { id: 'user', login: 'octo' }, scopes: ['read', 'plan', 'execute', 'merge', 'review'],
  authorization: { permissions: [] }, grant: { id: 'grant-1', ownerId: 'user', repositories: [repository, 'acme/lib'] },
  github: { request: async () => ({ data: {} }) } } as unknown as McpPrincipal;
const policy = {
  repository: async () => {}, requireScope: () => {}, requirePermission: () => {}, admit: async () => {},
  config: { origin: 'http://localhost', instanceId: 'instance' },
  oauth: { store: { seal: (value: unknown) => JSON.stringify(value), unseal: (value: string) => JSON.parse(value) } },
  principalForStoredRequest: async (stored: { ownerId: string; grantId: string }) => {
    assert.equal(stored.ownerId, 'user');
    assert.equal(stored.grantId, 'grant-1');
    return principal;
  },
} as unknown as McpPolicy;
const deps = { db: database, policy, taskQueue: {} as never, redisClient: {} as never, runtimeBuildQueue: {} as never } satisfies ToolDeps;
const realUpdateIssue = createUpdateIssueHandler({ verifyOwnership: async (draftId: string) => ({ authorized: true,
  draft: await database('task_drafts').where({ draft_id: draftId }).first() }) });
/** Runs while an issue is dispatched (a concurrent request during an admitted start). */
let onDispatch: (() => Promise<void>) | null = null;
const planner = {
  implementIssue: async (req: Request, res: Response) => {
    const number = Number(req.params.issueNumber);
    await onDispatch?.();
    dispatches.push(number);
    await database('plan_issues').where({ draft_id: req.params.id, issue_number: number }).update({ status: 'processing', ...models[0] });
    res.json({ issueNumber: number });
  },
  updateIssue: async (req: Request, res: Response) => realUpdateIssue(req as never, res),
} as unknown as ReturnType<typeof createPlannerRoutes>;
const tools: McpTool[] = [];
addPlanningTools(tools, deps, planner);
const tool = (name: string) => tools.find(candidate => candidate.name === name)!;
const callAs = (caller: McpPrincipal, name: string, args: Record<string, unknown>) => tool(name).run({ principal: caller, args: tool(name).schema.parse(args), operationId: `op-${name}` } as never);
const call = (name: string, args: Record<string, unknown>) => callAs(principal, name, args);
/** The same owner through a grant that covers only some of their repositories. */
const grantFor = (repositories: string[]) => ({ ...principal, grant: { ...principal.grant, repositories } }) as McpPrincipal;
const implement = (extra: Record<string, unknown> = {}) => call('implement_plan', { repository, planId: planB, idempotencyKey: 'start-b-1',
  issues: [10, 20], models, useEpic: true, runUltrafix: true, ultrafixMaxCycles: 4, ...extra });
const land = (draftId: string) => core.recordPlanLanding({ draftId, baseBranch: null, epicPrNumber: null, mergeSha: null });
const settle = () => new Promise(resolve => setImmediate(resolve));
const restRunner: core.PlanStartRunner = (draftId, request, execution) => request.source === 'mcp'
  ? runStoredMcpStart(draftId, request, execution) : runStoredQueueStart(draftId, request);

function response() {
  const res = { statusCode: 200, body: undefined as unknown,
    status(code: number) { res.statusCode = code; return res; }, json(body: unknown) { res.body = body; return res; }, send() { return res; } };
  return res;
}

beforeEach(async () => {
  for (const table of ['repository_events', 'task_draft_dependencies', 'epic_execution_queues',
    'plan_issues', 'task_drafts', 'mcp_records', 'mcp_operations', 'instance_members']) await database(table).delete();
  core.clearPlanLandedSubscribers();
  core.uninstallPlanPrerequisiteStarts();
  // The real runner, as the API server registers it, over this test's tool catalog.
  setMcpStartContext(async () => ({ deps, catalog: tools }));
  core.setPlanStartRunner((draftId, request, execution) => runStoredMcpStart(draftId, request, execution));
  core.installPlanPrerequisiteStarts();
  dispatches.length = 0;
  onDispatch = null;
  await database('task_drafts').insert([
    { draft_id: planA, user_id: 'user', repository: 'acme/lib', name: 'Library plan', status: 'executed', context_config: '{}' },
    { draft_id: planC, user_id: 'user', repository, name: 'Schema plan', status: 'executed', context_config: '{}' },
    { draft_id: planB, user_id: 'user', repository, name: 'App plan', status: 'executed', context_config: JSON.stringify({ epicLabel: 'base-epic' }),
      plan_json: JSON.stringify([10, 20].map(issue_number => ({ title: `Issue ${issue_number}`, body: PREFLIGHT_READY_BODY, implementation: 'x', issue_number }))) },
  ]);
  await database('plan_issues').insert([10, 20].map(issue_number => ({ draft_id: planB, repository, issue_number, status: 'pending' })));
});

test('implement_plan on a plan whose prerequisite has not landed dispatches nothing and reports waiting', async () => {
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  const result = await implement();
  const data = result.data as { status: string; waitingFor: Array<{ planId: string; repository: string; name: string; landedAt: null }>; started: number[] };
  assert.equal(result.status, 202);
  assert.equal(data.status, 'waiting');
  assert.deepEqual(data.waitingFor, [{ planId: planA, repository: 'acme/lib', name: 'Library plan', landedAt: null }]);
  assert.deepEqual(data.started, []);
  assert.deepEqual(dispatches, []);
  assert.equal((await database('mcp_records').where({ kind: 'issue_execution' })).length, 0, 'no issue is claimed');
  assert.equal(await core.getEpicExecutionQueue(planB), null);
  const plan = (await call('get_plan', { repository, planId: planB })).data as {
    dependsOnPlans: Array<{ planId: string; landedAt: string | null }>; waitingStart: { waiting: boolean; issues: number[]; waitingFor: Array<{ planId: string }> } };
  assert.deepEqual(plan.dependsOnPlans.map(prerequisite => [prerequisite.planId, prerequisite.landedAt]), [[planA, null]]);
  assert.equal(plan.waitingStart.waiting, true);
  assert.deepEqual(plan.waitingStart.issues, [10, 20]);
  assert.deepEqual(plan.waitingStart.waitingFor.map(prerequisite => prerequisite.planId), [planA]);
});

test('when the prerequisite lands the plan starts once, with the stored issues, models and settings', async () => {
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  await implement();
  // A second start replaces the stored one.
  await implement({ idempotencyKey: 'start-b-2', issues: [20, 10], ultrafixMaxCycles: 5 });
  assert.deepEqual(dispatches, []);
  await land(planA);
  await settle();
  assert.deepEqual(dispatches, [10], 'a sequential epic dispatches its head');
  const queue = await core.getEpicExecutionQueue(planB);
  assert.deepEqual(queue?.issues, [10, 20]);
  const issues = await database('plan_issues').where({ draft_id: planB }).orderBy('issue_number');
  assert.deepEqual(issues.map(issue => [issue.issue_number, issue.agent_alias, issue.model_name, Boolean(issue.run_ultrafix), issue.ultrafix_max_cycles]),
    [[10, 'test', 'model', true, 5], [20, 'test', 'model', true, 5]]);
  const settings = JSON.parse((await database('task_drafts').where({ draft_id: planB }).first()).context_config);
  assert.equal(settings.useEpic, true);
  assert.equal((await call('get_plan', { repository, planId: planB })).data.waitingStart, null);
  // A redelivered landing and the recovery sweep start nothing more.
  await land(planA);
  await core.reconcileEpicExecutionQueues();
  assert.deepEqual(dispatches, [10]);
  const started = await database('repository_events').where({ domain: 'epic_queue', type: 'started' });
  assert.equal(started.length, 1);
});

test('with two prerequisites the plan starts only after the second lands', async () => {
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA, planC] });
  await implement();
  await land(planC);
  await settle();
  assert.deepEqual(dispatches, []);
  await land(planA);
  await settle();
  assert.deepEqual(dispatches, [10]);
});

test('a start whose prerequisites have all landed behaves exactly as without prerequisites', async () => {
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  await land(planA);
  const result = await implement();
  const data = result.data as Record<string, unknown>;
  assert.equal(result.status, 202);
  assert.equal(data.executionMode, 'sequential');
  assert.deepEqual(data.started, [10]);
  assert.deepEqual(data.queued, [20]);
  assert.equal(data.status, undefined);
  assert.deepEqual(dispatches, [10]);
});

test('update_plan refuses a self-dependency and a cycle with a clear error, and changes nothing', async () => {
  await assert.rejects(call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planB] }),
    error => error instanceof McpError && error.code === 'PLAN_PREREQUISITE_SELF' && /itself/.test(error.message));
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-2', expectedRevision: 0, dependsOnPlans: [planA] });
  await assert.rejects(call('update_plan', { repository, planId: planA, idempotencyKey: 'deps-a-1', expectedRevision: 0, dependsOnPlans: [planB] }),
    error => error instanceof McpError && error.code === 'PLAN_PREREQUISITE_CYCLE' && /cycle/.test(error.message)
      && JSON.stringify((error.details as { cycle?: string[] }).cycle) === JSON.stringify([planA, planB, planA]));
  const planARow = await database('task_drafts').where({ draft_id: planA }).first('mcp_revision');
  assert.equal(Number(planARow.mcp_revision ?? 0), 0, 'the refused update rolled back');
  assert.deepEqual(await database('task_draft_dependencies').where({ draft_id: planA }), []);
  // create_plan validates its prerequisites the same way.
  await assert.rejects(call('create_plan', { repository, idempotencyKey: 'create-1', name: 'New', prompt: 'x', dependsOnPlans: ['20000000-0000-4000-8000-0000000000ff'] }),
    error => error instanceof McpError && error.code === 'PLAN_PREREQUISITE_NOT_FOUND');
});

test('delete_plan refuses a plan another plan depends on, listing the dependents', async () => {
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planC] });
  await database('task_drafts').where({ draft_id: planC }).update({ status: 'review' });
  await assert.rejects(call('delete_plan', { repository, planId: planC, idempotencyKey: 'delete-c-1' }),
    error => error instanceof McpError && error.code === 'PLAN_HAS_DEPENDENTS' && /App plan/.test(error.message));
  assert.ok(await database('task_drafts').where({ draft_id: planC }).first());
});

test('a refused automatic start leaves the plan not started, with one notification and one start_refused event', async () => {
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  await implement();
  // Issue #20 lost its acceptance criteria meanwhile: the preflight refuses the unattended start.
  await database('task_drafts').where({ draft_id: planB }).update({ plan_json: JSON.stringify([
    { title: 'Issue 10', body: PREFLIGHT_READY_BODY, implementation: 'x', issue_number: 10 },
    { title: 'Issue 20', body: 'Too short.', implementation: 'x', issue_number: 20 }]) });
  const refusalNotifications = async () => (await database('notification_events').where('deduplication_key', 'like', 'plan-start-refused:%')).length;
  const before = await refusalNotifications();
  await land(planA);
  await settle();
  assert.deepEqual(dispatches, []);
  const refused = await database('repository_events').where({ domain: 'plan', type: 'start_refused' });
  assert.equal(refused.length, 1);
  assert.equal(JSON.parse(refused[0].payload).code, 'PREFLIGHT_FAILED');
  assert.equal(await refusalNotifications() - before, 1, 'one Inbox notification');
  assert.equal((await call('get_plan', { repository, planId: planB })).data.waitingStart, null);
  assert.deepEqual((await database('plan_issues').where({ draft_id: planB })).map(issue => issue.status), ['pending', 'pending']);
});

test('the execution-queue route stores a waiting start, and the cancel route removes it', async () => {
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  const ownership = { verifyOwnership: async () => ({ authorized: true, draft: await database('task_drafts').where({ draft_id: planB }).first() }) };
  const req = { params: { id: planB }, user: { id: 'user', login: 'octo' }, body: { useEpic: true } };
  const res = response();
  await createQueueRemainingHandler(ownership)(req as never, res as never);
  assert.equal(res.statusCode, 202);
  const body = res.body as { status: string; waitingFor: Array<{ planId: string }> };
  assert.equal(body.status, 'waiting');
  assert.deepEqual(body.waitingFor.map(prerequisite => prerequisite.planId), [planA]);
  assert.equal(await core.getEpicExecutionQueue(planB), null);
  assert.deepEqual(dispatches, []);
  const stored = await core.getPendingPlanStart(planB);
  assert.equal(stored?.source, 'rest');
  assert.deepEqual(stored?.args, { useEpic: true });
  const cancel = response();
  await createCancelPendingStartHandler(ownership)({ params: { id: planB }, user: { id: 'user' } } as never, cancel as never);
  assert.deepEqual(cancel.body, { cancelled: true, waitingStart: null });
  assert.equal((await database('task_drafts').where({ draft_id: planB }).first()).pending_start, null);
});

test('cancel_plan_start removes the stored start; nothing starts when the prerequisite lands', async () => {
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  await implement();
  assert.deepEqual((await call('cancel_plan_start', { repository, planId: planB, idempotencyKey: 'cancel-b-1' })).data, { planId: planB, cancelled: true });
  await land(planA);
  await settle();
  assert.deepEqual(dispatches, []);
});

test('the implement route stores a waiting start, and the landing replays it through the route as the user who asked', async () => {
  core.setPlanStartRunner(restRunner);
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  const handler = createImplementIssueHandler({ verifyOwnership: (id, userId, fields) => verifyDraftOwnership(database, id, userId, fields) });
  const res = response();
  await handler({ params: { id: planB, issueNumber: '10' }, user: { id: 'user', login: 'octo' }, body: { agent_alias: 'test', model_name: 'model' } } as never, res as never);
  assert.equal(res.statusCode, 202);
  assert.equal((res.body as { status: string }).status, 'waiting');
  assert.equal((await database('plan_issues').where({ draft_id: planB, issue_number: 10 }).first()).status, 'pending');
  assert.deepEqual((await core.getPendingPlanStart(planB))?.args, { agent_alias: 'test', model_name: 'model', route: 'implement', issueNumber: 10 });
  await land(planA);
  await settle();
  assert.deepEqual(await database('repository_events').where({ domain: 'plan', type: 'start_refused' }).select('payload'), []);
  const started = await database('plan_issues').where({ draft_id: planB, issue_number: 10 }).first();
  assert.equal(started.status, 'processing');
  assert.equal(started.model_name, 'model');
  assert.equal(await core.getPendingPlanStart(planB), null);
});

test('a stored execution-queue start on a plan where nothing runs starts it when the prerequisite lands', async () => {
  core.setPlanStartRunner(restRunner);
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  const ownership = { verifyOwnership: async () => ({ authorized: true, draft: await database('task_drafts').where({ draft_id: planB }).first() }) };
  // The issues carry the models they were planned with.
  await database('plan_issues').where({ draft_id: planB }).update(models[0]);
  const res = response();
  await createQueueRemainingHandler(ownership)({ params: { id: planB }, user: { id: 'user', login: 'octo' }, body: { useEpic: true } } as never, res as never);
  assert.equal(res.statusCode, 202);
  await land(planA);
  await settle();
  assert.deepEqual(await database('repository_events').where({ domain: 'plan', type: 'start_refused' }).select('payload'), []);
  assert.equal((await database('plan_issues').where({ draft_id: planB, issue_number: 10 }).first()).status, 'processing', 'the first pending issue is dispatched');
  const queue = await core.getEpicExecutionQueue(planB);
  assert.deepEqual(queue?.issues, [10, 20], 'the remaining issues are queued behind it');
  assert.equal(queue?.useEpic, true);
  assert.equal(await core.getPendingPlanStart(planB), null);
  assert.equal(await core.getPlanStartClaim(planB), null);
});

test('the execution-queue route refuses to store a start that could not chain, before answering waiting', async () => {
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  const ownership = { verifyOwnership: async () => ({ authorized: true, draft: await database('task_drafts').where({ draft_id: planB }).first() }) };
  const unchained = response();
  await createQueueRemainingHandler(ownership)({ params: { id: planB }, user: { id: 'user', login: 'octo' }, body: { useEpic: false, autoMerge: false } } as never, unchained as never);
  assert.equal(unchained.statusCode, 409);
  assert.match((unchained.body as { error: string }).error, /auto-merge/);
  await database('plan_issues').where({ draft_id: planB }).update({ status: 'merged' });
  const nothingPending = response();
  await createQueueRemainingHandler(ownership)({ params: { id: planB }, user: { id: 'user', login: 'octo' }, body: { useEpic: true } } as never, nothingPending as never);
  assert.equal(nothingPending.statusCode, 409);
  assert.match((nothingPending.body as { error: string }).error, /no pending issues/);
  assert.equal(await core.getPendingPlanStart(planB), null, 'nothing is stored');
});

test('a stored REST start is refused when the requester\'s instance membership was revoked meanwhile', async () => {
  core.setPlanStartRunner(restRunner);
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  await database('instance_members').insert({ github_user_id: 'user', github_username: 'octo', role: 'member', source: 'local' });
  const handler = createImplementIssueHandler({ verifyOwnership: (id, userId, fields) => verifyDraftOwnership(database, id, userId, fields) });
  const res = response();
  await handler({ params: { id: planB, issueNumber: '10' }, user: { id: 'user', login: 'octo' }, authorization: { role: 'member', permissions: [], source: 'local' },
    body: { agent_alias: 'test', model_name: 'model' } } as never, res as never);
  assert.equal(res.statusCode, 202);
  assert.equal((await core.getPendingPlanStart(planB))?.requestedBy.membershipSource, 'local');
  // The member is removed; the plan still belongs to their user ID.
  await database('instance_members').where({ github_user_id: 'user' }).delete();
  await land(planA);
  await settle();
  const refused = await database('repository_events').where({ domain: 'plan', type: 'start_refused' }).select('payload');
  assert.equal(refused.length, 1);
  assert.equal(JSON.parse(refused[0].payload).code, 'ACCESS_REVOKED');
  assert.equal((await database('plan_issues').where({ draft_id: planB, issue_number: 10 }).first()).status, 'pending', 'nothing was dispatched');
});

test('a stored REST start runs when the requester is still a member', async () => {
  core.setPlanStartRunner(restRunner);
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  await database('instance_members').insert({ github_user_id: 'user', github_username: 'octo', role: 'member', source: 'local' });
  const handler = createImplementIssueHandler({ verifyOwnership: (id, userId, fields) => verifyDraftOwnership(database, id, userId, fields) });
  await handler({ params: { id: planB, issueNumber: '10' }, user: { id: 'user', login: 'octo' }, authorization: { role: 'member', permissions: [], source: 'local' },
    body: { agent_alias: 'test', model_name: 'model' } } as never, response() as never);
  await land(planA);
  await settle();
  assert.deepEqual(await database('repository_events').where({ domain: 'plan', type: 'start_refused' }).select('payload'), []);
  assert.equal((await database('plan_issues').where({ draft_id: planB, issue_number: 10 }).first()).status, 'processing');
});

test('an MCP start keyed on its claim runs once: a recovered claim replays the receipt instead of starting again', async () => {
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  await implement();
  const request = (await core.getPendingPlanStart(planB))!;
  await land(planA);
  await settle();
  assert.deepEqual(dispatches, [10]);
  dispatches.length = 0;
  await database('plan_issues').where({ draft_id: planB }).update({ status: 'pending' });
  await database('epic_execution_queues').where({ draft_id: planB }).delete();
  // The process stopped after this call dispatched and before the claim was released: the recovery reruns the same execution.
  const claimId = (await database('mcp_operations').where('idempotency_key', 'like', 'plan-start-%').first('idempotency_key')).idempotency_key.slice('plan-start-'.length);
  await runStoredMcpStart(planB, request, { claimId, recovered: true });
  assert.deepEqual(dispatches, [], 'the recorded receipt is replayed; nothing is dispatched again');
});

test('an MCP claim interrupted before dispatch is recovered by the sweep and starts the plan once', async () => {
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  await implement();
  core.uninstallPlanPrerequisiteStarts();
  await land(planA);
  const row = await database('task_drafts').where({ draft_id: planB }).first('pending_start');
  await database('task_drafts').where({ draft_id: planB }).update({ pending_start: JSON.stringify({ ...JSON.parse(row.pending_start),
    claim: { id: 'claim-before-dispatch', claimedAt: new Date(Date.now() - core.PLAN_START_CLAIM_LEASE_MS - 1000).toISOString(), pendingIssues: [10, 20], executionId: null } }) });
  await core.reconcileEpicExecutionQueues();
  assert.deepEqual(dispatches, [10]);
  assert.equal(await core.getPlanStartClaim(planB), null);
  assert.ok(await database('mcp_operations').where({ idempotency_key: 'plan-start-claim-before-dispatch' }).first());
  await core.reconcileEpicExecutionQueues();
  assert.deepEqual(dispatches, [10]);
});

const revisionOf = async (draftId: string) => Number((await database('task_drafts').where({ draft_id: draftId }).first('mcp_revision')).mcp_revision ?? 0);

test('a prerequisite added while an admitted start is under way is refused, not skipped by the start', async () => {
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  await land(planA);
  let edit: unknown = null;
  onDispatch = async () => {
    onDispatch = null;
    edit = await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-2', expectedRevision: await revisionOf(planB), dependsOnPlans: [planA, planC] })
      .then(() => 'changed', (error: { code?: string }) => error.code);
  };
  await implement();
  assert.equal(edit, 'PLAN_START_IN_PROGRESS');
  assert.deepEqual(dispatches, [10]);
  assert.deepEqual((await core.listPlanPrerequisites(planB)).map(prerequisite => prerequisite.planId), [planA]);
});

test('a second start refused before dispatch keeps the admission of a first start still under way', async () => {
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  await land(planA);
  let second: unknown = null;
  let edit: unknown = null;
  onDispatch = async () => {
    onDispatch = null;
    // While the first start is dispatching, a second start of the same issue passes the waiting branch and is refused.
    second = await implement({ idempotencyKey: 'start-b-2', issues: [10] }).then(() => 'started', (error: { code?: string }) => error.code);
    edit = await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-2', expectedRevision: await revisionOf(planB), dependsOnPlans: [planA, planC] })
      .then(() => 'changed', (error: { code?: string }) => error.code);
  };
  await implement({ issues: [10] });
  assert.equal(second, 'IMPLEMENTATION_ALREADY_REQUESTED');
  assert.equal(edit, 'PLAN_START_IN_PROGRESS', 'the refused second start did not lift the first start\'s admission');
  assert.deepEqual(dispatches, [10]);
  assert.deepEqual((await core.listPlanPrerequisites(planB)).map(prerequisite => prerequisite.planId), [planA]);
});

/**
 * A stored direct MCP start of issues 10 and 20 whose automatic start dispatched 10 and stopped
 * before 20; returns a function that lets the stopped claim's lease lapse.
 */
async function interruptAfterFirstDispatch(): Promise<() => Promise<void>> {
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  await implement({ useEpic: false, autoMerge: false, runUltrafix: false });
  core.uninstallPlanPrerequisiteStarts();
  await land(planA);
  const request = (await core.getPendingPlanStart(planB))!;
  const row = await database('task_drafts').where({ draft_id: planB }).first('pending_start');
  const claimed = (claimedAt: number) => JSON.stringify({ ...JSON.parse(row.pending_start),
    claim: { id: 'claim-partial', claimedAt: new Date(claimedAt).toISOString(), pendingIssues: [10, 20], executionId: null } });
  await database('task_drafts').where({ draft_id: planB }).update({ pending_start: claimed(Date.now()) });
  // The automatic start dispatches issue 10, then its process stops before issue 20 is dispatched.
  let stopped = false;
  onDispatch = async () => {
    if (dispatches.length === 1) { stopped = true; await new Promise(() => {}); }
  };
  void runStoredMcpStart(planB, request, { claimId: 'claim-partial', recovered: false });
  for (let attempt = 0; attempt < 100 && !stopped; attempt++) await settle();
  assert.equal(stopped, true);
  onDispatch = null;
  assert.deepEqual(dispatches, [10]);
  assert.ok(await database('mcp_records').where({ kind: 'issue_execution', id: `${planB}:20` }).first(), 'the interrupted call holds issue 20\'s receipt');
  return async () => {
    await database('task_drafts').where({ draft_id: planB }).update({ pending_start: claimed(Date.now() - core.PLAN_START_CLAIM_LEASE_MS - 1000) });
  };
}

test('a direct MCP start interrupted after its first dispatch starts the issue it left once recovered, under its own receipt', async () => {
  const lapse = await interruptAfterFirstDispatch();
  await lapse();
  assert.equal(await core.startWaitingPlan(planB), 'started');
  assert.deepEqual(dispatches, [10, 20], 'issue 20 is started; issue 10 is not started again');
  assert.equal(await core.getPlanStartClaim(planB), null);
  assert.deepEqual(await database('repository_events').where({ domain: 'plan', type: 'start_refused' }).select('payload'), []);
  await core.reconcileEpicExecutionQueues();
  assert.deepEqual(dispatches, [10, 20]);
});

/** Recovers the interrupted start while its replay is refused, then starts issue 20 again with valid authorization. */
async function recoverRefusedThenRestart(expectedCode: string): Promise<void> {
  assert.equal(await core.startWaitingPlan(planB), 'refused');
  assert.deepEqual(dispatches, [10], 'the refused replay dispatches nothing');
  assert.equal(await core.getPlanStartClaim(planB), null);
  assert.equal(await database('mcp_records').where({ kind: 'issue_execution', id: `${planB}:20` }).first(), undefined,
    'the receipt of the issue the interrupted start never dispatched is released');
  assert.ok(await database('mcp_records').where({ kind: 'issue_execution', id: `${planB}:10` }).first(), 'the dispatched issue keeps its receipt');
  const refusals = await database('repository_events').where({ domain: 'plan', type: 'start_refused' }).select('payload');
  assert.equal(refusals.length, 1);
  const payload = JSON.parse(refusals[0].payload) as { code: string; reason: string };
  assert.equal(payload.code, expectedCode);
  assert.match(payload.reason, /#20 did not start and can be started again/);
  // With valid authorization, the owner starts issue 20 again.
  setMcpStartContext(async () => ({ deps, catalog: tools }));
  await call('implement_plan', { repository, planId: planB, idempotencyKey: 'start-b-again', issues: [20], models, useEpic: false, autoMerge: false, runUltrafix: false });
  assert.deepEqual(dispatches, [10, 20]);
}

test('an interrupted direct MCP start whose grant was revoked meanwhile releases the issues it left, so they can be started again', async () => {
  const lapse = await interruptAfterFirstDispatch();
  await lapse();
  const restore = policy.principalForStoredRequest;
  policy.principalForStoredRequest = async () => { throw new McpError('ACCESS_REVOKED', 'The MCP grant that requested this start has expired or was revoked; request the start again.', 403); };
  try {
    await recoverRefusedThenRestart('ACCESS_REVOKED');
  } finally {
    policy.principalForStoredRequest = restore;
  }
});

test('an interrupted direct MCP start recovered while MCP is turned off releases the issues it left, so they can be started again', async () => {
  const lapse = await interruptAfterFirstDispatch();
  await lapse();
  setMcpStartContext(async () => ({ deps, catalog: tools, active: false }));
  await recoverRefusedThenRestart('MCP_UNAVAILABLE');
});

/** Recovers the interrupted start in a process where MCP was never initialized: it is deferred, its claim and receipts kept. */
async function deferWhileMcpUninitialized(): Promise<void> {
  const lapse = await interruptAfterFirstDispatch();
  await lapse();
  // What the server's resolver returns while MCP was never initialized in this process (turned off since it started).
  setMcpStartContext(async () => null);
  assert.equal(await core.startWaitingPlan(planB), 'deferred');
  assert.deepEqual(dispatches, [10]);
  assert.equal((await core.getPlanStartClaim(planB))?.id, 'claim-partial', 'the claim, and the release it owes, stays stored');
  assert.ok(await database('mcp_records').where({ kind: 'issue_execution', id: `${planB}:20` }).first());
  assert.deepEqual(await database('repository_events').where({ domain: 'plan', type: 'start_refused' }).select('payload'), []);
  // The sweep tries it again, and defers it again while no store is available.
  await core.startReadyWaitingPlans();
  assert.equal((await core.getPlanStartClaim(planB))?.id, 'claim-partial');
}

test('F13: an interrupted direct MCP start recovered where MCP was never initialized is deferred; once MCP is on it starts the issue it left', async () => {
  await deferWhileMcpUninitialized();
  setMcpStartContext(async () => ({ deps, catalog: tools }));
  assert.equal(await core.startWaitingPlan(planB), 'started');
  assert.deepEqual(dispatches, [10, 20]);
  assert.equal(await core.getPlanStartClaim(planB), null);
});

test('F13: an interrupted start deferred where MCP was never initialized releases its receipts once a store exists, even while MCP stays off', async () => {
  await deferWhileMcpUninitialized();
  setMcpStartContext(async () => ({ deps, catalog: tools, active: false }));
  await recoverRefusedThenRestart('MCP_UNAVAILABLE');
});

test('F13: without receipts left to release, a start recovered where MCP was never initialized is refused, not deferred', async () => {
  const lapse = await interruptAfterFirstDispatch();
  await lapse();
  await database('mcp_records').where({ kind: 'issue_execution', id: `${planB}:20` }).delete();
  setMcpStartContext(async () => null);
  assert.equal(await core.startWaitingPlan(planB), 'refused');
  assert.equal(await core.getPlanStartClaim(planB), null);
  const refusals = await database('repository_events').where({ domain: 'plan', type: 'start_refused' }).select('payload');
  assert.equal(JSON.parse(refusals[0].payload).code, 'MCP_UNAVAILABLE');
});

/**
 * F1: a stored direct MCP start of issues 10 and 20 whose automatic start took its receipts and stopped before
 * dispatching anything; returns a function that lets the stopped claim's lease lapse.
 */
async function interruptBeforeFirstDispatch(): Promise<() => Promise<void>> {
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  await implement({ useEpic: false, autoMerge: false, runUltrafix: false });
  core.uninstallPlanPrerequisiteStarts();
  await land(planA);
  const request = (await core.getPendingPlanStart(planB))!;
  const row = await database('task_drafts').where({ draft_id: planB }).first('pending_start');
  const claimed = (claimedAt: number) => JSON.stringify({ ...JSON.parse(row.pending_start),
    claim: { id: 'claim-zero', claimedAt: new Date(claimedAt).toISOString(), pendingIssues: [10, 20], executionId: null } });
  await database('task_drafts').where({ draft_id: planB }).update({ pending_start: claimed(Date.now()) });
  let stopped = false;
  onDispatch = async () => { stopped = true; await new Promise(() => {}); };
  void runStoredMcpStart(planB, request, { claimId: 'claim-zero', recovered: false });
  for (let attempt = 0; attempt < 100 && !stopped; attempt++) await settle();
  assert.equal(stopped, true);
  onDispatch = null;
  assert.deepEqual(dispatches, []);
  for (const issue of [10, 20]) {
    assert.ok(await database('mcp_records').where({ kind: 'issue_execution', id: `${planB}:${issue}` }).first(), `the interrupted call holds issue ${issue}'s receipt`);
  }
  return async () => {
    const lapsed = Date.now() - core.PLAN_START_CLAIM_LEASE_MS - 1000;
    await database('task_drafts').where({ draft_id: planB }).update({ pending_start: claimed(lapsed) });
    // The interrupted call was accepted as long ago as its claim was taken.
    await database('mcp_operations').where({ idempotency_key: 'plan-start-claim-zero' }).update({ accepted_at: lapsed });
  };
}

test('F1: a direct MCP start interrupted before any dispatch releases its receipts when recovered, so the plan can be started again', async () => {
  const lapse = await interruptBeforeFirstDispatch();
  await lapse();
  assert.equal(await core.startWaitingPlan(planB), 'refused', 'the interrupted call\'s unknown outcome is reported as a refusal');
  assert.deepEqual(dispatches, []);
  assert.equal(await core.getPlanStartClaim(planB), null);
  for (const issue of [10, 20]) {
    assert.equal(await database('mcp_records').where({ kind: 'issue_execution', id: `${planB}:${issue}` }).first(), undefined,
      `the receipt of never-dispatched issue ${issue} is released`);
  }
  assert.equal((await database('repository_events').where({ domain: 'plan', type: 'start_refused' })).length, 1);
  // The owner starts the plan again: nothing refuses it as already requested.
  await call('implement_plan', { repository, planId: planB, idempotencyKey: 'start-b-again', issues: [10, 20], models, useEpic: false, autoMerge: false, runUltrafix: false });
  assert.deepEqual(dispatches, [10, 20]);
});

test('F1: a zero-dispatch recovery keeps a receipt that belongs to another operation', async () => {
  const lapse = await interruptBeforeFirstDispatch();
  await lapse();
  const foreign = JSON.stringify({ operationId: 'another-operation' });
  await database('mcp_records').where({ kind: 'issue_execution', id: `${planB}:20` }).update({ value: foreign });
  assert.equal(await core.startWaitingPlan(planB), 'refused');
  assert.equal(await database('mcp_records').where({ kind: 'issue_execution', id: `${planB}:10` }).first(), undefined);
  assert.equal((await database('mcp_records').where({ kind: 'issue_execution', id: `${planB}:20` }).first())?.value, foreign);
});

test('F1: a zero-dispatch recovery where MCP was never initialized is deferred while its receipts cannot be released', async () => {
  const lapse = await interruptBeforeFirstDispatch();
  await lapse();
  setMcpStartContext(async () => null);
  assert.equal(await core.startWaitingPlan(planB), 'deferred');
  assert.equal((await core.getPlanStartClaim(planB))?.id, 'claim-zero', 'the claim, and the release it owes, stays stored');
  assert.ok(await database('mcp_records').where({ kind: 'issue_execution', id: `${planB}:10` }).first());
  assert.deepEqual(await database('repository_events').where({ domain: 'plan', type: 'start_refused' }).select('payload'), []);
  // Once a store exists the receipts are released before the refusal is recorded.
  setMcpStartContext(async () => ({ deps, catalog: tools, active: false }));
  assert.equal(await core.startWaitingPlan(planB), 'refused');
  assert.equal(await database('mcp_records').where({ kind: 'issue_execution', id: `${planB}:10` }).first(), undefined);
  assert.equal(await database('mcp_records').where({ kind: 'issue_execution', id: `${planB}:20` }).first(), undefined);
  setMcpStartContext(async () => ({ deps, catalog: tools }));
  await call('implement_plan', { repository, planId: planB, idempotencyKey: 'start-b-again', issues: [10, 20], models, useEpic: false, autoMerge: false, runUltrafix: false });
  assert.deepEqual(dispatches, [10, 20]);
});

test('a start refused after the waiting branch admitted it lets the plan\'s prerequisites change again', async () => {
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  await land(planA);
  await database('task_drafts').where({ draft_id: planB }).update({ plan_json: JSON.stringify([
    { title: 'Issue 10', body: 'Too short.', implementation: 'x', issue_number: 10 },
    { title: 'Issue 20', body: 'Too short.', implementation: 'x', issue_number: 20 }]) });
  await assert.rejects(implement(), (error: { code?: string }) => error.code === 'PREFLIGHT_FAILED');
  assert.deepEqual(dispatches, []);
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-2', expectedRevision: await revisionOf(planB), dependsOnPlans: [planA, planC] });
  assert.deepEqual((await core.listPlanPrerequisites(planB)).map(prerequisite => prerequisite.planId), [planA, planC]);
  // The REST implement route releases its admission on a refusal too.
  await database('task_drafts').where({ draft_id: planB }).update({ start_admission: null });
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-3', expectedRevision: await revisionOf(planB), dependsOnPlans: [planA] });
  const handler = createImplementIssueHandler({ verifyOwnership: (id, userId, fields) => verifyDraftOwnership(database, id, userId, fields) });
  const refused = response();
  await handler({ params: { id: planB, issueNumber: '10' }, user: { id: 'user', login: 'octo' }, body: { agent_alias: 'test', model_name: 'model', useEpic: false, epicOnComplete: 'merge' } } as never, refused as never);
  assert.equal(refused.statusCode, 400);
  assert.equal((await database('task_drafts').where({ draft_id: planB }).first('start_admission')).start_admission, null);
});

test('plan prerequisites and dependents outside the caller\'s grant are counted but not described', async () => {
  // Set up through a grant covering both repositories: the app plan waits for the library plan.
  await call('update_plan', { repository, planId: planB, idempotencyKey: 'deps-b-1', expectedRevision: 0, dependsOnPlans: [planA] });
  const appOnly = grantFor([repository]);
  const hidden = { hidden: true, planId: null, name: null, repository: null, landedAt: null };
  const read = (await callAs(appOnly, 'get_plan', { repository, planId: planB })).data as { dependsOnPlans: unknown[] };
  assert.deepEqual(read.dependsOnPlans, [hidden]);
  const waiting = (await callAs(appOnly, 'implement_plan', { repository, planId: planB, idempotencyKey: 'start-b-narrow', issues: [10, 20], models, useEpic: true })).data as {
    status: string; waitingFor: unknown[]; message: string };
  assert.equal(waiting.status, 'waiting', 'the plan still waits for it');
  assert.deepEqual(waiting.waitingFor, [hidden]);
  assert.doesNotMatch(waiting.message, /Library plan|acme\/lib|20000000-0000-4000-8000-00000000000a/);
  const state = (await callAs(appOnly, 'get_plan', { repository, planId: planB })).data as { waitingStart: { waitingFor: unknown[] } };
  assert.deepEqual(state.waitingStart.waitingFor, [hidden]);
  // The waiting event is in the app repository's journal, which the narrow grant reads: it counts the library plan without naming it.
  const events = await listRepositoryEventsAfterCursor({ db: database, repository, fromStart: true, domains: ['plan'], types: ['waiting'] });
  assert.equal(events.events.length, 1);
  assert.deepEqual(events.events[0].payload, { waitingFor: [], waitingForElsewhere: 1, source: 'mcp', replaced: false });
  assert.doesNotMatch(JSON.stringify(events.events), /20000000-0000-4000-8000-00000000000a|acme\/lib|Library plan/);
  // The grant covering both still sees the details.
  const full = (await call('get_plan', { repository, planId: planB })).data as { dependsOnPlans: Array<{ planId: string }> };
  assert.deepEqual(full.dependsOnPlans.map(prerequisite => prerequisite.planId), [planA]);
  // Deleting the library plan through a library-only grant is refused without describing the app plan.
  await database('task_drafts').where({ draft_id: planA }).update({ status: 'review' });
  await assert.rejects(callAs(grantFor(['acme/lib']), 'delete_plan', { repository: 'acme/lib', planId: planA, idempotencyKey: 'delete-a-1' }),
    error => error instanceof McpError && error.code === 'PLAN_HAS_DEPENDENTS' && !/App plan|acme\/repo/.test(error.message)
      && JSON.stringify((error.details as { dependents?: unknown[] }).dependents) === JSON.stringify([hidden]));
  // A cycle through the library plan names it only as a plan outside the grant.
  await call('update_plan', { repository: 'acme/lib', planId: planA, idempotencyKey: 'deps-a-1', expectedRevision: await revisionOf(planA), dependsOnPlans: [planC] });
  await assert.rejects(callAs(appOnly, 'update_plan', { repository, planId: planC, idempotencyKey: 'deps-c-1', expectedRevision: await revisionOf(planC), dependsOnPlans: [planB] }),
    error => error instanceof McpError && error.code === 'PLAN_PREREQUISITE_CYCLE' && !error.message.includes(planA)
      && JSON.stringify((error.details as { cycle?: unknown[] }).cycle) === JSON.stringify([planC, planB, null, planC]));
});

/** Deferred generation (`onPrerequisitesLanded`): a follow-up plan with a brief and no items, generated when plan A lands. */
const planD = '20000000-0000-4000-8000-00000000000d';
const FOLLOW_UP_ITEMS = [{ title: 'Follow-up one', body: PREFLIGHT_READY_BODY, implementation: 'x' }, { title: 'Follow-up two', body: PREFLIGHT_READY_BODY, implementation: 'y' }];
let deferredGenerations = 0;
/** The stubbed generator: the plan's items, left at review as generatePlan leaves it. */
const stubGenerate: core.DeferredPlanGenerator = async ({ draftId }) => {
  deferredGenerations++;
  await database('task_drafts').where({ draft_id: draftId, status: 'generating' }).update({ plan_json: JSON.stringify(FOLLOW_UP_ITEMS), status: 'review' });
};
/** Stub only the publication I/O; commit the exact claim receipt as executeDraft does. */
const stubPublish: core.DeferredPlanPublisher = async (draftId, userId, correlationId, claim) => {
  const { assertDeferredPublicationClaim, parseContextConfig } = await import('../../core/src/services/taskExecutionPublication.js');
  const { buildExecutionContextConfig } = await import('../../core/src/services/taskExecutionService.js');
  assert.equal(claim.deferred.runId, correlationId);
  const results = [30, 40].map((number, index) => ({ number, title: FOLLOW_UP_ITEMS[index].title, url: `https://github.com/${repository}/issues/${number}` }));
  await database.transaction(async trx => {
    const draft = await assertDeferredPublicationClaim(trx, draftId, userId, claim);
    const config = buildExecutionContextConfig(parseContextConfig(draft.context_config), results, []);
    await trx('plan_issues').insert(results.map(({ number: issue_number }) => ({ draft_id: draftId, repository, issue_number, status: 'pending' })));
    await trx('task_drafts').where({ draft_id: draftId }).update({ status: 'executed',
      plan_json: JSON.stringify(FOLLOW_UP_ITEMS.map((item, index) => ({ ...item, issue_number: results[index].number }))),
      context_config: JSON.stringify({ ...config, deferredPublicationReceipt: { ...claim.deferred } }) });
  });
  return { success: true, results };
};

async function insertFollowUpPlan(): Promise<void> {
  await database('task_drafts').insert({ draft_id: planD, user_id: 'user', repository, name: 'Follow-up plan', status: 'draft',
    // The epic label the stubbed dispatch would record (as plan B's fixture has it).
    initial_prompt: 'Build the follow-up once the library plan has landed.', context_config: JSON.stringify({ epicLabel: 'base-epic' }) });
  deferredGenerations = 0;
  core.setDeferredGenerationDependencies({ generate: stubGenerate, publish: stubPublish });
  core.uninstallDeferredPlanGeneration();
  core.installDeferredPlanGeneration();
}

test('generate_and_start through MCP: when the prerequisite lands the plan is generated, published and started through implement_plan with the stored settings', async () => {
  await insertFollowUpPlan();
  const saved = (await call('update_plan', { repository, planId: planD, idempotencyKey: 'defer-d-1', expectedRevision: 0, dependsOnPlans: [planA],
    onPrerequisitesLanded: 'generate_and_start', executionSettings: { models, useEpic: true, runUltrafix: true, ultrafixMaxCycles: 4 } })).data as Record<string, unknown>;
  assert.equal(saved.onPrerequisitesLanded, 'generate_and_start');
  assert.deepEqual(saved.executionSettings, { models, useEpic: true, runUltrafix: true, ultrafixMaxCycles: 4 });
  await land(planA);
  await core.deferredPlanGenerationIdle();
  await settle();
  assert.equal(deferredGenerations, 1);
  assert.deepEqual(dispatches, [30], 'a sequential epic dispatches its head');
  assert.deepEqual((await core.getEpicExecutionQueue(planD))?.issues, [30, 40]);
  const issues = await database('plan_issues').where({ draft_id: planD }).orderBy('issue_number');
  assert.deepEqual(issues.map(issue => [issue.issue_number, issue.agent_alias, issue.model_name, Boolean(issue.run_ultrafix), issue.ultrafix_max_cycles]),
    [[30, 'test', 'model', true, 4], [40, 'test', 'model', true, 4]]);
  const plan = (await call('get_plan', { repository, planId: planD })).data as Record<string, unknown>;
  assert.equal(plan.onPrerequisitesLanded, 'generate_and_start');
  assert.equal((plan.deferredGeneration as { step: string }).step, 'done', 'the start ran');
  assert.equal(plan.waitingStart, null);
  const completed = JSON.parse((await database('task_drafts').where({ draft_id: planD }).first()).context_config);
  assert.deepEqual(completed.deferredPublicationReceipt, {
    runId: completed.deferredGeneration.runId, publishingAt: completed.deferredGeneration.publishingAt,
  });
  assert.deepEqual(completed.executionResults.map((result: { number: number }) => result.number), [30, 40]);
  assert.equal(typeof completed.executedAt, 'string');
  const events = await database('repository_events').where({ domain: 'plan', plan_id: planD }).orderBy('seq').select('type');
  assert.deepEqual(events.map(event => event.type), ['generation_started', 'generated']);
  // The recovery sweep generates, publishes and starts nothing more.
  await core.reconcileEpicExecutionQueues();
  await core.deferredPlanGenerationIdle();
  assert.equal(deferredGenerations, 1);
  assert.deepEqual(dispatches, [30]);
});

test('create_plan and update_plan refuse generate_and_start without execution settings, and either value without prerequisites', async () => {
  await insertFollowUpPlan();
  await assert.rejects(call('update_plan', { repository, planId: planD, idempotencyKey: 'defer-d-1', expectedRevision: 0, dependsOnPlans: [planA], onPrerequisitesLanded: 'generate_and_start' }),
    error => error instanceof McpError && error.code === 'PLAN_EXECUTION_SETTINGS_REQUIRED');
  assert.equal((await database('task_draft_dependencies').where({ draft_id: planD })).length, 0, 'the refused update changed nothing');
  for (const onPrerequisitesLanded of ['generate', 'generate_and_start']) {
    await assert.rejects(call('update_plan', { repository, planId: planD, idempotencyKey: `defer-d-${onPrerequisitesLanded}`, expectedRevision: 0, onPrerequisitesLanded,
      executionSettings: { models } }), error => error instanceof McpError && error.code === 'PLAN_DEFERRED_GENERATION_NO_PREREQUISITES');
    await assert.rejects(call('create_plan', { repository, idempotencyKey: `create-${onPrerequisitesLanded}`, name: 'No prerequisites', prompt: 'Something', onPrerequisitesLanded,
      executionSettings: { models } }), error => error instanceof McpError && error.code === 'PLAN_DEFERRED_GENERATION_NO_PREREQUISITES');
  }
  // With a prerequisite, create_plan accepts it and get_plan returns it.
  const created = (await call('create_plan', { repository, idempotencyKey: 'create-ok', name: 'Deferred', prompt: 'Something to build',
    dependsOnPlans: [planA], onPrerequisitesLanded: 'generate' })).data as { planId: string; onPrerequisitesLanded: string };
  assert.equal(created.onPrerequisitesLanded, 'generate');
  assert.equal(((await call('get_plan', { repository, planId: created.planId })).data as { onPrerequisitesLanded: string }).onPrerequisitesLanded, 'generate');
  // Removing the last prerequisite of a deferred plan is refused.
  await assert.rejects(call('update_plan', { repository, planId: created.planId, idempotencyKey: 'drop-deps', expectedRevision: await revisionOf(created.planId), dependsOnPlans: [] }),
    error => error instanceof McpError && error.code === 'PLAN_DEFERRED_GENERATION_NO_PREREQUISITES');
});

test('the REST plan route saves the setting and refuses generate_and_start without chaining execution settings or without prerequisites', async () => {
  await insertFollowUpPlan();
  const routes = (await import('../routes/plannerRoutes.js')).createPlannerRoutes({ db: database, repositoryScope: async (value: string) => value } as never);
  const put = async (body: Record<string, unknown>) => {
    const res = response();
    await routes.updateDraft({ params: { id: planD }, user: { id: 'user', login: 'octo' }, body } as never, res as never);
    return res;
  };
  const noPrerequisites = await put({ onPrerequisitesLanded: 'generate' });
  assert.equal(noPrerequisites.statusCode, 409);
  assert.equal((noPrerequisites.body as { code: string }).code, 'PLAN_DEFERRED_GENERATION_NO_PREREQUISITES');
  const noSettings = await put({ dependsOnPlans: [planA], onPrerequisitesLanded: 'generate_and_start' });
  assert.equal(noSettings.statusCode, 400);
  assert.equal((noSettings.body as { code: string }).code, 'PLAN_EXECUTION_SETTINGS_REQUIRED');
  const noChaining = await put({ dependsOnPlans: [planA], onPrerequisitesLanded: 'generate_and_start', executionSettings: { models } });
  assert.equal((noChaining.body as { code: string }).code, 'PLAN_EXECUTION_SETTINGS_REQUIRED');
  // Policies the REST start cannot run are refused, not saved and dropped when the plan starts.
  for (const unsupported of [{ epicExecution: 'parallel' }, { epicExecution: 'graph', epicAdvanceOn: 'terminal' }]) {
    const refused = await put({ dependsOnPlans: [planA], onPrerequisitesLanded: 'generate_and_start', executionSettings: { models, useEpic: true, ...unsupported } });
    assert.equal(refused.statusCode, 400);
    assert.equal((refused.body as { code: string }).code, 'PLAN_DEFERRED_GENERATION_INVALID');
    assert.match((refused.body as { error: string }).error, /not supported/);
  }
  const saved = await put({ dependsOnPlans: [planA], onPrerequisitesLanded: 'generate_and_start', executionSettings: { models, useEpic: true } });
  assert.equal(saved.statusCode, 200);
  assert.equal((saved.body as { onPrerequisitesLanded: string }).onPrerequisitesLanded, 'generate_and_start');
  const config = JSON.parse((await database('task_drafts').where({ draft_id: planD }).first()).context_config);
  assert.equal(config.useEpic, true);
  assert.deepEqual(config.executionModels, models);
  assert.equal(config.deferredStartRequestedBy.source, 'rest');
});

for (const epicAdvanceOn of ['merged', 'terminal'] as const) {
  test(`generate_and_start through REST: a sequential epic saved to advance on ${epicAdvanceOn} starts with that policy`, async () => {
    core.setPlanStartRunner(restRunner);
    await insertFollowUpPlan();
    // The published issues carry the model they were planned with (no instance default model in this test).
    core.setDeferredGenerationDependencies({ publish: async (draftId, userId, correlationId, claim) => {
      const result = await stubPublish(draftId, userId, correlationId, claim);
      await database('plan_issues').where({ draft_id: draftId }).update(models[0]);
      return result;
    } });
    const routes = (await import('../routes/plannerRoutes.js')).createPlannerRoutes({ db: database, repositoryScope: async (value: string) => value } as never);
    const res = response();
    await routes.updateDraft({ params: { id: planD }, user: { id: 'user', login: 'octo' }, body: { dependsOnPlans: [planA], onPrerequisitesLanded: 'generate_and_start',
      executionSettings: { models, useEpic: true, epicExecution: 'sequential', epicAdvanceOn } } } as never, res as never);
    assert.equal(res.statusCode, 200);
    await land(planA);
    await core.deferredPlanGenerationIdle();
    await settle();
    assert.deepEqual(await database('repository_events').where({ domain: 'plan', type: 'start_refused' }).select('payload'), []);
    assert.equal((await database('plan_issues').where({ draft_id: planD, issue_number: 30 }).first()).status, 'processing', 'the epic head is dispatched');
    const queue = await core.getEpicExecutionQueue(planD);
    assert.deepEqual(queue?.issues, [30, 40]);
    assert.equal(queue?.advanceOn, epicAdvanceOn, 'the stored advancement policy reaches the queue');
  });
}

test('the REST implement route keeps its default advancement when the request omits epicAdvanceOn', async () => {
  const handler = createImplementIssueHandler({ verifyOwnership: (id, userId, fields) => verifyDraftOwnership(database, id, userId, fields) });
  const res = response();
  await handler({ params: { id: planB, issueNumber: '10' }, user: { id: 'user', login: 'octo' },
    body: { agent_alias: 'test', model_name: 'model', useEpic: true, acknowledgePreflight: true } } as never, res as never);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal((await core.getEpicExecutionQueue(planB))?.advanceOn, 'terminal');
});
