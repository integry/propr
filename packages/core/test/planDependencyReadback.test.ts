import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import knex from 'knex';
import { up } from '../src/db/migrations/20261003000000_add_epic_execution_queues.js';
import { up as finalization } from '../src/db/migrations/20261003010000_add_epic_queue_finalization.js';
import { up as useEpic } from '../src/db/migrations/20261003020000_add_epic_queue_use_epic.js';
import { up as parallel } from '../src/db/migrations/20261003030000_add_epic_queue_parallel.js';
import { up as recovery } from '../src/db/migrations/20261003040000_add_epic_queue_recovery_intent.js';
import { up as issueStates } from '../src/db/migrations/20261112130000_add_epic_queue_issue_states.js';
import { up as graph } from '../src/db/migrations/20261112140000_add_epic_queue_graph.js';
import { up as externalBlockersColumn } from '../src/db/migrations/20261206030000_add_epic_queue_external_blockers.js';
import { up as blockedEvents } from '../src/db/migrations/20261113000000_add_epic_queue_blocked_events.js';

/**
 * Read-back of a graph epic's GitHub "blocked by" links: at the scheduler, with stubbed link reads.
 * Links between plan issues replace the stored prerequisites of unstarted issues; an open issue
 * outside the plan holds its dependant until the recovery sweep sees it closed.
 */
const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
const log = { info() {}, warn() {}, error() {}, debug() {}, withCorrelation: () => log };
const starts: number[] = [];
const startIssue = async ({ issueNumber }: { issueNumber: number }) => { starts.push(issueNumber); };
let clock = 1_000_000;
let readbackSetting = true;
let configuredRepos: Array<{ name: string; enabled: boolean }> = [];
let backgroundRequest: ((route: string, parameters: Record<string, unknown>) => Promise<{ data: unknown }>) | undefined;
await mock.module('../src/db/connection.js', { namedExports: { db: database } });
await mock.module('../src/utils/logger.js', { defaultExport: log });
await mock.module('../src/services/taskPlanning/epicIssueLabelHandoff.js', { namedExports: { releaseEpicIssueLabels: async () => {} } });
await mock.module('../src/auth/githubAuth.js', { namedExports: { getAuthenticatedOctokit: async () => {
  if (backgroundRequest) return { request: backgroundRequest };
  throw new Error('Unexpected GitHub call');
} } });
await mock.module('../src/config/configManager.js', { namedExports: { loadMonitoredReposRaw: async () => configuredRepos } });
await mock.module('../src/config/configManagerPlanDependencyLinks.js', { namedExports: {
  loadPlanDependencyLinksReadback: async () => readbackSetting,
} });
await mock.module('../src/config/planIssueManager.js', { namedExports: {
  PlanIssueStatus: { PENDING: 'pending', PROCESSING: 'processing', UNDER_REVIEW: 'under_review',
    IN_REFINEMENT: 'in_refinement', REFINEMENT_PROCESSING: 'refinement_processing', MERGED: 'merged', CLOSED: 'closed' },
} });
await mock.module('../src/webhook/planIssueTrigger.js', { namedExports: {
  labelPlanIssueForProcessing: startIssue,
  reconcileTerminalInProgressIssues: async (_repository: string, issues: unknown[]) => issues,
  finalizeEpicPlanIfComplete: async () => true,
} });
const { createEpicExecutionQueue, getEpicExecutionQueue, summarizeEpicQueue, advanceEpicQueue, startEpicQueueHead, reconcileEpicExecutionQueues,
  scheduleEpicIssues, readyEpicExecutionQueue, withdrawUnstartedEpicExecutionQueue } = await import('../src/services/taskPlanning/epicExecutionQueue.js');
const { readBackPlanDependencyLinks, refreshGraphDependencyLinks, findIssueCycle, summarizePlanDependencyReadback } =
  await import('../src/services/taskPlanning/planDependencyReadback.js');
const { runPlanPreflight } = await import('../src/services/taskPlanning/planPreflight.js');

await database.schema.createTable('task_drafts', table => {
  table.string('draft_id').primary(); table.string('repository'); table.boolean('paused').defaultTo(false); table.text('context_config');
});
await database.schema.createTable('plan_issues', table => {
  table.increments('id'); table.string('draft_id'); table.integer('issue_number'); table.integer('pr_number'); table.string('status');
  table.string('task_id'); table.text('depends_on_issues');
});
for (const migrate of [up, finalization, useEpic, parallel, recovery, issueStates, graph, externalBlockersColumn, blockedEvents]) await migrate(database);
after(async () => database.destroy());

const REPO = 'acme/app';
const deps = { startIssue, now: () => clock, finalize: async () => true };
/** Writes complete at publish: one created link (#4 blocked by #1), no failures. */
const SYNCED = { syncedAt: 'then', links: [{ issue: 4, blockedBy: 1, status: 'created' }] };

type Blocker = { id: number; number: number; repository: string; state?: string };
let links = new Map<number, Blocker[]>();
let failOn: number | null = null;
let githubStates = new Map<string, string>();
const calls: string[] = [];
const request = async (route: string, parameters: Record<string, unknown>) => {
  calls.push(`${route} ${parameters.owner}/${parameters.repo}#${parameters.issue_number}`);
  if (route.endsWith('/dependencies/blocked_by')) {
    if (parameters.issue_number === failOn) throw Object.assign(new Error('API rate limit exceeded'), { status: 403 });
    return { data: (links.get(parameters.issue_number as number) ?? []).map(blocker => ({ id: blocker.id, number: blocker.number,
      repository_url: `https://api.github.com/repos/${blocker.repository}`, state: blocker.state ?? 'open' })) };
  }
  if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}') {
    return { data: { state: githubStates.get(`${parameters.owner}/${parameters.repo}#${parameters.issue_number}`) ?? 'open' } };
  }
  throw new Error(`Unexpected route ${route}`);
};
const inPlan = (number: number): Blocker => ({ id: 1000 + number, number, repository: REPO });

beforeEach(async () => {
  for (const table of ['epic_execution_queue_issues', 'epic_execution_queues', 'plan_issues', 'task_drafts']) await database(table).delete();
  await seedPlan({ dependencyLinks: SYNCED });
  starts.length = 0; calls.length = 0; clock = 1_000_000; readbackSetting = true; configuredRepos = [];
  links = new Map(); failOn = null; githubStates = new Map(); backgroundRequest = undefined;
});

/** Plan issues 1-4; #4 is stored as depending on #1. */
async function seedPlan(context: Record<string, unknown>, stored: Record<number, number[]> = { 4: [1] }) {
  await database('task_drafts').insert({ draft_id: 'draft', repository: REPO, context_config: JSON.stringify({ epicLabel: 'base-epic', ...context }) });
  await database('plan_issues').insert([1, 2, 3, 4].map(issue_number => ({ draft_id: 'draft', issue_number, status: 'pending',
    depends_on_issues: JSON.stringify(stored[issue_number] ?? []) })));
}

const storedDependsOn = async () => Object.fromEntries((await database('plan_issues').where({ draft_id: 'draft' }).orderBy('issue_number'))
  .map(row => [row.issue_number, JSON.parse(row.depends_on_issues)]));

/** A plan start: read back, then create the graph execution from the plan's (possibly rewired) prerequisites. */
async function startGraph(issues = [1, 2, 3, 4]) {
  const readback = await readBackPlanDependencyLinks('draft', { issues, request });
  const dependsOn = new Map(Object.entries(await storedDependsOn()).map(([issue, list]) => [Number(issue), list as number[]]));
  await createEpicExecutionQueue({ draftId: 'draft', repository: REPO, issues, mode: 'graph', dependsOn, externalBlockers: readback.externalBlockers }, deps);
  await startEpicQueueHead('draft', deps);
  return readback;
}
async function finish(issueNumber: number) {
  await database('plan_issues').where({ draft_id: 'draft', issue_number: issueNumber }).update({ status: 'merged' });
  await advanceEpicQueue({ draftId: 'draft', issueNumber, status: 'merged' as never }, deps);
}

test('a link added on GitHub between two unstarted issues delays the dependant until its new prerequisite merges', async () => {
  links.set(4, [inPlan(1)]);
  links.set(3, [inPlan(2)]);
  const readback = await startGraph();
  assert.equal(readback.status, 'applied');
  assert.deepEqual(readback.changed, [3]);
  // Plan and execution hold the new edge together.
  assert.deepEqual((await storedDependsOn())[3], [2]);
  assert.deepEqual((await getEpicExecutionQueue('draft'))!.items.find(item => item.issueNumber === 3)!.dependsOn, [2]);
  assert.deepEqual(starts, [1, 2]);
  await finish(1);
  assert.deepEqual(starts, [1, 2, 4], '#3 still waits on #2');
  await finish(2);
  assert.deepEqual(starts, [1, 2, 4, 3]);
});

test('a link removed on GitHub lets the issue start without its old prerequisite', async () => {
  // #4 is stored as depending on #1; GitHub no longer links them.
  const readback = await startGraph();
  assert.deepEqual(readback.changed, [4]);
  assert.deepEqual((await storedDependsOn())[4], []);
  assert.deepEqual(starts, [1, 2, 3, 4]);
});

test('resume re-reads the links of unstarted issues and leaves started ones alone', async () => {
  links.set(4, [inPlan(1)]);
  await createEpicExecutionQueue({ draftId: 'draft', repository: REPO, issues: [1, 2, 3, 4], mode: 'graph', maxParallel: 1,
    dependsOn: new Map([[4, [1]]]) }, deps);
  await startEpicQueueHead('draft', deps);
  assert.deepEqual(starts, [1]);
  await database('plan_issues').where({ draft_id: 'draft', issue_number: 1 }).update({ status: 'processing' });
  // Rewired on GitHub while #1 runs: #2 now waits for #3, and the started #1 is not read at all.
  links.set(2, [inPlan(3)]);
  links.set(1, [inPlan(4)]);
  const result = await refreshGraphDependencyLinks('draft', { request });
  assert.equal(result!.status, 'applied');
  assert.ok(!calls.some(call => call.endsWith('#1')), 'a started issue is not read');
  await finish(1);
  assert.deepEqual(starts, [1, 3], '#2 waits for #3; #3 starts first');
});

test('an issue blocked by an open issue outside the plan does not start; the sweep starts it once that issue closes', async () => {
  const infra = { id: 77, number: 7, repository: 'acme/infra' };
  const notInPlan = { id: 99, number: 99, repository: REPO };
  links.set(2, [infra]);
  links.set(3, [infra, notInPlan]);
  links.set(4, [inPlan(1), { id: 55, number: 5, repository: 'acme/infra', state: 'closed' }]);
  const readback = await startGraph();
  assert.deepEqual(readback.externalBlockers!.get(4), [], 'a closed outside issue no longer blocks');
  assert.deepEqual(starts, [1]);
  const summary = summarizeEpicQueue(await getEpicExecutionQueue('draft'))!;
  const two = summary.issueStates.find(state => state.issue === 2)!;
  assert.equal(two.schedule, 'waiting');
  assert.deepEqual(two.waitingOnExternal, [{ repository: 'acme/infra', number: 7 }]);
  assert.match(two.blockedReason!, /acme\/infra#7 outside this plan/);

  // Still open: one lookup per external blocker per pass, and nothing starts.
  calls.length = 0;
  await reconcileEpicExecutionQueues({ ...deps, githubRequest: request });
  const lookups = calls.filter(call => call.startsWith('GET /repos/{owner}/{repo}/issues/{issue_number} '));
  assert.deepEqual(lookups.sort(), ['GET /repos/{owner}/{repo}/issues/{issue_number} acme/app#99', 'GET /repos/{owner}/{repo}/issues/{issue_number} acme/infra#7']);
  assert.deepEqual(starts, [1]);

  githubStates.set('acme/infra#7', 'closed');
  await reconcileEpicExecutionQueues({ ...deps, githubRequest: request });
  assert.deepEqual(starts, [1, 2], '#2 starts; #3 still waits on acme/app#99');
  githubStates.set('acme/app#99', 'closed');
  await reconcileEpicExecutionQueues({ ...deps, githubRequest: request });
  assert.deepEqual(starts, [1, 2, 3]);
});

test('the sweep looks up no external blocker of an issue that still waits on a plan prerequisite', async () => {
  links.set(4, [inPlan(1), { id: 77, number: 7, repository: 'acme/infra' }]);
  await startGraph();
  calls.length = 0;
  await reconcileEpicExecutionQueues({ ...deps, githubRequest: request });
  assert.deepEqual(calls, []);
});

test('links that form a cycle change nothing, and the start preflight names the cycle', async () => {
  links.set(2, [inPlan(3)]);
  links.set(3, [inPlan(2)]);
  links.set(4, [inPlan(1)]);
  const before = await storedDependsOn();
  const readback = await readBackPlanDependencyLinks('draft', { issues: [1, 2, 3, 4], request });
  assert.equal(readback.status, 'cycle');
  assert.deepEqual(readback.cycle, [2, 3, 2]);
  assert.deepEqual(await storedDependsOn(), before);
  const preflight = runPlanPreflight({ items: [], selected: [1, 2, 3, 4], issues: [], mode: 'graph', dependencyCycle: readback.cycle,
    settings: { maxIssues: 0, planSpendCeilingUsd: 10, instanceSpendCeilingUsd: null } });
  const cycle = preflight.errors.find(entry => entry.code === 'DEPENDENCY_CYCLE')!;
  assert.equal(cycle.level, 'error');
  assert.match(cycle.message, /#2, #3 form a cycle \(#2 -> #3 -> #2\)/);
  assert.equal(preflight.ok, false);
});

test('a cycle through a started issue\'s stored prerequisites is found too', () => {
  assert.deepEqual(findIssueCycle(new Map([[1, [3]], [2, []], [3, [1]]])), [1, 3, 1]);
  assert.equal(findIssueCycle(new Map([[1, []], [2, [1]], [3, [1, 2, 42]]])), null);
});

test('a failed read changes nothing for any issue of the plan', async () => {
  links.set(2, [inPlan(1)]);
  links.set(4, []);
  failOn = 3;
  const before = await storedDependsOn();
  const readback = await readBackPlanDependencyLinks('draft', { issues: [1, 2, 3, 4], request });
  assert.equal(readback.status, 'read_failed');
  assert.match(readback.reason!, /rate limit/);
  assert.deepEqual(await storedDependsOn(), before);

  // During an execution too: its rows keep their edges.
  await createEpicExecutionQueue({ draftId: 'draft', repository: REPO, issues: [1, 2, 3, 4], mode: 'graph', dependsOn: new Map([[4, [1]]]) }, deps);
  assert.equal((await refreshGraphDependencyLinks('draft', { request }))!.status, 'read_failed');
  assert.deepEqual((await getEpicExecutionQueue('draft'))!.items.map(item => item.dependsOn), [[], [], [], [1]]);
});

test('an unavailable dependencies API (a free account with a private repository) is a failed read', async () => {
  const unavailable = async () => { throw Object.assign(new Error('Not Found'), { status: 404 }); };
  const readback = await readBackPlanDependencyLinks('draft', { issues: [1, 2, 3, 4], request: unavailable });
  assert.equal(readback.status, 'read_failed');
  assert.deepEqual((await storedDependsOn())[4], [1]);
});

test('a plan whose link sync had failures at publish is never read back', async () => {
  await database('task_drafts').where({ draft_id: 'draft' }).update({ context_config: JSON.stringify({ epicLabel: 'base-epic',
    dependencyLinks: { syncedAt: 'then', links: [{ issue: 4, blockedBy: 1, status: 'failed', error: '403: Resource not accessible' }] } }) });
  const readback = await readBackPlanDependencyLinks('draft', { issues: [1, 2, 3, 4], request });
  assert.equal(readback.status, 'not_authoritative');
  assert.deepEqual(calls, []);
  // Nor a plan that records dependencies but never recorded a link sync.
  await database('task_drafts').where({ draft_id: 'draft' }).update({ context_config: JSON.stringify({ epicLabel: 'base-epic' }) });
  assert.equal((await readBackPlanDependencyLinks('draft', { issues: [1, 2, 3, 4], request })).status, 'not_authoritative');
  assert.deepEqual(calls, []);
  assert.deepEqual(summarizePlanDependencyReadback({ dependencyLinks: { links: [{ status: 'failed' }] } }, { hasStoredDependencies: true, enabled: true }),
    { enabled: true, authoritative: 'database', reason: '1 GitHub "blocked by" link was not created at publish; the stored dependencies stay authoritative.' });
});

test('with the setting off no link is read', async () => {
  readbackSetting = false;
  links.set(3, [inPlan(2)]);
  assert.equal((await readBackPlanDependencyLinks('draft', { issues: [1, 2, 3, 4], request })).status, 'disabled');
  await createEpicExecutionQueue({ draftId: 'draft', repository: REPO, issues: [1, 2, 3, 4], mode: 'graph', dependsOn: new Map([[4, [1]]]) }, deps);
  assert.equal((await refreshGraphDependencyLinks('draft', { request }))!.status, 'disabled');
  assert.deepEqual(calls, []);
  assert.deepEqual((await storedDependsOn())[3], []);
});

test('get_plan says which copy of the dependencies is authoritative', () => {
  assert.deepEqual(summarizePlanDependencyReadback({}, { hasStoredDependencies: false, enabled: false }),
    { enabled: false, authoritative: 'database', reason: 'plan_dependency_links_readback is off.' });
  assert.deepEqual(summarizePlanDependencyReadback({ dependencyLinks: SYNCED }, { hasStoredDependencies: true, enabled: true }),
    { enabled: true, authoritative: 'github', reason: null });
});

test('sequential and parallel executions read no links and ignore external blockers', async () => {
  links.set(2, [{ id: 77, number: 7, repository: 'acme/infra' }]);
  await createEpicExecutionQueue({ draftId: 'draft', repository: REPO, issues: [1, 2] }, deps);
  assert.equal(await refreshGraphDependencyLinks('draft', { request }), null);
  await reconcileEpicExecutionQueues({ ...deps, githubRequest: request });
  assert.deepEqual(calls, []);
  // The scheduler treats an open external blocker as unmet, and nothing else changes without one.
  const schedule = scheduleEpicIssues({ issues: [
    { issueNumber: 1, position: 0, state: 'pending', dependsOn: [], inFlight: false },
    { issueNumber: 2, position: 1, state: 'pending', dependsOn: [], inFlight: false, externalBlockers: [{ repository: 'acme/infra', number: 7, id: 77 }] },
  ] });
  assert.deepEqual(schedule.start, [1]);
  assert.deepEqual(schedule.waiting.get(2), []);
  assert.deepEqual(schedule.waitingExternal.get(2), [{ repository: 'acme/infra', number: 7, id: 77 }]);
});

test('a plan published without dependencies stays authoritative after its first read-back imports one', async () => {
  // No link sync was recorded at publish: the plan had no dependency to link.
  await database('task_drafts').delete();
  await database('plan_issues').delete();
  await seedPlan({}, {});
  links.set(4, [inPlan(1)]);
  const readback = await startGraph();
  assert.equal(readback.status, 'applied');
  assert.deepEqual((await storedDependsOn())[4], [1]);
  const context = JSON.parse((await database('task_drafts').where({ draft_id: 'draft' }).first()).context_config);
  assert.equal(context.dependencyLinksReadback.authoritative, true, 'the successful read-back is recorded');
  assert.equal(context.epicLabel, 'base-epic', 'the rest of the context is kept');
  assert.deepEqual(summarizePlanDependencyReadback(context, { hasStoredDependencies: true, enabled: true }),
    { enabled: true, authoritative: 'github', reason: null });
  assert.deepEqual(starts, [1, 2, 3]);

  // The link is removed on GitHub; a refresh (resume or retry) reads it again and frees #4.
  links.delete(4);
  calls.length = 0;
  const refreshed = await refreshGraphDependencyLinks('draft', { request });
  assert.equal(refreshed!.status, 'applied');
  assert.ok(calls.some(call => call.endsWith('#4')), '#4 is read again');
  assert.deepEqual((await storedDependsOn())[4], []);
  assert.deepEqual((await getEpicExecutionQueue('draft'))!.items.find(item => item.issueNumber === 4)!.dependsOn, []);
  await startEpicQueueHead('draft', deps);
  assert.deepEqual(starts, [1, 2, 3, 4]);
});

test('an issue the scheduler claims while its links are read keeps its plan and execution prerequisites', async () => {
  await createEpicExecutionQueue({ draftId: 'draft', repository: REPO, issues: [1, 2, 3, 4], mode: 'graph', maxParallel: 1,
    dependsOn: new Map([[4, [1]]]) }, deps);
  await startEpicQueueHead('draft', deps);
  assert.deepEqual(starts, [1]);
  // GitHub now says #2 waits for #3 and #4 no longer waits for #1. While #2 is read, a pass claims it
  // (its queue row is dispatched; the plan status is still pending until the downstream start lands).
  links.set(2, [inPlan(3)]);
  const claimDuringRead = async (route: string, parameters: Record<string, unknown>) => {
    if (route.endsWith('/dependencies/blocked_by') && parameters.issue_number === 2) {
      await database('epic_execution_queue_issues').where({ draft_id: 'draft', issue_number: 2 })
        .update({ state: 'dispatched', dispatched_at: clock, updated_at: clock });
    }
    return request(route, parameters);
  };
  const result = await refreshGraphDependencyLinks('draft', { request: claimDuringRead });
  assert.equal(result!.status, 'applied');
  assert.deepEqual(result!.changed, [4], 'only the still unstarted issue is rewired');
  assert.deepEqual((await storedDependsOn())[2], [], 'the claimed issue keeps its plan prerequisites');
  const items = (await getEpicExecutionQueue('draft'))!.items;
  assert.deepEqual(items.find(item => item.issueNumber === 2)!.dependsOn, [], '... and its execution prerequisites');
  assert.deepEqual(items.find(item => item.issueNumber === 4)!.dependsOn, []);
  assert.deepEqual((await storedDependsOn())[4], []);
});

test('an issue that starts in the plan while its links are read is not rewired in either copy', async () => {
  await createEpicExecutionQueue({ draftId: 'draft', repository: REPO, issues: [1, 2, 3, 4], mode: 'graph', maxParallel: 1,
    dependsOn: new Map([[4, [1]]]) }, deps);
  await startEpicQueueHead('draft', deps);
  links.set(3, [inPlan(2)]);
  const startDuringRead = async (route: string, parameters: Record<string, unknown>) => {
    if (route.endsWith('/dependencies/blocked_by') && parameters.issue_number === 3) {
      await database('plan_issues').where({ draft_id: 'draft', issue_number: 3 }).update({ status: 'processing' });
    }
    return request(route, parameters);
  };
  const result = await refreshGraphDependencyLinks('draft', { request: startDuringRead });
  assert.ok(!result!.changed!.includes(3));
  assert.deepEqual((await storedDependsOn())[3], []);
  assert.deepEqual((await getEpicExecutionQueue('draft'))!.items.find(item => item.issueNumber === 3)!.dependsOn, []);
});

test('a graph execution whose only issue waits for an outside issue starts nothing until the sweep sees it closed', async () => {
  const infra = { id: 77, number: 7, repository: 'acme/infra' };
  links.set(1, [infra]);
  const readback = await readBackPlanDependencyLinks('draft', { issues: [1], request });
  // Created without a head: nothing is dispatched by the start itself.
  await createEpicExecutionQueue({ draftId: 'draft', repository: REPO, issues: [1], mode: 'graph', ready: false,
    dependsOn: new Map([[1, []]]), externalBlockers: readback.externalBlockers }, deps);
  assert.equal((await getEpicExecutionQueue('draft'))!.items[0].dispatchedAt, null);
  await readyEpicExecutionQueue('draft');
  assert.deepEqual(starts, []);
  await reconcileEpicExecutionQueues({ ...deps, githubRequest: request });
  assert.deepEqual(starts, []);
  githubStates.set('acme/infra#7', 'closed');
  await reconcileEpicExecutionQueues({ ...deps, githubRequest: request });
  assert.deepEqual(starts, [1]);
});

test('a graph execution whose every ready root waits outside the plan is released root by root', async () => {
  links.set(1, [{ id: 77, number: 7, repository: 'acme/infra' }]);
  links.set(2, [{ id: 88, number: 8, repository: 'acme/infra' }]);
  links.set(3, [inPlan(1)]);
  links.set(4, [inPlan(2)]);
  const readback = await readBackPlanDependencyLinks('draft', { issues: [1, 2, 3, 4], request });
  const dependsOn = new Map(Object.entries(await storedDependsOn()).map(([issue, list]) => [Number(issue), list as number[]]));
  await createEpicExecutionQueue({ draftId: 'draft', repository: REPO, issues: [1, 2, 3, 4], mode: 'graph', ready: false,
    dependsOn, externalBlockers: readback.externalBlockers }, deps);
  await readyEpicExecutionQueue('draft');
  assert.deepEqual(starts, []);
  githubStates.set('acme/infra#8', 'closed');
  await reconcileEpicExecutionQueues({ ...deps, githubRequest: request });
  assert.deepEqual(starts, [2]);
  await finish(2);
  assert.deepEqual(starts, [2, 4]);
});

test('an unready execution that never dispatched can be withdrawn, and one with a claim cannot', async () => {
  const queue = await createEpicExecutionQueue({ draftId: 'draft', repository: REPO, issues: [1, 2], mode: 'graph', ready: false,
    dependsOn: new Map() }, deps);
  assert.equal(await withdrawUnstartedEpicExecutionQueue('draft', queue.executionId), true);
  const withdrawn = await getEpicExecutionQueue('draft');
  assert.equal(withdrawn!.status, 'cancelled');
  assert.equal(withdrawn!.unstarted, true);
  const started = await createEpicExecutionQueue({ draftId: 'draft', repository: REPO, issues: [1, 2], mode: 'graph', ready: false,
    headStartedAt: clock, dependsOn: new Map() }, deps);
  assert.equal(await withdrawUnstartedEpicExecutionQueue('draft', started.executionId), false);
});


test('held background native read cannot reintroduce a declared foreign blocker cleared by authorized refresh', async () => {
  const ref = { repository: 'other/repo', number: 12 };
  await database('plan_issues').where({ draft_id: 'draft', issue_number: 1 }).update({ depends_on_issues: JSON.stringify([{ external: ref }]) });
  await createEpicExecutionQueue({ draftId: 'draft', repository: REPO, issues: [1], mode: 'graph',
    externalBlockers: new Map([[1, [{ ...ref, id: null, declared: true }]]]) }, deps);
  let entered!: () => void, release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const atRead = new Promise<void>(resolve => { entered = resolve; });
  backgroundRequest = async (route, args) => {
    assert.match(route, /blocked_by$/);
    assert.equal(args.issue_number, 1);
    entered();
    await held;
    return { data: [] };
  };
  const stale = refreshGraphDependencyLinks('draft');
  await Promise.race([atRead, stale.then(() => { throw Error('did not enter background native read'); })]);
  try {
    const result = await refreshGraphDependencyLinks('draft', { enabled: false, request: async () => ({ data: { id: 1200, state: 'closed' } }) });
    assert.deepEqual(result?.changed, [1]);
    assert.deepEqual((await getEpicExecutionQueue('draft'))!.items[0].externalBlockers, []);
  } finally { release(); }
  await stale;
  assert.deepEqual((await getEpicExecutionQueue('draft'))!.items[0].externalBlockers, [], 'stale background observation did not win');
  assert.deepEqual(JSON.parse((await database('plan_issues').where({ draft_id: 'draft', issue_number: 1 }).first()).depends_on_issues), [{ external: ref }]);
});


test('external closure proof cannot release another durable identity sharing the reference', async () => {
  const ref = { repository: 'other/repo', number: 12, declared: true as const };
  const { recheckExternalBlockers } = await import('../src/services/taskPlanning/planDependencyReadback.js');
  const queue = await createEpicExecutionQueue({ draftId: 'draft', repository: REPO, issues: [1, 2], mode: 'graph',
    externalBlockers: new Map([[1, [{ ...ref, id: 1200 }]], [2, [{ ...ref, id: 1201 }]]]) }, deps);
  assert.deepEqual(await recheckExternalBlockers(queue, { database, request: async () => ({ data: { id: 1200, state: 'closed' } }) }), [1]);
  const items = (await getEpicExecutionQueue('draft'))!.items;
  assert.deepEqual(items[0].externalBlockers, []);
  assert.equal(items[1].externalBlockers[0].id, 1201);
});


test('background declared foreign sweep reads only caller-verified identities in enabled repositories', async () => {
  const { recheckExternalBlockers } = await import('../src/services/taskPlanning/planDependencyReadback.js');
  configuredRepos = [{ name: 'other/repo', enabled: true }, { name: 'disabled/repo', enabled: false }];
  const queue = await createEpicExecutionQueue({ draftId: 'draft', repository: REPO, issues: [1, 2, 3], mode: 'graph',
    externalBlockers: new Map([[1, [{ repository: 'other/repo', number: 12, id: 1200, declared: true }]],
      [2, [{ repository: 'other/repo', number: 13, id: null, declared: true }]],
      [3, [{ repository: 'disabled/repo', number: 12, id: 1200, declared: true }]]]) }, deps);
  const looked: string[] = [];
  backgroundRequest = async (route, args) => {
    assert.equal(route, 'GET /repos/{owner}/{repo}/issues/{issue_number}');
    looked.push(`${args.owner}/${args.repo}#${args.issue_number}`);
    return { data: { id: 1200, state: 'closed' } };
  };
  assert.deepEqual(await recheckExternalBlockers(queue, { database }), [1]);
  assert.deepEqual(looked, ['other/repo#12']);
  const items = (await getEpicExecutionQueue('draft'))!.items;
  assert.deepEqual(items[0].externalBlockers, []);
  assert.equal(items[1].externalBlockers[0].id, null);
  assert.equal(items[2].externalBlockers[0].repository, 'disabled/repo');
});


test('a held closure lookup cannot remove a newer external identity recorded by authorized refresh', async () => {
  const { recheckExternalBlockers } = await import('../src/services/taskPlanning/planDependencyReadback.js');
  const ref = { repository: 'other/repo', number: 12 };
  await database('plan_issues').where({ draft_id: 'draft', issue_number: 1 }).update({ depends_on_issues: JSON.stringify([{ external: ref }]) });
  const queue = await createEpicExecutionQueue({ draftId: 'draft', repository: REPO, issues: [1], mode: 'graph',
    externalBlockers: new Map([[1, [{ ...ref, declared: true, id: 1200 }]]]) }, deps);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const stale = recheckExternalBlockers(queue, { database, request: async () => {
    entered.resolve(); await release.promise; return { data: { id: 1200, state: 'closed' } };
  } });
  await Promise.race([entered.promise, stale.then(() => { throw Error('did not enter closure read'); })]);
  try {
    const result = await refreshGraphDependencyLinks('draft', { enabled: false, request: async () => ({ data: { id: 1201, state: 'open' } }) });
    assert.deepEqual(result?.changed, [1]);
  } finally { release.resolve(); }
  assert.deepEqual(await stale, []);
  assert.equal((await getEpicExecutionQueue('draft'))!.items[0].externalBlockers[0].id, 1201);
});


test('native closure without a REST id does not release a declared blocker sharing its reference', async () => {
  const { recheckExternalBlockers } = await import('../src/services/taskPlanning/planDependencyReadback.js');
  const ref = { repository: 'other/repo', number: 12, id: 1200 };
  const queue = await createEpicExecutionQueue({ draftId: 'draft', repository: REPO, issues: [1, 2], mode: 'graph',
    externalBlockers: new Map([[1, [ref]], [2, [{ ...ref, declared: true }]]]) }, deps);
  assert.deepEqual(await recheckExternalBlockers(queue, { database, request: async () => ({ data: { state: 'closed' } }) }), [1]);
  const items = (await getEpicExecutionQueue('draft'))!.items;
  assert.deepEqual(items[0].externalBlockers, []);
  assert.equal(items[1].externalBlockers[0].declared, true);
});

test('native closure evidence cannot bypass the declared blocker background authorization gate', async () => {
  const { recheckExternalBlockers } = await import('../src/services/taskPlanning/planDependencyReadback.js');
  const ref = { repository: 'disabled/repo', number: 12, id: 1200 };
  configuredRepos = [{ name: ref.repository, enabled: false }];
  const queue = await createEpicExecutionQueue({ draftId: 'draft', repository: REPO, issues: [1, 2], mode: 'graph',
    externalBlockers: new Map([[1, [ref]], [2, [{ ...ref, declared: true }]]]) }, deps);
  const looked: string[] = [];
  backgroundRequest = async (_route, args) => { looked.push(`${args.owner}/${args.repo}#${args.issue_number}`); return { data: { id: 1200, state: 'closed' } }; };
  assert.deepEqual(await recheckExternalBlockers(queue, { database }), [1]);
  assert.deepEqual(looked, ['disabled/repo#12'], 'native-only lookup is not reused as caller-authorized proof');
  assert.equal((await getEpicExecutionQueue('draft'))!.items[1].externalBlockers[0].declared, true);
});
