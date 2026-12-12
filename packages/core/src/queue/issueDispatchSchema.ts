import type { Knex } from 'knex';

// Check the actual dispatch schema, not the latest timestamp in a shared
// migration log. An empty inventory alone will not touch label admission,
// retry, restart or projection tables until after the protocol is live.
const REQUIRED = {
    issue_dispatch_mode: ['id', 'mode', 'changed_at'],
    issue_dispatch: ['issue', 'generation', 'dispatch_id'],
    issue_dispatch_attempts: ['id', 'issue', 'generation', 'request_key', 'intent', 'started_at', 'settled_at'],
    issue_dispatch_jobs: [
        'id', 'dispatch_id', 'execution_key', 'kind', 'payload', 'state', 'claim_token', 'run_key', 'published_at',
        'reason', 'handoff_from', 'not_before', 'hold_until', 'last_finished_claim', 'runtime_payload', 'task_key',
        'effects_started_at', 'provider_retry_error', 'effects_owner', 'runtime_started_at', 'runtime_stopped_at', 'restart_attestation',
    ],
    plan_issues: ['issue_dispatch_id'],
    task_submissions: ['issue_dispatch_id'],
    issue_dispatch_refusal_reports: [
        'dispatch_id', 'repository', 'issue_number', 'started_at', 'reason', 'measurement', 'delivered_at', 'send_claim', 'last_checked_at',
    ],
    issue_dispatch_label_receipts: ['issue', 'request_key', 'dispatch_id'],
    epic_execution_queue_issues: ['dispatch_settings'],
    issue_dispatch_plan_refreshes: ['dispatch_id', 'draft_id', 'checked_at'],
    issue_dispatch_restart_receipts: ['job_id', 'dispatch_id', 'claim_fingerprint', 'reference', 'resolution', 'recorded_at'],
    issue_dispatch_parked_plans: ['dispatch_id', 'plan_issue_id', 'draft_id', 'task_id', 'revision', 'reason'],
    issue_dispatch_refusal_receipts: ['dispatch_id', 'claim_fingerprint', 'reference', 'recorded_at'],
};

/** SQLite resolves every column when preparing a zero-row query. Run these
 * checks inside the inventory transaction without reading payloads or
 * requiring migrations unrelated to dispatch. */
export async function assertIssueDispatchSchema(database: Knex): Promise<void> {
    for (const [table, columns] of Object.entries(REQUIRED)) {
        await database(table).select(columns).limit(0);
    }
}
