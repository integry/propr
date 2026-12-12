export async function up(knex) {
  await knex.schema.alterTable('issue_dispatch_jobs', table => {
    table.text('provider_retry_error').nullable();
  });
}

export async function down(knex) {
  await knex.schema.alterTable('issue_dispatch_jobs', table => {
    table.dropColumn('provider_retry_error');
  });
}
