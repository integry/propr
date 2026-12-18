const TABLE = 'dot_agent_work';

export async function up(knex) {
  await knex.schema.alterTable(TABLE, table => {
    table.text('merge_snapshot_json').nullable();
  });
}

export async function down(knex) {
  await knex.schema.alterTable(TABLE, table => {
    table.dropColumn('merge_snapshot_json');
  });
}
