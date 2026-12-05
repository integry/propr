import { useEffect, useMemo, useState } from 'react';
import { getDraft } from '../../api/plannerApi';
import type { PlanSpend } from '../../api/plannerTypes';
import type { PlanIssue } from '../../api/planIssuesApi';

/** While a linked task runs, the total grows: read it again this often. */
const RUNNING_REFRESH_MS = 60_000;

/** USD with cents, or more precision for amounts under a cent. */
export function formatSpendUsd(value: number): string {
  if (value > 0 && value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

/**
 * The plan's spend, read with the plan. It is read again when an issue's
 * status or pull request changes, on an explicit refresh, and every minute
 * while a linked task is still running, including after a failed read.
 */
export function usePlanSpend(draftId: string, issues: readonly PlanIssue[], refreshKey?: number): PlanSpend | null {
  const [spend, setSpend] = useState<PlanSpend | null>(null);
  const [tick, setTick] = useState(0);
  // Bumped whenever a read settles, successful or not, so polling rearms after a failed read.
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
        setSpend(draft.spend ?? null);
        setSettled(value => value + 1);
      })
      .catch(() => {
        // The spend is informational: keep the last value, and keep polling while it is a lower bound.
        if (!cancelled) setSettled(value => value + 1);
      });
    return () => { cancelled = true; };
  }, [draftId, signature, refreshKey, tick]);
  useEffect(() => {
    if (!spend?.lowerBound) return undefined;
    const timer = window.setTimeout(() => setTick(value => value + 1), RUNNING_REFRESH_MS);
    return () => window.clearTimeout(timer);
  }, [draftId, spend, settled]);
  return spend;
}

/** The amount spent on one plan issue (implementation attempts and its pull request), when known. */
export function issueSpendUsd(spend: PlanSpend | null, issueNumber: number): number | undefined {
  return spend?.issues.find(issue => issue.issueNumber === issueNumber)?.totalUsd;
}
