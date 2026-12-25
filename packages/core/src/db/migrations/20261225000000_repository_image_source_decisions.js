/** Source-only review history. Never an executable image registry or a generic config row. */
export async function up(knex) {
  await knex.schema.createTable('repository_image_source_decisions', table => {
    table.text('monitored_id').notNullable();
    table.integer('generation').notNullable();
    table.primary(['monitored_id', 'generation']);
    table.text('action').notNullable();
    table.text('actor_id').notNullable();
    table.timestamp('recorded_at').notNullable().defaultTo(knex.fn.now());
    table.text('provenance').nullable();
  });
}
export async function down(knex) {
  if (await knex('repository_image_source_decisions').first('monitored_id')) {
    throw new Error('Cannot roll back repository image source decision history. Preserve the current database and use the supported snapshot rollback procedure.');
  }
  await knex.schema.dropTableIfExists('repository_image_source_decisions');
}
