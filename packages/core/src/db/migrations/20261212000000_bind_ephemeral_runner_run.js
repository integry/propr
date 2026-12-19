// A claim survives disconnection, removal, worker restarts and lease expiry.
export async function up(knex) {
  await knex.schema.alterTable('runners', table => {
    table.string('ephemeral_run_id', 63).nullable();
  });
}

export async function down(knex) {
  await knex.schema.alterTable('runners', table => {
    table.dropColumn('ephemeral_run_id');
  });
}
