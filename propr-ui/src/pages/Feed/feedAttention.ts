import type { PlannerDraft } from '../../api/plannerTypes';
import type { TaskGroup } from '../../components/TaskList/types';
import { notificationReviewOutcome } from '../inboxUtils';
import { feedTaskId, type FeedGroup } from './feedModel';

export interface AttentionRequest {
  key: string;
  repository: string;
  entity: FeedGroup['entity'];
  reference?: number;
  taskId?: string;
  draftId?: string;
  latestId: string;
  latestSeverity: FeedGroup['latest']['severity'];
  planDecision: boolean;
}

export interface FeedCurrentState {
  attention: boolean;
  label: string;
  /** Exact current subject identity used to count one decision, not events. */
  identity?: string;
  taskId?: string;
}

export const UNVERIFIED: FeedCurrentState = Object.freeze({ attention: false, label: 'Current state not verified' });

function mayNeedAttention(group: FeedGroup): boolean {
  const { latest } = group;
  if (latest.kind === 'plan') return latest.actions.includes('approve_execute') || latest.actions.includes('refine') || latest.severity === 'error';
  if (latest.kind === 'system_failure' || latest.kind === 'indexing') return false;
  const review = notificationReviewOutcome(latest);
  return latest.severity === 'error' || latest.severity === 'warning' || Boolean(review && (review.issueCount || review.reviewerFailed))
    || latest.kind === 'review';
}

/** The notification is historical evidence, not proof the task still needs work. */
export function attentionRequest(group: FeedGroup): AttentionRequest | null {
  if (!mayNeedAttention(group)) return null;
  const { latest } = group;
  const taskId = feedTaskId(group);
  const draftId = latest.target.type === 'plan' ? latest.target.draftId : undefined;
  if (!taskId && !draftId) return null;
  return { key: group.key, repository: group.repository, entity: group.entity, reference: group.reference,
    taskId, draftId, latestId: latest.id, latestSeverity: latest.severity,
    planDecision: latest.actions.includes('approve_execute') || latest.actions.includes('refine') };
}

function matchesTaskSubject(request: AttentionRequest, group: TaskGroup): boolean {
  if (!request.taskId || `${group.repoOwner}/${group.repoName}` !== request.repository || !group.tasks.some(task => task.id === request.taskId) || group.tasks.some(task => (task.repository ?? `${task.repositoryOwner}/${task.repositoryName}`) !== request.repository)) return false;
  if (request.entity === 'pr') return group.tasks.some(task => task.prNumber === request.reference);
  if (request.entity === 'issue') return group.tasks.some(task => task.issueNumber === request.reference || task.linkedIssueNumber === request.reference);
  return request.entity === 'task';
}

export function currentTaskAttention(request: AttentionRequest, group: TaskGroup | null): FeedCurrentState {
  if (!group || !matchesTaskSubject(request, group)) return UNVERIFIED;
  // The actual grouped Tasks API, not notification occurrence time, decides
  // which run superseded the old failure or review.
  const head = group.tasks[0];
  if (!head || (group.tasks[1] && head.createdAt === group.tasks[1].createdAt)) return UNVERIFIED;
  const base = { identity: JSON.stringify([request.repository, group.key]), taskId: head.id };
  if (group.tasks.some(task => task.prState === 'merged') || ['merged', 'closed'].includes(head.planIssueStatus?.toLowerCase() ?? '')) {
    return { ...base, attention: false, label: 'Merged or closed' };
  }
  const outcome = taskOutcome(head);
  return outcome === UNVERIFIED ? UNVERIFIED : { ...base, ...outcome };
}

function taskOutcome(head: TaskGroup['tasks'][number]): FeedCurrentState {
  switch (head.status) {
    case 'failed': return { attention: true, label: 'Latest run failed' };
    case 'completed':
      if (head.reviewOutcome === 'findings') return { attention: true, label: 'Latest review has findings' };
      if (head.reviewOutcome === 'reviewer_failed') return { attention: true, label: 'Latest review incomplete' };
      return { attention: false, label: 'Latest run completed' };
    case 'merged': return { attention: false, label: 'Merged' };
    case 'cancelled': return { attention: false, label: 'Latest run cancelled' };
    case 'waiting':
    case 'queued':
    case 'pending': return { attention: false, label: 'Newer work queued' };
    case 'processing':
    case 'active':
    case 'implementing':
    case 'claude_execution':
    case 'post_processing': return { attention: false, label: 'Work in progress' };
    default: return UNVERIFIED;
  }
}

export function currentPlanAttention(request: AttentionRequest, draft: PlannerDraft | null): FeedCurrentState {
  if (!draft || draft.draft_id !== request.draftId || draft.repository !== request.repository) return UNVERIFIED;
  const identity = JSON.stringify([request.repository, 'plan', draft.draft_id]);
  if (draft.status === 'review' && request.planDecision) return { identity, attention: true, label: 'Plan awaiting review' };
  if (draft.status === 'failed' && request.latestSeverity === 'error') return { identity, attention: true, label: 'Plan failed' };
  return { identity, attention: false, label: 'Plan status updated' };
}

/** A linked issue and PR can resolve to the same current Tasks group. Count the
 * newest loaded representative once; a read timestamp never clears attention. */
export function attentionKeys(groups: readonly FeedGroup[], states: ReadonlyMap<string, FeedCurrentState>): Set<string> {
  const keys = new Set<string>(), seen = new Set<string>();
  for (const group of groups) {
    const state = states.get(group.key);
    if (!state?.attention || !state.identity || seen.has(state.identity)) continue;
    seen.add(state.identity);
    keys.add(group.key);
  }
  return keys;
}
