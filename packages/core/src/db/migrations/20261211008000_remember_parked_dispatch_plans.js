// Some terminal durable outcomes deliberately leave a plan in progress (for
// example, to display a human-action blocker). This exact receipt lets the
// operator distinguish an inert parked row from unfinished legacy ownership.
export async function up(knex) {
  await knex.schema.createTable('issue_dispatch_parked_plans', table => {
    table.text('dispatch_id').primary().references('id').inTable('issue_dispatch_attempts');
    table.integer('plan_issue_id').notNullable().index();
    table.text('draft_id').notNullable();
    table.text('task_id').notNullable();
    table.text('revision').notNullable();
    table.text('reason').notNullable().checkIn(['agent_blocked', 'pr_link_unverified']);
  });
}
export async function down(knex) {
  await knex.schema.dropTable('issue_dispatch_parked_plans');
}
