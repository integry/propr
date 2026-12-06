import type { Knex } from 'knex';
import { up } from '../../src/db/migrations/20261206020000_issue_dispatch.js';

/** The plan and queue columns consulted when reserving a dispatch in these isolated fixtures. */
export async function issueDispatchSchema(database: Knex) {
  await database.schema.createTable('plan_issues', t => {
    t.increments('id'); t.text('repository'); t.integer('issue_number'); t.text('status'); t.text('draft_id');
  });
  await database.schema.createTable('epic_execution_queues', t => {
    t.text('execution_id'); t.text('draft_id'); t.text('repository'); t.text('status');
  });
  await database.schema.createTable('epic_execution_queue_issues', t => {
    t.text('execution_id'); t.text('draft_id'); t.integer('issue_number'); t.text('state'); t.integer('dispatched_at');
  });
  await up(database);
}
