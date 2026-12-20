import React from 'react';
import type { AgentUsageData } from '../api/revertApi';
import { formatUsagePercent, getStatusColor, getTextColor, type UsageMetric } from './agentTankMetrics';
import { currentQuotaError, humanizeQuotaError, isMissingQuotaReading, NO_QUOTA_READING_LABEL, quotaErrorBadge, quotaStateLabel } from './agentTankQuotaError';

// A row whose provider rejected the account's login: no usage can be measured until it logs in again.
export const LOGIN_EXPIRED_LABEL = 'Login expired';

// The roomy provider panel places the track below the label. Folded rows
// and individual quotas share a shorter inline track. Only the track clips:
// rounding the fill itself erases the difference between small percentages.
export const UsageGauge: React.FC<{ percent: number; elapsedPercent?: number; fullWidth?: boolean }> = ({ percent, elapsedPercent, fullWidth }) => (
  <div className="flex flex-none items-center gap-1">
    <div
      aria-hidden="true"
      className={`h-1.5 overflow-hidden rounded-full bg-slate-200 ${fullWidth ? 'absolute inset-x-0 bottom-0' : 'relative w-12 flex-none'}`}
    >
      <div
        className={`h-full ${getStatusColor(percent)}`}
        style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
      />
      {elapsedPercent !== undefined && (
        <span data-testid="usage-window-marker" className="absolute inset-y-0 w-0.5 bg-slate-950 ring-1 ring-white"
          style={{ left: `${elapsedPercent}%`, transform: `translateX(-${elapsedPercent}%)` }} />
      )}
    </div>
    <span className={`min-w-11 flex-none whitespace-nowrap text-right text-[11px] font-medium leading-none tabular-nums ${getTextColor(percent)}`}>
      {formatUsagePercent(percent)}
    </span>
  </div>
);

// Right-hand cell of a provider row: login expired, quota error, or the collapsed row's primary bar.
export const AgentRowStatus: React.FC<{
  agent: AgentUsageData;
  primaryMetric?: UsageMetric | null;
  expanded: boolean;
  elapsedPercent?: number;
  fullWidth?: boolean;
  quotaErrorDetail?: string;
}> = ({
  agent, primaryMetric, elapsedPercent, expanded, fullWidth, quotaErrorDetail,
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
  if (isMissingQuotaReading(agent)) {
    return (
      <span className="flex-none text-[10px] text-slate-500">
        <span aria-hidden="true">{NO_QUOTA_READING_LABEL}</span>
        <span className="sr-only">The latest quota check did not return a reading.</span>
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
  return <UsageGauge percent={primaryMetric.percent} elapsedPercent={elapsedPercent} fullWidth={fullWidth} />;
};
