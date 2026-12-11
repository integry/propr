import type { Knex } from 'knex';

/** Minimal pre-existing app schema needed by cutover-specific ledger fixtures. */
export async function addCutoverLegacyFixture(db: Knex, includeDispatchLinks = true) {
    await db.schema.createTable('tasks', t => {
        t.text('task_id').primary(); t.text('task_type'); t.text('repository'); t.integer('issue_number');
    });
    await db.schema.createTable('task_history', t => {
        t.increments('history_id'); t.text('task_id'); t.text('state');
    });
    await db.schema.createTable('plan_issues', t => {
        t.increments('id'); t.text('repository'); t.integer('issue_number'); t.text('status');
        if (includeDispatchLinks) t.text('issue_dispatch_id');
    });
    await db.schema.createTable('task_submissions', t => {
        t.text('id').primary(); t.text('repository'); t.integer('issue_number'); t.text('state'); t.text('dispatch_claim');
        t.text('task_id'); t.text('latest_task_id');
        if (includeDispatchLinks) t.text('issue_dispatch_id');
    });
}
