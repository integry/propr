// Append-only attestations: never persist an installation token or a fingerprint of one.
export async function up(knex) {
  await knex.schema.createTable('run_github_token_scopes', table => {
    table.increments('id').primary();
    table.text('task_id').nullable().index();
    table.text('run_name').nullable();
    table.text('repository').notNullable();
    table.text('recorded_at').notNullable();
    table.text('scope').notNullable();
  });
}
export async function down(knex) { await knex.schema.dropTableIfExists('run_github_token_scopes'); }
