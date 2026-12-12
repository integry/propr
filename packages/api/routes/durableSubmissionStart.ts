import type { Knex } from 'knex';
import { EXTENSION_OPT_OUT_LABELS } from '@propr/shared';
import { githubDispatchIdentity, issueDispatchLedger, readIssueDispatchMode, reserveIssueIngress, type getAuthenticatedOctokit, type SubmissionPayload, type TaskSubmission } from '@propr/core';

export function submissionRoutingLabels(payload: SubmissionPayload): string[] {
  return [payload.routingLabel, ...(payload.baseBranch ? [`base-${payload.baseBranch}`] : []),
    ...(payload.autoMerge ? ['auto-merge'] : []), ...(payload.runUltrafix ? ['ultrafix'] : []),
    ...(payload.disableExtensions ? [EXTENSION_OPT_OUT_LABELS.all] : [])];
}

export async function tryReserveDurableSubmission(
    database: Knex, octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>, row: TaskSubmission,
    { claim, payload }: { claim: string; payload: SubmissionPayload },
): Promise<boolean> {
  const mode = await readIssueDispatchMode(database);
  if (mode === 'transition') throw new Error('Issue dispatch is paused for cutover');
  if (mode === 'legacy') return false;
  const [repoOwner, repoName] = row.repository.split('/');
  const issue = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', {
    owner: repoOwner, repo: repoName, issue_number: row.issue_number!,
  });
  if (issue.data.state !== 'open') throw new Error('The submission issue is no longer open');
  const issueId = issue.data.id;
  const ledger = issueDispatchLedger(database);
  const observedGeneration = await ledger.readGeneration(githubDispatchIdentity(issueId));
  const result = await reserveIssueIngress(ledger, {
    issueId, observedGeneration, source: { kind: 'submission', submissionId: row.id, generation: observedGeneration },
    data: {
      repoOwner, repoName, number: row.issue_number!, userId: row.user_id, triggeringLabel: payload.trigger,
      correlationId: row.id, durableCostCapOverrideUsd: payload.maxCostUsd ?? null, durablePlanBudgetUsd: null,
      durableLabels: { add: [...submissionRoutingLabels(payload), payload.trigger] },
      durableRouteLabels: [payload.routingLabel, ...(payload.baseBranch ? [`base-${payload.baseBranch}`] : [])],
    },
    occurrence: { submission: { id: row.id, initialClaim: claim } },
  });
  if (result.outcome === 'busy' || result.outcome === 'stale') throw Object.assign(new Error('Another dispatch owns this issue'), { status: 409 });
  return true;
}

