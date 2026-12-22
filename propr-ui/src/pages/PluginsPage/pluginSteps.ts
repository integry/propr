import { SLACK_CONFIGURE_HINTS, SLACK_CONNECT_HINTS } from '@propr/shared';
import type { PluginView } from '../../api/pluginsApi';
import { missingRequiredSettings, settingsOf } from './pluginSettingsUi';
import { commandTargets, formatWhen, mcpServersOf, neededConnections, slackMentionsOnly, slackSetupWarnings, usesRepositoryLimit } from './pluginUi';
import type { PluginRunners } from './usePluginRunners';

export type PluginStepKey = 'install' | 'connect' | 'configure' | 'enable' | 'use';

/** One setup step as the progress summary, the step itself and the header read it. */
export interface PluginStepStatus {
  key: PluginStepKey;
  number: number;
  title: string;
  done: boolean;
  /** One line: what was done, or what is still missing. */
  summary: string;
}

/** The DOM id of a step's heading button, which the progress summary moves focus to. */
export const pluginStepToggleId = (number: number) => `plugin-step-${number}-toggle`;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const list = (items: string[]) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

function installStep(view: PluginView): PluginStepStatus {
  const { installation } = view;
  const done = Boolean(installation) && !view.needsApproval;
  const summary = !installation ? 'Not installed yet.'
    : view.needsApproval ? 'An upgrade waits for approval of its new permissions.'
      : `Version ${installation.installedVersion} installed by administrator ${installation.installedBy} · ${formatWhen(installation.installedAt)}.`;
  return { key: 'install', number: 1, title: 'Install', done, summary };
}

function connectStep(view: PluginView): PluginStepStatus {
  const installed = Boolean(view.installation);
  if (view.outboundWebhookEndpoints) return {
    key: 'connect', number: 2, title: 'Connect', done: installed, summary: 'Signing secrets are managed with each endpoint in Configure.',
  };
  const slackHint = view.id === 'slack' ? view.enableBlockers.find(reason => SLACK_CONNECT_HINTS.includes(reason)) : undefined;
  if (slackHint) return { key: 'connect', number: 2, title: 'Connect', done: false, summary: slackHint };
  const needed = neededConnections(view);
  const missing = needed.filter(c => c.state !== 'connected');
  // A stored token the service refused afterwards is not done: setup has to replace it.
  const refused = view.connections.filter(c => c.state === 'connected' && c.refused);
  const done = installed && missing.length === 0 && refused.length === 0;
  const summary = !installed ? 'Install the plugin first.'
    : view.connections.length === 0 ? 'No connections needed.'
      : missing.length ? `Set ${list(missing.map(c => c.label))}.`
        : refused.length ? `Replace ${list(refused.map(c => c.label))}: the service refused it after it was saved.`
          : `${plural(view.connections.filter(c => c.state === 'connected').length, 'connection', 'connections')} set.`;
  return { key: 'connect', number: 2, title: 'Connect', done, summary };
}

function configureStep(view: PluginView): PluginStepStatus {
  const { installation, manifest } = view;
  if (view.outboundWebhookEndpoints) {
    const { endpoints } = view.outboundWebhookEndpoints;
    const ready = endpoints.filter(endpoint => endpoint.url && endpoint.hasSigningSecret).length;
    return { key: 'configure', number: 3, title: 'Configure', done: ready > 0,
      summary: ready > 0 ? plural(ready, 'signed endpoint ready.', 'signed endpoints ready.') : 'Add an endpoint with a signing secret.' };
  }
  const slackHint = view.id === 'slack' ? view.enableBlockers.find(reason => SLACK_CONFIGURE_HINTS.includes(reason)) : undefined;
  if (slackHint) return { key: 'configure', number: 3, title: 'Configure', done: false, summary: slackHint };
  const missing = missingRequiredSettings(view);
  const done = Boolean(installation) && missing.length === 0;
  if (!installation) return { key: 'configure', number: 3, title: 'Configure', done, summary: 'Install the plugin first.' };
  if (missing.length) return { key: 'configure', number: 3, title: 'Configure', done, summary: `Set ${list(missing)}.` };
  const settings = manifest ? Object.keys(settingsOf(manifest).properties).length : 0;
  const limit = installation.repositories ?? [];
  const parts = [settings ? 'Settings saved.' : 'No settings needed.'];
  if (limit.length) parts.push(`Limited to ${limit.join(', ')}.`);
  else if (manifest && usesRepositoryLimit(manifest)) parts.push('Applies in all repositories.');
  return { key: 'configure', number: 3, title: 'Configure', done, summary: parts.join(' ') };
}

function enableStep(view: PluginView): PluginStepStatus {
  const { installation } = view;
  const enabled = Boolean(installation?.enabled);
  const summary = enabled ? 'On.'
    : !installation ? 'Install the plugin first.'
      : view.enableBlockers.length ? 'Waiting for the steps above.' : 'Off. Turn it on to use it.';
  return { key: 'enable', number: 4, title: 'Enable', done: enabled, summary };
}

/** Only enabled runners that an enabled agent lists can make this step done. */
export function runnerUseSummary(runners: PluginRunners): { done: boolean; summary: string } {
  if (runners.error) return { done: false, summary: 'Which runners use it could not be read.' };
  if (!runners.runners) return { done: false, summary: 'Checking which runners use it…' };
  const configured = runners.runners.length;
  if (!configured) return { done: false, summary: 'No runner uses this plugin yet. Create one in Settings → Runners.' };
  const enabled = runners.runners.filter(runner => runner.enabled);
  const count = enabled.length;
  if (!count) return { done: false, summary: configured === 1
    ? 'The runner for this plugin is disabled. Enable it in Settings → Runners.'
    : 'All runners for this plugin are disabled. Enable one in Settings → Runners.' };
  const agents = [...new Set(enabled.flatMap(runner => runner.usedBy))];
  const which = count < configured ? 'enabled ' : '';
  const what = `${plural(count, `${which}runner uses`, `${which}runners use`)} this plugin`;
  return agents.length
    ? { done: true, summary: `${what}, listed by ${plural(agents.length, 'agent', 'agents')}: ${agents.join(', ')}.` }
    : { done: false, summary: `${what}, but no enabled agent lists ${count === 1 ? 'it' : 'them'} yet.` };
}

/** What the plugin does once it is on, in one line, for a plugin without a runner type. */
function readySummary(view: PluginView): string {
  if (slackMentionsOnly(view)) return 'Receives Slack mentions. ProPR event notifications are off.';
  const contributes = view.manifest?.contributes;
  if (!contributes) return 'Ready.';
  const parts: string[] = [];
  if (mcpServersOf(view.manifest!).length || contributes.skills.length) parts.push('Its MCP servers and skills apply to runs automatically.');
  const [command] = contributes.commands;
  if (command) parts.push(`Comment /${command.name} ${commandTargets(command.where)}.`);
  if (contributes.webhooks.length) parts.push('Give each service its webhook URL.');
  if (contributes.subscriptions.length) parts.push('It reacts to ProPR events on its own.');
  if (contributes.automationTemplates.length) parts.push('Start an automation from its templates.');
  return parts.length ? parts.join(' ') : 'Ready.';
}

function inUseStep(view: PluginView, runners: PluginRunners): PluginStepStatus {
  const step = { key: 'use' as const, number: 5, title: 'Use it' };
  if (!view.installation?.enabled) return { ...step, done: false, summary: 'Turn the plugin on first.' };
  if (slackSetupWarnings(view).length) return { ...step, done: false, summary: 'Complete Slack setup first.' };
  if (view.manifest?.contributes.runnerProviders?.length) return { ...step, ...runnerUseSummary(runners) };
  return { ...step, done: true, summary: readySummary(view) };
}

/** The five setup steps in order: Install → Connect → Configure → Enable → Use it. */
export function pluginStepStatuses(view: PluginView, runners: PluginRunners): PluginStepStatus[] {
  return [installStep(view), connectStep(view), configureStep(view), enableStep(view), inUseStep(view, runners)];
}

/** The first step still to do, or null once every step is done. */
export const currentStep = (steps: PluginStepStatus[]): PluginStepStatus | null => steps.find(step => !step.done) ?? null;
