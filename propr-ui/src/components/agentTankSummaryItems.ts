import type { AgentUsageData } from '../api/revertApi';
import { getPrimaryMetric, accountDisplayName, accountStatusLabel } from './agentTankMetrics';
import type { UsageFreshness } from './agentTankUsageFreshness';
import { LOGIN_EXPIRED_LABEL } from './AgentTankRowStatus';

export interface SummaryItem {
  name: string;
  percent?: number;
  stateLabel?: string;
  // Set instead of `percent` when the row's login was rejected.
  authError?: 'expired';
  staleTitle?: string;
}

export function usageSummary(agents: AgentUsageData[], freshness: UsageFreshness): SummaryItem[] {
  return agents.flatMap((agent): SummaryItem[] => {
    if (agent.authError === 'expired') {
      return [{ name: accountDisplayName(agent), authError: agent.authError }];
    }
    const stateLabel = accountStatusLabel(agent);
    if (stateLabel) return [{ name: accountDisplayName(agent), stateLabel }];
    const metric = getPrimaryMetric(agent);
    return metric ? [{
      name: accountDisplayName(agent),
      percent: metric.percent,
      staleTitle: freshness.rowTitle(agent.name),
    }] : [];
  });
}

export function usageSummaryTitle(items: SummaryItem[], freshness: UsageFreshness): string {
  return [
    ...items.map(item => `${item.name} ${item.stateLabel ?? (item.authError ? LOGIN_EXPIRED_LABEL : `${item.percent}%`)}`),
    ...(freshness.note ? [`${freshness.note}: ${freshness.issue}`] : []),
    ...(freshness.waiting ? [freshness.issue] : []),
  ].join(' · ');
}
