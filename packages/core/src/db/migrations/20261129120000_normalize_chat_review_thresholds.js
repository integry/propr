// Convert saved thresholds outside the new review scale. In-range values may
// already have been set to match production review scores.
export async function up(knex) {
  const installations = await knex('plugin_installations')
    .whereIn('plugin_id', ['slack', 'discord', 'teams'])
    .select('plugin_id', 'settings');
  for (const { plugin_id, settings } of installations) {
    const values = JSON.parse(settings);
    const threshold = values.reviewThreshold;
    if (typeof threshold !== 'number' || (threshold >= 1 && threshold <= 10)) continue;
    values.reviewThreshold = threshold < 1 ? 1 : threshold / 10;
    await knex('plugin_installations').where({ plugin_id }).update({ settings: JSON.stringify(values) });
  }
}

// The prior manifests also accept the converted values.
export async function down() {}
