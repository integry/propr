import {
    checkCommentIgnore, checkCommentTrigger, COMMENT_BATCH_DELAY_MS, extractLlmFromLabels, filterCommentByAuthor,
    generateCorrelationId, getCheckRunsStatusForRepo, getCurrentPRHead, getIssueQueue, handleError,
    hasValidTriggerLabel, loadFollowupIgnoreKeywords, logger, parentScopeFromCommentJob, parentScopeFromIssueBody, resolveModelAlias,
    pollPublishedIssueUpdates, skipAgentIntake, triggerUltrafixCheckRunHook, wasRefused,
    type AgentIntakeBlocker, type CommentJobData, type PrOriginLookup, type UnprocessedComment,
} from '@propr/core';
import type { Redis } from 'ioredis';
import { hasUltrafixResumeCandidate } from '../jobs/ultrafixResumeClaim.js';
import { interceptPolledCommand, hasReceipt, pollingCommandsSince } from './prCommandPolling.js';
import { createPollingGate, createPollingCiFilter } from './prCommentGate.js';
import { verifyReceiptAuthor } from './receiptAuthor.js';
import { fetchConditionalCommentPages } from './conditionalCommentPages.js';
import { commentPollPolicy, pollRepositoryCommentChanges, type CommentPollPR } from './repositoryCommentPolling.js';

type Octokit = {
    request?: Parameters<typeof fetchConditionalCommentPages>[0]['request'];
    graphql?: Parameters<typeof pollPublishedIssueUpdates>[2]['github']['graphql'];
    paginate: <T>(endpoint: string, options: Record<string, unknown>) => Promise<T[]>;
};

interface PullRequest extends CommentPollPR {
    title: string;
    labels: { name: string }[];
    base?: { repo?: { id?: number; html_url?: string } };
}

interface PRComment {
    id: number;
    body: string | null;
    user: { id: number; login: string; type?: string };
    created_at: string;
    pull_request_review_id?: number;
    path?: string;
    line?: number;
    diff_hunk?: string;
}

interface PollingConfig {
    redisClient: Redis;
    /** Must return the authenticated installation identity, not a display fallback. */
    resolveReceiptAuthor: () => Promise<string>;
    PR_FOLLOWUP_TRIGGER_KEYWORDS: string[];
    MODEL_LABEL_PATTERN: string;
    readIntakeBlocker?: () => Promise<AgentIntakeBlocker | null>;
    inCooldown?: () => boolean;
    routingPolicy?: readonly unknown[];
    readPrOrigins?: () => Promise<PrOriginLookup | undefined>;
}

type CycleConfig = PollingConfig & { commandsSince: number; ignoreKeywords: string[] };

interface RepoContext {
    owner: string;
    repo: string;
    repoFullName: string;
    correlationId: string;
}

interface CommentContext extends Omit<RepoContext, 'repoFullName'> {
    botUsername: string;
    isForeignOrigin: (commentId: number) => Promise<boolean>;
}

interface CollectResult {
    unprocessedComments: UnprocessedComment[];
    retry?: boolean;
    selectedLlm: string | null;
    userId?: string;
}

interface EnqueueJobDetails extends CollectResult {
    pr: PullRequest;
}

interface EnqueueOptions extends RepoContext {
    redisClient: Redis;
}

export async function pollForPullRequestComments(
    octokit: Octokit,
    repoFullName: string,
    correlationId: string,
    config: PollingConfig
): Promise<void> {
    const correlatedLogger = logger.withCorrelation(correlationId);
    const [owner, repo] = repoFullName.split('/');

    correlatedLogger.debug({
        repository: repoFullName
    }, 'Checking for PR comments in repository');

    try {
        // Start tracking before the first GitHub read, even if it fails or finds no PRs.
        const commandsSince = await pollingCommandsSince(config.redisClient, repoFullName);
        const listed = await octokit.paginate<PullRequest>('GET /repos/{owner}/{repo}/pulls', {
            owner,
            repo,
            state: 'open',
            per_page: 100
        });
        const prs = [...new Map(listed.map(pr => [pr.number, pr])).values()];

        correlatedLogger.debug({
            repository: repoFullName,
            openPRCount: prs.length
        }, `Found ${prs.length} open pull requests`);

        // One lookup per cycle, and only if a PR has history to reconcile.
        let receiptAuthor: Promise<string> | undefined;
        let origins: Promise<PrOriginLookup | undefined> | undefined;
        const ignoreKeywords = prs.length ? await loadFollowupIgnoreKeywords() : [];
        const cycleConfig: CycleConfig = {
            ...config, commandsSince, ignoreKeywords,
            resolveReceiptAuthor: () => receiptAuthor ??= config.resolveReceiptAuthor(),
            readPrOrigins: () => origins ??= config.readPrOrigins?.() ?? Promise.resolve(undefined),
        };
        const repoContext = { owner, repo, repoFullName, correlationId };
        const inCooldown = config.inCooldown ?? (() => false);
        await pollRepositoryCommentChanges({
            request: octokit.request?.bind(octokit), redis: config.redisClient, owner, repo, prs,
            policy: commentPollPolicy([config.routingPolicy, config.PR_FOLLOWUP_TRIGGER_KEYWORDS, config.MODEL_LABEL_PATTERN, ignoreKeywords]),
            logger: correlatedLogger, inCooldown,
            process: pr => processPullRequestComments(octokit, pr, repoContext, cycleConfig),
        });
        if (inCooldown()) return;
        // A missing issue snapshot must not interrupt PR comment processing.
        if (octokit.graphql) {
            for (const pr of prs) {
                if (inCooldown()) return;
                try {
                    await pollPublishedIssueUpdates({ owner, repo }, pr.number, {
                        github: { graphql: octokit.graphql }, redis: config.redisClient, correlationId,
                        report: reason => correlatedLogger.warn({ pr: pr.number, reason }, 'Could not reconcile an issue update after PR handoff'),
                    });
                }
                catch { correlatedLogger.warn({ pr: pr.number }, 'Issue handoff polling failed; retrying next pass'); }
            }
        }
        // After the comment pass: a resume can wait on queue scans, GitHub and
        // the label-transition lease, which must not delay comment pickup.
        if (inCooldown() || await config.readIntakeBlocker?.()) return;
        for (const pr of prs) {
            if (inCooldown()) return;
            await reconcileUltrafixForPR(pr, repoContext, config.redisClient);
        }
    } catch (error) {
        handleError(error, `Error polling PR comments for repository ${repoFullName}`, { correlationId });
    }
}

/**
 * Polling counterpart of the check_run/check_suite webhooks: when an Ultrafix
 * PR's head is green, fire the Ultrafix hook so a deferred loop resumes (or a
 * stranded one is re-armed) even if no webhook delivery ever arrives.
 */
export async function reconcileUltrafixForPR(pr: PullRequest, repoContext: RepoContext, redisClient: Redis): Promise<void> {
    if (!pr.labels?.some(label => label.name === 'ultrafix')) return;

    const { owner, repo, repoFullName, correlationId } = repoContext;
    const correlatedLogger = logger.withCorrelation(correlationId);

    try {
        // Redis first: a labelled PR with no deferred record or active loop needs
        // no GitHub calls, nor does one whose retry is backing off (as in the sweep).
        if (!await hasUltrafixResumeCandidate(redisClient, { owner, repo, pr: pr.number }, { honourRetryBackoff: true })) {
            correlatedLogger.debug({ repository: repoFullName, pullRequestNumber: pr.number }, 'Ultrafix reconcile skipped: no loop waiting');
            return;
        }
        // The listed PR already carries its head; only fall back to a lookup when it does not.
        const headSha = pr.head.sha || await getCurrentPRHead(owner, repo, pr.number);
        if (!headSha) {
            correlatedLogger.debug({ repository: repoFullName, pullRequestNumber: pr.number }, 'Ultrafix reconcile skipped: PR head SHA unavailable');
            return;
        }
        // The loop's own readiness gate: non-blocking checks never hold it, and a
        // head with no checks at all is ready (no check event will ever come for it).
        if (!(await getCheckRunsStatusForRepo(owner, repo, headSha)).allPassing) {
            correlatedLogger.debug({ repository: repoFullName, pullRequestNumber: pr.number, headSha }, 'Ultrafix reconcile: checks not green yet');
            return;
        }
        correlatedLogger.debug({ repository: repoFullName, pullRequestNumber: pr.number, headSha }, 'Ultrafix reconcile: checks green, triggering check hook');
        await triggerUltrafixCheckRunHook({ owner, repo, prNumber: pr.number, headSha }, correlatedLogger);
    } catch (error) {
        correlatedLogger.warn({ repository: repoFullName, pullRequestNumber: pr.number, error: (error as Error).message }, 'Ultrafix CI reconciliation failed');
    }
}

async function processPullRequestComments(
    octokit: Octokit,
    pr: PullRequest,
    repoContext: RepoContext,
    config: CycleConfig,
): Promise<boolean> {
    const { owner, repo, repoFullName, correlationId } = repoContext;

    const correlatedLogger = logger.withCorrelation(correlationId);

    correlatedLogger.debug({
        repository: repoFullName,
        pullRequestNumber: pr.number,
        pullRequestTitle: pr.title
    }, 'Checking PR for comments');

    const [issueComments, reviewComments] = await Promise.all([
        fetchConditionalCommentPages<PRComment>(octokit, 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
            owner,
            repo,
            issue_number: pr.number,
            per_page: 100
        }),
        fetchConditionalCommentPages<PRComment>(octokit, 'GET /repos/{owner}/{repo}/pulls/{pull_number}/comments', {
            owner,
            repo,
            pull_number: pr.number,
            per_page: 100
        })
    ]);

    const allComments = [...issueComments, ...reviewComments];
    if (!allComments.length) return false;
    const botUsername = await verifyReceiptAuthor(config.resolveReceiptAuthor, correlatedLogger, repoFullName, pr.number);
    if (!botUsername) return true;
    const commentsByTime = allComments.sort((a, b) =>
        new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
    );

    const isForeignOrigin = async (commentId: number): Promise<boolean> => {
        const lookup = await config.readPrOrigins?.();
        if (lookup?.(pr.base?.repo, pr.number) !== 'foreign') return false;
        correlatedLogger.debug({ repository: repoFullName, pullRequestNumber: pr.number, commentId }, 'Ignoring polled PR comment for a verified foreign origin');
        return true;
    };
    const { unprocessedComments, selectedLlm, userId, retry } = await collectUnprocessedComments(
        commentsByTime, pr, { owner, repo, correlationId, botUsername, isForeignOrigin }, config
    );

    if (!unprocessedComments.length) return Boolean(retry);
    if (await recordPausedIntake(config, repoFullName, pr.number)) return true;
    const queued = await enqueuePRCommentJob(
        { unprocessedComments, selectedLlm, userId, pr },
        { ...repoContext, redisClient: config.redisClient }
    );
    return Boolean(retry) || !queued;
}

function extractModelFromPRLabels(pr: PullRequest, modelLabelPattern: string, correlationId: string): string | null {
    if (!pr.labels || !Array.isArray(pr.labels)) return null;
    const correlatedLogger = logger.withCorrelation(correlationId);
    return extractLlmFromLabels(pr.labels, modelLabelPattern, pr.number, correlatedLogger);
}

async function recordPausedIntake(config: PollingConfig, repository: string, number: number): Promise<boolean> {
    const blocker = await config.readIntakeBlocker?.();
    if (!blocker) return false;
    await skipAgentIntake(config.redisClient, { repository, number, kind: 'pr' }, blocker);
    return true;
}

/** Retain the original resource proof before follow-up keywords are stripped. */
function commentAdmissionProof(comment: PRComment, context: CommentContext, number: number): Pick<UnprocessedComment, 'agentAdmissionParentProof' | 'agentAdmissionParent'> {
    return {
        agentAdmissionParentProof: comment.body ?? undefined,
        agentAdmissionParent: parentScopeFromIssueBody(comment.body, {
            repoOwner: context.owner, repoName: context.repo, number, commentId: comment.id,
            commentType: comment.pull_request_review_id ? 'review' : 'issue',
        }),
    };
}

async function collectUnprocessedComments(
    commentsByTime: PRComment[],
    pr: PullRequest,
    commentContext: CommentContext,
    config: CycleConfig,
): Promise<CollectResult> {
    const { owner, repo, botUsername, correlationId } = commentContext;
    const { redisClient, PR_FOLLOWUP_TRIGGER_KEYWORDS, MODEL_LABEL_PATTERN } = config;

    const correlatedLogger = logger.withCorrelation(correlationId);
    const unprocessedComments: UnprocessedComment[] = [];
    const recipientIds = new Set<string>();
    let everyRecipientKnown = true;

    const hasProcessingLabel = await hasValidTriggerLabel(pr.labels || []);
    let selectedLlm: string | null = extractModelFromPRLabels(pr, MODEL_LABEL_PATTERN, correlationId);
    let retry = false;
    const onDeferred = () => { retry = true; };
    const mayFollowUp = createPollingGate(pr.number, commentContext, redisClient, onDeferred);

    const { ignoreKeywords } = config;
    const checkCi = createPollingCiFilter(pr.labels, botUsername);
    for (const comment of commentsByTime) {
        const ci = await checkCi(comment);
        if (ci === 'withdrawn') continue;
        if (!ci && await interceptPolledCommand(comment, { pr, commentsByTime, commentContext, config, onDeferred })) continue;
        const commentAuthor = comment.user.login;
        const filterResult = filterCommentByAuthor(commentAuthor, correlationId);
        if (filterResult.shouldFilter) continue;

        // Same ignore list the webhook handler applies, so a status comment is never queued from history.
        if (checkCommentIgnore(comment.body, ignoreKeywords, correlationId).shouldIgnore) continue;

        // Check trigger: PR must have a processing label OR comment must contain trigger keyword
        const triggerResult = checkCommentTrigger(comment.body ?? '', correlationId, PR_FOLLOWUP_TRIGGER_KEYWORDS);
        if (!(hasProcessingLabel || triggerResult.isTriggered)) continue;
        if (await commentContext.isForeignOrigin(comment.id)) continue;

        const commentType = comment.pull_request_review_id ? 'review' : 'issue';
        const commentTrackingKey = `pr-comment-processed:${owner}:${repo}:${pr.number}:${comment.id}`;
        const [alreadyQueued, alreadyRefused] = await Promise.all([
            redisClient.get(commentTrackingKey),
            wasRefused(redisClient, { owner, repo, prNumber: pr.number, commentId: comment.id }),
        ]);

        if (alreadyRefused) {
            correlatedLogger.debug({ pullRequestNumber: pr.number, commentId: comment.id, commentAuthor }, 'PR comment already refused by the assignment gate, skipping');
            continue;
        }

        if (alreadyQueued) {
            correlatedLogger.debug({ pullRequestNumber: pr.number, commentId: comment.id, commentAuthor, commentType }, 'PR comment already queued/processed, skipping');
            continue;
        }

        if (hasReceipt(commentsByTime, comment, botUsername)) {
            correlatedLogger.debug({ pullRequestNumber: pr.number, commentId: comment.id, commentAuthor, commentType }, 'PR comment already processed by bot, skipping');
            continue;
        }

        if (await recordPausedIntake(config, `${owner}/${repo}`, pr.number)) {
            retry = true;
            break;
        }
        if (!await mayFollowUp(comment)) continue;

        const llm = extractModelFromComment(comment.body ?? '', PR_FOLLOWUP_TRIGGER_KEYWORDS);
        if (llm) selectedLlm = llm;

        const enhancedCommentBody = buildEnhancedCommentBody(comment, PR_FOLLOWUP_TRIGGER_KEYWORDS);

        unprocessedComments.push({
            id: comment.id,
            body: ci ? ci.stripCiFailureFollowupMarker(enhancedCommentBody) : enhancedCommentBody,
            ...(ci ? { ciRequestOrigin: 'automatic' as const } : {}),
            ...commentAdmissionProof(comment, commentContext, pr.number),
            author: commentAuthor,
            type: commentType,
            hasCodeContext: !!(comment.pull_request_review_id && comment.diff_hunk)
        });
        if (Number.isSafeInteger(comment.user.id)) recipientIds.add(String(comment.user.id));
        else everyRecipientKnown = false;
    }

    const userId = soleRecipient(everyRecipientKnown, recipientIds);
    return { unprocessedComments, selectedLlm, userId, retry };
}

function soleRecipient(everyRecipientKnown: boolean, recipientIds: Set<string>): string | undefined {
    return everyRecipientKnown && recipientIds.size === 1 ? recipientIds.values().next().value : undefined;
}

function extractModelFromComment(body: string, triggerKeywords: string[]): string | null {
    if (triggerKeywords.length === 0) return null;
    for (const keyword of triggerKeywords) {
        const llmMatch = body.match(new RegExp(`${keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:([\\w.-]+)`));
        if (llmMatch) return resolveModelAlias(llmMatch[1]);
    }
    return null;
}

function buildEnhancedCommentBody(comment: PRComment, triggerKeywords: string[]): string {
    let enhancedCommentBody = comment.body ?? '';
    if (triggerKeywords.length > 0) {
        for (const keyword of triggerKeywords) {
            const escapedKeyword = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            enhancedCommentBody = enhancedCommentBody.replace(new RegExp(`${escapedKeyword}(:\\w+)?`, 'g'), '');
        }
    }
    enhancedCommentBody = enhancedCommentBody.trim();

    if (comment.pull_request_review_id) {
        const codeContext: string[] = [];
        if (comment.path) codeContext.push(`File: ${comment.path}`);
        if (comment.line) codeContext.push(`Line: ${comment.line}`);
        if (comment.diff_hunk) {
            codeContext.push('Code context:');
            codeContext.push('```diff');
            codeContext.push(comment.diff_hunk);
            codeContext.push('```');
        }

        if (codeContext.length > 0) {
            enhancedCommentBody = `${comment.body}\n\n--- Review Comment Context ---\n${codeContext.join('\n')}`;
        }
    }
    return enhancedCommentBody;
}

async function enqueuePRCommentJob(
    jobDetails: EnqueueJobDetails,
    options: EnqueueOptions
): Promise<boolean> {
    const { unprocessedComments, selectedLlm, userId, pr } = jobDetails;
    const { owner, repo, repoFullName, correlationId, redisClient } = options;
    const correlatedLogger = logger.withCorrelation(correlationId);

    const issueQueue = await getIssueQueue();
    const activeJobs = await issueQueue.getActive();
    const waitingJobs = await issueQueue.getWaiting();
    const delayedJobs = await issueQueue.getDelayed();
    const existingJobs = [...activeJobs, ...waitingJobs, ...delayedJobs];

    const jobExists = existingJobs.some(job =>
        job.name === 'processPullRequestComment' &&
        (job.data as CommentJobData).pullRequestNumber === pr.number &&
        (job.data as CommentJobData).repoOwner === owner &&
        (job.data as CommentJobData).repoName === repo
    );

    if (jobExists) {
        correlatedLogger.info({
            pullRequestNumber: pr.number,
            repository: repoFullName
        }, 'A job for this PR is already active, waiting, or delayed, skipping new job creation.');
        return false;
    }

    const jobData: CommentJobData = {
        ...(userId ? { userId } : {}),
        pullRequestNumber: pr.number,
        comments: unprocessedComments,
        repoOwner: owner,
        repoName: repo,
        branchName: pr.head.ref,
        llm: selectedLlm,
        correlationId: generateCorrelationId(),
    };

    jobData.agentAdmissionParent = parentScopeFromCommentJob(jobData, jobData.comments);
    const timestamp = Date.now();
    const jobId = `pr-comments-batch-${owner}-${repo}-${pr.number}-${timestamp}`;

    try {
        await issueQueue.add('processPullRequestComment', jobData, {
            jobId,
            delay: COMMENT_BATCH_DELAY_MS
        });

        const pipeline = redisClient.pipeline();
        for (const comment of unprocessedComments) {
            const trackingKey = `pr-comment-processed:${owner}:${repo}:${pr.number}:${comment.id}`;
            pipeline.setex(trackingKey, 86400, Date.now().toString());
        }
        const receipts = await pipeline.exec();
        if (receipts?.some(([error]) => error)) return false;

        correlatedLogger.info({
            jobId,
            pullRequestNumber: pr.number,
            commentsCount: unprocessedComments.length,
            commentIds: unprocessedComments.map(c => c.id),
            commentTypes: unprocessedComments.map(c => c.type),
            delayMs: COMMENT_BATCH_DELAY_MS
        }, `Successfully added batch PR comments job (${unprocessedComments.length} comments)`);
        return true;
    } catch (error) {
        const err = error as Error;
        if (err.message?.includes('Job already exists')) {
            correlatedLogger.debug({
                pullRequestNumber: pr.number,
                commentsCount: unprocessedComments.length,
            }, 'PR comments batch job already in queue, skipping');
        } else {
            handleError(error, `Failed to add PR comments batch to queue`, { correlationId });
        }
        return false;
    }
}
