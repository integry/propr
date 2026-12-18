export async function up(knex) {
  await knex.schema.alterTable('dot_agent_work', table => {
    table.boolean('preview_image_allowed').notNullable().defaultTo(false);
  });
}

export async function down(knex) {
  await knex.schema.alterTable('dot_agent_work', table => { table.dropColumn('preview_image_allowed'); });
}
