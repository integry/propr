import type { ReactNode } from 'react';
import { slackMentionsOnly, slackSetupWarnings } from './pluginUi';
import { Link } from 'react-router-dom';
import type { PluginManifestView, PluginView } from '../../api/pluginsApi';
import { PluginStep, type PluginStepDisplay } from './PluginBits';
import { runnerUseSummary } from './pluginSteps';
import { AGENTS_SETTINGS_PATH, buttonClass, commandTargets, EXTENSION_LIBRARY_PATH, mcpServersOf, RUNNERS_SETTINGS_PATH } from './pluginUi';
import type { PluginRunners } from './usePluginRunners';

const linkClass = 'font-medium text-teal-700 underline hover:text-teal-800';

function Part({ title, children, testId }: { title: string; children: ReactNode; testId?: string }) {
  return (
    <div data-testid={testId} className="space-y-1">
      <h3 className="font-medium text-slate-900">{title}</h3>
      {children}
    </div>
  );
}

/** Runner types: create a runner of the type, add it to an agent's runner list, and which runners do so far. */
function RunnerUse({ view, runners }: { view: PluginView; runners: PluginRunners }) {
  const providers = view.manifest?.contributes.runnerProviders ?? [];
  const use = runnerUseSummary(runners);
  return (
    <Part title="Run agents on it" testId="plugin-use-runners">
      <ol className="list-decimal space-y-1 pl-5">
        <li>
          Create a runner of type {providers.map((provider, index) => <span key={provider.id}>{index > 0 && ' or '}<strong>{provider.name}</strong></span>)} in{' '}
          <Link to={RUNNERS_SETTINGS_PATH} className={linkClass}>Settings → Runners</Link>.
        </li>
        <li>
          Add that runner to an agent&apos;s runner list in <Link to={AGENTS_SETTINGS_PATH} className={linkClass}>Settings → AI models &amp; reasoning</Link>.
          ProPR can use an enabled runner when it is eligible, preferring runners earlier in the list.
        </li>
      </ol>
      <p data-testid="plugin-runner-use" role="status" className={use.done ? 'text-teal-800' : 'text-amber-800'}>{use.summary}</p>
      {runners.runners && runners.runners.length > 0 && (
        <ul aria-label="Runners of this plugin" className="space-y-1">
          {runners.runners.map(runner => (
            <li key={runner.id} data-testid="plugin-runner" className="[overflow-wrap:anywhere]">
              <strong>{runner.name ?? runner.id}</strong>
              {runner.enabled ? '' : ' · disabled'} · {runner.usedBy.length ? `listed by ${runner.usedBy.join(', ')}` : 'no enabled agent lists it'}
            </li>
          ))}
        </ul>
      )}
    </Part>
  );
}

/** Commands, webhooks, ProPR events and automation templates: what starts the plugin's work. */
function TriggeredUses({ manifest, onShowWebhooks, mentionsOnly }: { manifest: PluginManifestView; mentionsOnly: boolean; onShowWebhooks: () => void }) {
  const { commands, webhooks, subscriptions, automationTemplates } = manifest.contributes;
  return (
    <>
      {commands.length > 0 && (
        <Part title="Commands">
          <ul className="list-disc space-y-1 pl-5">
            {commands.map(command => (
              <li key={command.name} className="[overflow-wrap:anywhere]">
                Comment <code className="font-mono font-semibold text-slate-900">/{command.name}</code> {commandTargets(command.where)}: {command.description}
              </li>
            ))}
          </ul>
        </Part>
      )}
      {webhooks.length > 0 && (
        <Part title="Webhooks">
          <p>Register each webhook URL at the service that sends it. The URLs are listed in step 2, Connect, next to the signing secret.</p>
          <button type="button" className={buttonClass} onClick={onShowWebhooks}>Show webhook URLs</button>
        </Part>
      )}
      {subscriptions.length > 0 && !mentionsOnly && (
        <Part title="ProPR events">
          <p className="[overflow-wrap:anywhere]">It reacts to {subscriptions.join(', ')} on its own.</p>
        </Part>
      )}
      {automationTemplates.length > 0 && (
        <Part title="Automation templates">
          <p>Start an automation from its templates in the <Link to="/automations" className={linkClass}>automation template catalog</Link>.</p>
        </Part>
      )}
    </>
  );
}

/**
 * Use it: what to do once the plugin is on, derived from its manifest's contributions. A runner type needs a runner
 * and an agent that lists it; MCP servers and skills apply by themselves; commands are typed in comments; webhooks need
 * their URL registered at the sending service; automation templates start automations.
 */
export function PluginUseStep({ step, view, runners, onShowWebhooks }: {
  step: PluginStepDisplay; view: PluginView; runners: PluginRunners;
  /** Opens the Connect step, where the webhook URLs are listed. */
  onShowWebhooks: () => void;
}) {
  const { manifest } = view;
  const enabled = Boolean(view.installation?.enabled);
  if (!manifest) return null;
  if (enabled && slackSetupWarnings(view).length) return <PluginStep step={step}><p>Complete Slack setup first.</p></PluginStep>;
  const { skills, commands, webhooks, subscriptions, automationTemplates } = manifest.contributes;
  const runnerTypes = manifest.contributes.runnerProviders?.length ?? 0;
  const servers = mcpServersOf(manifest).length;
  const nothing = !runnerTypes && !servers && !skills.length && !commands.length && !webhooks.length && !subscriptions.length && !automationTemplates.length;
  return (
    <PluginStep step={step}>
      {slackMentionsOnly(view) && <p>Receives Slack mentions. ProPR event notifications are off.</p>}
      {!enabled && <p className="text-amber-800">Turn the plugin on first (step 4). Then:</p>}
      {runnerTypes > 0 && (enabled ? <RunnerUse view={view} runners={runners} /> : (
        <Part title="Run agents on it" testId="plugin-use-runners">
          <p>Create a runner of its type in Settings → Runners, then add that runner to an agent&apos;s runner list.</p>
        </Part>
      ))}
      {(servers > 0 || skills.length > 0) && (
        <Part title="MCP servers and skills">
          <p>They apply to runs automatically while the plugin is on; nothing else to do. Narrow them per agent or repository in{' '}
            <Link to={EXTENSION_LIBRARY_PATH} className={linkClass}>Skills &amp; MCP servers</Link>.</p>
        </Part>
      )}
      <TriggeredUses manifest={manifest} onShowWebhooks={onShowWebhooks} mentionsOnly={slackMentionsOnly(view)} />
      {nothing && <p>It adds nothing to use yet.</p>}
    </PluginStep>
  );
}
