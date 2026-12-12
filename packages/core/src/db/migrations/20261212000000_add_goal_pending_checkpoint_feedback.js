/**
 * ProPR's acknowledgement of a checkpoint a remote (Sprites, Fly Machines)
 * goal step declared, kept with the goal until the provider's saved session
 * proves it arrived. A step stopped before the provider took in its message
 * otherwise loses the acknowledgement, and the agent declares the same
 * checkpoint again.
 */
export async function up(knex) {
  await knex.schema.alterTable('goals', table => {
    table.text('pending_checkpoint_feedback');
  });
}

export async function down(knex) {
  await knex.schema.alterTable('goals', table => {
    table.dropColumn('pending_checkpoint_feedback');
  });
}
