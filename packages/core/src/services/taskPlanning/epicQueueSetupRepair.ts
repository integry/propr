import { db } from '../../db/connection.js';
import { readIssueDispatchMode } from '../../queue/issueDispatchCutover.js';
import logger from '../../utils/logger.js';
import { getAuthenticatedOctokit } from '../../auth/githubAuth.js';
import { safeUpdateLabels } from '../../utils/github/labelOperations.js';
import { queuedModelLabel } from './epicQueueModelLabel.js';
import { persistRecoveredEpicLabel } from './epicQueueLabelRecovery.js';
import { getEpicExecutionQueue, type EpicExecutionQueue } from './epicQueueState.js';

/**
 * Recovery of an epic execution whose initial selector configuration (model and epic branch
 * labels) was interrupted: it is repaired from the labels GitHub already has, or left for the
 * queue to cancel as never dispatched.
 */

/** Recover a crash during initial selector configuration without publishing processing labels. */
export async function repairQueueSetup(queue: EpicExecutionQueue): Promise<boolean> {
  const mode = await readIssueDispatchMode(db);
  if (mode === 'transition') throw new Error('Issue dispatch is paused for cutover');
  if (mode === 'durable') return acceptedDurableHead(queue);
  const [owner, repo] = queue.repository.split('/');
  const octokit = await getAuthenticatedOctokit();
  const head = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', {
    owner, repo, issue_number: queue.issues[0],
  });
  const selection = queue.headSelection ?? await db('plan_issues').where({ draft_id: queue.draftId, issue_number: queue.issues[0] }).first('agent_alias', 'model_name');
  if (!selection?.agent_alias || !selection?.model_name) return false;
  const labels = head.data.labels.map(label => typeof label === 'string' ? label : label.name);
  const selectors = await verifiedQueueHeadSelectors(queue, selection, labels);
  if (!selectors) return false;
  const restored = await db('plan_issues').where({ draft_id: queue.draftId, issue_number: queue.issues[0] })
    .whereExists(db('epic_execution_queues').select('draft_id').where({ draft_id: queue.draftId,
      execution_id: queue.executionId, status: 'active', ready: false }))
    .update({ agent_alias: selection.agent_alias, model_name: selection.model_name });
  if (!restored) return false;
  // Finalization reads the saved selector; setup is not repaired until the recovered one is durable.
  if (selectors.epicLabel && !await persistRecoveredEpicLabel(db, queue, selectors.epicLabel, { status: 'active', ready: false })) return false;
  for (const issueNumber of queue.issues.slice(1)) {
    if (!await repairQueuedIssueSetup(queue, issueNumber, { selection, ...selectors }, octokit)) return false;
  }
  return true;
}

async function repairQueuedIssueSetup(queue: EpicExecutionQueue, issueNumber: number,
  { selection, epicLabel, modelLabel }: { selection: { agent_alias: string; model_name: string }; epicLabel?: string; modelLabel: string },
  octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>,
): Promise<boolean> {
  const [owner, repo] = queue.repository.split('/');
  const issue = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo, issue_number: issueNumber });
  const existing = issue.data.labels.map(label => typeof label === 'string' ? label : label.name)
    .filter((label): label is string => !!label);
  const configured = await db('plan_issues').where({ draft_id: queue.draftId, issue_number: issueNumber }).first('agent_alias', 'model_name');
  // UI queues retain each issue's selection. MCP persists its shared selection when claiming issues.
  const { resolvePlanIssueDefaultSelection } = await import('../../config/planIssueDefaults.js');
  const issueSelection = configured?.agent_alias && configured?.model_name ? configured : await resolvePlanIssueDefaultSelection(configured);
  if (!issueSelection.agent_alias || !issueSelection.model_name) return false;
  const issueModelLabel = issueSelection.agent_alias === selection.agent_alias && issueSelection.model_name === selection.model_name
    ? modelLabel : await queuedModelLabel(issueSelection);
  if (!issueModelLabel) return false;
  const remove = existing.filter(label => (label.startsWith('base-') && label !== epicLabel)
    || (label.startsWith('llm-') && label !== issueModelLabel) || (!queue.autoMerge && label === 'auto-merge'));
  const { updatePlanIssue } = await import('../../config/planIssueManager.js');
  const current = await getEpicExecutionQueue(queue.draftId);
  if (current?.executionId !== queue.executionId || current.status !== 'active' || current.ready) return false;
  await updatePlanIssue(queue.draftId, issueNumber, issueSelection);
  const result = await safeUpdateLabels({ octokit, owner, repo, issueNumber,
    logger: logger.withCorrelation(`epic-setup-repair-${queue.draftId}`) }, remove,
  [...(epicLabel ? [epicLabel] : []), issueModelLabel, ...(queue.autoMerge ? ['auto-merge'] : [])]);
  if (!result.success) throw new Error(result.errors.join('; '));
  return true;
}

async function verifiedQueueHeadSelectors(queue: EpicExecutionQueue,
  selection: { agent_alias: string; model_name: string }, labels: (string | undefined)[]
): Promise<{ epicLabel?: string; modelLabel: string } | null> {
  const draft = await db('task_drafts').where({ draft_id: queue.draftId }).first('context_config');
  const context = typeof draft?.context_config === 'string' ? JSON.parse(draft.context_config || '{}') : draft?.context_config;
  const epicLabel = queue.useEpic ? (typeof context?.epicLabel === 'string' ? context.epicLabel : labels.find(label => label?.startsWith('base-'))) : undefined;
  const modelLabel = await queuedModelLabel(selection);
  // If dispatch never established selectors, its external outcome is uncertain.
  // Do not silently create an epic or choose a default model during recovery.
  if (!modelLabel || !labels.includes(modelLabel) || (queue.useEpic && (!epicLabel || !labels.includes(epicLabel)))) return null;
  return { epicLabel, modelLabel };
}

async function acceptedDurableHead(queue: EpicExecutionQueue): Promise<boolean> {
    // The transaction's receipt, not mutable GitHub labels, proves this head was admitted.
    // Successor configuration is saved on the queue or resolved at the child's reservation.
    const head = queue.items[0];
    const draft = await db('task_drafts').where({ draft_id: queue.draftId }).first('context_config');
    const config = typeof draft?.context_config === 'string' ? JSON.parse(draft.context_config) : draft?.context_config;
    if (!head || (queue.useEpic && !config?.epicLabel)) return false;
    if (head.dispatchedAt === null) return queue.mode === 'graph' && queue.items.some(item => item.externalBlockers.length > 0);
    const key = 'plan:' + JSON.stringify([queue.draftId, queue.executionId, head.position, head.dispatchedAt]);
    return Boolean(await db('issue_dispatch_attempts').where({ request_key: key }).first('id'));
}
