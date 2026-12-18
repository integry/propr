import { foldAgentRuntimeEvent } from './agentRuntime';
import { resolvedNoExtensions } from './taskKind';
import type { HistoryItem } from './types';

// A new attempt or a separately labelled checkpoint is not a phase update,
// even if the worker has not moved out of PROCESSING yet.
const isPreparation = (metadata: HistoryItem['metadata']): boolean =>
  !metadata?.terminalReason && !metadata?.syntheticRouting &&
  !metadata?.repositoryWorkflowDeferrals && !metadata?.agentCapacityDeferrals;

const canCombine = (previous: HistoryItem, next: HistoryItem): boolean => {
  const state = next.state?.toUpperCase();
  if (!state || previous.state?.toUpperCase() !== state) return false;
  const a = previous.metadata ?? {};
  const b = next.metadata ?? {};
  if (a.event || b.event || a.ultrafixCycle !== b.ultrafixCycle) return false;
  if (state !== 'PROCESSING') return state === 'PENDING' || state === 'POST_PROCESSING';
  return isPreparation(a) && isPreparation(b) && a.attemptNumber === b.attemptNumber &&
    !(a.model && b.model && a.model !== b.model) &&
    !(a.agentRuntime && b.agentRuntime);
};

// Consecutive updates to a pipeline phase represent one lifecycle. Keep its
// original start time and latest metadata. Execution entries can be distinct
// retries, checkpoints, or pool attempts, so never collapse those by state.
export const coalescePipelineHistory = (history: HistoryItem[]): HistoryItem[] => {
  const steps: HistoryItem[] = [];
  for (const item of history) {
    // Grant receipts repeat the current state. Exclude them before folding
    // runtime details and measuring elapsed time, not from the source history.
    if (item.metadata?.event === 'github.token_scope' || item.metadata?.event === 'agent.mcp_policy' || resolvedNoExtensions(item.metadata)) continue;
    const previous = steps[steps.length - 1];
    const folded = foldAgentRuntimeEvent(previous, item);
    if (folded) {
      steps[steps.length - 1] = folded;
      continue;
    }
    if (previous && canCombine(previous, item)) {
      steps[steps.length - 1] = {
        ...previous, ...item,
        state: previous.state,
        timestamp: previous.timestamp ?? item.timestamp,
        metadata: { ...previous.metadata, ...item.metadata },
      };
    } else {
      steps.push(item);
    }
  }
  return steps;
};
