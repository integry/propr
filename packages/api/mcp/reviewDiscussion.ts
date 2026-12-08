import { McpError } from './config.js';
import { getProcessedReviewCommentsKey } from '@propr/core';
import { parseStructuredReview } from '../../../src/jobs/reviewOutputParser.js';
import type { McpPrincipal } from './policy.js';
import type { ToolDeps } from './tools.js';
import { parseCommentAttachments } from '../services/commentAttachmentFetch.js';

export interface ReviewComment { id: number; body?: string | null; html_url: string; created_at: string; user: { login: string } | null }

export interface ReviewSummary {
  score: number | null;
  reviewedHead: string | null;
  matchesCurrentHead: boolean | null;
}

/** Parse the non-prose fields from a ProPR AI review comment. */
export function summarizeReviewComment(body: string | null | undefined, currentHead: string): ReviewSummary | null {
  const text = body || '';
  const marker = /<!-- propr:ai-review\b([^>]*)-->/.exec(text);
  if (!marker) return null;
  const reviewedHead = /\bhead="([a-f0-9]{40})"/.exec(marker[1] || '')?.[1] || null;
  return {
    score: parseStructuredReview(text).score,
    reviewedHead,
    matchesCurrentHead: reviewedHead === null ? null : reviewedHead === currentHead,
  };
}

/**
 * GitHub's per-issue comments REST endpoint pages oldest-first only — it has no
 * ordering parameters — so reading from the newest end has to go through the
 * GraphQL comment connection with `last`/`before`.
 */
const NEWEST_COMMENTS_QUERY = `query($owner:String!,$repo:String!,$number:Int!,$last:Int!,$before:String){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$number){
      comments(last:$last,before:$before){
        pageInfo{hasPreviousPage startCursor}
        nodes{databaseId body url createdAt author{login}}
      }
    }
  }
}`;

interface GraphCommentPage {
  repository: { pullRequest: { comments: {
    pageInfo: { hasPreviousPage: boolean; startCursor: string | null };
    nodes: Array<{ databaseId: number | null; body: string | null; url: string; createdAt: string; author: { login: string } | null }>;
  } | null } | null } | null;
}

/**
 * GitHub answers an undecodable `before` cursor with a GraphQL error
 * (`INVALID_CURSOR_ARGUMENTS`, "`x` does not appear to be a valid cursor.").
 */
function isInvalidCursorError(error: unknown): boolean {
  const value = error as { errors?: Array<{ type?: unknown; message?: unknown }>; message?: unknown } | null;
  const messages = [value?.message, ...(Array.isArray(value?.errors) ? value.errors.flatMap(item => [item?.type, item?.message]) : [])];
  return messages.some(message => typeof message === 'string' && (message === 'INVALID_CURSOR_ARGUMENTS' || /\bvalid cursor\b/i.test(message)));
}

/**
 * The newest `limit` comments, newest first, with the cursor that continues
 * backwards through the discussion. `nextCursor` is null at the first comment.
 */
export async function readNewestComments(
  principal: McpPrincipal, target: { repository: string; pullRequest: number; limit: number; before?: string },
): Promise<{ comments: ReviewComment[]; nextCursor: string | null }> {
  const [owner, repo] = target.repository.split('/');
  let response: GraphCommentPage;
  try {
    response = await principal.github.graphql<GraphCommentPage>(NEWEST_COMMENTS_QUERY, {
      owner, repo, number: target.pullRequest, last: target.limit, before: target.before ?? null,
    });
  } catch (error) {
    if (target.before !== undefined && isInvalidCursorError(error)) {
      throw new McpError('CURSOR_INVALID', 'cursor is not a discussion cursor returned by get_pull_request_discussion. Read again without cursor and continue with the returned nextCursor.', 400, { stage: 'validation' });
    }
    throw error;
  }
  const connection = response.repository?.pullRequest?.comments;
  if (!connection) throw new McpError('NOT_FOUND', 'Pull request discussion is not readable.', 404);
  // A connection window is always returned oldest-first; newest-first is its reverse.
  const comments = [...connection.nodes].reverse().map(node => ({
    id: Number(node.databaseId), body: node.body, html_url: node.url,
    created_at: node.createdAt, user: node.author ? { login: node.author.login } : null,
  }));
  return { comments, nextCursor: connection.pageInfo?.hasPreviousPage ? connection.pageInfo.startCursor : null };
}

/** The worker's `/fix` only gathers reviews this recent; older ones offer nothing to select. */
export const FIX_REVIEW_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

export async function projectDiscussionComment(deps: ToolDeps, comment: ReviewComment, target: { repository: string; pullRequest: number; head: string; bodyOffset: number }): Promise<Record<string, unknown>> {
  const body = comment.body || '';
  const marker = /<!-- propr:ai-review\b([^>]*)-->/.exec(body);
  const metadata = marker?.[1] || '';
  const reviewedHead = /\bhead="([a-f0-9]{40})"/.exec(metadata)?.[1] || null;
  const taskId = /\btask="([^"]+)"/.exec(metadata)?.[1];
  let review;
  if (marker) {
    const [owner, repo] = target.repository.split('/');
    const key = getProcessedReviewCommentsKey(owner, repo, target.pullRequest);
    const [processedComments, processedFindings, declinedFindings] = await Promise.all([
      deps.redisClient.sMembers(key), deps.redisClient.sMembers(`${key}:findings`), deps.redisClient.sMembers(`${key}:declined`),
    ]);
    const parsed = parseStructuredReview(body);
    const recent = Date.parse(comment.created_at) >= Date.now() - FIX_REVIEW_MAX_AGE_MS;
    const eligible = recent && (reviewedHead === null || reviewedHead === target.head);
    const findings = parsed.actionableFindings.map(finding => {
      const record = `${comment.id}:F:${finding.id.toUpperCase()}`;
      const commentConsumed = processedComments.includes(String(comment.id));
      const consumed = commentConsumed || processedFindings.includes(record);
      // Like the worker's `/fix`: a finding an earlier run declined stays out of the
      // current (bare `/fix`) set, but naming it explicitly selects it again. A whole
      // review consumed at comment level is skipped by the worker, so not here either.
      const declined = consumed && !commentConsumed && declinedFindings.includes(record);
      return { ...finding, consumed, declined, current: eligible && !consumed, selectable: recent && (!consumed || declined) };
    });
    // Suggestions get the identical consumed filtering as findings: a suggestion
    // an earlier /fix run already implemented must not be selectable again, or a
    // retry would silently redo work and its receipt would misreport the scope.
    const suggestions = parsed.suggestions.map(suggestion => {
      const consumed = processedComments.includes(String(comment.id)) || processedFindings.includes(`${comment.id}:S:${suggestion.id}`);
      return { ...suggestion, consumed, current: eligible && !consumed, selectable: recent && !consumed };
    });
    review = { ...parsed, actionableFindings: findings, currentFindingIds: findings.filter(finding => finding.current).map(finding => finding.id),
      suggestions, currentSuggestionIds: suggestions.filter(suggestion => suggestion.current).map(suggestion => suggestion.id),
      // Head-independent, like the worker's `/fix`: fix_review_findings re-anchors
      // these onto the current head instead of refusing a review of an older one.
      selectableFindingIds: findings.filter(finding => finding.selectable).map(finding => finding.id),
      selectableSuggestionIds: suggestions.filter(suggestion => suggestion.selectable).map(suggestion => suggestion.id),
      reviewedHead, matchesCurrentHead: reviewedHead === null ? null : reviewedHead === target.head,
      partial: /\bpartial="true"/.test(metadata), coverage: reviewedHead === null ? 'legacy_head_unknown' : /\bpartial="true"/.test(metadata) ? 'partial' : 'full_diff',
      taskId: taskId ? decodeTaskId(taskId) : null };
  }
  // Attachments are discovered across the whole body, not just the returned chunk,
  // so get_comment_attachment can address every image by index or id.
  const attachments = parseCommentAttachments(body).map(({ index, attachmentId, type, alt }) => ({ index, attachmentId, type, alt, fetchable: type !== 'video' }));
  return { id: comment.id, url: comment.html_url, author: comment.user?.login, createdAt: comment.created_at,
    body: body.slice(target.bodyOffset, target.bodyOffset + 4096), nextBodyOffset: target.bodyOffset + 4096 < body.length ? target.bodyOffset + 4096 : null,
    ...(attachments.length ? { attachments } : {}), review };
}

export async function readDiscussionComment(principal: McpPrincipal, target: { repository: string; commentId: number; pullRequest: number }) {
  const [owner, repo] = target.repository.split('/');
  const { data } = await principal.github.request('GET /repos/{owner}/{repo}/issues/comments/{comment_id}', { owner, repo, comment_id: target.commentId });
  // A comment ID is repository-wide. Bind it to the requested PR as well.
  if (!data.issue_url.endsWith(`/issues/${target.pullRequest}`)) throw new McpError('NOT_FOUND', 'Comment does not belong to this pull request.', 404);
  return data;
}

function decodeTaskId(value: string): string | null {
  try { return decodeURIComponent(value); } catch { return null; }
}

/** GitHub review records that the issue-comment endpoint never returns. */
export type ReviewRecordSource = 'reviews' | 'review_comments';

const DISCUSSION_BODY_CHUNK = 4096;

interface GitHubReview { id: number; body?: string | null; html_url: string; state: string; submitted_at?: string | null; commit_id?: string | null; user?: { login: string } | null }
interface GitHubReviewComment {
  id: number; body?: string | null; html_url: string; created_at: string; user?: { login: string } | null; path: string;
  line?: number | null; original_line?: number | null; side?: string | null; in_reply_to_id?: number; pull_request_review_id?: number | null; commit_id?: string | null;
}

function bodyChunk(body: string | null | undefined, bodyOffset: number) {
  const text = body || '';
  return { body: text.slice(bodyOffset, bodyOffset + DISCUSSION_BODY_CHUNK), nextBodyOffset: bodyOffset + DISCUSSION_BODY_CHUNK < text.length ? bodyOffset + DISCUSSION_BODY_CHUNK : null };
}

/**
 * One oldest-first page of a pull request's submitted reviews (state and summary
 * body) or of its inline review comments (file, line, reply thread). Both live
 * outside `/issues/{n}/comments`, so a conversation read never contains them.
 */
export async function readReviewRecords(
  principal: McpPrincipal,
  target: { repository: string; pullRequest: number; source: ReviewRecordSource; page: number; limit: number; bodyOffset: number },
): Promise<{ records: Array<Record<string, unknown>>; fullPage: boolean }> {
  const [owner, repo] = target.repository.split('/');
  const paging = { owner, repo, pull_number: target.pullRequest, page: target.page, per_page: target.limit };
  if (target.source === 'reviews') {
    const { data } = await principal.github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews', paging) as { data: GitHubReview[] };
    return { fullPage: data.length === target.limit, records: data.map(review => ({
      id: review.id, kind: 'review', url: review.html_url, author: review.user?.login, createdAt: review.submitted_at ?? null,
      state: review.state, commitId: review.commit_id ?? null, ...bodyChunk(review.body, target.bodyOffset),
    })) };
  }
  const { data } = await principal.github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}/comments', { ...paging, sort: 'created', direction: 'asc' }) as { data: GitHubReviewComment[] };
  return { fullPage: data.length === target.limit, records: data.map(comment => ({
    id: comment.id, kind: 'review_comment', url: comment.html_url, author: comment.user?.login, createdAt: comment.created_at,
    path: comment.path, line: comment.line ?? comment.original_line ?? null, side: comment.side ?? null,
    reviewId: comment.pull_request_review_id ?? null, inReplyToId: comment.in_reply_to_id ?? null, commitId: comment.commit_id ?? null,
    ...bodyChunk(comment.body, target.bodyOffset),
  })) };
}
