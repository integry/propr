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

function mentionsProvider(text: string, provider: string): boolean {
  const names = new Set([provider, getProviderDisplayName(provider)].filter(Boolean));
  return [...names].some(name => new RegExp(`\\b${escapeRegExp(name)}\\b`, 'i').test(text));
}

/**
 * True when a shared backend detail explicitly blames another provider (or an
 * unreadable provider not present in the row list) and does not mention `agent`.
 * Used as a fallback for legacy payloads that omit per-provider `staleDetails`.
 */
export function detailNamesOnlyOtherProvider(
  agent: string,
  detail: string,
  knownProviders: readonly string[],
): boolean {
  if (mentionsProvider(detail, agent)) return false;
  if (knownProviders.some(other => other !== agent && mentionsProvider(detail, other))) return true;
  const unreadable = /\bAgent Tank could not read\s+([a-z0-9_-]+)\s+usage\b/i.exec(detail);
  return unreadable !== null && !mentionsProvider(unreadable[1], agent);
}

/**
 * The stale hover text when it reports this provider's own quota fetch failing,
 * else undefined. Used as a fallback when per-provider `staleDetails` is absent:
 * a Claude rate limit must not turn a Codex row that merely aged past its TTL
 * into a failure.
 */
export function staleQuotaFailure(provider: string, staleTitle: string | undefined): string | undefined {
  if (!staleTitle || isCapacityOrRunningWait(staleTitle)) return undefined;
  return mentionsProvider(staleTitle, provider) ? staleTitle : undefined;
}

export const NO_QUOTA_READING_LABEL = 'No quota reading';

/** Keep unknown/empty states, but do not hide an actionable reason behind "Unavailable". */
export function quotaStateLabel(agent: AgentUsageData): string | undefined {
  if (isMissingQuotaReading(agent)) return NO_QUOTA_READING_LABEL;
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

// Keep this match exact: only the scrubbed generic account probe result from
// accountUsageFailure.ts is already fully explained by the neutral state label.
const NO_VALID_MEASUREMENT = 'The latest usage probe did not return a valid measurement for this account.';

export function isMissingQuotaReading(agent: AgentUsageData): boolean {
  return agent.accountState === 'error' && !agent.windows?.length && agent.error === NO_VALID_MEASUREMENT;
}

export function rowQuotaErrorDetail(
  agent: AgentUsageData,
  staleTitle: string | undefined,
  staleFailure?: string | null,
): string | undefined {
  if (agent.authError === 'expired' || isMissingQuotaReading(agent) || (agent.accountState && getPrimaryMetric(agent)?.stale)) return undefined;
  const staleError = staleFailure === undefined
    ? staleQuotaFailure(agent.name, staleTitle)
    : (staleFailure ?? undefined);
  const raw = currentQuotaError(agent) || staleError;
  return raw ? humanizeQuotaError(raw) : undefined;
}
