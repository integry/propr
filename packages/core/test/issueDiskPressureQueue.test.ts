/**
 * Issue jobs refused by worktree admission for disk pressure, on a real Redis
 * server, through the real BullMQ worker that core's createWorker builds.
 * Admission is refused by an injected reserve larger than any disk (read per
 * job, so a test can lift it), not by filling one.
 * The suite is skipped when Redis is not reachable (set REDIS_HOST /
 * REDIS_PORT), unless PROPR_REQUIRE_REDIS_INTEGRATION=1. Its queue and job IDs
 * are namespaced by run, and every wait is bounded.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test, type TestContext } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'fs-extra';
import { Redis } from 'ioredis';
import type { Job, Worker } from 'bullmq';

const REDIS_HOST = process.env.REDIS_HOST ?? '127.0.0.1';
const REDIS_PORT = Number.parseInt(process.env.REDIS_PORT ?? '6379', 10);
const RUN_ID = `${process.pid}-${Date.now()}`;
const OWNER = `itest-disk-${RUN_ID}`;
const REFUSE = String(Number.MAX_SAFE_INTEGER);

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'propr-disk-pressure-'));
await fs.ensureDir(path.join(root, 'worktrees'));
Object.assign(process.env, {
  REDIS_HOST, REDIS_PORT: String(REDIS_PORT),
  GITHUB_ISSUE_QUEUE_NAME: `disk-itest-${RUN_ID}`,
  DB_FILENAME: path.join(root, 'propr.sqlite'), DATA_DIR: root,
  GIT_CLONES_BASE_PATH: path.join(root, 'clones'), GIT_WORKTREES_BASE_PATH: path.join(root, 'worktrees'),
  WORKTREE_ADMISSION_RESERVE_BYTES: REFUSE,
  WORKTREE_TASK_BUDGET_BYTES: '1',
  // The final refusal is reported on the issue; no GitHub access here.
  PROPR_DEMO_MODE: 'true',
});

const { closeConnection, db } = await import('../src/db/connection.js');
const { createWorker, getIssueQueue, shutdownQueue, GITHUB_ISSUE_QUEUE_NAME } = await import('../src/queue/taskQueue.js');
const { default: logger } = await import('../src/utils/logger.js');
const { enqueueIssueDispatch, readIssueDispatch } = await import('../src/queue/issueDispatch.js');

/** What the worker's refusal report logged (its recorded start among it), by job ID. */
const reports = new Map<string, Record<string, unknown>>();
const withCorrelation = logger.withCorrelation.bind(logger);
logger.withCorrelation = (...args: Parameters<typeof withCorrelation>) => {
  const child = withCorrelation(...args);
  const warn = child.warn.bind(child) as (...rest: unknown[]) => void;
  child.warn = ((obj: unknown, ...rest: unknown[]) => {
    if (typeof rest[0] === 'string' && rest[0].startsWith('Reported an issue job refused') && obj && typeof obj === 'object') {
      const entry = obj as Record<string, unknown>;
      reports.set(String(entry.jobId), entry);
    }
    warn(obj, ...rest);
  }) as typeof child.warn;
  return child;
};

let redis: Redis | null = null;
let worker: Worker | null = null;
const processed: string[] = [];
const failures: Array<{ id?: string; attemptsMade: number; finishedOn?: number; message: string; data?: Record<string, unknown> }> = [];
/** Job IDs whose processor throws an ordinary error. */
const failOtherwise = new Set<string>();
/** Prefix of the job ID whose processor throws once and then makes admission refuse the retry. */
let refuseFirstRunOf: string | null = null;

before(async () => {
  const client = new Redis({ host: REDIS_HOST, port: REDIS_PORT, connectTimeout: 250, lazyConnect: true, maxRetriesPerRequest: null, retryStrategy: () => null });
  client.on('error', () => {});
  try {
    await client.connect();
    await client.ping();
  } catch (error) {
    client.disconnect();
    if (process.env.PROPR_REQUIRE_REDIS_INTEGRATION === '1') {
      throw new Error(`Redis integration tests are required but Redis at ${REDIS_HOST}:${REDIS_PORT} is unreachable: ${(error as Error).message}`);
    }
    return;
  }
  redis = client;
  await db.migrate.latest({ directory: fileURLToPath(new URL('../src/db/migrations/', import.meta.url)) });
  worker = await createWorker(GITHUB_ISSUE_QUEUE_NAME, async job => {
    processed.push(String(job.id));
    if (refuseFirstRunOf && String(job.id).startsWith(refuseFirstRunOf)) {
      refuseFirstRunOf = null;
      process.env.WORKTREE_ADMISSION_RESERVE_BYTES = REFUSE;
      throw new Error('processor failed');
    }
    if (failOtherwise.delete(String(job.id))) throw new Error('processor failed');
    return { status: 'dispatched' };
  }, { concurrency: 1 });
  worker.on('failed', (job, error) => {
    if (!job) return;
    failures.push({ id: job.id, attemptsMade: job.attemptsMade, finishedOn: job.finishedOn, message: error.message, data: job.data });
  });
});

after(async () => {
  if (redis) {
    await worker?.close(true);
    const queue = await getIssueQueue();
    await queue.obliterate({ force: true }).catch(() => {});
    for (const entry of await redis.zrange('metrics:ai:log:v1', 0, -1)) if (entry.includes(OWNER)) await redis.zrem('metrics:ai:log:v1', entry);
    for (const entry of await redis.lrange('system:activity:log', 0, -1)) if (entry.includes(OWNER)) await redis.lrem('system:activity:log', 0, entry);
    await shutdownQueue();
    redis.disconnect();
  }
  await closeConnection();
  await fs.remove(root);
});

beforeEach(() => { process.env.WORKTREE_ADMISSION_RESERVE_BYTES = REFUSE; delete process.env.WORKTREE_DISK_PRESSURE_MAX_WAIT_MS; });
after(() => { delete process.env.WORKTREE_DISK_PRESSURE_MAX_WAIT_MS; });

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

function requireRedis(t: TestContext): boolean {
  if (!redis) t.skip('Redis is not available for integration testing');
  return Boolean(redis);
}

const jobId = (number: number) => `issue-${OWNER}-repo-${number}`;
// As the daemon and the plan route add an issue job.
const issueJob = (number: number, extra: Record<string, unknown> = {}) => ({ repoOwner: OWNER, repoName: 'repo', number, triggeringLabel: 'AI', correlationId: `corr-${number}`, ...extra });
const jobOptions = (number: number) => ({ jobId: jobId(number), attempts: 3, backoff: { type: 'exponential', delay: 200 }, removeOnComplete: true, removeOnFail: true });

async function jobState(id: string): Promise<{ state: string; job: Job | undefined }> {
  const job = await (await getIssueQueue()).getJob(id) as Job | undefined;
  return { state: job ? await job.getState() : 'absent', job };
}

test('an issue job whose admission is refused for disk pressure is deferred, not failed', async t => {
  if (!requireRedis(t)) return;
  const before = Date.now();
  await (await getIssueQueue()).add('processGitHubIssue', issueJob(41), jobOptions(41));
  const { job } = await until(() => jobState(jobId(41)), value => value.state === 'delayed' && value.job?.data.diskPressureDeferrals === 1, 'the deferral');
  assert.ok(job);
  assert.equal(job.attemptsMade, 0, 'the wait does not consume the attempt budget');
  assert.ok(job.data.diskPressureRetryAt >= before + 2 * 60_000, 'the retry is minutes away');
  assert.equal(job.data.diskPressureSince >= before, true);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(failures.filter(failure => failure.id === jobId(41)).length, 0, 'no failed attempt was recorded');
  assert.equal((await jobState(jobId(41))).state, 'delayed');
  assert.deepEqual(processed.filter(id => id === jobId(41)), [], 'admission refuses before the processor is entered');
});

/** As the daemon and the plan route enqueue an issue job. */
const trigger = async (number: number, extra: Record<string, unknown> = {}) => enqueueIssueDispatch(
  { owner: OWNER, repo: 'repo', issueNumber: number, data: issueJob(number, extra) }, { queue: await getIssueQueue() as never });
const dispatchState = async (number: number) => (await readIssueDispatch(db, OWNER, 'repo', number))?.state;
const EXHAUSTED = { diskPressureDeferrals: 6, diskPressureSince: Date.now() - 2 * 60 * 60_000 };

test('an issue job whose wait for disk space ran out fails for good, is kept as a failed job, and a relabel starts a new dispatch beside it', async t => {
  if (!requireRedis(t)) return;
  const first = await trigger(42, EXHAUSTED);
  assert.equal(first.outcome, 'enqueued');
  const failure = await until(async () => failures.find(entry => entry.id === first.jobId), Boolean, 'the final failure');
  assert.ok(failure);
  assert.equal(typeof failure.finishedOn, 'number', 'no BullMQ retry follows');
  assert.equal(failure.attemptsMade, 1);
  // The final refusal carries its measurement: path, free space, reserve, other claims and this job's size.
  assert.match(failure.message, /^Worktree disk pressure: admission reserve unavailable after waiting 120 minutes \(7 refusals\); data retained \(filesystem \S+: free [\d.]+ \w?i?B < required [\d.]+ \w?i?B = reserve [\d.]+ \w?i?B \+ 0 other claims \+ this job [\d.]+ \w?i?B\)$/);
  assert.ok(failure.message.includes(`(filesystem ${path.join(root, 'worktrees')}:`), 'the measured filesystem path is reported');
  const report = await until(async () => reports.get(first.jobId), Boolean, 'the refusal report');
  assert.equal(report?.started, false);
  assert.equal(await dispatchState(42), 'refused');
  const kept = await jobState(first.jobId);
  assert.equal(kept.state, 'failed', 'the refused job is kept as evidence under the producers\' own options');
  assert.ok(kept.job?.failedReason.startsWith('Worktree disk pressure:'));

  process.env.WORKTREE_ADMISSION_RESERVE_BYTES = '1';
  const relabel = await trigger(42);
  assert.equal(relabel.outcome, 'enqueued');
  assert.notEqual(relabel.jobId, first.jobId);
  await until(() => dispatchState(42), state => state === 'dispatched', 'the relabelled job to run');
  assert.deepEqual(processed.filter(id => [first.jobId, relabel.jobId].includes(id)), [relabel.jobId]);
  assert.equal((await jobState(first.jobId)).state, 'failed', 'still kept for inspection');
});

test('a trigger while the job waits for disk space keeps that job', async t => {
  if (!requireRedis(t)) return;
  const first = await trigger(44);
  await until(() => jobState(first.jobId), value => value.state === 'delayed', 'the deferral');
  assert.deepEqual(await trigger(44), { outcome: 'already_queued', jobId: first.jobId, dispatchId: first.dispatchId });
  assert.equal(await dispatchState(44), 'queued', 'a refused attempt did not start it');
  // Space returns: the same job runs.
  process.env.WORKTREE_ADMISSION_RESERVE_BYTES = '1';
  await (await jobState(first.jobId)).job!.promote();
  await until(() => dispatchState(44), state => state === 'dispatched', 'the deferred job to run');
  assert.deepEqual(processed.filter(id => id === first.jobId), [first.jobId]);
});

test('a job of a dispatch that was taken over completes without running', async t => {
  if (!requireRedis(t)) return;
  const first = await trigger(45);
  await until(() => jobState(first.jobId), value => value.state === 'delayed', 'the deferral');
  const held = await jobState(first.jobId);
  const data = held.job!.data;
  await held.job!.remove();
  process.env.WORKTREE_ADMISSION_RESERVE_BYTES = '1';
  const second = await trigger(45);
  assert.equal(second.outcome, 'enqueued', 'its job is gone, so the dispatch is taken over');
  // The first producer resumes and adds its job after all.
  await (await getIssueQueue()).add('processGitHubIssue', data, { ...jobOptions(45), jobId: first.jobId, removeOnComplete: false });
  const stale = await until(() => jobState(first.jobId), value => value.state === 'completed', 'the stale job');
  assert.equal(stale.job?.returnvalue.reason, 'dispatch_superseded');
  await until(() => dispatchState(45), state => state === 'dispatched', 'the current dispatch');
  assert.deepEqual(processed.filter(id => [first.jobId, second.jobId].includes(id)), [second.jobId]);
});

test('an issue job that fails for another reason keeps its own retention', async t => {
  if (!requireRedis(t)) return;
  process.env.WORKTREE_ADMISSION_RESERVE_BYTES = '1';
  failOtherwise.add(jobId(43));
  await (await getIssueQueue()).add('processGitHubIssue', issueJob(43), { ...jobOptions(43), attempts: 1, removeOnFail: false });
  await until(() => jobState(jobId(43)), value => value.state === 'failed', 'the failed attempt');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal((await jobState(jobId(43))).state, 'failed', 'its own retention applies');
});

test('a retry refused after an admitted attempt failed is reported from its recorded start', async t => {
  if (!requireRedis(t)) return;
  // Waiting disabled: the refused retries spend the remaining attempts and the job fails for good.
  process.env.WORKTREE_DISK_PRESSURE_MAX_WAIT_MS = '0';
  process.env.WORKTREE_ADMISSION_RESERVE_BYTES = '1';
  refuseFirstRunOf = `issue-${OWNER}-repo-47-`;
  const { jobId: id } = await trigger(47);
  const final = await until(async () => failures.find(entry => entry.id === id && entry.attemptsMade === 3), Boolean, 'the refused retries', 20_000);
  assert.ok(final);
  assert.deepEqual(processed.filter(entry => entry === id), [id], 'only the first attempt entered the processor');
  assert.match(final.message, /^Worktree disk pressure: admission reserve unavailable/);
  const report = await until(async () => reports.get(id), Boolean, 'the refusal report');
  assert.equal(report?.started, true, 'not reported as never started');
  assert.equal(await dispatchState(47), 'refused');
});
