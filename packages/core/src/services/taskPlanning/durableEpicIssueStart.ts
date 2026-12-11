import { db } from '../../db/connection.js';
import { getAuthenticatedOctokit } from '../../auth/githubAuth.js';
import { readIssueDispatchMode } from '../../queue/issueDispatchCutover.js';
import { issueDispatchLedger } from '../../queue/issueDispatchLedger.js';
import { githubDispatchIdentity, reserveIssueIngress } from '../issueDispatchIngress.js';
import type { PlanIssue } from '../../config/planIssueManager.js';

export interface EpicDispatchFence { executionId: string; position: number; dispatchedAt: number }

export async function tryReserveDurableEpicIssue({
    repository, issueNumber, draftId, epicLabel, autoMerge, primaryLabel, planBudgetUsd, fence,
}: {
    repository: string; issueNumber: number; draftId?: string; epicLabel?: string; autoMerge: boolean;
    primaryLabel: string; planBudgetUsd?: number | null; fence?: EpicDispatchFence;
}): Promise<boolean> {
    const mode = await readIssueDispatchMode(db);
    if (mode === 'legacy') return false;
    if (mode === 'transition') throw new Error('Issue dispatch is paused for cutover');
    if (!draftId || !fence) throw new Error('Epic start has no scheduled occurrence to reserve');
    const [repoOwner, repoName] = repository.split('/');
    const octokit = await getAuthenticatedOctokit();
    const response = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', {
        owner: repoOwner, repo: repoName, issue_number: issueNumber,
    });
    if (response.data.state !== 'open') throw new Error('Epic child is no longer open');
    const issueId = response.data.id;
    const ledger = issueDispatchLedger(db);
    const observedGeneration = await ledger.readGeneration(githubDispatchIdentity(issueId));
    const [plan, draft] = await Promise.all([
        db<PlanIssue>('plan_issues').where({ draft_id: draftId, issue_number: issueNumber }).first(),
        db('task_drafts').where({ draft_id: draftId }).first('user_id'),
    ]);
    if (!plan || !draft?.user_id) throw new Error('Scheduled issue or draft owner is unavailable');
    const selectors = response.data.labels.map(label => typeof label === 'string' ? label : label.name)
        .filter((name): name is string => !!name && /^(llm-|base-|level-)/.test(name));
    const routing = epicLabel
        ? [...selectors.filter(label => !label.startsWith('base-')), epicLabel]
        : selectors;
    const accepted = await reserveIssueIngress(ledger, {
        issueId, observedGeneration,
        source: { kind: 'plan', occurrenceId: JSON.stringify([draftId, fence.executionId, fence.position, fence.dispatchedAt]) },
        data: {
            repoOwner, repoName, number: issueNumber, triggeringLabel: primaryLabel, userId: String(draft.user_id),
            durableLabels: {
                add: [...(epicLabel ? [epicLabel] : []), ...(autoMerge ? ['auto-merge'] : []), primaryLabel],
                remove: autoMerge ? [] : ['auto-merge'],
            },
            durableRouteLabels: routing,
            ...(planBudgetUsd != null && planBudgetUsd > 0 ? { maxCostUsd: planBudgetUsd } : {}),
        },
        occurrence: { plan: {
            id: plan.id, draftId, taskId: plan.task_id, updatedAt: plan.updated_at, startProcessing: true, epic: fence,
        } },
    });
    if (accepted.outcome === 'busy' || accepted.outcome === 'stale') throw new Error('Another dispatch owns this issue');
    return true;
}
