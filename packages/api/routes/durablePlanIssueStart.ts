import * as core from '@propr/core';
import type { PlanIssue } from '@propr/core';
import { getLlmLabel } from './planIssueHelpers.js';
import { resolveIssueForImplementation } from './planIssueRouteUtils.js';

type Selection = { model_name: string | null; agent_alias: string | null };
export type PlanStartContext = {
    /** Server-created queue snapshot, never read from a request body. */
    queue?: core.EpicExecutionQueue;
    operationId?: string;
    expectedMode?: 'legacy' | 'durable';
    /** Frozen by the authenticated MCP caller, not a request body field. */
    baseBranch?: string;
    ultrafix?: Pick<PlanIssue, 'run_ultrafix' | 'ultrafix_goal' | 'ultrafix_max_cycles'>;
};
const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status, name: 'DurablePlanIssueError' }); };

function scheduledOccurrence(queue: core.EpicExecutionQueue, plan: PlanIssue) {
    const item = queue.items.find(row => row.issueNumber === plan.issue_number);
    if (queue.draftId !== plan.draft_id || queue.repository.toLowerCase() !== plan.repository.toLowerCase()
        || queue.status !== 'active' || !item || item.dispatchedAt == null || !['blocked', 'dispatched'].includes(item.state))
        return fail(409, 'Epic dispatch must reserve its scheduled occurrence');
    return { executionId: queue.executionId, position: item.position, dispatchedAt: item.dispatchedAt };
}

type PlanStartParams = {
    owner: string; repo: string; userId: string; planIssue: PlanIssue; selection: Selection;
    maxCostUsd?: number | null; planBudgetUsd: number | null; models?: Selection[];
    settings: { useEpic: unknown; autoMerge: unknown }; start?: PlanStartContext;
    baseBranch: string; contextConfig: Record<string, unknown> | null;
};

export async function tryReserveDurablePlanIssue(params: PlanStartParams) {
    const mode = await core.readIssueDispatchMode(core.db);
    if (params.start?.expectedMode && mode !== params.start.expectedMode) return fail(503, 'Issue dispatch mode changed during preparation');
    if (mode === 'legacy') return null;
    if (mode === 'transition') return fail(503, 'Issue dispatch is paused for cutover');
    return reserveDurablePlanIssue(params);
}

async function planPreparation(params: PlanStartParams) {
    const queue = params.start?.queue;
    if (!params.settings.useEpic || !queue) return core.prepareDurablePlan(params.baseBranch);
    const draftId = params.planIssue.draft_id;
    const draft = await core.db('task_drafts').where({ draft_id: draftId }).first('name', 'context_config');
    const config = core.parseContextConfigRecord(draft?.context_config);
    return core.prepareDurablePlan(params.baseBranch, {
        draftId, firstIssueNumber: queue.issues[0], existingLabel: config.epicLabel, planName: draft?.name || 'Unnamed Plan',
    });
}

async function reserveDurablePlanIssue(params: PlanStartParams) {
    const { owner, repo, userId, planIssue, selection, start, models } = params;
    const queue = start?.queue;
    const epic = queue ? scheduledOccurrence(queue, planIssue) : undefined;
    if (params.settings.useEpic && !epic) return fail(409, 'Epic dispatch must reserve its scheduled occurrence');
    const number = planIssue.issue_number;
    const repository = `${owner}/${repo}`;
    const octokit = await core.getAuthenticatedOctokit();
    const known = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo, issue_number: number });
    if (known.data.state !== 'open') return fail(409, 'This plan issue is no longer open');
    const issueId = known.data.id;
    const ledger = core.issueDispatchLedger(core.db);
    const observedGeneration = await ledger.readGeneration(core.githubDispatchIdentity(issueId));
    const [triggeringLabel = 'AI'] = await core.loadPrimaryProcessingLabels();
    const { first, labels } = await selectedModels(selection, models);
    const autoMerge = Boolean(params.settings.autoMerge);
    const durablePlanPreparation = await planPreparation(params);
    const epicLabel = durablePlanPreparation.epic?.label ?? null;
    const current = known.data.labels.map(label => typeof label === 'string' ? label : label.name).filter((name): name is string => !!name);
    const routing = core.durablePlanSelectors({ current, models: labels, triggeringLabel, autoMerge, epicLabel,
        fallbackBranch: params.baseBranch, preserveIssueBases: !queue });
    const effective = resolveIssueForImplementation({ ...planIssue, ...start?.ultrafix }, params.contextConfig);
    const cap = params.maxCostUsd === undefined ? await core.readIssueCostCapOverride(repository, number) : params.maxCostUsd;
    const accepted = await core.reserveIssueIngress(ledger, {
        issueId, observedGeneration,
        source: { kind: 'plan', occurrenceId: JSON.stringify(epic ? [planIssue.draft_id, epic.executionId, epic.position, epic.dispatchedAt]
            : start?.operationId ? ['mcp', planIssue.draft_id, start.operationId, number] : [planIssue.draft_id, planIssue.id, planIssue.updated_at, observedGeneration]) },
        data: { repoOwner: owner, repoName: repo, number, userId, triggeringLabel, ...routing, durablePlanPreparation,
            durablePlanBudgetUsd: params.planBudgetUsd, durableCostCapOverrideUsd: cap == null ? null : Number(cap) },
        occurrence: { plan: {
            id: planIssue.id, draftId: planIssue.draft_id, taskId: planIssue.task_id, epic,
            updatedAt: planIssue.updated_at, startProcessing: true, settings: {
                ...(first.agent_alias && { agent_alias: first.agent_alias }), ...(first.model_name && { model_name: first.model_name }),
                run_ultrafix: effective.run_ultrafix, ultrafix_goal: effective.ultrafix_goal, ultrafix_max_cycles: effective.ultrafix_max_cycles,
            },
        } },
    });
    if (accepted.outcome === 'busy' || accepted.outcome === 'stale') return fail(409, 'Another dispatch owns this issue');
    return { success: true, message: `Queued plan issue #${number}`, autoMergeEnabled: autoMerge, epicLabel };
}

async function selectedModels(selection: Selection, models?: Selection[]) {
    const targets = models?.length ? models : [selection];
    const resolved = await Promise.all(targets.map(async model => model.agent_alias && model.model_name
        ? model : core.resolvePlanIssueDefaultSelection(model)));
    const labels = await Promise.all(resolved.map(async model =>
        await getLlmLabel(model.model_name, model.agent_alias) ?? fail(400, 'Could not resolve every selected agent and model')));
    return { first: resolved[0], labels };
}

export function buildEffectivePlanIssue(issue: PlanIssue, selection: { agent_alias?: string; model_name?: string }): PlanIssue {
  if (!selection.agent_alias && !selection.model_name) return issue;
  return { ...issue, agent_alias: selection.agent_alias ?? issue.agent_alias, model_name: selection.model_name ?? issue.model_name };
}
