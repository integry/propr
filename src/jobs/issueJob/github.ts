/**
 * GitHub operations for issue job processing.
 */

import type { Logger } from 'pino';
import { logger, handleError, getAuthenticatedOctokit, withRetry, retryConfigs, filterCommentByAuthor, safeAddLabel } from '@propr/core';
import type { IssueJobData, JobResult } from '@propr/core';
import type { JobContext, LabelCheckResult, IssueComment } from './types.js';

type AuthenticationRetry = <T>(operation: () => Promise<T>) => Promise<T>;
type AuthenticationErrorHandler = (
  error: unknown,
  context: string,
  metadata: { correlationId: string }
) => { category: string };

export async function getAuthenticatedClient(
  context: JobContext,
  authenticate: typeof getAuthenticatedOctokit = getAuthenticatedOctokit,
  retry?: AuthenticationRetry,
  classifyError: AuthenticationErrorHandler = handleError
): Promise<Awaited<ReturnType<typeof getAuthenticatedOctokit>>> {
  const { correlationId, stateManager, taskId, correlatedLogger } = context;
  try {
    const operation = () => authenticate();
    return await (retry
      ? retry(operation)
      : withRetry(operation, { ...retryConfigs.githubApi, correlationId }, 'get_authenticated_octokit'));
  } catch (authError) {
    // No claim was acquired. Supplying issueRef to handleError would retry
    // authentication just to remove a marker and report a failure on GitHub.
    const errorDetails = classifyError(authError, 'Worker: Failed to get authenticated Octokit instance', { correlationId });
    try {
      await stateManager.markTaskFailed(taskId, authError as Error, { errorCategory: errorDetails.category });
    } catch (stateError) {
      correlatedLogger.warn({ error: (stateError as Error).message }, 'Failed to update task state to failed');
    }
    throw authError;
  }
}

export async function ensureProcessingLabel(
  currentLabels: string[],
  context: JobContext,
  octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>,
  addLabel: typeof safeAddLabel = safeAddLabel
): Promise<void | JobResult> {
  if (currentLabels.includes(context.AI_PROCESSING_TAG)) {
    if (context.processingLabelPending) throw new Error('Cannot claim an existing issue processing label');
    return;
  }
  const added = await addLabel({
    octokit,
    owner: context.issueRef.repoOwner,
    repo: context.issueRef.repoName,
    issueNumber: context.issueRef.number,
    logger: context.correlatedLogger
  }, context.AI_PROCESSING_TAG, { requireSuccessfulPost: context.processingLabelPending });
  if (!context.processingLabelPending) return;
  if (!added) throw new Error('Could not confirm the issue processing label');
  // Do not infer ownership after an interrupted POST. A subsequent pickup
  // seeing an ambiguous marker must leave it alone rather than delete it.
  const stored = await context.stateManager.updateIssueRef(context.taskId, { processingLabelPending: false });
  if (!stored) throw new Error('Could not record the issue processing label');
  context.processingLabelPending = false;
  if (stored.state === 'cancelled') return { status: 'cancelled', reason: stored.terminalReason };
}

/**
 * A child of a matrix dispatch that saw the issue unfinished belongs to the
 * request whose first finished model may have labelled the issue done; that
 * label must not drop the request's other models. A job without a dispatch,
 * or dispatched after the issue was already done, is a stale duplicate.
 */
export function isUnfinishedDispatchSibling(issueRef: IssueJobData, doneTag: string): boolean {
  if (!issueRef.isChildJob || !issueRef.dispatchId || !Array.isArray(issueRef.dispatchIssueLabels)) return false;
  // A dispatch ID is also present on a one-model request. Pre-upgrade
  // delayed jobs lack a matrix receipt; don't guess that done is a sibling's.
  if (issueRef.hasDispatchSibling === false || (issueRef.isRetryFromRateLimit && issueRef.hasDispatchSibling !== true)) return false;
  return !issueRef.dispatchIssueLabels.includes(doneTag);
}

/**
 * @param ownTaskState - This job's task state when it started; a task that already
 * completed is a duplicate delivery even within its own dispatch.
 */
export function checkLabelConditions(currentLabels: string[], context: JobContext, ownTaskState?: string, staleRetry = false): LabelCheckResult {
  const { jobId, issueRef, AI_PRIMARY_TAG, AI_DONE_TAG } = context;
  if (currentLabels.includes(AI_DONE_TAG)) {
    if (!staleRetry && ownTaskState !== 'completed' && isUnfinishedDispatchSibling(issueRef, AI_DONE_TAG)) {
      logger.info({ jobId, issueNumber: issueRef.number, dispatchId: issueRef.dispatchId },
        `Issue has '${AI_DONE_TAG}' from a sibling model of the same request. Continuing.`);
      return { skip: false };
    }
    logger.warn({ jobId, issueNumber: issueRef.number }, `Issue already has '${AI_DONE_TAG}' tag. Skipping.`);
    return { skip: true, reason: 'Already done', terminalReason: 'skipped_issue_done' };
  }
  if (!currentLabels.includes(AI_PRIMARY_TAG)) {
    logger.warn({ jobId, issueNumber: issueRef.number }, `Issue no longer has primary tag '${AI_PRIMARY_TAG}'. Skipping.`);
    return { skip: true, reason: 'Primary tag missing', terminalReason: 'cancelled_label_removed' };
  }
  return { skip: false };
}

export async function fetchIssueComments(
  octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>,
  issueRef: IssueJobData,
  correlatedLogger: Logger,
  /** Selects from every comment, before author filtering. */
  select: (comments: IssueComment[]) => IssueComment[] | Promise<IssueComment[]> = comments => comments
): Promise<IssueComment[]> {
  try {
    // Fetch ALL comments with pagination to handle issues with 100+ comments
    const allComments: IssueComment[] = [];
    let page = 1;
    let hasMore = true;

    while (hasMore) {
      const commentsResp = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
        owner: issueRef.repoOwner, repo: issueRef.repoName, issue_number: issueRef.number, per_page: 100, page,
        mediaType: { format: 'full' }  // Get body_html with signed image URLs
      });
      const pageComments = commentsResp.data as IssueComment[];
      allComments.push(...pageComments);

      // Check if there are more pages
      const linkHeader = (commentsResp.headers as Record<string, string | undefined>).link;
      hasMore = Boolean(linkHeader && linkHeader.includes('rel="next"'));
      page++;
    }

    return (await select(allComments)).filter(comment => {
      // A requested retry's instructions are posted with the app's credentials.
      if (issueRef.retryCommentId !== undefined && comment.id === issueRef.retryCommentId) return true;
      const filterResult = filterCommentByAuthor(comment.user.login, comment.user.type);
      return !filterResult.shouldFilter;
    });
  } catch (commentError) {
    correlatedLogger.warn({ issueNumber: issueRef.number, error: (commentError as Error).message }, 'Failed to fetch issue comments, continuing without them');
    return [];
  }
}
