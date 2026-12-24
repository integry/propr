/** At most one attempted side effect per scoped provider comment, across deliveries and remapping. */
export async function up(knex) {
  await knex.schema.createTable('plugin_linked_followup_receipts', t => {
    t.string('plugin_id').notNullable().references('plugin_id').inTable('plugin_installations').onDelete('CASCADE');
    t.bigInteger('installed_at').notNullable();
    t.string('source_hash', 64).notNullable(); t.string('binding_hash', 64).notNullable();
    t.string('outcome', 24).notNullable();
    t.primary(['plugin_id', 'installed_at', 'source_hash']);
  });
}
export async function down(knex) { await knex.schema.dropTableIfExists('plugin_linked_followup_receipts'); }
