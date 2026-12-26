/** A claim is an expiring handoff to an independently trusted controller, not a local Docker task. */
export async function up(knex) {
  await knex.schema.createTable('repository_image_build_requests', t => {
    t.increments('sequence');
    t.text('build_id').notNullable().unique();
    t.text('monitored_id').notNullable();
    t.text('actor_id').notNullable();
    t.text('state').notNullable();
    t.bigInteger('created_ms').notNullable();
    t.bigInteger('deadline_ms').notNullable();
    t.text('lease_id').nullable();
    t.text('active_monitor').unique(); // one nonterminal request per monitor, null on terminal states
    t.text('binding').notNullable();
    t.text('recipe_base64').nullable();
    t.text('receipt').nullable();
    t.index(['state', 'sequence']);
    t.index(['monitored_id', 'sequence']);
  });
  await knex.schema.alterTable('repository_image_artifact_decisions', t => { t.text('controller_build_id').nullable(); });
  await knex.schema.createTable('repository_image_controller_nonces', t => {
    t.text('instance_scope').notNullable();
    t.text('nonce').notNullable();
    t.bigInteger('expires_ms').notNullable();
    t.primary(['instance_scope', 'nonce']);
    t.index('expires_ms');
  });
}
export async function down(knex) {
  if (await knex('repository_image_build_requests').first('build_id') || await knex('repository_image_controller_nonces').first('nonce') ||
      await knex('repository_image_artifact_decisions').whereNotNull('controller_build_id').first('controller_build_id')) {
    throw new Error('Cannot roll back repository image build or controller replay history. Preserve the current database.');
  }
  await knex.schema.alterTable('repository_image_artifact_decisions', t => { t.dropColumn('controller_build_id'); });
  await knex.schema.dropTable('repository_image_controller_nonces');
  await knex.schema.dropTable('repository_image_build_requests');
}
