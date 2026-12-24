import type { PluginSettingValues } from './pluginInstallations.js';

export const SLACK_CHANNEL_ID = /^[CGD][A-Z0-9]{2,30}$/;
export const SLACK_USER_ID = /^[UW][A-Z0-9]{2,30}$/;
export const SLACK_USER_GROUP_ID = /^S[A-Z0-9]{2,30}$/;

/** Fixed setup hints shared by the authoritative Enable check and the UI steps. */
export const SLACK_SETUP = {
  webhook: 'Connect the Default webhook URL or save a webhook for a selected repository.',
  webhookRoute: 'Map a saved webhook in Repository destinations for an included repository, or connect Default.',
  token: 'Set the Slack app Bot token under Connect.',
  signing: 'Set the Slack app Signing secret under Connect to receive mentions.',
  channel: 'Set a valid Default channel or map a channel in Repository channels for an included repository.',
  runnerChannel: 'Set Default channel or deselect runner events under Events to post.',
  runnerWebhook: 'Connect the Default webhook URL or deselect runner events under Events to post.',
  inboundUser: 'List at least one valid Slack user or user group under Who may start tasks, or grant a reader or follow-up writer for a mapped repository.',
  inboundRoute: 'Map one Slack channel to exactly one included repository in Repository channels to receive mentions.',
} as const;

export const SLACK_CONNECT_HINTS: readonly string[] = [SLACK_SETUP.webhook, SLACK_SETUP.token, SLACK_SETUP.signing, SLACK_SETUP.runnerWebhook];
export const SLACK_CONFIGURE_HINTS: readonly string[] = [SLACK_SETUP.webhookRoute, SLACK_SETUP.channel, SLACK_SETUP.runnerChannel, SLACK_SETUP.inboundRoute, SLACK_SETUP.inboundUser];

/** Both setup and execution use the same fail-closed parsing of repository-scoped IDs. */
export function slackRepositoryGrantUsers(settings: PluginSettingValues, key: 'repositoryStatusUsers' | 'repositoryFollowupUsers', repository: string): string[] {
  const map = settings[key];
  if (!map || Array.isArray(map) || typeof map !== 'object') return [];
  const matches = Object.entries(map).filter(([name]) => name.toLowerCase() === repository.toLowerCase());
  if (matches.length !== 1 || typeof matches[0][1] !== 'string') return [];
  const ids = matches[0][1].trim().split(/[\s,]+/);
  return ids.every(id => SLACK_USER_ID.test(id)) ? ids : [];
}
