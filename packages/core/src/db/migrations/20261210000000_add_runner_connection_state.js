/**
 * Connection state of a dial-out runner: `connected_at` is set while the
 * runner holds a session with an API process and cleared when the session
 * ends (closed, silent past the keepalive timeout, or revoked), which sets
 * `disconnected_at`. Which process holds the session is recorded in Redis,
 * not here.
 */
export async function up(knex) {
  await knex.schema.alterTable('runners', (table) => {
    table.timestamp('connected_at').nullable();
    table.timestamp('disconnected_at').nullable();
  });
}

export async function down(knex) {
  await knex.schema.alterTable('runners', (table) => {
    table.dropColumn('connected_at');
    table.dropColumn('disconnected_at');
  });
}
