/** A queued child can wait or outlive the requesting API process. Store its requested
 * selection on that execution's occurrence, not on a potentially unrelated running plan issue. */
export async function up(knex) {
  await knex.schema.alterTable('epic_execution_queue_issues', table => table.text('dispatch_settings').nullable());
}
export async function down(knex) {
  await knex.schema.alterTable('epic_execution_queue_issues', table => table.dropColumn('dispatch_settings'));
}
