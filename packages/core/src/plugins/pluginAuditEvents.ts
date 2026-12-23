import type { Knex } from 'knex';
import type { PluginAuditEvent } from '@propr/shared';

const AUDIT_LIMIT = 50;

/** Newest management audit events for a plugin, with the original detail. */
export async function pluginAuditEvents(database: Knex, pluginId: string): Promise<PluginAuditEvent[]> {
  const rows = await database('plugin_audit').where({ plugin_id: pluginId }).orderBy('id', 'desc').limit(AUDIT_LIMIT).select('action', 'actor', 'at', 'detail');
  return rows.map(row => ({ action: row.action, actor: row.actor, at: Number(row.at), detail: JSON.parse(row.detail || '{}') }));
}
