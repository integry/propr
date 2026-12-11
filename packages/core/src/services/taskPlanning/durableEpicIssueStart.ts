import { db } from '../../db/connection.js';
import { getAuthenticatedOctokit } from '../../auth/githubAuth.js';
import { readIssueDispatchMode } from '../../queue/issueDispatchCutover.js';
import { issueDispatchLedger } from '../../queue/issueDispatchLedger.js';
import { githubDispatchIdentity, reserveIssueIngress } from '../issueDispatchIngress.js';
import { readIssueCostCapOverride } from '../../budget/runCostCapStore.js';
import { resolvePlanIssueDefaultSelection } from '../../config/planIssueDefaults.js';
import { planBaseBranchFromConfig, readVerifiedRepositoryDefaultBranch } from '../planBaseBranch.js';
import { queuedModelLabel } from './epicQueueModelLabel.js';
import { prepareDurablePlan } from './durablePlanPreparation.js';
import { durablePlanSelectors } from './durablePlanSelectors.js';
import { ownedIssue } from './epicQueueState.js';
import { parseContextConfigRecord } from './planSpendCeiling.js';
import type { PlanIssue } from '../../config/planIssueManager.js';

export interface EpicDispatchFence { executionId: string; position: number; dispatchedAt: number }
type Model = { agent_alias: string; model_name: string };
type Settings = { models?: Model[]; run_ultrafix?: boolean; ultrafix_goal?: number | null; ultrafix_max_cycles?: number | null };

function frozenSelection(selection: { agent_alias: string | null; model_name: string | null }) {
    return { agent_alias: selection.agent_alias ?? undefined, model_name: selection.model_name ?? undefined };
}

async function scheduledOptions(draftId: string, issueNumber: number, fence: EpicDispatchFence) {
    const owner = { draftId, executionId: fence.executionId };
    const [item, queue, first] = await Promise.all([
        ownedIssue(db, owner, { issueNumber, position: fence.position }).where({ dispatched_at: fence.dispatchedAt })
            .whereIn('state', ['dispatched', 'blocked']).first('dispatch_settings'),
        db('epic_execution_queues').where({ draft_id: draftId, execution_id: fence.executionId, status: 'active' }).first('use_epic', 'head_selection'),
        db('epic_execution_queue_issues').where({ draft_id: draftId, execution_id: fence.executionId }).orderBy('position').first('issue_number'),
    ]);
    if (!item || !queue || !first) throw new Error('Epic dispatch occurrence changed before reservation');
    const settings = (item.dispatch_settings ? JSON.parse(item.dispatch_settings) : {}) as Settings;
    // Headless graphs still apply the head the request selected. Ordinary REST successors use their own saved model.
    const head = fence.position === 0 && queue.head_selection ? JSON.parse(queue.head_selection) as Model : null;
    return { settings, head, firstIssueNumber: Number(first.issue_number), useEpic: Boolean(queue.use_epic) };
}

function effectiveUltrafix(plan: PlanIssue, config: Record<string, unknown>, saved: Settings) {
    if (saved.run_ultrafix !== undefined) return { run_ultrafix: saved.run_ultrafix,
        ultrafix_goal: saved.ultrafix_goal ?? null, ultrafix_max_cycles: saved.ultrafix_max_cycles ?? null };
    const explicit = plan.run_ultrafix === null ? null : Boolean(plan.run_ultrafix);
    const enabled = explicit ?? (config.runUltrafix === true);
    const bounded = (value: unknown, max = Infinity) => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max ? value : null;
    return { run_ultrafix: enabled,
        ultrafix_goal: enabled ? (explicit ? bounded(plan.ultrafix_goal, 10) : null) ?? bounded(config.ultrafixGoal, 10) : null,
        ultrafix_max_cycles: enabled ? (explicit ? bounded(plan.ultrafix_max_cycles) : null) ?? bounded(config.ultrafixMaxCycles) : null };
}

async function scheduledModelLabels(selections: Array<{ agent_alias: string | null; model_name: string | null }>) {
    return Promise.all(selections.map(async ({ agent_alias, model_name }) => {
        if (!agent_alias || !model_name) throw new Error('Missing model selection for scheduled issue');
        const label = await queuedModelLabel({ agent_alias, model_name });
        if (!label) throw new Error('Could not resolve model selection for scheduled issue');
        return label;
    }));
}

function queuedSelections(settings: Settings, head: Model | null, plan: PlanIssue) {
    return settings.models?.length ? Promise.resolve(settings.models)
        : Promise.resolve(head ?? resolvePlanIssueDefaultSelection(plan)).then(selection => [selection]);
}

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
    const { settings, head, firstIssueNumber, useEpic } = await scheduledOptions(draftId, issueNumber, fence);
    const [repoOwner, repoName] = repository.split('/');
    const octokit = await getAuthenticatedOctokit();
    const response = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', {
        owner: repoOwner, repo: repoName, issue_number: issueNumber,
    });
    if (response.data.state !== 'open') throw new Error('Epic child is no longer open');
    const issueId = response.data.id;
    const ledger = issueDispatchLedger(db);
    const observedGeneration = await ledger.readGeneration(githubDispatchIdentity(issueId));
    const [plan, draft, cap] = await Promise.all([
        db<PlanIssue>('plan_issues').where({ draft_id: draftId, issue_number: issueNumber }).first(),
        db('task_drafts').where({ draft_id: draftId }).first('user_id', 'context_config', 'name'),
        readIssueCostCapOverride(repository, issueNumber),
    ]);
    if (!plan || !draft?.user_id) throw new Error('Scheduled issue or draft owner is unavailable');
    const config = parseContextConfigRecord(draft.context_config);
    const fallbackBranch = planBaseBranchFromConfig(config)
        || await readVerifiedRepositoryDefaultBranch(octokit, { owner: repoOwner, repo: repoName });
    const durablePlanPreparation = prepareDurablePlan(fallbackBranch, useEpic ? {
        draftId, firstIssueNumber, planName: draft.name || 'Unnamed Plan', existingLabel: epicLabel ?? config.epicLabel,
    } : undefined);
    const selections = await queuedSelections(settings, head, plan);
    const models = await scheduledModelLabels(selections);
    const current = response.data.labels.map(label => typeof label === 'string' ? label : label.name)
        .filter((name): name is string => !!name);
    const routing = durablePlanSelectors({ current, models, triggeringLabel: primaryLabel, autoMerge,
        epicLabel: durablePlanPreparation.epic?.label, fallbackBranch, preserveIssueBases: false });
    const accepted = await reserveIssueIngress(ledger, {
        issueId, observedGeneration,
        source: { kind: 'plan', occurrenceId: JSON.stringify([draftId, fence.executionId, fence.position, fence.dispatchedAt]) },
        data: { repoOwner, repoName, number: issueNumber, triggeringLabel: primaryLabel, userId: String(draft.user_id), ...routing, durablePlanPreparation,
            durablePlanBudgetUsd: planBudgetUsd ?? null, durableCostCapOverrideUsd: cap == null ? null : Number(cap) },
        occurrence: { plan: {
            id: plan.id, draftId, taskId: plan.task_id, updatedAt: plan.updated_at, startProcessing: true, epic: fence,
            settings: { ...effectiveUltrafix(plan, config, settings), ...frozenSelection(selections[0]) },
        } },
    });
    if (accepted.outcome === 'busy' || accepted.outcome === 'stale') throw new Error('Another dispatch owns this issue');
    return true;
}
