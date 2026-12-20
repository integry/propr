import { CHAT_WEBHOOK_DEFAULT } from '@propr/shared';
import type { PluginView } from '../../api/pluginsApi';
import type { SettingChoice } from './usePluginSettingChoices';

const LEGACY = /^webhook-[234]$/;

function mappedValues(view: PluginView): string[] {
  const map = view.installation?.settings.repositoryDestinations;
  return map && typeof map === 'object' && !Array.isArray(map)
    ? Object.values(map).flatMap(value => typeof value === 'string' ? [value.trim().toLowerCase()] : []) : [];
}

/** Leave existing servers and older APIs on their previous connection UI. */
export function chatWebhookMode(view: PluginView): boolean {
  return Boolean(view.chatWebhookDestinations && !(view.id === 'slack' && view.installation?.settings.mode === 'app'));
}

export function chatWebhookConnections(view: PluginView) {
  if (!view.chatWebhookDestinations) return view.connections;
  const mapped = mappedValues(view);
  return view.connections.filter(connection => !LEGACY.test(connection.name) || connection.state === 'connected' || mapped.includes(connection.name));
}

export function chatRoutingOptions(view: PluginView): SettingChoice[] | undefined {
  const list = view.chatWebhookDestinations;
  if (!list) return;
  return [
    { value: CHAT_WEBHOOK_DEFAULT, label: chatWebhookMode(view) ? 'Default webhook' : 'Use Slack channel routing' },
    ...chatWebhookConnections(view).flatMap(connection => LEGACY.test(connection.name)
      ? [{ value: connection.name, label: `${connection.label}${connection.state === 'connected' ? ' (legacy)' : ' (not connected)'}` }] : []),
    ...list.destinations.map(destination => ({ value: destination.id, label: destination.name })),
    { value: 'none', label: 'None (mute)' },
  ];
}
