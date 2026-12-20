import type { Knex } from 'knex';
import { PLUGIN_DESTINATION_LIMITS, validPluginDestinationLimit, type PluginDestinationLimitKey } from '@propr/shared';

/** Read fresh in the admission transaction. Never remove, hide or stop an existing route when a limit is reduced. */
export async function pluginDestinationLimit(db: Knex, key: PluginDestinationLimitKey): Promise<number> {
  // A partial/pre-migration database can display and repair existing destinations, but cannot create more.
  if (!await db.schema.hasTable('system_configs')) return 0;
  const row = await db('system_configs').where({ key: 'settings' }).first('value');
  if (!row) return PLUGIN_DESTINATION_LIMITS[key].default;
  let settings: unknown = row.value;
  if (typeof settings === 'string') {
    try { settings = JSON.parse(settings); } catch { return 0; }
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return 0;
  if (!Object.hasOwn(settings, key)) return PLUGIN_DESTINATION_LIMITS[key].default;
  const value = (settings as Record<string, unknown>)[key];
  return validPluginDestinationLimit(key, value) ? value : 0;
}
