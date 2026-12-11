import * as core from '@propr/core';
import type { PlanIssue } from '@propr/core';
import { getAttachedLlmLabels, getLlmLabel } from './planIssueHelpers.js';

type Selection = { model_name: string | null; agent_alias: string | null };

const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status, name: 'DurablePlanIssueError' }); };

async function reserveDurablePlanIssue({
    owner, repo, userId, planIssue, selection, autoMerge, maxCostUsd, planBudgetUsd, models,
}: {
    owner: string; repo: string; userId: string; planIssue: PlanIssue; selection: Selection;
    autoMerge: boolean; maxCostUsd?: number | null; planBudgetUsd: number | null; models?: Selection[];
}) {
    const number = planIssue.issue_number;
    const octokit = await core.getAuthenticatedOctokit();
    const known = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo, issue_number: number });
    if (known.data.state !== 'open') return fail(409, 'This plan issue is no longer open');
    const issueId = known.data.id;
    const ledger = core.issueDispatchLedger(core.db);
    const observedGeneration = await ledger.readGeneration(core.githubDispatchIdentity(issueId));
    const [triggeringLabel = 'AI'] = await core.loadPrimaryProcessingLabels();
    const targets = models?.length ? models : [selection];
    const labels = await Promise.all(targets.map(async model => {
        const label = await getLlmLabel(model.model_name, model.agent_alias);
        return label ?? fail(400, 'Could not resolve every selected agent and model');
    }));
    const old = await getAttachedLlmLabels(planIssue.model_name, planIssue.agent_alias);
    const additions = [...new Set([...labels, ...(autoMerge ? ['auto-merge'] : []), triggeringLabel])];
    const removals = [...new Set([`${triggeringLabel}-processing`, `${triggeringLabel}-done`, ...old.filter(label => !additions.includes(label))])];
    const positiveCaps = [maxCostUsd, planBudgetUsd].filter((value): value is number => typeof value === 'number' && value > 0);
    const max = positiveCaps.length ? Math.min(...positiveCaps) : undefined;
    const accepted = await core.reserveIssueIngress(ledger, {
        issueId, observedGeneration,
        source: { kind: 'plan', occurrenceId: JSON.stringify([planIssue.draft_id, planIssue.id, planIssue.updated_at, observedGeneration]) },
        data: {
            repoOwner: owner, repoName: repo, number, userId, triggeringLabel,
            durableLabels: { add: additions, remove: removals }, durableRouteLabels: labels,
            ...(max === undefined ? {} : { maxCostUsd: max }),
        },
        occurrence: { plan: {
            id: planIssue.id, draftId: planIssue.draft_id, taskId: planIssue.task_id,
            updatedAt: planIssue.updated_at, startProcessing: true,
        } },
    });
    if (accepted.outcome === 'busy' || accepted.outcome === 'stale') return fail(409, 'Another dispatch owns this issue');
    return { success: true, message: `Queued plan issue #${number}`, autoMergeEnabled: autoMerge, epicLabel: null };
}

export async function tryReserveDurablePlanIssue(params: Omit<Parameters<typeof reserveDurablePlanIssue>[0], 'autoMerge'> & {
    settings: { useEpic: unknown; autoMerge: unknown };
}) {
    const mode = await core.readIssueDispatchMode(core.db);
    if (mode === 'legacy') return null;
    if (mode === 'transition') return fail(503, 'Issue dispatch is paused for cutover');
    if (params.settings.useEpic) return fail(409, 'Epic dispatch must reserve its scheduled occurrence');
    return reserveDurablePlanIssue({ ...params, autoMerge: Boolean(params.settings.autoMerge) });
}
