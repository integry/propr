import { Fragment, useId, useState, type ReactNode } from 'react';
import { GROUPABLE_ACCOUNT_PROVIDERS, QUOTA_AWARE_ACCOUNT_PROVIDERS, isAccountGroupProvider, providerAccountAlias } from '@propr/shared';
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

function AccountSwitches({ agents, groups, saving }: { agents: AgentConfig[]; groups: ProviderAccountGroups; saving: boolean }) {
  const duplicates = [...new Set(agents.map(a => a.type))].filter(type => agents.filter(a => a.type === type).length > 1);
  const supported = GROUPABLE_ACCOUNT_PROVIDERS.filter(p => duplicates.includes(p) || groups.providers?.includes(p));
  const unsupported = duplicates.filter(type => !isAccountGroupProvider(type));
  if (!supported.length && !unsupported.length) return null;
  return <section aria-label="Account switching" className="mb-3 rounded-md border border-slate-200 bg-white p-3 text-xs">
    <h3 className="font-semibold text-slate-900">Account switching</h3>
    <p className="mt-1 leading-relaxed text-slate-600">Route a task across accounts of one provider. Existing account selections stay pinned. Use Synthetic Pools to mix providers.</p>
    <div className="mt-2 flex flex-wrap gap-2">
      {supported.map(p => {
        const enough = agents.filter(a => a.type === p && a.enabled && a.supportedModels.length > 0).length >= 2;
        const blocked = !groups.providers?.includes(p) && !enough;
        return <label key={p} className="inline-flex min-h-8 items-center gap-2 rounded-md border border-slate-200 px-2">
        <input type="checkbox" checked={groups.providers?.includes(p) ?? false}
          disabled={!groups.providers || !!groups.busy || !!groups.error || saving || blocked} onChange={e => groups.set(p, e.target.checked)} />
        <span>{accountProviderName(p)} account switching{blocked && <small className="block text-slate-600">Enable two accounts with models first</small>}</span>
      </label>; })}
    </div>
    {unsupported.length > 0 && <p className="mt-2 text-slate-600">{unsupported.includes('dot') ? 'Dot uses Connected Dots repository routing, not physical account switching.' : 'These providers do not support native account switching.'}</p>}
    {groups.busy && <p role="status" className="mt-2 text-slate-600">{groups.busy === 'load' ? 'Checking settings…' : 'Saving account switching…'}</p>}
    {!groups.busy && !groups.error && groups.providers?.length ? <button type="button" className="mt-2 text-teal-700 underline" disabled={saving} onClick={groups.reload}>Refresh account eligibility</button> : null}
    {groups.error && <div role="alert" className="mt-2 break-words text-amber-800">Could not confirm account switching: {groups.error}{' '}
      <button type="button" className="font-medium underline" onClick={groups.reload}>Reload settings</button></div>}
  </section>;
}

function Member({ agent, children }: { agent: AgentConfig; children: ReactNode }) {
  const id = useId();
  const [quota, setQuota] = useState(false);
  const noTracker = agent.type === 'vibe' || agent.type === 'pi';
  return <div className="min-w-0">
    {children}
    {noTracker ? <p className="mb-2 px-2 text-xs text-slate-600">Quota unknown · Agent Tank does not track this provider.</p> : <button type="button" className="mb-2 max-w-full break-all rounded px-2 py-1 text-xs text-teal-800 hover:bg-teal-50"
      aria-expanded={quota} aria-controls={quota ? id : undefined} onClick={() => setQuota(!quota)}>
      {quota ? 'Hide' : 'Show'} usage for {agent.alias}
    </button>}
    {!noTracker && quota && <AgentQuotaUsage id={id} agent={agent} />}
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
        <span className="text-slate-600">{count} of {coverage.accountIds.length} eligible accounts</span>
      </li>)}
    </ul>
  </details>;
}

function Group({ provider, agents, coverage, health, card }: {
  provider: SwitchingProvider; agents: AgentConfig[]; coverage?: GroupCoverage; health: ReturnType<typeof useAgentHealth>['health'];
  card: (agent: AgentConfig) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const quotaAware = QUOTA_AWARE_ACCOUNT_PROVIDERS.some(type => type === provider);
  const ready = agents.filter(a => coverage?.accountIds.includes(a.id) && health(a)?.status === 'ready').length;
  return <section aria-label={`${accountProviderName(provider)} account group`} className="my-2 min-w-0 rounded-md border border-slate-200">
    <button type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}
      className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md bg-slate-50 p-2 text-left">
      <ChevronDown aria-hidden="true" size={14} className={expanded ? '' : '-rotate-90'} />
      <span aria-hidden="true"><ProviderLogo provider={provider} /></span>
      <span className="text-sm font-semibold">{accountProviderName(provider)} accounts</span>
      <span className="text-xs text-slate-600">{agents.length} configured · {coverage ? `${coverage.accountIds.length} eligible · ${ready} health-ready` : 'Eligibility not checked'}</span>
      <span className="text-xs font-medium text-teal-800">{quotaAware ? 'Quota-aware rotation' : 'Round robin'}</span>
    </button>
    <div id={id} hidden={!expanded} className="min-w-0 px-2 pb-2">
      <p className="my-2 text-xs leading-relaxed text-slate-600">Choose <strong>{accountProviderName(provider)} accounts (automatic)</strong> in task settings, or use the alias <code>{providerAccountAlias(provider)}</code>. The accounts take turns. Each needs a ready runner and the exact model. Model coverage shows configured eligibility, not a guarantee of available quota.</p>
      <p className="my-2 text-xs leading-relaxed text-slate-600">{quotaAware
        ? 'Verified remaining quota from bundled Agent Tank is preferred. Accounts known to be exhausted are skipped; accounts with unknown quota may still run when otherwise eligible.'
        : 'Accounts rotate without quota weighting. Quota readings, if available, are not used to select an account.'}</p>
      {expanded && coverage && <ModelCoverage provider={provider} coverage={coverage} />}
      {expanded && coverage && agents.some(a => !coverage.accountIds.includes(a.id)) && <p className="text-xs text-amber-800">Some accounts are excluded. Check that they are enabled, have compatible models and use separate valid credentials.</p>}
      {expanded && !coverage && <p className="text-xs text-amber-800">Account eligibility is unavailable. Reload settings to check.</p>}
      {expanded && agents.map(a => <Member key={a.id} agent={a}>{card(a)}</Member>)}
    </div>
  </section>;
}

export default function ProviderAccountRows({ agents, groups, saving, health, card }: {
  agents: AgentConfig[]; groups?: ProviderAccountGroups; saving: boolean;
  health: ReturnType<typeof useAgentHealth>['health']; card: (agent: AgentConfig) => ReactNode;
}) {
  const rendered = new Set<string>();
  return <>
    {groups?.owner && <AccountSwitches agents={agents} groups={groups} saving={saving} />}
    {agents.map(agent => {
      const provider = agent.type;
      if (!isAccountGroupProvider(provider) || !groups?.providers?.includes(provider)) {
        return <Fragment key={agent.id}>{card(agent)}</Fragment>;
      }
      if (rendered.has(provider)) return null;
      rendered.add(provider);
      return <Group key={`group:${provider}`} provider={provider} agents={agents.filter(a => a.type === provider)} coverage={saving || groups.busy || groups.error ? undefined : groups.coverage?.[provider]} health={health} card={card} />;
    })}
    {GROUPABLE_ACCOUNT_PROVIDERS.filter(p => groups?.providers?.includes(p) && !rendered.has(p)).map(provider =>
      <Group key={`group:${provider}`} provider={provider} agents={[]} coverage={saving || groups?.busy || groups?.error ? undefined : groups?.coverage?.[provider]} health={health} card={card} />
    )}
  </>;
}
