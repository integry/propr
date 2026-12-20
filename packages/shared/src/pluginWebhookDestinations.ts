import { PLUGIN_DESTINATION_LIMITS } from './pluginDestinationLimits.js';
import type { PluginSettingValues } from './pluginInstallations.js';
import { PluginSdkError } from './pluginSdk.js';
import { isInstanceEventStream, type RepositoryEvent } from './repositoryEvents.js';

/** Stable, opaque IDs for the newer destination records. Earlier connection names remain valid for earlier records. */
export const PLUGIN_WEBHOOK_DESTINATION_ID = /^destination-[a-f0-9]{24}$/;
export const OUTBOUND_WEBHOOK_PLUGIN_ID = 'webhooks';
/** Default admission policy; not the maximum runtime collection size. */
export const OUTBOUND_WEBHOOK_ENDPOINT_LIMIT = PLUGIN_DESTINATION_LIMITS.plugin_outbound_endpoint_limit.default;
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

/** The queued event's eligibility, applied both when choosing a target and immediately before sending. */
export function outboundWebhookEventSelected(endpoint: { events: readonly string[]; repositories: readonly string[]; startSeq?: number },
  event: Pick<RepositoryEvent, 'seq' | 'domain' | 'type' | 'repository'>): boolean {
  if ((endpoint.startSeq !== undefined && event.seq <= endpoint.startSeq) || !endpoint.events.includes(`${event.domain}.${event.type}`)) return false;
  if (isInstanceEventStream(event.repository)) return true;
  const repositories = endpoint.repositories.map(entry => entry.trim().toLowerCase()).filter(Boolean);
  return !repositories.length || repositories.includes(event.repository.toLowerCase());
}

/** The endpoint was withdrawn for this event, not refused by its provider. */
export class OutboundWebhookEventUnselected extends PluginSdkError {
  constructor() { super('not_found', 'The webhook endpoint no longer selects this event'); }
}

/** Runtime carries no secrets, only bounded configuration chosen by the trusted installation store. */
export function managedWebhookRuntime(settings: Readonly<PluginSettingValues>): WebhookEndpointRuntime[] {
  const values = settings[OUTBOUND_WEBHOOK_RUNTIME_KEY];
  if (!values || typeof values !== 'object' || Array.isArray(values)) return [];
  return Object.entries(values).slice(0, PLUGIN_DESTINATION_LIMITS.plugin_outbound_endpoint_limit.max).flatMap(([id, encoded]) => {
    if (!PLUGIN_WEBHOOK_DESTINATION_ID.test(id)) return [];
    try {
      const row = JSON.parse(encoded) as WebhookEndpointRuntime;
      if (row.id !== id || !Array.isArray(row.events) || !Array.isArray(row.repositories) || !Number.isSafeInteger(row.startSeq)) return [];
      return [row];
    } catch { return []; }
  });
}
