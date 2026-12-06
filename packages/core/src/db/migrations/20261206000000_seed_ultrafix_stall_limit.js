/**
 * Seed the Ultrafix stall limit setting.
 *
 * New key:
 *   - ultrafix_stall_limit (number, default 4; 0 turns the stall stop off)
 *
 * Uses INSERT … ON CONFLICT IGNORE so the migration is idempotent and
 * does not overwrite a value an operator has already set.
 */
export async function up(knex) {
  await knex('system_configs')
    .insert({
      key: 'ultrafix_stall_limit',
      value: JSON.stringify(4),
      created_at: knex.fn.now(),
      updated_at: knex.fn.now()
    })
    .onConflict('key')
    .ignore();
}

export async function down(knex) {
  await knex('system_configs').where('key', 'ultrafix_stall_limit').delete();
}
