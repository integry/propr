const OWNERS = ['plan_issues', 'task_submissions'];

export async function up(knex) {
  for (const name of OWNERS) {
    await knex.schema.alterTable(name, table => {
      table.text('issue_dispatch_id').nullable();
    });
  }
  await knex.schema.createTable('issue_dispatch_refusal_reports', table => {
    table.text('dispatch_id').primary().references('id').inTable('issue_dispatch_attempts');
    table.text('repository').notNullable();
    table.integer('issue_number').notNullable();
    table.bigInteger('started_at').nullable();
    table.text('reason').notNullable();
    table.text('measurement').nullable();
    table.bigInteger('delivered_at').nullable();
    table.text('send_claim').nullable();
    table.bigInteger('last_checked_at').nullable();
    table.index(['delivered_at', 'last_checked_at']);
  });
}

export async function down(knex) {
  await knex.schema.dropTable('issue_dispatch_refusal_reports');
  for (const name of OWNERS) {
    await knex.schema.alterTable(name, table => table.dropColumn('issue_dispatch_id'));
  }
}
