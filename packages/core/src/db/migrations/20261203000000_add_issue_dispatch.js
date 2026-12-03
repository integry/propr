// One durable record per issue decides whether a trigger enqueues an issue job
// (`queue/issueDispatch.ts`), and one per execution (a model and base of the
// issue's matrix) whether a dispatcher adds it (`queue/issueExecutions.ts`).
// `generation` counts an issue's dispatches; `revision` changes with every
// write, so a takeover applies only to the state its evidence was read for.
// `repository` is lower case: GitHub's names are case-insensitive.
// `plan_issues.issue_dispatch_id` is the dispatch a plan issue waits for, and
// `issue_dispatch_task_id` the task it had when it was linked: any other task
// recorded since shows that another run took the plan issue over.
// Times are epoch milliseconds.
export async function up(knex) {
  if (!(await knex.schema.hasTable('issue_dispatch'))) {
    await knex.schema.createTable('issue_dispatch', table => {
      table.string('repository').notNullable();
      table.integer('issue_number').notNullable();
      table.string('dispatch_id', 32).notNullable().unique();
      table.integer('generation').notNullable();
      table.integer('revision').notNullable().defaultTo(1);
      table.string('state', 16).notNullable();
      table.string('job_id').notNullable();
      table.string('correlation_id').nullable();
      table.text('job_data').nullable();
      table.text('failure').nullable();
      table.bigInteger('enqueued_at').nullable();
      table.bigInteger('started_at').nullable();
      table.bigInteger('finished_at').nullable();
      table.bigInteger('created_at').notNullable();
      table.bigInteger('updated_at').notNullable();
      table.primary(['repository', 'issue_number']);
      table.index(['state']);
    });
  }
  if (!(await knex.schema.hasTable('issue_dispatch_executions'))) {
    await knex.schema.createTable('issue_dispatch_executions', table => {
      table.string('job_id').primary();
      table.string('repository').notNullable();
      table.integer('issue_number').notNullable();
      table.string('target').notNullable();
      table.string('dispatch_id', 32).notNullable();
      // False for IDs a submission's or retry request's own records already fence.
      table.boolean('fenced').notNullable();
      table.integer('revision').notNullable().defaultTo(1);
      table.string('state', 16).notNullable();
      table.string('correlation_id').nullable();
      table.text('failure').nullable();
      table.bigInteger('enqueued_at').nullable();
      table.bigInteger('started_at').nullable();
      table.bigInteger('finished_at').nullable();
      table.bigInteger('created_at').notNullable();
      table.bigInteger('updated_at').notNullable();
      table.index(['dispatch_id']);
      table.index(['repository', 'issue_number', 'target']);
      table.index(['state']);
    });
  }
  if (!(await knex.schema.hasTable('plan_issues'))) return;
  for (const column of ['issue_dispatch_id', 'issue_dispatch_task_id']) {
    if (await knex.schema.hasColumn('plan_issues', column)) continue;
    await knex.schema.alterTable('plan_issues', table => { table.string(column).nullable(); });
  }
}

export async function down(knex) {
  if (await knex.schema.hasTable('plan_issues')) {
    for (const column of ['issue_dispatch_task_id', 'issue_dispatch_id']) {
      if (await knex.schema.hasColumn('plan_issues', column)) await knex.schema.alterTable('plan_issues', table => { table.dropColumn(column); });
    }
  }
  await knex.schema.dropTableIfExists('issue_dispatch_executions');
  await knex.schema.dropTableIfExists('issue_dispatch');
}
