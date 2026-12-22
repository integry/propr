const capture = scoped => `CREATE TRIGGER dot_wake_on_insert AFTER INSERT ON dot_agent_work
  WHEN NEW.state IN ('pending','awaiting') AND (
    EXISTS (SELECT 1 FROM dot_wake_settings WHERE id = 1 AND enabled = 1)
    ${scoped ? 'OR EXISTS (SELECT 1 FROM dot_worker_wake_routes WHERE enabled = 1)' : ''})
  BEGIN INSERT INTO dot_wake_pending (work_id) VALUES (NEW.id); END`;

export async function up(knex) {
  await knex.schema.createTable('dot_worker_wake_routes', t => {
    t.text('connection_id').primary();
    t.text('generation').notNullable();
    t.text('label').notNullable().defaultTo('');
    t.text('recipient').notNullable().defaultTo('');
    t.boolean('enabled').notNullable().defaultTo(false);
  });
  // Fairness is per normalized mailbox, not per grant. No obsolete mailbox addresses are stored here.
  await knex.schema.createTable('dot_wake_mailbox_history', t => {
    t.text('mailbox_key').primary();
    t.bigInteger('last_attempt_at').notNullable();
  });
  await knex.raw('DROP TRIGGER dot_wake_on_insert');
  await knex.raw(capture(true));
}
export async function down(knex) {
  await knex.raw('DROP TRIGGER dot_wake_on_insert');
  await knex.raw(capture(false));
  // Discard only optional nudges, not assignments. Never replay scoped nudges to a legacy mailbox.
  await knex('dot_wake_pending').del();
  await knex.schema.dropTable('dot_wake_mailbox_history');
  await knex.schema.dropTable('dot_worker_wake_routes');
}
