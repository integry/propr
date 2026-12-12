import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import type { Request, Response } from 'express';
import knex from 'knex';
import { up as migrateDispatch } from '../../core/src/db/migrations/20261211000000_create_issue_dispatch_ledger.js';
import { TaskFollowupResult, TaskFollowupRuns, TaskFollowupRunsQuery } from '../openapi/schemasFollowup.js';
import { createTaskFollowupRunRoutes } from '../routes/taskFollowupRunRoutes.js';

const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
after(() => database.destroy());

await database.schema.createTable('tasks', table => {
  table.text('task_id').primary();
  table.text('repository').notNullable();
  table.integer('issue_number').nullable();
  table.integer('pr_number').nullable();
  table.text('replay_job_data').nullable();
  table.text('job_id').nullable();
});
await database.schema.createTable('task_history', table => {
  table.increments('history_id');
  table.text('task_id').notNullable();
  table.text('state').notNullable();
});

await migrateDispatch(database);

const retry = (commentId: number, requesterId: string) => JSON.stringify({
  triggeringLabel: 'AI', dispatchId: 'legacy-matrix-job', retryCommentId: commentId, retryRequesterId: requesterId,
});
await database('tasks').insert([
  { task_id: 'failed-issue-run', repository: 'acme/widgets', issue_number: 32, replay_job_data: JSON.stringify({ triggeringLabel: 'AI' }) },
  // Not yet started: the worker records the retry's job data when the run begins.
  { task_id: 'queued-row', repository: 'acme/widgets', issue_number: 32, replay_job_data: null },
  { task_id: 'another-users-retry', repository: 'acme/widgets', issue_number: 32, replay_job_data: retry(501, 'user-2') },
  { task_id: 'other-issue-same-comment', repository: 'acme/widgets', issue_number: 33, replay_job_data: retry(500, 'user-1') },
  { task_id: 'other-repository-same-comment', repository: 'acme/gadgets', issue_number: 32, replay_job_data: retry(500, 'user-1') },
  { task_id: 'earlier-request', repository: 'acme/widgets', issue_number: 32, replay_job_data: retry(499, 'user-1') },
  { task_id: 'pr-only-task', repository: 'acme/widgets', issue_number: null, pr_number: 7, replay_job_data: null },
]);
await database('task_history').insert([
  { task_id: 'failed-issue-run', state: 'processing' },
  { task_id: 'failed-issue-run', state: 'failed' },
]);

async function read(taskId: string, query: Record<string, unknown>, userId: string | null = 'user-1') {
  let status = 200;
  let json: Record<string, unknown> = {};
  const res = {
    status(code: number) { status = code; return res; },
    json(value: Record<string, unknown>) { json = value; return res; },
  } as unknown as Response;
  const req = { params: { taskId }, query, user: userId ? { id: userId } : undefined } as unknown as Request;
  await createTaskFollowupRunRoutes({ db: database }).getFollowupRuns(req, res);
  return { status, json };
}

test('a follow-up whose run has not started yet reports no run, rather than another run of the issue', async () => {
  assert.deepEqual(await read('failed-issue-run', { commentId: '500' }), {
    status: 200, json: { sourceTaskId: 'failed-issue-run', commentId: 500, runs: [] },
  });
});

test('once the run starts, it is the run the request carried, for its requester only, and the failed run is unchanged', async () => {
  await database('tasks').insert({ task_id: 'fresh-run', repository: 'acme/widgets', issue_number: 32, replay_job_data: retry(500, 'user-1') });
  await database('task_history').insert({ task_id: 'fresh-run', state: 'processing' });
  assert.deepEqual((await read('failed-issue-run', { commentId: '500' })).json.runs, [{ taskId: 'fresh-run', status: 'processing' }]);

  await database('task_history').insert({ task_id: 'fresh-run', state: 'completed' });
  assert.deepEqual((await read('failed-issue-run', { commentId: '500' })).json.runs, [{ taskId: 'fresh-run', status: 'completed' }]);
  const original = await database('task_history').where({ task_id: 'failed-issue-run' }).orderBy('history_id', 'desc').first('state');
  assert.equal(original.state, 'failed');

  // Another user reading the same comment's runs finds nothing of the requester's.
  assert.deepEqual((await read('failed-issue-run', { commentId: '500' }, 'user-2')).json.runs, []);
  // And the requester never adopts another user's retry of the same issue.
  assert.deepEqual((await read('failed-issue-run', { commentId: '501' })).json.runs, []);
});

test('a run that has started but recorded no state yet reads as queued', async () => {
  await database('tasks').insert({ task_id: 'just-admitted', repository: 'acme/widgets', issue_number: 32, replay_job_data: retry(502, 'user-1') });
  assert.deepEqual((await read('failed-issue-run', { commentId: '502' })).json.runs, [{ taskId: 'just-admitted', status: 'queued' }]);
});

test('a task without an issue has no issue retry to report', async () => {
  assert.deepEqual((await read('pr-only-task', { commentId: '500' })).json.runs, []);
});

test('refuses unauthenticated reads, unknown tasks and malformed comment IDs', async () => {
  assert.equal((await read('failed-issue-run', { commentId: '500' }, null)).status, 401);
  assert.equal((await read('missing-task', { commentId: '500' })).status, 404);
  for (const commentId of [undefined, '', '0', '-1', '12abc', '1.5', ['500', '501'], '99999999999999999']) {
    assert.equal((await read('failed-issue-run', { commentId })).status, 400, String(commentId));
  }
});

async function durableAttempt(request: { kind: string; sourceTask: string }, {
  repoName = 'widgets', userId = 'user-1', number = 32, settledAt = null as number | null,
} = {}) {
  const id = randomUUID();
  await database('issue_dispatch_attempts').insert({ id, issue: 'github/issue/432', generation: await database('issue_dispatch_attempts').count('id as count').first().then(row => Number(row?.count) + 1),
    request_key: id, intent: JSON.stringify({ request, occurrence: { repository: `acme/${repoName}`, issueNumber: number } }), settled_at: settledAt });
  await database('issue_dispatch_jobs').insert({ id: `${id}-parent`, dispatch_id: id, execution_key: 'parent', kind: 'parent',
    payload: JSON.stringify({ repoOwner: 'Acme', repoName, number, userId, retryRequesterId: userId, durableFollowup: { body: 'private instructions' } }), state: 'pending' });
  return id;
}

test('the exact accepted dispatch reports publication and its own children across later attempts, without exposing message contents', async () => {
  const sourceTask = 'failed-issue-run';
  const dispatchId = await durableAttempt({ kind: 'followup', sourceTask });
  const result = () => read(sourceTask, { dispatchId });
  assert.deepEqual(await result(), { status: 200, json: { sourceTaskId: sourceTask, dispatchId, posted: false, settled: false, runs: [] } });
  await database('issue_dispatch_jobs').where({ dispatch_id: dispatchId, kind: 'parent' }).update({
    runtime_payload: JSON.stringify({ retryCommentId: 555, durableFollowup: { body: 'private instructions' } }), state: 'completed',
  });
  const later = await durableAttempt({ kind: 'followup', sourceTask });
  const tasks = [
    { id: 'durable-child', dispatch: dispatchId, repository: 'acme/widgets', issue: 32 },
    { id: 'later-durable-child', dispatch: later, repository: 'acme/widgets', issue: 32 },
    { id: 'linked-but-wrong-repo', dispatch: dispatchId, repository: 'acme/gadgets', issue: 32 },
    { id: 'linked-but-wrong-issue', dispatch: dispatchId, repository: 'acme/widgets', issue: 33 },
    { id: 'reused-task-key', dispatch: dispatchId, repository: 'acme/widgets', issue: 32, wrongJob: 'an-unrelated-delivery' },
  ];
  for (const task of tasks) {
    const jobId = `${task.dispatch}-${task.id}`;
    await database('tasks').insert({ task_id: task.id, repository: task.repository, issue_number: task.issue, job_id: task.wrongJob ?? jobId });
    await database('issue_dispatch_jobs').insert({ id: jobId, dispatch_id: task.dispatch, execution_key: task.id,
      kind: 'execution', payload: '{}', task_key: task.id, state: 'running' });
  }
  // The worker saves both the posted comment and its dispatch ID for replay.
  // A comment lookup must not bypass the source task and job binding above.
  await database('tasks').where({ task_id: 'durable-child' }).update({
    replay_job_data: JSON.stringify({ retryCommentId: 555, retryRequesterId: 'user-1', durableDispatchId: dispatchId }),
  });
  assert.deepEqual((await read('earlier-request', { commentId: '555' })).json.runs, []);
  assert.deepEqual((await read(sourceTask, { commentId: '555' })).json.runs, []);
  await database('task_history').insert([{ task_id: 'durable-child', state: 'QUEUED' }, { task_id: 'durable-child', state: 'PROCESSING' }]);
  assert.deepEqual(await result(), { status: 200, json: { sourceTaskId: sourceTask, dispatchId, posted: true, settled: false,
    runs: [{ taskId: 'durable-child', status: 'processing' }] } });
  await database('issue_dispatch_attempts').where({ id: dispatchId }).update({ settled_at: 300 });
  const finished = await result();
  assert.equal(finished.json.settled, true);
  assert.ok(!JSON.stringify(finished.json).includes('private instructions'));
});

test('durable receipts do not authorize a different actor, source task, kind, repository or issue', async () => {
  const sourceTask = 'failed-issue-run';
  const dispatchId = await durableAttempt({ kind: 'followup', sourceTask });
  for (const [taskId, id, userId] of [
    [sourceTask, dispatchId, 'user-2'],
    ['earlier-request', dispatchId, 'user-1'], // same repository/issue is still not this source task
    [sourceTask, randomUUID(), 'user-1'],
    [sourceTask, await durableAttempt({ kind: 'plugin', sourceTask }), 'user-1'],
    [sourceTask, await durableAttempt({ kind: 'followup', sourceTask }, { repoName: 'gadgets' }), 'user-1'],
    [sourceTask, await durableAttempt({ kind: 'followup', sourceTask }, { number: 33 }), 'user-1'],
  ]) assert.deepEqual(await read(taskId, { dispatchId: id }, userId), { status: 404, json: { error: 'Follow-up receipt not found' } });
  assert.equal((await read(sourceTask, { dispatchId }, null)).status, 401);
  for (const query of [{ dispatchId: 'issue-xxx' }, { dispatchId: [dispatchId] }, { dispatchId, commentId: '500' }, { dispatchId, commentId: '' }]) {
    assert.equal((await read(sourceTask, query)).status, 400);
  }
});

test('a settled authorized receipt with no confirmed post or launched run reports that terminal outcome', async () => {
  const sourceTask = 'failed-issue-run';
  const dispatchId = await durableAttempt({ kind: 'followup', sourceTask }, { settledAt: 400 });
  assert.deepEqual(await read(sourceTask, { dispatchId }), {
    status: 200, json: { sourceTaskId: sourceTask, dispatchId, posted: false, settled: true, runs: [] },
  });
});

test('the published follow-up schemas and the lookup route only accept canonical lower-case UUIDv4 dispatch IDs', async () => {
  const valid = 'c60dbea2-1954-4aa3-8db6-bbcec3bab45e';
  for (const dispatchId of [
    valid, valid.toUpperCase(), valid.replace('-4aa3-', '-7aa3-'), valid.replace('-8db6-', '-cdb6-'),
    '00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff', 'not-an-id',
  ]) {
    const canonical = dispatchId === valid;
    for (const schema of [TaskFollowupRunsQuery, TaskFollowupResult, TaskFollowupRuns]) {
      assert.equal(schema.shape.dispatchId.safeParse(dispatchId).success, canonical, dispatchId);
    }
    // A valid but unowned ID gets a not-found response, not a validation error.
    assert.equal((await read('failed-issue-run', { dispatchId })).status, canonical ? 404 : 400, dispatchId);
  }
});
