import type { PluginSettingValues } from './pluginInstallations.js';

/** Stable, opaque IDs for the newer destination records. Earlier connection names remain valid for earlier records. */
export const PLUGIN_WEBHOOK_DESTINATION_ID = /^destination-[a-f0-9]{24}$/;
export const OUTBOUND_WEBHOOK_PLUGIN_ID = 'webhooks';
export const OUTBOUND_WEBHOOK_ENDPOINT_LIMIT = 8;
export const OUTBOUND_WEBHOOK_LEGACY_SLOTS = [1, 2, 3] as const;

/** Internal runtime setting: a trusted projection of the installed plugin's non-secret endpoint records. */
export const OUTBOUND_WEBHOOK_RUNTIME_KEY = 'managedWebhookEndpoints';

export interface OutboundWebhookEndpoint {
  id: string;
  url: string;
  events: string[];
  repositories: string[];
  hasSigningSecret: boolean;
}

export interface OutboundWebhookEndpointList {
  endpoints: OutboundWebhookEndpoint[];
  eventOptions: string[];
  limit: number;
}

export interface OutboundWebhookEndpointInput {
  url: string;
  events: string[];
  repositories: string[];
  /** Omit to keep the current value; this field is never returned. */
  signingSecret?: string;
}

export interface WebhookEndpointRuntime {
  id: string;
  url: string;
  events: string[];
  repositories: string[];
  startSeq: number;
}

export const legacyWebhookSlot = (id: string) => OUTBOUND_WEBHOOK_LEGACY_SLOTS.find(slot => id === `target-${slot}`);
export const outboundWebhookConnection = (id: string) => `${id}-secret`;

export function legacyWebhookEndpoint(settings: Readonly<PluginSettingValues>, slot: typeof OUTBOUND_WEBHOOK_LEGACY_SLOTS[number]) {
  const values = (suffix: string) => {
    const value = settings[`target${slot}${suffix}`];
    return Array.isArray(value) ? value : [];
  };
  const url = settings[`target${slot}Url`];
  return { id: `target-${slot}`, url: typeof url === 'string' ? url : '', events: values('Events'), repositories: values('Repositories') };
}

/** Runtime carries no secrets, only bounded configuration chosen by the trusted installation store. */
export function managedWebhookRuntime(settings: Readonly<PluginSettingValues>): WebhookEndpointRuntime[] {
  const values = settings[OUTBOUND_WEBHOOK_RUNTIME_KEY];
  if (!values || typeof values !== 'object' || Array.isArray(values)) return [];
  return Object.entries(values).slice(0, OUTBOUND_WEBHOOK_ENDPOINT_LIMIT).flatMap(([id, encoded]) => {
    if (!PLUGIN_WEBHOOK_DESTINATION_ID.test(id)) return [];
    try {
      const row = JSON.parse(encoded) as WebhookEndpointRuntime;
      if (row.id !== id || !Array.isArray(row.events) || !Array.isArray(row.repositories) || !Number.isSafeInteger(row.startSeq)) return [];
      return [row];
    } catch { return []; }
  });
}
