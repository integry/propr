import { PLUGIN_DESTINATION_LIMITS } from './pluginDestinationLimits.js';
import type { PluginSettingValues } from './pluginInstallations.js';
import { PLUGIN_WEBHOOK_DESTINATION_ID } from './pluginWebhookDestinations.js';

export const CHAT_WEBHOOK_PLUGIN_IDS = ['slack', 'discord', 'teams'] as const;
export const CHAT_WEBHOOK_DEFAULT = 'default-webhook';
export const CHAT_WEBHOOK_RUNTIME_KEY = 'managedChatDestinations';
/** Default admission policy; not the maximum runtime collection size. */
export const CHAT_WEBHOOK_DESTINATION_LIMIT = PLUGIN_DESTINATION_LIMITS.plugin_chat_destination_limit.default;
export const CHAT_WEBHOOK_NAME_MAX = 64;

export const isChatWebhookPlugin = (id: string) => CHAT_WEBHOOK_PLUGIN_IDS.some(pluginId => id === pluginId);

/** Write-only URL. The installation view returns only public display metadata. */
export interface ChatWebhookDestinationInput { name: string; url: string }
export interface ChatWebhookDestination { id: string; name: string }
export interface ChatWebhookDestinationList { destinations: ChatWebhookDestination[]; limit: number }

export interface ChatWebhookRuntime { id: string; startSeq: number }

export function chatRepositoryMapping(settings: Readonly<PluginSettingValues>, repository: string): unknown {
  const map = settings.repositoryDestinations;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return;
  const key = repository.toLowerCase();
  return Object.entries(map).find(([name]) => name.toLowerCase() === key)?.[1];
}

/** Internal projection from the installation store; URLs and names are never supplied to handlers. */
export function managedChatRuntime(settings: Readonly<PluginSettingValues>): ChatWebhookRuntime[] {
  const values = settings[CHAT_WEBHOOK_RUNTIME_KEY];
  if (!values || typeof values !== 'object' || Array.isArray(values)) return [];
  return Object.entries(values).slice(0, PLUGIN_DESTINATION_LIMITS.plugin_chat_destination_limit.max).flatMap(([id, encoded]) => {
    if (!PLUGIN_WEBHOOK_DESTINATION_ID.test(id) || typeof encoded !== 'string' || !/^[0-9]{1,16}$/.test(encoded)) return [];
    const startSeq = Number(encoded);
    return Number.isSafeInteger(startSeq) ? [{ id, startSeq }] : [];
  });
}
