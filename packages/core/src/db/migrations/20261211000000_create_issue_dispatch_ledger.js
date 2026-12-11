// SQLite owns admission; BullMQ is a delivery mechanism. Keep receipts after
// a slot advances, including after a queue retention policy removes the job.
export async function up(knex) {
  await knex.schema.createTable('issue_dispatch_mode', table => {
    table.integer('id').primary().checkIn([1]);
    table.text('mode').notNullable().checkIn(['legacy', 'transition', 'durable']);
    table.bigInteger('changed_at').notNullable();
  });
  await knex('issue_dispatch_mode').insert({ id: 1, mode: 'legacy', changed_at: Date.now() });
  await knex.schema.createTable('issue_dispatch_attempts', table => {
    table.text('id').primary();
    table.text('issue').notNullable();
    table.integer('generation').notNullable();
    table.text('request_key').notNullable();
    table.text('intent').notNullable();
    table.bigInteger('started_at').nullable();
    table.bigInteger('settled_at').nullable();
    table.unique(['issue', 'generation']);
    table.unique(['issue', 'request_key']);
  });
  await knex.schema.createTable('issue_dispatch', table => {
    table.text('issue').primary();
    table.integer('generation').notNullable();
    table.text('dispatch_id').nullable().references('id').inTable('issue_dispatch_attempts');
  });
  await knex.schema.createTable('issue_dispatch_jobs', table => {
    table.text('id').primary();
    table.text('dispatch_id').notNullable().references('id').inTable('issue_dispatch_attempts');
    table.text('execution_key').notNullable();
    table.text('kind').notNullable().checkIn(['parent', 'execution']);
    table.text('payload').notNullable();
    table.text('state').notNullable().checkIn(['pending', 'running', 'completed', 'failed', 'refused']);
    table.text('claim_token').nullable();
    table.text('run_key').nullable();
    table.bigInteger('published_at').nullable();
    table.text('reason').nullable();
    table.text('handoff_from').nullable().unique().references('id').inTable('issue_dispatch_jobs');
    table.bigInteger('not_before').nullable();
    table.bigInteger('hold_until').nullable();
    table.text('last_finished_claim').nullable();
    table.text('runtime_payload').nullable();
    table.text('task_key').nullable();
    table.unique(['dispatch_id', 'execution_key']);
    table.index(['dispatch_id', 'state']);
    table.index(['task_key']);
    table.index(['state', 'published_at']);
  });
}

export async function down(knex) {
  await knex.schema.dropTable('issue_dispatch_jobs');
  await knex.schema.dropTable('issue_dispatch');
  await knex.schema.dropTable('issue_dispatch_attempts');
  await knex.schema.dropTable('issue_dispatch_mode');
}
