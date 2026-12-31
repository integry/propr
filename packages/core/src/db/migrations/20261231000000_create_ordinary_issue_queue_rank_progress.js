/** Advisory rank observations only. A durable dispatch claim still requires live readiness and exact snapshot CAS. */
export async function up(knex) {
  await knex.schema.createTable('ordinary_issue_queue_rank_waves', t => {
    t.text('repository').primary();
    t.text('cohort').notNullable();
    t.text('wave_id').notNullable();
    t.bigInteger('last_activity').notNullable();
    t.bigInteger('revision').notNullable();
  });
  await knex.schema.createTable('ordinary_issue_queue_rank_progress', t => {
    t.text('repository').notNullable();
    t.text('dispatch_id').notNullable();
    t.text('wave_id').notNullable();
    t.text('issue').notNullable();
    t.integer('rank').nullable();
    t.bigInteger('held_until').nullable();
    t.bigInteger('observed_at').notNullable();
    t.primary(['repository', 'dispatch_id']);
    t.index(['repository', 'wave_id']);
  });
}

export async function down(knex) {
  await knex.schema.dropTable('ordinary_issue_queue_rank_progress');
  await knex.schema.dropTable('ordinary_issue_queue_rank_waves');
}
