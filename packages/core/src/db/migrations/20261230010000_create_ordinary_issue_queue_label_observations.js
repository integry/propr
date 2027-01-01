/** Cache invalidation only: no dispatch or launch authority lives in this table. */
export async function up(knex) {
  await knex.schema.createTable('ordinary_issue_queue_label_observations', t => {
    t.text('repository').primary();
    t.bigInteger('revision').notNullable();
    t.text('fingerprints').notNullable();
  });
}

export async function down(knex) {
  await knex.schema.dropTable('ordinary_issue_queue_label_observations');
}
