// An existing running claim predates the new checkpoint, so it may already
// have external effects. It is not safe to revoke it on upgrade.
export async function up(knex) {
  await knex.schema.alterTable('issue_dispatch_jobs', table => {
    table.bigInteger('effects_started_at').nullable();
  });
  await knex('issue_dispatch_jobs').where({ state: 'running' }).update({ effects_started_at: Date.now() });
}

export async function down(knex) {
  await knex.schema.alterTable('issue_dispatch_jobs', table => {
    table.dropColumn('effects_started_at');
  });
}
