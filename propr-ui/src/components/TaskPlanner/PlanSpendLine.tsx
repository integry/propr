import React from 'react';
import type { PlanSpend, PlanSpendCeiling } from '../../api/plannerTypes';
import { formatSpendUsd } from './planSpend';

/** One line with the plan's total spend and its breakdown in the tooltip. */
export const PlanSpendLine: React.FC<{ spend: PlanSpend | null; ceiling?: PlanSpendCeiling | null }> = ({ spend, ceiling = null }) => {
  if (!spend) return null;
  const { planningUsd, implementationUsd, pullRequestsUsd } = spend.breakdown;
  const breakdown = `Planning ${formatSpendUsd(planningUsd)} · Implementation ${formatSpendUsd(implementationUsd)} · Pull requests ${formatSpendUsd(pullRequestsUsd)}`;
  const bound = spend.lowerBound
    ? `${spend.pendingTaskCount} task${spend.pendingTaskCount === 1 ? ' is' : 's are'} still running or without a recorded cost, so this is a lower bound.`
    : '';
  return (
    <p className="text-xs text-slate-500" data-testid="plan-spend-line" title={[breakdown, bound].filter(Boolean).join('\n')}>
      <span className="font-medium text-slate-700">Spent so far: {spend.lowerBound ? 'at least ' : ''}{formatSpendUsd(spend.totalUsd)}</span>
      {ceiling && <span data-testid="plan-spend-line-ceiling"> of {formatSpendUsd(ceiling.ceilingUsd)} ceiling</span>}
      <span className="hidden sm:inline"> · {breakdown}</span>
    </p>
  );
};

/** The amount spent on one plan issue so far, shown on its row once it is above zero. */
export const IssueSpendBadge: React.FC<{ usd?: number }> = ({ usd }) => {
  if (usd === undefined || usd <= 0) return null;
  return (
    <span className="whitespace-nowrap font-mono text-slate-500" data-testid="plan-issue-spend"
      title="Spent on this issue so far: implementation attempts and its pull request">
      {formatSpendUsd(usd)}
    </span>
  );
};
