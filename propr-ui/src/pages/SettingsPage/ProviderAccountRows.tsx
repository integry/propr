import './ProviderAccountRows.css';
import { useId, useState, type ReactNode } from 'react';
import { QUOTA_AWARE_ACCOUNT_PROVIDERS, isAccountGroupProvider, providerAccountAlias } from '@propr/shared';
import { accountProviderName } from '../../utils/accountGroupLabel';
import { getModelDisplayName } from '../../utils/modelDisplay';
import { useCatalogInventory } from './CatalogInventoryContext';
import { ChevronDown } from 'lucide-react';
import type { AgentConfig } from '../../api/proprApi';
import type { SwitchingProvider, GroupCoverage } from '../../api/providerAccountGroupsApi';
import { ProviderLogo } from '../../components/ui/ProviderLogo';
import { useAgentHealth } from './useAgentHealth';
import AgentQuotaUsage from './AgentQuotaUsage';
import type { ProviderAccountGroups } from './useProviderAccountGroups';
import { providerAccountSections, type ProviderSection } from './providerAccountSections';

type Card = (agent: AgentConfig) => ReactNode;
type Health = ReturnType<typeof useAgentHealth>['health'];

function GroupError({ groups }: { groups: ProviderAccountGroups }) {
  return <p role="alert" className="my-2 break-words text-xs text-amber-800">Could not confirm account switching: {groups.error}{' '}
    <button type="button" className="font-medium underline" onClick={groups.reload}>Reload settings</button></p>;
}

function GroupSwitch({ provider, agents, groups, saving }: { provider: SwitchingProvider; agents: AgentConfig[]; groups: ProviderAccountGroups; saving: boolean }) {
  const enabled = groups.providers?.includes(provider) ?? false;
  const enough = agents.filter(a => a.enabled && a.supportedModels.length > 0).length >= 2;
  const blocked = !enabled && !enough;
  return <label title="Use a separate automatic routing target for these accounts. Existing direct account selections stay pinned." className="provider-account-group-switch inline-flex min-h-9 min-w-0 max-w-[9rem] cursor-pointer items-center gap-1.5 text-xs text-slate-700">
    <input type="checkbox" className="h-4 w-4 shrink-0 accent-teal-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600"
      aria-label={`${accountProviderName(provider)} account switching: Use as one agent`}
      checked={enabled} disabled={!groups.providers || !!groups.busy || !!groups.error || saving || blocked}
      onChange={e => groups.set(provider, e.target.checked)} />
    <span>Use as one agent{blocked && <small className="block text-slate-600">Enable two accounts with models</small>}</span>
  </label>;
}

function RetainedRouteNotice({ provider, groups, saving }: { provider: SwitchingProvider; groups: ProviderAccountGroups; saving: boolean }) {
  return <div className="mb-2 rounded-md border border-slate-200 bg-slate-50 p-2 text-xs text-slate-700">
    Automatic routing for {accountProviderName(provider)} is still enabled, but fewer than two accounts remain.
    <button type="button" onClick={() => groups.set(provider, false)}
      disabled={saving || !!groups.busy || !!groups.error}
      className="ml-1 font-medium text-teal-800 underline disabled:text-slate-400">Disable automatic routing</button>
  </div>;
}

function Member({ agent, grouped, children }: { agent: AgentConfig; grouped: boolean; children: ReactNode }) {
  const id = useId();
  const [quota, setQuota] = useState(false);
  const noTracker = agent.type === 'vibe' || agent.type === 'pi';
  return <div className="min-w-0 pt-2 first:pt-0">
    {children}
    {grouped && agent.type !== 'dot' && (noTracker ? <p className="mb-2 px-2 text-xs text-slate-600">Quota unknown · Agent Tank does not track this provider.</p> : <button type="button" className="mb-2 max-w-full break-all rounded px-2 py-1 text-xs text-teal-800 hover:bg-teal-50"
      aria-expanded={quota} aria-controls={quota ? id : undefined} onClick={() => setQuota(!quota)}>
      {quota ? 'Hide' : 'Show'} usage for {agent.alias}
    </button>)}
    {!noTracker && quota && <div hidden={!grouped}><AgentQuotaUsage id={id} agent={agent} /></div>}
  </div>;
}

function ModelCoverage({ provider, coverage }: { provider: SwitchingProvider; coverage: GroupCoverage }) {
  const inventory = useCatalogInventory().agents?.[provider];
  const counts = Object.entries(coverage.models);
  if (!counts.length) return <p className="text-xs text-amber-800">No model is eligible for automatic routing.</p>;
  return <details className="my-2 rounded-md border border-slate-200 px-2 py-1 text-xs">
    <summary className="cursor-pointer py-1 font-medium">Model coverage ({counts.length})</summary>
    <ul className="my-1 space-y-1">
      {counts.map(([model, count]) => <li key={model} className="flex flex-wrap justify-between gap-x-2">
        <span className="min-w-0 break-words">{inventory?.find(row => row.id === model)?.name ?? getModelDisplayName(model)}</span>
        <span className="text-slate-600">{count} of {coverage.accountIds.length} configured candidates</span>
      </li>)}
    </ul>
  </details>;
}

function RoutingDetails({ provider, agents, groups, saving }: { provider: SwitchingProvider; agents: AgentConfig[]; groups: ProviderAccountGroups; saving: boolean }) {
  const coverage = saving || groups.busy || groups.error ? undefined : groups.coverage?.[provider];
  const quotaAware = QUOTA_AWARE_ACCOUNT_PROVIDERS.includes(provider);
  return <div className="my-2 space-y-1.5 border-b border-slate-200 pb-2 text-xs leading-relaxed text-slate-600">
    <p>Choose <strong>{accountProviderName(provider)} accounts (automatic)</strong> in task settings, or use <code>{providerAccountAlias(provider)}</code>. Direct account pins stay unchanged. Model coverage lists configured candidates; credentials and eligibility are verified when a task runs.</p>
    <p>{quotaAware
      ? 'Verified remaining quota is preferred. Accounts known to be exhausted are skipped; accounts with unknown quota may still run when otherwise eligible.'
      : 'Accounts take turns without quota weighting. Usage readings, if available, are not used to select an account.'}</p>
    {coverage ? <>
      <ModelCoverage provider={provider} coverage={coverage} />
      {agents.some(a => !coverage.accountIds.includes(a.id)) && <p className="text-amber-800">Some accounts are excluded. Check that they are enabled, have compatible models and use separate valid credentials.</p>}
    </> : <p className="text-amber-800">Account eligibility is unavailable. Reload settings to check.</p>}
    <button type="button" className="text-teal-700 underline disabled:text-slate-400" disabled={saving || !!groups.busy} onClick={groups.reload}>Refresh account eligibility</button>
  </div>;
}

function candidateCount(provider: AgentConfig['type'], groups: ProviderAccountGroups | undefined, saving: boolean) {
  if (!isAccountGroupProvider(provider) || saving || groups?.busy || groups?.error || !groups?.providers?.includes(provider)) return undefined;
  return groups.coverage?.[provider]?.accountIds.length;
}

function GroupHeader({ provider, agents, expanded, id, onToggle, groups, saving, health }: ProviderSection & {
  expanded: boolean; id: string; onToggle: () => void; groups?: ProviderAccountGroups; saving: boolean; health: Health;
}) {
  const ready = agents.filter(a => a.enabled && health(a)?.status === 'ready').length;
  const candidates = candidateCount(provider, groups, saving);
  return <div className="provider-account-group-header grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-t-md bg-slate-50 px-2 py-1.5">
    <button type="button" aria-expanded={expanded} aria-controls={id} onClick={onToggle}
      className="flex min-h-9 min-w-0 items-center gap-2 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500">
      <ChevronDown aria-hidden="true" size={14} className={expanded ? 'shrink-0' : 'shrink-0 -rotate-90'} />
      <span aria-hidden="true" className="shrink-0"><ProviderLogo provider={provider} /></span>
      <span className="min-w-0">
        <span data-testid="provider-group-name" className="block break-words text-sm font-semibold text-slate-900">{accountProviderName(provider)} accounts</span>
        <span className="block text-xs text-slate-600">{agents.length} accounts · {ready} health-ready</span>
        {candidates !== undefined && <span className="block text-xs text-slate-600"
          title="Configured candidates before execution-time credential and quota checks.">{candidates} configured {candidates === 1 ? 'candidate' : 'candidates'}</span>}
      </span>
    </button>
    {groups?.owner && isAccountGroupProvider(provider) && <GroupSwitch provider={provider} agents={agents} groups={groups} saving={saving} />}
  </div>;
}

function enabledRoute(provider: AgentConfig['type'], groups?: ProviderAccountGroups) {
  return isAccountGroupProvider(provider) && groups?.providers?.includes(provider) ? provider : undefined;
}

function ProviderAccounts({ provider, agents, groups, saving, health, card }: ProviderSection & {
  groups?: ProviderAccountGroups; saving: boolean; health: Health; card: Card;
}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const grouped = agents.length >= 2;
  const automaticProvider = enabledRoute(provider, groups);
  const error = groups?.error && groups.errorProvider === provider;
  return <section aria-label={grouped ? `${accountProviderName(provider)} account group` : undefined}
    className={grouped ? 'provider-account-group my-2 min-w-0 rounded-md border border-slate-200' : 'min-w-0 pt-3 first:pt-0'}>
    {grouped && <GroupHeader {...{provider,agents,groups,saving,health,expanded,id}} onToggle={() => setExpanded(current => !current)} />}
    {!grouped && automaticProvider && groups && <RetainedRouteNotice provider={automaticProvider} groups={groups} saving={saving} />}
    {error && groups && <div className="px-2"><GroupError groups={groups} /></div>}
    <div id={id} hidden={grouped && !expanded} className={grouped ? 'min-w-0 px-2 pb-1 pt-2' : 'min-w-0'}>
      {grouped && automaticProvider && groups && <RoutingDetails provider={automaticProvider} agents={agents} groups={groups} saving={saving} />}
      {grouped && provider === 'dot' && <p className="my-2 text-xs text-slate-600">Dot uses Connected Dots repository routing, not physical account switching.</p>}
      {agents.map(a => <Member key={a.id} agent={a} grouped={grouped}>{card(a)}</Member>)}
    </div>
  </section>;
}

export default function ProviderAccountRows({ agents, groups, saving, health, card }: {
  agents: AgentConfig[]; groups?: ProviderAccountGroups; saving: boolean; health: Health; card: Card;
}) {
  const sections = providerAccountSections(agents, groups?.providers);
  return <>
    {groups?.owner && groups.error && !sections.some(section => section.provider === groups.errorProvider) && <GroupError groups={groups} />}
    {sections.map(section => <ProviderAccounts key={section.provider} {...section} {...{groups,saving,health,card}} />)}
  </>;
}
