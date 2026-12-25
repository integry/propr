/** Structural guards for the webhook payload shapes the handler dispatches on. */
import type {
    IssuesEvent, IssuesLabeledEvent,
    IssueCommentEvent, IssueCommentCreatedEvent, IssueCommentDeletedEvent, IssueCommentEditedEvent,
    PullRequestReviewCommentEvent, PullRequestReviewCommentCreatedEvent,
    PullRequestReviewCommentDeletedEvent, PullRequestReviewCommentEditedEvent,
    PullRequestEvent, CheckRunEvent, CheckSuiteEvent, PushEvent,
} from '@octokit/webhooks-types';
import type { StatusEventPayload } from './checkRunHandler.js';
import type { ClosedPullRequestBranch } from '../git/closedPullRequestBranch.js';

export function getRepositoryFullName(payload: unknown): string | null {
    if (typeof payload !== 'object' || payload === null || !('repository' in payload)) return null;
    const repository = (payload as { repository?: unknown }).repository;
    if (typeof repository !== 'object' || repository === null || !('full_name' in repository)) return null;
    const fullName = (repository as { full_name?: unknown }).full_name;
    return typeof fullName === 'string' && fullName.trim() ? fullName.trim() : null;
}

export function isIssuesEvent(payload: unknown): payload is IssuesEvent {
    return typeof payload === 'object' && payload !== null && 'issue' in payload && 'action' in payload && !('comment' in payload);
}

export const isIssuesLabeledEvent = (payload: IssuesEvent): payload is IssuesLabeledEvent => payload.action === 'labeled';

export function isIssueCommentEvent(payload: unknown): payload is IssueCommentEvent {
    return typeof payload === 'object' && payload !== null && 'issue' in payload && 'comment' in payload && 'action' in payload;
}

export const isIssueCommentCreatedEvent = (payload: IssueCommentEvent): payload is IssueCommentCreatedEvent => payload.action === 'created';
export const isIssueCommentDeletedEvent = (payload: IssueCommentEvent): payload is IssueCommentDeletedEvent => payload.action === 'deleted';
export const isIssueCommentEditedEvent = (payload: IssueCommentEvent): payload is IssueCommentEditedEvent => payload.action === 'edited';

export function isPullRequestReviewCommentEvent(payload: unknown): payload is PullRequestReviewCommentEvent {
    return typeof payload === 'object' && payload !== null && 'pull_request' in payload && 'comment' in payload && 'action' in payload;
}

export const isPullRequestReviewCommentCreatedEvent = (payload: PullRequestReviewCommentEvent): payload is PullRequestReviewCommentCreatedEvent => payload.action === 'created';
export const isPullRequestReviewCommentDeletedEvent = (payload: PullRequestReviewCommentEvent): payload is PullRequestReviewCommentDeletedEvent => payload.action === 'deleted';
export const isPullRequestReviewCommentEditedEvent = (payload: PullRequestReviewCommentEvent): payload is PullRequestReviewCommentEditedEvent => payload.action === 'edited';

/** GitHub's webhook schemas allow a null comment author, even though the
 * installed webhook TypeScript definitions still require a User. Never use
 * the delivery sender in place of the comment's own identifiable author. */
export function hasCommentAuthor(comment: { user?: { login?: unknown } | null } | null | undefined): boolean {
    const login = comment?.user?.login;
    return typeof login === 'string' && login.trim().length > 0;
}

export function isUnattributableCommentEvent(eventType: string, payload: unknown): boolean {
    const event = eventType === 'issue_comment' && isIssueCommentEvent(payload) ? payload
        : eventType === 'pull_request_review_comment' && isPullRequestReviewCommentEvent(payload) ? payload : null;
    // Deletion by comment ID withdraws previous work; it does not authorize a new request.
    return !!event && (event.action === 'created' || event.action === 'edited') && !hasCommentAuthor(event.comment);
}

export function isPullRequestEvent(payload: unknown): payload is PullRequestEvent {
    return typeof payload === 'object' && payload !== null && 'pull_request' in payload && 'action' in payload && !('comment' in payload);
}

export function isCheckRunEvent(payload: unknown): payload is CheckRunEvent {
    return typeof payload === 'object' && payload !== null && 'check_run' in payload && 'action' in payload;
}

export function isCheckSuiteEvent(payload: unknown): payload is CheckSuiteEvent {
    return typeof payload === 'object' && payload !== null && 'check_suite' in payload && 'action' in payload && !('check_run' in payload);
}

export function isPushEvent(payload: unknown): payload is PushEvent {
    return typeof payload === 'object' && payload !== null && 'ref' in payload && 'commits' in payload && !('action' in payload);
}

export function isStatusEvent(payload: unknown): payload is StatusEventPayload {
    return typeof payload === 'object' && payload !== null && 'sha' in payload && 'state' in payload && !('action' in payload) && !('commits' in payload);
}

/** Returns same-repo head coordinates when a pull_request.closed webhook arrives. */
export function getClosedSameRepoPullRequestHead(
    eventType: string,
    payload: unknown,
): ClosedPullRequestBranch | null {
    if (eventType !== 'pull_request' || !isPullRequestEvent(payload) || payload.action !== 'closed') return null;
    const repository = getRepositoryFullName(payload);
    const pr = payload.pull_request;
    if (!pr || !repository || typeof pr.head?.repo?.full_name !== 'string'
        || pr.head.repo.full_name.toLowerCase() !== repository.toLowerCase()
        || typeof pr.head.ref !== 'string' || typeof pr.head.sha !== 'string'
        || !Number.isSafeInteger(pr.number) || typeof pr.closed_at !== 'string') return null;
    const [owner, repoName, extra] = repository.split('/');
    if (!owner || !repoName || extra !== undefined) return null;
    return { owner, repoName, ref: pr.head.ref, sha: pr.head.sha, number: pr.number, closedAt: pr.closed_at };
}
