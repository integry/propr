// Intentionally empty on every installation. No entitlement or grant can be
// inferred from local settings. A separately verified authority must provision
// the single current binding before a hosted-only launch path can be enabled.
export async function up(knex) {
    await knex.raw(`CREATE TABLE hosted_execution_binding (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        account_id TEXT NOT NULL, tenant_id TEXT NOT NULL, instance_id TEXT NOT NULL,
        runtime_generation TEXT NOT NULL, scope_revision INTEGER NOT NULL CHECK (scope_revision > 0),
        starts_at INTEGER NOT NULL CHECK (starts_at >= 0), ends_at INTEGER NOT NULL CHECK (ends_at > starts_at),
        concurrent_limit INTEGER NOT NULL CHECK (concurrent_limit > 0),
        run_limit_seconds INTEGER NOT NULL CHECK (run_limit_seconds BETWEEN 1 AND 2147483647)
    ) STRICT`);
    // Receipts outlive binding revisions and process restarts. A FK to the
    // currently active revision would discard or strand unresolved old runs.
    await knex.raw(`CREATE TABLE hosted_execution_claims (
        execution_id TEXT PRIMARY KEY NOT NULL,
        account_id TEXT NOT NULL, tenant_id TEXT NOT NULL, instance_id TEXT NOT NULL,
        runtime_generation TEXT NOT NULL, scope_revision INTEGER NOT NULL CHECK (scope_revision > 0),
        run_id TEXT NOT NULL, reserved_seconds INTEGER NOT NULL CHECK (reserved_seconds BETWEEN 1 AND 2147483647),
        claimed_at INTEGER NOT NULL, deadline_at INTEGER NOT NULL CHECK (deadline_at > claimed_at),
        stop_receipt TEXT, stop_observed_at INTEGER,
        CHECK ((stop_receipt IS NULL) = (stop_observed_at IS NULL)),
        CHECK (stop_observed_at IS NULL OR stop_observed_at >= claimed_at),
        UNIQUE (account_id, tenant_id, run_id), UNIQUE (account_id, tenant_id, stop_receipt)
    ) STRICT`);
    await knex.raw('CREATE INDEX hosted_execution_outstanding ON hosted_execution_claims(deadline_at) WHERE stop_receipt IS NULL');
}

export async function down(knex) {
    // Never rewind a consumed execution identity or discard an unknown hold.
    if (await knex('hosted_execution_claims').first('execution_id') || await knex('hosted_execution_binding').first('singleton')) {
        throw new Error('Cannot remove a populated hosted execution fence');
    }
    await knex.schema.dropTable('hosted_execution_claims');
    await knex.schema.dropTable('hosted_execution_binding');
}
