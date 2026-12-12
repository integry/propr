/* eslint-disable max-lines -- epic dispatch and receipt lifecycle regressions share one database and GitHub fixture */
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

const root = await mkdtemp(path.join(tmpdir(), 'propr-epic-mcp-'));
process.env.DATA_DIR = root;
process.env.DB_FILENAME = path.join(root, 'test.sqlite');
const labelCalls: Array<{ number: number; labels: string[] }> = [];
const issueLabels = new Map<number, string[]>();
let epicPR: { number: number; labels: string[]; draft?: boolean; node_id?: string } | null = null;
const readyMutations: unknown[] = [];
let epicLookups = 0;
let epicLabelFailure = false;
let queuedLabelFailure = false;
let initialEpicFailure = false;
let interruptHeadPersistence = false;
let beforeAuth: (() => Promise<void>) | undefined;
let afterIssueRead: (() => Promise<void>) | undefined;
let afterIssueLoad: (() => Promise<void>) | undefined;
let afterEpicLookup: (() => Promise<void>) | undefined;
type GithubRoute = [(route: string) => boolean, (number: number, input: Record<string, unknown>) => Promise<{ data: unknown }>];
const githubRoutes: GithubRoute[] = [
  [route => route.startsWith('GET') && route.includes('/issues/'), async number => {
    const labels = issueLabels.get(number) ?? ['llm-old', 'base-old', 'auto-merge'];
    const hook = afterIssueRead; afterIssueRead = undefined; await hook?.();
    return { data: { id: 700000 + number, number, state: 'open', labels } };
  }],
  [route => route.startsWith('POST') && route.endsWith('/comments'), async () => ({ data: {} })],
  [route => route.startsWith('POST') && route.includes('/labels'), async (number, input) => {
    if (number === 20 && queuedLabelFailure) throw new Error('Queued selector update unavailable');
    if (number === 999 && epicLabelFailure) throw new Error('Epic labeling unavailable');
    const labels = input.labels as string[];
    labelCalls.push({ number, labels });
    issueLabels.set(number, [...new Set([...(issueLabels.get(number) ?? []), ...labels])]);
    return { data: [] };
  }],
  [route => route.startsWith('DELETE'), async (number, input) => {
    issueLabels.set(number, (issueLabels.get(number) ?? []).filter(label => label !== input.name));
    return { data: {} };
  }],
  [route => route.startsWith('GET') && route.includes('/pulls'), async () => {
    epicLookups++;
    const data = epicPR ? [{ ...epicPR, labels: [...(issueLabels.get(epicPR.number) ?? epicPR.labels)] }] : [];
    await afterEpicLookup?.();
    return { data };
  }],
  // A plan start checks its base branch: the repository default is `main`, which exists.
  [route => route === 'GET /repos/{owner}/{repo}', async () => ({ data: { default_branch: 'main' } })],
  [route => route.startsWith('GET /repos/{owner}/{repo}/git/ref/'), async () => ({ data: { object: { sha: 'main-head' } } })],
];
// Plan starts store (or, without a spend ceiling, clear) the issue's plan budget in Redis.
const budgetStore = await import('../../core/src/budget/runCostCapStore.js');
await mock.module('../../core/src/budget/runCostCapStore.js', { namedExports: { ...budgetStore, readIssueCostCapOverride: async () => undefined, storeIssuePlanBudget: async () => {} } });
const auth = await import('../../core/src/auth/githubAuth.js');
await mock.module('../../core/src/auth/githubAuth.js', { namedExports: { ...auth,
  getAuthenticatedOctokit: async () => {
    const hook = beforeAuth; beforeAuth = undefined; await hook?.();
    return { request: async (route: string, input: Record<string, unknown>) => {
      const handler = githubRoutes.find(([matches]) => matches(route))?.[1];
      if (!handler) throw new Error(`Unexpected route: ${route}`);
      return handler(Number(input.issue_number), input);
    }, graphql: async (_query: string, variables: Record<string, unknown>) => {
      // markPullRequestReadyForReview: the epic PR stops being a draft.
      readyMutations.push(variables);
      if (epicPR) epicPR.draft = false;
      return {};
    } };
  },
} });
const eventPublisher = await import('../../core/src/utils/eventPublisher.js');
await mock.module('../../core/src/utils/eventPublisher.js', { namedExports: { ...eventPublisher,
  getEventPublisher: () => ({ publishActivity: async () => true }),
} });
const core = await import('@propr/core');
await mock.module('@propr/core', { namedExports: { ...core,
  updatePlanIssue: async (...input: Parameters<typeof core.updatePlanIssue>) => {
    if (interruptHeadPersistence && input[1] === 10 && input[2].status === 'processing') throw new Error('interrupted head persistence');
    return core.updatePlanIssue(...input);
  },
  readIssueCostCapOverride: async () => undefined,
  generateCompletionComment: async () => 'Completed.',
  loadAgents: async () => [{ enabled: true, alias: 'test', supportedModels: ['model'] }],
  loadSyntheticAgents: async () => [],
  ensureEpicPR: async () => {
    if (initialEpicFailure) throw new Error('GitHub unavailable');
    return { success: true, labelName: 'base-epic', prNumber: 999 };
  },
  getPlanIssuesByDraft: async (id: string) => {
    const snapshot = await core.getPlanIssuesByDraft(id);
    const hook = afterIssueLoad;
    afterIssueLoad = undefined;
    await hook?.();
    return snapshot;
  },
  getIssueQueue: async () => ({ add: async (_name: string, job: { number: number }) => { dispatches.push(job.number); } }),
} });
const registry = core.AgentRegistry.getInstance();
mock.method(registry, 'ensureInitialized', async () => undefined);
mock.method(registry, 'getAgentByAlias', (alias: string) => alias === 'test' ? {
  config: { alias: 'test', type: 'codex', supportedModels: ['model', 'other'], defaultModel: 'model', enabled: true },
} : undefined);
const issueHelpers = await import('../routes/planIssueHelpers.js');
await mock.module('../routes/planIssueHelpers.js', { namedExports: { ...issueHelpers, getLlmLabel: async (model: string | null) => model ? `llm-${model}` : 'llm-old',
  getAttachedLlmLabels: async (model: string | null) => [model ? `llm-${model}` : 'llm-old'],
} });
const { createUpdateIssueHandler, createImplementIssueHandler } = await import('../routes/planIssueHandlers.js');
const { createQueueRemainingHandler } = await import('../routes/planExecutionQueueHandlers.js');
const realUpdateIssue = createUpdateIssueHandler({ verifyOwnership: async () => ({ authorized: true,
  draft: await core.db('task_drafts').where({ draft_id: planId }).first() }) });
const { addPlanningTools, planEpicDispatch } = await import('../mcp/toolsPlanning.js');
const { createToolCatalog } = await import('../mcp/tools.js');
const { McpOperations } = await import('../mcp/operations.js');
const { McpError } = await import('../mcp/config.js');
const database = core.db;
await database.migrate.latest({ directory: fileURLToPath(new URL('../../core/src/db/migrations/', import.meta.url)) });
after(async () => { await core.closeConnection(); await rm(root, { recursive: true, force: true }); });

const repository = 'acme/repo';
const planId = '10000000-0000-4000-8000-000000000001';
const models = [{ agent_alias: 'test', model_name: 'model' }];
const dispatches: number[] = [];
const headSelections: Array<string | null> = [];
const updates: Array<{ number: number; body: unknown }> = [];
const githubCalls: string[] = [];
let dispatchFailure = false;
let configFailure = false;
let dispatchFailureNumber: number | undefined;
let prepareFailureNumber: number | undefined;
/** Scopes the calling principal lacks. */
const deniedScopes = new Set<string>();
/** GitHub "blocked by" links by dependant issue, as the read-back sees them; null: the dependencies API is unavailable. */
let blockedByLinks: Map<number, Array<{ id: number; number: number; repository: string; state?: string }>> | null = new Map();
const principal = { user: { id: 'user' }, grant: { id: 'grant' }, github: {
  request: async (route: string, input: Record<string, unknown>) => {
    githubCalls.push(route);
    if (route.endsWith('/dependencies/blocked_by')) {
      if (!blockedByLinks) throw Object.assign(new Error('Not Found'), { status: 404 });
      return { data: (blockedByLinks.get(Number(input.issue_number)) ?? []).map(blocker => ({ id: blocker.id, number: blocker.number,
        repository_url: `https://api.github.com/repos/${blocker.repository}`, state: blocker.state ?? 'open' })) };
    }
    if (route.startsWith('DELETE')) issueLabels.set(Number(input.issue_number), (issueLabels.get(Number(input.issue_number)) ?? []).filter(label => label !== input.name));
    return { data: {} };
  },
} } as unknown as McpPrincipal;
const deps = { db: database, policy: { repository: async () => {
  if (dispatches.length === 0 && prepareFailureNumber === 0) throw new Error('prepare failed');
  if (prepareFailureNumber !== undefined && dispatches.at(-1) === prepareFailureNumber) throw new Error('prepare failed');
}, requireScope: (_principal: unknown, scope: string) => {
  if (deniedScopes.has(scope)) throw new McpError('INSUFFICIENT_SCOPE', `This operation requires ${scope}.`, 403);
},
  oauth: { store: { seal: (value: unknown) => JSON.stringify(value), unseal: (value: string) => JSON.parse(value) } },
} as unknown as McpPolicy, taskQueue: {} as never, redisClient: {} as never, runtimeBuildQueue: {} as never } satisfies ToolDeps;
const planner = {
  implementIssue: async (req: Request, res: Response) => {
    const number = Number(req.params.issueNumber);
    dispatches.push(number);
    // The real handler derives the label it removes from the selection persisted before it runs.
    headSelections.push((await database('plan_issues').where({ draft_id: planId, issue_number: number }).first()).model_name);
    if (dispatchFailure || number === dispatchFailureNumber) throw new Error('dispatch failed');
    await database('plan_issues').where({ draft_id: planId, issue_number: number }).update({ status: 'processing', ...models[0] });
    res.json({ issueNumber: number });
  },
  updateIssue: async (req: Request, res: Response) => {
    if (configFailure) throw new Error('selector sync failed');
    updates.push({ number: Number(req.params.issueNumber), body: req.body });
    await realUpdateIssue(req as unknown as Parameters<typeof realUpdateIssue>[0], res);
  },
} as unknown as ReturnType<typeof createPlannerRoutes>;
const tools: McpTool[] = [];
addPlanningTools(tools, deps, planner);
const implement = tools.find(tool => tool.name === 'implement_plan')!;
const getPlan = tools.find(tool => tool.name === 'get_plan')!;
const getOperation = createToolCatalog(deps).find(tool => tool.name === 'get_operation')!;
const args = (extra: Record<string, unknown> = {}) => implement.schema.parse({ repository, planId,
  idempotencyKey: 'epic-request-1', issues: [40, 10, 30], models, useEpic: true, ...extra });
const run = (extra: Record<string, unknown> = {}) => implement.run({ principal, args: args(extra), operationId: 'operation' } as never);

// A merge in this fixture stands in for a worker that already published completion.
async function completePlanIssue(issueNumber: number) {
  issueLabels.set(issueNumber, [...new Set([...(issueLabels.get(issueNumber) ?? []), 'AI-done'])]);
  await core.updatePlanIssueStatus(repository, issueNumber, core.PlanIssueStatus.MERGED);
}


const PREFLIGHT_READY_BODY = `${'Describe the change in enough detail for an unattended run. '.repeat(4)}\n\n## Acceptance criteria\n\n- [ ] It works.\n`;

beforeEach(async () => {
  await database('repository_events').where({ domain: 'plan' }).delete();
  await database('task_drafts').delete();
  await database('mcp_records').delete();
  await database('mcp_operations').delete();
  // Published items with parseable acceptance criteria, so unattended starts pass their preflight.
  await database('task_drafts').insert({ draft_id: planId, user_id: 'user', repository, status: 'executed', context_config: JSON.stringify({ epicLabel: 'base-epic' }),
    plan_json: JSON.stringify([10, 20, 30, 40].map(issue_number => ({ title: `Issue ${issue_number}`, body: PREFLIGHT_READY_BODY, implementation: 'x', issue_number }))) });
  await database('plan_issues').insert([10, 20, 30, 40].map(issue_number => ({ draft_id: planId, repository, issue_number, status: 'pending' })));
  dispatches.length = 0; headSelections.length = 0; updates.length = 0; githubCalls.length = 0; labelCalls.length = 0; issueLabels.clear();
  for (const number of [10, 20, 30, 40]) issueLabels.set(number, ['llm-old', 'base-old', 'auto-merge']);
  initialEpicFailure = false; interruptHeadPersistence = false; afterIssueLoad = undefined; beforeAuth = undefined; afterIssueRead = undefined;
  dispatchFailure = false; configFailure = false; dispatchFailureNumber = undefined; prepareFailureNumber = undefined;
  readyMutations.length = 0;
  deniedScopes.clear();
  blockedByLinks = new Map();
  epicPR = null; epicLookups = 0; epicLabelFailure = false; queuedLabelFailure = false; afterEpicLookup = undefined;
});

test('pure policy orders only selected epic issues, and preserves parallel/non-epic dispatch order', () => {
  const input = { issues: [40, 10, 30], planOrder: [10, 20, 30, 40], useEpic: true, modelCount: 1 };
  assert.deepEqual(planEpicDispatch(input), { mode: 'sequential', advanceOn: 'merged', dispatchNow: [10], queued: [30, 40] });
  assert.deepEqual(planEpicDispatch({ ...input, epicExecution: 'parallel', modelCount: 4 }).dispatchNow, [40, 10, 30]);
  assert.equal(planEpicDispatch({ ...input, useEpic: false, epicExecution: 'sequential', modelCount: 4 }).mode, 'parallel');
  assert.equal(planEpicDispatch({ ...input, epicAdvanceOn: 'terminal' }).advanceOn, 'terminal');
  assert.throws(() => planEpicDispatch({ ...input, modelCount: 2 }), error => error instanceof McpError && error.code === 'INVALID_INPUT');
});

test('sequential MCP dispatches exactly one head and configures/claims every selected successor', async () => {
  const result = await run();
  assert.deepEqual(dispatches, [10]);
  assert.deepEqual(updates, [30, 40].map(number => ({ number, body: { ...models[0], syncEpicLabels: true } })));
  assert.equal(result.status, 202);
  const data = result.data as Record<string, unknown>;
  assert.equal(data.executionMode, 'sequential');
  assert.equal(data.advanceOn, 'merged');
  assert.deepEqual(data.started, [10]);
  assert.deepEqual(data.queued, [30, 40]);
  const queue = await core.getEpicExecutionQueue(planId);
  assert.equal(typeof data.executionId, 'string');
  assert.equal(data.executionId, queue?.executionId);
  assert.deepEqual(queue?.issues, [10, 30, 40]);
  assert.equal(queue?.ready, true);
  for (const number of [30, 40]) {
    assert.deepEqual(issueLabels.get(number)?.sort(), ['base-epic', 'llm-model']);
    const configured = await database('plan_issues').where({ draft_id: planId, issue_number: number }).first();
    assert.equal(configured.agent_alias, 'test');
    assert.equal(configured.model_name, 'model');
    assert.equal(configured.status, 'pending');
  }
  assert.equal(labelCalls.some(call => call.labels.includes('AI')), false);
  assert.equal((await database('mcp_records').where({ kind: 'issue_execution' })).length, 3);
  const unselected = await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).first();
  assert.equal(unselected.status, 'pending');
  await assert.rejects(run({ issues: [30], idempotencyKey: 'epic-request-2' }), error => error instanceof McpError && error.code === 'IMPLEMENTATION_ALREADY_REQUESTED');
  assert.deepEqual(dispatches, [10]);
  const plan = await getPlan.run({ principal, args: { repository, planId } } as never);
  assert.equal((plan.data as { epicQueue: { head: number } }).epicQueue.head, 10);
});

test('parallel and non-epic modes preserve fan-out and multi-model support', async () => {
  await run({ epicExecution: 'parallel', models: [...models, ...models] });
  assert.deepEqual(dispatches, [40, 10, 30]);
  assert.deepEqual(updates, []);
  const queue = await core.getEpicExecutionQueue(planId);
  assert.equal(queue?.parallel, true);
  assert.deepEqual(queue?.issues, [40, 10, 30]);
});

test('non-epic calls ignore sequential execution preference', async () => {
  const result = await run({ useEpic: false, epicExecution: 'sequential', models: [...models, ...models] });
  assert.deepEqual(dispatches, [40, 10, 30]);
  assert.equal((result.data as { executionMode: string }).executionMode, 'parallel');
  assert.equal(await core.getEpicExecutionQueue(planId), null);
});

test('a parallel epic labels its epic PR once after all children finish, without serializing dispatch', async () => {
  epicPR = { number: 999, labels: [] };
  await run({ epicExecution: 'parallel' });
  assert.deepEqual(dispatches, [40, 10, 30]);
  await completePlanIssue(40);
  await core.updatePlanIssueStatus(repository, 10, core.PlanIssueStatus.CLOSED);
  assert.equal(labelCalls.some(call => call.number === 999), false);
  // The unselected issue still blocks the whole-plan completion check.
  await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).update({ status: 'merged' });
  await completePlanIssue(30);
  assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'completed');
  assert.ok((await core.getEpicExecutionQueue(planId))?.finalizedAt);
  await core.reconcileEpicExecutionQueues();
  assert.deepEqual(labelCalls.filter(call => call.labels.includes('AI')), [{ number: 999, labels: ['AI'] }]);
});

test('epicOnComplete is stored with the plan, read back by get_plan, and marks the completed epic PR ready once', async () => {
  epicPR = { number: 999, labels: [], draft: true, node_id: 'PR_epic' };
  await run({ epicExecution: 'parallel', epicOnComplete: 'review' });
  const stored = JSON.parse((await database('task_drafts').where({ draft_id: planId }).first()).context_config);
  assert.equal(stored.epicOnComplete, 'review');
  const plan = await getPlan.run({ principal, args: { repository, planId } } as never);
  assert.equal((plan.data as { epicOnComplete: string }).epicOnComplete, 'review');
  await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).update({ status: 'merged' });
  for (const number of [40, 10, 30]) await completePlanIssue(number);
  await core.reconcileEpicExecutionQueues();
  assert.ok((await core.getEpicExecutionQueue(planId))?.finalizedAt);
  assert.deepEqual(readyMutations, [{ pullRequestId: 'PR_epic' }]);
  assert.equal(epicPR.draft, false);
});

test('without epicOnComplete a completed epic PR stays a draft', async () => {
  epicPR = { number: 999, labels: [], draft: true, node_id: 'PR_epic' };
  await run({ epicExecution: 'parallel' });
  const plan = await getPlan.run({ principal, args: { repository, planId } } as never);
  assert.equal((plan.data as { epicOnComplete: string }).epicOnComplete, 'none');
  await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).update({ status: 'merged' });
  for (const number of [40, 10, 30]) await completePlanIssue(number);
  assert.ok((await core.getEpicExecutionQueue(planId))?.finalizedAt);
  assert.deepEqual(labelCalls.filter(call => call.number === 999), [{ number: 999, labels: ['AI'] }]);
  assert.deepEqual(readyMutations, []);
  assert.equal(epicPR.draft, true);
});

test('epicOnComplete on a plan without an epic is refused before any claim or dispatch', async () => {
  await assert.rejects(run({ useEpic: false, epicOnComplete: 'merge' }), error => error instanceof McpError
    && error.code === 'INVALID_INPUT' && /useEpic/.test(error.message));
  assert.deepEqual(dispatches, []);
  assert.equal((await database('mcp_records').where({ kind: 'issue_execution' })).length, 0);
  // `none` is the default and is accepted anywhere.
  await run({ useEpic: false, epicOnComplete: 'none', models: [...models, ...models] });
  assert.deepEqual(dispatches, [40, 10, 30]);
});

test('epicOnComplete review and merge need the review and merge scopes, checked before any claim or dispatch', async () => {
  const refusedFor = (scope: string) => (error: unknown) => error instanceof McpError && error.code === 'INSUFFICIENT_SCOPE' && error.message.includes(scope);
  const nothingStarted = async () => {
    assert.deepEqual(dispatches, []);
    assert.equal((await database('mcp_records').where({ kind: 'issue_execution' })).length, 0);
    assert.equal(JSON.parse((await database('task_drafts').where({ draft_id: planId }).first()).context_config).epicOnComplete, undefined);
  };
  deniedScopes.add('review');
  await assert.rejects(run({ epicExecution: 'parallel', epicOnComplete: 'review' }), refusedFor('review'));
  await assert.rejects(run({ epicExecution: 'parallel', epicOnComplete: 'merge' }), refusedFor('review'));
  await nothingStarted();
  deniedScopes.clear();
  deniedScopes.add('merge');
  await assert.rejects(run({ epicExecution: 'parallel', epicOnComplete: 'merge' }), refusedFor('merge'));
  await nothingStarted();
  // `review` needs no merge scope, and `none` needs neither.
  await run({ epicExecution: 'parallel', epicOnComplete: 'review' });
  assert.deepEqual(dispatches, [40, 10, 30]);
});

test('an epic start that inherits a stored review or merge policy needs the same scopes', async () => {
  await database('task_drafts').where({ draft_id: planId })
    .update({ context_config: JSON.stringify({ epicLabel: 'base-epic', useEpic: true, epicOnComplete: 'merge' }) });
  deniedScopes.add('merge');
  await assert.rejects(run({ epicExecution: 'parallel' }), error => error instanceof McpError && error.code === 'INSUFFICIENT_SCOPE');
  assert.deepEqual(dispatches, []);
  assert.equal((await database('mcp_records').where({ kind: 'issue_execution' })).length, 0);
  // Replacing the stored policy with one the caller may set is allowed.
  await run({ epicExecution: 'parallel', epicOnComplete: 'none' });
  assert.deepEqual(dispatches, [40, 10, 30]);
});

test('a parallel epic cannot start under a non-epic queue that owes no epic finalization', async () => {
  await core.createEpicExecutionQueue({ draftId: planId, repository, issues: [20], useEpic: false });
  await assert.rejects(run({ epicExecution: 'parallel' }), error => error instanceof McpError && error.code === 'PRECONDITION_FAILED');
  assert.deepEqual(dispatches, []);
  assert.equal((await database('mcp_records').where({ kind: 'issue_execution' })).length, 0);
});

test('parallel epic dispatch failure retains finalization for an uncertain external outcome', async () => {
  dispatchFailure = true;
  await assert.rejects(run({ epicExecution: 'parallel' }), /dispatch failed/);
  assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'active');
});

test('the sequential head keeps its prior model until its handler replaces that model label', async () => {
  await database('plan_issues').where({ draft_id: planId }).update({ agent_alias: 'test', model_name: 'other' });
  await run();
  assert.deepEqual(headSelections, ['other']);
  for (const number of [30, 40]) {
    assert.equal((await database('plan_issues').where({ draft_id: planId, issue_number: number }).first()).model_name, 'model');
  }
  assert.equal((await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).first()).model_name, 'other');
});

test('multiple models fail before any claim, queue or GitHub call', async () => {
  await assert.rejects(run({ models: [...models, ...models] }), error => error instanceof McpError && error.code === 'INVALID_INPUT');
  assert.deepEqual(dispatches, []);
  assert.deepEqual(githubCalls, []);
  assert.equal(await core.getEpicExecutionQueue(planId), null);
  assert.equal((await database('mcp_records')).length, 0);
});

test('head rejection before labels cancels the queue and permits a fresh MCP claim', async () => {
  dispatchFailure = true;
  await assert.rejects(run(), /dispatch failed/);
  assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'cancelled');
  assert.deepEqual(updates, []);
  dispatchFailure = false;
  assert.equal((await run({ idempotencyKey: 'epic-request-retry' })).status, 202);
});

test('selector failure keeps the durable queue unready for recovery', async () => {
  configFailure = true;
  await assert.rejects(run(), /selector sync failed/);
  const queue = await core.getEpicExecutionQueue(planId);
  assert.equal(queue?.status, 'active');
  assert.equal(queue?.ready, false);
  assert.match(queue?.blockedReason ?? '', /Preparing/);
});

test('new optional schema fields preserve the pre-upgrade parsed payload and receipt hash', async () => {
  const parsed = args();
  assert.equal(Object.hasOwn(parsed, 'epicExecution'), false);
  assert.equal(Object.hasOwn(parsed, 'epicAdvanceOn'), false);
  const operations = new McpOperations(database);
  // An omitted ultrafixGoal has no literal default: it resolves from the instance rating goal only when ultrafix runs.
  const previous = { repository, planId, idempotencyKey: 'epic-request-1', issues: [40, 10, 30], models,
    useEpic: true, autoMerge: false, runUltrafix: false, ultrafixMaxCycles: 3 };
  assert.deepEqual(parsed, previous);
  const before = await operations.run(principal, { tool: 'implement_plan', args: previous, repository }, async () => ({ status: 202, data: { planId, issues: previous.issues } }));
  const replay = await operations.replay(principal, 'implement_plan', parsed);
  assert.equal(replay?.operationId, before.operationId);
});

test('sequential receipt exposes queue and remains accepted through under_review until completed', async () => {
  const operations = new McpOperations(database);
  const parsed = args();
  const accepted = await operations.run(principal, { tool: 'implement_plan', args: parsed, repository }, operationId =>
    implement.run({ principal, args: parsed, operationId } as never));
  await database('plan_issues').where({ draft_id: planId }).whereIn('issue_number', [10, 30, 40]).update({ status: 'under_review' });
  const receipt = await getOperation.run({ principal, args: { operationId: accepted.operationId } } as never);
  const data = receipt.data as { state: string; targetState: { epicQueue: { status: string } } };
  assert.equal(data.state, 'accepted');
  assert.equal(data.targetState.epicQueue.status, 'active');
  await database('plan_issues').where({ draft_id: planId }).whereIn('issue_number', [10, 30, 40]).update({ status: 'merged' });
  await core.startEpicQueueHead(planId, { finalize: async () => true });
  const completed = await getOperation.run({ principal, args: { operationId: accepted.operationId } } as never);
  assert.equal((completed.data as { state: string }).state, 'completed');
  assert.equal((completed.data as { targetState: { epicQueue: { status: string } } }).targetState.epicQueue.status, 'completed');
});

for (const queueStatus of ['active', 'cancelled'] as const) {
  for (const mode of ['non-epic', 'parallel'] as const) {
    test(`${mode} receipt completes independently of an unrelated ${queueStatus} queue`, async () => {
      dispatchFailure = queueStatus === 'cancelled';
      if (dispatchFailure) {
        await assert.rejects(run({ issues: [10, 30] }), /dispatch failed/);
        await core.cancelEpicExecutionQueue(planId);
      }
      else await run({ issues: [10, 30] });
      assert.equal((await core.getEpicExecutionQueue(planId))?.status, queueStatus);
      dispatchFailure = false;

      const operations = new McpOperations(database);
      const parsed = args({ issues: [20], idempotencyKey: 'independent-request',
        ...(mode === 'non-epic' ? { useEpic: false } : { epicExecution: 'parallel' }) });
      const accepted = await operations.run(principal, { tool: 'implement_plan', args: parsed, repository }, operationId =>
        implement.run({ principal, args: parsed, operationId } as never));
      assert.equal(accepted.state, 'accepted');
      assert.equal(Object.hasOwn(accepted.result as object, 'executionId'), false);
      const processing = await getOperation.run({ principal, args: { operationId: accepted.operationId } } as never);
      assert.equal((processing.data as { state: string }).state, 'accepted');

      await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).update({ status: 'under_review' });
      const completed = await getOperation.run({ principal, args: { operationId: accepted.operationId } } as never);
      assert.equal((completed.data as { state: string }).state, 'completed');
      assert.equal((await operations.get(principal, String(accepted.operationId))).lifecycle, 'completed');
      // A parallel epic registers its own finalization only where no active execution already owes one.
      const replacement = mode === 'parallel' && queueStatus === 'cancelled';
      assert.equal((await core.getEpicExecutionQueue(planId))?.status, replacement ? 'active' : queueStatus);
      assert.equal((await core.getEpicExecutionQueue(planId))?.parallel, replacement);
    });
  }

  test(`completed sequential receipt is independent of its ${queueStatus} replacement before its first poll`, async () => {
    const operations = new McpOperations(database);
    const parsed = args({ issues: [10, 30] });
    const accepted = await operations.run(principal, { tool: 'implement_plan', args: parsed, repository }, operationId =>
      implement.run({ principal, args: parsed, operationId } as never));
    const originalExecutionId = (accepted.result as { executionId: string }).executionId;
    assert.equal(originalExecutionId, (await core.getEpicExecutionQueue(planId))?.executionId);
    await database('plan_issues').where({ draft_id: planId }).whereIn('issue_number', [10, 30]).update({ status: 'merged' });
    await core.startEpicQueueHead(planId, { finalize: async () => true });
    assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'completed');
    assert.equal((await operations.get(principal, String(accepted.operationId))).lifecycle, 'accepted');

    dispatchFailure = queueStatus === 'cancelled';
    const nextArgs = args({ issues: [40], idempotencyKey: 'replacement-request' });
    const replacement = await operations.run(principal, { tool: 'implement_plan', args: nextArgs, repository }, operationId =>
      implement.run({ principal, args: nextArgs, operationId } as never));
    if (queueStatus === 'cancelled') await core.cancelEpicExecutionQueue(planId);
    const queue = await core.getEpicExecutionQueue(planId);
    assert.equal(queue?.status, queueStatus);
    assert.notEqual(queue?.executionId, originalExecutionId);

    if (queueStatus === 'active') {
      assert.equal((replacement.result as { executionId: string }).executionId, queue?.executionId);
      await database('plan_issues').where({ draft_id: planId, issue_number: 40 }).update({ status: 'under_review' });
      const pending = await getOperation.run({ principal, args: { operationId: replacement.operationId } } as never);
      assert.equal((pending.data as { state: string }).state, 'accepted');
    }
    const completed = await getOperation.run({ principal, args: { operationId: accepted.operationId } } as never);
    assert.equal((completed.data as { state: string }).state, 'completed');
    assert.equal((await operations.get(principal, String(accepted.operationId))).lifecycle, 'completed');
    assert.equal((await core.getEpicExecutionQueue(planId))?.executionId, queue?.executionId);
    assert.equal((await core.getEpicExecutionQueue(planId))?.status, queueStatus);
  });
}

test('sequential result retains its execution identity across awaited queue finalization', async () => {
  await database('plan_issues').where({ draft_id: planId }).whereIn('issue_number', [20, 30, 40]).update({ status: 'merged' });
  // The head can finish before the initial implementation request returns.
  const handler = mock.method(planner, 'implementIssue', async (req: Request, res: Response) => {
    await database('plan_issues').where({ draft_id: planId, issue_number: Number(req.params.issueNumber) }).update({ status: 'merged' });
    res.json({ issueNumber: Number(req.params.issueNumber) });
  });
  let originalExecutionId: string | undefined;
  afterEpicLookup = async () => {
    const queue = await core.getEpicExecutionQueue(planId);
    assert.equal(queue?.status, 'completed');
    originalExecutionId = queue?.executionId;
    await core.createEpicExecutionQueue({ draftId: planId, repository, issues: [40], ready: false });
  };
  try {
    const result = await run({ issues: [10] });
    assert.equal(typeof originalExecutionId, 'string');
    assert.equal((result.data as { executionId: string }).executionId, originalExecutionId);
    assert.notEqual((await core.getEpicExecutionQueue(planId))?.executionId, originalExecutionId);
  } finally {
    handler.mock.restore();
  }
});

test('status-write hooks and concurrent webhook observers dispatch the selected successor only once', async () => {
  await run();
  await Promise.all([completePlanIssue(10),
    core.updatePlanIssue(planId, 10, { status: core.PlanIssueStatus.MERGED })]);
  await core.startEpicQueueHead(planId);
  assert.deepEqual(labelCalls.filter(call => call.labels.includes('AI')).map(call => call.number), [30]);
  assert.equal((await core.getEpicExecutionQueue(planId))?.cursor, 1);
  assert.equal(issueLabels.get(30)?.includes('auto-merge'), false);
});

test('PR status hook and resume route release a head held by pause', async () => {
  await run();
  assert.equal((await core.pauseDraft(planId)).success, true);
  await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).update({ pr_number: 100 });
  // No worker holds the issue (no AI-processing), so a merge without AI-done still releases it.
  await core.updatePlanIssueByPR(repository, 100, { status: core.PlanIssueStatus.MERGED });
  assert.equal((await core.getEpicExecutionQueue(planId))?.cursor, 1);
  assert.equal(issueLabels.get(10)?.includes('AI'), false);
  assert.equal(labelCalls.some(call => call.labels.includes('AI')), false);
  assert.equal((await core.resumeDraft(planId)).success, true);
  assert.deepEqual(labelCalls.filter(call => call.labels.includes('AI')).map(call => call.number), [30]);
});

async function startFromUI(issueNumber: number, autoMerge = false, useEpic = true, extra: Record<string, unknown> = {}) {
  const handler = createImplementIssueHandler({ verifyOwnership: async () => ({ authorized: true,
    draft: await database('task_drafts').where({ draft_id: planId }).first() }) });
  let status = 200;
  let body: unknown;
  const response = { status(code: number) { status = code; return this; }, json(value: unknown) { body = value; } };
  await handler({ params: { id: planId, issueNumber: String(issueNumber) }, user: { id: 'user' },
    body: { useEpic, autoMerge, ...extra } } as never, response as never);
  return { status, body };
}

test('issue implementation waits for plan publication even when the issues are already visible', async () => {
  await database('task_drafts').where({ draft_id: planId }).update({
    status: 'executing', context_config: JSON.stringify({ useEpic: true }),
  });
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);

  assert.equal((await startFromUI(10, true)).status, 409);
  assert.equal(await core.getEpicExecutionQueue(planId), null);
  assert.deepEqual(labelCalls, []);

  await database('task_drafts').where({ draft_id: planId }).update({ status: 'executed' });
  assert.equal((await startFromUI(10, true)).status, 200);
  assert.equal((await core.getEpicExecutionQueue(planId))?.ready, true);
  assert.deepEqual(dispatches, [10]);
});

test('UI initiated epic runs every remaining issue through the queue and finalizes once', async () => {
  epicPR = { number: 999, labels: [] };
  await database('task_drafts').where({ draft_id: planId }).update({ context_config: JSON.stringify({ useEpic: true }) });
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  assert.equal((await startFromUI(10, true)).status, 200);
  const queue = await core.getEpicExecutionQueue(planId);
  assert.deepEqual(queue?.issues, [10, 20, 30, 40]);
  assert.equal(queue?.ready, true);
  assert.deepEqual(dispatches, [10]);
  assert.deepEqual(labelCalls.filter(call => call.labels.includes('AI')).map(call => call.number), [10]);
  for (const number of [10, 20, 30, 40]) {
    await completePlanIssue(number);
    await core.startEpicQueueHead(planId);
  }
  assert.deepEqual(labelCalls.filter(call => call.labels.includes('AI')).map(call => call.number), [10, 20, 30, 40, 999]);
  assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'completed');
  assert.ok((await core.getEpicExecutionQueue(planId))?.finalizedAt);
  issueLabels.set(999, ['AI-done']);
  await core.reconcileEpicExecutionQueues();
  assert.equal(labelCalls.filter(call => call.number === 999).length, 1);
});

test('a sparse imported plan publishes and executes as an epic', async () => {
  const plan = [
    { id: 'first', title: 'Add export command', body: '', implementation: '', dependsOn: [] },
    { id: 'second', title: 'Document export command', body: 'After #1', implementation: '', dependsOn: ['first'] },
  ];
  await database('plan_issues').where({ draft_id: planId }).delete();
  await database('task_drafts').where({ draft_id: planId }).update({
    status: 'review', plan_json: JSON.stringify(plan), context_config: JSON.stringify({ mode: 'import', baseBranch: 'main' }),
  });
  const revision = (await database('task_drafts').where({ draft_id: planId }).first()).mcp_revision;
  const publish = tools.find(tool => tool.name === 'publish_plan')!;
  const titles: string[] = [];
  const publisher = { ...principal, github: {
    request: async (route: string, input: { title: string; body: string }) => {
      if (route.endsWith('/dependencies/blocked_by')) return { data: [] };
      assert.equal(route, 'POST /repos/{owner}/{repo}/issues');
      assert.doesNotMatch(input.body, /## Implementation|Acceptance Criteria/);
      const number = 10 * titles.push(input.title);
      return { data: { number, id: number * 100, html_url: `https://github.com/acme/repo/issues/${number}`, title: input.title } };
    },
  } };
  await publish.run({ principal: publisher, operationId: 'publish-import', args: publish.schema.parse({
    repository, planId, expectedRevision: revision, idempotencyKey: 'publish-import',
  }) } as never);
  assert.deepEqual(titles, plan.map(item => item.title));
  const published = await database('task_drafts').where({ draft_id: planId }).first();
  assert.equal(published.status, 'executed');
  assert.equal(JSON.parse(published.context_config).mode, 'import');
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);

  epicPR = { number: 999, labels: [] };
  // Sparse items carry no acceptance criteria: the preflight refuses until the start acknowledges it.
  assert.equal((await startFromUI(10, true)).status, 409);
  assert.equal(await core.getEpicExecutionQueue(planId), null);
  assert.equal((await startFromUI(10, true, true, { acknowledgePreflight: true })).status, 200);
  assert.deepEqual((await core.getEpicExecutionQueue(planId))?.issues, [10, 20]);
  for (const number of [10, 20]) {
    await completePlanIssue(number);
    await core.startEpicQueueHead(planId);
  }
  assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'completed');
});

test('a completed MCP subset stays idle until the UI queues and completes the remainder', async () => {
  epicPR = { number: 999, labels: [] };
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  await run({ issues: [10, 30] });
  const executionId = (await core.getEpicExecutionQueue(planId))?.executionId;
  await completePlanIssue(10);
  await completePlanIssue(30);
  await core.reconcileEpicExecutionQueues();
  assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'completed');
  assert.deepEqual(labelCalls.filter(call => call.labels.includes('AI')).map(call => call.number), [30]);
  assert.equal((await startFromUI(20)).status, 200);
  const remaining = await core.getEpicExecutionQueue(planId);
  assert.deepEqual(remaining?.issues, [20, 40]);
  assert.notEqual(remaining?.executionId, executionId);
  await completePlanIssue(20);
  assert.deepEqual(labelCalls.filter(call => call.labels.includes('AI')).slice(-1), [{ number: 40, labels: ['AI', 'base-epic'] }]);
  await completePlanIssue(40);
  assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'completed');
  assert.ok((await core.getEpicExecutionQueue(planId))?.finalizedAt);
  await core.reconcileEpicExecutionQueues();
  assert.equal(labelCalls.filter(call => call.number === 999).length, 1);
});

test('UI queues preserve issue model selections and do not publish successor trigger labels during setup', async () => {
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).update({ model_name: 'other' });
  assert.equal((await startFromUI(10)).status, 200);
  assert.equal((await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).first()).model_name, 'other');
  assert.deepEqual(issueLabels.get(20)?.sort(), ['base-epic', 'llm-other']);
  assert.equal(issueLabels.get(20)?.includes('AI'), false);
  await completePlanIssue(10);
  assert.deepEqual(labelCalls.filter(call => call.labels.includes('AI')).map(call => call.number), [10, 20]);
  assert.ok(issueLabels.get(20)?.includes('llm-other'));
});

test('recovery completes interrupted UI setup without replacing per-issue model choices or starting successors early', async () => {
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).update({ model_name: 'other' });
  queuedLabelFailure = true;
  assert.equal((await startFromUI(10)).status, 500);
  assert.equal((await core.getEpicExecutionQueue(planId))?.ready, false);
  await completePlanIssue(10);
  assert.equal(labelCalls.some(call => call.number === 20 && call.labels.includes('AI')), false);
  queuedLabelFailure = false;
  await database('epic_execution_queues').where({ draft_id: planId }).update({ created_at: 0 });
  await core.reconcileEpicExecutionQueues();
  assert.equal((await core.getEpicExecutionQueue(planId))?.ready, true);
  assert.equal((await core.getEpicExecutionQueue(planId))?.cursor, 1);
  assert.equal((await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).first()).model_name, 'other');
  assert.deepEqual(issueLabels.get(20)?.sort(), ['AI', 'base-epic', 'llm-test~other']);
  assert.deepEqual(labelCalls.filter(call => call.labels.includes('AI')).map(call => call.number), [10, 20]);
});

test('UI requests cannot compete with an active MCP queue', async () => {
  await run({ issues: [10, 20] });
  const queue = await core.getEpicExecutionQueue(planId);
  assert.equal((await startFromUI(30)).status, 409);
  assert.equal((await core.getEpicExecutionQueue(planId))?.executionId, queue?.executionId);
  assert.deepEqual(dispatches, [10]);
});

test('UI can replace a cancelled queue with the remaining epic', async () => {
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  await core.createEpicExecutionQueue({ draftId: planId, repository, issues: [10] });
  await core.cancelEpicExecutionQueue(planId);
  await completePlanIssue(10);
  assert.deepEqual(labelCalls, []);
  assert.equal((await startFromUI(20)).status, 200);
  assert.deepEqual((await core.getEpicExecutionQueue(planId))?.issues, [20, 30, 40]);
});

test('a failed UI epic head continues the epic instead of blocking it', async () => {
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  assert.equal((await startFromUI(10, true)).status, 200);
  assert.equal((await core.getEpicExecutionQueue(planId))?.advanceOn, 'terminal');
  // closeFailedPlanIssue records a failed task without a PR as closed.
  await core.updatePlanIssueStatus(repository, 10, core.PlanIssueStatus.CLOSED);
  const queue = await core.getEpicExecutionQueue(planId);
  assert.equal(queue?.cursor, 1);
  assert.equal(queue?.blockedReason, null);
  assert.deepEqual(labelCalls.filter(call => call.labels.includes('AI')).slice(-1),
    [{ number: 20, labels: ['AI', 'auto-merge', 'base-epic'] }]);
});

test('a non-epic auto-merge UI request starts the next pending issue after each merge or failure', async () => {
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  assert.equal((await startFromUI(30, true, false)).status, 200);
  const queue = await core.getEpicExecutionQueue(planId);
  assert.deepEqual(queue?.issues, [30, 10, 20, 40]);
  assert.equal(queue?.useEpic, false);
  assert.equal(queue?.advanceOn, 'terminal');
  assert.deepEqual(dispatches, [30]);
  assert.deepEqual(issueLabels.get(10)?.sort(), ['auto-merge', 'llm-model']);
  assert.equal(labelCalls.some(call => call.number !== 30 && call.labels.includes('AI')), false);
  await database('plan_issues').where({ draft_id: planId, issue_number: 30 }).update({ pr_number: 300 });
  issueLabels.set(30, [...issueLabels.get(30)!, 'AI-done']);
  await core.updatePlanIssueByPR(repository, 300, { status: core.PlanIssueStatus.MERGED });
  assert.deepEqual(issueLabels.get(10)?.sort(), ['AI', 'auto-merge', 'llm-model']);
  await core.updatePlanIssueStatus(repository, 10, core.PlanIssueStatus.CLOSED);
  assert.deepEqual(issueLabels.get(20)?.sort(), ['AI', 'auto-merge', 'llm-model']);
  // The plan's stored epic label belongs to an earlier epic run; non-epic successors must not target it.
  assert.deepEqual(labelCalls.filter(call => call.labels.includes('AI')).slice(1),
    [{ number: 10, labels: ['AI', 'auto-merge'] }, { number: 20, labels: ['AI', 'auto-merge'] }]);
  // Completing the non-epic queue must not activate the historical epic PR.
  epicPR = { number: 999, labels: [] };
  await completePlanIssue(20);
  assert.deepEqual(issueLabels.get(40)?.sort(), ['AI', 'auto-merge', 'llm-model']);
  await completePlanIssue(40);
  assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'completed');
  assert.ok((await core.getEpicExecutionQueue(planId))?.finalizedAt);
  await core.reconcileEpicExecutionQueues();
  assert.equal(epicLookups, 0);
  assert.equal(labelCalls.some(call => call.number === 999), false);
});

test('non-epic UI requests without auto-merge start only the requested issue', async () => {
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  assert.equal((await startFromUI(10, false, false)).status, 200);
  assert.equal(await core.getEpicExecutionQueue(planId), null);
  await completePlanIssue(10);
  assert.deepEqual(labelCalls.filter(call => call.labels.includes('AI')).map(call => call.number), [10]);
});

test('starting another auto-merge issue during an active queue runs it without replacing the queue', async () => {
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  assert.equal((await startFromUI(10, true, false)).status, 200);
  const executionId = (await core.getEpicExecutionQueue(planId))?.executionId;
  assert.equal((await startFromUI(20, true, false)).status, 200);
  assert.equal((await core.getEpicExecutionQueue(planId))?.executionId, executionId);
  await completePlanIssue(20);
  await completePlanIssue(10);
  assert.deepEqual(labelCalls.filter(call => call.labels.includes('AI')).map(call => call.number), [10, 20, 30]);
});

async function completeAllSelectedIssues() {
  await run({ issues: [10, 20, 30, 40] });
  await database('plan_issues').where({ draft_id: planId }).update({ status: 'merged' });
  await core.startEpicQueueHead(planId);
}

test('finalized epics are not relabeled after the processing label is consumed', async () => {
  epicPR = { number: 999, labels: [] };
  await completeAllSelectedIssues();
  assert.deepEqual(labelCalls.filter(call => call.number === 999), [{ number: 999, labels: ['AI'] }]);
  assert.ok((await core.getEpicExecutionQueue(planId))?.finalizedAt);
  issueLabels.set(999, ['AI-done']);
  assert.deepEqual(await core.reconcileEpicExecutionQueues(), { reconciled: 0 });
  assert.deepEqual(await core.reconcileEpicExecutionQueues(), { reconciled: 0 });
  assert.equal(epicLookups, 1);
});

test('GitHub labeling failure preserves the obligation for reconciliation', async () => {
  epicPR = { number: 999, labels: [] };
  epicLabelFailure = true;
  await completeAllSelectedIssues();
  assert.equal((await core.getEpicExecutionQueue(planId))?.finalizedAt, null);
  epicLabelFailure = false;
  await core.reconcileEpicExecutionQueues();
  assert.ok((await core.getEpicExecutionQueue(planId))?.finalizedAt);
  assert.equal(labelCalls.filter(call => call.number === 999).length, 1);
});

test('queue recovery uses persisted epic evidence to retry finalization', async () => {
  epicPR = { number: 999, labels: [] };
  epicLabelFailure = true;
  await completeAllSelectedIssues();
  assert.equal((await core.getEpicExecutionQueue(planId))?.finalizedAt, null);
  epicLabelFailure = false;
  await core.reconcileEpicExecutionQueues();
  assert.deepEqual(labelCalls.filter(call => call.number === 999), [{ number: 999, labels: ['AI'] }]);
  assert.ok((await core.getEpicExecutionQueue(planId))?.finalizedAt);
});

test('no open epic PR resolves finalization without repeating GitHub lookups', async () => {
  await completeAllSelectedIssues();
  assert.ok((await core.getEpicExecutionQueue(planId))?.finalizedAt);
  assert.equal(epicLookups, 1);
  await core.reconcileEpicExecutionQueues();
  assert.equal(epicLookups, 1);
});

test('pausing during epic lookup defers labeling until recovery after resume', async () => {
  epicPR = { number: 999, labels: [] };
  afterEpicLookup = async () => { await core.pauseDraft(planId); };
  await completeAllSelectedIssues();
  assert.equal(labelCalls.some(call => call.number === 999), false);
  assert.equal((await core.getEpicExecutionQueue(planId))?.finalizedAt, null);
  afterEpicLookup = undefined;
  await core.reconcileEpicExecutionQueues();
  assert.equal(labelCalls.some(call => call.number === 999), false);
  await core.resumeDraft(planId);
  await core.reconcileEpicExecutionQueues();
  assert.equal(labelCalls.filter(call => call.number === 999).length, 1);
  assert.ok((await core.getEpicExecutionQueue(planId))?.finalizedAt);
});

test('a child becoming pending during epic lookup keeps finalization owed', async () => {
  epicPR = { number: 999, labels: [] };
  afterEpicLookup = async () => {
    await database('plan_issues').where({ draft_id: planId, issue_number: 40 }).update({ status: 'pending' });
  };
  await completeAllSelectedIssues();
  assert.equal(labelCalls.some(call => call.number === 999), false);
  assert.equal((await core.getEpicExecutionQueue(planId))?.finalizedAt, null);
  afterEpicLookup = undefined;
  await database('plan_issues').where({ draft_id: planId, issue_number: 40 }).update({ status: 'merged' });
  await core.reconcileEpicExecutionQueues();
  assert.ok((await core.getEpicExecutionQueue(planId))?.finalizedAt);
});

test('replacement during epic lookup revokes the old finalizer before labeling', async () => {
  epicPR = { number: 999, labels: [] };
  afterEpicLookup = async () => {
    await core.createEpicExecutionQueue({ draftId: planId, repository, issues: [40] });
  };
  await completeAllSelectedIssues();
  assert.equal(labelCalls.some(call => call.number === 999), false);
  const queue = await core.getEpicExecutionQueue(planId);
  assert.equal(queue?.status, 'active');
  assert.equal(queue?.finalizedAt, null);
  assert.equal(queue?.finalizationStartedAt, null);
});

for (const failure of ['prepare', 'dispatch'] as const) {
  test(`parallel finalization survives second child ${failure} failure after the first starts`, async () => {
    epicPR = { number: 999, labels: [] };
    if (failure === 'prepare') prepareFailureNumber = 10;
    else dispatchFailureNumber = 20;
    await assert.rejects(run({ issues: [10, 20], epicExecution: 'parallel' }), new RegExp(`${failure} failed`));
    assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'active');
    assert.equal((await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).first()).status, 'processing');
    if (failure === 'prepare') {
      assert.equal(await database('mcp_records').where({ kind: 'issue_execution', id: `${planId}:20` }).first(), undefined);
      prepareFailureNumber = undefined;
      await run({ issues: [20], epicExecution: 'parallel', idempotencyKey: 'retry-child' });
      assert.equal((await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).first()).status, 'processing');
    } else {
      assert.ok(await database('mcp_records').where({ kind: 'issue_execution', id: `${planId}:20` }).first());
    }
    for (const number of [20, 30, 40]) await core.updatePlanIssueStatus(repository, number, core.PlanIssueStatus.CLOSED);
    await completePlanIssue(10);
    assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'completed');
    assert.ok((await core.getEpicExecutionQueue(planId))?.finalizedAt);
    assert.equal(labelCalls.filter(call => call.number === 999).length, 1);
  });
}

for (const epicExecution of ['parallel', 'sequential']) {
  test(`${epicExecution} preparation failure before any dispatch cancels only its own queue`, async () => {
    prepareFailureNumber = 0;
    await assert.rejects(run({ epicExecution }), /prepare failed/);
    assert.deepEqual(dispatches, []);
    assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'cancelled');
  });
}

for (const useEpic of [true, false]) {
  test(`UI useEpic=${useEpic} retains its queue when implementation starts then rejects`, async () => {
    await database('plan_issues').where({ draft_id: planId }).update(models[0]);
    const { enqueueEpicImplementation, enqueueAutoMergeImplementation } = await import('../routes/planIssueEpicQueue.js');
    const enqueue = useEpic ? enqueueEpicImplementation : enqueueAutoMergeImplementation;
    await assert.rejects(enqueue({ draftId: planId, repository, issueNumber: 10, autoMerge: true,
      contextConfig: null, implement: async () => {
        await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).update({ status: 'processing' });
        throw new Error('uncertain dispatch');
      } }), /uncertain dispatch/);
    assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'active');
    assert.equal((await core.getEpicExecutionQueue(planId))?.ready, false);
  });
}

test('preparation failure under an existing epic cannot cancel its finalization obligation', async () => {
  await run({ issues: [10] });
  const original = await core.getEpicExecutionQueue(planId);
  prepareFailureNumber = 10;
  await assert.rejects(run({ issues: [20], epicExecution: 'parallel' }), /prepare failed/);
  const queue = await core.getEpicExecutionQueue(planId);
  assert.equal(queue?.executionId, original?.executionId);
  assert.equal(queue?.status, 'active');
  prepareFailureNumber = undefined;
  await run({ issues: [20], epicExecution: 'parallel' });
  assert.equal((await core.getEpicExecutionQueue(planId))?.executionId, original?.executionId);
  assert.equal((await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).first()).status, 'processing');
});


test('UI epic rejected before publishing labels can be retried', async () => {
  await database('task_drafts').where({ draft_id: planId }).update({ context_config: JSON.stringify({ useEpic: true }) });
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  initialEpicFailure = true;
  assert.equal((await startFromUI(10)).status, 500);
  initialEpicFailure = false;
  assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'cancelled');
  assert.equal((await startFromUI(10)).status, 200);
});

test('reconciliation cancels a never-started MCP queue and releases its claims for retry', async () => {
  configFailure = true;
  await assert.rejects(run(), /selector sync failed/);
  await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).update({ status: 'pending', agent_alias: null, model_name: null });
  issueLabels.set(10, []);
  await database('epic_execution_queues').where({ draft_id: planId }).update({ created_at: 0 });
  await core.reconcileEpicExecutionQueues();
  assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'cancelled');
  configFailure = false;
  assert.equal((await run({ idempotencyKey: 'epic-request-retry' })).status, 202);
});

test('a competing auto-merge request loses its claim before any successor configuration', async () => {
  const { enqueueAutoMergeImplementation } = await import('../routes/planIssueEpicQueue.js');
  afterIssueLoad = async () => { await run({ issues: [10, 20], autoMerge: false }); };
  await enqueueAutoMergeImplementation({ draftId: planId, issueNumber: 30, repository, contextConfig: null, implement: async () => undefined });
  assert.deepEqual(issueLabels.get(20)?.sort(), ['base-epic', 'llm-model']);
  assert.deepEqual((await core.getEpicExecutionQueue(planId))?.issues, [10, 20]);
  // A stale label added out of band must still be removed by dispatch authority.
  issueLabels.set(20, [...issueLabels.get(20)!, 'auto-merge']);
  await completePlanIssue(10);
  assert.equal(issueLabels.get(20)?.includes('auto-merge'), false);
});

for (const partial of [{ agent_alias: null, model_name: null }, { agent_alias: 'test', model_name: null }, { agent_alias: null, model_name: 'model' }, { agent_alias: null, model_name: 'other' }]) {
  test(`setup recovery resolves successor defaults independently of the head: ${JSON.stringify(partial)}`, async () => {
    const defaultAgent = mock.method(registry, 'getDefaultAgent', () => registry.getAgentByAlias('test'));
    try {
      await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).update({ agent_alias: 'test', model_name: 'other', status: 'processing' });
      await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).update(partial);
      issueLabels.set(10, ['base-epic', 'llm-test~other', 'AI']);
      await core.createEpicExecutionQueue({ draftId: planId, repository, issues: [10, 20], ready: false }, { now: () => 0 });
      await core.reconcileEpicExecutionQueues();
      const successor = await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).first();
      assert.equal(successor.agent_alias, 'test');
      assert.equal(successor.model_name, partial.model_name ?? 'model');
      assert.equal((await core.getEpicExecutionQueue(planId))?.ready, true);
      assert.equal(issueLabels.get(20)?.includes(`llm-test~${partial.model_name ?? 'model'}`), true);
    } finally { defaultAgent.mock.restore(); }
  });
}

test('successful no-change head releases its successor with auto-merge disabled', async () => {
  // The completion obligation is retained, then released by compare-and-delete once settled.
  const { createNoChangeCompletionStoreDouble } = await import('../../../test/fixtures/noChangeCompletionStoreDouble.js');
  const store = createNoChangeCompletionStoreDouble();
  const completions = { get size() { return store.records().length; } };
  await mock.module('../../../src/jobs/issueJob/config.js', { namedExports: { redisClient: store } });
  await mock.module('../../../src/github/autoMergeOperations.js', { namedExports: { enableAutoMerge: async () => ({ success: true }) } });
  const { handleNoCodeChanges } = await import('../../../src/jobs/issueJobPostProcessingHelpers.js');
  await run({ issues: [10, 20], autoMerge: false });
  await handleNoCodeChanges({ octokit: await core.getAuthenticatedOctokit(),
    issueRef: { repoOwner: 'acme', repoName: 'repo', number: 10 } as never,
    claudeResult: { success: true } as never, currentIssueData: { data: { labels: [{ name: 'AI' }] } },
    AI_PROCESSING_TAG: 'AI-processing', AI_DONE_TAG: 'AI-done', correlatedLogger: core.logger });
  assert.equal((await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).first()).status, 'merged');
  assert.equal((await core.getEpicExecutionQueue(planId))?.cursor, 1);
  assert.deepEqual(labelCalls.filter(call => call.labels.includes('AI')).map(call => call.number), [20]);
  assert.equal(issueLabels.get(20)?.includes('auto-merge'), false);
  assert.equal(completions.size, 0, 'the settled completion owes nothing');
});


test('non-epic queue owns successors and holds advancement across configuration awaits', async () => {
  const { enqueueAutoMergeImplementation } = await import('../routes/planIssueEpicQueue.js');
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  beforeAuth = async () => {
    const queue = await core.getEpicExecutionQueue(planId);
    assert.equal(queue?.ready, false);
    await completePlanIssue(10);
    assert.equal((await core.getEpicExecutionQueue(planId))?.cursor, 0);
    assert.equal(labelCalls.some(call => call.labels.includes('AI')), false);
  };
  await enqueueAutoMergeImplementation({ draftId: planId, issueNumber: 10, repository, contextConfig: null,
    implement: async () => { await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).update({ status: 'processing' }); } });
  assert.equal((await core.getEpicExecutionQueue(planId))?.ready, true);
  assert.equal((await core.getEpicExecutionQueue(planId))?.cursor, 1);
  assert.deepEqual(labelCalls.filter(call => call.labels.includes('AI')).map(call => call.number), [20]);
});

for (const evidence of ['processing-label', 'status-changed-during-read', 'replacement'] as const) {
  test(`never-started cancellation preserves durable work with ${evidence}`, async () => {
    const queue = await core.createEpicExecutionQueue({ draftId: planId, repository, issues: [10, 20], ready: false });
    if (evidence === 'processing-label') issueLabels.set(10, ['AI']);
    if (evidence === 'status-changed-during-read') afterIssueRead = async () => {
      await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).update({ status: 'processing' });
    };
    if (evidence === 'replacement') afterIssueRead = async () => {
      await core.cancelEpicExecutionQueue(planId, queue.executionId);
      await core.createEpicExecutionQueue({ draftId: planId, repository, issues: [10, 20], ready: false });
    };
    assert.equal(await core.cancelUnstartedEpicExecutionQueue(queue), false);
    assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'active');
  });
}

test('retry only releases MCP claims belonging to the cancelled execution', async () => {
  const queue = await core.createEpicExecutionQueue({ draftId: planId, repository, issues: [10, 20], ready: false });
  await core.cancelUnstartedEpicExecutionQueue(queue);
  await database('mcp_records').insert({ kind: 'issue_execution', id: `${planId}:20`, owner_id: 'user',
    value: JSON.stringify({ operationId: 'other', executionId: 'other-execution' }), expires_at: null });
  await assert.rejects(run({ issues: [10, 20] }), error => error instanceof McpError && error.code === 'IMPLEMENTATION_ALREADY_REQUESTED');
  assert.equal((await database('mcp_records').where({ kind: 'issue_execution', id: `${planId}:20` }).first()).value,
    JSON.stringify({ operationId: 'other', executionId: 'other-execution' }));
});

test('non-epic configuration failure is recovered without restoring the draft epic branch', async () => {
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  queuedLabelFailure = true;
  assert.equal((await startFromUI(10, true, false)).status, 500);
  assert.equal((await core.getEpicExecutionQueue(planId))?.ready, false);
  queuedLabelFailure = false;
  await database('epic_execution_queues').where({ draft_id: planId }).update({ created_at: 0 });
  await core.reconcileEpicExecutionQueues();
  assert.equal((await core.getEpicExecutionQueue(planId))?.ready, true);
  assert.equal(issueLabels.get(20)?.some(label => label.startsWith('base-')), false);
  assert.equal(issueLabels.get(20)?.includes('auto-merge'), true);
});

for (const entry of ['MCP', 'UI epic', 'UI auto-merge'] as const) {
  for (const observedStatus of ['pending', 'merged'] as const) {
    test(`${entry} recovers the requested head model after dispatch interrupts before persistence (${observedStatus})`, async () => {
      await database('plan_issues').where({ draft_id: planId }).update({ agent_alias: 'test', model_name: 'other' });
      issueLabels.set(10, ['llm-test~other']);
      interruptHeadPersistence = true;
      if (entry === 'MCP') {
        const realHandler = createImplementIssueHandler({ verifyOwnership: async () => ({ authorized: true,
          draft: await database('task_drafts').where({ draft_id: planId }).first() }) }, { enqueueEpics: false });
        const handler = mock.method(planner, 'implementIssue', realHandler as never);
        try { await assert.rejects(run({ issues: [10, 20] }), error => error instanceof McpError && error.status === 500); }
        finally { handler.mock.restore(); }
      } else {
        assert.equal((await startFromUI(10, true, entry === 'UI epic', { models })).status, 500);
      }
      interruptHeadPersistence = false;
      const queue = (await core.getEpicExecutionQueue(planId))!;
      assert.equal(queue.ready, false);
      assert.deepEqual(queue.headSelection, models[0]);
      assert.equal((await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).first()).model_name, 'other');
      assert.ok(issueLabels.get(10)?.includes('llm-test~model'));
      assert.equal(issueLabels.get(10)?.includes('llm-test~other'), false);
      await database('epic_execution_queues').where({ draft_id: planId }).update({ created_at: 0 });
      if (observedStatus === 'merged') issueLabels.set(10, [...issueLabels.get(10)!, 'AI-done']);
      await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).update({ status: observedStatus });
      await core.reconcileEpicExecutionQueues();
      assert.equal((await core.getEpicExecutionQueue(planId))?.ready, true);
      assert.equal((await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).first()).model_name, 'model');
      await completePlanIssue(10);
      assert.equal((await core.getEpicExecutionQueue(planId))?.cursor, 1);
      assert.ok(issueLabels.get(20)?.includes('AI'));
    });
  }
}

test('a remaining non-epic auto-merge execution inherits unresolved epic finalization', async () => {
  epicPR = { number: 999, labels: [] };
  await run({ issues: [10] });
  await completePlanIssue(10);
  const previous = (await core.getEpicExecutionQueue(planId))!;
  assert.equal(previous.status, 'completed');
  assert.equal(previous.finalizedAt, null);
  await database('plan_issues').where({ draft_id: planId }).whereIn('issue_number', [20, 30, 40]).update(models[0]);
  assert.equal((await startFromUI(20, true, false)).status, 200);
  const replacement = (await core.getEpicExecutionQueue(planId))!;
  assert.notEqual(replacement.executionId, previous.executionId);
  assert.equal(replacement.useEpic, false);
  assert.equal(replacement.owesEpicFinalization, true);
  // The inherited obligation also covers a fresh parallel epic entry point.
  await run({ issues: [40], epicExecution: 'parallel' });
  assert.equal((await core.getEpicExecutionQueue(planId))?.executionId, replacement.executionId);
  for (const number of [20, 30, 40]) await completePlanIssue(number);
  assert.equal(labelCalls.filter(call => call.number === 999).length, 1);
  assert.ok((await core.getEpicExecutionQueue(planId))?.finalizedAt);
});

test('parallel failure releases later never-attempted children but preserves uncertain dispatch claims', async () => {
  dispatchFailureNumber = 20;
  await assert.rejects(run({ issues: [10, 20, 30], epicExecution: 'parallel' }), /dispatch failed/);
  for (const number of [10, 20]) assert.ok(await database('mcp_records').where({ kind: 'issue_execution', id: `${planId}:${number}` }).first());
  assert.equal(await database('mcp_records').where({ kind: 'issue_execution', id: `${planId}:30` }).first(), undefined);
  dispatchFailureNumber = undefined;
  await run({ issues: [30], epicExecution: 'parallel' });
  assert.equal((await database('plan_issues').where({ draft_id: planId, issue_number: 30 }).first()).status, 'processing');
});

test('setup recovery cannot restore a stale head selection after the execution is replaced', async () => {
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  const old = await core.createEpicExecutionQueue({ draftId: planId, repository, issues: [10, 20], ready: false,
    headSelection: { agent_alias: 'test', model_name: 'other' } }, { now: () => 0 });
  issueLabels.set(10, ['base-epic', 'llm-test~other', 'AI']);
  afterIssueRead = async () => {
    await core.cancelEpicExecutionQueue(planId, old.executionId);
    await core.createEpicExecutionQueue({ draftId: planId, repository, issues: [10, 30], ready: false, headSelection: models[0] });
  };
  await core.reconcileEpicExecutionQueues();
  assert.equal((await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).first()).model_name, 'model');
  assert.notEqual((await core.getEpicExecutionQueue(planId))?.executionId, old.executionId);
  assert.equal((await core.getEpicExecutionQueue(planId))?.ready, false);
});

async function queueRemainingFromUI(body: Record<string, unknown> = {}) {
  const handler = createQueueRemainingHandler({ verifyOwnership: async () => ({ authorized: true,
    draft: await database('task_drafts').where({ draft_id: planId }).first() }) });
  let status = 200;
  let payload: unknown;
  const response = { status(code: number) { status = code; return this; }, json(value: unknown) { payload = value; } };
  await handler({ params: { id: planId }, user: { id: 'user' }, body } as never, response as never);
  return { status, body: payload as { queued?: number[]; alreadyQueued?: boolean; error?: string } };
}

test('Queue Remaining queues pending epic issues behind a running issue without starting them', async () => {
  await database('task_drafts').where({ draft_id: planId }).update({ context_config: JSON.stringify({ useEpic: true, epicLabel: 'base-epic' }) });
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).update({ status: 'processing' });
  const result = await queueRemainingFromUI();
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.queued, [20, 30, 40]);
  const queue = await core.getEpicExecutionQueue(planId);
  assert.deepEqual(queue?.issues, [10, 20, 30, 40]);
  assert.equal(queue?.ready, true);
  assert.equal(labelCalls.some(call => call.labels.includes('AI')), false);
  assert.deepEqual(issueLabels.get(20)?.sort(), ['base-epic', 'llm-model']);
  await completePlanIssue(10);
  assert.deepEqual(labelCalls.filter(call => call.labels.includes('AI')).map(call => call.number), [20]);
});

test('Queue Remaining extends an active queue once and is idempotent afterwards', async () => {
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  await database('task_drafts').where({ draft_id: planId }).update({ context_config: JSON.stringify({ useEpic: true, epicLabel: 'base-epic' }) });
  await run({ issues: [10, 30] });
  const executionId = (await core.getEpicExecutionQueue(planId))?.executionId;
  const first = await queueRemainingFromUI();
  assert.equal(first.status, 200);
  assert.equal(first.body.alreadyQueued, false);
  const queue = await core.getEpicExecutionQueue(planId);
  assert.equal(queue?.executionId, executionId);
  assert.deepEqual(queue?.issues, [10, 30, 20, 40]);
  assert.equal(issueLabels.get(20)?.includes('AI'), false);
  const second = await queueRemainingFromUI();
  assert.equal(second.status, 200);
  assert.equal(second.body.alreadyQueued, true);
  assert.deepEqual((await core.getEpicExecutionQueue(planId))?.issues, [10, 30, 20, 40]);
});

test('Queue Remaining defers to the row start when nothing runs, and needs auto-merge outside an epic', async () => {
  await database('task_drafts').where({ draft_id: planId }).update({ context_config: JSON.stringify({ autoMerge: true }) });
  assert.equal((await queueRemainingFromUI()).status, 409);
  await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).update({ status: 'processing' });
  assert.equal((await queueRemainingFromUI({ autoMerge: false })).status, 409);
  assert.equal(await core.getEpicExecutionQueue(planId), null);
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  const queued = await queueRemainingFromUI();
  assert.equal(queued.status, 200);
  const queue = await core.getEpicExecutionQueue(planId);
  assert.equal(queue?.useEpic, false);
  assert.deepEqual(issueLabels.get(30)?.sort(), ['auto-merge', 'llm-model']);
});

// Graph epics: 30 depends on 10; 20 depends on 40 (published after it); 10 and 40 are independent.
async function recordGraph() {
  await database('plan_issues').where({ draft_id: planId, issue_number: 30 }).update({ depends_on_issues: JSON.stringify([10]) });
  await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).update({ depends_on_issues: JSON.stringify([40]) });
}
const startedByQueue = () => labelCalls.filter(call => call.labels.includes('AI')).map(call => call.number);

/** The plan's links were all written at publish, so a graph start reads them back. */
async function recordLinkSync() {
  await database('task_drafts').where({ draft_id: planId }).update({ context_config: JSON.stringify({ epicLabel: 'base-epic',
    dependencyLinks: { syncedAt: 'then', links: [{ issue: 30, blockedBy: 10, status: 'created' }, { issue: 20, blockedBy: 40, status: 'created' }] } }) });
}
const inPlanLink = (number: number) => ({ id: 5000 + number, number, repository });
const storedPrerequisites = async (issue: number) =>
  JSON.parse((await database('plan_issues').where({ draft_id: planId, issue_number: issue }).first()).depends_on_issues ?? '[]');

test('graph MCP start reads the GitHub links back: an added link delays the dependant, a removed one releases it', async () => {
  epicPR = { number: 999, labels: [] };
  await recordGraph();
  await recordLinkSync();
  // On GitHub: #30 no longer waits for #10; #40 now waits for #30; #20 still waits for #40.
  blockedByLinks = new Map([[40, [inPlanLink(30)]], [20, [inPlanLink(40)]]]);
  const result = await run({ issues: [10, 20, 30, 40], epicExecution: 'graph', maxParallel: 3 });
  const data = result.data as Record<string, unknown>;
  assert.deepEqual([data.started, data.queued], [[10, 30], [20, 40]]);
  assert.deepEqual([await storedPrerequisites(30), await storedPrerequisites(40)], [[], [30]]);
  const queue = await core.getEpicExecutionQueue(planId);
  assert.deepEqual(queue!.items.map(item => [item.issueNumber, item.dependsOn]), [[10, []], [20, [40]], [30, []], [40, [30]]]);
  await completePlanIssue(30);
  assert.deepEqual(startedByQueue(), [30, 40]);
});

test('graph MCP start holds an issue blocked by an open issue outside the plan, and get_plan explains it', async () => {
  await recordLinkSync();
  blockedByLinks = new Map([[20, [{ id: 777, number: 7, repository: 'acme/infra' }]], [30, [inPlanLink(10)]], [40, [inPlanLink(30)]]]);
  await run({ issues: [10, 20, 30, 40], epicExecution: 'graph' });
  assert.deepEqual(startedByQueue(), []);
  const plan = (await getPlan.run({ principal, args: { repository, planId } } as never)).data as {
    epicQueue: ReturnType<typeof core.summarizeEpicQueue>; dependencyLinksReadback: Record<string, unknown> };
  const twenty = plan.epicQueue!.issueStates.find(state => state.issue === 20)!;
  assert.equal(twenty.schedule, 'waiting');
  assert.deepEqual(twenty.waitingOnExternal, [{ repository: 'acme/infra', number: 7 }]);
  assert.match(twenty.blockedReason!, /acme\/infra#7 outside this plan/);
  assert.deepEqual(plan.dependencyLinksReadback, { enabled: true, authoritative: 'github', reason: null });
});

test('graph MCP start refuses links that form a cycle with a preflight error naming it, and keeps the stored dependencies', async () => {
  await recordGraph();
  await recordLinkSync();
  blockedByLinks = new Map([[20, [inPlanLink(30)]], [30, [inPlanLink(20)]]]);
  await assert.rejects(run({ issues: [10, 20, 30, 40], epicExecution: 'graph' }), error => {
    const cycle = preflightRefusal(error).errors.find(entry => entry.code === 'DEPENDENCY_CYCLE');
    assert.ok(cycle);
    assert.match(cycle.message, /#20 -> #30 -> #20/);
    return true;
  });
  assert.deepEqual([await storedPrerequisites(20), await storedPrerequisites(30)], [[40], [10]]);
  assert.deepEqual(dispatches, []);
});

test('graph MCP start reports a links cycle even when no selected issue is ready under the stored dependencies', async () => {
  await recordGraph();
  await recordLinkSync();
  blockedByLinks = new Map([[20, [inPlanLink(30)]], [30, [inPlanLink(20)]]]);
  // #20 waits for #40 and #30 for #10, both unmerged and unselected: the dispatch ordering alone would refuse with PRECONDITION_FAILED.
  await assert.rejects(run({ issues: [20, 30], epicExecution: 'graph' }), error => {
    const preflight = preflightRefusal(error);
    assert.match(preflight.errors.find(entry => entry.code === 'DEPENDENCY_CYCLE')?.message ?? '', /#20 -> #30 -> #20/);
    return true;
  });
  assert.deepEqual([await storedPrerequisites(20), await storedPrerequisites(30)], [[40], [10]]);
  // Acknowledging the preflight does not start issues the stored dependencies hold: the dispatch refusal follows.
  await assert.rejects(run({ issues: [20, 30], epicExecution: 'graph', acknowledgePreflight: true, idempotencyKey: 'epic-request-2' }),
    error => error instanceof McpError && error.code === 'PRECONDITION_FAILED');
  assert.deepEqual(dispatches, []);
  assert.equal((await database('mcp_records').where({ kind: 'issue_execution' })).length, 0);
  assert.equal(await core.getEpicExecutionQueue(planId), null);
});

test('graph REST start reports a links cycle even when no pending issue is ready under the stored dependencies', async () => {
  await recordGraph();
  await recordLinkSync();
  // #10 and #40 closed without merging: under the stored dependencies neither pending issue can ever start.
  await database('plan_issues').where({ draft_id: planId }).whereIn('issue_number', [10, 40]).update({ status: 'failed' });
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  blockedByLinks = new Map([[20, [inPlanLink(30)]], [30, [inPlanLink(20)]]]);
  const response = await withInstallationLinks(() => startFromUI(20, false, true, { epicExecution: 'graph' }));
  assert.equal(response.status, 409, JSON.stringify(response.body));
  const body = response.body as { code?: string; preflight?: { errors: Array<{ code: string; message: string }> } };
  assert.equal(body.code, 'PREFLIGHT_FAILED');
  assert.match(body.preflight?.errors.find(entry => entry.code === 'DEPENDENCY_CYCLE')?.message ?? '', /#20 -> #30 -> #20/);
  assert.deepEqual([await storedPrerequisites(20), await storedPrerequisites(30)], [[40], [10]]);
  const acknowledged = await withInstallationLinks(() => startFromUI(20, false, true, { epicExecution: 'graph', acknowledgePreflight: true }));
  assert.equal(acknowledged.status, 409);
  assert.match(String((acknowledged.body as { error?: string }).error), /No pending issue is ready/);
  assert.deepEqual(dispatches, []);
  assert.equal(await core.getEpicExecutionQueue(planId), null);
});

test('graph MCP start runs on the stored dependencies when the links cannot be read or were not all written', async () => {
  await recordGraph();
  await recordLinkSync();
  blockedByLinks = null;
  const result = await run({ issues: [10, 20, 30, 40], epicExecution: 'graph' });
  assert.deepEqual((result.data as Record<string, unknown>).started, [10, 40]);
  assert.deepEqual([await storedPrerequisites(20), await storedPrerequisites(30)], [[40], [10]]);
  // A plan whose link sync failed at publish: get_plan says the stored copy is authoritative.
  await database('task_drafts').where({ draft_id: planId }).update({ context_config: JSON.stringify({ epicLabel: 'base-epic',
    dependencyLinks: { syncedAt: 'then', links: [{ issue: 30, blockedBy: 10, status: 'failed', error: '403' }] } }) });
  const plan = (await getPlan.run({ principal, args: { repository, planId } } as never)).data as { dependencyLinksReadback: Record<string, unknown> };
  assert.equal(plan.dependencyLinksReadback.authoritative, 'database');
});

test('get_plan returns the epic tracking issue stored on the plan, or null without one', async () => {
  const read = async () => ((await getPlan.run({ principal, args: { repository, planId } } as never)).data as { epicTrackingIssue: number | null }).epicTrackingIssue;
  assert.equal(await read(), null);
  await database('task_drafts').where({ draft_id: planId }).update({ context_config: JSON.stringify({ epicLabel: 'base-epic', epicPrNumber: 999, epicTrackingIssue: 77 }) });
  assert.equal(await read(), 77);
});

test('sequential and parallel epic starts and starts without an epic read no links', async () => {
  await recordLinkSync();
  blockedByLinks = new Map([[30, [inPlanLink(40)]]]);
  await run();
  await run({ issues: [20], useEpic: false, idempotencyKey: 'epic-request-2' });
  assert.equal(githubCalls.some(route => route.endsWith('/dependencies/blocked_by')), false);
  assert.deepEqual(await storedPrerequisites(30), []);
});

/** The plan's links were all written at publish; no epic branch exists yet. */
async function recordLinkSyncWithoutEpic() {
  await database('task_drafts').where({ draft_id: planId }).update({ context_config: JSON.stringify({
    dependencyLinks: { syncedAt: 'then', links: [{ issue: 30, blockedBy: 10, status: 'created' }] } }) });
}
const outsideIssue = (number: number) => ({ id: 7000 + number, number, repository: 'acme/infra' });
/** The sweep's lookups of outside issues: open unless listed as closed. */
const closedOutside = new Set<string>();
const sweepRequest = async (_route: string, input: Record<string, unknown>) =>
  ({ data: { state: closedOutside.has(`${input.owner}/${input.repo}#${input.issue_number}`) ? 'closed' : 'open' } });
const storedEpicLabel = async () => JSON.parse((await database('task_drafts').where({ draft_id: planId }).first()).context_config).epicLabel;
/** REST read-back uses the installation credential: its "blocked by" reads come from `blockedByLinks` too. */
async function withInstallationLinks<T>(work: () => Promise<T>): Promise<T> {
  const route: GithubRoute = [candidate => candidate.endsWith('/dependencies/blocked_by'), async number => ({
    data: (blockedByLinks?.get(number) ?? []).map(blocker => ({ id: blocker.id, number: blocker.number,
      repository_url: `https://api.github.com/repos/${blocker.repository}`, state: blocker.state ?? 'open' })) })];
  githubRoutes.unshift(route);
  try { return await work(); } finally { githubRoutes.splice(githubRoutes.indexOf(route), 1); }
}

test('pure policy queues a graph whose every ready issue waits outside the plan without a head', () => {
  const input = { issues: [10, 30], planOrder: [10, 20, 30, 40], useEpic: true, modelCount: 1, epicExecution: 'graph' as const };
  const externalBlockers = new Map([[10, [outsideIssue(7)]]]);
  const dispatch = planEpicDispatch({ ...input, dependencies: new Map([[30, [10]]]), externalBlockers });
  assert.deepEqual([dispatch.dispatchNow, dispatch.queued], [[], [10, 30]]);
  assert.deepEqual(dispatch.externalBlockers!.get(10), [outsideIssue(7)]);
  // Waiting on a plan prerequisite that is not merged is still refused.
  assert.throws(() => planEpicDispatch({ ...input, issues: [30], dependencies: new Map([[30, [10]]]), externalBlockers }),
    error => error instanceof McpError && error.code === 'PRECONDITION_FAILED');
});

test('graph MCP start of a single issue blocked outside the plan queues it, and the sweep starts it once that issue closes', async () => {
  closedOutside.clear();
  await recordLinkSyncWithoutEpic();
  blockedByLinks = new Map([[10, [outsideIssue(7)]]]);
  const result = await run({ issues: [10], epicExecution: 'graph' });
  const data = result.data as Record<string, unknown>;
  assert.deepEqual([data.started, data.queued], [[], [10]]);
  assert.deepEqual(dispatches, [], 'no head goes through the implementation handler');
  assert.equal(await storedEpicLabel(), 'base-epic', 'the epic branch is established for the queued dispatches');
  const queue = await core.getEpicExecutionQueue(planId);
  assert.deepEqual([queue?.status, queue?.ready, queue?.items[0].dispatchedAt], ['active', true, null]);
  assert.deepEqual(issueLabels.get(10), ['llm-model', 'base-epic'], 'configured as a queued issue, without the processing label');
  await core.reconcileEpicExecutionQueues({ githubRequest: sweepRequest });
  assert.deepEqual(startedByQueue(), []);
  closedOutside.add('acme/infra#7');
  await core.reconcileEpicExecutionQueues({ githubRequest: sweepRequest });
  assert.deepEqual(startedByQueue(), [10]);
  assert.deepEqual(labelCalls.find(call => call.number === 10 && call.labels.includes('AI'))?.labels, ['AI', 'base-epic']);
});

test('graph MCP start whose every ready root waits outside the plan queues them all and releases each as its blocker closes', async () => {
  closedOutside.clear();
  await recordLinkSyncWithoutEpic();
  blockedByLinks = new Map([[10, [outsideIssue(7)]], [40, [outsideIssue(8)]], [30, [inPlanLink(10)]], [20, [inPlanLink(40)]]]);
  const result = await run({ issues: [10, 20, 30, 40], epicExecution: 'graph' });
  assert.deepEqual((result.data as Record<string, unknown>).started, []);
  assert.deepEqual(dispatches, []);
  closedOutside.add('acme/infra#8');
  await core.reconcileEpicExecutionQueues({ githubRequest: sweepRequest });
  assert.deepEqual(startedByQueue(), [40]);
  await completePlanIssue(40);
  assert.deepEqual(startedByQueue(), [40, 20]);
});

test('a failed setup of a headless graph MCP start withdraws the unstarted execution so the start can be requested again', async () => {
  await recordLinkSyncWithoutEpic();
  blockedByLinks = new Map([[10, [outsideIssue(7)]]]);
  initialEpicFailure = true;
  await assert.rejects(run({ issues: [10], epicExecution: 'graph' }), /GitHub unavailable/);
  initialEpicFailure = false;
  const withdrawn = await core.getEpicExecutionQueue(planId);
  assert.deepEqual([withdrawn?.status, withdrawn?.unstarted], ['cancelled', true]);
  assert.deepEqual(dispatches, []);
  const retried = await run({ issues: [10], epicExecution: 'graph', idempotencyKey: 'epic-request-2' });
  assert.deepEqual((retried.data as Record<string, unknown>).queued, [10]);
  assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'active');
});

test('graph REST start of a single issue blocked outside the plan queues it, and the sweep starts it once that issue closes', async () => {
  closedOutside.clear();
  await recordLinkSyncWithoutEpic();
  await database('plan_issues').where({ draft_id: planId }).whereIn('issue_number', [20, 30, 40]).update({ status: 'merged' });
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  blockedByLinks = new Map([[10, [outsideIssue(7)]]]);
  const response = await withInstallationLinks(() => startFromUI(10, false, true, { epicExecution: 'graph' }));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal((response.body as Record<string, unknown>).waitingOnExternal, true);
  assert.deepEqual(dispatches, []);
  assert.equal(await storedEpicLabel(), 'base-epic');
  const queue = await core.getEpicExecutionQueue(planId);
  assert.deepEqual([queue?.mode, queue?.ready, queue?.issues, queue?.items[0].dispatchedAt], ['graph', true, [10], null]);
  await core.reconcileEpicExecutionQueues({ githubRequest: sweepRequest });
  assert.deepEqual(startedByQueue(), []);
  closedOutside.add('acme/infra#7');
  await core.reconcileEpicExecutionQueues({ githubRequest: sweepRequest });
  assert.deepEqual(startedByQueue(), [10]);
});

test('graph REST start whose every ready root waits outside the plan queues them all; only the first root may start it', async () => {
  closedOutside.clear();
  await recordLinkSyncWithoutEpic();
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  blockedByLinks = new Map([[10, [outsideIssue(7)]], [40, [outsideIssue(8)]], [30, [inPlanLink(10)]], [20, [inPlanLink(40)]]]);
  const wrong = await withInstallationLinks(() => startFromUI(40, false, true, { epicExecution: 'graph' }));
  assert.equal(wrong.status, 409);
  assert.match(String((wrong.body as { error?: string }).error), /Implement issue #10/);
  const response = await withInstallationLinks(() => startFromUI(10, false, true, { epicExecution: 'graph' }));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(dispatches, []);
  const queue = await core.getEpicExecutionQueue(planId);
  assert.deepEqual(queue?.items.map(item => [item.issueNumber, item.dispatchedAt]), [[10, null], [20, null], [30, null], [40, null]]);
  closedOutside.add('acme/infra#7');
  await core.reconcileEpicExecutionQueues({ githubRequest: sweepRequest });
  assert.deepEqual(startedByQueue(), [10]);
});

test('pure policy validates graph combinations and heads a graph with its first ready issue', () => {
  const input = { issues: [40, 10, 30], planOrder: [10, 20, 30, 40], useEpic: true, modelCount: 1, epicExecution: 'graph' as const };
  const invalid = (extra: Record<string, unknown>) => assert.throws(() => planEpicDispatch({ ...input, ...extra }),
    error => error instanceof McpError && error.code === 'INVALID_INPUT');
  invalid({ useEpic: false });
  invalid({ modelCount: 2 });
  invalid({ epicAdvanceOn: 'terminal' });
  invalid({ epicExecution: 'sequential', maxParallel: 2 });
  invalid({ epicExecution: 'parallel', maxParallel: 2 });
  invalid({ epicExecution: undefined, maxParallel: 2 });
  const dependencies = new Map([[10, [99]], [30, [10]]]);
  assert.deepEqual(planEpicDispatch({ ...input, maxParallel: 2, dependencies }),
    { mode: 'graph', advanceOn: 'merged', dispatchNow: [40], queued: [10, 30], maxParallel: 2,
      dependsOn: new Map([[10, [99]], [30, [10]], [40, []]]) });
  assert.deepEqual(planEpicDispatch({ ...input, dependencies, mergedIssues: new Set([99]) }).dispatchNow, [10]);
  assert.throws(() => planEpicDispatch({ ...input, issues: [10, 30], dependencies }),
    error => error instanceof McpError && error.code === 'PRECONDITION_FAILED' && /#10 waits for #99/.test(error.message));
  // A plan without dependsOn started without a limit keeps today's default.
  assert.equal(planEpicDispatch({ ...input, epicExecution: undefined }).mode, 'sequential');
});

test('graph MCP dispatches its head, starts ready issues within maxParallel and replenishes as prerequisites merge', async () => {
  epicPR = { number: 999, labels: [] };
  await recordGraph();
  const result = await run({ issues: [10, 20, 30, 40], epicExecution: 'graph', maxParallel: 2 });
  const data = result.data as Record<string, unknown>;
  assert.deepEqual([data.executionMode, data.maxParallel, data.started, data.queued], ['graph', 2, [10, 40], [20, 30]]);
  assert.deepEqual(dispatches, [10], 'only the head goes through the implementation handler');
  assert.deepEqual(startedByQueue(), [40], 'the queue starts the other ready issue on the epic branch');
  assert.deepEqual(labelCalls.find(call => call.number === 40 && call.labels.includes('AI'))?.labels, ['AI', 'base-epic']);
  const plan = await getPlan.run({ principal, args: { repository, planId } } as never);
  const epicQueue = (plan.data as { epicQueue: ReturnType<typeof core.summarizeEpicQueue> }).epicQueue!;
  assert.deepEqual([epicQueue.executionMode, epicQueue.maxParallel, epicQueue.head], ['graph', 2, null]);
  assert.deepEqual(epicQueue.issueStates.map(state => [state.issue, state.schedule, state.waitingOn]),
    [[10, 'in_flight', []], [20, 'waiting', [40]], [30, 'waiting', [10]], [40, 'in_flight', []]]);
  await completePlanIssue(10);
  assert.deepEqual(startedByQueue(), [40, 30]);
  await completePlanIssue(40);
  assert.deepEqual(startedByQueue(), [40, 30, 20]);
  await completePlanIssue(30);
  await completePlanIssue(20);
  const queue = await core.getEpicExecutionQueue(planId);
  assert.equal(queue?.status, 'completed');
  assert.ok(queue?.finalizedAt);
  await core.reconcileEpicExecutionQueues();
  assert.equal(labelCalls.filter(call => call.number === 999).length, 1, 'finalization runs once');
});

test('graph MCP rejects invalid combinations before claiming anything', async () => {
  for (const extra of [{ epicExecution: 'graph', models: [...models, ...models] }, { epicExecution: 'graph', useEpic: false },
    { epicExecution: 'sequential', maxParallel: 2 }, { epicExecution: 'graph', epicAdvanceOn: 'terminal' }]) {
    await assert.rejects(run(extra), error => error instanceof McpError && error.code === 'INVALID_INPUT');
  }
  assert.throws(() => args({ epicExecution: 'graph', maxParallel: 0 }));
  assert.deepEqual(dispatches, []);
  assert.equal((await database('mcp_records').where({ kind: 'issue_execution' })).length, 0);
  assert.equal(await core.getEpicExecutionQueue(planId), null);
});

test('REST implement accepts graph mode with maxParallel and rejects invalid combinations', async () => {
  await recordGraph();
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  for (const extra of [{ epicExecution: 'parallel' }, { maxParallel: 2 }, { epicExecution: 'graph', maxParallel: 21 }]) {
    assert.equal((await startFromUI(10, false, true, extra)).status, 400);
  }
  assert.equal((await startFromUI(10, false, false, { epicExecution: 'graph' })).status, 400);
  // 20 waits for 40, so the first pending issue whose prerequisites are merged is 10.
  assert.equal((await startFromUI(10, false, true, { epicExecution: 'graph', maxParallel: 1 })).status, 200);
  const queue = await core.getEpicExecutionQueue(planId);
  assert.deepEqual([queue?.mode, queue?.maxParallel, queue?.advanceOn, queue?.issues], ['graph', 1, 'merged', [10, 20, 30, 40]]);
  assert.deepEqual(startedByQueue(), [10], 'the limit of one holds the other ready issue');
  await completePlanIssue(10);
  assert.deepEqual(startedByQueue(), [10, 30], 'issues start in publication order once ready');
});

// 20's prerequisite (plan item "a") failed to publish, so it has no issue to wait for.
async function recordUnpublishedPrerequisite() {
  await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).update({ depends_on_issues: '[{"unresolved":"a"}]' });
}

test('pure policy refuses a graph whose selected issue has an unpublished prerequisite', () => {
  const input = { issues: [10, 20], planOrder: [10, 20, 30, 40], useEpic: true, modelCount: 1, epicExecution: 'graph' as const };
  const unpublishedPrerequisites = new Map([[20, ['a']]]);
  assert.throws(() => planEpicDispatch({ ...input, unpublishedPrerequisites }),
    error => error instanceof McpError && error.code === 'PRECONDITION_FAILED' && /#20 depends on "a"/.test(error.message));
  // Leaving the dependant out, or a sequential chain, is still allowed.
  assert.deepEqual(planEpicDispatch({ ...input, issues: [10], unpublishedPrerequisites }).dispatchNow, [10]);
  assert.equal(planEpicDispatch({ ...input, epicExecution: 'sequential', unpublishedPrerequisites }).mode, 'sequential');
});

test('graph MCP and REST refuse a dependant whose prerequisite was never published, before claiming anything', async () => {
  await recordUnpublishedPrerequisite();
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  await assert.rejects(run({ issues: [10, 20], epicExecution: 'graph' }),
    error => error instanceof McpError && error.code === 'PRECONDITION_FAILED' && /#20 depends on "a"/.test(error.message));
  assert.deepEqual(dispatches, []);
  assert.equal((await database('mcp_records').where({ kind: 'issue_execution' })).length, 0);
  const rest = await startFromUI(10, false, true, { epicExecution: 'graph' });
  assert.equal(rest.status, 409);
  assert.match(String((rest.body as { error?: string }).error), /#20 depends on "a"/);
  assert.equal(await core.getEpicExecutionQueue(planId), null);
});

test('retry_plan_issue dispatches an implement_plan head again despite its receipt; skip_plan_issue moves the chain on', async () => {
  const catalog = tools;
  const tool = (name: string) => catalog.find(candidate => candidate.name === name)!;
  const call = (name: string, input: Record<string, unknown>) => tool(name).run({ principal,
    args: tool(name).schema.parse({ repository, planId, ...input }), operationId: `operation-${name}` } as never);
  await run();
  const executionId = (await core.getEpicExecutionQueue(planId))!.executionId;
  assert.equal((await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).first()).status, 'processing');
  await assert.rejects(call('skip_plan_issue', { idempotencyKey: 'skip-head-1', executionId, issue: 10 }),
    error => error instanceof McpError && error.code === 'IN_FLIGHT');
  // The run stops on a reported blocker: the head holds the epic.
  assert.equal(await core.markEpicQueueHeadBlocked({ draftId: planId, issueNumber: 10 }), true);
  const planned = await getPlan.run({ principal, args: { repository, planId } } as never);
  const epicQueue = (planned.data as { epicQueue: { executionId: string; issueStates: Array<{ issue: number; blockedKind: string | null }> } }).epicQueue;
  assert.equal(epicQueue.executionId, executionId);
  assert.equal(epicQueue.issueStates[0].blockedKind, 'agent_blocked');
  await assert.rejects(call('retry_plan_issue', { idempotencyKey: 'retry-head-0', executionId: 'stale', issue: 10 }),
    error => error instanceof McpError && error.code === 'STALE_EXECUTION');
  labelCalls.length = 0;
  const retried = await call('retry_plan_issue', { idempotencyKey: 'retry-head-1', executionId, issue: 10, expectedState: 'blocked' });
  assert.equal((retried.data as { outcome: string }).outcome, 'retried');
  assert.ok(labelCalls.some(entry => entry.number === 10 && entry.labels.includes('AI')), 'the queue labels the head for processing again');
  assert.equal((await database('mcp_records').where({ kind: 'issue_execution', id: `${planId}:10` })).length, 1, 'the receipt is kept');
  const repeated = await call('retry_plan_issue', { idempotencyKey: 'retry-head-2', executionId, issue: 10 });
  assert.equal((repeated.data as { outcome: string }).outcome, 'already_retried');
  const listed = await call('list_plan_blocked_events', {});
  assert.deepEqual((listed.data as { events: Array<{ type: string; blockedKind: string; resolution: string | null }> }).events
    .map(event => [event.type, event.blockedKind, event.resolution]), [['blocked', 'agent_blocked', null], ['resolved', 'agent_blocked', 'retried']]);
  // An agent-reported blocker keeps its task notification only: no plan card.
  assert.equal((await database('notification_events').where({ kind: 'plan' }).whereLike('deduplication_key', 'epic-queue-blocked:%')).length, 0);
  // Skipping the next queued issue moves the chain past it once the head merges.
  const skipped = await call('skip_plan_issue', { idempotencyKey: 'skip-next-1', executionId, issue: 30, expectedState: 'pending' });
  assert.equal((skipped.data as { outcome: string }).outcome, 'skipped');
  labelCalls.length = 0;
  await completePlanIssue(10);
  assert.ok(labelCalls.some(entry => entry.number === 40 && entry.labels.includes('AI')));
  assert.equal(labelCalls.some(entry => entry.number === 30 && entry.labels.includes('AI')), false);
  assert.equal((await database('plan_issues').where({ draft_id: planId, issue_number: 30 }).first()).status, 'pending', 'skip never edits the issue');
  await assert.rejects(call('skip_plan_issue', { idempotencyKey: 'skip-done-1', executionId, issue: 10 }),
    error => error instanceof McpError && error.code === 'ALREADY_DONE');
});

test('a dispatch failure of a queued issue raises one deduplicated plan notification', async () => {
  await run();
  const queue = (await core.getEpicExecutionQueue(planId))!;
  const head = queue.items[0];
  for (let attempt = 0; attempt < 3; attempt++) {
    await core.blockQueueIssue(database, queue, head, { kind: 'dispatch_failed', reason: 'Could not start issue #10: GitHub unavailable', timestamp: Date.now() });
  }
  // Delivery runs after commit.
  await new Promise(resolve => setTimeout(resolve, 50));
  const cards = await database('notification_events').where({ kind: 'plan' }).whereLike('deduplication_key', `epic-queue-blocked:${queue.executionId}:%`);
  assert.equal(cards.length, 1);
  assert.match(cards[0].title, /Issue #10 is blocked/);
  const recipients = await database('notification_user_states').where({ event_id: cards[0].event_id }).pluck('user_id');
  assert.deepEqual(recipients, ['user'], 'the plan owner');
  assert.equal((await core.listEpicQueueBlockedEvents(planId)).events.length, 1);
});

for (const epicExecution of ['sequential', 'graph'] as const) {
  test(`implement_plan for a new issue while the plan's epic queue is active is refused with 409, not a 500 (${epicExecution})`, async () => {
    const { classifyError } = await import('../mcp/errorEnvelope.js');
    await run({ issues: [10, 30] });
    const queue = await core.getEpicExecutionQueue(planId);
    assert.equal(queue?.status, 'active');
    let refusal: unknown;
    await run({ issues: [40], idempotencyKey: 'epic-request-2', epicExecution }).catch(error => { refusal = error; });
    assert.ok(refusal instanceof McpError, 'an explicit refusal, not an internal error');
    assert.equal(refusal.code, 'EPIC_EXECUTION_ACTIVE');
    assert.equal(refusal.status, 409);
    assert.equal(refusal.message, 'This plan\'s epic execution is still running issues #10, #30; retry when it finishes.');
    assert.deepEqual(refusal.details, { executionId: queue?.executionId, issues: [10, 30] });
    // A mutation's error envelope: the caller gets the refusal itself, not OUTCOME_UNKNOWN.
    const envelope = classifyError(refusal, { sideEffectsPossible: true });
    assert.deepEqual([envelope.code, envelope.status, envelope.retryable], ['EPIC_EXECUTION_ACTIVE', 409, true]);
    // Refused before any claim, label or dispatch for the new issue.
    assert.deepEqual(dispatches, [10]);
    assert.equal(await database('mcp_records').where({ kind: 'issue_execution', id: `${planId}:40` }).first(), undefined);
    assert.equal((await core.getEpicExecutionQueue(planId))?.executionId, queue?.executionId);
    assert.equal((await database('plan_issues').where({ draft_id: planId, issue_number: 40 }).first()).status, 'pending');
  });
}

test('implement_plan for a new issue is accepted once the plan\'s epic queue has finished', async () => {
  await run({ issues: [10] });
  await completePlanIssue(10);
  assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'completed');
  const result = await run({ issues: [40], idempotencyKey: 'epic-request-2' });
  assert.equal(result.status, 202);
  assert.deepEqual(dispatches, [10, 40]);
});

// --- Unattended start preflight -------------------------------------------------------------

async function setPlanBodies(bodies: Record<number, string>) {
  const plan = JSON.parse((await database('task_drafts').where({ draft_id: planId }).first()).plan_json) as Array<{ issue_number: number; body: string }>;
  await database('task_drafts').where({ draft_id: planId }).update({ plan_json: JSON.stringify(plan.map(item => ({ ...item, body: bodies[item.issue_number] ?? item.body }))) });
}

async function preflightEvents() {
  return (await database('repository_events').where({ domain: 'plan', type: 'preflight_acknowledged', plan_id: planId }))
    .map(row => JSON.parse(row.payload) as { codes: string[]; errorIssues: number[]; acknowledgedBy: string; source: string });
}

const preflightRefusal = (error: unknown) => {
  assert.ok(error instanceof McpError);
  assert.equal(error.code, 'PREFLIGHT_FAILED');
  assert.equal(error.status, 409);
  return (error.details as { preflight: { errors: Array<{ code: string; issueNumber: number | null }>; warnings: Array<{ code: string }> } }).preflight;
};

test('preflight: a 30-issue epic start with the default limit is refused and nothing starts', async () => {
  const numbers = Array.from({ length: 30 }, (_, index) => 101 + index);
  await database('plan_issues').where({ draft_id: planId }).delete();
  await database('plan_issues').insert(numbers.map(issue_number => ({ draft_id: planId, repository, issue_number, status: 'pending' })));
  await database('task_drafts').where({ draft_id: planId }).update({ plan_json: JSON.stringify(numbers.map(issue_number => ({
    title: `Issue ${issue_number}`, body: PREFLIGHT_READY_BODY, implementation: 'x', issue_number }))) });
  let preflight: ReturnType<typeof preflightRefusal> | undefined;
  await assert.rejects(run({ issues: numbers }), error => { preflight = preflightRefusal(error); return true; });
  assert.deepEqual(preflight!.errors.map(entry => entry.code), ['ISSUE_COUNT_EXCEEDED']);
  assert.deepEqual(dispatches, []);
  assert.equal(await core.getEpicExecutionQueue(planId), null);
  assert.equal((await database('mcp_records').where({ kind: 'issue_execution' })).length, 0);
});

test('preflight: plan_unattended_max_issues 0 disables only the count check', async () => {
  await core.savePlanUnattendedMaxIssues(0);
  try {
    const numbers = Array.from({ length: 30 }, (_, index) => 101 + index);
    await database('plan_issues').where({ draft_id: planId }).delete();
    await database('plan_issues').insert(numbers.map(issue_number => ({ draft_id: planId, repository, issue_number, status: 'pending' })));
    await database('task_drafts').where({ draft_id: planId }).update({ plan_json: JSON.stringify(numbers.map(issue_number => ({
      title: `Issue ${issue_number}`, body: issue_number === 105 ? 'none' : PREFLIGHT_READY_BODY, implementation: 'x', issue_number }))) });
    let preflight: ReturnType<typeof preflightRefusal> | undefined;
    await assert.rejects(run({ issues: numbers }), error => { preflight = preflightRefusal(error); return true; });
    assert.deepEqual(preflight!.errors.map(entry => [entry.code, entry.issueNumber]), [['MISSING_ACCEPTANCE_CRITERIA', 105]]);
  } finally {
    await core.savePlanUnattendedMaxIssues(25);
  }
});

test('preflight: MCP refuses an issue without acceptance criteria, naming it, then proceeds when acknowledged', async () => {
  await setPlanBodies({ 30: `${'No criteria here. '.repeat(20)}` });
  let preflight: ReturnType<typeof preflightRefusal> | undefined;
  await assert.rejects(run(), error => { preflight = preflightRefusal(error); return true; });
  assert.deepEqual(preflight!.errors.map(entry => [entry.code, entry.issueNumber]), [['MISSING_ACCEPTANCE_CRITERIA', 30]]);
  assert.deepEqual(dispatches, []);
  assert.equal(await core.getEpicExecutionQueue(planId), null);

  const result = await run({ acknowledgePreflight: true });
  assert.equal(result.status, 202);
  assert.deepEqual(dispatches, [10]);
  const data = result.data as { preflight: { acknowledged: boolean; errors: Array<{ code: string }> } };
  assert.equal(data.preflight.acknowledged, true);
  assert.deepEqual(data.preflight.errors.map(entry => entry.code), ['MISSING_ACCEPTANCE_CRITERIA']);
  const events = await preflightEvents();
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].codes, ['MISSING_ACCEPTANCE_CRITERIA']);
  assert.deepEqual(events[0].errorIssues, [30]);
  assert.equal(events[0].acknowledgedBy, 'user');
  assert.equal(events[0].source, 'mcp');
});

test('preflight: warnings alone never refuse and are returned with the start', async () => {
  await setPlanBodies({ 10: '## Acceptance criteria\n\n- It works.\n' });
  const result = await run();
  assert.equal(result.status, 202);
  const data = result.data as { preflight: { acknowledged: boolean; errors: unknown[]; warnings: Array<{ code: string; issueNumber: number | null }> } };
  assert.deepEqual(data.preflight.errors, []);
  assert.equal(data.preflight.acknowledged, false);
  assert.deepEqual(data.preflight.warnings.map(entry => [entry.code, entry.issueNumber]), [['SHORT_ISSUE_BODY', 10], ['NO_SPEND_CEILING', null]]);
  assert.deepEqual(await preflightEvents(), []);
});

test('preflight: an MCP start without useEpic or autoMerge runs none', async () => {
  await setPlanBodies({ 10: 'no criteria' });
  const result = await run({ issues: [10], useEpic: false });
  assert.equal(result.status, 202);
  assert.equal((result.data as Record<string, unknown>).preflight, undefined);
  assert.deepEqual(dispatches, [10]);
});

test('preflight: an MCP auto-merge start without an epic is checked', async () => {
  await setPlanBodies({ 10: 'no criteria' });
  await assert.rejects(run({ issues: [10], useEpic: false, autoMerge: true }), error => {
    assert.deepEqual(preflightRefusal(error).errors.map(entry => entry.issueNumber), [10]);
    return true;
  });
  assert.deepEqual(dispatches, []);
});

test('preflight: a dependency neither selected nor merged refuses the start', async () => {
  await database('plan_issues').where({ draft_id: planId, issue_number: 30 }).update({ depends_on_issues: JSON.stringify([20]) });
  await assert.rejects(run({ issues: [10, 30] }), error => {
    assert.deepEqual(preflightRefusal(error).errors.map(entry => [entry.code, entry.issueNumber]), [['UNMET_DEPENDENCY', 30]]);
    return true;
  });
  await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).update({ status: 'merged' });
  assert.equal((await run({ issues: [10, 30] })).status, 202);
});

test('preflight: get_plan reports the same errors and warnings a start would', async () => {
  await setPlanBodies({ 20: 'missing' });
  const read = (await getPlan.run({ principal, args: { repository, planId } } as never)).data as {
    preflight: { errors: unknown[]; warnings: unknown[]; assumes: { issues: number[]; executionMode: string } } };
  let preflight: ReturnType<typeof preflightRefusal> | undefined;
  await assert.rejects(run({ issues: [10, 20, 30, 40] }), error => { preflight = preflightRefusal(error); return true; });
  assert.deepEqual(read.preflight.assumes, { issues: [10, 20, 30, 40], executionMode: 'sequential' });
  assert.deepEqual(read.preflight.errors, preflight!.errors);
  assert.deepEqual(read.preflight.warnings, preflight!.warnings);
});

test('preflight: the REST epic start is refused, then proceeds when acknowledged', async () => {
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  await setPlanBodies({ 40: 'missing' });
  const refused = await startFromUI(10);
  assert.equal(refused.status, 409);
  const body = refused.body as { code: string; preflight: { errors: Array<{ code: string; issueNumber: number }> } };
  assert.equal(body.code, 'PREFLIGHT_FAILED');
  assert.deepEqual(body.preflight.errors.map(entry => [entry.code, entry.issueNumber]), [['MISSING_ACCEPTANCE_CRITERIA', 40]]);
  assert.equal(await core.getEpicExecutionQueue(planId), null);
  assert.equal(labelCalls.some(call => call.labels.includes('AI')), false);

  const started = await startFromUI(10, false, true, { acknowledgePreflight: true });
  assert.equal(started.status, 200);
  assert.equal((started.body as { preflight: { acknowledged: boolean } }).preflight.acknowledged, true);
  assert.deepEqual((await core.getEpicExecutionQueue(planId))?.issues, [10, 20, 30, 40]);
  const events = await preflightEvents();
  assert.deepEqual(events.map(event => [event.codes, event.source]), [[['MISSING_ACCEPTANCE_CRITERIA'], 'rest']]);
});

test('preflight: a REST start with warnings only succeeds and returns them', async () => {
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  const started = await startFromUI(10, true, false);
  assert.equal(started.status, 200);
  const preflight = (started.body as { preflight: { errors: unknown[]; warnings: Array<{ code: string }> } }).preflight;
  assert.deepEqual(preflight.errors, []);
  assert.deepEqual(preflight.warnings.map(entry => entry.code), ['NO_SPEND_CEILING']);
});

test('preflight: a single REST start without useEpic or autoMerge runs none', async () => {
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  await setPlanBodies({ 10: 'missing', 20: 'missing' });
  const started = await startFromUI(10, false, false);
  assert.equal(started.status, 200);
  assert.equal((started.body as Record<string, unknown> | undefined)?.preflight, undefined);
  assert.equal(await core.getEpicExecutionQueue(planId), null);
});

test('preflight: REST Queue Remaining is refused before any queue row, and an invalid acknowledgement is a 400', async () => {
  await database('task_drafts').where({ draft_id: planId }).update({ context_config: JSON.stringify({ useEpic: true, epicLabel: 'base-epic' }) });
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).update({ status: 'processing' });
  await setPlanBodies({ 30: 'missing' });
  const refused = await queueRemainingFromUI();
  assert.equal(refused.status, 409);
  assert.equal(await core.getEpicExecutionQueue(planId), null);
  assert.equal((await queueRemainingFromUI({ acknowledgePreflight: 'yes' })).status, 400);
  const queued = await queueRemainingFromUI({ acknowledgePreflight: true });
  assert.equal(queued.status, 200);
  assert.deepEqual(queued.body.queued, [20, 30, 40]);
});

test('preflight: both 409 shapes of the REST start and Queue Remaining match the documented PlanStartRefusal', async () => {
  const { PlanPreflightRefusal, PlanStartRefusal } = await import('../openapi/schemasPlanQueue.js');
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);

  const notFirst = await startFromUI(20);
  assert.equal(notFirst.status, 409);
  assert.equal(PlanStartRefusal.safeParse(notFirst.body).success, true);
  assert.equal(PlanPreflightRefusal.safeParse(notFirst.body).success, false);

  await setPlanBodies({ 40: 'missing' });
  const preflightRefused = await startFromUI(10);
  assert.equal(preflightRefused.status, 409);
  assert.equal(PlanPreflightRefusal.safeParse(preflightRefused.body).success, true);
  assert.equal(PlanStartRefusal.safeParse(preflightRefused.body).success, true);

  await database('task_drafts').where({ draft_id: planId }).update({ context_config: JSON.stringify({ useEpic: true, epicLabel: 'base-epic' }) });
  await database('plan_issues').where({ draft_id: planId, issue_number: 10 }).update({ status: 'processing' });
  const queueRefused = await queueRemainingFromUI();
  assert.equal(queueRefused.status, 409);
  assert.equal(PlanPreflightRefusal.safeParse(queueRefused.body).success, true);
  assert.equal(PlanStartRefusal.safeParse(queueRefused.body).success, true);

  await database('plan_issues').where({ draft_id: planId }).whereNot({ issue_number: 10 }).update({ status: 'completed' });
  const nothingPending = await queueRemainingFromUI();
  assert.equal(nothingPending.status, 409);
  assert.equal(nothingPending.body.error, 'There are no pending issues to queue.');
  assert.equal(PlanStartRefusal.safeParse(nothingPending.body).success, true);
  assert.equal(PlanPreflightRefusal.safeParse(nothingPending.body).success, false);
});

// Planner Studio initialises its Execution toggles from the draft's context_config.
const storedExecutionSettings = async () => {
  const draft = await database('task_drafts').where({ draft_id: planId }).first('context_config');
  return JSON.parse(draft.context_config) as Record<string, unknown>;
};

test('implement_plan records the epic, auto-merge and Ultrafix settings it starts with on the draft', async () => {
  await run({ epicExecution: 'graph', maxParallel: 3, autoMerge: true, runUltrafix: true, ultrafixGoal: 8, ultrafixMaxCycles: 5 });
  const stored = await storedExecutionSettings();
  assert.deepEqual([stored.useEpic, stored.autoMerge, stored.runUltrafix, stored.ultrafixGoal, stored.ultrafixMaxCycles], [true, true, true, 8, 5]);
  // Unrelated draft configuration survives the merge.
  assert.equal(stored.epicLabel, 'base-epic');
});

test('implement_plan with useEpic false records individual tasks and clears earlier Ultrafix overrides', async () => {
  await database('task_drafts').where({ draft_id: planId }).update({ context_config: JSON.stringify({
    epicLabel: 'base-epic', useEpic: true, autoMerge: true, runUltrafix: true, ultrafixGoal: 9, ultrafixMaxCycles: 4 }) });
  await run({ useEpic: false, models: [...models, ...models] });
  const stored = await storedExecutionSettings();
  assert.deepEqual([stored.useEpic, stored.autoMerge, stored.runUltrafix, stored.ultrafixGoal, stored.ultrafixMaxCycles], [false, false, false, null, null]);
});

test('a refused implement_plan leaves the stored settings unchanged', async () => {
  await run({ issues: [10, 30] });
  const before = await storedExecutionSettings();
  await assert.rejects(run({ issues: [40], idempotencyKey: 'epic-request-2', autoMerge: true }),
    error => error instanceof McpError && error.code === 'EPIC_EXECUTION_ACTIVE');
  assert.deepEqual(await storedExecutionSettings(), before);
});

test('REST implement records per-request useEpic and autoMerge overrides on the draft', async () => {
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  assert.equal((await startFromUI(10, true, false)).status, 200);
  const stored = await storedExecutionSettings();
  assert.deepEqual([stored.useEpic, stored.autoMerge], [false, true]);
});

test('UI actions on a plan with an active epic queue cannot run it as individual tasks', async () => {
  await database('plan_issues').where({ draft_id: planId }).update(models[0]);
  await run({ issues: [10, 30] });
  const queue = await core.getEpicExecutionQueue(planId);
  // Implement with stale individual-task toggles is refused rather than started outside the epic branch.
  for (const autoMerge of [false, true]) {
    const refused = await startFromUI(40, autoMerge, false);
    assert.equal(refused.status, 409);
    assert.match((refused.body as { error: string }).error, /running as an epic/);
  }
  assert.deepEqual(dispatches, [10]);
  assert.equal((await storedExecutionSettings()).useEpic, true);
  // Queue remaining extends the running epic on its own terms, whatever toggles the request carries.
  const queued = await queueRemainingFromUI({ useEpic: false, autoMerge: false });
  assert.equal(queued.status, 200);
  const extended = await core.getEpicExecutionQueue(planId);
  assert.equal(extended?.executionId, queue?.executionId);
  assert.equal(extended?.useEpic, true);
  assert.deepEqual(extended?.issues, [10, 30, 20, 40]);
  assert.deepEqual(issueLabels.get(20)?.sort(), ['base-epic', 'llm-model']);
  const summary = (queued.body as { queue: { useEpic: boolean; autoMerge: boolean } }).queue;
  assert.deepEqual([summary.useEpic, summary.autoMerge], [true, false]);
});

for (const execution of ['sequential', 'parallel', 'graph'] as const) {
  test(`durable MCP ${execution} reserves each scheduled occurrence; no issue-label write precedes delivery`, async t => {
    await database('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'durable' });
    t.after(async () => { await database('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'legacy' });
      await database('issue_dispatch_jobs').delete(); await database('issue_dispatch').delete(); await database('issue_dispatch_attempts').delete(); });
    const realHandler = createImplementIssueHandler({ verifyOwnership: async () => ({ authorized: true,
      draft: await database('task_drafts').where({ draft_id: planId }).first() }) }, { enqueueEpics: false });
    t.mock.method(planner, 'implementIssue', realHandler as never);
    const result = await run({ issues: [10, 20], epicExecution: execution, maxParallel: execution === 'graph' ? 1 : undefined,
      runUltrafix: true, ultrafixGoal: 8, ultrafixMaxCycles: 4, maxPlanCostUsd: 30 });
    assert.equal(result.status, 202);
    const queue = (await core.getEpicExecutionQueue(planId))!;
    const expected = execution === 'parallel' ? [10, 20] : [10];
    for (const number of expected) {
      const row = await database('plan_issues').where({ draft_id: planId, issue_number: number }).first();
      assert.equal(row.status, 'processing'); assert.equal(row.model_name, 'model'); assert.equal(row.ultrafix_goal, 8);
      const attempt = await database('issue_dispatch_attempts').where({ id: row.issue_dispatch_id }).first();
      const saved = JSON.parse(attempt.intent).occurrence.plan;
      const item = queue.items.find(row => row.issueNumber === number)!;
      assert.deepEqual(saved.epic, { executionId: queue.executionId, position: item.position, dispatchedAt: item.dispatchedAt });
      const job = await database('issue_dispatch_jobs').where({ dispatch_id: attempt.id, kind: 'parent' }).first();
      const payload = JSON.parse(job.payload);
      assert.ok(payload.durableRouteLabels.includes('base-epic')); assert.ok(!payload.durableRouteLabels.includes('base-old'));
      assert.equal(payload.durablePlanBudgetUsd, 30); assert.equal(payload.durableCostCapOverrideUsd, null);
      assert.ok(!('maxCostUsd' in payload)); assert.ok(payload.durableLabels.remove.includes('auto-merge'));
      assert.equal(issueLabels.get(number)?.includes('AI'), false);
    }
    assert.equal(labelCalls.length, 0); assert.ok(!githubCalls.some(call => call.startsWith('DELETE')));
    if (expected.length < 2) {
      const next = await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).first();
      assert.equal(next.status, 'pending'); assert.equal(next.model_name, null); assert.equal(next.issue_dispatch_id, null);
      assert.equal(JSON.parse((await database('epic_execution_queue_issues').where({ draft_id: planId, issue_number: 20 }).first()).dispatch_settings).ultrafix_goal, 8);
      await completePlanIssue(10);
      const successor = await database('plan_issues').where({ draft_id: planId, issue_number: 20 }).first();
      assert.equal(successor.status, 'processing'); assert.equal(successor.model_name, 'model'); assert.equal(successor.ultrafix_goal, 8);
      assert.ok(successor.issue_dispatch_id);
    }
  });
}

test('durable MCP loser releases only its own receipts; cannot configure the winner or poison a later retry', async t => {
  await database('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'durable' });
  t.after(async () => { await database('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'legacy' });
    await database('issue_dispatch_jobs').delete(); await database('issue_dispatch').delete(); await database('issue_dispatch_attempts').delete(); });
  const won = await core.reserveIssueIngress(core.issueDispatchLedger(database), {
    issueId: 700010, observedGeneration: 0, source: { kind: 'plugin', commandIntent: 'competing' },
    data: { repoOwner: 'acme', repoName: 'repo', number: 10, triggeringLabel: 'AI' },
  });
  assert.equal(won.outcome, 'accepted');
  const realHandler = createImplementIssueHandler({ verifyOwnership: async () => ({ authorized: true,
    draft: await database('task_drafts').where({ draft_id: planId }).first() }) }, { enqueueEpics: false });
  t.mock.method(planner, 'implementIssue', realHandler as never);
  await assert.rejects(run({ issues: [10, 20], runUltrafix: true, ultrafixGoal: 8 }), /Another dispatch owns/);
  assert.equal((await core.getEpicExecutionQueue(planId))?.status, 'cancelled');
  assert.equal((await database('mcp_records').where({ kind: 'issue_execution' })).length, 0);
  assert.equal((await database('issue_dispatch_jobs')).length, 1);
  assert.equal(labelCalls.length, 0);
  for (const number of [10, 20]) {
    const row = await database('plan_issues').where({ draft_id: planId, issue_number: number }).first();
    assert.equal(row.status, 'pending'); assert.equal(row.model_name, null); assert.equal(row.ultrafix_goal, null);
  }
});

test('durable headless graph creates neither base nor epic resources before its first issue is admitted', async t => {
  await database('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'durable' });
  t.after(async () => {
    await database('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'legacy' });
    await database('issue_dispatch_jobs').delete(); await database('issue_dispatch').delete(); await database('issue_dispatch_attempts').delete();
    closedOutside.clear();
  });
  closedOutside.clear();
  await recordLinkSyncWithoutEpic();
  blockedByLinks = new Map([[10, [outsideIssue(7)]]]);
  const result = await run({ issues: [10], epicExecution: 'graph' });
  assert.equal(result.status, 202);
  assert.equal(await storedEpicLabel(), undefined);
  assert.equal(await database('issue_dispatch_attempts').first(), undefined);
  assert.equal(labelCalls.length, 0);
  assert.equal(epicLookups, 0);
  assert.equal((await core.getEpicExecutionQueue(planId))?.ready, true);
  closedOutside.add('acme/infra#7');
  await core.reconcileEpicExecutionQueues({ githubRequest: sweepRequest });
  const job = await database('issue_dispatch_jobs').where({ kind: 'parent' }).first();
  assert.ok(job, 'the first ready child reserves without a stored epic selector');
  const payload = JSON.parse(job.payload);
  const label = payload.durablePlanPreparation.epic.label;
  assert.ok(payload.durableRouteLabels.includes(label));
  assert.equal(payload.durablePlanPreparation.baseBranch, 'main');
  assert.equal(await storedEpicLabel(), undefined, 'only a fenced worker will publish the epic branch');
  assert.equal(labelCalls.length, 0);
});

test('implement_plan cannot bypass a failed agent token preflight or dispatch any issue', async () => {
  const calls: string[] = [];
  const checkedTools: McpTool[] = [];
  addPlanningTools(checkedTools, {
    ...deps,
    scopedTokenPreflight: async repo => {
      calls.push(repo);
      const probe = { status: 'not_run' as const, detail: 'Not run.' };
      return { repository: repo, ok: false, error: 'Could not mint the agent token.', scope: null,
        probes: { readRepository: probe, outsideRepository: probe, dryRunPush: probe, revoke: probe } };
    },
  }, planner);
  const tool = checkedTools.find(candidate => candidate.name === 'implement_plan')!;
  await assert.rejects(tool.run({ principal, args: args({ acknowledgePreflight: true }), operationId: 'operation' }),
    { code: 'PLAN_AGENT_TOKEN_PREFLIGHT_FAILED', message: /Plan was not started/ });
  assert.deepEqual(calls, [repository]);
  assert.deepEqual(dispatches, []);
  assert.deepEqual(labelCalls, []);
  assert.equal((await database('mcp_records').where({ kind: 'issue_execution' })).length, 0);
});
