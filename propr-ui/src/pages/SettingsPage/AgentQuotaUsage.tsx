import { useState } from 'react';
import { getAgentTankUsage, type AgentTankUsageResponse } from '../../api/revertApi';
import { describeFreshness, useMinuteClock } from '../../components/agentTankUsageFreshness';
import { AgentRow } from '../../components/AgentTankSidebar';
import { useAgentUsageAccountRevision } from '../../hooks/useAgentUsageAccountRevision';
import { useLiveResource } from '../../hooks/useLiveResource';
import type { AgentConfig } from '../../api/proprApi';

export default function AgentQuotaUsage({ agent, id }: { agent: AgentConfig; id: string }) {
  const [expanded, setExpanded] = useState(true);
  const revision = useAgentUsageAccountRevision();
  const { data, error } = useLiveResource<AgentTankUsageResponse>({
    read: signal => getAgentTankUsage({ signal }),
    scopeKey: JSON.stringify(['account-quota', agent.id, agent.alias, revision]),
    interest: { usage: true },
  });

  const rows = Object.values(data?.agents ?? {});
  const now = useMinuteClock(data);
  const freshness = data ? describeFreshness(data, rows, now) : undefined;
  // Account snapshots must match the configured alias. Other aliases of the same provider are unrelated.
  const usage = rows.find(row => row.name === agent.alias && (!row.accountProvider || row.accountProvider === agent.type));
  return (
    <section id={id} aria-label={`${agent.alias} quota / usage`} className="mt-2 rounded-md border border-slate-200 bg-white p-3 text-xs text-slate-700">
      <h4 className="mb-2 font-medium">Quota / usage</h4>
      {!data && !error && <p role="status">Loading usage…</p>}
      {error && !data && <p role="status">Could not load quota / usage. Try opening it again.</p>}
      {data && (data.enabled && usage && (usage.usage || usage.error)
        ? <AgentRow agent={usage} now={now} measuredAt={data.measuredAt?.[usage.name]} usageReadFailed={Boolean(error)} expanded={expanded} staleTitle={freshness?.rowTitle(usage.name)} staleFailure={freshness ? (freshness.rowFailure(usage.name) ?? null) : undefined} onToggle={() => setExpanded(current => !current)} />
        : <p>{data.error || (data.enabled ? 'No usage data available for this account yet.' : 'Usage tracking is disabled. Enable LLM Usage Tracking in Settings → Integrations & MCP to view quota and reset times.')}</p>)}
    </section>
  );
}
