// A plan landing whose recording failed after the merge was known (the epic PR's
// `closed` webhook, the epic merge handoff): `landing_retry` holds what to record
// (JSON: baseBranch, epicPrNumber, mergeSha, landedAt) and `landing_retry_at` when
// the recovery sweep next tries it (epoch ms). Both are cleared when the landing is
// recorded or the plan is found already landed. Null: no pending landing.
const TABLE = 'task_drafts';
const COLUMNS = [
  ['landing_retry', table => table.text('landing_retry').nullable()],
  ['landing_retry_at', table => table.bigInteger('landing_retry_at').nullable()],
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
