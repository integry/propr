import type { IssueJobData } from '../src/queue/taskQueue.types.js';
import { enqueueIssueDispatch, publishIssueDispatch, readIssueDispatch, publishDispatchChildren,
  reserveIssueDispatch, startIssueDispatch } from '../src/queue/issueDispatch.js';
import { up as blockedEvents } from '../src/db/migrations/20261113000000_add_epic_queue_blocked_events.js';
import { up as dispatch } from '../src/db/migrations/20261206020000_issue_dispatch.js';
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
import { up as externalBlockers } from '../src/db/migrations/20261206030000_add_epic_queue_external_blockers.js';

/**
 * An issue job whose wait for disk space ran out never reached its processor.
 * The refusal is reported on the issue, and the plan issue leaves `processing`
 * so the plan shows it; a queued issue is blocked on the reason and is not
 * dispatched again at once by the release of its status. Only a plan issue
 * that is not finished and is linked to this run (no task yet, or a task with
 * this job's correlation ID) is changed.
 */
const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
const starts: number[] = [];
const log = { info() {}, warn() {}, error() {}, debug() {}, withCorrelation: () => log };
const startIssue = async ({ issueNumber }: { issueNumber: number }) => { starts.push(issueNumber); };
await mock.module('../src/db/connection.js', { namedExports: { db: database } });
await mock.module('../src/utils/logger.js', { defaultExport: log });
await mock.module('../src/utils/eventPublisher.js', { namedExports: { getEventPublisher: () => ({ publishActivity: async () => {} }) } });
await mock.module('../src/config/planIssueDefaults.js', { namedExports: { resolvePlanIssueDefaultSelection: async () => ({}) } });
await mock.module('../src/services/taskPlanningService.js', { namedExports: { checkAndUpdateDraftStatus: async () => {} } });
await mock.module('../src/services/taskPlanning/epicIssueLabelHandoff.js', { namedExports: { releaseEpicIssueLabels: async () => {} } });
await mock.module('../src/auth/githubAuth.js', { namedExports: { getAuthenticatedOctokit: async () => {
  throw new Error('Unexpected GitHub call');
} } });
await mock.module('../src/webhook/planIssueTrigger.js', { namedExports: {
  labelPlanIssueForProcessing: startIssue,
  reconcileTerminalInProgressIssues: async (_repository: string, issues: unknown[]) => issues,
  finalizeEpicPlanIfComplete: async () => true,
} });
const { PlanIssueStatus: S, updatePlanIssue } = await import('../src/config/planIssueManager.js');
const { createEpicExecutionQueue, getEpicExecutionQueue, startEpicQueueHead, summarizeEpicQueue } = await import('../src/services/taskPlanning/epicExecutionQueue.js');
const { reportIssueDiskPressureRefusal, diskPressureRefusalCommentBody, refusalDetails } = await import('../src/services/issueDiskPressureRefusal.js');
const { diskPressureRefusedReason } = await import('../src/services/taskPlanning/epicQueueBlockedHead.js');

await database.schema.createTable('task_drafts', table => {
  table.string('draft_id').primary(); table.boolean('paused').defaultTo(false); table.text('context_config');
});
await database.schema.createTable('plan_issues', table => {
  table.increments('id'); table.string('draft_id'); table.string('repository'); table.integer('issue_number'); table.integer('pr_number');
  table.string('status'); table.string('task_id'); table.timestamp('updated_at'); table.timestamp('created_at').defaultTo(database.fn.now());
});
await database.schema.createTable('tasks', table => { table.string('task_id').primary(); table.string('correlation_id'); });
for (const migrate of [up, finalization, useEpic, parallel, recovery, issueStates, graph, externalBlockers, blockedEvents, dispatch]) await migrate(database);
after(async () => database.destroy());

const comments: Array<{ route: string; params: Record<string, unknown> }> = [];
const octokit = { request: async (route: string, params: Record<string, unknown>) => { comments.push({ route, params }); return {}; } };
const NOW = 10_000_000;
const deps = { startIssue, now: () => NOW - 60 * 60_000 };

beforeEach(async () => {
  for (const table of ['issue_dispatch', 'epic_execution_queue_issues', 'epic_execution_queues', 'plan_issues', 'task_drafts', 'tasks']) await database(table).delete();
  await database('task_drafts').insert({ draft_id: 'draft', context_config: '{}' });
  await database('plan_issues').insert([1, 2].map(issue_number => ({ draft_id: 'draft', repository: 'acme/repo', issue_number, status: 'pending' })));
  for (const n of [1, 2, 3, 9]) {
    const id = `attempt-${n}`;
    await database('issue_dispatch').insert({ issue: `acme/repo#${n}`, generation: 1, dispatch_id: id, state: 'queued', payload: '{}' });
    await database('plan_issues').where({ issue_number: n }).update({ dispatch_id: id });
  }
  starts.length = 0; comments.length = 0;
});

const JOB_TIMESTAMP = 1_764_300_000_000;
const refusedJob = (number: number) => ({ id: `issue-acme-repo-${number}`, timestamp: JOB_TIMESTAMP, data: {
  repoOwner: 'acme', repoName: 'repo', number, dispatchId: `attempt-${number}`, dispatchGeneration: 1, triggeringLabel: 'AI', correlationId: `corr-${number}`, diskPressureDeferrals: 6, diskPressureSince: NOW - 60 * 60_000,
} });
const planIssue = (number: number) => database('plan_issues').where({ issue_number: number }).first();

test('an exhausted refusal of a queued issue is reported on the issue and blocks the plan issue instead of leaving it processing', async () => {
  await createEpicExecutionQueue({ draftId: 'draft', repository: 'acme/repo', issues: [1, 2] }, deps);
  await startEpicQueueHead('draft', deps);
  assert.deepEqual(starts, [1]);
  await updatePlanIssue('draft', 1, { status: S.PROCESSING });

  const outcome = await reportIssueDiskPressureRefusal(refusedJob(1), { octokit, database, now: () => NOW });
  assert.deepEqual(outcome, { commented: true, planIssueReleased: true, queueBlocked: true });

  assert.equal(comments.length, 1);
  assert.equal(comments[0].route, 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments');
  assert.equal(comments[0].params.issue_number, 1);
  const body = String(comments[0].params.body);
  assert.match(body, /no free disk space/);
  assert.match(body, /waited about 60 minutes/);
  assert.match(body, /remove the `AI` label from this issue and add it again, or retry the issue from its plan/);
  assert.doesNotMatch(body, /redis-cli/);
  assert.match(body, /No attempt of this run started/);

  assert.equal((await planIssue(1)).status, 'pending', 'no longer reported as processing');
  const queue = (await getEpicExecutionQueue('draft'))!;
  const head = queue.items[0];
  assert.deepEqual([head.state, head.blockedKind, head.blockedReason], ['blocked', 'dispatch_failed', diskPressureRefusedReason(1)]);
  assert.equal(summarizeEpicQueue(queue)?.blockedReason, diskPressureRefusedReason(1));
  // The recovery sweep drives a pending head; the renewed claim holds it for the normal retry interval.
  await startEpicQueueHead('draft', { startIssue, now: () => NOW + 60_000 });
  assert.deepEqual(starts, [1], 'the refused issue is not dispatched again at once');
  assert.equal((await getEpicExecutionQueue('draft'))!.items[0].blockedReason, diskPressureRefusedReason(1));
  assert.equal(queue.items[1].state, 'pending', 'the chain does not move past the refused issue');
});

test('a plan issue another run\'s task owns is left alone; the issue still gets the report', async () => {
  await createEpicExecutionQueue({ draftId: 'draft', repository: 'acme/repo', issues: [2] }, deps);
  await database('tasks').insert({ task_id: 'task-2', correlation_id: 'corr-other-run' });
  await database('plan_issues').where({ issue_number: 2 }).update({ status: 'processing', task_id: 'task-2', dispatch_id: 'another-dispatch' });
  const outcome = await reportIssueDiskPressureRefusal(refusedJob(2), { octokit, database, now: () => NOW });
  assert.deepEqual(outcome, { commented: true, planIssueReleased: false, queueBlocked: false });
  assert.equal((await planIssue(2)).status, 'processing');
  assert.notEqual((await getEpicExecutionQueue('draft'))!.items[0].state, 'blocked', 'the other run\'s execution is not blocked');
  assert.equal(comments.length, 1);
});

for (const status of ['merged', 'closed', 'under_review', 'in_refinement'] as const) {
  test(`a plan issue that is ${status} is never reset by a refusal`, async () => {
    await createEpicExecutionQueue({ draftId: 'draft', repository: 'acme/repo', issues: [1] }, deps);
    await database('plan_issues').where({ issue_number: 1 }).update({ status, pr_number: 10 });
    const before = await planIssue(1);
    const outcome = await reportIssueDiskPressureRefusal(refusedJob(1), { octokit, database, now: () => NOW });
    assert.deepEqual(outcome, { commented: true, planIssueReleased: false, queueBlocked: false });
    assert.deepEqual(await planIssue(1), before, 'the finished plan issue is not touched at all');
    assert.equal((await getEpicExecutionQueue('draft'))!.items[0].blockedReason ?? null, null);
  });
}

test('the newest occurrence decides: a finished newest plan issue leaves an older processing one alone too', async () => {
  await database('task_drafts').insert({ draft_id: 'older', context_config: '{}' });
  await database('plan_issues').where({ issue_number: 4 }).delete();
  const [oldId] = await database('plan_issues').insert({ draft_id: 'older', repository: 'acme/repo', issue_number: 4, status: 'processing' });
  await database('plan_issues').insert({ draft_id: 'draft', repository: 'acme/repo', issue_number: 4, status: 'merged', pr_number: 40 });
  const outcome = await reportIssueDiskPressureRefusal(refusedJob(4), { octokit, database, now: () => NOW });
  assert.equal(outcome.planIssueReleased, false);
  assert.equal((await database('plan_issues').where({ id: oldId }).first()).status, 'processing', 'historical rows are never reset');
});

test('only the refused occurrence is released; the issue\'s completed occurrence in an older draft keeps its status', async () => {
  await database('task_drafts').insert({ draft_id: 'older', context_config: '{}' });
  await database('plan_issues').where({ issue_number: 3 }).delete();
  // The older draft's row first, so the lookup picks the newer draft's row.
  const [oldId] = await database('plan_issues').insert({ draft_id: 'older', repository: 'acme/repo', issue_number: 3, status: 'merged', pr_number: 30 });
  await database('plan_issues').insert({ draft_id: 'draft', repository: 'acme/repo', issue_number: 3, status: 'processing', dispatch_id: 'attempt-3' });
  const before = await database('plan_issues').where({ id: oldId }).first();

  const outcome = await reportIssueDiskPressureRefusal(refusedJob(3), { octokit, database, now: () => NOW });
  assert.equal(outcome.planIssueReleased, true);
  assert.deepEqual(await database('plan_issues').where({ issue_number: 3 }).orderBy('id').pluck('status'), ['merged', 'pending']);
  assert.deepEqual(await database('plan_issues').where({ id: oldId }).first(), before, 'the historical row is not touched at all');
});

test('an issue outside any plan gets the report without a plan retry hint', async () => {
  const outcome = await reportIssueDiskPressureRefusal({ ...refusedJob(9), data: { ...refusedJob(9).data, triggeringLabel: 'propr' } }, { octokit, database, now: () => NOW });
  assert.deepEqual(outcome, { commented: true, planIssueReleased: false, queueBlocked: false });
  assert.match(String(comments[0].params.body), /remove the `propr` label from this issue and add it again\.$/);
  const legacy = diskPressureRefusalCommentBody({ data: {} }, { inPlan: false });
  assert.doesNotMatch(legacy, /No attempt of this run started|nothing was changed|redis-cli/);
});

test('a failed comment is logged, never thrown', async () => {
  const failing = { request: async () => { throw new Error('GitHub unavailable'); } };
  const outcome = await reportIssueDiskPressureRefusal(refusedJob(9), { octokit: failing, database, now: () => NOW });
  assert.equal(outcome.commented, false);
});

test('the comment states what admission measured, from the final error or from the job', async () => {
  const details = 'filesystem /tmp/git-processor: free 6.2 GiB < required 7.0 GiB = reserve 2.0 GiB + 4 other claims × 1.0 GiB + this job 1.0 GiB';
  // Only the message survives the queue round-trip.
  const error = new Error(`Worktree disk pressure: admission reserve unavailable after waiting 60 minutes (7 refusals); data retained (${details})`);
  await reportIssueDiskPressureRefusal(refusedJob(9), { octokit, database, now: () => NOW, error });
  assert.ok(String(comments[0].params.body).includes(`Measured at the last refusal:\n\n\`\`\`\n${details}\n\`\`\``), String(comments[0].params.body));
  assert.equal(refusalDetails({ data: { diskPressureDetails: details } }), details);
  assert.equal(diskPressureRefusalCommentBody({ data: {} }, { inPlan: false }).includes('Measured'), false);
});

test('a refused retry of a job whose earlier attempt ran says the latest attempt was refused, and releases its own plan issue', async () => {
  // An earlier attempt of this run passed admission, recorded its task on the plan issue and failed; its retry was refused.
  await database('tasks').insert({ task_id: 'task-2', correlation_id: 'corr-2' });
  await database('plan_issues').where({ issue_number: 2 }).update({ status: 'processing', task_id: 'task-2' });
  await database('issue_dispatch').where({ dispatch_id: 'attempt-2' }).update({ started_at: NOW - 100 });
  const job = refusedJob(2);
  const outcome = await reportIssueDiskPressureRefusal(job, { octokit, database, now: () => NOW });
  assert.deepEqual(outcome, { commented: true, planIssueReleased: true, queueBlocked: false });
  const body = String(comments[0].params.body);
  assert.doesNotMatch(body, /could not start on this issue/);
  assert.doesNotMatch(body, /nothing was changed/i);
  assert.doesNotMatch(body, /no branch, commit or pull request was created/);
  assert.match(body, /stopped retrying this issue: the worker had no free disk space/);
  assert.match(body, /The latest attempt was refused because the disk .* is nearly full, after an earlier attempt of this run had already started\./);
  assert.match(body, /Work from the earlier attempt .* may remain\./);
  assert.match(body, /waited about 60 minutes/);
  assert.equal((await planIssue(2)).status, 'pending', 'the task of this run does not keep the plan issue processing');

  // Without an admitted attempt the job never started, and the comment says so.
  assert.match(diskPressureRefusalCommentBody(refusedJob(2), { inPlan: true, now: NOW, startedAt: null }), /No attempt of this run started, so nothing was changed: no branch, commit or pull request was created\./);
});

for (const status of ['processing', 'pending'] as const) {
  test(`a replacement run that takes over a ${status} plan issue while the refusal is reported keeps its status and its execution unblocked`, async () => {
    await createEpicExecutionQueue({ draftId: 'draft', repository: 'acme/repo', issues: [1, 2] }, deps);
    await startEpicQueueHead('draft', deps);
    await database('plan_issues').where({ issue_number: 1 }).update({ status });
    const before = (await getEpicExecutionQueue('draft'))!.items[0];
    // A replacement takes the plan reservation before the delayed refusal can write.
    const takeOver = async () => {
      await database('tasks').insert({ task_id: 'task-replacement', correlation_id: 'corr-replacement' });
      await database('plan_issues').where({ issue_number: 1 }).update({ status: 'processing', task_id: 'task-replacement', dispatch_id: 'new-attempt' });
    };
    const racing = new Proxy(database, {
      get(target, property, receiver) {
        if (property !== 'transaction') return Reflect.get(target, property, receiver);
        return async (...args: Parameters<typeof database.transaction>) => { await takeOver(); return target.transaction(...args); };
      },
    }) as typeof database;

    const outcome = await reportIssueDiskPressureRefusal(refusedJob(1), { octokit, database: racing, now: () => NOW });
    assert.deepEqual(outcome, { commented: true, planIssueReleased: false, queueBlocked: false });
    assert.deepEqual([(await planIssue(1)).status, (await planIssue(1)).task_id], ['processing', 'task-replacement']);
    const head = (await getEpicExecutionQueue('draft'))!.items[0];
    assert.deepEqual([head.state, head.blockedKind ?? null, head.blockedReason ?? null, head.dispatchedAt], [before.state, null, null, before.dispatchedAt],
      'the replacement\'s execution is neither blocked for the old refusal nor has its claim renewed');
    assert.equal(await database('epic_queue_blocked_events').count({ n: '*' }).first().then(row => Number(row?.n)), 0);
    assert.equal(comments.length, 1, 'the issue still gets the report');
  });
}

test('matrix and execution refusals release only their non-terminal reservation', async () => {
  for (const [isChildJob, status, owns, expected] of [
    [false, 'processing', true, true], [true, 'processing', true, true],
    [true, 'merged', true, false], [false, 'processing', false, false], [true, 'processing', false, false],
  ] as const) {
    await database('plan_issues').where({ issue_number: 1 }).update({ status, dispatch_id: owns ? 'attempt-1' : 'another-attempt' });
    const job = refusedJob(1);
    const outcome = await reportIssueDiskPressureRefusal({ ...job, id: isChildJob ? 'execution-child' : job.id,
      data: { ...job.data, ...{ isChildJob } } }, { database, octokit });
    assert.equal(outcome.planIssueReleased, expected);
    assert.equal((await planIssue(1)).status, expected ? 'pending' : status);
  }
});

test('dispatch transitions preserve the request, start evidence and generation across failures and child retries', async () => {
  const issue = { repoOwner: 'Owner', repoName: 'Repo', number: 42, userId: 'original' };
  const jobs = new Map<string, { data: IssueJobData; state: string }>();
  const queue = {
    async add(_name: string, data: IssueJobData, options: { jobId?: string }) {
      assert.ok(options.jobId);
      if (!jobs.has(options.jobId)) jobs.set(options.jobId, { data, state: 'waiting' });
    },
    async getJob(id: string) {
      const job = jobs.get(id);
      return job && { getState: async () => job.state };
    },
  };
  await database('task_drafts').insert(['current', 'historical'].map(draft_id => ({ draft_id, context_config: '{}' })));
  await database('plan_issues').insert(['current', 'historical'].map(draft_id => ({
    repository: 'Owner/Repo', issue_number: 42, draft_id, status: 'processing',
  })));
  const { row } = await reserveIssueDispatch(issue, undefined, database, 'current');
  const data = JSON.parse(row.payload);
  const child = row.dispatch_id + '-matrix-child';
  const trigger = () => enqueueIssueDispatch({ ...issue, userId: 'redelivery' }, queue, database);
  const transitions: Array<[string, () => Promise<unknown>, number, string, boolean]> = [
    ['reservation links only its own plan occurrence', async () => {
      const links = await database('plan_issues').where({ issue_number: 42 }).orderBy('id').pluck('dispatch_id');
      assert.deepEqual(links, [row.dispatch_id, null]);
    }, 1, 'pending', false],
    ['enqueue acknowledged by Redis but response lost', async () => {
      await assert.rejects(publishIssueDispatch(row, { add: async (...args) => {
        await queue.add(...args); throw Error('connection lost');
      } }, database));
    }, 1, 'pending', false],
    ['redelivery helps publish the original request', async () => {
      await trigger();
      assert.equal(jobs.size, 1);
      assert.equal(jobs.get(row.dispatch_id)?.data.userId, 'original');
    }, 1, 'queued', false],
    ['disk pressure delays the existing job', async () => {
      jobs.get(row.dispatch_id)!.state = 'delayed';
      assert.equal((await trigger()).created, false);
    }, 1, 'queued', false],
    ['admission writes a start fact before running', async () => {
      assert.equal(await startIssueDispatch(data, database), true);
      await publishDispatchChildren(data, [child], async () => {}, database);
    }, 1, 'queued', true],
    ['completed matrix still has a delayed execution child', async () => {
      jobs.get(row.dispatch_id)!.state = 'completed';
      jobs.set(child, { data, state: 'delayed' });
      assert.equal((await trigger()).created, false);
    }, 1, 'queued', true],
    ['final child refusal permits a fresh attempt and preserves evidence', async () => {
      const refused = await reportIssueDiskPressureRefusal({ id: child, data }, { octokit, database });
      assert.equal(refused.planIssueReleased, true);
      assert.match(String(comments.at(-1)?.params.body), /earlier attempt of this run had already started/);
      assert.deepEqual(await database('plan_issues').where({ issue_number: 42 }).orderBy('id').pluck('status'), ['pending', 'processing']);
      jobs.get(child)!.state = 'failed';
      assert.equal((await trigger()).created, true);
      assert.equal(jobs.get(child)?.state, 'failed');
    }, 2, 'queued', false],
    ['stale publication and admission after takeover', async () => {
      await publishIssueDispatch(row, { add: async () => assert.fail('superseded producer added a job') }, database);
      assert.equal(await startIssueDispatch(data, database), false);
      await assert.rejects(publishDispatchChildren(data, ['stale'], async () => assert.fail('superseded child publication'), database), /superseded/);
    }, 2, 'queued', false],
  ];
  for (const [description, transition, generation, state, started] of transitions) {
    await transition();
    const current = (await readIssueDispatch(issue, database))!;
    assert.deepEqual([current.generation, current.state, current.started_at !== null], [generation, state, started], description);
  }
});

