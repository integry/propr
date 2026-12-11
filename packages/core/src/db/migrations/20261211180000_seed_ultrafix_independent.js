/** Existing installations keep the legacy non-strict behavior unless they opt in. */
export async function up(knex) {
  await knex('system_configs')
    .insert({
      key: 'ultrafix_independent',
      value: JSON.stringify(false),
      created_at: knex.fn.now(),
      updated_at: knex.fn.now()
    })
    .onConflict('key')
    .ignore();
}

export async function down(knex) {
  await knex('system_configs').where({ key: 'ultrafix_independent' }).delete();
}
