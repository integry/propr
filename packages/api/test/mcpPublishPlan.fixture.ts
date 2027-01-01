import { fileURLToPath } from 'node:url';
import knex, { type Knex } from 'knex';
import { createToolCatalog, type ToolDeps } from '../mcp/tools.js';
import { McpOperations } from '../mcp/operations.js';
import type { McpPolicy, McpPrincipal } from '../mcp/policy.js';

export const repository = 'acme/repo';
export const userId = '123';
export const tasks = ['First', 'Second', 'Third'].map(title => ({ title, body: `${title} body`, implementation: `${title} implementation` }));

export async function setup(t: { after: (fn: () => Promise<void>) => void }, id: string, plan: unknown = tasks, filename = ':memory:'): Promise<Knex> {
  // A file-backed fixture otherwise fsyncs every migration transaction, which
  // alone can consume a timed test's budget on a busy disk. Skipping fsync is
  // safe here: the database is throwaway, and a killed process's committed
  // writes still reach the shared OS page cache.
  const pool = filename === ':memory:' ? undefined : {
    afterCreate: (connection: { pragma: (source: string) => unknown }, done: (error: Error | null, connection: unknown) => void) => {
      connection.pragma('synchronous = OFF');
      done(null, connection);
    },
  };
  const db = knex({ client: 'better-sqlite3', connection: { filename }, useNullAsDefault: true, pool });
  t.after(() => db.destroy());
  await db.migrate.latest({ directory: fileURLToPath(new URL('../../core/src/db/migrations/', import.meta.url)) });
  await db('task_drafts').insert({ draft_id: id, user_id: userId, repository, status: 'review', plan_json: JSON.stringify(plan) });
  return db;
}

export function tools(db: Knex, request: McpPrincipal['github']['request'], authorize: (principal: McpPrincipal, repository: string, write?: boolean) => Promise<void> = async () => {}) {
  const principal = { user: { id: userId }, grant: { id: 'grant-1' }, github: { request } } as unknown as McpPrincipal;
  const deps: ToolDeps = { db, policy: { repository: authorize } as unknown as McpPolicy,
    taskQueue: {} as never, redisClient: {} as never, runtimeBuildQueue: {} as never };
  const catalog = createToolCatalog(deps);
  const publish = catalog.find(tool => tool.name === 'publish_plan')!;
  const get = catalog.find(tool => tool.name === 'get_plan')!;
  const callPublish = (id: string, expectedRevision: number, operationId: string, resume = false) => publish.run({ principal, operationId,
    args: publish.schema.parse({ repository, planId: id, expectedRevision, resume, idempotencyKey: `publish-${operationId}` }) } as never);
  const callTrackedPublish = (id: string, expectedRevision: number, idempotencyKey: string, resume = false) => {
    const args = publish.schema.parse({ repository, planId: id, expectedRevision, resume, idempotencyKey });
    return new McpOperations(db).run(principal, { tool: publish.name, args, repository }, operationId =>
      publish.run({ principal, operationId, args } as never));
  };
  const callGet = (id: string) => get.run({ principal, args: get.schema.parse({ repository, planId: id }) } as never);
  return { callPublish, callTrackedPublish, callGet };
}
