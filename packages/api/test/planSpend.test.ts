import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import knex, { type Knex } from 'knex';
import { closeConnection, decidePlanSpendDispatch, readPlanSpend, recordPlanEpicPullRequest, type PlanSpend } from '@propr/core';
import { createToolCatalog, type ToolDeps } from '../mcp/tools.js';
import { createPlannerRoutes } from '../routes/plannerRoutes.js';
import type { McpPolicy, McpPrincipal } from '../mcp/policy.js';
import { formatPlanSpendLines } from '../../cli/src/commands/planSpendDisplay.js';

/**
 * The plan spend reader against a migrated SQLite database: which tasks it
 * links to a plan (every attempt, pull request work, the epic pull request),
 * which it never counts (another plan, another repository, an older task on a
 * reused issue number), the lower-bound flag, and that the REST plan read,
 * MCP `get_plan` and the CLI show the same numbers.
 */

after(async () => closeConnection());

const PLAN = '11111111-1111-4111-8111-111111111111';
const OTHER_PLAN = '22222222-2222-4222-8222-222222222222';
const REPOSITORY = 'acme/repo';
const EPIC_BRANCH = '101-epic-plan-spend-abc';
const PUBLISHED = '2026-12-01 10:00:00';
const AFTER = (minutes: number) => new Date(Date.parse('2026-12-01T10:00:00Z') + minutes * 60_000).toISOString();

async function setup(t: { after: (fn: () => Promise<void>) => void }): Promise<Knex> {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await db.migrate.latest({ directory: fileURLToPath(new URL('../../core/src/db/migrations/', import.meta.url)) });
  return db;
}

async function seedPlan(db: Knex, draftId: string, issues: Array<{ issue: number; pr?: number | null; repository?: string }>, contextConfig: Record<string, unknown> = {}) {
  await db('task_drafts').insert({ draft_id: draftId, user_id: '123', repository: REPOSITORY, status: 'executed', name: 'Spend', context_config: JSON.stringify(contextConfig) });
  for (const { issue, pr = null, repository = REPOSITORY } of issues) {
    await db('plan_issues').insert({ draft_id: draftId, repository, issue_number: issue, pr_number: pr, status: pr ? 'under_review' : 'in_progress', created_at: PUBLISHED });
  }
}

interface TaskSeed {
  id: string;
  issue?: number | null;
  pr?: number | null;
  type?: string;
  repository?: string;
  createdAt?: string;
  root?: string;
  state?: string;
  costs?: Array<number | null>;
  /** Compute cost of each run (same order as `costs`); absent leaves `compute_cost_usd` null. */
  compute?: Array<number | null>;
}

async function seedTask(db: Knex, task: TaskSeed) {
  await db('tasks').insert({
    task_id: task.id, repository: task.repository ?? REPOSITORY, issue_number: task.issue ?? null, pr_number: task.pr ?? null,
    task_type: task.type ?? 'issue', created_at: task.createdAt ?? AFTER(30), lineage_root_task_id: task.root ?? null,
  });
  await db('task_history').insert({ task_id: task.id, state: 'pending', timestamp: task.createdAt ?? AFTER(30) });
  await db('task_history').insert({ task_id: task.id, state: task.state ?? 'completed', timestamp: AFTER(90) });
  for (const [index, cost] of (task.costs ?? []).entries()) {
    const compute = task.compute?.[index] ?? null;
    await db('llm_executions').insert({ task_id: task.id, start_time: AFTER(40), model_name: 'model', success: true, cost_usd: cost,
      ...(compute !== null && { compute_runtime: 'fly-machines', compute_wall_time_ms: 60_000, compute_cost_usd: compute, compute_cost_source: 'runner_rate' }) });
  }
}

async function seedPlanningLog(db: Knex, cost: number, columns: Record<string, unknown>) {
  await db('llm_logs').insert({ execution_type: 'plan-generation', success: true, cost_usd: cost, ...columns });
}

const near = (actual: number, expected: number, message?: string) => assert.ok(Math.abs(actual - expected) < 1e-6, `${message ?? ''} expected ${expected}, got ${actual}`);

function assertAddsUp(spend: PlanSpend) {
  const { planningUsd, implementationUsd, pullRequestsUsd, computeUsd } = spend.breakdown;
  near(planningUsd + implementationUsd + pullRequestsUsd + computeUsd, spend.totalUsd, 'breakdown');
  near(spend.issues.reduce((sum, issue) => sum + issue.totalUsd, 0) + planningUsd + spend.epicPullRequest.totalUsd + spend.epicPullRequest.computeUsd,
    spend.totalUsd, 'per issue');
  near(spend.issues.reduce((sum, issue) => sum + issue.computeUsd, 0) + spend.epicPullRequest.computeUsd, computeUsd, 'compute');
}

/** Plan with two issues: #101 retried with a replacement provider and whose PR #201 had a review and a fix; #102 ran once. */
async function seedTwoIssuePlan(db: Knex) {
  await seedPlan(db, PLAN, [{ issue: 101, pr: 201 }, { issue: 102 }], { epicLabel: `base-${EPIC_BRANCH}`, epicPrNumber: 900 });
  await seedPlanningLog(db, 0.5, { plan_draft_id: PLAN, draft_id: PLAN });
  // A refinement logged before the work-reference columns: only `draft_id` is set.
  await seedPlanningLog(db, 0.25, { execution_type: 'plan-refinement', draft_id: PLAN });
  await seedTask(db, { id: 'impl-101-a', issue: 101, state: 'failed', costs: [0.4, 0.6] });
  await seedTask(db, { id: 'impl-101-b', issue: 101, root: 'impl-101-a', pr: 201, costs: [2] });
  // A replacement attempt linked only through its lineage.
  await seedTask(db, { id: 'impl-101-c', issue: null, root: 'impl-101-a', costs: [0.3] });
  await seedTask(db, { id: 'review-201', type: 'review', issue: 201, costs: [0.7] });
  await seedTask(db, { id: 'pr-comment-acme-repo-201-1', type: 'pr-comment', issue: 201, pr: 201, costs: [0.8] });
  await seedTask(db, { id: 'impl-102', issue: 102, costs: [1.5] });
  await seedTask(db, { id: 'review-epic', type: 'review', issue: 900, pr: 900, costs: [0.9] });
}

test('counts every attempt, the pull request work and the planning of a plan', async t => {
  const db = await setup(t);
  await seedTwoIssuePlan(db);

  const spend = (await readPlanSpend(PLAN, { database: db }))!;
  near(spend.totalUsd, 0.75 + 1 + 2 + 0.3 + 0.7 + 0.8 + 1.5 + 0.9);
  near(spend.breakdown.planningUsd, 0.75);
  near(spend.breakdown.implementationUsd, 1 + 2 + 0.3 + 1.5);
  near(spend.breakdown.pullRequestsUsd, 0.7 + 0.8 + 0.9);
  assert.deepEqual(spend.issues.map(issue => [issue.issueNumber, issue.prNumber, issue.taskCount]), [[101, 201, 5], [102, null, 1]]);
  near(spend.issues[0].implementationUsd, 3.3);
  near(spend.issues[0].pullRequestUsd, 1.5);
  near(spend.issues[1].totalUsd, 1.5);
  assert.deepEqual(spend.epicPullRequest, { prNumber: 900, totalUsd: 0.9, computeUsd: 0, taskCount: 1 });
  assert.equal(spend.breakdown.computeUsd, 0);
  assert.equal(spend.lowerBound, false);
  assert.equal(spend.taskCount, 7);
  assertAddsUp(spend);
});

test('counts the compute cost of the plan runs as its own part of the breakdown and in the total', async t => {
  const db = await setup(t);
  await seedPlan(db, PLAN, [{ issue: 101, pr: 201 }, { issue: 102 }], { epicLabel: `base-${EPIC_BRANCH}`, epicPrNumber: 900 });
  await seedPlanningLog(db, 0.5, { plan_draft_id: PLAN });
  // An implementation run priced at its runner's rate, and one on a runner with no known rate (null compute cost).
  await seedTask(db, { id: 'impl-101', issue: 101, pr: 201, costs: [2, 1], compute: [0.25, null] });
  await seedTask(db, { id: 'review-201', type: 'review', issue: 201, costs: [0.7], compute: [0.05] });
  await seedTask(db, { id: 'impl-102', issue: 102, costs: [1.5] });
  await seedTask(db, { id: 'review-epic', type: 'review', issue: 900, pr: 900, costs: [0.9], compute: [0.1] });

  const spend = (await readPlanSpend(PLAN, { database: db }))!;
  near(spend.breakdown.computeUsd, 0.4);
  near(spend.breakdown.implementationUsd, 4.5, 'model cost only');
  near(spend.breakdown.pullRequestsUsd, 1.6, 'model cost only');
  near(spend.totalUsd, 0.5 + 4.5 + 1.6 + 0.4);
  near(spend.issues[0].computeUsd, 0.3);
  near(spend.issues[0].totalUsd, 3 + 0.7 + 0.3);
  near(spend.issues[1].computeUsd, 0);
  assert.deepEqual(spend.epicPullRequest, { prNumber: 900, totalUsd: 0.9, computeUsd: 0.1, taskCount: 1 });
  // A run without a known compute rate is not a missing model cost: the total is not a lower bound for it.
  assert.equal(spend.lowerBound, false);
  assertAddsUp(spend);
  assert.ok(formatPlanSpendLines(spend).some(line => line.includes('Compute:') && line.includes('$0.40') && line.includes('not the provider')));
});

test('never counts tasks of another plan, another repository or an older task on a reused issue number', async t => {
  const db = await setup(t);
  await seedTwoIssuePlan(db);
  const before = (await readPlanSpend(PLAN, { database: db }))!;

  await seedPlan(db, OTHER_PLAN, [{ issue: 301, pr: 401 }]);
  await seedPlanningLog(db, 40, { plan_draft_id: OTHER_PLAN });
  await seedTask(db, { id: 'other-plan-impl', issue: 301, costs: [70] });
  await seedTask(db, { id: 'other-plan-review', type: 'review', issue: 401, costs: [71] });
  // Same numbers in another repository.
  await seedTask(db, { id: 'other-repo-impl', issue: 101, repository: 'other/repo', costs: [100] });
  await seedTask(db, { id: 'other-repo-review', type: 'review', issue: 201, pr: 201, repository: 'other/repo', costs: [101] });
  await seedTask(db, { id: 'other-repo-epic', type: 'review', issue: 900, repository: 'other/repo', costs: [102] });
  // An implementation of issue #102 long before this plan published it.
  await seedTask(db, { id: 'old-impl-102', issue: 102, createdAt: '2026-11-01T00:00:00.000Z', costs: [50] });
  // An implementation task whose issue number is the PR number is not pull request work.
  await seedTask(db, { id: 'impl-named-like-pr', issue: 201, createdAt: AFTER(30), costs: [60] });

  const spend = (await readPlanSpend(PLAN, { database: db }))!;
  assert.deepEqual(spend, before);
});

test('a running task or a run without a recorded cost makes the total a lower bound', async t => {
  const db = await setup(t);
  await seedTwoIssuePlan(db);
  await seedTask(db, { id: 'impl-102-retry', issue: 102, state: 'claude_execution', costs: [0.2] });

  const running = (await readPlanSpend(PLAN, { database: db }))!;
  assert.equal(running.lowerBound, true);
  assert.equal(running.pendingTaskCount, 1);
  near(running.issues[1].totalUsd, 1.7);
  assertAddsUp(running);

  await db('task_history').insert({ task_id: 'impl-102-retry', state: 'completed', timestamp: AFTER(120) });
  assert.equal((await readPlanSpend(PLAN, { database: db }))!.lowerBound, false);
  await db('llm_executions').insert({ task_id: 'impl-102-retry', start_time: AFTER(100), model_name: 'model', success: false, cost_usd: null });
  assert.equal((await readPlanSpend(PLAN, { database: db }))!.lowerBound, true, 'a run without a cost');
});

test('a finished linked task with no recorded execution makes the total a lower bound', async t => {
  const db = await setup(t);
  await seedTwoIssuePlan(db);
  assert.equal((await readPlanSpend(PLAN, { database: db }))!.lowerBound, false);

  // Terminal, but no `llm_executions` row at all: nothing shows it cost nothing.
  await seedTask(db, { id: 'impl-102-unrecorded', issue: 102, state: 'completed' });
  const spend = (await readPlanSpend(PLAN, { database: db }))!;
  assert.equal(spend.lowerBound, true);
  assert.equal(spend.pendingTaskCount, 1);
  near(spend.issues[1].totalUsd, 1.5);
  assertAddsUp(spend);
});

test('a pull request run without a task row logged without a cost makes the total a lower bound', async t => {
  const db = await setup(t);
  await seedTwoIssuePlan(db);
  assert.equal((await readPlanSpend(PLAN, { database: db }))!.lowerBound, false);

  await db('llm_logs').insert({ execution_type: 'implementation', success: true, cost_usd: 0.4, work_type: 'task', task_id: 'pr-job-costed', pr_number: 201, work_repository: REPOSITORY });
  const costed = (await readPlanSpend(PLAN, { database: db }))!;
  assert.equal(costed.lowerBound, false);
  near(costed.issues[0].pullRequestUsd, 1.9);

  // Its only log carries no cost: the sum alone would read zero.
  await db('llm_logs').insert({ execution_type: 'implementation', success: false, cost_usd: null, work_type: 'task', task_id: 'pr-job-uncosted', pr_number: 201, work_repository: REPOSITORY });
  // Same on the epic pull request.
  await db('llm_logs').insert({ execution_type: 'implementation', success: false, cost_usd: null, work_type: 'task', task_id: 'epic-job-uncosted', pr_number: 900, work_repository: REPOSITORY });
  // An uncosted log on another repository's pull request is not the plan's.
  await db('llm_logs').insert({ execution_type: 'implementation', success: false, cost_usd: null, work_type: 'task', task_id: 'elsewhere-uncosted', pr_number: 201, work_repository: 'other/repo' });
  const spend = (await readPlanSpend(PLAN, { database: db }))!;
  assert.equal(spend.lowerBound, true);
  assert.equal(spend.pendingTaskCount, 2);
  near(spend.issues[0].pullRequestUsd, 1.9);
  near(spend.totalUsd, costed.totalUsd);
  assertAddsUp(spend);
});

test('a plan with no tasks reports only its planning cost', async t => {
  const db = await setup(t);
  await seedPlan(db, PLAN, [{ issue: 101 }, { issue: 102 }]);
  await seedPlanningLog(db, 0.42, { plan_draft_id: PLAN });

  const spend = (await readPlanSpend(PLAN, { database: db }))!;
  near(spend.totalUsd, 0.42);
  assert.deepEqual(spend.breakdown, { planningUsd: 0.42, implementationUsd: 0, pullRequestsUsd: 0, computeUsd: 0 });
  assert.deepEqual(spend.issues.map(issue => issue.totalUsd), [0, 0]);
  assert.deepEqual(spend.epicPullRequest, { prNumber: null, totalUsd: 0, computeUsd: 0, taskCount: 0 });
  assert.equal(spend.lowerBound, false);
  assert.equal(spend.taskCount, 0);
  assert.equal(await readPlanSpend('33333333-3333-4333-8333-333333333333', { database: db }), null);
});

test('issues a bounded number of queries whatever the number of plan issues', async t => {
  const db = await setup(t);
  const issues = Array.from({ length: 40 }, (_, index) => ({ issue: 1000 + index, pr: 2000 + index }));
  await seedPlan(db, PLAN, issues, { epicLabel: `base-${EPIC_BRANCH}` });
  for (const { issue, pr } of issues) {
    await seedTask(db, { id: `impl-${issue}`, issue, costs: [0.01] });
    await seedTask(db, { id: `review-${pr}`, type: 'review', issue: pr, costs: [0.02] });
  }
  const queries: string[] = [];
  const count = (query: { sql: string }) => queries.push(query.sql);
  db.on('query', count);
  const spend = (await readPlanSpend(PLAN, { database: db }))!;
  db.off('query', count);
  near(spend.totalUsd, 40 * 0.03);
  assert.ok(queries.length <= 10, `expected at most 10 queries, got ${queries.length}`);
});

test('attributes work on the epic pull request found through a follow-up, and pull request runs without a task row', async t => {
  const db = await setup(t);
  await seedPlan(db, PLAN, [{ issue: 101, pr: 201 }], { epicLabel: `base-${EPIC_BRANCH}` });
  await seedTask(db, { id: 'epic-fix', type: 'pr-comment', issue: 950, pr: 950, costs: [1.25] });
  await db('pr_followup_handoffs').insert({
    repository: REPOSITORY, pull_request: 950, task_id: 'epic-fix', target_repository: REPOSITORY, branch_name: EPIC_BRANCH,
    worktree_path: '/tmp/w', local_repo_path: '/tmp/r', lock_key: 'k', lock_token: 't', head_ref: EPIC_BRANCH,
    incarnation: 'i-1', created_at: Date.now(), updated_at: Date.now(),
  });
  // A pull request run recorded without a `tasks` row: attributed through its log, which carries the pull request.
  await db('llm_logs').insert({ execution_type: 'implementation', success: true, cost_usd: 0.6, work_type: 'task', task_id: 'pr-job-without-task', pr_number: 201, work_repository: REPOSITORY });
  await db('llm_logs').insert({ execution_type: 'implementation', success: true, cost_usd: 9, work_type: 'task', task_id: 'pr-job-elsewhere', pr_number: 201, work_repository: 'other/repo' });
  // The log of a run that has a task row is never counted a second time.
  await seedTask(db, { id: 'review-201', type: 'review', issue: 201, costs: [0.7] });
  await db('llm_logs').insert({ execution_type: 'implementation', success: true, cost_usd: 0.7, work_type: 'task', task_id: 'review-201', pr_number: 201, work_repository: REPOSITORY });

  const spend = (await readPlanSpend(PLAN, { database: db }))!;
  assert.deepEqual(spend.epicPullRequest, { prNumber: 950, totalUsd: 1.25, computeUsd: 0, taskCount: 1 });
  near(spend.issues[0].pullRequestUsd, 1.3);
  near(spend.totalUsd, 2.55);
  assertAddsUp(spend);

  // Once recorded on the plan, the epic pull request number is read from it.
  assert.equal(await recordPlanEpicPullRequest(db, { repository: REPOSITORY, epicBranch: EPIC_BRANCH, prNumber: 951 }), 1);
  assert.equal(await recordPlanEpicPullRequest(db, { repository: REPOSITORY, epicBranch: EPIC_BRANCH, prNumber: 951 }), 0, 'unchanged');
  const config = JSON.parse((await db('task_drafts').where({ draft_id: PLAN }).first()).context_config);
  assert.deepEqual(config, { epicLabel: `base-${EPIC_BRANCH}`, epicPrNumber: 951 });
  assert.equal((await readPlanSpend(PLAN, { database: db }))!.epicPullRequest.prNumber, 951);
});

test('counts the compute cost of pull request runs without a task row, and the ceiling counts it', async t => {
  const db = await setup(t);
  await seedPlan(db, PLAN, [{ issue: 101, pr: 201 }], { epicLabel: `base-${EPIC_BRANCH}`, epicPrNumber: 900 });
  const computeColumns = (usd: number) => ({ compute_runtime: 'fly-machines', compute_wall_time_ms: 60_000, compute_cost_usd: usd, compute_cost_source: 'runner_rate' });
  type PullRequestRun = { taskId: string; session: string; pr: number; cost: number; compute: number | null; repository?: string };
  const run = async ({ taskId, session, pr, cost, compute, repository = REPOSITORY }: PullRequestRun) => {
    await db('llm_logs').insert({ execution_type: 'implementation', success: true, cost_usd: cost, session_id: session, work_type: 'task', task_id: taskId, pr_number: pr, work_repository: repository });
    // `persistToDatabase` records a run whose task id has no `tasks` row with a null task id.
    await db('llm_executions').insert({ task_id: null, session_id: session, start_time: AFTER(40), model_name: 'model', success: true, cost_usd: cost,
      ...(compute !== null && computeColumns(compute)) });
  };
  await run({ taskId: 'pr-job-1', session: 'session-1', pr: 201, cost: 1, compute: 1.5 });
  // A second log row of the same session (e.g. a retry) does not count the execution twice.
  await db('llm_logs').insert({ execution_type: 'implementation', success: true, cost_usd: 0, session_id: 'session-1', work_type: 'task', task_id: 'pr-job-1', pr_number: 201, work_repository: 'ACME/repo' });
  await run({ taskId: 'pr-job-unpriced', session: 'session-2', pr: 201, cost: 0.5, compute: null });
  await run({ taskId: 'epic-job', session: 'session-3', pr: 900, cost: 0.2, compute: 0.3 });
  // Another repository's pull request with the same number is not the plan's.
  await run({ taskId: 'elsewhere', session: 'session-4', pr: 201, cost: 0, compute: 7, repository: 'other/repo' });
  // A task-linked execution of the same session is counted once, through its task.
  await seedTask(db, { id: 'review-201', type: 'review', issue: 201, costs: [0.7], compute: [0.2] });
  await db('llm_executions').where({ task_id: 'review-201' }).update({ session_id: 'session-1' });
  // Logs recorded without a session id never join an execution.
  await db('llm_logs').insert({ execution_type: 'implementation', success: true, cost_usd: 0.1, work_type: 'task', task_id: 'no-session', pr_number: 201, work_repository: REPOSITORY });
  await db('llm_executions').insert({ task_id: null, session_id: 'unknown', start_time: AFTER(40), model_name: 'model', success: true, cost_usd: 0.1, ...computeColumns(5) });

  const spend = (await readPlanSpend(PLAN, { database: db }))!;
  near(spend.issues[0].computeUsd, 1.5 + 0.2);
  near(spend.issues[0].pullRequestUsd, 1 + 0.5 + 0.7 + 0.1);
  assert.deepEqual(spend.epicPullRequest, { prNumber: 900, totalUsd: 0.2, computeUsd: 0.3, taskCount: 0 });
  near(spend.breakdown.computeUsd, 2);
  near(spend.totalUsd, 2.5 + 2);
  assertAddsUp(spend);

  // A 4 USD ceiling is reached only once the task-less runs' compute is counted.
  near(spend.totalUsd - 1.5 - 0.3, 2.7);
  assert.equal(decidePlanSpendDispatch(spend.totalUsd, { ceilingUsd: 4, source: 'plan' }).allowed, false);
  assert.equal(decidePlanSpendDispatch(spend.totalUsd - 1.5 - 0.3, { ceilingUsd: 4, source: 'plan' }).allowed, true);
});

test('finds the epic pull request from a merge conflict run on the epic branch', async t => {
  const db = await setup(t);
  await seedPlan(db, PLAN, [{ issue: 101 }], { epicLabel: `base-${EPIC_BRANCH}` });
  await seedTask(db, { id: 'epic-conflict', type: 'merge_conflict', issue: 960, costs: [0.4] });
  await db('tasks').where({ task_id: 'epic-conflict' }).update({ initial_job_data: JSON.stringify({ headBranch: EPIC_BRANCH, pullRequestNumber: 960 }) });
  await seedTask(db, { id: 'other-conflict', type: 'merge_conflict', issue: 961, costs: [5] });
  await db('tasks').where({ task_id: 'other-conflict' }).update({ initial_job_data: JSON.stringify({ headBranch: 'feature', pullRequestNumber: 961 }) });

  const spend = (await readPlanSpend(PLAN, { database: db }))!;
  assert.deepEqual(spend.epicPullRequest, { prNumber: 960, totalUsd: 0.4, computeUsd: 0, taskCount: 1 });
  near(spend.totalUsd, 0.4);
});

test('the REST plan read, MCP get_plan and the CLI show the same spend', async t => {
  const db = await setup(t);
  await seedTwoIssuePlan(db);
  const expected = await readPlanSpend(PLAN, { database: db });

  const response = { status: 200, body: undefined as unknown };
  const res = { status(code: number) { response.status = code; return res; }, json(value: unknown) { response.body = value; return res; } };
  await createPlannerRoutes({ db }).getDraft({ params: { id: PLAN }, user: { id: '123' } } as never, res as never);
  assert.equal(response.status, 200);
  const rest = (response.body as { spend: PlanSpend }).spend;
  assert.deepEqual(rest, expected);

  const deps: ToolDeps = { db, policy: {} as McpPolicy, taskQueue: {} as never, redisClient: {} as never, runtimeBuildQueue: {} as never };
  const tool = createToolCatalog(deps).find(candidate => candidate.name === 'get_plan')!;
  const result = await tool.run({ principal: { user: { id: '123' } } as McpPrincipal, args: tool.schema.parse({ repository: REPOSITORY, planId: PLAN }) } as never);
  assert.deepEqual((result.data as { spend: PlanSpend }).spend, expected);

  const lines = formatPlanSpendLines(rest);
  assert.equal(lines[0], 'Total:          $7.95');
  assert.ok(lines.includes('  #101 (PR #201): $4.80 (implementation $3.30, pull request $1.50)'));
  assert.ok(lines.includes('  Epic PR #900: $0.90'));
});
