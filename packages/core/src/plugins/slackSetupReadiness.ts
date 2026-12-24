import type { Knex } from 'knex';
import { CHAT_WEBHOOK_DEFAULT, PLUGIN_REPOSITORY_PATTERN, PLUGIN_WEBHOOK_DESTINATION_ID, SLACK_CHANNEL_ID, SLACK_USER_ID, SLACK_USER_GROUP_ID, SLACK_SETUP, slackRepositoryGrantUsers, chatRepositoryMapping,
  defaultPluginSettings, type PluginManifest, type PluginSettingValues } from '@propr/shared';
import { installationRecord, type PluginInstallationRow, type PluginSecretRow } from './pluginState.js';
import { storedWebhookDestinations } from './pluginWebhookDestinations.js';

const entries = (value: PluginSettingValues[string] | undefined) => value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [];
const normalized = (value: unknown) => typeof value === 'string' ? value.trim().toLowerCase() : '';

function channels(settings: PluginSettingValues) {
  return entries(settings.repositoryChannels).filter(([repo, value]) => PLUGIN_REPOSITORY_PATTERN.test(repo) && SLACK_CHANNEL_ID.test(normalized(value).toUpperCase()));
}

interface RouteScope {
  included: (repo: string) => boolean;
  canUseDefault: (usesDefault: (repo: string) => boolean) => boolean;
  wantsRunnerEvents: boolean;
}

function repositoryChannelEntry(settings: PluginSettingValues, repo: string) {
  return normalized(entries(settings.repositoryChannels).find(([name]) => name.toLowerCase() === repo.toLowerCase())?.[1]);
}

function appBlockers(settings: PluginSettingValues, has: (name: string) => boolean, scope: RouteScope, events: string[]): string[] {
  const hints: string[] = [];
  if (!has('bot-token')) hints.push(SLACK_SETUP.token);
  const mapped = channels(settings);
  if (!events.length) {
    if (!has('signing-secret')) hints.push(SLACK_SETUP.signing);
    const routable = mapped.filter(([repo, value]) => scope.included(repo) && mapped.filter(([, other]) => normalized(other) === normalized(value)).length === 1);
    if (!routable.length) hints.push(SLACK_SETUP.inboundRoute);
    const allowed = settings.allowedUsers;
    if (!(Array.isArray(allowed) && allowed.some(id => SLACK_USER_ID.test(normalized(id).toUpperCase()))) &&
      !SLACK_USER_GROUP_ID.test(normalized(settings.allowedUserGroup).toUpperCase()) &&
      !routable.some(([repo]) => slackRepositoryGrantUsers(settings, 'repositoryStatusUsers', repo).length || slackRepositoryGrantUsers(settings, 'repositoryFollowupUsers', repo).length)) hints.push(SLACK_SETUP.inboundUser);
    return hints;
  }
  const muted = (repo: string) => normalized(chatRepositoryMapping(settings, repo)) === 'none';
  if (SLACK_CHANNEL_ID.test(normalized(settings.defaultChannel).toUpperCase()) &&
      scope.canUseDefault(repo => !muted(repo) && !repositoryChannelEntry(settings, repo))) return hints;
  if (scope.wantsRunnerEvents) hints.push(SLACK_SETUP.runnerChannel);
  else if (!mapped.some(([repo]) => scope.included(repo) && !muted(repo) &&
      SLACK_CHANNEL_ID.test(repositoryChannelEntry(settings, repo).toUpperCase()))) hints.push(SLACK_SETUP.channel);
  return hints;
}

/** Installation-level setup only. No credential reads or delivery attempts; provider acceptance is a separate check. */
export async function slackSetupBlockers(db: Knex, manifest: PluginManifest | null, row: PluginInstallationRow, secrets: readonly PluginSecretRow[]): Promise<string[]> {
  if (manifest?.id !== 'slack') return [];
  const record = installationRecord(row);
  const settings = { ...defaultPluginSettings(manifest.settings), ...record.settings };
  const names = new Set(secrets.map(secret => secret.connection_name));
  const has = (name: string) => names.has(name);
  const repositories = record.repositories && new Set(record.repositories.map(repo => repo.toLowerCase()));
  const included = (repo: string) => !repositories || repositories.has(repo.toLowerCase());
  const events = Array.isArray(settings.events) ? settings.events : [];

  // An empty selection intentionally disables outgoing messages. Signed mentions
  // are independent of the delivery mode, so do not insist on a webhook URL.
  const scope = {
    included,
    canUseDefault: (usesDefault: (repo: string) => boolean) => events.some(kind => kind.startsWith('runner.')) || !repositories || [...repositories].some(usesDefault),
    wantsRunnerEvents: events.some(kind => kind.startsWith('runner.')),
  };
  if (settings.mode === 'app' || !events.length) return appBlockers(settings, has, scope, events);
  if (has(CHAT_WEBHOOK_DEFAULT) && scope.canUseDefault(repo => {
    const route = normalized(chatRepositoryMapping(settings, repo));
    return !route || route === CHAT_WEBHOOK_DEFAULT;
  })) return [];
  if (scope.wantsRunnerEvents) return [SLACK_SETUP.runnerWebhook];
  const legacy = manifest.connections.map(connection => connection.name).filter(name => /^webhook-[234]$/.test(name) && has(name));
  const named = (await storedWebhookDestinations(db, 'slack', Number(row.installed_at))).filter(
    target => target.public_url === null && PLUGIN_WEBHOOK_DESTINATION_ID.test(target.destination_id) && has(target.destination_id),
  ).map(target => target.destination_id);
  const ready = new Set([...legacy, ...named]);
  if (!ready.size) return [SLACK_SETUP.webhook];
  const mapped = entries(settings.repositoryDestinations).some(([repo]) => PLUGIN_REPOSITORY_PATTERN.test(repo) &&
    included(repo) && ready.has(normalized(chatRepositoryMapping(settings, repo))));
  return mapped ? [] : [SLACK_SETUP.webhookRoute];
}
