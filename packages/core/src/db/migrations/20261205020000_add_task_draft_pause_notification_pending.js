// The owner's Inbox notification of a spend-ceiling pause is owed until it is delivered.
// The pause sets `pause_notification_pending` in the same write that pauses the plan; a
// delivery clears it, and the epic queue recovery sweep retries a pause whose delivery
// failed or was interrupted (the notification's deduplication key keeps it to one card).
const TABLE = 'task_drafts';
const COLUMN = 'pause_notification_pending';

export async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE)) || await knex.schema.hasColumn(TABLE, COLUMN)) return;
  await knex.schema.alterTable(TABLE, table => table.boolean(COLUMN).notNullable().defaultTo(false));
}

export async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE)) || !(await knex.schema.hasColumn(TABLE, COLUMN))) return;
  await knex.schema.alterTable(TABLE, table => table.dropColumn(COLUMN));
}
