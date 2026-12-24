// Historical webhooks installs froze the manifest default events in all three
// numbered slots. Once defaults grew, untouched slots looked like custom drafts
// and occupied admission slots. Recognize both known snapshots, not arbitrary
// subsets (runner.connected was opt-in in 1.1.0).
const oldEvents = [
  'pull_request.opened', 'pull_request.review_scored', 'pull_request.ultrafix_ended', 'pull_request.merged', 'pull_request.closed',
  'task.queued', 'task.started', 'task.completed', 'task.failed', 'task.cancelled', 'epic_queue.blocked', 'epic_queue.completed',
];
const runnerEvents = [...oldEvents, 'runner.disconnected', 'runner.at_limit', 'runner.provision_failed'];
const defaults = new Map([['1.0.0', JSON.stringify(oldEvents)], ['1.1.0', JSON.stringify(runnerEvents)]]);
const plugin = { plugin_id: 'webhooks' };
const parse = raw => { try { return JSON.parse(raw); } catch { return null; } };

const slotEvents = (settings, slot) => JSON.stringify(settings[`target${slot}Events`]);

function emptyCandidates(settings) {
  return new Set([1, 2, 3].filter(slot => {
    const prefix = `target${slot}`;
    const url = settings[`${prefix}Url`], repos = settings[`${prefix}Repositories`];
    return [...defaults.values()].includes(slotEvents(settings, slot)) &&
      (url === undefined || url === '') && (repos === undefined || (Array.isArray(repos) && repos.length === 0));
  }));
}

function installSnapshot(row, install) {
  const original = defaults.get(parse(install?.detail)?.version);
  if (!install || !original || Number(install.at) < Number(row.installed_at) || install.actor !== row.installed_by) return null;
  return original;
}

function applyEndpointEdit(detail, { candidates, untouched, settings }) {
  if (!['create', 'edit', 'remove'].includes(detail.endpointAction)) return false;
  for (const slot of candidates) {
    if (detail.endpointId !== `target-${slot}`) continue;
    // The pre-fix named endpoint API explicitly removed this numbered slot by
    // writing 1.1.0 defaults. That clears prior draft intent; later edits
    // revoke this evidence again.
    if (detail.endpointAction === 'remove' && slotEvents(settings, slot) === defaults.get('1.1.0')) untouched.add(slot);
    else untouched.delete(slot);
  }
  return true;
}

function applyAuditEdit(edit, scope) {
  const detail = parse(edit.detail);
  if (edit.action === 'uninstall' || !detail) return false;
  if (['set_connection', 'clear_connection'].includes(edit.action) && typeof detail.connection === 'string') {
    for (const slot of scope.untouched) if (detail.connection === `target-${slot}-secret`) scope.untouched.delete(slot);
    return true;
  }
  if (edit.action === 'update_settings' && Array.isArray(detail.changed) && detail.changed.every(key => typeof key === 'string')) {
    for (const slot of scope.untouched) if (detail.changed.some(key => key.startsWith(`target${slot}`))) scope.untouched.delete(slot);
    return true;
  }
  if (edit.action === 'update_settings' && typeof detail.endpointId === 'string') return applyEndpointEdit(detail, scope);
  return false;
}

async function checkAuditHistory(audit, installId, scope) {
  let after = installId;
  while (scope.candidates.size) {
    const edits = await audit().where('id', '>', after).whereIn('action', ['update_settings', 'set_connection', 'clear_connection', 'uninstall'])
      .orderBy('id').limit(100).select('id', 'action', 'detail');
    if (!edits.length) break;
    for (const edit of edits) if (!applyAuditEdit(edit, scope)) return false;
    after = edits[edits.length - 1].id;
  }
  return true;
}

export async function up(knex) {
  const row = await knex('plugin_installations').where(plugin).first('settings', 'installed_at', 'installed_by', 'manifest_version');
  if (!row || !defaults.has(row.manifest_version)) return;
  const settings = parse(row.settings);
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return;
  // Match exact persisted snapshots in their original order, not arbitrary subsets.
  const candidates = emptyCandidates(settings);
  if (!candidates.size) return;
  const audit = () => knex('plugin_audit').where(plugin);
  const install = await audit().where({ action: 'install' }).orderBy('id', 'desc').first('id', 'at', 'actor', 'detail');
  const original = installSnapshot(row, install);
  if (!original) return;
  const names = await knex('plugin_secrets').where(plugin).pluck('connection_name');
  for (const slot of candidates) if (names.includes(`target-${slot}-secret`)) candidates.delete(slot);
  const untouched = new Set([...candidates].filter(slot => slotEvents(settings, slot) === original));
  // Preserve deliberately saved drafts. Unknown evidence leaves data alone.
  if (!await checkAuditHistory(audit, install.id, { candidates, untouched, settings }) || !untouched.size) return;
  for (const slot of untouched) delete settings[`target${slot}Events`];
  // Missing values inherit manifest defaults. Never edit credentials, IDs,
  // destinations, retries, audit, cursors, or delivery receipts.
  await knex('plugin_installations').where({ ...plugin, installed_at: row.installed_at, settings: row.settings }).update({ settings: JSON.stringify(settings) });
}

// A slot inheriting defaults is also valid on older versions. Do not fabricate
// stale defaults or overwrite edits made after this migration.
export async function down() {}
