// The agent runtime (docker, fly-machines, sprites, ...) a follow-up handoff's
// agent was launched on. Liveness probes ask exactly this runtime: the agent's
// label resolves against current configuration, which can change or vanish
// after launch, and absence from a different runtime proves nothing about the
// launched agent. Null on rows written before this column existed; those fail
// closed until an operator settles them.
const TABLE = 'pr_followup_handoffs';
const COLUMN = 'agent_runtime';

export async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  if (!(await knex.schema.hasColumn(TABLE, COLUMN))) {
    await knex.schema.alterTable(TABLE, table => table.string(COLUMN, 64).nullable());
  }
}

export async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  if (await knex.schema.hasColumn(TABLE, COLUMN)) {
    await knex.schema.alterTable(TABLE, table => table.dropColumn(COLUMN));
  }
}
