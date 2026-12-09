// Per runner and UTC day: how long the runner was up (`connected_ms`, counted
// for runners billed while idle) and what the runs placed on it were charged
// (`run_cost_usd`, `run_wall_ms`, `runs`). Idle cost is uptime priced at the
// runner's rate minus what runs were charged; it is reported per runner and
// never attributed to a task.
export async function up(knex) {
  if (await knex.schema.hasTable('agent_runner_daily_usage')) return;
  await knex.schema.createTable('agent_runner_daily_usage', (table) => {
    table.string('runner_id', 32).notNullable();
    table.string('day', 10).notNullable();
    table.bigInteger('connected_ms').notNullable().defaultTo(0);
    table.timestamp('last_tick_at').nullable();
    table.double('run_cost_usd').notNullable().defaultTo(0);
    table.bigInteger('run_wall_ms').notNullable().defaultTo(0);
    table.integer('runs').notNullable().defaultTo(0);
    table.primary(['runner_id', 'day']);
    table.index('day');
  });
}

export async function down(knex) {
  await knex.schema.dropTableIfExists('agent_runner_daily_usage');
}
