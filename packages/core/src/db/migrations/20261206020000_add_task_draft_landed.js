// When a plan's work reached its base branch ("landed"): its epic pull request
// merged, or, for a plan without an epic, its last issue merged. `landed_at` is
// written once (a conditional update on `landed_at IS NULL`); `landed_merge_sha`
// is the epic pull request's merge commit when known. Existing plans read as not landed.
const TABLE = 'task_drafts';
const COLUMNS = [
  ['landed_at', table => table.string('landed_at', 64).nullable()],
  ['landed_merge_sha', table => table.string('landed_merge_sha', 64).nullable()],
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
