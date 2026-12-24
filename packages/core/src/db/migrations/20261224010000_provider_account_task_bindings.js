/** A retry/resume of a persisted task must keep the original physical account, even on another worker. */
export async function up(knex) {
  await knex.schema.createTable('provider_account_task_bindings', table => {
    table.string('task_id', 255).notNullable().references('task_id').inTable('tasks').onDelete('CASCADE');
    table.text('route_key').notNullable();
    table.text('member_id').nullable();
    table.text('scope_key').nullable();
    table.primary(['task_id', 'route_key']);
  });
}
export async function down(knex) {
  await knex.schema.dropTableIfExists('provider_account_task_bindings');
}
