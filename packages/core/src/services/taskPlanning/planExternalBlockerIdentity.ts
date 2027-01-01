import type { EpicExternalBlocker } from './epicQueueSchedule.js';

export const blockerKey = (blocker: Pick<EpicExternalBlocker, 'repository' | 'number'>) => `${blocker.repository.toLowerCase()}#${blocker.number}`;
const blockerSignature = (blocker: EpicExternalBlocker) => JSON.stringify([blockerKey(blocker), blocker.id, blocker.declared === true]);
export function sameBlockers(left: readonly EpicExternalBlocker[], right: readonly EpicExternalBlocker[]): boolean {
  const expected = right.map(blockerSignature).sort();
  return left.length === right.length && left.map(blockerSignature).sort().every((signature, index) => signature === expected[index]);
}

// Declared prerequisites need separate authorization and exact REST-id proof even when a native link names the same issue.
export const blockerIdentity = blockerSignature;

export function isClosedBlocker(blocker: EpicExternalBlocker, data: unknown): boolean {
  const issue = data as { state?: unknown; id?: unknown; pull_request?: unknown };
  const exactId = typeof issue?.id === 'number' && Number.isSafeInteger(issue.id) && issue.id > 0 && (blocker.id === null || issue.id === blocker.id);
  return issue?.state === 'closed' && !issue.pull_request && (exactId || (!blocker.declared && blocker.id !== null && issue.id === undefined));
}
