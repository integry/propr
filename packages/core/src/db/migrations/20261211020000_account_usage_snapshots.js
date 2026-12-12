// SQLite is shared by the API and workers in both full and minimal deployments.
export async function up(knex) {
  await knex.schema.createTable('account_usage_snapshots', table => {
    table.string('scope', 64).primary();
    table.text('windows_json');
    table.bigInteger('measured_at');
    table.bigInteger('success_started_at');
    table.string('success_owner', 36);
    table.string('outcome', 16);
    table.bigInteger('retry_after').notNullable().defaultTo(0);
    table.string('lease_owner', 36);
    table.bigInteger('lease_until').notNullable().defaultTo(0);
    table.bigInteger('touched_at').notNullable();
    table.index('touched_at');
  });
}
export async function down(knex) { await knex.schema.dropTableIfExists('account_usage_snapshots'); }
