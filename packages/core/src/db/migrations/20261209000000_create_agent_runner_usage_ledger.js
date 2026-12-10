// The usage ledger of runners billed while idle, kept as timestamped
// intervals so idle cost can be read for any window:
// - `agent_runner_uptime`: stretches of uptime, each with the hourly rate and
//   its source that applied when it was recorded (a rate change starts a new
//   stretch), so historical idle cost keeps its rate after the runner's
//   definition changes or is removed.
// - `agent_runner_run_charges`: each settled run on such a runner, with its
//   start, end and charge. Idle cost subtracts the part of a charge that falls
//   in the period being read.
// Times are epoch milliseconds. Idle cost is reported per runner and never
// attributed to a task.
export async function up(knex) {
  if (!(await knex.schema.hasTable('agent_runner_uptime'))) {
    await knex.schema.createTable('agent_runner_uptime', (table) => {
      table.increments('id').primary();
      table.string('runner_id', 32).notNullable();
      table.string('kind', 64).notNullable();
      table.bigInteger('started_at').notNullable();
      table.bigInteger('ended_at').notNullable();
      table.double('hourly_usd').nullable();
      table.string('rate_source', 32).nullable();
      table.unique(['runner_id', 'started_at']);
      table.index(['runner_id', 'ended_at']);
      table.index('ended_at');
    });
  }
  if (!(await knex.schema.hasTable('agent_runner_run_charges'))) {
    await knex.schema.createTable('agent_runner_run_charges', (table) => {
      table.increments('id').primary();
      table.string('runner_id', 32).notNullable();
      table.string('kind', 64).notNullable();
      table.bigInteger('started_at').notNullable();
      table.bigInteger('ended_at').notNullable();
      table.double('cost_usd').nullable();
      table.index(['runner_id', 'ended_at']);
      table.index('ended_at');
    });
  }
}

export async function down(knex) {
  await knex.schema.dropTableIfExists('agent_runner_run_charges');
  await knex.schema.dropTableIfExists('agent_runner_uptime');
}
