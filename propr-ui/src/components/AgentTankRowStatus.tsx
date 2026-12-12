import React from 'react';
import type { AgentUsageData } from '../api/revertApi';
import { accountStatusLabel, formatUsagePercent, getStatusColor, getTextColor, type UsageMetric } from './agentTankMetrics';

// A row whose provider rejected the account's login: no usage can be measured until it logs in again.
export const LOGIN_EXPIRED_LABEL = 'Login expired';

// The roomy provider panel places the track below the label. Folded rows
// and individual quotas share a shorter inline track. Only the track clips:
// rounding the fill itself erases the difference between small percentages.
export const UsageGauge: React.FC<{ percent: number; fullWidth?: boolean }> = ({ percent, fullWidth }) => (
  <div className="flex flex-none items-center gap-1">
    <div
      aria-hidden="true"
      className={`h-1.5 overflow-hidden rounded-full bg-slate-200 ${fullWidth ? 'absolute inset-x-0 bottom-0' : 'w-12 flex-none'}`}
    >
      <div
        className={`h-full ${getStatusColor(percent)}`}
        style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
      />
    </div>
    <span className={`min-w-11 flex-none whitespace-nowrap text-right text-[11px] font-medium leading-none tabular-nums ${getTextColor(percent)}`}>
      {formatUsagePercent(percent)}
    </span>
  </div>
);

// Right-hand cell of a provider row: login expired, error, or the collapsed row's primary bar.
export const AgentRowStatus: React.FC<{ agent: AgentUsageData; primaryMetric?: UsageMetric | null; expanded: boolean; fullWidth?: boolean }> = ({
  agent, primaryMetric, expanded, fullWidth,
}) => {
  if (agent.authError === 'expired') {
    return (
      <span
        className="flex-none text-[11px] font-medium leading-none text-red-700"
        title={agent.error ?? undefined}
        data-testid="usage-login-expired"
      >
        {LOGIN_EXPIRED_LABEL}
      </span>
    );
  }
  const stateLabel = accountStatusLabel(agent);
  if (stateLabel) return <span className="flex-none text-[10px] text-slate-500" title={agent.error ?? undefined}>{stateLabel}</span>;
  if (agent.error && !primaryMetric?.stale) {
    return <span className="flex-none text-[11px] font-medium leading-none text-red-700">Error</span>;
  }
  if (!primaryMetric || expanded) return null;
  return <UsageGauge percent={primaryMetric.percent} fullWidth={fullWidth} />;
};
