import { useEffect, useState } from 'react';
import type { AgentTankUsageResponse, AgentUsageData } from '../api/revertApi';
import {
  detailNamesOnlyOtherProvider,
  humanizeQuotaError,
  isCapacityOrRunningWait,
  staleQuotaFailure,
} from './agentTankQuotaError';
import { formatRelativeTime } from '../utils/dateFormat';

/**
 * How current the Usage rows are. In bundled mode a usage probe that was
 * skipped (no free Fly Machine), is still running or failed leaves the rows of
 * the last successful measurement in place, marked stale: the block never
 * disappears because one probe measured nothing.
 */

const NOTHING_NEW = 'The latest usage probe measured nothing new.';

/**
 * A short line for a usage probe that has never measured anything; the full
 * reason the backend gave stays on hover.
 */
export function waitingMessage(detail: string | undefined): string {
  if (detail && /fly-machines capacity/.test(detail)) return 'Waiting for a free Fly Machine to measure usage';
  if (detail && /sprites capacity/.test(detail)) return 'Waiting for a free Sprite to measure usage';
  if (detail && /capacity/.test(detail)) return 'Waiting for free capacity to measure usage';
  if (detail && /still (starting|running)/.test(detail)) return 'Measuring usage…';
  return 'Usage has not been measured yet';
}

/** "as of 12m ago" for a row shown from its last measurement. */
export function asOf(measuredAt: string | undefined, now: number): string {
  const relative = formatRelativeTime(measuredAt, now);
  return relative ? `as of ${relative}` : 'not current';
}

export interface UsageFreshness {
  /** The probe never measured anything: the block says what it waits for instead of showing rows. */
  waiting: boolean;
  waitingText: string;
  /** Why nothing new was measured, for hover text. */
  issue: string;
  /** Hover text for a stale row; undefined for a current one. */
  rowTitle(agent: string): string | undefined;
  /** Why this stale row's quota probe failed; undefined when it merely aged or waits on a probe. */
  rowFailure(agent: string): string | undefined;
  /** "as of …" for the oldest stale row shown; undefined when every row is current. */
  note?: string;
}

export function describeFreshness(data: AgentTankUsageResponse, agents: AgentUsageData[], now: number): UsageFreshness {
  const stale = new Set(data.stale ?? []);
  const shownStale = agents.filter(agent => stale.has(agent.name));
  // A single account's failure explains its own retained reading, not its siblings.
  const issue = data.detail ?? (shownStale.length === 1 ? shownStale[0].error : null) ?? NOTHING_NEW;
  const oldest = shownStale
    .map(agent => data.measuredAt?.[agent.name])
    .filter((value): value is string => !!value)
    .sort()[0];
  const waitingText = waitingMessage(data.detail);
  const hasPerProviderDetails = data.staleDetails !== undefined;
  const knownProviders = [...new Set([...agents.map(agent => agent.name), ...Object.keys(data.agents ?? {}), ...stale])];
  const formatStaleTitle = (agent: string, reason: string): string =>
    `Last measured ${asOf(data.measuredAt?.[agent], now).replace(/^as of /, '')}. ${humanizeQuotaError(reason)}`;
  const rowTitle = (agent: string): string | undefined => {
    if (!stale.has(agent)) return undefined;
    const own = data.agents?.[agent]?.error ?? data.staleDetails?.[agent];
    if (own) return formatStaleTitle(agent, own);
    if (hasPerProviderDetails) return formatStaleTitle(agent, NOTHING_NEW);
    const shared = detailNamesOnlyOtherProvider(agent, issue, knownProviders) ? NOTHING_NEW : issue;
    return formatStaleTitle(agent, shared);
  };
  const rowFailure = (agent: string): string | undefined => {
    if (!stale.has(agent)) return undefined;
    if (hasPerProviderDetails) {
      const error = data.agents?.[agent]?.error;
      if (!error && data.staleProbeOnly?.includes(agent)) return undefined;
      const own = error ?? data.staleDetails?.[agent];
      if (!own || isCapacityOrRunningWait(own)) return undefined;
      return formatStaleTitle(agent, own);
    }
    return staleQuotaFailure(agent, rowTitle(agent));
  };
  return {
    // Never measured: the run failed, or (bundled mode) it settled with no rows
    // but a probe issue, such as a failed Claude pre-refresh before any success.
    waiting: agents.length === 0
      && (data.error === 'bundled_run_failed' || (data.mode === 'bundled' && !!data.detail)),
    waitingText,
    issue: shownStale.length ? issue : data.detail ?? waitingText,
    rowTitle,
    rowFailure,
    ...(shownStale.length > 0 ? { note: asOf(oldest, now) } : {}),
  };
}

/** The current time, re-read every minute for reset countdowns, window markers and stale ages; no network request. */
export function useMinuteClock(usage: AgentTankUsageResponse | null | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  const active = Boolean(usage?.enabled);
  const resetKey = usage;
  useEffect(() => {
    setNow(Date.now());
    if (!active) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [active, resetKey]);
  return now;
}
