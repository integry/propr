const INDEX = 'dot_agent_work_new_pending_deadline';

// The settings preview looks at live, first-claim queue entries, not old run history.
export async function up(knex) {
  await knex.raw(`CREATE INDEX ${INDEX} ON dot_agent_work (work_expires_at, enqueued_at, id)
    WHERE state IN ('pending', 'awaiting') AND attempts = 0`);
}

export async function down(knex) {
  await knex.raw(`DROP INDEX ${INDEX}`);
}
