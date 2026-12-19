import type { UnprocessedComment } from '@propr/core';

/** Preserve the raw accepted source and digest for work receipts. Only the
 * prompt copy loses controls and GitHub's rendered HTML.
 */
export function automaticCiPromptCopy(comment: UnprocessedComment): UnprocessedComment {
    if (!comment.automaticCiExact) return comment;
    const prompt = { ...comment, body: comment.body.replace(/<!--[\s\S]*?(?:-->|$)/g, '').trim() };
    delete prompt.body_html;
    return prompt;
}

/** Preserve a missing or withdrawn report's cancellation fence in the
 * automatic batch history, even if its payload never reaches the handoff. */
export function automaticCiDiscussionCohort(
    queued: readonly number[], releasedClaims?: ReadonlySet<number>, handoff: readonly number[] = [],
): Set<number> {
    return new Set([...queued, ...handoff, ...(releasedClaims ?? [])]);
}

/** Do not reintroduce raw accepted CI reports as a second history block. */
export function separateAutomaticCiDiscussion<T extends { id: number }>(
    discussion: T[], execution: readonly UnprocessedComment[], cohortIds: ReadonlySet<number> = new Set(),
): T[] {
    const scopedReports = new Set(cohortIds);
    for (const comment of execution) if (comment.automaticCiExact) scopedReports.add(comment.id);
    return scopedReports.size ? discussion.filter(comment => !scopedReports.has(comment.id)) : discussion;
}
