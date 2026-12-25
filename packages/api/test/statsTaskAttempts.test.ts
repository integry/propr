import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { Knex } from 'knex';
import { createStatsRoutes } from '../routes/statsRoutes.js';
import {
  call, clearDashboardTestDatabase, createDashboardTestDatabase, daysAgo, minutesAgo, NOW, seedTask,
} from './dashboardTestHarness.js';

let db: Knex;
before(async () => { db = await createDashboardTestDatabase(); });
beforeEach(async () => clearDashboardTestDatabase(db));
after(async () => db.destroy());
const date = NOW.toISOString().slice(0, 10);
const event = (state: string, minutes: number, metadata?: Record<string, unknown>, reason?: string) =>
  ({ state, timestamp: minutesAgo(minutes), metadata, reason });
async function stats(period?: string) {
  const res = await call(createStatsRoutes({ db, now: () => NOW }).getTaskStats, period ? { period } : {});
  assert.equal(res.status, 200);
  return res.body;
}

test('a later unfinished retry cannot shorten a finished attempt; attempts, not Cartesian pairs, are averaged', async () => {
  await seedTask(db, { taskId: 'retry', states: [event('processing', 360), event('failed', 340), event('processing', 240)] });
  assert.deepEqual((await stats()).avgProcessingTime, [{ date, avgMinutes: 20 }]);
  await db('task_history').insert({ task_id: 'retry', state: 'completed', timestamp: minutesAgo(230) });
  // A separate 60-minute run gives each of the three runs a distinct share of the mean.
  await seedTask(db, { taskId: 'single', states: [event('claude_execution', 150), event('failed', 90)] });
  assert.deepEqual((await stats()).avgProcessingTime, [{ date, avgMinutes: 30 }]);
});

test('one first start survives phase changes and timeline notes; notes alone never start, finish or reopen work', async () => {
  await seedTask(db, { taskId: 'annotated', states: [
    event('processing', 60, { event: 'extensions.resolved' }),
    event('processing', 55, { event: 'pull_request.auto_assignment', previousState: 'processing' }),
    event('processing', 50, { previousState: 'pending' }),
    event('processing', 47), event('claude_execution', 43), event('post_processing', 40),
    event('completed', 39, { autoMergeDecision: {} }), event('failed', 38, { event: 'review.digest' }),
    event('completed', 30), event('completed', 29), event('claude_execution', 20, { agentWatchdog: {} }),
    event('claude_execution', 19, { syntheticRouting: {} }), event('processing', 17, { event: 'network.extensions' }),
  ] });
  // Its first transition's own metadata says this was a mid-run phase change,
  // not a start. Missing start evidence cannot supply a duration.
  await seedTask(db, { taskId: 'partial', states: [event('claude_execution', 18, { previousState: 'processing' }),
    event('failed', 17)] });
  const result = await stats('7d');
  assert.deepEqual(result.avgProcessingTime, [{ date, avgMinutes: 20 }]);
  assert.deepEqual(result.statusDistribution, [{ status: 'completed', count: 1 }, { status: 'failed', count: 1 }]);
});

test('real cancellation discards a run, while a requeue or legacy reschedule continues it', async () => {
  await seedTask(db, { taskId: 'stopped', states: [event('processing', 90),
    event('cancelled', 80, { terminalReason: 'cancelled_by_user', jobResultStatus: 'requeued' }),
    event('completed', 70), event('processing', 60), event('failed', 50)] });
  await seedTask(db, { taskId: 'handoff', states: [event('processing', 60),
    event('cancelled', 56, { jobResultStatus: 'requeued' }), event('processing', 50),
    event('cancelled', 48, {}, 'Task job rescheduled: waiting for runner'), event('processing', 45), event('completed', 30)] });
  assert.deepEqual((await stats()).avgProcessingTime, [{ date, avgMinutes: 20 }]); // (10 + 30) / 2
});

test('equal timestamps use history id for status and attempt order, including a real zero-duration retry', async () => {
  await seedTask(db, { taskId: 'tied', states: [event('processing', 60), event('failed', 40),
    event('processing', 40), event('completed', 40), event('completed', 40)] });
  await seedTask(db, { taskId: 'no-start', states: [event('failed', 60), event('processing', 55)] });
  const result = await stats();
  assert.deepEqual(result.avgProcessingTime, [{ date, avgMinutes: 10 }]);
  assert.deepEqual(result.statusDistribution, [{ status: 'completed', count: 1 }, { status: 'processing', count: 1 }]);
});

test('clock rollback cannot move a finish to another run or substitute a later start', async () => {
  await seedTask(db, { taskId: 'clock-rollback', states: [
    event('processing', 100), event('failed', 110),
    event('processing', 90), event('processing', 95), event('completed', 80),
  ] });
  // The failed attempt's end predates its start; discard that duration
  // without leaving it open. The retry's first start is 10:30, not 10:25.
  assert.deepEqual((await stats()).avgProcessingTime, [{ date, avgMinutes: 10 }]);
});

test('only finished attempts contribute, bucketed and windowed by task creation rather than finish date', async () => {
  await seedTask(db, { taskId: 'old', createdAt: daysAgo(40), states: [event('processing', 100), event('completed', 40)] });
  await seedTask(db, { taskId: 'yesterday', createdAt: daysAgo(2), states: [event('processing', 40), event('completed', 10)] });
  await seedTask(db, { taskId: 'unfinished', states: [event('processing', 45)] });
  const yesterday = { date: daysAgo(2).slice(0, 10), avgMinutes: 30 };
  assert.deepEqual((await stats('24h')).avgProcessingTime, []);
  assert.deepEqual((await stats()).avgProcessingTime, [yesterday]);
  assert.deepEqual((await stats('all')).avgProcessingTime, [{ date: daysAgo(40).slice(0, 10), avgMinutes: 60 }, yesterday]);
  assert.deepEqual((await stats()).statusDistribution, [{ status: 'completed', count: 2 }, { status: 'processing', count: 1 }]);
});
