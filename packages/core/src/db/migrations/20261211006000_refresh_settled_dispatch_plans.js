// Plan status and dispatch release commit together. Draft aggregation reads
// the current plan after commit, and is retried if the worker dies in between.
export async function up(knex) {
  await knex.schema.createTable('issue_dispatch_plan_refreshes', table => {
    table.text('dispatch_id').primary().references('id').inTable('issue_dispatch_attempts');
    table.text('draft_id').notNullable();
    table.bigInteger('checked_at').notNullable().defaultTo(0);
    table.index(['checked_at', 'dispatch_id']);
  });
}
export async function down(knex) {
  await knex.schema.dropTable('issue_dispatch_plan_refreshes');
}
