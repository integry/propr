import React from 'react';
import type { AgentUsageData } from '../api/revertApi';
import { getProviderDisplayName, getStatusColor, getTextColor, type UsageMetric } from './agentTankMetrics';

// A row whose provider rejected the account's login: no usage can be measured until it logs in again.
export const LOGIN_EXPIRED_LABEL = 'Login expired';

function formatRetryDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.ceil(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export function humanizeQuotaError(raw: string): string {
  return raw.replace(/(retry(?:ing)?\s+(?:after|in)\s+)(\d+)\s*s\b/gi, (_m, prefix: string, secs: string) => {
    const n = Number.parseInt(secs, 10);
    return Number.isFinite(n) && n > 0 ? `${prefix}${formatRetryDuration(n)}` : `${prefix}${secs}s`;
  });
}

export function quotaErrorBadge(raw: string): string {
  if (/429|rate.?limit/i.test(raw)) return 'Rate limited';
  if (/401|403|auth|credential|login|sign.?in|token/i.test(raw)) return 'Auth error';
  if (/timeout|timed out/i.test(raw)) return 'Timed out';
  return 'Quota unavailable';
}

export function isCapacityOrRunningWait(text: string): boolean {
  return /capacity|still (starting|running)/i.test(text);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The stale hover text when it reports this provider's own quota fetch failing,
 * else undefined. The backend sends one `detail` for every stale row, so a
 * Claude rate limit must not turn a Codex row that merely aged past its TTL
 * into a failure: only text naming the provider counts as its failure.
 */
export function staleQuotaFailure(provider: string, staleTitle: string | undefined): string | undefined {
  if (!staleTitle || isCapacityOrRunningWait(staleTitle)) return undefined;
  const names = new Set([provider, getProviderDisplayName(provider)].filter(Boolean));
  const named = [...names].some(name => new RegExp(`\\b${escapeRegExp(name)}\\b`, 'i').test(staleTitle));
  return named ? staleTitle : undefined;
}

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
  const errorText = quotaErrorDetail ?? (agent.error ? humanizeQuotaError(agent.error) : undefined);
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
