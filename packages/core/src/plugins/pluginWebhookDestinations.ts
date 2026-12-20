import { randomBytes } from 'node:crypto';
import type { Knex } from 'knex';
import {
  isInstanceEventStream, legacyWebhookEndpoint, legacyWebhookSlot, outboundWebhookEventSelected, OutboundWebhookEventUnselected,
  PLUGIN_WEBHOOK_DESTINATION_ID, PluginSdkError, type PluginSettingValues, type RepositoryEvent, type WebhookEndpointRuntime,
} from '@propr/shared';
import { requireInstallation, type PluginStateWriteGuard } from './pluginStateStore.js';

export const PLUGIN_WEBHOOK_DESTINATION_TABLE = 'plugin_webhook_destinations';

export interface PluginWebhookDestinationRow {
  plugin_id: string;
  destination_id: string;
  installed_at: number;
  created_at: number;
  start_seq: number;
  public_url: string | null;
  display_name: string | null;
  events: string;
  repositories: string;
}

export const nextPluginWebhookDestinationId = () => `destination-${randomBytes(12).toString('hex')}`;

export async function storedWebhookDestinations(db: Knex, pluginId: string, installedAt: number) {
  // Older database fixtures and the pre-migration process may still see only the legacy slots.
  if (!await db.schema.hasTable(PLUGIN_WEBHOOK_DESTINATION_TABLE)) return [];
  return db<PluginWebhookDestinationRow>(PLUGIN_WEBHOOK_DESTINATION_TABLE)
    .where({ plugin_id: pluginId, installed_at: installedAt }).orderBy('created_at').orderBy('destination_id');
}

/**
 * Re-read the same installation, endpoint and actual queued event together.
 * A removed/deselected endpoint is skipped; a still-selected endpoint whose
 * URL was repaired is retried using its current URL and the original ID.
 */
export async function authorizeOutboundWebhookEvent(db: Knex, input: {
  pluginId: string; installation: PluginStateWriteGuard; endpoint: { id: string; url: string };
  event: RepositoryEvent; legacySettings: (current: PluginSettingValues) => PluginSettingValues;
}) {
  const { pluginId, installation, endpoint, event, legacySettings } = input;
  await db.transaction(async trx => {
    const authority = await requireInstallation(trx, pluginId, installation);
    if (!authority.enabled) throw new PluginSdkError('unavailable', 'The plugin is disabled');
    if (authority.repositories && !isInstanceEventStream(event.repository) &&
      !authority.repositories.some(repo => repo.toLowerCase() === event.repository.toLowerCase())) throw new OutboundWebhookEventUnselected();

    const slot = legacyWebhookSlot(endpoint.id);
    let current;
    if (slot) {
      const row = await trx('plugin_installations').where({ plugin_id: pluginId }).first<{ settings: string }>('settings');
      current = row && legacyWebhookEndpoint(legacySettings(JSON.parse(row.settings) as PluginSettingValues), slot);
    } else {
      const row = await trx<PluginWebhookDestinationRow>(PLUGIN_WEBHOOK_DESTINATION_TABLE)
        .where({ plugin_id: pluginId, destination_id: endpoint.id, installed_at: installation.installedAt }).first();
      current = row && publicWebhookDestination(row);
    }
    if (!current?.url || !outboundWebhookEventSelected(current, event)) throw new OutboundWebhookEventUnselected();
    if (current.url !== endpoint.url) throw new PluginSdkError('unavailable', 'The webhook endpoint URL changed; retry with the current URL');
  });
}

const stringList = (raw: string): string[] => {
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value) || !value.every(entry => typeof entry === 'string')) throw new TypeError('Invalid destination filters');
  return value;
};

export function publicWebhookDestination(row: PluginWebhookDestinationRow): WebhookEndpointRuntime | null {
  if (!PLUGIN_WEBHOOK_DESTINATION_ID.test(row.destination_id) || row.public_url === null) return null;
  const startSeq = Number(row.start_seq);
  if (!Number.isSafeInteger(startSeq) || startSeq < 0) return null;
  try {
    return { id: row.destination_id, url: row.public_url, events: stringList(row.events), repositories: stringList(row.repositories), startSeq };
  } catch { return null; }
}
