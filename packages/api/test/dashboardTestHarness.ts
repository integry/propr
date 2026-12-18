import type { Request, Response as ExpressResponse } from 'express';
import knex, { type Knex } from 'knex';
import type { RedisClientType } from 'redis';
import { createDashboardRoutes } from '../routes/dashboardRoutes.js';
import type { LiveDetailsSnapshot } from '../routes/dashboardLiveActivity.js';
import { up as createGoalBlockers } from '../../core/src/db/migrations/20261003050000_create_goal_blockers.js';
import type { RepositoryScopeResolver } from '../repositoryScope.js';
import { unscopedRepositoryResolver } from './repositoryScopeTestHelpers.js';

export const NOW = new Date('2026-09-23T12:00:00.000Z');
export const minutesAgo = (minutes: number): string => new Date(NOW.getTime() - minutes * 60_000).toISOString();
export const daysAgo = (days: number): string => new Date(NOW.getTime() - days * 24 * 60 * 60_000).toISOString();

/** An in-memory database shaped like the tables the dashboard and stats routes read. */
export async function createDashboardTestDatabase(): Promise<Knex> {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await database.schema.createTable('goals', table => {
    table.string('goal_id').primary();
    table.string('owner_id');
    table.string('repository');
    table.string('current_task_id');
    table.string('title');
    table.text('objective');
    table.string('desired_state');
    table.string('result_state');
    table.string('agent_type');
    table.timestamp('pause_confirmed_at');
    table.boolean('resume_requested');
    table.integer('run_generation');
    table.string('run_claim');
    table.string('session_id');
    table.timestamp('created_at');
    table.timestamp('updated_at');
  });
  await createGoalBlockers(database);
  await database.schema.createTable('tasks', table => {
    table.string('task_id').primary();
    table.string('repository').notNullable();
    table.integer('issue_number');
    table.integer('pr_number');
    table.string('task_type');
    table.string('model_name');
    table.timestamp('created_at');
    table.text('initial_job_data');
    table.text('final_result');
  });
  await database.schema.createTable('task_history', table => {
    table.increments('history_id').primary();
    table.string('task_id').notNullable();
    table.string('state').notNullable();
    table.timestamp('timestamp').notNullable();
    table.text('reason');
    table.text('metadata');
  });
  await database.schema.createTable('plan_issues', table => {
    table.increments('id').primary();
    table.string('draft_id');
    table.string('repository').notNullable();
    table.integer('issue_number').notNullable();
    table.integer('pr_number');
    table.string('status').notNullable();
    table.string('task_id');
    table.timestamp('created_at');
    table.timestamp('updated_at');
  });
  await database.schema.createTable('llm_executions', table => {
    table.increments('execution_id').primary();
    table.string('task_id');
    table.timestamp('start_time');
    table.decimal('cost_usd', 10, 6);
    // Nullable here, unlike the real schema, so seeds that omit an outcome stay terse.
    table.boolean('success');
    table.text('analysis_report');
    table.string('model_name');
  });
  // Inbox state, shaped like the real notification schema. The dashboard must
  // never read either table: attention is derived from work state alone.
  await database.schema.createTable('notification_events', table => {
    table.string('event_id').primary();
    table.string('deduplication_key').notNullable();
    table.string('kind').notNullable();
    table.text('target_json').notNullable();
    table.string('title').notNullable();
    table.text('body').notNullable();
    table.timestamp('occurred_at');
  });
  await database.schema.createTable('notification_user_states', table => {
    table.increments('id').primary();
    table.string('event_id').notNullable();
    table.string('user_id').notNullable();
    table.timestamp('read_at');
    table.timestamp('dismissed_at');
  });
  return database;
}

export async function clearDashboardTestDatabase(database: Knex): Promise<void> {
  await database('goals').del();
  await database('task_history').del();
  await database('tasks').del();
  await database('plan_issues').del();
  await database('llm_executions').del();
  await database('notification_user_states').del();
  await database('notification_events').del();
}

export interface TaskSeed {
  taskId: string;
  repository?: string;
  issueNumber?: number | null;
  prNumber?: number | null;
  taskType?: string;
  title?: string;
  createdAt?: string;
  states: Array<{
    state: string;
    timestamp: string;
    reason?: string;
    metadata?: Record<string, unknown> | string;
  }>;
}

export async function seedTask(database: Knex, seed: TaskSeed): Promise<void> {
  const repository = seed.repository ?? 'integry/propr';
  await database('tasks').insert({
    task_id: seed.taskId,
    repository,
    issue_number: seed.issueNumber === undefined ? 1 : seed.issueNumber,
    pr_number: seed.prNumber ?? null,
    task_type: seed.taskType ?? 'issue',
    model_name: 'claude-opus-5',
    created_at: seed.createdAt ?? seed.states[0].timestamp,
    initial_job_data: JSON.stringify({ title: seed.title ?? `Task ${seed.taskId}` }),
    final_result: null,
  });
  await database('task_history').insert(seed.states.map(entry => ({
    task_id: seed.taskId,
    state: entry.state,
    timestamp: entry.timestamp,
    reason: entry.reason ?? null,
    metadata: typeof entry.metadata === 'string'
      ? entry.metadata
      : JSON.stringify(entry.metadata ?? {}),
  })));
}

export interface QueueStub {
  paused?: boolean;
  activeCount?: number;
  workers?: number;
  /** Concurrency each live worker publishes; null models a worker that publishes none. */
  capacityPerWorker?: number | null;
}

/** Dashboard routes over the test database, with a stubbed queue and worker fleet. */
export function createTestDashboardRoutes(
  database: Knex,
  queue: QueueStub = {},
  liveDetails?: (taskId: string) => Promise<LiveDetailsSnapshot | null>,
  repositoryScope: RepositoryScopeResolver = unscopedRepositoryResolver,
): ReturnType<typeof createDashboardRoutes> {
  const workerIds = Array.from({ length: queue.workers ?? 1 }, (_, index) => `worker:${index}`);
  const capacityPerWorker = queue.capacityPerWorker === undefined ? 1 : queue.capacityPerWorker;
  const redisClient = {
    sMembers: async () => workerIds,
    hGetAll: async () => (capacityPerWorker === null
      ? {}
      : Object.fromEntries(workerIds.map(id => [id, String(capacityPerWorker)]))),
  } as unknown as RedisClientType;
  return createDashboardRoutes({
    repositoryScope,
    db: database,
    narrativeAvailable: true,
    redisClient,
    taskQueue: {
      isPaused: async () => queue.paused ?? false,
      getActiveCount: async () => queue.activeCount ?? 0,
    } as never,
    liveDetails: liveDetails ?? (async () => null),
    now: () => NOW,
  });
}

function jsonResponse(): {
  response: ExpressResponse;
  status: () => number;
  body: () => Record<string, never> & Record<string, unknown>;
} {
  let statusCode = 200;
  let payload: Record<string, unknown> = {};
  const response = {
    setHeader() { return response; },
    status(code: number) { statusCode = code; return response; },
    json(body: Record<string, unknown>) { payload = body; return response; },
  } as unknown as ExpressResponse;
  return { response, status: () => statusCode, body: () => payload as never };
}

const request = (query: Record<string, string> = {}): Request => ({ query } as unknown as Request);

export async function call(
  handler: (req: Request, res: ExpressResponse) => Promise<void>,
  query: Record<string, string> = {},
  ownerId?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const recorder = jsonResponse();
  const req = request(query);
  if (ownerId) req.user = { id: ownerId } as Request['user'];
  await handler(req, recorder.response);
  return { status: recorder.status(), body: recorder.body() };
}
