import type { AgentUsageData } from '../api/revertApi';
import { formatUsagePercent, getPrimaryMetric, accountDisplayName } from './agentTankMetrics';
import type { UsageFreshness } from './agentTankUsageFreshness';
import { LOGIN_EXPIRED_LABEL } from './AgentTankRowStatus';
import { currentQuotaError, quotaStateLabel, staleQuotaFailure } from './agentTankQuotaError';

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
    const stateLabel = quotaStateLabel(agent);
    if (stateLabel) return [{ name: accountDisplayName(agent), stateLabel }];
    const staleTitle = freshness.rowTitle(agent.name);
    if (currentQuotaError(agent) || (!agent.accountState && staleQuotaFailure(agent.name, staleTitle))) return [];
    const metric = getPrimaryMetric(agent);
    return metric ? [{
      name: accountDisplayName(agent),
      percent: metric.percent,
      staleTitle,
    }] : [];
  });
}

export function usageSummaryTitle(items: SummaryItem[], freshness: UsageFreshness): string {
  return [
    ...items.map(item => {
      const reading = item.authError || item.percent === undefined ? LOGIN_EXPIRED_LABEL : formatUsagePercent(item.percent);
      return `${item.name} ${item.stateLabel ?? reading}`;
    }),
    ...(freshness.note ? [`${freshness.note}: ${freshness.issue}`] : []),
    ...(freshness.waiting ? [freshness.issue] : []),
  ].join(' · ');
}
