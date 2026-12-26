import type { PlannerDraft } from '../../api/plannerTypes';
import type { ProprApi } from '@propr/client';
export type FeedTaskState = ProprApi.FeedTaskStates['states'][number];
import { notificationReviewOutcome } from '../inboxUtils';
import { feedRepoKey, feedTaskId, type FeedGroup } from './feedModel';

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
  return { key: group.key, repository: feedRepoKey(group.repository), entity: group.entity, reference: group.reference,
    taskId, draftId, latestId: latest.id, latestSeverity: latest.severity,
    planDecision: latest.actions.includes('approve_execute') || latest.actions.includes('refine') };
}

function matchesTaskSubject(request: AttentionRequest, state: FeedTaskState): boolean {
  if (!request.taskId || state.anchorId !== request.taskId || feedRepoKey(state.repository) !== feedRepoKey(request.repository)) return false;
  if (request.entity === 'pr') return state.prNumber === request.reference;
  if (request.entity === 'issue') return state.issueNumber === request.reference;
  return request.entity === 'task';
}

export function currentTaskAttention(request: AttentionRequest, state: FeedTaskState | null): FeedCurrentState {
  if (!state || !matchesTaskSubject(request, state)) return UNVERIFIED;
  const base = { identity: JSON.stringify([feedRepoKey(state.repository), state.headId]), taskId: state.headId };
  if (state.merged) return { ...base, attention: false, label: 'Merged' };
  if (request.entity === 'issue' && ['merged', 'closed'].includes(state.planIssueStatus?.toLowerCase() ?? '')) {
    return { ...base, attention: false, label: 'Issue merged or closed' };
  }
  const outcome = taskOutcome(state);
  return outcome === UNVERIFIED ? UNVERIFIED : { ...base, ...outcome };
}

function taskOutcome(head: FeedTaskState): FeedCurrentState {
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
  if (!draft || draft.draft_id !== request.draftId || feedRepoKey(draft.repository) !== feedRepoKey(request.repository)) return UNVERIFIED;
  const identity = JSON.stringify([feedRepoKey(request.repository), 'plan', draft.draft_id]);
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
