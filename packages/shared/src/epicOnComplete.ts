/**
 * What ProPR does with a plan's epic pull request once every issue of the epic is done.
 * Stored as `epicOnComplete` in the plan's execution settings (`task_drafts.context_config`).
 *
 * - `none`: nothing; the epic pull request stays as it is (a draft). The default.
 * - `review`: mark the epic pull request ready for review.
 * - `merge`: mark it ready for review; merging it is a later step.
 */
export const EPIC_ON_COMPLETE_VALUES = ['none', 'review', 'merge'] as const;
export type EpicOnComplete = (typeof EPIC_ON_COMPLETE_VALUES)[number];
export const DEFAULT_EPIC_ON_COMPLETE: EpicOnComplete = 'none';

export function isEpicOnComplete(value: unknown): value is EpicOnComplete {
  return typeof value === 'string' && (EPIC_ON_COMPLETE_VALUES as readonly string[]).includes(value);
}

/** The stored policy, or `none` when it is absent or not a known value. */
export function resolveEpicOnComplete(value: unknown): EpicOnComplete {
  return isEpicOnComplete(value) ? value : DEFAULT_EPIC_ON_COMPLETE;
}

/** Whether the policy marks the completed epic's pull request ready for review. */
export function epicOnCompleteMarksReady(value: unknown): boolean {
  const policy = resolveEpicOnComplete(value);
  return policy === 'review' || policy === 'merge';
}

/** The message a start or settings update gets when it sets a policy on a plan without an epic. */
export const EPIC_ON_COMPLETE_REQUIRES_EPIC = 'epicOnComplete can only be set on a plan that uses an epic (useEpic: true)';

/** Whether a requested policy is refused because the plan does not use an epic. */
export function epicOnCompleteRequiresEpic(value: unknown, useEpic: boolean): boolean {
  return !useEpic && isEpicOnComplete(value) && value !== 'none';
}
