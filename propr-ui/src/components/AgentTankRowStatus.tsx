import React from 'react';
import type { AgentUsageData } from '../api/revertApi';
import { getStatusColor, getTextColor, type UsageMetric } from './agentTankMetrics';
import { currentQuotaError, humanizeQuotaError, quotaErrorBadge, quotaStateLabel } from './agentTankQuotaError';

// A row whose provider rejected the account's login: no usage can be measured until it logs in again.
export const LOGIN_EXPIRED_LABEL = 'Login expired';

// Right-hand cell of a provider row: login expired, quota error, or the collapsed row's primary bar.
export const AgentRowStatus: React.FC<{
  agent: AgentUsageData;
  primaryMetric?: UsageMetric | null;
  expanded: boolean;
  quotaErrorDetail?: string;
}> = ({
  agent, primaryMetric, expanded, quotaErrorDetail,
}) => {
  if (agent.authError === 'expired') {
    return (
      <span
        className="flex-none text-[10px] leading-none text-red-500"
        title={agent.error ?? undefined}
        data-testid="usage-login-expired"
      >
        {LOGIN_EXPIRED_LABEL}
      </span>
    );
  }
  const stateLabel = quotaStateLabel(agent);
  if (stateLabel) return <span className="flex-none text-[10px] text-slate-500" title={quotaErrorDetail ?? agent.error ?? undefined}>{stateLabel}</span>;
  const error = currentQuotaError(agent);
  const errorText = quotaErrorDetail ?? (error ? humanizeQuotaError(error) : undefined);
  if (errorText) {
    return (
      <span className="flex-none text-[10px] leading-none text-red-500" title={errorText}>
        {quotaErrorBadge(errorText)}
      </span>
    );
  }
  if (!primaryMetric || expanded) return null;
  return (
    <div className="flex flex-none items-center gap-1">
      {/* Same w-14 track and rectangular fill as MetricRow so a given
          percentage paints the same pixels in every row. */}
      <div className="h-1.5 w-14 flex-none overflow-hidden rounded-full bg-gray-200">
        <div
          className={`h-full ${getStatusColor(primaryMetric.percent)}`}
          style={{ width: `${Math.min(100, primaryMetric.percent)}%` }}
        />
      </div>
      <span className={`text-[10px] font-medium leading-none w-7 text-right ${getTextColor(primaryMetric.percent)}`}>
        {primaryMetric.percent}%
      </span>
    </div>
  );
};
