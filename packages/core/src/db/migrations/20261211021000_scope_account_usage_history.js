// Historic provider-wide samples have no proven account identity. Keep those
// rows intact for the legacy path; never relabel them when an alias is reused.
const TABLE = 'agent_tank_usage_history';
const INDEX = 'idx_agent_tank_history_account_capture';

export async function up(knex) {
  await knex.schema.alterTable(TABLE, table => {
    table.string('account_scope', 64).nullable();
    table.unique(['account_scope', 'agent', 'metric_key', 'recorded_at_ms'], INDEX);
  });
}

export async function down(knex) {
  await knex.schema.alterTable(TABLE, table => {
    table.dropUnique(['account_scope', 'agent', 'metric_key', 'recorded_at_ms'], INDEX);
    table.dropColumn('account_scope');
  });
}
