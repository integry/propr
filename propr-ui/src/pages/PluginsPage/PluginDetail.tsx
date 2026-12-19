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
import { ExternalLink, PluginBrandAttributions, PluginCategory, NotionIntegrationBadge, PluginMark, PluginProviderName, PluginStateBadge } from './PluginBits';
import { PLUGINS_PATH, safeHttpsUrl } from './pluginUi';
import { usePluginDetail } from './usePluginDetail';
import { usePluginActivity } from './usePluginActivity';
import { isOfficialPlugin, pluginPresentation } from './pluginPresentation';

const back = (
  <Link to={PLUGINS_PATH} className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-teal-700 hover:text-teal-800 sm:min-h-0">
    <ArrowLeft aria-hidden="true" className="h-4 w-4" /> All plugins
  </Link>
);

function PluginDetailHeader({ view, health }: { view: PluginView; health?: PluginHealthView }) {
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
        {!view.available && <p className="text-sm text-amber-800">This plugin is no longer in this ProPR version. It can only be disabled or uninstalled.</p>}
      </div>
    </header>
  );
}

/** One plugin: its header (with Degraded or Paused delivery health), the four steps in a fixed order, what it added, its command settings, its activity and uninstall. */
export function PluginDetail({ id }: { id: string }) {
  const detail = usePluginDetail(id);
  const { view } = detail;
  const activity = usePluginActivity(id, Boolean(view?.installation));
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
      <PluginDetailHeader view={view} health={activity.activity?.health} />
      {detail.errors.general && <p role="alert" className="rounded-md bg-red-50 p-3 text-sm text-red-800 [overflow-wrap:anywhere]">{detail.errors.general}</p>}
      {detail.notice && <p role="status" className="text-sm text-teal-800">{detail.notice}</p>}
      {/* A completed install/uninstall is a new consent lifecycle, not another render of the same form. */}
      <PluginInstallStep key={`install:${installationKey}`} view={view} busy={detail.busy}
        onInstall={acks => void detail.install(acks)} onApprove={acks => void detail.approve(acks)} />
      <PluginConnections view={view} actions={{
        redirectUri: detail.redirectUri, busy: detail.busy, oauthBusy: detail.oauthBusy, signIn: detail.signIn, onRefreshSignIn: () => void detail.refreshSignIn(),
        onConnect: name => void detail.connectOAuth(name), onDisconnect: name => void detail.disconnectOAuth(name), onSetSecret: detail.setSecret,
      }} />
      <PluginConfigureStep view={view} busy={detail.busy} settingsError={detail.errors.settings} onSaveSettings={detail.setSettings} onSaveRepositories={detail.setRepositories} />
      <PluginEnableStep view={view} busy={detail.busy} onChange={detail.setEnabled} />
      <PluginContributions view={view} />
      <PluginCommandSettings view={view} busy={detail.busy} onSetWrite={detail.setCommandWrite} onSetOwner={detail.setSharedOwner} />
      {view.installation && <PluginActivity activity={activity} retryEnabled={view.installation.enabled} />}
      {view.installation && <PluginUninstall key={`uninstall:${installationKey}`} view={view} busy={detail.busy} error={detail.errors.uninstall} onUninstall={() => void detail.uninstall()} />}
      <PluginBrandAttributions ids={[view.id]} />
    </div>
  );
}
