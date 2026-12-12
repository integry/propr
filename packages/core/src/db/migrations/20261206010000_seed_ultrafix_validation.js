/**
 * Seed the Ultrafix validation mode setting.
 *
 * New key:
 *   - ultrafix_validation (string: 'off' | 'static' | 'on_stall', default 'on_stall')
 *
 * Uses INSERT … ON CONFLICT IGNORE so the migration is idempotent and
 * does not overwrite a value an operator has already set.
 */
export async function up(knex) {
  await knex('system_configs')
    .insert({
      key: 'ultrafix_validation',
      value: JSON.stringify('on_stall'),
      created_at: knex.fn.now(),
      updated_at: knex.fn.now()
    })
    .onConflict('key')
    .ignore();
}

export async function down(knex) {
  await knex('system_configs').where('key', 'ultrafix_validation').delete();
}
