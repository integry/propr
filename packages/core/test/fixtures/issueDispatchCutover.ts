import type { Knex } from 'knex';
import { up as issueRetryRequests } from '../../src/db/migrations/20261015080000_create_issue_retry_request_states.js';

/** Minimal pre-existing app schema needed by cutover-specific ledger fixtures. */
export async function addCutoverLegacyFixture(db: Knex, includeDispatchLinks = true) {
    await issueRetryRequests(db);
    await db.schema.createTable('tasks', t => {
        t.text('task_id').primary(); t.text('task_type'); t.text('repository'); t.integer('issue_number');
    });
    await db.schema.createTable('task_history', t => {
        t.increments('history_id'); t.text('task_id'); t.text('state');
    });
    await db.schema.createTable('plan_issues', t => {
        t.increments('id'); t.text('repository'); t.integer('issue_number'); t.text('status');
        t.text('draft_id'); t.text('task_id'); t.text('updated_at');
        if (includeDispatchLinks) t.text('issue_dispatch_id');
    });
    await db.schema.createTable('task_submissions', t => {
        t.text('id').primary(); t.text('repository'); t.integer('issue_number'); t.text('state'); t.text('dispatch_claim');
        t.text('task_id'); t.text('latest_task_id');
        if (includeDispatchLinks) t.text('issue_dispatch_id');
    });
}
