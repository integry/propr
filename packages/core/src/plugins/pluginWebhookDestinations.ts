import { randomBytes } from 'node:crypto';
import type { Knex } from 'knex';
import { PLUGIN_WEBHOOK_DESTINATION_ID, type WebhookEndpointRuntime } from '@propr/shared';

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

export async function activeWebhookDestination(db: Knex, pluginId: string, installedAt: number, endpoint: WebhookEndpointRuntime) {
  const row = await db<PluginWebhookDestinationRow>(PLUGIN_WEBHOOK_DESTINATION_TABLE)
    .where({ plugin_id: pluginId, destination_id: endpoint.id, installed_at: installedAt, public_url: endpoint.url }).first('destination_id');
  return Boolean(row);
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
