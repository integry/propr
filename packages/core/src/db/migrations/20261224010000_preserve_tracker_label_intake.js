// Existing issue-label integrations intentionally delegated intake to project
// editors. Pin their old behavior, not a mutable default. Fresh installs require
// explicit repository start-user grants. Never overwrite an existing policy.
const previous = { jira: ['1.0.0', '1.1.0', '1.2.0'], linear: ['1.0.0', '1.1.0'] };
function parsed(raw) {
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch { return null; }
}
export async function up(knex) {
  if (!await knex.schema.hasTable('plugin_installations')) return;
  for (const [plugin_id, versions] of Object.entries(previous)) {
    const row = await knex('plugin_installations').where({ plugin_id }).whereIn('manifest_version', versions).first('settings', 'installed_at', 'manifest_version');
    if (!row) continue;
    const values = parsed(row.settings);
    if (!values || Object.hasOwn(values, 'labelStartPolicy') || Object.hasOwn(values, 'repositoryStartAuthors')) continue;
    await knex('plugin_installations').where({ plugin_id, settings: row.settings, installed_at: row.installed_at, manifest_version: row.manifest_version })
      .update({ settings: JSON.stringify({ ...values, labelStartPolicy: 'project-editors' }) });
  }
}
export async function down(knex) {
  if (!await knex.schema.hasTable('plugin_installations')) return;
  const rows = await knex('plugin_installations').whereIn('plugin_id', Object.keys(previous)).select('plugin_id', 'settings');
  for (const row of rows) {
    const values = parsed(row.settings);
    // Previous releases cannot enforce this restriction. Never silently widen a grant.
    if (!values || values.labelStartPolicy !== 'project-editors' || Object.hasOwn(values, 'repositoryStartAuthors')) {
      throw new Error('Cannot roll back tracker label authorization while a restricted or unknown policy is installed. Preserve the current database and review the policy first.');
    }
  }
  for (const row of rows) {
    const values = parsed(row.settings);
    delete values.labelStartPolicy;
    await knex('plugin_installations').where({ plugin_id: row.plugin_id, settings: row.settings }).update({ settings: JSON.stringify(values) });
  }
}
