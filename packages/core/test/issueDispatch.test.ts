import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import knex from 'knex';
import type { IssueJobData } from '../src/queue/taskQueue.types.js';
import { enqueueIssueDispatch, publishIssueDispatch, readIssueDispatch, reconcileIssueDispatch, commitDispatchPublication,
  recoverPendingIssueDispatches, reserveIssueDispatch, publishDispatchChildren } from '../src/queue/issueDispatch.js';
import { installSqliteRetry } from '../src/db/sqliteRetry.js';
import { issueDispatchSchema } from './helpers/issueDispatchSchema.js';

const issue = { repoOwner: 'Owner', repoName: 'Repo', number: 42, userId: 'original' };
class Queue {
  jobs = new Map<string, { data: IssueJobData; state: string }>();
  async add(_name: string, data: IssueJobData, options: { jobId?: string }) {
    assert.ok(options.jobId);
    if (!this.jobs.has(options.jobId)) this.jobs.set(options.jobId, { data, state: 'waiting' });
  }
  async getJob(id: string) {
    const job = this.jobs.get(id);
    return job && { getState: async () => job.state };
  }
}

test('two producers observing the same empty slot publish one job through separate SQLite connections', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'propr-dispatch-'));
  const config = { client: 'better-sqlite3', connection: { filename: path.join(directory, 'dispatch.sqlite') }, useNullAsDefault: true };
  const clients = [knex(config), knex(config)];
  t.after(async () => { await Promise.all(clients.map(c => c.destroy())); await rm(directory, { recursive: true }); });
  await issueDispatchSchema(clients[0]);
  for (const db of clients) { await db.raw('pragma busy_timeout = 0'); installSqliteRetry(db); }
  const snapshots = await Promise.all(clients.map(db => readIssueDispatch(issue, db)));
  const queue = new Queue();
  let acknowledgements = 0;
  const results = await Promise.all(clients.map(async (db, index) => {
    const result = await reserveIssueDispatch({ ...issue, userId: String(index) }, snapshots[index], db);
    if (result.publishable && await publishIssueDispatch(result.row, queue, db)) acknowledgements++;
    return result;
  }));
  assert.equal(queue.jobs.size, 1);
  assert.equal(acknowledgements, 1);
  assert.equal(results.filter(result => result.created).length, 1);
  assert.equal(results[0].row.dispatch_id, results[1].row.dispatch_id);
  assert.equal((await clients[0]('issue_dispatch').select()).length, 1);
});

test('outbox recovery publishes a crashed producer’s payload and ignores unpublished plan labels', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await issueDispatchSchema(db);
  const queue = new Queue();
  const first = await reserveIssueDispatch(issue, undefined, db);
  await reserveIssueDispatch({ ...issue, number: 43 }, undefined, db, 'preparing-plan');
  await recoverPendingIssueDispatches(async () => queue, db);
  assert.deepEqual([...queue.jobs.keys()], [first.row.dispatch_id]);
  assert.equal((await readIssueDispatch(issue, db))?.state, 'queued');
});

test('a concurrent child publication invalidates terminal observations even when its reply is lost', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await issueDispatchSchema(db);
  const queue = new Queue();
  const { row } = await enqueueIssueDispatch(issue, queue, db);
  const data = JSON.parse(row.payload);
  const child = row.dispatch_id + '-child';
  await publishDispatchChildren(data, [child], async () => {}, db);
  const snapshot = (await readIssueDispatch(issue, db))!;
  queue.jobs.get(row.dispatch_id)!.state = 'completed';
  const racing = { getJob: async (id: string) => {
    const seen = await queue.getJob(id);
    if (id === child) await assert.rejects(commitDispatchPublication(data, async () => {
      queue.jobs.set(child, { data, state: 'waiting' });
      throw Error('reply lost');
    }, db), /reply lost/);
    return seen;
  } };
  assert.equal((await reconcileIssueDispatch(snapshot, racing, db)).state, 'queued');
  assert.equal((await enqueueIssueDispatch(issue, queue, db)).created, false);
});

test('a late Redis acknowledgement cannot touch the successor or claim acceptance after takeover', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await issueDispatchSchema(db);
  const queue = new Queue();
  const { row } = await reserveIssueDispatch(issue, undefined, db);
  let arrived!: () => void;
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { arrived = resolve; });
  const held = new Promise<void>(resolve => { resume = resolve; });
  const late = publishIssueDispatch(row, { add: async (...args) => {
    await queue.add(...args);
    arrived();
    await held;
  } }, db);
  await waiting;
  try {
    await recoverPendingIssueDispatches(async () => queue, db);
    queue.jobs.get(row.dispatch_id)!.state = 'failed';
    const next = await enqueueIssueDispatch(issue, queue, db);
    assert.ok(next.created);
    resume();
    assert.equal(await late, false);
    assert.equal((await readIssueDispatch(issue, db))?.dispatch_id, next.row.dispatch_id);
    assert.equal(queue.jobs.get(row.dispatch_id)?.state, 'failed');
  } finally { resume(); await late; }
});
