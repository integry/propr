import type { AgentUsageData } from '../api/revertApi';
import { getPrimaryMetric, getProviderDisplayName } from './agentTankMetrics';
import type { UsageFreshness } from './agentTankUsageFreshness';
import { LOGIN_EXPIRED_LABEL } from './AgentTankRowStatus';
import { staleQuotaFailure } from './agentTankQuotaError';

export interface SummaryItem {
  name: string;
  percent?: number;
  // Set instead of `percent` when the row's login was rejected.
  authError?: 'expired';
  staleTitle?: string;
}

export function usageSummary(agents: AgentUsageData[], freshness: UsageFreshness): SummaryItem[] {
  return agents.flatMap((agent): SummaryItem[] => {
    if (agent.authError === 'expired') {
      return [{ name: getProviderDisplayName(agent.name), authError: agent.authError }];
    }
    const staleTitle = freshness.rowTitle(agent.name);
    if (agent.error || staleQuotaFailure(agent.name, staleTitle)) return [];
    const metric = getPrimaryMetric(agent);
    return metric ? [{
      name: getProviderDisplayName(agent.name),
      percent: metric.percent,
      staleTitle,
    }] : [];
  });
}

export function usageSummaryTitle(items: SummaryItem[], freshness: UsageFreshness): string {
  return [
    ...items.map(item => `${item.name} ${item.authError ? LOGIN_EXPIRED_LABEL : `${item.percent}%`}`),
    ...(freshness.note ? [`${freshness.note}: ${freshness.issue}`] : []),
    ...(freshness.waiting ? [freshness.issue] : []),
  ].join(' · ');
}
