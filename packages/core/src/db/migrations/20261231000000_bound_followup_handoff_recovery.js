const TABLE = 'pr_followup_handoffs';

// A restart must not reset the automatic publication-evidence retry budget.
export async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  if (!(await knex.schema.hasColumn(TABLE, 'recovery_attempts'))) {
    await knex.schema.alterTable(TABLE, table => table.integer('recovery_attempts').notNullable().defaultTo(0));
  }
  if (!(await knex.schema.hasColumn(TABLE, 'recovery_not_before'))) {
    await knex.schema.alterTable(TABLE, table => table.bigInteger('recovery_not_before').nullable());
  }
}

export async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  for (const column of ['recovery_not_before', 'recovery_attempts']) {
    if (await knex.schema.hasColumn(TABLE, column)) {
      await knex.schema.alterTable(TABLE, table => table.dropColumn(column));
    }
  }
}
