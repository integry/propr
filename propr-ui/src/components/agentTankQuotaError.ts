import type { AgentUsageData } from '../api/revertApi';
import { accountStatusLabel, getPrimaryMetric, getProviderDisplayName } from './agentTankMetrics';

// How a provider row explains a failing quota fetch: badge, hover text, and
// whether the backend's shared stale detail names this provider.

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

/** Keep unknown/empty states, but do not hide an actionable reason behind "Unavailable". */
export function quotaStateLabel(agent: AgentUsageData): string | undefined {
  const state = accountStatusLabel(agent);
  if (state && agent.accountState === 'error' && agent.error) return quotaErrorBadge(agent.error);
  return state;
}

/**
 * The account's own error, unless the account kept its last-known windows:
 * those stay on display greyed as stale, with the error on hover instead.
 */
export function currentQuotaError(agent: AgentUsageData): string | undefined {
  return agent.error && !getPrimaryMetric(agent)?.stale ? agent.error : undefined;
}

export function rowQuotaErrorDetail(agent: AgentUsageData, staleTitle: string | undefined): string | undefined {
  if (agent.authError === 'expired' || (agent.accountState && getPrimaryMetric(agent)?.stale)) return undefined;
  const raw = currentQuotaError(agent) || staleQuotaFailure(agent.name, staleTitle);
  return raw ? humanizeQuotaError(raw) : undefined;
}
