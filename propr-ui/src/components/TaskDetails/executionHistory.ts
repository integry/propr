import type { HistoryItem } from './types';

const isExecution = (item: HistoryItem): boolean => {
  const state = item.state?.toUpperCase();
  return state === 'CLAUDE_EXECUTION' || state === 'CLAUDE_EXECUTION_STARTED';
};

const isLifecycleEntry = (item: HistoryItem): boolean =>
  isExecution(item) && !item.metadata?.event && !item.metadata?.description && !item.metadata?.syntheticRouting;

/** Older histories and the queue fallback may have a single unlabelled execution start. */
export const executionStarts = (history: HistoryItem[]): HistoryItem[] => {
  const entries = history.filter(isLifecycleEntry);
  return entries.filter((item, index) =>
    item.state?.toUpperCase() === 'CLAUDE_EXECUTION_STARTED' ||
    /^(?:(?:\w+ )*execution started|docker container started|running agent .+|generating task import prompt)$/i.test(item.reason ?? '') ||
    (index === 0 && !item.reason)
  );
};
