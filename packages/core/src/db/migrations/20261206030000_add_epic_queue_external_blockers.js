// Records, per graph epic issue, the open issues outside the plan that block it
// (read from its GitHub "blocked by" links): a JSON array of
// { repository, number, id }. The issue is not started while any is listed; the
// recovery sweep drops the ones that closed. Null or empty: no external blocker.
const COLUMN = 'external_blockers';

export async function up(knex) {
  if (!(await knex.schema.hasTable('epic_execution_queue_issues'))) return;
  if (await knex.schema.hasColumn('epic_execution_queue_issues', COLUMN)) return;
  await knex.schema.alterTable('epic_execution_queue_issues', table => table.text(COLUMN).nullable());
}

export async function down(knex) {
  if (!(await knex.schema.hasTable('epic_execution_queue_issues'))) return;
  if (!(await knex.schema.hasColumn('epic_execution_queue_issues', COLUMN))) return;
  await knex.schema.alterTable('epic_execution_queue_issues', table => table.dropColumn(COLUMN));
}
