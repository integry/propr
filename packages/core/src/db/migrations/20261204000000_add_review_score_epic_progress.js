// Epic progress of a review of an epic pull request: whether the epic was
// incomplete when reviewed (a partial epic review), how many of its plan issues
// were merged and how many it has, and the merged issue numbers as a JSON array
// (so a later review can list the issues merged since this one). Rows written
// before these columns, and reviews of other pull requests, stay null and read
// as not partial.
const TABLE = 'review_scores';
const COLUMNS = [
  ['epic_partial', table => table.boolean('epic_partial').nullable()],
  ['epic_merged_count', table => table.integer('epic_merged_count').nullable()],
  ['epic_total_count', table => table.integer('epic_total_count').nullable()],
  ['epic_merged_issues', table => table.text('epic_merged_issues').nullable()],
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
