const TABLE = 'dot_agent_work';

export async function up(knex) {
  await knex.schema.alterTable(TABLE, table => table.integer('implementation_start_pending').nullable());
}

export async function down(knex) {
  await knex.schema.alterTable(TABLE, table => table.dropColumn('implementation_start_pending'));
}
