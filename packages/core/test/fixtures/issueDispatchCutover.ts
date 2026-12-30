import type { Knex } from 'knex';
import { up as issueRetryRequests } from '../../src/db/migrations/20261015080000_create_issue_retry_request_states.js';
import * as ledger from '../../src/db/migrations/20261211000000_create_issue_dispatch_ledger.js';
import * as occurrences from '../../src/db/migrations/20261211001000_link_issue_dispatch_occurrences.js';
import * as effects from '../../src/db/migrations/20261211002000_guard_issue_dispatch_effects.js';
import * as labels from '../../src/db/migrations/20261211003000_remember_projected_issue_labels.js';
import * as retries from '../../src/db/migrations/20261211004000_record_issue_dispatch_provider_retries.js';
import * as epicSettings from '../../src/db/migrations/20261211005000_store_epic_dispatch_settings.js';
import * as refreshes from '../../src/db/migrations/20261211006000_refresh_settled_dispatch_plans.js';
import * as restart from '../../src/db/migrations/20261211007000_record_issue_dispatch_restart_evidence.js';
import * as parkedPlans from '../../src/db/migrations/20261211008000_remember_parked_dispatch_plans.js';
import * as refusalReceipts from '../../src/db/migrations/20261211009000_attest_refusal_non_delivery.js';

/** Exercise the real chain, not a subset of tables that happens to be queried by today's inventory. */
export const dispatchMigrations = [
    ledger, occurrences, effects, labels, retries, epicSettings, refreshes, restart, parkedPlans, refusalReceipts,
];

/** Minimal pre-existing app schema needed by cutover-specific ledger fixtures. */
export async function addCutoverLegacyFixture(db: Knex) {
    await issueRetryRequests(db);
    await db.schema.createTable('system_configs', t => { t.text('key').primary(); t.text('value'); });
    await db.schema.createTable('epic_execution_queue_issues', t => { t.increments('id'); });
    await db.schema.createTable('tasks', t => {
        t.text('task_id').primary(); t.text('task_type'); t.text('repository'); t.integer('issue_number');
    });
    await db.schema.createTable('task_history', t => {
        t.increments('history_id'); t.text('task_id'); t.text('state');
    });
    await db.schema.createTable('plan_issues', t => {
        t.increments('id'); t.text('repository'); t.integer('issue_number'); t.text('status');
        t.text('draft_id'); t.text('task_id'); t.text('updated_at');
    });
    await db.schema.createTable('task_submissions', t => {
        t.text('id').primary(); t.text('repository'); t.integer('issue_number'); t.text('state'); t.text('dispatch_claim');
        t.text('task_id'); t.text('latest_task_id');
    });
}
