import type { PlanSpend } from "../api/index.js";

/** USD amount with cents, or more precision for amounts under a cent. */
export function formatUsd(value: number): string {
  if (value > 0 && value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

/**
 * The plan spend section of `plan get`: the total (marked as a lower bound
 * while a linked task is running or has no recorded cost), the breakdown and
 * the amount per plan issue. Empty when the server returned no spend.
 */
export function formatPlanSpendLines(spend: PlanSpend | null | undefined): string[] {
  if (!spend) return [];
  const bound = spend.lowerBound
    ? ` (at least; ${spend.pendingTaskCount} task${spend.pendingTaskCount === 1 ? "" : "s"} running or without a recorded cost)`
    : "";
  const lines = [
    `Total:          ${formatUsd(spend.totalUsd)}${bound}`,
    `  Planning:       ${formatUsd(spend.breakdown.planningUsd)}`,
    `  Implementation: ${formatUsd(spend.breakdown.implementationUsd)}`,
    `  Pull requests:  ${formatUsd(spend.breakdown.pullRequestsUsd)}`,
  ];
  for (const issue of spend.issues) {
    const pr = issue.prNumber === null ? "" : ` (PR #${issue.prNumber})`;
    lines.push(`  #${issue.issueNumber}${pr}: ${formatUsd(issue.totalUsd)}`
      + ` (implementation ${formatUsd(issue.implementationUsd)}, pull request ${formatUsd(issue.pullRequestUsd)})`);
  }
  if (spend.epicPullRequest.prNumber !== null) {
    lines.push(`  Epic PR #${spend.epicPullRequest.prNumber}: ${formatUsd(spend.epicPullRequest.totalUsd)}`);
  }
  return lines;
}
