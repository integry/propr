import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { installSqliteRetry } from '../src/db/sqliteRetry.js';
import knex, { type Knex } from 'knex';
import { up } from '../src/db/migrations/20261203000000_add_issue_dispatch.js';
import { up as queues } from '../src/db/migrations/20261003000000_add_epic_execution_queues.js';
import { up as finalization } from '../src/db/migrations/20261003010000_add_epic_queue_finalization.js';
import { up as useEpic } from '../src/db/migrations/20261003020000_add_epic_queue_use_epic.js';
import { up as parallel } from '../src/db/migrations/20261003030000_add_epic_queue_parallel.js';
import { up as recovery } from '../src/db/migrations/20261003040000_add_epic_queue_recovery_intent.js';
import { up as issueStates } from '../src/db/migrations/20261112130000_add_epic_queue_issue_states.js';
import { up as graph } from '../src/db/migrations/20261112140000_add_epic_queue_graph.js';
import { up as blockedEvents } from '../src/db/migrations/20261113000000_add_epic_queue_blocked_events.js';

/**
 * The dispatch record of an issue and of its executions: the state transitions
 * behind findings F1-F6 of integry/propr#3862 (and the F7-F10 variants of
 * them), each as a table row, and two producers racing on separate connections.
 */
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'propr-dispatch-'));
const filename = path.join(root, 'dispatch.sqlite');
const open = () => installSqliteRetry(knex({ client: 'better-sqlite3', connection: { filename }, useNullAsDefault: true,
  pool: { min: 1, max: 1, afterCreate: (conn: { pragma(text: string): unknown }, done: (error: null, conn: unknown) => void) => {
    conn.pragma('journal_mode = WAL'); conn.pragma('busy_timeout = 5000'); done(null, conn);
  } } }), { maxAttempts: 200, maxTotalMs: 10_000, baseDelayMs: 1, maxDelayMs: 10 });
const database = open();
const other = open();
const log = { info() {}, warn() {}, error() {}, debug() {}, withCorrelation: () => log };
await mock.module('../src/db/connection.js', { namedExports: { db: database } });
await mock.module('../src/utils/logger.js', { defaultExport: log });
await mock.module('../src/utils/eventPublisher.js', { namedExports: { getEventPublisher: () => ({ publishActivity: async () => {} }) } });
await mock.module('../src/config/planIssueDefaults.js', { namedExports: { resolvePlanIssueDefaultSelection: async () => ({}) } });
await mock.module('../src/services/taskPlanningService.js', { namedExports: { checkAndUpdateDraftStatus: async () => {} } });
await mock.module('../src/auth/githubAuth.js', { namedExports: { getAuthenticatedOctokit: async () => { throw new Error('Unexpected GitHub call'); } } });
const { addDispatchJob, endIssueDispatch, enqueueIssueDispatch, readIssueDispatch, startIssueDispatch } = await import('../src/queue/issueDispatch.js');
const { claimIssueExecution, endIssueExecution, markIssueExecutionEnqueued, IssueDispatchSupersededError } = await import('../src/queue/issueExecutions.js');
const { admitIssueJob, completeIssueJob, recoverIssueDispatches, settleFailedIssueJob } = await import('../src/services/issueDispatchLifecycle.js');

await database.schema.createTable('task_drafts', table => {
  table.string('draft_id').primary(); table.boolean('paused').defaultTo(false); table.text('context_config');
});
await database.schema.createTable('plan_issues', table => {
  table.increments('id'); table.string('draft_id'); table.string('repository'); table.integer('issue_number'); table.integer('pr_number');
  table.string('status'); table.string('task_id'); table.timestamp('updated_at'); table.timestamp('created_at').defaultTo(database.fn.now());
});
await database.schema.createTable('tasks', table => { table.string('task_id').primary(); table.string('correlation_id'); });
for (const migrate of [queues, finalization, useEpic, parallel, recovery, issueStates, graph, blockedEvents, up]) await migrate(database);
after(async () => { await database.destroy(); await other.destroy(); await fs.rm(root, { recursive: true, force: true }); });

type Row = { dispatch_id: string; generation: number; state: string; job_id: string; enqueued_at: number | null; started_at: number | null };
interface FakeJob { id: string; data: Record<string, unknown>; state: string; failedReason?: string }

/** BullMQ as the dispatch uses it: an add under an ID it holds is ignored. */
class FakeQueue {
  jobs = new Map<string, FakeJob>();
  adds: string[] = [];
  beforeAdd?: () => Promise<void>;
  afterRead?: () => Promise<void>;
  add = async (_name: string, data: object, opts: { jobId?: string }) => {
    const hook = this.beforeAdd; this.beforeAdd = undefined;
    await hook?.();
    this.adds.push(opts.jobId!);
    if (!this.jobs.has(opts.jobId!)) this.jobs.set(opts.jobId!, { id: opts.jobId!, data: { ...data }, state: 'waiting' });
  };
  getJob = async (id: string) => {
    const job = this.jobs.get(id);
    const state = job?.state;
    const hook = this.afterRead; this.afterRead = undefined;
    await hook?.();
    return job && { id, data: job.data, failedReason: job.failedReason, getState: async () => state! };
  };
}

const REFUSAL = new Error('Worktree disk pressure: admission reserve unavailable; data retained');
const comments: string[] = [];
const octokit = { request: async (_route: string, params: Record<string, unknown>) => { comments.push(String(params.body)); return {}; } };
let queue = new FakeQueue();
let clock = 1_000_000;
const now = () => clock;

beforeEach(async () => {
  for (const table of ['epic_execution_queue_issues', 'epic_execution_queues', 'issue_dispatch', 'issue_dispatch_executions', 'plan_issues', 'task_drafts', 'tasks']) await database(table).delete();
  await database('task_drafts').insert([{ draft_id: 'old', context_config: '{}' }, { draft_id: 'draft', context_config: '{}' }]);
  queue = new FakeQueue(); comments.length = 0; clock = 1_000_000;
});

const deps = (db: Knex = database) => ({ queue: queue as never, database: db, now });
const trigger = (correlationId = 'corr', extra: object = {}, db: Knex = database) => enqueueIssueDispatch(
  { owner: 'Acme', repo: 'repo', issueNumber: 1, data: { repoOwner: 'Acme', repoName: 'repo', number: 1, triggeringLabel: 'AI', correlationId }, ...extra }, deps(db));
const row = async () => await readIssueDispatch(database, 'acme', 'repo', 1) as Row;
const job = (id: string) => { const found = queue.jobs.get(id); assert.ok(found, id); return found; };
const admit = (id: string) => admitIssueJob(job(id), { database, now });
/** As the worker runs a job to its end, with the queue's state after it. */
const complete = async (id: string) => { await completeIssueJob(job(id), { database, now }); queue.jobs.delete(id); };
const fail = async (id: string, error: Error) => {
  Object.assign(job(id), { state: 'failed', failedReason: error.message });
  return settleFailedIssueJob(job(id) as never, error, { database, now, octokit });
};
/** As the dispatcher adds a child for `target`. */
const child = async (parent: Row, target: string) => {
  const claimed = await claimIssueExecution({ dispatchId: parent.dispatch_id, generation: parent.generation, target, jobId: `child-${target}-${parent.dispatch_id}`, fenced: true, correlationId: 'corr' }, deps());
  if (claimed.add) {
    await queue.add('processGitHubIssue', { ...job(parent.job_id).data, isChildJob: true, issueExecutionJobId: claimed.jobId }, { jobId: claimed.jobId });
    await markIssueExecutionEnqueued(claimed.jobId, { database, now });
  }
  return claimed;
};
const plan = async (status = 'processing', draft_id = 'draft', extra: object = {}) =>
  (await database('plan_issues').insert({ draft_id, repository: 'Acme/repo', issue_number: 1, status, ...extra }))[0];
const status = async (id: number) => (await database('plan_issues').where({ id }).first()).status;
/** A started dispatcher with its children added. */
const dispatched = async (targets: string[]) => {
  await trigger();
  const parent = await row();
  assert.equal(await admit(parent.job_id), true);
  const children: string[] = [];
  for (const target of targets) children.push((await child(parent, target)).jobId);
  return { parent, children };
};

const transitions: Array<[string, () => Promise<void>]> = [
  ['F1: no row starts a dispatch, with a job ID of its own', async () => {
    const result = await trigger();
    assert.equal(result.outcome, 'enqueued');
    assert.match(result.jobId, /^issue-Acme-repo-1-[0-9a-f]{16}$/);
    assert.deepEqual([(await row()).state, (await row()).generation, queue.adds], ['queued', 1, [result.jobId]]);
  }],
  ['F1: a live dispatch answers "already queued", whatever the case of the repository', async () => {
    const first = await trigger();
    const second = await enqueueIssueDispatch({ owner: 'acme', repo: 'REPO', issueNumber: 1, data: { repoOwner: 'acme', repoName: 'REPO', number: 1 } }, deps());
    assert.deepEqual([second.outcome, second.jobId, queue.adds.length], ['already_queued', first.jobId, 1]);
  }],
  ...(['dispatched', 'failed', 'refused', 'abandoned'] as const).map(state => [`F1: after ${state}, a trigger starts a new dispatch beside the kept job`, async () => {
    const first = await trigger();
    Object.assign(job(first.jobId), { state: 'failed' });
    assert.equal(await endIssueDispatch(first.dispatchId!, state, null, { database, now }), true);
    const second = await trigger();
    assert.equal(second.outcome, 'enqueued');
    assert.notEqual(second.jobId, first.jobId);
    assert.equal(job(first.jobId).state, 'failed', 'the failed job is kept for inspection');
    assert.equal((await row()).generation, 2);
  }] as [string, () => Promise<void>]),
  ['F1: an add that fails loses nothing: the next trigger adds the dispatch\'s job, with its own data', async () => {
    queue.beforeAdd = async () => { throw new Error('ECONNRESET'); };
    await assert.rejects(trigger('first'), /ECONNRESET/);
    const second = await trigger('second');
    assert.equal(second.outcome, 'enqueued');
    assert.equal(job(second.jobId).data.correlationId, 'second', 'no stale request data keeps the new trigger from running');
    assert.equal((await row()).generation, 1);
  }],
  ['F1: an add that fails is also recovered without another trigger', async () => {
    queue.beforeAdd = async () => { throw new Error('ECONNRESET'); };
    await assert.rejects(trigger());
    assert.equal(await recoverIssueDispatches({ ...deps(), octokit }), 0, 'its producer may still be adding it');
    clock += 61_000;
    assert.equal(await recoverIssueDispatches({ ...deps(), octokit }), 1);
    assert.equal(queue.jobs.size, 1);
    assert.equal((await trigger()).outcome, 'already_queued');
  }],
  ['F1: a job that finished while a trigger read it does not swallow the trigger', async () => {
    const first = await trigger();
    queue.jobs.delete(first.jobId);
    assert.equal((await trigger()).outcome, 'enqueued');
  }],
  ['F1: a live job from before dispatch records keeps the issue', async () => {
    await queue.add('processGitHubIssue', {}, { jobId: 'issue-Acme-repo-1' });
    assert.deepEqual(await trigger(), { outcome: 'already_queued', jobId: 'issue-Acme-repo-1' });
    job('issue-Acme-repo-1').state = 'failed';
    assert.equal((await trigger()).outcome, 'enqueued', 'a retained failed one does not block it');
  }],
  ['F2: a second replacement of an ended dispatch keeps the first one\'s job', async () => {
    const first = await trigger();
    await fail(first.jobId, new Error('boom'));
    const [a, b] = [await trigger('a'), await trigger('b')];
    assert.deepEqual([a.outcome, b.outcome, b.jobId], ['enqueued', 'already_queued', a.jobId]);
    assert.equal(job(a.jobId).data.correlationId, 'a');
    assert.deepEqual([...queue.jobs.keys()], [first.jobId, a.jobId], 'nothing is deleted');
  }],
  ['F3: only the plan issue linked to the dispatch is released; finished historical ones are not', async () => {
    const historical = await plan('merged', 'old');
    const current = await plan();
    const { jobId } = await trigger();
    const outcome = await fail(jobId, REFUSAL);
    assert.equal(outcome.planIssueReleased, true);
    assert.deepEqual([await status(historical), await status(current)], ['merged', 'pending']);
  }],
  ...(['merged', 'closed', 'under_review', 'in_refinement'] as const).map(finished => [`F3: a linked plan issue that became ${finished} is not changed`, async () => {
    const id = await plan();
    const { jobId } = await trigger();
    await database('plan_issues').where({ id }).update({ status: finished });
    assert.equal((await fail(jobId, REFUSAL)).planIssueReleased, false);
    assert.equal(await status(id), finished);
  }] as [string, () => Promise<void>]),
  ['F3: a plan issue that moved to a newer dispatch is not changed by the older one\'s execution', async () => {
    const id = await plan();
    const { parent, children } = await dispatched(['a']);
    await complete(parent.job_id);
    await trigger('newer');
    assert.equal((await fail(children[0], REFUSAL)).planIssueReleased, false);
    assert.equal(await status(id), 'processing');
  }],
  ['F3: a plan issue another run\'s task took over is not changed', async () => {
    const id = await plan();
    const { jobId } = await trigger();
    await database('tasks').insert({ task_id: 'theirs', correlation_id: 'other' });
    await database('plan_issues').where({ id }).update({ task_id: 'theirs' });
    assert.equal((await fail(jobId, REFUSAL)).planIssueReleased, false);
    assert.equal(await status(id), 'processing');
  }],
  ['F3: the task of an earlier, ended run does not hold a retried plan issue', async () => {
    const id = await plan('processing', 'draft', { task_id: 'earlier' });
    await database('tasks').insert({ task_id: 'earlier', correlation_id: 'earlier' });
    const { jobId } = await trigger();
    assert.equal((await fail(jobId, REFUSAL)).planIssueReleased, true);
    assert.equal(await status(id), 'pending');
  }],
  ['F3: an ordinary failure changes no plan issue and comments nothing', async () => {
    const id = await plan();
    const { jobId } = await trigger();
    assert.deepEqual(await fail(jobId, new Error('boom')), { recorded: true, commented: false, planIssueReleased: false, queueBlocked: false });
    assert.deepEqual([await status(id), (await row()).state, comments.length], ['processing', 'failed', 0]);
  }],
  ['F4: without a recorded start, the report says nothing started', async () => {
    const { jobId } = await trigger();
    await fail(jobId, REFUSAL);
    assert.equal((await row()).started_at, null);
    assert.match(comments[0], /No attempt of this run started/);
  }],
  ['F4: a recorded start of an earlier attempt forbids that claim', async () => {
    const { jobId } = await trigger();
    await admit(jobId);
    await fail(jobId, REFUSAL);
    assert.equal((await row()).started_at, clock);
    assert.match(comments[0], /an earlier attempt of this run had already started/);
    assert.doesNotMatch(comments[0], /nothing was changed/);
  }],
  ['F4: a sibling execution\'s start counts for the run', async () => {
    const { parent, children: [a, b] } = await dispatched(['a', 'b']);
    await complete(parent.job_id);
    await admit(a);
    await fail(b, REFUSAL);
    assert.match(comments[0], /had already started/);
  }],
  ['F4: a refusal is reported once, however often it is settled', async () => {
    const { jobId } = await trigger();
    await fail(jobId, REFUSAL);
    assert.equal((await fail(jobId, REFUSAL)).recorded, false);
    assert.equal(comments.length, 1);
  }],
  ['F5: a producer that resumes after a takeover adds nothing', async () => {
    const stale = { ...await (async () => { queue.beforeAdd = async () => { throw new Error('paused'); }; await trigger('a').catch(() => {}); return row(); })() };
    await endIssueDispatch(stale.dispatch_id, 'abandoned', null, { database, now });
    const b = await trigger('b');
    assert.equal(await addDispatchJob(stale as never, deps()), false);
    assert.deepEqual([...queue.jobs.keys()], [b.jobId]);
  }],
  ['F5: a job added during its takeover never runs', async () => {
    let b!: Awaited<ReturnType<typeof trigger>>;
    queue.beforeAdd = async () => {
      await endIssueDispatch((await row()).dispatch_id, 'abandoned', null, { database, now });
      b = await trigger('b');
    };
    const a = await trigger('a');
    assert.equal(a.outcome, 'already_queued', 'the producer that lost does not report its own run');
    assert.deepEqual([await admit(a.jobId), await admit(b.jobId)], [false, true]);
    await complete(a.jobId);
    assert.equal((await row()).state, 'running', 'nor does its end settle the newer dispatch');
  }],
  ['F5: a dispatcher that was taken over adds no children', async () => {
    const { parent } = await dispatched([]);
    queue.jobs.delete(parent.job_id);
    assert.equal((await trigger('b')).outcome, 'enqueued');
    await assert.rejects(claimIssueExecution({ dispatchId: parent.dispatch_id, generation: parent.generation, target: 'a', jobId: 'late', fenced: true }, deps()), IssueDispatchSupersededError);
  }],
  ['F5: the generation is checked, not the ID alone', async () => {
    const { dispatchId } = await trigger();
    assert.equal(await startIssueDispatch(dispatchId!, 2, { database, now }), false);
  }],
  ['F5 (F10): absence read before the job was admitted does not take the dispatch over', async () => {
    const a = await trigger('a');
    const held = job(a.jobId);
    queue.jobs.delete(a.jobId);
    // The job is added and admitted after the queue answered that it is absent.
    queue.afterRead = async () => { queue.jobs.set(a.jobId, held); await admit(a.jobId); };
    const b = await trigger('b');
    assert.deepEqual([b.outcome, b.jobId, (await row()).state], ['already_queued', a.jobId, 'running']);
  }],
  ['F6: a refused execution of a completed dispatcher releases the plan issue', async () => {
    const id = await plan();
    const { parent, children: [a] } = await dispatched(['a']);
    await complete(parent.job_id);
    assert.equal((await fail(a, REFUSAL)).planIssueReleased, true);
    assert.equal(await status(id), 'pending');
  }],
  ['F6: an execution still in flight holds the plan issue; its ordinary failure then releases it', async () => {
    const id = await plan();
    const { parent, children: [a, b] } = await dispatched(['a', 'b']);
    await complete(parent.job_id);
    assert.equal((await fail(a, REFUSAL)).planIssueReleased, false);
    assert.equal(await status(id), 'processing');
    assert.equal((await fail(b, new Error('boom'))).planIssueReleased, true);
    assert.equal(await status(id), 'pending');
  }],
  ['F6: an execution that completed owns the plan issue\'s outcome', async () => {
    const id = await plan();
    const { parent, children: [a, b] } = await dispatched(['a', 'b']);
    await complete(parent.job_id);
    await complete(a);
    assert.equal((await fail(b, REFUSAL)).planIssueReleased, false);
    assert.equal(await status(id), 'processing');
  }],
  ['F6 (F7): a later dispatch keeps the earlier one\'s waiting execution, and its refusal releases the plan issue', async () => {
    const id = await plan();
    const { parent, children: [a] } = await dispatched(['a']);
    await complete(parent.job_id);
    await trigger('newer');
    const newer = await row();
    await admit(newer.job_id);
    assert.deepEqual(await child(newer, 'a'), { jobId: a, add: false }, 'kept, not added beside it');
    await complete(newer.job_id);
    assert.equal((await fail(a, REFUSAL)).planIssueReleased, true);
    assert.equal(await status(id), 'pending');
  }],
  ['F6: an execution the queue no longer holds is not kept', async () => {
    const { parent, children: [a] } = await dispatched(['a']);
    await complete(parent.job_id);
    queue.jobs.delete(a);
    await trigger('newer');
    const newer = await row();
    await admit(newer.job_id);
    const claimed = await child(newer, 'a');
    assert.deepEqual([claimed.add, claimed.jobId === a], [true, false]);
    queue.jobs.set(a, { id: a, data: { ...job(claimed.jobId).data, issueExecutionJobId: a }, state: 'waiting' });
    assert.equal(await admit(a), false, 'should its job appear after all, it does not run beside the new one');
  }],
  ['F6 (F8): a refused dispatcher does not release the plan issue while its execution can run', async () => {
    const id = await plan();
    const { parent, children: [a] } = await dispatched(['a']);
    assert.equal((await fail(parent.job_id, REFUSAL)).planIssueReleased, false);
    assert.equal(await status(id), 'processing');
    assert.equal((await fail(a, new Error('boom'))).planIssueReleased, true);
    assert.equal(await status(id), 'pending');
  }],
  ['F6 (F9): an execution refused before its dispatcher ends is settled when the dispatcher does', async () => {
    const id = await plan();
    const { parent, children: [a] } = await dispatched(['a']);
    assert.equal((await fail(a, REFUSAL)).planIssueReleased, false);
    await complete(parent.job_id);
    assert.equal(await status(id), 'pending');
  }],
  ['F6: an execution claimed but never added neither holds the plan issue nor runs later', async () => {
    const id = await plan();
    const { parent } = await dispatched([]);
    const claimed = await claimIssueExecution({ dispatchId: parent.dispatch_id, generation: parent.generation, target: 'a', jobId: 'never-added', fenced: true }, deps());
    assert.equal(claimed.add, true);
    assert.equal((await fail(parent.job_id, REFUSAL)).planIssueReleased, true);
    assert.equal(await status(id), 'pending');
    assert.equal(await admitIssueJob({ id: 'never-added', data: { isChildJob: true, issueDispatchId: parent.dispatch_id, issueExecutionJobId: 'never-added' } }, { database, now }), false);
  }],
  ['F6: a refused usage-limit retry of an execution releases the plan issue through it', async () => {
    const id = await plan();
    const { parent, children: [a] } = await dispatched(['a']);
    await complete(parent.job_id);
    await admit(a);
    const data = { ...job(a).data, isRetryFromRateLimit: true };
    await complete(a);
    queue.jobs.set('retry', { id: 'retry', data, state: 'waiting' });
    assert.equal(await admit('retry'), true);
    assert.equal((await fail('retry', REFUSAL)).planIssueReleased, true);
    assert.equal(await status(id), 'pending');
    assert.match(comments[0], /had already started/);
  }],
  ['F6: a refusal its worker did not live to record is recovered from the kept failed job, and reported', async () => {
    const id = await plan();
    const { parent, children: [a] } = await dispatched(['a']);
    await complete(parent.job_id);
    Object.assign(job(a), { state: 'failed', failedReason: REFUSAL.message });
    clock += 61_000;
    assert.equal(await recoverIssueDispatches({ ...deps(), octokit }), 1);
    assert.equal(await status(id), 'pending');
    assert.equal(comments.length, 1);
    assert.equal(await recoverIssueDispatches({ ...deps(), octokit }), 0);
  }],
  ['F6: a refused execution whose worker stopped before the release is released by the recovery', async () => {
    const id = await plan();
    const { parent, children: [a] } = await dispatched(['a']);
    await complete(parent.job_id);
    // The refusal is committed; the worker stops before it releases the plan issue.
    Object.assign(job(a), { state: 'failed', failedReason: REFUSAL.message });
    assert.equal(await endIssueExecution(a, 'refused', REFUSAL.message, { database, now }), true);
    assert.equal((await settleFailedIssueJob(job(a) as never, REFUSAL, { database, now, octokit })).planIssueReleased, false, 'the record is already ended');
    assert.equal(await status(id), 'processing');
    assert.equal(await recoverIssueDispatches({ ...deps(), octokit }), 1);
    assert.equal(await status(id), 'pending');
    assert.equal((await database('plan_issues').where({ id }).first()).issue_dispatch_id, null);
    assert.equal(await recoverIssueDispatches({ ...deps(), octokit }), 0, 'settled once');
  }],
  ['F6: a refused dispatcher whose release did not happen is released by the recovery', async () => {
    const id = await plan();
    const { parent } = await dispatched([]);
    assert.equal(await endIssueDispatch(parent.dispatch_id, 'refused', REFUSAL.message, { database, now }), true);
    assert.equal(await status(id), 'processing');
    assert.equal(await recoverIssueDispatches({ ...deps(), octokit }), 1);
    assert.equal(await status(id), 'pending');
  }],
  ['F6: the recovery leaves a refused dispatcher\'s plan issue while its execution can run', async () => {
    const id = await plan();
    const { parent, children: [a] } = await dispatched(['a']);
    assert.equal(await endIssueDispatch(parent.dispatch_id, 'refused', REFUSAL.message, { database, now }), true);
    assert.equal(await recoverIssueDispatches({ ...deps(), octokit }), 0);
    assert.equal(await status(id), 'processing');
    assert.equal((await fail(a, new Error('boom'))).planIssueReleased, true);
  }],
  ['a retried dispatcher adds its unfinished children again, and no finished one', async () => {
    const { parent, children: [a, b] } = await dispatched(['a', 'b']);
    await complete(a);
    assert.equal(await admit(parent.job_id), true, 'the same job\'s next attempt');
    assert.deepEqual([(await child(parent, 'a')).add, await child(parent, 'b')], [false, { jobId: b, add: false }]);
  }],
];
for (const [name, run] of transitions) test(name, run);

test('two producers on separate connections start one dispatch, round after round', async () => {
  for (let round = 1; round <= 25; round++) {
    const results = await Promise.all([trigger('a', {}, database), trigger('b', {}, other)]);
    assert.deepEqual(results.map(result => result.outcome).sort(), ['already_queued', 'enqueued'], `round ${round}`);
    assert.equal(results[0].jobId, results[1].jobId);
    assert.equal(queue.jobs.size, round, 'one job per round');
    assert.equal((await row()).generation, round);
    assert.equal(await admit(results[0].jobId), true);
    // Every other round ends with its job gone unrecorded, so both producers also race to take it over.
    if (round % 2) await fail(results[0].jobId, new Error('boom'));
    else Object.assign(job(results[0].jobId), { state: 'completed' });
  }
});
