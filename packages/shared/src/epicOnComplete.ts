/**
 * What ProPR does with a plan's epic pull request once every issue of the epic is done.
 * Stored as `epicOnComplete` in the plan's execution settings (`task_drafts.context_config`).
 *
 * - `none`: nothing; the epic pull request stays as it is (a draft). The default.
 * - `review`: mark the epic pull request ready for review and run Ultrafix on it; when Ultrafix
 *   reaches its goal, notify that it is ready to merge.
 * - `merge`: the same, but when Ultrafix reaches its goal, ProPR merges it through auto-merge.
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

/** The plan id as it appears in the epic PR Ultrafix marker and its registration key. */
function markerDraftId(draftId: string): string {
  return draftId.replace(/[^A-Za-z0-9_.:-]/g, '');
}

/**
 * The hidden marker on the system `/ultrafix` command that the finalization policy posts on a
 * completed epic's pull request: one per plan and epic PR.
 */
export function epicPRUltrafixMarker(draftId: string, prNumber: number): string {
  return `<!-- propr:epic-ultrafix draft="${markerDraftId(draftId)}" pr=${prNumber} -->`;
}

/** The plan and pull request an epic PR Ultrafix marker in a comment body names, or null. */
export function parseEpicPRUltrafixMarker(body: string): { draftId: string; prNumber: number } | null {
  const match = /<!-- propr:epic-ultrafix draft="([A-Za-z0-9_.:-]+)" pr=([1-9][0-9]*) -->/.exec(body);
  return match ? { draftId: match[1], prNumber: Number(match[2]) } : null;
}

/**
 * Registers an epic PR Ultrafix command before it is posted (GitHub can deliver the comment's
 * webhook before the post returns). Webhook intake leaves a registered command to epic
 * finalization, which starts the loop from it only while it holds the plan's start authority.
 */
export function epicPRUltrafixCommandKey(owner: string, repo: string, prNumber: number, draftId: string): string {
  return `epic-pr-ultrafix:command:${owner}/${repo}#${prNumber}:${markerDraftId(draftId)}`;
}
