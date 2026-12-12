// Existence of owner evidence also marks claims created by a worker that
// observes the launch boundary. NULL on old claims is not a no-launch receipt.
export async function up(knex) {
  await knex.schema.alterTable('issue_dispatch_jobs', table => {
    table.text('effects_owner').nullable();
    table.bigInteger('runtime_started_at').nullable();
    table.bigInteger('runtime_stopped_at').nullable();
    table.text('restart_attestation').nullable();
  });
  await knex.schema.createTable('issue_dispatch_restart_receipts', table => {
    table.text('job_id').notNullable().references('id').inTable('issue_dispatch_jobs');
    table.text('dispatch_id').notNullable().references('id').inTable('issue_dispatch_attempts');
    table.text('claim_fingerprint').notNullable();
    table.text('reference').notNullable();
    table.text('resolution').notNullable();
    table.bigInteger('recorded_at').notNullable();
    table.primary(['job_id', 'claim_fingerprint']);
  });
}

export async function down(knex) {
  await knex.schema.dropTable('issue_dispatch_restart_receipts');
  await knex.schema.alterTable('issue_dispatch_jobs', table => {
    table.dropColumns('effects_owner', 'runtime_started_at', 'runtime_stopped_at', 'restart_attestation');
  });
}
