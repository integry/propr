export async function up(knex) {
    await knex.schema.alterTable('dot_agent_work', table => {
        table.integer('plan_refinement').nullable();
    });
}

export async function down(knex) {
    await knex.schema.alterTable('dot_agent_work', table => {
        table.dropColumn('plan_refinement');
    });
}
