// A sanitized classification only. The existing per-account retry_after holds the deadline.
const TABLE = 'account_usage_snapshots';

export async function up(knex) {
  await knex.schema.alterTable(TABLE, table => table.string('failure_kind', 16).nullable());
}

export async function down(knex) {
  await knex.schema.alterTable(TABLE, table => table.dropColumn('failure_kind'));
}
