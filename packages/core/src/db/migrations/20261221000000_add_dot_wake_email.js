// Capture only new, committed Dot work; enabling mail never replays old assignments.
// No prompts, repository names, provider credentials or email addresses enter the outbox.
export async function up(knex) {
  await knex.schema.createTable('dot_wake_settings', t => {
    t.integer('id').primary();
    t.boolean('enabled').notNullable().defaultTo(false);
    t.text('recipient').notNullable().defaultTo('');
    t.bigInteger('next_attempt_at').notNullable().defaultTo(0);
    t.integer('revision').notNullable().defaultTo(0);
  });
  await knex('dot_wake_settings').insert({ id: 1 });
  await knex.schema.createTable('dot_wake_pending', t => {
    t.text('work_id').primary().references('id').inTable('dot_agent_work').onDelete('CASCADE');
  });
  await knex.raw(`CREATE TRIGGER dot_wake_on_insert AFTER INSERT ON dot_agent_work
    WHEN NEW.state IN ('pending','awaiting') AND EXISTS (SELECT 1 FROM dot_wake_settings WHERE id = 1 AND enabled = 1)
    BEGIN INSERT INTO dot_wake_pending (work_id) VALUES (NEW.id); END`);
  await knex.raw(`CREATE TRIGGER dot_wake_on_claim AFTER UPDATE OF state ON dot_agent_work
    WHEN OLD.state IN ('pending','awaiting') AND NEW.state NOT IN ('pending','awaiting')
    BEGIN DELETE FROM dot_wake_pending WHERE work_id = NEW.id; END`);
}

export async function down(knex) {
  await knex.raw('DROP TRIGGER dot_wake_on_claim');
  await knex.raw('DROP TRIGGER dot_wake_on_insert');
  await knex.schema.dropTable('dot_wake_pending');
  await knex.schema.dropTable('dot_wake_settings');
}
