import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import type { Logger } from 'pino';
import type { EnhancedLogger } from '../utils/logger.js';
import { planItemIssueType } from '@propr/shared';
import { createPlanIssue } from '../config/planIssueManager.js';
import { buildUserNotesCommentBody, type PlanTaskAttachment } from './taskExecutionHelpers.js';
import { withRetry, retryConfigs } from '../utils/retryHandler.js';
import { isUnsupportedIssueTypeError } from './githubIssueTypeError.js';

export interface PlanTask {
  id?: string;
  title: string;
  body: string;
  implementation: string;
  notes?: string;
  attachments?: PlanTaskAttachment[];
  /** Native GitHub Issue Type (e.g. "Task", "Bug", "Feature"); defaults to "Task". */
  issueType?: string;
  /** Ids of other tasks in the same plan that must be implemented first. */
  dependsOn?: string[];
  /** Existing GitHub issue references outside this plan (e.g. "#2377" or "owner/repo#2377") that block this task. */
  blockedByIssues?: string[];
  issue_number?: number;
  issue_url?: string;
}

export interface CreatedIssue {
  number: number;
  url: string;
  title: string;
  /** GitHub's REST id of the issue; the dependency API identifies a blocking issue by it. */
  id?: number;
}

export interface CreateIssueOptions {
  octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
  owner: string;
  repoName: string;
  task: PlanTask;
  draftId: string;
  correlatedLogger: Logger | EnhancedLogger;
  correlationId?: string;
  /** Recheck the exact publication admission immediately before an untyped retry. */
  beforeFallback?: () => Promise<unknown>;
}

export interface PostIssueCommentsOptions {
  octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
  owner: string;
  repoName: string;
  issueNumber: number;
  task: PlanTask;
  draftId: string;
  correlatedLogger: Logger | EnhancedLogger;
  correlationId?: string;
}

export interface ProcessTaskOptions {
  octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
  owner: string;
  repoName: string;
  task: PlanTask;
  taskIndex: number;
  draftId: string;
  repository: string;
  runUltrafix?: boolean;
  ultrafixGoal?: number | null;
  ultrafixMaxCycles?: number | null;
  correlatedLogger: Logger | EnhancedLogger;
  correlationId?: string;
  beforeFallback?: () => Promise<unknown>;
}

export interface ProcessTaskResult {
  success: boolean;
  issue?: CreatedIssue;
  error?: string;
  /** The create request was definitively rejected, not a lost/uncertain response. */
  creationRejected?: boolean;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Retry config for comments - GitHub can have propagation delays after issue creation
const commentRetryConfig = {
  ...retryConfigs.githubApi,
  maxAttempts: 4,
  baseDelay: 2000, // Start with 2s delay to allow GitHub propagation
};

export { isUnsupportedIssueTypeError } from './githubIssueTypeError.js';

export async function createGitHubIssue(options: CreateIssueOptions): Promise<CreatedIssue> {
  const { octokit, owner, repoName, task, draftId, correlatedLogger, correlationId } = options;

  let issueBody = task.body || '';
  issueBody += '\n\n---\n*Created by ProPR AI Planner*';

  const issueType = planItemIssueType(task);
  const basePayload = {
    owner,
    repo: repoName,
    title: task.title,
    body: issueBody,
    labels: ['propr-planned']
  };

  let response;
  try {
    response = await withRetry(
      () => octokit.request('POST /repos/{owner}/{repo}/issues', {
        ...basePayload,
        type: issueType,
      }),
      { ...retryConfigs.githubApi, maxAttempts: 1, correlationId },
      `create_issue_${owner}/${repoName}`
    );
  } catch (error) {
    if (!isUnsupportedIssueTypeError(error)) throw error;
    correlatedLogger.warn({
      draftId,
      owner,
      repo: repoName,
      issueType,
      status: (error as { status?: unknown })?.status,
      error: error instanceof Error ? error.message : String(error),
    }, 'GitHub rejected native issue type; retrying issue creation without type');
    // The first remote await may have outlived this publisher's exact claim.
    await options.beforeFallback?.();
    response = await withRetry(
      () => octokit.request('POST /repos/{owner}/{repo}/issues', basePayload),
      { ...retryConfigs.githubApi, maxAttempts: 1, correlationId },
      `create_issue_${owner}/${repoName}`
    );
  }

  correlatedLogger.info({
    draftId,
    issueNumber: response.data.number,
    issueUrl: response.data.html_url,
    issueType,
  }, 'Issue created');

  return {
    number: response.data.number,
    url: response.data.html_url,
    title: response.data.title,
    ...(typeof response.data.id === 'number' ? { id: response.data.id } : {})
  };
}

export async function postIssueComments(options: PostIssueCommentsOptions): Promise<void> {
  const { octokit, owner, repoName, issueNumber, task, draftId, correlatedLogger, correlationId } = options;

  // Post implementation as a separate comment if it exists
  if (task.implementation) {
    const commentBody = '**Suggested Implementation:**\n\n' + task.implementation;

    await withRetry(
      () => octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
        owner,
        repo: repoName,
        issue_number: issueNumber,
        body: commentBody
      }),
      { ...commentRetryConfig, correlationId },
      `post_implementation_comment_${issueNumber}`
    );

    correlatedLogger.info({
      draftId,
      issueNumber
    }, 'Implementation comment created');
  }

  // Post user notes and attachments as a separate comment if they exist
  const hasNotes = task.notes && task.notes.trim();
  const hasAttachments = task.attachments && task.attachments.length > 0;

  if (hasNotes || hasAttachments) {
    // Build comment body with images using direct URLs and linked text files
    // Files remain on the server and are not committed to the repository
    const userNotesCommentBody = buildUserNotesCommentBody({
      notes: task.notes,
      attachments: task.attachments || [],
      draftId,
      correlatedLogger
    });

    if (userNotesCommentBody) {
      await withRetry(
        () => octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
          owner,
          repo: repoName,
          issue_number: issueNumber,
          body: userNotesCommentBody
        }),
        { ...commentRetryConfig, correlationId },
        `post_notes_comment_${issueNumber}`
      );

      correlatedLogger.info({
        draftId,
        issueNumber,
        hasNotes: !!task.notes,
        attachmentCount: task.attachments?.length || 0
      }, 'User notes comment created');
    }
  }
}

/** An admission guard failure is not a GitHub refusal or an ordinary per-item failure. */
class BeforeFallbackError extends Error {
  constructor(cause: unknown) { super('Publication admission changed before issue fallback', { cause }); }
}

function guardFallback(beforeFallback?: () => Promise<unknown>): (() => Promise<void>) | undefined {
  if (!beforeFallback) return undefined;
  return async () => {
    try { await beforeFallback(); } catch (error) { throw new BeforeFallbackError(error); }
  };
}

export async function processTaskAndCreateIssue(options: ProcessTaskOptions): Promise<ProcessTaskResult> {
  const {
    octokit,
    owner,
    repoName,
    task,
    taskIndex,
    draftId,
    repository,
    runUltrafix,
    ultrafixGoal,
    ultrafixMaxCycles,
    correlatedLogger,
    correlationId
  } = options;

  correlatedLogger.info({
    draftId,
    taskIndex: taskIndex + 1,
    taskTitle: task.title
  }, 'Creating issue');

  let createdIssue: CreatedIssue;
  try {
    createdIssue = await createGitHubIssue({
      octokit,
      owner,
      repoName,
      task,
      draftId,
      correlatedLogger,
      correlationId,
      beforeFallback: guardFallback(options.beforeFallback)
    });
  } catch (issueError) {
    // Propagate the original claim/DB failure, just as the first-POST admission check does.
    if (issueError instanceof BeforeFallbackError) throw issueError.cause;
    correlatedLogger.error({
      draftId,
      taskIndex: taskIndex + 1,
      taskTitle: task.title,
      error: (issueError as Error).message
    }, 'Failed to create GitHub issue after retries');
    const status = (issueError as { status?: unknown })?.status;
    const creationRejected = typeof status === 'number' && [400, 401, 403, 404, 422, 429].includes(status);
    return { success: false, error: `Failed to create issue: ${(issueError as Error).message}`, creationRejected };
  }

  // Create plan_issue record to track this issue
  try {
    await createPlanIssue({
      draft_id: draftId,
      repository,
      issue_number: createdIssue.number,
      run_ultrafix: runUltrafix ?? null,
      ultrafix_goal: runUltrafix ? ultrafixGoal ?? null : null,
      ultrafix_max_cycles: runUltrafix ? ultrafixMaxCycles ?? null : null,
    });
    correlatedLogger.info({
      draftId,
      issueNumber: createdIssue.number
    }, 'Plan issue record created');
  } catch (planIssueError) {
    correlatedLogger.warn({
      err: (planIssueError as Error).message,
      draftId,
      issueNumber: createdIssue.number
    }, 'Failed to create plan issue record, continuing');
  }

  // Post implementation and user notes comments
  // Small delay to allow GitHub to propagate the issue
  await sleep(500);

  try {
    await postIssueComments({
      octokit,
      owner,
      repoName,
      issueNumber: createdIssue.number,
      task,
      draftId,
      correlatedLogger,
      correlationId
    });
  } catch (commentError) {
    // Issue was created successfully, but comments failed - log but don't fail the whole task
    correlatedLogger.warn({
      draftId,
      issueNumber: createdIssue.number,
      error: (commentError as Error).message
    }, 'Failed to post comments after retries, issue was created successfully');
  }

  return { success: true, issue: createdIssue };
}
