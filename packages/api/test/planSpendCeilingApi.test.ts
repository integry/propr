import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Request, Response } from 'express';
import type { McpPolicy, McpPrincipal } from '../mcp/policy.js';
import type { McpTool, ToolDeps } from '../mcp/tools.js';

/**
 * The plan spend ceiling through the API: `implement_plan` with `maxPlanCostUsd` stores it,
 * `get_plan` and the REST plan read return it with the spend, a start of a plan at its ceiling
 * is refused, `resume_plan` is refused until the ceiling is raised, a manual pause stays
 * distinguishable, and a spend-ceiling pause raises one Inbox notification for the owner.
 */
const root = await mkdtemp(path.join(tmpdir(), 'propr-plan-ceiling-'));
process.env.DATA_DIR = root;
process.env.DB_FILENAME = path.join(root, 'test.sqlite');
const eventPublisher = await import('../../core/src/utils/eventPublisher.js');
await mock.module('../../core/src/utils/eventPublisher.js', { namedExports: { ...eventPublisher,
  getEventPublisher: () => ({ publishActivity: async () => true, publishNotificationUpdate: async () => true }),
} });
const core = await import('@propr/core');
// Plan starts record the issue's remaining plan budget (and any run cost cap) in Redis; keep it out of the test.
const planBudgets: Array<{ issueNumber: number; remainingUsd: number | null }> = [];
await mock.module('@propr/core', { namedExports: { ...core,
  storeIssuePlanBudget: async (_repository: string, issueNumber: number, remainingUsd: number | null) => { planBudgets.push({ issueNumber, remainingUsd }); },
  storeIssueCostCapOverride: async () => undefined,
  loadAgents: async () => [{ enabled: true, alias: 'test', supportedModels: ['model'] }],
  loadSyntheticAgents: async () => [],
  // A first epic start creates the epic PR; GitHub stays out of the test.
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
// The real start resolves LLM labels through the agent registry; keep its initialization (and the
// agent image preparation it starts, which never settles without a worker) out of the test.
const testAgent = { config: { alias: 'test', type: 'codex', supportedModels: ['model'], defaultModel: 'model', enabled: true } };
const registry = core.AgentRegistry.getInstance();
mock.method(registry, 'ensureInitialized', async () => undefined);
mock.method(registry, 'getAgentByAlias', (alias: string) => alias === 'test' ? testAgent : undefined);
mock.method(registry, 'getAllAgents', () => [testAgent]);
const { addPlanningTools } = await import('../mcp/toolsPlanning.js');
const { createPlannerRoutes } = await import('../routes/plannerRoutes.js');
const { createImplementIssueHandler } = await import('../routes/planIssueHandlers.js');
const { McpError } = await import('../mcp/config.js');
const database = core.db;
await database.migrate.latest({ directory: fileURLToPath(new URL('../../core/src/db/migrations/', import.meta.url)) });
after(async () => { await core.closeConnection(); await rm(root, { recursive: true, force: true }); });

const repository = 'acme/repo';
const planId = '20000000-0000-4000-8000-000000000002';
const models = [{ agent_alias: 'test', model_name: 'model' }];
const dispatches: number[] = [];
const principal = { user: { id: 'user', login: 'owner' }, grant: { id: 'grant' },
  github: { request: async () => ({ data: {} }) } } as unknown as McpPrincipal;
const deps = { db: database, policy: { repository: async () => {}, requireScope: () => {},
  oauth: { store: { seal: (value: unknown) => JSON.stringify(value), unseal: (value: string) => JSON.parse(value) } },
} as unknown as McpPolicy, taskQueue: {} as never, redisClient: {} as never, runtimeBuildQueue: {} as never } satisfies ToolDeps;
const routes = createPlannerRoutes({ db: database });
const planner = { ...routes,
  implementIssue: async (req: Request, res: Response) => {
    const number = Number(req.params.issueNumber);
    dispatches.push(number);
    await database('plan_issues').where({ draft_id: planId, issue_number: number }).update({ status: 'processing' });
    res.json({ issueNumber: number });
  },
} as unknown as ReturnType<typeof createPlannerRoutes>;
const tools: McpTool[] = [];
addPlanningTools(tools, deps, planner);
const tool = (name: string) => tools.find(candidate => candidate.name === name)!;
const call = (name: string, extra: Record<string, unknown> = {}) => {
  const target = tool(name);
  const shape = (target.schema as unknown as { shape?: Record<string, unknown> }).shape ?? {};
  const key = 'idempotencyKey' in shape ? { idempotencyKey: `key-${Date.now()}-${Math.round(Math.random() * 1e9)}` } : {};
  return target.run({ principal, args: target.schema.parse({ repository, planId, ...key, ...extra }), operationId: `op-${Math.random()}` } as never);
};
const implementArgs = (extra: Record<string, unknown> = {}) => ({ issues: [10], models, ...extra });

async function setPlanningSpend(usd: number) {
  await database('llm_logs').where({ plan_draft_id: planId }).delete();
  await database('llm_logs').insert({ execution_type: 'plan-generation', success: true, cost_usd: usd, plan_draft_id: planId, draft_id: planId });
}
const contextConfig = async () => JSON.parse((await database('task_drafts').where({ draft_id: planId }).first()).context_config || '{}');

beforeEach(async () => {
  await database('repository_events').where({ plan_id: planId }).delete();
  await database('llm_logs').where({ plan_draft_id: planId }).delete();
  await database('mcp_records').delete();
  await database('plan_issues').where({ draft_id: planId }).delete();
  await database('task_drafts').where({ draft_id: planId }).delete();
  await database('task_drafts').insert({ draft_id: planId, user_id: 'user', repository, status: 'executed', name: 'Budgeted plan',
    context_config: JSON.stringify({ epicLabel: 'base-epic' }) });
  await database('plan_issues').insert([10, 20].map(issue_number => ({ draft_id: planId, repository, issue_number, status: 'pending' })));
  dispatches.length = 0;
  planBudgets.length = 0;
});

test('implement_plan with maxPlanCostUsd stores the ceiling, and get_plan returns it with the spend', async () => {
  await setPlanningSpend(4);
  await call('implement_plan', implementArgs({ maxPlanCostUsd: 25 }));
  assert.deepEqual(dispatches, [10]);
  assert.equal((await contextConfig()).maxPlanCostUsd, 25);
  const plan = (await call('get_plan')).data as Record<string, unknown>;
  assert.equal((plan.spend as { totalUsd: number }).totalUsd, 4);
  assert.deepEqual(plan.spendCeiling, { ceilingUsd: 25, source: 'plan', spentUsd: 4, remainingUsd: 21, reached: false });
  assert.equal(plan.pause_reason, null);
});

test('implement_plan refuses a plan whose spend already reached its ceiling, before any claim or dispatch', async () => {
  await setPlanningSpend(12);
  await assert.rejects(call('implement_plan', implementArgs({ maxPlanCostUsd: 10 })), (error: unknown) => {
    assert.ok(error instanceof McpError);
    assert.equal(error.code, 'PLAN_SPEND_CEILING_REACHED');
    assert.match(error.message, /\$12\.00.*\$10\.00/);
    return true;
  });
  assert.deepEqual(dispatches, []);
  assert.equal((await database('mcp_records').where({ kind: 'issue_execution' })).length, 0);
  // Raising the ceiling on the next start lets it go ahead.
  await call('implement_plan', implementArgs({ maxPlanCostUsd: 30 }));
  assert.deepEqual(dispatches, [10]);
});

test('the REST implement route stores maxPlanCostUsd and refuses a start at the ceiling with both amounts', async () => {
  await setPlanningSpend(8);
  const handler = createImplementIssueHandler({ verifyOwnership: async () => ({ authorized: true,
    draft: await database('task_drafts').where({ draft_id: planId }).first() }) });
  const response = { status: 200, body: undefined as unknown };
  const res = { status(code: number) { response.status = code; return res; }, json(value: unknown) { response.body = value; return res; } };
  await handler({ params: { id: planId, issueNumber: '10' }, user: { id: 'user' }, body: { maxPlanCostUsd: 5 } } as never, res as never);
  assert.equal(response.status, 409);
  const body = response.body as { code: string; error: string; spendCeiling: { spentUsd: number; ceilingUsd: number } };
  assert.equal(body.code, 'PLAN_SPEND_CEILING_REACHED');
  assert.match(body.error, /\$8\.00.*\$5\.00/);
  assert.deepEqual([body.spendCeiling.spentUsd, body.spendCeiling.ceilingUsd], [8, 5]);
  assert.equal((await contextConfig()).maxPlanCostUsd, 5);
});

test('a first REST epic start keeps the requested maxPlanCostUsd when it creates the epic label', async () => {
  // No epic label yet: the start creates the epic PR and stores its label after saving the ceiling.
  await database('task_drafts').where({ draft_id: planId }).update({ context_config: JSON.stringify({ baseBranch: 'main' }) });
  await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).update({ agent_alias: 'test', model_name: 'model' });
  await setPlanningSpend(2);
  const handler = createImplementIssueHandler({ verifyOwnership: async () => ({ authorized: true,
    draft: await database('task_drafts').where({ draft_id: planId }).first() }) }, { enqueueEpics: false });
  const response = { status: 200, body: undefined as unknown };
  const res = { status(code: number) { response.status = code; return res; }, json(value: unknown) { response.body = value; return res; } };
  await handler({ params: { id: planId, issueNumber: '10' }, user: { id: 'user', login: 'owner' },
    body: { useEpic: true, maxPlanCostUsd: 25, models } } as never, res as never);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  // The dispatched issue's run is capped at what is left of the plan's ceiling.
  assert.deepEqual(planBudgets, [{ issueNumber: 10, remainingUsd: 23 }]);
  const stored = await contextConfig();
  assert.equal(stored.epicLabel, 'base-new-epic', JSON.stringify(response.body));
  assert.equal(stored.epicPrNumber, 77);
  assert.equal(stored.baseBranch, 'main');
  assert.equal(stored.maxPlanCostUsd, 25, 'the epic label write must not replace the ceiling saved by this start');
  // Later dispatches read the plan's own ceiling.
  assert.deepEqual(await core.readPlanSpendCeilingStatus(planId, { database }),
    { ceilingUsd: 25, source: 'plan', spentUsd: 2, remainingUsd: 23, reached: false });
});

test('resume_plan is refused while spend is at the ceiling and succeeds once the ceiling is raised', async () => {
  await database('task_drafts').where({ draft_id: planId }).update({ context_config: JSON.stringify({ epicLabel: 'base-epic', maxPlanCostUsd: 10 }) });
  await setPlanningSpend(10);
  assert.equal(await core.pausePlanForSpendCeiling(planId, { spentUsd: 10, ceilingUsd: 10, source: 'plan' }), true);
  assert.equal(await core.pausePlanForSpendCeiling(planId, { spentUsd: 10, ceilingUsd: 10, source: 'plan' }), false, 'already paused');

  const paused = (await call('get_plan')).data as Record<string, unknown>;
  assert.equal(paused.pause_reason, 'spend_ceiling');
  assert.deepEqual(paused.pause_details, { spentUsd: 10, ceilingUsd: 10, source: 'plan' });

  await assert.rejects(call('resume_plan'), (error: unknown) => {
    assert.ok(error instanceof McpError);
    assert.equal(error.code, 'PLAN_SPEND_CEILING_REACHED');
    assert.match(error.message, /\$10\.00.*\$10\.00/);
    return true;
  });
  assert.equal(Boolean((await database('task_drafts').where({ draft_id: planId }).first()).paused), true);

  // Raise the ceiling through the execution settings route, then resume.
  const response = { status: 200, body: undefined as unknown };
  const res = { status(code: number) { response.status = code; return res; }, json(value: unknown) { response.body = value; return res; } };
  await routes.updateExecutionSettings({ params: { id: planId }, user: { id: 'user' }, body: { maxPlanCostUsd: 40 } } as never, res as never);
  assert.equal(response.status, 200);
  assert.equal((response.body as { maxPlanCostUsd: number }).maxPlanCostUsd, 40);
  const resumed = (await call('resume_plan')).data as Record<string, unknown>;
  assert.deepEqual({ paused: resumed.paused, pauseReason: resumed.pauseReason }, { paused: false, pauseReason: null });
});

test('a spend-ceiling pause raises one Inbox notification for the owner and one journal event', async () => {
  const before = (await database('notification_events').select('event_id')).map(row => row.event_id);
  await core.pausePlanForSpendCeiling(planId, { spentUsd: 12.5, ceilingUsd: 10, source: 'plan' });
  await core.pausePlanForSpendCeiling(planId, { spentUsd: 12.5, ceilingUsd: 10, source: 'plan' });
  const notifications = await database('notification_events').where({ kind: 'plan' }).whereNotIn('event_id', before);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].title, 'Plan paused: spend ceiling reached');
  assert.match(notifications[0].body, /\$12\.50 of its \$10\.00 spend ceiling/);
  assert.match(notifications[0].target_json, new RegExp(planId));
  // Addressed to the plan owner only.
  const recipients = await database('notification_user_states').where({ event_id: notifications[0].event_id }).pluck('user_id');
  assert.deepEqual(recipients, ['user']);
  const events = await database('repository_events').where({ domain: 'plan', type: 'paused', plan_id: planId });
  assert.equal(events.length, 1);
});

test('a manual pause is distinguishable from a spend-ceiling pause', async () => {
  const paused = (await call('pause_plan')).data as Record<string, unknown>;
  assert.deepEqual({ paused: paused.paused, pauseReason: paused.pauseReason }, { paused: true, pauseReason: null });
  const plan = (await call('get_plan')).data as Record<string, unknown>;
  assert.equal(Boolean(plan.paused), true);
  assert.equal(plan.pause_reason, null);
  assert.equal(plan.spendCeiling, null, 'no ceiling applies');
  const resumed = (await call('resume_plan')).data as Record<string, unknown>;
  assert.equal(resumed.paused, false);
});

test('execution settings validate maxPlanCostUsd, and null clears it', async () => {
  const response = { status: 200, body: undefined as unknown };
  const res = { status(code: number) { response.status = code; return res; }, json(value: unknown) { response.body = value; return res; } };
  await routes.updateExecutionSettings({ params: { id: planId }, user: { id: 'user' }, body: { maxPlanCostUsd: -1 } } as never, res as never);
  assert.equal(response.status, 400);
  response.status = 200;
  await routes.updateExecutionSettings({ params: { id: planId }, user: { id: 'user' }, body: { maxPlanCostUsd: 15 } } as never, res as never);
  assert.equal((await contextConfig()).maxPlanCostUsd, 15);
  await routes.updateExecutionSettings({ params: { id: planId }, user: { id: 'user' }, body: { useEpic: true } } as never, res as never);
  assert.equal((await contextConfig()).maxPlanCostUsd, 15, 'kept when omitted');
  await routes.updateExecutionSettings({ params: { id: planId }, user: { id: 'user' }, body: { maxPlanCostUsd: null } } as never, res as never);
  assert.equal(response.status, 200);
  assert.equal('maxPlanCostUsd' in await contextConfig(), false);
  assert.equal((response.body as { maxPlanCostUsd: unknown }).maxPlanCostUsd, null);
});
