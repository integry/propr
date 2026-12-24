// Do not cascade these preferences when a grant is revoked. A pinned repository
// must stay pinned (and idle) until an administrator explicitly changes its route.
export async function up(knex) {
  await knex.schema.createTable('dot_repo_worker_routes', t => {
    t.text('repository').notNullable();
    t.text('connection_id').notNullable();
    t.text('generation').notNullable();
    t.primary(['repository', 'connection_id', 'generation']);
  });
  await knex.schema.createTable('dot_repo_worker_cursor', t => {
    t.text('repository').primary();
    t.text('last_id').notNullable();
    t.text('last_generation').notNullable();
    t.bigInteger('claimed_at').notNullable();
    t.text('offer_id');
    t.text('offer_generation');
    t.bigInteger('offer_at');
  });
  await knex.schema.createTable('dot_repo_worker_demand', t => {
    t.text('repository').notNullable();
    t.text('connection_id').notNullable();
    t.text('generation').notNullable();
    t.bigInteger('checked_at').notNullable();
    t.integer('lane').notNullable();
    t.primary(['repository', 'connection_id', 'generation']);
  });
  await knex.schema.createTable('dot_worker_activity', t => {
    t.text('connection_id').notNullable();
    t.text('generation').notNullable();
    t.bigInteger('last_checked_at').notNullable();
    t.primary(['connection_id', 'generation']);
  });
}
export async function down(knex) {
  // Rolling back with active pins would silently broaden dispatch on the old binary.
  if (await knex('dot_repo_worker_routes').first('repository'))
    throw new Error('Clear Dot repository routes explicitly before rolling back.');
  await knex.schema.dropTable('dot_repo_worker_demand');
  await knex.schema.dropTable('dot_worker_activity');
  await knex.schema.dropTable('dot_repo_worker_cursor');
  await knex.schema.dropTable('dot_repo_worker_routes');
}
