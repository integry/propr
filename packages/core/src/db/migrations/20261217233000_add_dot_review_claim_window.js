const TABLE = 'dot_agent_work';

export async function up(knex) {
  await knex.schema.alterTable(TABLE, table => {
    table.integer('review_result_timeout_ms').nullable();
  });
}

export async function down(knex) {
  // The retired schema cannot safely claim work that was never acknowledged.
  await knex(TABLE).where({ state: 'awaiting' }).update({
    state: 'cancelled', settled_at: Date.now(), lease_holder: null, lease_hash: null, lease_expires_at: null,
  });
  await knex.schema.alterTable(TABLE, table => {
    table.dropColumn('review_result_timeout_ms');
  });
}
