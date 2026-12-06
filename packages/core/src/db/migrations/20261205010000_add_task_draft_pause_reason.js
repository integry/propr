// Why a plan is paused. A manual pause leaves both columns null; a pause made
// by the plan spend ceiling records `pause_reason = 'spend_ceiling'` and, in
// `pause_details`, a JSON object with the spend and the ceiling in USD. Resume
// clears both. Columns are added in place; existing rows read as a manual pause.
const TABLE = 'task_drafts';
const COLUMNS = [
  ['pause_reason', table => table.string('pause_reason', 64).nullable()],
  ['pause_details', table => table.text('pause_details').nullable()],
];

export async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  for (const [column, add] of COLUMNS) {
    if (await knex.schema.hasColumn(TABLE, column)) continue;
    await knex.schema.alterTable(TABLE, add);
  }
}

export async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  for (const [column] of COLUMNS) {
    if (!(await knex.schema.hasColumn(TABLE, column))) continue;
    await knex.schema.alterTable(TABLE, table => table.dropColumn(column));
  }
}
