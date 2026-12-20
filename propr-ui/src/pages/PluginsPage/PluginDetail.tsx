import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { PageHeading } from '../../components/ui/PageHeading';
import type { PluginHealthView, PluginView } from '../../api/pluginsApi';
import { PluginConfigureStep } from './PluginConfigureStep';
import { PluginConnections } from './PluginConnections';
import { PluginActivity, PluginHealthBadge } from './PluginActivity';
import { PluginCommandSettings } from './PluginCommandSettings';
import { PluginContributions } from './PluginContributions';
import { PluginEnableStep } from './PluginEnableStep';
import { PluginInstallStep } from './PluginInstallStep';
import { PluginUninstall } from './PluginUninstall';
import { ExternalLink, PluginBrandAttributions, PluginCategory, NotionIntegrationBadge, PluginMark, PluginProviderName, PluginStateBadge, PluginStep, type PluginStepDisplay } from './PluginBits';
import { PluginProgress } from './PluginProgress';
import { currentStep, pluginStepStatuses, pluginStepToggleId, type PluginStepKey, type PluginStepStatus } from './pluginSteps';
import { PluginUseStep } from './PluginUseStep';
import { usePluginRunners, type PluginRunners } from './usePluginRunners';
import { buttonClass, PLUGINS_PATH, safeHttpsUrl } from './pluginUi';
import { usePluginDetail } from './usePluginDetail';
import { usePluginActivity } from './usePluginActivity';
import { isOfficialPlugin, pluginPresentation } from './pluginPresentation';

const back = (
  <Link to={PLUGINS_PATH} className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-teal-700 hover:text-teal-800 sm:min-h-0">
    <ArrowLeft aria-hidden="true" className="h-4 w-4" /> All plugins
  </Link>
);

const focusStep = (number: number) => document.getElementById(pluginStepToggleId(number))?.focus();

/**
 * Expand the first unfinished step and keep connection check results visible. A step the administrator opens or closes
 * keeps that choice. When a step collapses and takes focus with it, move focus to the next step or keep it on
 * the completed step's heading if setup is finished.
 */
function useStepDisplays(view: PluginView | null, runners: PluginRunners, signingIn: boolean) {
  const [chosen, setChosen] = useState<Partial<Record<PluginStepKey, boolean>>>({});
  const steps = view ? pluginStepStatuses(view, runners) : [];
  const current = currentStep(steps);
  const hasCheckResult = view?.connections.some(connection => connection.state === 'connected' && connection.check);
  const expanded = (step: PluginStepStatus) => chosen[step.key] ?? (
    step.key === current?.key || (step.key === 'connect' && (signingIn || !!hasCheckResult))
  );
  const display = (step: PluginStepStatus): PluginStepDisplay => ({
    ...step, expanded: expanded(step), current: step.key === current?.key,
    onToggle: () => setChosen(values => ({ ...values, [step.key]: !expanded(step) })),
  });
  const open = useCallback((step: PluginStepStatus) => {
    setChosen(values => ({ ...values, [step.key]: true }));
    setTimeout(() => focusStep(step.number), 0);
  }, []);
  // The pending mutation can disable the focused control before collapsing its panel, leaving body focused by the time the effect runs.
  const lastFocusedPanel = useRef<string | null>(null);
  useEffect(() => {
    const rememberPanel = (event: FocusEvent) => {
      if (!(event.target instanceof HTMLElement) || event.target === document.body) return;
      lastFocusedPanel.current = event.target.closest('[id^="plugin-step-"][id$="-body"]')?.id ?? null;
    };
    document.addEventListener('focusin', rememberPanel);
    return () => document.removeEventListener('focusin', rememberPanel);
  }, []);
  // Undefined until the plugin is read: the first current step of a page load takes no focus.
  const currentNumber = view ? current?.number ?? null : undefined;
  const previous = useRef(currentNumber);
  useEffect(() => {
    const previousNumber = previous.current;
    if (previousNumber === currentNumber) return;
    previous.current = currentNumber;
    if (previousNumber === undefined) return;
    const active = document.activeElement;
    if (active && active !== document.body && !active.closest('[hidden]')) return;
    if (typeof currentNumber === 'number') {
      focusStep(currentNumber);
      return;
    }
    if (currentNumber !== null || typeof previousNumber !== 'number') return;
    const completed = document.getElementById(pluginStepToggleId(previousNumber));
    const panelId = completed?.getAttribute('aria-controls');
    // Do not move focus on a background completion, or away from a step the administrator chose to leave open.
    if (panelId && lastFocusedPanel.current === panelId && document.getElementById(panelId)?.hidden) completed?.focus();
  }, [currentNumber]);
  const byKey = Object.fromEntries(steps.map(step => [step.key, display(step)])) as Record<PluginStepKey, PluginStepDisplay>;
  return { steps, current, byKey, open, keepConfigureOpen: () => setChosen(values => ({ ...values, configure: true })) };
}

/** The one-line state under the title: the next step to do and why, or that the plugin is set up. */
function NextStep({ current, use }: { current: PluginStepStatus | null; use: PluginStepStatus | undefined }) {
  return (
    <p data-testid="plugin-next-step" className="text-sm text-slate-800 [overflow-wrap:anywhere]">
      {current
        ? <><span className="font-semibold">Next: {current.number}. {current.title}.</span> {current.summary}</>
        : <><span className="font-semibold">Set up.</span> {use?.summary}</>}
    </p>
  );
}

function PluginDetailHeader({ view, health, canSetUp }: { view: PluginView; health?: PluginHealthView; canSetUp: boolean }) {
  const { manifest } = view;
  const homepage = safeHttpsUrl(manifest?.homepage);
  const presentation = manifest ? pluginPresentation(manifest) : null;
  return (
    <header className="flex gap-3">
      <PluginMark id={view.id} />
      <div className="min-w-0 space-y-1">
        <PageHeading className="flex flex-wrap items-center gap-2">
          <span className="[overflow-wrap:anywhere]"><PluginProviderName id={view.id} name={manifest?.name ?? view.id} /></span>
          <PluginStateBadge view={view} />
          {view.installation && <PluginHealthBadge health={health} />}
        </PageHeading>
        {presentation && <p className="text-sm text-slate-600 [overflow-wrap:anywhere]">{presentation.summary}</p>}
        <p className="flex flex-wrap gap-x-3 text-xs text-slate-500">
          {manifest && <PluginCategory category={manifest.category} />}
          {manifest && <span>Version {manifest.version}</span>}
          {homepage && <ExternalLink href={homepage}>{manifest && isOfficialPlugin(manifest.id) ? 'Setup guide' : 'Homepage'}</ExternalLink>}
        </p>
        {presentation?.note && <p className="text-sm text-slate-700 [overflow-wrap:anywhere]">{presentation.note}</p>}
        {view.id === 'notion' && <div className="pt-1"><NotionIntegrationBadge /></div>}
        {!canSetUp && <p className="text-sm text-amber-800">
          This plugin is no longer in this ProPR version.
          {view.installation?.enabled ? ' It can only be disabled or uninstalled.' : view.installation && ' It can only be uninstalled.'}
        </p>}
      </div>
    </header>
  );
}

/**
 * One plugin: its header (one state badge, with Degraded or Paused delivery health, and the next step to do), the setup
 * progress, the five steps in a fixed order with only the current one expanded, what it added, its command settings,
 * its activity and uninstall. A plugin that is no longer available has maintenance actions, not setup steps.
 */
export function PluginDetail({ id }: { id: string }) {
  const detail = usePluginDetail(id);
  const { view } = detail;
  const activity = usePluginActivity(id, Boolean(view?.installation));
  const runners = usePluginRunners(view);
  const canSetUp = Boolean(view?.available && view.manifest);
  const { steps, current, byKey, open, keepConfigureOpen } = useStepDisplays(canSetUp ? view : null, runners, Boolean(detail.signIn));
  if (!view) {
    return (
      <div className="space-y-4">
        {back}
        {detail.loadError ? <p role="alert" className="rounded-md bg-red-50 p-3 text-sm text-red-800">{detail.loadError}</p> : <p className="text-sm text-slate-500">Loading the plugin…</p>}
      </div>
    );
  }
  const installationKey = view.installation ? `installed:${view.installation.installedAt}` : 'not-installed';
  return (
    <div className="space-y-4">
      {back}
      <PluginDetailHeader view={view} health={activity.activity?.health} canSetUp={canSetUp} />
      {canSetUp && <>
        <NextStep current={current} use={steps.find(step => step.key === 'use')} />
        <PluginProgress steps={steps} current={current} onOpen={open} />
      </>}
      {detail.errors.general && <p role="alert" className="rounded-md bg-red-50 p-3 text-sm text-red-800 [overflow-wrap:anywhere]">{detail.errors.general}</p>}
      {detail.notice && <p role="status" className="text-sm text-teal-800">{detail.notice}</p>}
      {canSetUp ? <>
        <PluginInstallStep key={`install:${installationKey}`} step={byKey.install} view={view} busy={detail.busy} onInstall={acks => void detail.install(acks)} onApprove={acks => void detail.approve(acks)} />
        {view.outboundWebhookEndpoints ? <PluginStep step={byKey.connect}>
          <p className="text-sm text-slate-600">Set each signing secret next to its endpoint in Configure.</p>
        </PluginStep> : <PluginConnections step={byKey.connect} view={view} chatActions={{
          busy: detail.busy, error: detail.errors.chatDestination, clearError: detail.clearChatDestinationError,
          add: detail.addChatDestination, remove: detail.removeChatDestination,
        }} actions={{
          redirectUri: detail.redirectUri, busy: detail.busy, oauthBusy: detail.oauthBusy,
          signIn: detail.signIn, onRefreshSignIn: () => void detail.refreshSignIn(),
          onConnect: name => void detail.connectOAuth(name), onDisconnect: name => void detail.disconnectOAuth(name), onSetSecret: detail.setSecret,
          secretError: name => (detail.secretError?.name === name ? detail.secretError.message : undefined),
        }} />}
        <PluginConfigureStep step={byKey.configure} view={view} busy={detail.busy} settingsError={detail.errors.settings} onSaveSettings={detail.setSettings} onSaveRepositories={detail.setRepositories}
          outboundActions={{ error: detail.errors.endpoint, onOpen: () => { detail.clearOutboundError(); keepConfigureOpen(); }, onSave: detail.saveOutboundEndpoint, onRemove: detail.removeOutboundEndpoint }} />
        <PluginEnableStep step={byKey.enable} view={view} busy={detail.busy} onChange={detail.setEnabled} />
        <PluginUseStep step={byKey.use} view={view} runners={runners} onShowWebhooks={() => { const connect = steps.find(step => step.key === 'connect'); if (connect) open(connect); }} />
        <PluginContributions view={view} />
        <PluginCommandSettings view={view} busy={detail.busy} onSetWrite={detail.setCommandWrite} onSetOwner={detail.setSharedOwner} />
      </> : view.installation?.enabled && (
        <section aria-labelledby="plugin-disable-heading" className="ledger-panel space-y-3 p-4 sm:p-5">
          <h2 id="plugin-disable-heading" className="text-base font-semibold text-slate-900">Disable</h2>
          <p className="text-sm text-slate-700">Turn the plugin off and keep its settings and connections.</p>
          <button type="button" className={buttonClass} disabled={detail.busy} onClick={() => void detail.setEnabled(false)}>Disable plugin</button>
        </section>
      )}
      {view.installation && <PluginActivity activity={activity} canRunDeliveries={canSetUp} retryEnabled={view.installation.enabled} />}
      <PluginUninstall key={`uninstall:${installationKey}`} view={view} busy={detail.busy} error={detail.errors.uninstall} onUninstall={() => void detail.uninstall()} />
      <PluginBrandAttributions ids={[view.id]} />
    </div>
  );
}
