/**
 * Seed the review_status_check_enabled system setting (SQLite).
 * Defaults to true: ProPR publishes its review result as a `ProPR review`
 * check run or commit status. It is information only and never gates ProPR's
 * own merge decision, so it is safe to turn on for existing instances.
 */
export async function up(knex) {
  await knex('system_configs')
    .insert({
      key: 'review_status_check_enabled',
      value: JSON.stringify(true),
      created_at: knex.fn.now(),
      updated_at: knex.fn.now()
    })
    .onConflict('key')
    .ignore();
}

export async function down(knex) {
  await knex('system_configs').where({ key: 'review_status_check_enabled' }).delete();
}
