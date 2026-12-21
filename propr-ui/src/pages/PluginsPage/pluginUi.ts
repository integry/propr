import { neededPluginOAuthConnections, pluginConnectionNeeded, SLACK_CONFIGURE_HINTS, SLACK_CONNECT_HINTS, type PublicPluginMcpServer } from '@propr/shared';
import type { PluginManifestView, PluginView } from '../../api/pluginsApi';
import { formatDateTime } from '../../utils/dateFormat';

export { buttonClass, dangerButtonClass, inputClass, primaryButtonClass } from '../SettingsPage/extensions/extensionUi';

export { canManagePlugins } from '../SettingsPage/settingsPermissions';

/** Where an enabled plugin's managed items are listed and edited. */
export const EXTENSION_LIBRARY_PATH = '/settings?tab=agent-extensions';
/** Settings → Runners, where a runner of a plugin's runner type is created. */
export const RUNNERS_SETTINGS_PATH = '/settings?tab=runners';
/** Settings → AI models & reasoning, where each agent's runner list is edited. */
export const AGENTS_SETTINGS_PATH = '/settings?tab=models';
export const PLUGINS_PATH = '/plugins';
export const pluginPath = (id: string) => `${PLUGINS_PATH}/${encodeURIComponent(id)}`;

export const CATEGORY_LABELS: Record<PluginManifestView['category'], string> = {
  messaging: 'Messaging', 'issue-tracking': 'Issue tracking', observability: 'Observability',
  deployment: 'Deployment', context: 'Context', other: 'Other',
};

export type PluginBadge = 'not_installed' | 'enabled' | 'off' | 'needs_connection' | 'needs_approval' | 'degraded';
export const BADGES: Record<PluginBadge, { label: string; className: string }> = {
  not_installed: { label: 'Not installed', className: 'bg-slate-100 text-slate-700' },
  enabled: { label: 'Enabled', className: 'bg-teal-50 text-teal-800' },
  off: { label: 'Off', className: 'bg-slate-200 text-slate-700' },
  needs_connection: { label: 'Needs connection', className: 'bg-amber-100 text-amber-900' },
  needs_approval: { label: 'Needs approval', className: 'bg-amber-100 text-amber-900' },
  degraded: { label: 'Degraded', className: 'bg-red-50 text-red-800' },
};

/**
 * The connections the plugin needs to work: required to enable, a needed
 * `oauth` sign-in, or a sign-in whose refresh failed. Optional connections
 * (extra webhook destinations, another mode's secrets, an optional sign-in)
 * left unset are not counted.
 */
export function neededConnections(view: PluginView): PluginView['connections'] {
  const oauth = view.manifest ? neededPluginOAuthConnections(view.manifest.connections, mcpServersOf(view.manifest)) : [];
  return view.connections.filter(c => pluginConnectionNeeded(c, oauth));
}
export const slackSetupWarnings = (view: PluginView) => view.id === 'slack'
  ? view.enableBlockers.filter(reason => SLACK_CONNECT_HINTS.includes(reason) || SLACK_CONFIGURE_HINTS.includes(reason)) : [];
export const slackMentionsOnly = (view: PluginView) => view.id === 'slack' &&
  Array.isArray(view.installation?.settings.events) && view.installation.settings.events.length === 0;

const disconnected = (view: PluginView) => view.outboundWebhookEndpoints
  ? !view.outboundWebhookEndpoints.endpoints.some(endpoint => endpoint.url && endpoint.hasSigningSecret)
  : neededConnections(view).some(c => c.state !== 'connected');

/**
 * The one state badge of a plugin. An upgrade awaiting approval wins; an
 * enabled plugin missing a needed connection, or no longer in the registry,
 * is degraded; a disabled one missing a needed connection needs it.
 */
export function pluginBadge(view: PluginView): PluginBadge {
  if (!view.installation) return 'not_installed';
  if (view.needsApproval) return 'needs_approval';
  if (!view.available) return 'degraded';
  if (view.installation.enabled) return disconnected(view) || slackSetupWarnings(view).length ? 'degraded' : 'enabled';
  if (view.id === 'slack' && view.enableBlockers.some(reason => SLACK_CONNECT_HINTS.includes(reason))) return 'needs_connection';
  return disconnected(view) ? 'needs_connection' : 'off';
}

/** Only `https` URLs become links; anything else from a manifest is shown as text or not at all. */
export function safeHttpsUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try { return new URL(value).protocol === 'https:' ? value : null; } catch { return null; }
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
export const mcpServersOf = (manifest: PluginManifestView) => manifest.contributes.mcpServers as unknown as PublicPluginMcpServer[];
export type PluginPackageSecretServer = Extract<PublicPluginMcpServer, { kind: 'package' }>;
/** Package servers that hand secret variables to the task container. */
export const packageSecretServers = (manifest: PluginManifestView): PluginPackageSecretServer[] =>
  mcpServersOf(manifest).flatMap(server => (server.kind === 'package' && server.secretEnv.length ? [server] : []));

type PluginCommandView = PluginManifestView['contributes']['commands'][number];
/** One command in plain words: what it does, and that write access stays off until an administrator allows it. */
function commandLine(command: PluginCommandView): string {
  const parts = [`Adds the /${command.name} command`];
  if (command.kind === 'handler') parts.push('which calls the plugin\'s handler and starts no task');
  if (command.shared) parts.push(`a name other plugins may offer too (its specific command: ${command.specific.map(name => `/${name}`).join(', ')})`);
  const line = parts.join(', ');
  return command.needsWrite
    ? `${line}. It can use write access: off until an administrator switches on "Allow this command to use write access" after installing, and then only for commenters with write permission on the repository`
    : line;
}

/** A specific command is already named in the shared command's line. Keep it separate whenever its visible behavior differs. */
function commandsToDescribe(commands: PluginCommandView[]): PluginCommandView[] {
  const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every(item => b.includes(item));
  return commands.filter(command => command.shared || !commands.some(shared => shared.shared
    && shared.specific.includes(command.name)
    && shared.description === command.description && shared.kind === command.kind && shared.needsWrite === command.needsWrite
    && sameSet(shared.where, command.where) && sameSet(shared.skills, command.skills) && sameSet(shared.servers, command.servers)));
}

/** A setting's label as the manifest names it, or its key. */
function settingLabel(manifest: PluginManifestView, key: string): string {
  const setting = (manifest.settings.properties as Record<string, { label?: unknown } | undefined>)[key];
  return typeof setting?.label === 'string' ? setting.label : key;
}

/** What a plugin adds, in plain words, generated from its manifest. */
export function describePluginContributions(manifest: PluginManifestView): string[] {
  const servers = mcpServersOf(manifest);
  const remote = servers.filter(s => s.kind === 'https');
  const read = remote.filter(s => s.capability === 'read').length;
  const write = remote.length - read;
  const local = servers.filter(s => s.kind === 'package').length;
  const { skills, automationTemplates, commands, subscriptions, webhooks } = manifest.contributes;
  const runnerProviders = manifest.contributes.runnerProviders ?? [];
  const lines: string[] = [];
  if (read) lines.push(`Adds ${count(read, 'MCP server', 'MCP servers')} the agent can read from`);
  if (write) lines.push(`Adds ${count(write, 'MCP server', 'MCP servers')} the agent can read from and write to`);
  if (local) lines.push(`Runs ${count(local, 'local server', 'local servers')} inside the task container`);
  if (skills.length) lines.push(`Adds ${count(skills.length, 'skill', 'skills')} the agent reads when relevant: ${skills.join(', ')}`);
  if (automationTemplates.length) lines.push(`Adds ${count(automationTemplates.length, 'automation template', 'automation templates')}: ${automationTemplates.join(', ')}`);
  for (const command of commandsToDescribe(commands)) lines.push(commandLine(command));
  if (subscriptions.length) lines.push(`Receives ProPR events: ${subscriptions.join(', ')}`);
  if (webhooks.length) lines.push(`Receives ${count(webhooks.length, 'webhook', 'webhooks')} from a service`);
  for (const provider of runnerProviders) {
    const what = provider.mode === 'ephemeral' ? 'containers or sandboxes that each run one task' : 'machines that each run several tasks';
    lines.push(`Adds the runner type ${provider.name}: starts billable ${what} on its service, which receive repository and agent credentials`);
  }
  if (manifest.outboundHosts.length) lines.push(`Sends requests to ${manifest.outboundHosts.join(', ')}`);
  const urlSettings = (manifest.outboundHostsFromSettings ?? []).map(key => settingLabel(manifest, key));
  if (urlSettings.length) lines.push(`Sends requests to the hosts of the URLs you enter in ${urlSettings.join(', ')}, and nowhere else`);
  const webhookHosts = [...new Set(manifest.connections.flatMap(c => c.secretUrl?.hosts ?? []))];
  if (webhookHosts.length) lines.push(`Posts to the webhook URLs you enter under Connections, which must be on ${webhookHosts.join(', ')}`);
  return lines.length ? lines : ['Adds nothing the agent uses yet'];
}

/**
 * Whether the installation's repository limit changes anything the plugin does. It narrows the managed MCP servers
 * and skills, where its commands answer, and which repositories' events, webhook handlers and `ctx.propr` calls
 * reach. Runner providers place runs by runner and automation templates by automation, so neither reads it.
 */
export function usesRepositoryLimit(manifest: PluginManifestView): boolean {
  const { mcpServers, skills, commands, subscriptions, webhooks } = manifest.contributes;
  return [mcpServers, skills, commands, subscriptions, webhooks].some(items => items.length > 0);
}

type PluginCommandWhere = PluginCommandView['where'];
/** Where a command is typed, in plain words. */
export function commandTargets(where: PluginCommandWhere): string {
  const onPulls = where.includes('pull_request'); const onIssues = where.includes('issue');
  return onPulls && onIssues ? 'in pull request and issue comments' : onIssues ? 'in issue comments' : 'in pull request comments';
}

/** The acknowledgement text of one package server: its package, exact version and variable names. */
export function secretAcknowledgementText(server: { package: string; version: string; secretEnv: string[] }) {
  const variables = server.secretEnv.join(', ');
  return `I understand that ${server.package}@${server.version} receives ${server.secretEnv.length === 1 ? 'the secret variable' : 'the secret variables'} ${variables}, `
    + 'and that they are readable by the agent CLI, its shell tools and repository setup scripts inside the task container.';
}

export const formatWhen = (at: number) => formatDateTime(at);
