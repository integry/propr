/** Tie future credential refusals to the connection version the provider actually saw. */
export async function up(knex) {
  await knex.schema.alterTable('runner_provider_machines', table => table.text('last_error_credential').nullable());
}

export async function down(knex) {
  await knex.schema.alterTable('runner_provider_machines', table => table.dropColumn('last_error_credential'));
}
