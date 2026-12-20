// Correlation stays out of task_history: the raw rows are also an MCP surface.
export async function up(knex) {
  await knex.schema.createTable('runner_reap_receipts', table => {
    table.text('reap_key').primary();
    table.integer('history_id').nullable().unique().references('history_id').inTable('task_history').onDelete('CASCADE');
    table.text('reaped_at').nullable();
    table.bigInteger('observed_at').nullable();
  });
  await knex.raw('CREATE INDEX runner_reap_pending ON runner_reap_receipts(observed_at DESC, reap_key) WHERE history_id IS NULL');
}

export async function down(knex) {
  await knex.schema.dropTable('runner_reap_receipts');
}
