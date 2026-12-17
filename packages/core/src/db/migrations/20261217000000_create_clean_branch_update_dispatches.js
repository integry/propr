/** Keep clean-sweep dispatch evidence even when the Redis tree proof is gone. */
export async function up(knex) {
  await knex.schema.createTable('clean_branch_update_dispatches', t => {
    t.string('attempt_id', 100).primary();
    t.string('repository', 255).notNullable();
    t.integer('pr_number').notNullable();
    t.string('parent_sha', 64).notNullable();
    t.string('base_sha', 64).notNullable();
    t.index(['repository', 'pr_number', 'parent_sha'], 'clean_branch_update_dispatch_scope');
  });
}

export async function down(knex) {
  await knex.schema.dropTable('clean_branch_update_dispatches');
}
