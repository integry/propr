// A delivery retry may only reuse the original named webhook. This write-once
// ID shares the lifetime of the delivery row: no URL, name, or payload is kept.
export async function up(knex) {
  if (!await knex.schema.hasColumn('plugin_deliveries', 'chat_destination_id')) {
    await knex.schema.alterTable('plugin_deliveries', t => t.string('chat_destination_id', 36));
  }
}

// Keep destination bindings on rollback, just like delivery history. Dropping
// the guard would let pending deliveries acquire a different destination later.
export async function down() {}
