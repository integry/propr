// Plan start admission and owed start refusals.
//
// `task_drafts.start_admission`: the admissions of starts that passed the waiting branch (their
// prerequisites had all landed) and may now dispatch: a JSON array of `{ id, admittedAt }`. While
// any is within its lease, the plan's prerequisites cannot change; a refused start removes its own.
//
// `task_drafts.start_refusals`: refused automatic starts whose `plan` / `start_refused` event or
// Inbox notification has not been recorded yet (JSON array). The recovery sweep finishes them.
const COLUMNS = ['start_admission', 'start_refusals'];

export async function up(knex) {
  if (!(await knex.schema.hasTable('task_drafts'))) return;
  for (const column of COLUMNS) {
    if (!(await knex.schema.hasColumn('task_drafts', column))) {
      await knex.schema.alterTable('task_drafts', table => table.text(column).nullable());
    }
  }
}

export async function down(knex) {
  if (!(await knex.schema.hasTable('task_drafts'))) return;
  for (const column of COLUMNS) {
    if (await knex.schema.hasColumn('task_drafts', column)) {
      await knex.schema.alterTable('task_drafts', table => table.dropColumn(column));
    }
  }
}
