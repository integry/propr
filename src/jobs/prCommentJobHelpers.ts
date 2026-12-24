import { createHash } from 'node:crypto';
import { jobDataForStorage } from './agentCapacitySnapshot.js';
import { logger } from '@propr/core';
import type { Logger } from 'pino';
import fs from 'fs-extra';
import type { Redis } from 'ioredis';
import { TaskStates, getExecutionLogDirectory } from '@propr/core';
import type { WorkerStateManager } from '@propr/core';
import { db } from '@propr/core';
import { filterCommentByAuthor } from '@propr/core';
import type { UnprocessedComment, CommentJobData } from '@propr/core';
import { extractLinkedIssuesAcceptanceCriteria, isReasoningLevelLabel, parseReasoningLevelFromLabels } from '@propr/shared';
import type { AcceptanceCriterion, ReasoningLevel, ReasoningLevelLabel } from '@propr/shared';
import { resolveLinkedIssues } from '../github/linkedIssueReferences.js';
import type { LinkedIssueReference } from '../github/prAutoAssignment.js';
import { acceptedRequestDigest } from '../shared/workEvidenceMarker.js';
import { receiptConsumesRequest } from './requestReceipts.js';
import { executionStartedReason } from './issueJobCallbacks.js';

interface ValidationComment {
    id: number;
    body?: string;
    updated_at?: string;
}

interface PRData {
    data: {
        body: string | null;
        user: { login: string };
    };
}

interface PRComment {
    id: number;
    user: { login: string; type?: string };
    body: string | null;
    body_html?: string;  // HTML with signed image URLs
    created_at: string;
    pull_request_review_id?: number;
}

interface RepoContext {
    repoOwner: string;
    repoName: string;
    pullRequestNumber: number;
}

interface FetchLinkedIssueOptions {
    correlationId: string;
    correlatedLogger: Logger;
    /** A review objective caps each issue body at REVIEW_ISSUE_BODY_MAX_LENGTH; otherwise, and for comments, COMMENT_MAX_LENGTH. */
    forReview?: boolean;
}

/** Cap on each comment, and by default each issue body, quoted into a prompt. */
export const COMMENT_MAX_LENGTH = 1000;
/** Cap on each linked issue body in the review objective. */
export const REVIEW_ISSUE_BODY_MAX_LENGTH = 12_000;

interface SessionIdOptions {
    llm: string;
    /** The run's agent type, named in the timeline entry. */
    agentType?: string;
    stateManager: WorkerStateManager;
    correlatedLogger: Logger;
    redisClient: InstanceType<typeof Redis>;
}

interface PRContext {
    pullRequestNumber: number;
    repoOwner: string;
    repoName: string;
}

type Octokit = {
    request: <T = unknown>(endpoint: string, options: Record<string, unknown>) => Promise<T>;
    paginate: <T>(endpoint: string, options: Record<string, unknown>) => Promise<T[]>;
    graphql: <T = unknown>(query: string, variables?: Record<string, unknown>) => Promise<T>;
};

export async function validateAndFilterComments(
    commentsToProcess: UnprocessedComment[],
    allCommentsForValidation: ValidationComment[],
    pullRequestNumber: number,
    correlatedLogger: Logger
): Promise<UnprocessedComment[]> {
    const validatedComments: UnprocessedComment[] = [];
    for (const comment of commentsToProcess) {
        // Skip validation for ultrafix synthetic comments (they don't exist on GitHub)
        if (comment.author === 'propr-ultrafix') {
            validatedComments.push(comment);
            continue;
        }

        const currentComment = allCommentsForValidation.find(c => c.id === comment.id);

        if (!currentComment) {
            correlatedLogger.warn({ pullRequestNumber, commentId: comment.id, commentAuthor: comment.author }, 'Comment has been deleted, skipping');
            continue;
        }

        if (comment.automaticCiExact && (!comment.automaticCiReport || !currentComment.updated_at
            || currentComment.body !== comment.body
            || createHash('sha256').update(JSON.stringify([currentComment.updated_at, currentComment.body])).digest('hex') !== comment.automaticCiReport.revision)) {
            continue; // An edit after exact proof is a different request, never import its new text here.
        }
        const commentWasEditedAfterQueuing = (comment as unknown as { updated_at?: string }).updated_at && currentComment.updated_at !== (comment as unknown as { updated_at?: string }).updated_at;

        // The completion footer binds the request this run executes. Command
        // metadata was parsed from the queued body, so a GitHub body that no
        // longer matches it is not the accepted request and binds nothing.
        const acceptedBodySha256 = currentComment.body === comment.body ? acceptedRequestDigest(comment.body) : undefined;
        if (commentWasEditedAfterQueuing) {
            correlatedLogger.info({ pullRequestNumber, commentId: comment.id, commentAuthor: comment.author }, 'Comment has been edited since job was queued, using updated content');
        }
        const body = commentWasEditedAfterQueuing ? currentComment.body || comment.body : comment.body;
        validatedComments.push({ ...comment, body, acceptedBodySha256 });
    }
    return validatedComments;
}

interface FilterOptions {
    pullRequestNumber: number;
    correlatedLogger: Logger;
}

export function filterUnprocessedComments(
    commentsToProcess: UnprocessedComment[],
    prCommentsForValidation: PRComment[],
    botUsername: string,
    options: FilterOptions
): UnprocessedComment[] {
    const { pullRequestNumber, correlatedLogger } = options;
    return commentsToProcess
        .filter(comment => {
            // Skip "already processed" check for ultrafix synthetic comments
            if (comment.author === 'propr-ultrafix') {
                return true;
            }

            // A starting receipt alone does not end the request: a usage-limit
            // retry of it must still run. This check runs under the PR lease, so
            // no other writer of that receipt is live.
            const alreadyProcessed = prCommentsForValidation.some(prComment =>
                prComment.user.login === botUsername && receiptConsumesRequest(prComment.body, comment.id));

            if (alreadyProcessed) {
                correlatedLogger.debug({ pullRequestNumber, commentId: comment.id, commentAuthor: comment.author }, 'Comment already processed, filtering out');
            }

            return !alreadyProcessed;
        })
        .map(comment => {
            if (comment.automaticCiExact) return comment; // Keep CI prompt input independent of GitHub rendered HTML.
            // Enrich with body_html from API response (for signed image URLs)
            const apiComment = prCommentsForValidation.find(c => c.id === comment.id);
            if (apiComment && (apiComment as { body_html?: string }).body_html) {
                return { ...comment, body_html: (apiComment as { body_html?: string }).body_html };
            }
            return comment;
        });
}

export interface LinkedIssueResult {
    context: string;
    linkedIssueNumber: number | null;
    /** The first linked issue with its repository, which a closing reference may place outside the pull request's. */
    linkedIssue?: LinkedIssueReference | null;
    bodyHtml?: string;  // HTML with signed image URLs
    linkedIssueLabels: ReasoningLevelLabel[];
    /**
     * Acceptance criteria parsed from every linked issue's full, untruncated body, in link order;
     * ids are `AC1`, … for one issue and `#12-AC1`, … for several. Empty without them.
     */
    acceptanceCriteria?: AcceptanceCriterion[];
    /** Linked issues some or all of whose criteria the total cap left out. */
    acceptanceCriteriaOmittedIssues?: number[];
    /** Linked issues whose criteria could not be fully parsed. */
    acceptanceCriteriaUnparsedIssues?: number[];
    /** Every fetched linked issue's full, untruncated body, in link order; read for its scope exclusions. */
    issueBodies?: Array<{ number: number; body: string }>;
}

function getLabelName(label: ReasoningLevelLabel): string | null {
    if (typeof label === 'string') return label;
    if (label && typeof label.name === 'string') return label.name;
    return null;
}

export function resolvePrReasoningLevelOverride(
    prLabels: readonly ReasoningLevelLabel[],
    linkedIssueLabels: readonly ReasoningLevelLabel[],
    options: RepoContext & { correlatedLogger: Logger }
): ReasoningLevel | undefined {
    const prReasoningLabels = prLabels.filter(isReasoningLevelLabel);
    const linkedIssueReasoningLabels = linkedIssueLabels.filter(isReasoningLevelLabel);
    const reasoningLabels = [...prReasoningLabels, ...linkedIssueReasoningLabels];
    const prReasoningLevel = parseReasoningLevelFromLabels(prLabels);
    const linkedIssueReasoningLevel = parseReasoningLevelFromLabels(linkedIssueLabels);
    const reasoningLevel = prReasoningLevel ?? linkedIssueReasoningLevel;

    if (reasoningLabels.length > 1) {
        options.correlatedLogger.warn({
            pullRequestNumber: options.pullRequestNumber,
            reasoningLevel,
            source: prReasoningLevel ? 'pull_request' : 'linked_issue',
            labels: reasoningLabels.map(getLabelName).filter(Boolean),
        }, 'Multiple PR follow-up reasoning level labels found; preferring pull request labels, then priority order');
    }

    if (reasoningLevel) {
        options.correlatedLogger.info({
            pullRequestNumber: options.pullRequestNumber,
            repoOwner: options.repoOwner,
            repoName: options.repoName,
            reasoningLevel,
            source: prReasoningLevel ? 'pull_request' : 'linked_issue',
            prReasoningLabels: prReasoningLabels.map(getLabelName).filter(Boolean),
            linkedIssueReasoningLabels: linkedIssueReasoningLabels.map(getLabelName).filter(Boolean),
        }, 'Resolved PR follow-up reasoning level override from labels');
    }

    return reasoningLevel;
}

function issueBodyCap(options: FetchLinkedIssueOptions): number {
    return options.forReview ? REVIEW_ISSUE_BODY_MAX_LENGTH : COMMENT_MAX_LENGTH;
}

export async function fetchLinkedIssueContext(
    octokit: Octokit,
    prData: PRData,
    repoContext: RepoContext,
    options: FetchLinkedIssueOptions
): Promise<LinkedIssueResult> {
    const { repoOwner, repoName, pullRequestNumber } = repoContext;
    const { correlationId, correlatedLogger } = options;
    const issueBodyMaxLength = issueBodyCap(options);
    let originalTaskSpec = '';
    const bodyHtmlParts: string[] = [];

    const { linkedIssueNumbers, linkedIssue: closingIssue } = await resolveLinkedIssues(octokit, prData.data.body, repoContext, correlatedLogger);
    const linkedIssueNumber = linkedIssueNumbers[0] ?? null;
    if (linkedIssueNumbers.length === 0) return { context: originalTaskSpec, linkedIssueNumber: null, linkedIssue: null, linkedIssueLabels: [] };
    // The body fallback only parses local `Closes #n` references.
    const linkedIssue = closingIssue ?? { owner: repoOwner, repo: repoName, number: linkedIssueNumber! };

    originalTaskSpec += linkedIssueNumbers.length > 1
        ? `Here are the linked issue specifications for this pull request:\n\n`
        : `Here is the linked issue specification for this pull request:\n\n`;

    const linkedIssueLabels: ReasoningLevelLabel[] = [];
    const issueBodies = new Map<number, string>();
    for (const issueNumber of linkedIssueNumbers) {
        try {
            const linkedIssueData = await octokit.request<{ data: { title: string; body: string; body_html?: string; labels?: ReasoningLevelLabel[]; user: { login: string } } }>('GET /repos/{owner}/{repo}/issues/{issue_number}', {
                owner: repoOwner, repo: repoName, issue_number: issueNumber,
                mediaType: { format: 'full' }  // Get body_html with signed image URLs
            });
            if (Array.isArray(linkedIssueData.data.labels)) {
                linkedIssueLabels.push(...linkedIssueData.data.labels);
            }
            issueBodies.set(issueNumber, linkedIssueData.data.body);
            if (linkedIssueData.data.body_html) {
                bodyHtmlParts.push(linkedIssueData.data.body_html);
            }

            // Use request for mediaType support - paginate doesn't support it well
            const { data: linkedIssueComments } = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
                owner: repoOwner, repo: repoName, issue_number: issueNumber, per_page: 100,
                mediaType: { format: 'full' }  // Get body_html with signed image URLs
            }) as { data: Array<{ user: { login: string; type?: string }; body: string; body_html?: string }> };
            bodyHtmlParts.push(...linkedIssueComments.filter(c => c.body_html).map(c => c.body_html as string));

            const clarifyingComments = linkedIssueComments.filter(comment => {
                const filterResult = filterCommentByAuthor(comment.user.login, comment.user.type, correlationId);
                return !filterResult.shouldFilter;
            });

            originalTaskSpec += `---\n**Issue #${issueNumber}:** ${linkedIssueData.data.title}\n**Author:** @${linkedIssueData.data.user.login}\n**Body:**\n${formatCommentForPrompt(linkedIssueData.data.body, issueBodyMaxLength)}\n---\n`;

            if (clarifyingComments.length > 0) {
                originalTaskSpec += `\n**Clarifying Comments on Issue #${issueNumber}:**\n\n`;
                for (const comment of clarifyingComments) {
                    originalTaskSpec += `---\n**Author:** @${comment.user.login}\n**Comment:**\n${formatCommentForPrompt(comment.body)}\n---\n`;
                }
            }
            originalTaskSpec += '\n';
        } catch (issueError) {
            correlatedLogger.warn({ pullRequestNumber, linkedIssueNumber: issueNumber, error: (issueError as Error).message }, 'Failed to fetch linked issue data, continuing without it');
        }
    }

    const bodyHtml = bodyHtmlParts.length > 0 ? bodyHtmlParts.join('\n') : undefined;
    // Every fetched linked issue contributes its criteria, in link order.
    const bodies = [...issueBodies].map(([number, body]) => ({ number, body }));
    const { criteria, omittedIssueNumbers, unparsedIssueNumbers } = extractLinkedIssuesAcceptanceCriteria(bodies);
    return {
        context: originalTaskSpec, linkedIssueNumber, linkedIssue, bodyHtml, linkedIssueLabels,
        acceptanceCriteria: criteria, acceptanceCriteriaOmittedIssues: omittedIssueNumbers, issueBodies: bodies,
        ...(unparsedIssueNumbers && { acceptanceCriteriaUnparsedIssues: unparsedIssueNumbers }),
    };
}

export function formatCommentForPrompt(body: string | null, maxLength = COMMENT_MAX_LENGTH): string {
    if (!body) return '[Empty comment]';
    return body.length > maxLength ? body.substring(0, maxLength) + '... (comment truncated)' : body;
}

export function buildCommentHistory(commentsByTime: PRComment[], prData: PRData, correlationId: string): string {
    let commentHistory = '';
    const reversedComments = [...commentsByTime].reverse();

    if (reversedComments.length > 0 || prData.data.body) {
        commentHistory += 'Here is the recent comment history on this PR (newest first) for context:\n\n';
    }

    if (reversedComments.length > 0) {
        for (const comment of reversedComments) {
            const filterResult = filterCommentByAuthor(comment.user.login, comment.user.type, correlationId);
            if (filterResult.shouldFilter) continue;

            const author = comment.user.login;
            const body = formatCommentForPrompt(comment.body);
            const commentType = comment.pull_request_review_id ? 'Review Comment' : 'General Comment';
            commentHistory += `---\n**Author:** @${author} (${commentType})\n**Comment:**\n${body}\n---\n`;
        }
    }

    if (prData.data.body) {
        const author = prData.data.user.login;
        const body = formatCommentForPrompt(prData.data.body);
        commentHistory += `---\n**Author:** @${author} (Original Task Description)\n**Comment:**\n${body}\n---\n`;
    }

    if (commentHistory) commentHistory += '\n';
    return commentHistory;
}

export function createSessionIdCallbackForPR(
    taskId: string,
    prContext: PRContext,
    options: SessionIdOptions
): (sessionId: string, conversationId?: string) => Promise<void> {
    const { pullRequestNumber, repoOwner, repoName } = prContext;
    const { llm, agentType, stateManager, correlatedLogger, redisClient } = options;
    const TERMINAL_STATES: string[] = [TaskStates.COMPLETED, TaskStates.FAILED, TaskStates.CANCELLED];
    return async (sessionId: string, conversationId?: string): Promise<void> => {
        try {
            // Check current state - don't update if already in a terminal state
            const currentState = await stateManager.getTaskState(taskId);
            if (currentState && TERMINAL_STATES.includes(currentState.state)) {
                correlatedLogger.info({ taskId, currentState: currentState.state }, 'Task already in terminal state, skipping session ID update');
                return;
            }
            if (currentState?.state === TaskStates.CLAUDE_EXECUTION) {
                // Already in claude_execution, just update the history metadata with session info
                await stateManager.updateHistoryMetadata(taskId, 'claude_execution', {
                    sessionId, conversationId, model: llm
                });
            } else {
                // Transition to claude_execution state
                await stateManager.updateTaskState(taskId, TaskStates.CLAUDE_EXECUTION, {
                    reason: executionStartedReason(agentType),
                    claudeResult: { success: false, sessionId, conversationId },
                    historyMetadata: { sessionId, conversationId, model: llm }
                });
            }

            const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
            const logDir = getExecutionLogDirectory();
            await fs.ensureDir(logDir);

            const filePrefix = `issue-${pullRequestNumber}-${timestamp}`;
            const conversationPath = `${logDir}/${filePrefix}-conversation.json`;

            await fs.writeFile(conversationPath, JSON.stringify({
                sessionId, conversationId, timestamp: new Date().toISOString(),
                issueNumber: pullRequestNumber, repository: `${repoOwner}/${repoName}`,
                messages: [], _streaming: true
            }, null, 2));

            const logData = {
                files: { conversation: conversationPath },
                issueNumber: pullRequestNumber, repository: `${repoOwner}/${repoName}`,
                timestamp, sessionId, conversationId
            };

            if (sessionId) await redisClient.set(`execution:logs:session:${sessionId}`, JSON.stringify(logData), 'EX', 86400 * 30);
            if (conversationId) await redisClient.set(`execution:logs:conversation:${conversationId}`, JSON.stringify(logData), 'EX', 86400 * 30);
        } catch (error) {
            correlatedLogger.warn({ error: (error as Error).message, taskId, sessionId }, 'Failed to update task state with early sessionId');
        }
    };
}

export function createContainerIdCallbackForPR(
    taskId: string,
    stateManager: WorkerStateManager
): (containerId: string, containerName: string) => Promise<void> {
    const TERMINAL_STATES: string[] = [TaskStates.COMPLETED, TaskStates.FAILED, TaskStates.CANCELLED];
    return async (containerId: string, containerName: string): Promise<void> => {
        try {
            // Check current state - don't update if already in a terminal state
            const currentState = await stateManager.getTaskState(taskId);
            if (!currentState) {
                logger.warn({ taskId }, 'Task state not found when trying to store container info');
                return;
            }

            if (TERMINAL_STATES.includes(currentState.state)) {
                logger.info({ taskId, currentState: currentState.state }, 'Task already in terminal state, skipping container ID update');
                return;
            }

            if (currentState.state === TaskStates.CLAUDE_EXECUTION) {
                // Already in claude_execution, just update the history metadata
                await stateManager.updateHistoryMetadata(taskId, 'claude_execution', { containerId, containerName });
            } else {
                // Not yet in claude_execution state - transition to it with container info
                // This happens when container starts before session_id is received
                await stateManager.updateTaskState(taskId, TaskStates.CLAUDE_EXECUTION, {
                    reason: 'Docker container started',
                    historyMetadata: { containerId, containerName }
                });
            }
            logger.info({ taskId, containerId, containerName }, 'Docker container info added to task state');
        } catch (err) {
            logger.warn({ taskId, error: (err as Error).message }, 'Failed to update state with container info');
        }
    };
}

interface UpdateTaskTitleOptions {
    taskId: string;
    jobData: CommentJobData;
    stateManager: WorkerStateManager;
    correlatedLogger: Logger;
    redisClient?: InstanceType<typeof Redis>;
    linkedIssueNumber?: number | null;
}

export async function updateTaskTitleForPR(options: UpdateTaskTitleOptions): Promise<void> {
    const { taskId, jobData, stateManager, correlatedLogger, linkedIssueNumber } = options;

    const safeJobData = jobDataForStorage(jobData, 'history');
    // Add linkedIssueNumber to jobData for DB storage
    const jobDataWithIssue = linkedIssueNumber
        ? { ...safeJobData, issueNumber: linkedIssueNumber }
        : safeJobData;

    try {
        await db('tasks').where({ task_id: taskId }).update({ initial_job_data: JSON.stringify(jobDataWithIssue) });
        correlatedLogger.info({ taskId, title: jobData.title, subtitle: jobData.subtitle, linkedIssueNumber }, 'Updated task with title/subtitle in DB');
    } catch (dbError) {
        correlatedLogger.warn({ taskId, error: (dbError as Error).message }, 'Failed to update task with title/subtitle in DB');
    }
    try {
        // Include issueNumber in issueRef if we have a linked issue
        await stateManager.updateIssueRef(taskId, {
            number: jobData.pullRequestNumber,
            repoOwner: jobData.repoOwner,
            repoName: jobData.repoName,
            pullRequestNumber: jobData.pullRequestNumber,
            title: jobData.title,
            subtitle: jobData.subtitle,
            ...(linkedIssueNumber && { issueNumber: linkedIssueNumber })
        });
        correlatedLogger.info({ taskId, title: jobData.title, linkedIssueNumber }, 'Updated task with title/subtitle in Redis');
    } catch (redisError) {
        correlatedLogger.warn({ taskId, error: (redisError as Error).message }, 'Failed to update task with title/subtitle in Redis');
    }
}

export { buildCompletionComment } from './prCompletionComment.js';
