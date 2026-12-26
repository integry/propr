/** Separate output trust audit. Never enable a runtime based solely on a source decision. */
export async function up(knex) {
  await knex.schema.createTable('repository_image_artifact_decisions', table => {
    table.text('monitored_id').notNullable();
    table.integer('generation').notNullable();
    table.primary(['monitored_id', 'generation']);
    table.text('action').notNullable();
    table.text('actor_id').notNullable();
    table.timestamp('recorded_at').notNullable().defaultTo(knex.fn.now());
    table.text('receipt').nullable();
    table.text('controller_key_fingerprint').nullable();
    table.integer('source_generation').nullable();
  });
}
export async function down(knex) {
  if (await knex('repository_image_artifact_decisions').first('monitored_id')) {
    throw new Error('Cannot roll back repository image artifact decision history. Preserve the current database and use the supported snapshot rollback procedure.');
  }
  await knex.schema.dropTable('repository_image_artifact_decisions');
}
