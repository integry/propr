import type { Knex } from 'knex';
import { PluginSdkError } from '@propr/shared';
import type { installationAuthorizer, PluginInstallationTarget } from './pluginContext.js';

export function interactiveInbound(target: PluginInstallationTarget, handler: string): boolean {
  return ['slack', 'discord', 'jira', 'linear'].includes(target.pluginId) && target.manifest.contributes.webhooks.some(w => w.handler === handler);
}

/** Inbound adapters derive the provider actor/action/repo grant from settings.
 * If those settings, grants or repo routes change, the old invocation may not
 * post an acknowledgement, open an issue or dispatch work with stale authority.
 * Do not apply this to unrelated notification delivery or options handlers.
 */
export function contextualAuthorization(target: PluginInstallationTarget, handler: string, database: Knex,
  underlying: ReturnType<typeof installationAuthorizer>): ReturnType<typeof installationAuthorizer> {
  const { pluginId, record } = target;
  if (!interactiveInbound(target, handler)) return underlying;
  const settings = JSON.stringify(record.settings);
  const assertCurrent = async () => {
    const row = await database('plugin_installations').where({ plugin_id: pluginId, installed_at: record.installedAt, enabled: true })
      .first('settings', 'updated_at', 'granted_permissions', 'repositories');
    if (!row || Number(row.updated_at) !== record.updatedAt || JSON.stringify(JSON.parse(row.settings)) !== settings
      || JSON.stringify(JSON.parse(row.granted_permissions)) !== JSON.stringify(record.grantedPermissions)
      || JSON.stringify(row.repositories === null ? null : JSON.parse(row.repositories)) !== JSON.stringify(record.repositories)) {
      throw new PluginSdkError('permission_denied', 'The plugin configuration changed; the incoming command was stopped');
    }
  };
  return {
    request: async () => { await underlying.request(); await assertCurrent(); },
    call: async scope => { await underlying.call(scope); await assertCurrent(); },
  };
}
