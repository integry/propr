const TABLE = 'dot_agent_work';

export async function up(knex) {
  await knex.schema.alterTable(TABLE, table => {
    table.text('plan_workspace_json').nullable();
  });
}

export async function down(knex) {
  await knex.schema.alterTable(TABLE, table => {
    table.dropColumn('plan_workspace_json');
  });
}
