// Plan prerequisites and waiting starts.
//
// `task_draft_dependencies`: plan `draft_id` waits for plan `depends_on_draft_id` to land
// before it starts. Deleting the dependent plan removes its rows (cascade); deleting a plan
// another plan depends on is refused by the application with the list of dependents, and
// the foreign key (no action) keeps a stray delete from leaving a dangling prerequisite.
//
// `task_drafts.pending_start`: the start request (JSON: source, args, requestedBy,
// requestedAt) stored while a prerequisite has not landed. Null: the plan is not waiting.
const TABLE = 'task_draft_dependencies';

export async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, table => {
      table.string('draft_id').notNullable().references('draft_id').inTable('task_drafts').onDelete('CASCADE');
      table.string('depends_on_draft_id').notNullable().references('draft_id').inTable('task_drafts');
      table.timestamp('created_at').defaultTo(knex.fn.now());
      table.primary(['draft_id', 'depends_on_draft_id']);
      table.index(['depends_on_draft_id'], 'task_draft_dependencies_depends_on_idx');
    });
  }
  if ((await knex.schema.hasTable('task_drafts')) && !(await knex.schema.hasColumn('task_drafts', 'pending_start'))) {
    await knex.schema.alterTable('task_drafts', table => table.text('pending_start').nullable());
  }
}

export async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
  if ((await knex.schema.hasTable('task_drafts')) && (await knex.schema.hasColumn('task_drafts', 'pending_start'))) {
    await knex.schema.alterTable('task_drafts', table => table.dropColumn('pending_start'));
  }
}
