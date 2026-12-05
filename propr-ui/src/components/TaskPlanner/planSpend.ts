import { useEffect, useMemo, useState } from 'react';
import { getDraft } from '../../api/plannerApi';
import type { PlanSpend } from '../../api/plannerTypes';
import type { PlanIssue } from '../../api/planIssuesApi';

/** While a linked task runs, or the spend could not be read, read it again this often. */
const RUNNING_REFRESH_MS = 60_000;
/**
 * A settled total still changes when new work starts on an existing pull
 * request (a review or a fix) without changing any issue's status or PR, so
 * it is read again periodically too, just less often.
 */
const SETTLED_REFRESH_MS = 5 * 60_000;

/** USD with cents, or more precision for amounts under a cent. */
export function formatSpendUsd(value: number): string {
  if (value > 0 && value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

/**
 * The plan's spend, read with the plan. It is read again when an issue's
 * status or pull request changes, on an explicit refresh, every minute while
 * the total is a lower bound or could not be read (a failed request, or a plan
 * read whose spend is null), and every five minutes once it has settled.
 * An unavailable read keeps the last known total.
 */
export function usePlanSpend(draftId: string, issues: readonly PlanIssue[], refreshKey?: number): PlanSpend | null {
  // Keyed by plan so another plan's total is never shown while switching plans.
  const [known, setKnown] = useState<{ draftId: string; spend: PlanSpend } | null>(null);
  // Whether the latest read failed or returned no spend.
  const [unavailable, setUnavailable] = useState(false);
  const [tick, setTick] = useState(0);
  // Bumped whenever a read settles, successful or not, so the next refresh is always scheduled.
  const [settled, setSettled] = useState(0);
  const signature = useMemo(
    () => issues.map(issue => `${issue.issue_number}:${issue.status}:${issue.pr_number ?? ''}`).join(','),
    [issues],
  );
  useEffect(() => {
    let cancelled = false;
    getDraft(draftId)
      .then(draft => {
        if (cancelled) return;
        // A null spend means the server could not read it: keep the last value and retry.
        if (draft.spend) setKnown({ draftId, spend: draft.spend });
        setUnavailable(!draft.spend);
        setSettled(value => value + 1);
      })
      .catch(() => {
        // The spend is informational: keep the last value and retry.
        if (cancelled) return;
        setUnavailable(true);
        setSettled(value => value + 1);
      });
    return () => { cancelled = true; };
  }, [draftId, signature, refreshKey, tick]);
  const spend = known?.draftId === draftId ? known.spend : null;
  const delay = unavailable || !spend || spend.lowerBound ? RUNNING_REFRESH_MS : SETTLED_REFRESH_MS;
  useEffect(() => {
    if (settled === 0) return undefined;
    const timer = window.setTimeout(() => setTick(value => value + 1), delay);
    return () => window.clearTimeout(timer);
  }, [draftId, delay, settled]);
  return spend;
}

/** The amount spent on one plan issue (implementation attempts and its pull request), when known. */
export function issueSpendUsd(spend: PlanSpend | null, issueNumber: number): number | undefined {
  return spend?.issues.find(issue => issue.issueNumber === issueNumber)?.totalUsd;
}
