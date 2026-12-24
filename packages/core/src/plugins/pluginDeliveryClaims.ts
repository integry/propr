import type { Knex } from 'knex';
import { PLUGIN_WEBHOOK_DESTINATION_ID, chatRepositoryMapping, isChatWebhookPlugin, isInstanceEventStream, type PluginHandlerRun, type RepositoryEvent } from '@propr/shared';
import { effectivePluginPermissions, type PluginInstallationTarget } from './pluginContext.js';
import type { PluginDeliveryRow } from './pluginDeliveries.js';
import { installationRecord, type PluginInstallationRow } from './pluginState.js';

const isChatNotification = (target: PluginInstallationTarget, row: PluginDeliveryRow) => row.handler === 'notify' && isChatWebhookPlugin(target.pluginId);

function selectedNamedRoute(target: PluginInstallationTarget, event: RepositoryEvent): string | undefined {
  const { pluginId, record } = target;
  if (isInstanceEventStream(event.repository) || (pluginId === 'slack' && record.settings.mode === 'app')) return;
  const raw = chatRepositoryMapping(record.settings, event.repository);
  const id = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return PLUGIN_WEBHOOK_DESTINATION_ID.test(id) ? id : undefined;
}

interface ClaimScope {
  target: PluginInstallationTarget;
  row: PluginDeliveryRow;
  event: RepositoryEvent;
  now: number;
  owner: string;
  leaseMs: number;
}

function namedRouteAtClaim(target: PluginInstallationTarget, row: PluginDeliveryRow, event: RepositoryEvent): { bind?: string; skip?: string } {
  if (!isChatNotification(target, row)) return {};
  const selected = selectedNamedRoute(target, event);
  const scope = target.record.repositories;
  if ((selected || row.chat_destination_id) && scope && !scope.some(repository => repository.toLowerCase() === event.repository.toLowerCase())) {
    return { skip: 'The named webhook repository is no longer within the plugin’s repository limit' };
  }
  if (row.chat_destination_id) return selected === row.chat_destination_id ? {} : { skip: 'The named webhook route changed after this delivery started' };
  if (!selected) return {};
  // Rows from an earlier version (or previously attempted through a legacy
  // connection) carry no proof they were ever intended for this named route.
  if (row.chat_destination_id === undefined || Number(row.attempt) > 0) return { skip: 'This delivery was not originally bound to the named webhook' };
  return { bind: selected };
}

/** Called in the same fenced write that verifies the active installation and marks the attempt running. */
export async function claimPluginDeliveryAttempt(trx: Knex.Transaction, scope: ClaimScope) {
  const { row, now, owner, leaseMs, event } = scope;
  const { pluginId, record } = scope.target;
  const chat = isChatNotification(scope.target, row);
  const installed = trx<PluginInstallationRow>('plugin_installations').where({ plugin_id: pluginId, installed_at: record.installedAt, enabled: true });
  const enabled = chat ? await installed.first() : await installed.first('plugin_id');
  if (!enabled) return null;
  const target = chat ? { ...scope.target, record: installationRecord(enabled as PluginInstallationRow) } : scope.target;
  if (chat && !effectivePluginPermissions(target.manifest, target.record).includes('events.read')) return null;
  const route = namedRouteAtClaim(target, row, event);
  await trx('plugin_dispatch').where({ plugin_id: pluginId, lease_owner: owner }).update({ lease_expires_at: now + leaseMs });
  const marked = await trx('plugin_deliveries').where({ id: row.id, status: row.status, attempt: row.attempt }).update({
    status: 'running', attempt: Number(row.attempt) + 1, started_at: now, finished_at: null,
    ...(route.bind && { chat_destination_id: route.bind }),
  });
  return marked === 1 ? { target, skip: route.skip } : null;
}

export function skippedNamedChatAttempt(reason: string, now: number): PluginHandlerRun {
  return { outcome: 'succeeded', timedOut: false, durationMs: 0, error: null, result: { skipped: 'destination_changed' }, logs: [{ level: 'info', message: reason, at: now }] };
}

/** Only the built-in handlers with known no-delivery results may turn a successful run into a terminal skip. */
export function isSkippedDeliveryAttempt(target: PluginInstallationTarget, row: PluginDeliveryRow, run: PluginHandlerRun): boolean {
  if (run.outcome !== 'succeeded') return false;
  const result = run.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  if (target.pluginId === 'webhooks' && row.handler === 'deliver') return Array.isArray(result.delivered) && result.delivered.length === 0;
  if (!isChatNotification(target, row)) return false;
  return result.skipped === 'not_selected' || result.skipped === 'muted'
    || result.skipped === 'destination_unavailable' || result.skipped === 'destination_changed' || result.skipped === 'destination_added_later';
}
