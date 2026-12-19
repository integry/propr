// The runner an agent run was placed on, when its agent lists several runners
// in order of preference: on the task (`tasks.agent_runner`, the runner of its
// latest run, which liveness checks and follow-up deferral ask) and on the
// execution's compute usage (`llm_executions.compute_runner`). Nullable: older
// rows and runs before placement keep null, and readers fall back to the
// runner the agent prefers.
const COLUMNS = [
  ['tasks', 'agent_runner'],
  ['llm_executions', 'compute_runner'],
];

export async function up(knex) {
  for (const [tableName, column] of COLUMNS) {
    if (!(await knex.schema.hasTable(tableName)) || await knex.schema.hasColumn(tableName, column)) continue;
    await knex.schema.alterTable(tableName, table => { table.string(column, 32).nullable(); });
  }
}

export async function down(knex) {
  for (const [tableName, column] of [...COLUMNS].reverse()) {
    if (!(await knex.schema.hasTable(tableName)) || !(await knex.schema.hasColumn(tableName, column))) continue;
    await knex.schema.alterTable(tableName, table => { table.dropColumn(column); });
  }
}
