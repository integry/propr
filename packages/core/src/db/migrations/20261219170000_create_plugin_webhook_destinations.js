// Named destinations are additive. Legacy slots keep their exact identity, sealed
// connection and archived delivery receipts; a new record never reuses a slot.
export async function up(knex) {
  await knex.schema.createTable('plugin_webhook_destinations', t => {
    t.string('plugin_id').notNullable().references('plugin_id').inTable('plugin_installations').onDelete('CASCADE');
    t.string('destination_id').notNullable();
    t.bigInteger('installed_at').notNullable();
    t.bigInteger('created_at').notNullable();
    t.bigInteger('start_seq').notNullable();
    t.text('public_url');
    t.text('display_name');
    t.text('events').notNullable();
    t.text('repositories').notNullable();
    t.primary(['plugin_id', 'destination_id']);
  });
}

export async function down(knex) {
  // The migration transaction keeps this check and drop together. Do not lose
  // customer configuration or leave its write-only credentials inaccessible.
  if (await knex('plugin_webhook_destinations').first('destination_id')) {
    throw new Error('Cannot roll back while named webhook destinations are configured. Preserve the current database and use the supported snapshot rollback procedure.');
  }
  await knex.schema.dropTable('plugin_webhook_destinations');
}
