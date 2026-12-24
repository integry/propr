import { isCodingAgentCapabilityBlocker, skipAgentIntake, type AgentIntakeBlocker } from '../intake/agentIntakeReadiness.js';
import { parentScopeFromCommentJob, parentScopeFromIssueBody } from '../agents/agentRunNesting.js';
import { antigravitySupportedModel } from '../agents/impl/antigravityModelIds.js';
/* eslint-disable max-lines */
import logger, { generateCorrelationId } from '../utils/logger.js';
import { handleError } from '../utils/errorHandler.js';
import { getIssueQueue, COMMENT_BATCH_DELAY_MS, type CommentJobData, type UnprocessedComment } from '../queue/taskQueue.js';
import { filterCommentByAuthor, checkCommentTrigger, checkCommentIgnore } from '../utils/commentFilters.js';
import { loadFollowupIgnoreKeywords, hasValidTriggerLabel } from '../config/configManager.js';
import { withGitHubCaller } from '../auth/githubRateLimit.js';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { getPendingPrCommentsKey } from '../utils/constants.js';
import { withRetry } from '../utils/retryHandler.js';
import type { Job } from 'bullmq';
import type { Redis } from 'ioredis';
import { createHash, randomUUID } from 'node:crypto';
import { withUltrafixLabelTransition } from '../utils/ultrafixLabelTransition.js';
import type { IssueCommentEvent, PullRequestReviewCommentEvent, Label } from '@octokit/webhooks-types';
import { extractLlmFromKeywords, stripKeywordsFromBody, buildCodeContext, isReviewComment, extractLlmFromLabels, modelLabelPrefix } from './commentEventHelpers.js';
import { handleMergeCommand } from './mergeConflictDetector.js';
import { parseSlashCommand, buildCommandMeta } from './slashCommandParser.js';
import { handleScopeCommand } from './scopeCommand.js';
import type { CommandMeta, UltrafixCommandMeta } from './slashCommandParser.js';
import { ultrafixInstructionSource, ultrafixInstructionCount, ultrafixInstructionText, prCommandAttemptName, DEFAULT_ULTRAFIX_VALIDATION_MODE, ULTRAFIX_VALIDATION_MODES, parseReasoningLevelFromLabels, type UltrafixValidationMode } from '@propr/shared';
import { safeUpdateLabels } from '../utils/github/labelOperations.js';
import { resolveModelAlias } from '../config/modelAliases.js';
import { catalogModel } from '../config/modelCatalogView.js';
import { AgentRegistry } from '../agents/AgentRegistry.js';
import type { DeliveryDisposition } from '../intake/routingWebSocketProtocol.js';
import { hasAutoCiPrLabel } from './autoCiPrLabel.js';
import { isAutomaticCiRequest, isCiFailureFollowupComment, stripCiFailureFollowupMarker } from './ciFailureFollowup.js';
import { commentAuthorMayFollowUp, commentSeatConsumed, getSystemBotUsernames, isSystemBotLogin, refuseGatedComment, rememberRefusedComment, wasRefused } from './followupAssignmentGate.js';
import { authorizeCommentPluginCommand, discardCommentPluginCommandWriteGrant, resolveCommentPluginCommand, type MatchedPluginCommand, type PluginCommandRun } from '../plugins/pluginCommands.js';
import { enqueueCommentPluginCommand } from '../plugins/pluginCommandDeliveries.js';
import { ensurePendingCommentDrain, pendingCommentsRetainedUntil } from './pendingCommentDrain.js';
import { isRegisteredEpicPRUltrafixCommand } from '../services/epicPRUltrafix.js';
import { readPrOriginRegistry } from '../intake/prOriginRegistry.js';
import { classifyAutomaticCiReport, type AutomaticCiReport } from './automaticCiFollowupEvidence.js';
import { isAutomaticCiPrimaryDelivery } from '../queue/automaticCiCooldownWake.js';
import type { CollectAutomaticCiReport } from './automaticCiCooldownIngress.js';

export interface UltrafixDeps {
    loadIndependent?: () => Promise<boolean>;
    resolvePins?: (reviewModel: string, fixModel: string | null, log: ReturnType<typeof logger.withCorrelation>) => Promise<NonNullable<UltrafixCommandMeta['pins']>>;
    loadUltrafixRatingGoal: () => Promise<number>;
    loadUltrafixMaxCycles: () => Promise<number>;
    loadUltrafixPauseSeconds: () => Promise<number>;
    /** Instance `ultrafix_validation`; absent: the default mode. */
    loadUltrafixValidation?: () => Promise<UltrafixValidationMode>;
    loadStrictReviewModel?: () => Promise<string>;
    loadPrReviewModel: () => Promise<string>;
    startLoop: (redis: Redis, options: { owner: string; repo: string; pr: number; goal?: number; maxCycles?: number; pauseSeconds?: number; reviewModel?: string; reviewPanelSize?: number; fixModel?: string; pins?: UltrafixCommandMeta['pins']; validation?: UltrafixValidationMode; workEpoch?: number; sourceCommentId?: number; sourceCommentType?: 'issue' | 'review'; instructions?: string; userId?: string }, hasPendingReviews: boolean, pendingReviewComments?: readonly UltrafixPendingReviewComment[]) => Promise<{ state: unknown; initialAction: UltrafixInitialAction }>;
    clearStateIfCurrent: (redis: Redis, identity: { owner: string; repo: string; pr: number }, workEpoch: number) => Promise<boolean>;
    hasAutomaticWork: (redis: Redis, owner: string, repo: string, pr: number) => Promise<boolean>;
    reserveAutomaticWork: (redis: Redis, owner: string, repo: string, pr: number) => Promise<number>;
    invalidateAutomaticWork: (redis: Redis, identity: { owner: string; repo: string; pr: number; sourceCommentId: number; sourceCommentRevision: string }) => Promise<{ workEpoch: number; hadAutomaticWork: boolean }>;
    getPendingReviewState: (allComments: Array<{ id: number; body: string | null; user: { login: string; type?: string }; created_at: string }>, options: { repoOwner: string; repoName: string; pullRequestNumber: number; redisClient: Redis; correlatedLogger: ReturnType<typeof logger.withCorrelation> }) => Promise<{ hasPendingReview: boolean; unprocessedComments?: UltrafixPendingReviewComment[] }>;
}

/** First step of a new Ultrafix loop; `validate` precedes a fix on pending findings when the loop's mode asks for it. */
export type UltrafixInitialAction = 'review' | 'fix' | 'validate';

/** The parts of a pending review comment the loop reads to decide whether its first fix is validated first. */
export interface UltrafixPendingReviewComment {
    id: number;
    actionableFindings: ReadonlyArray<{ id: string; evidence?: string | null }>;
}

let _ultrafixDeps: UltrafixDeps | null = null;

export function setUltrafixDeps(deps: UltrafixDeps): void {
    _ultrafixDeps = deps;
}

function loadUltrafixDeps(): UltrafixDeps {
    if (!_ultrafixDeps) {
        throw new Error('Ultrafix dependencies not initialized. Call setUltrafixDeps() during app startup.');
    }
    return _ultrafixDeps;
}

async function isKnownOrConfiguredModel(model: string): Promise<boolean> {
    if (catalogModel(model)) {
        return true;
    }

    try {
        const registry = AgentRegistry.getInstance();
        await registry.ensureInitialized();
        return registry.getAllAgents().some(agent =>
            agent.config.enabled && antigravitySupportedModel(agent.config, model)
        );
    } catch {
        return false;
    }
}

export type CommentEventType = 'issue_comment' | 'pull_request_review_comment';

export interface CommentEventConfig {
    /** Final authorization check for an already-posted scoped prose follow-up. */
    beforeSubmission?: () => Promise<void>;
    requiresProcessingLabel?: true;
    redisClient: Redis;
    PR_FOLLOWUP_TRIGGER_KEYWORDS: string[];
    MODEL_LABEL_PATTERN?: string;
    processCommentEvent?: typeof processCommentEvent;
    readIntakeBlocker?: () => Promise<AgentIntakeBlocker | null>;
    /** Internal opt-in, only supplied by verified GitHub intake. */
    collectAutomaticCiReport?: CollectAutomaticCiReport;
    /** Receipt identity supplied by an authenticated API submission. */
    jobId?: string;
    /** Called immediately before a durable queue or batch write. */
    onSubmissionAttempt?: (jobId?: string) => void;
}

export type CommentPayload = IssueCommentEvent | PullRequestReviewCommentEvent;

interface PRJobData extends CommentJobData {
    pullRequestNumber: number;
    repoOwner: string;
    repoName: string;
    comments?: UnprocessedComment[];
}

interface CommentContext { eventType: CommentEventType; prNumber: number; owner: string; repo: string }
interface StoreCommentConfig { redisClient: Redis; PR_FOLLOWUP_TRIGGER_KEYWORDS: string[]; onSubmissionAttempt?: (jobId?: string) => void; correlationId?: string; automaticCiReport?: AutomaticCiReport }
interface EnqueueCommentOptions { requiresProcessingLabel?: true; beforeSubmission?: () => Promise<void>; previewHeadSha?: string; startup?: Pick<CommentJobData, 'ultrafixPredecessorIds' | 'ultrafixInstructionFix'>; onSubmissionAttempt?: (jobId?: string) => void; payload: IssueCommentEvent | PullRequestReviewCommentEvent; redisClient: Redis; PR_FOLLOWUP_TRIGGER_KEYWORDS: string[]; MODEL_LABEL_PATTERN?: string; correlationId: string; commandMeta?: CommandMeta; prefetchedPRData?: PRBranchAndLabels; ultrafixMeta?: UltrafixCommandMeta; commentRevisionIdentity?: string; jobId?: string; pluginCommand?: PluginCommandRun; automaticCiReport?: AutomaticCiReport }
interface RepoContext { owner: string; repo: string; prNumber: number }
interface PRBranchAndLabels { branchName: string; prLabels: Label[] }
type BatchComment = Pick<UnprocessedComment, 'id' | 'body' | 'ciRequestOrigin' | 'commandMeta' | 'commandMode' | 'requestedModels' | 'commandInstructions' | 'llmOverride' | 'ultrafixMeta'> & { created_at: string; path?: string; line?: number | null; diff_hunk?: string; pull_request_review_id?: number };
type CommandJobFields = Pick<CommentJobData, 'commandMeta' | 'commandMode' | 'requestedModels' | 'commandInstructions'>;
type PRComment = { ciRequestOrigin?: 'automatic' | 'explicit_api'; id: number; created_at: string; updated_at: string; body: string; issue_url?: string; user: { id?: number; login: string; type?: string }; path?: string; line?: number | null; diff_hunk?: string; pull_request_review_id?: number };
type ManualCommandTakeover = { workEpoch: number; hadAutomaticWork: boolean; commentRevisionIdentity: string };

/**
 * Identifies one revision of a comment: its edit time and a digest of its body.
 * A comment without an edit time (some polled and synthetic comments) is
 * identified by the digest alone, so job and task ids never carry `undefined`.
 */
export function getCommentRevisionIdentity(comment: Pick<PRComment, 'body'> & { updated_at?: string | null }, eventType: CommentEventType): string {
    const contentDigest = createHash('sha256').update(`${eventType}\0${comment.body}`).digest('hex').slice(0, 12);
    return comment.updated_at ? `${comment.updated_at}:${contentDigest}` : contentDigest;
}

function commandReceiptKey(context: RepoContext, eventType: CommentEventType, comment: Pick<PRComment, 'id' | 'body' | 'updated_at'>): string {
    return `pr-command-processed:${context.owner.toLowerCase()}:${context.repo.toLowerCase()}:${context.prNumber}:${eventType}:${comment.id}:${getCommentRevisionIdentity(comment, eventType)}`;
}

// A poll can use a different spelling of the repository than its webhook.
// Share the NX claim before either transport can dispatch or issue a write grant.
// Keep the original issue-create key for in-flight API/legacy deliveries, but
// never let an inline comment or an edit take that original comment's slot.
function commandClaimKey(context: RepoContext, eventType: CommentEventType, comment: Pick<PRComment, 'id' | 'body' | 'updated_at'>, action?: string): string {
    if (eventType === 'issue_comment' && action !== 'edited') {
        return `pr-comment-processed:${context.owner.toLowerCase()}:${context.repo.toLowerCase()}:${context.prNumber}:${comment.id}`;
    }
    return `${commandReceiptKey(context, eventType, comment)}:claim`;
}

const COMMENT_PROCESSED_TTL_SECONDS = 86400;
/**
 * A `/scope` claim only guards an attempt in progress: the handler confirms a
 * recorded decision from its acknowledgement, so a worker that dies mid-attempt
 * must not block the retry for a day.
 */
const SCOPE_ATTEMPT_CLAIM_TTL_SECONDS = 600;

async function claimCommentForProcessing(redisClient: Redis, key: string, ttlSeconds = COMMENT_PROCESSED_TTL_SECONDS): Promise<boolean> {
    const result = await redisClient.set(key, Date.now().toString(), 'EX', ttlSeconds, 'NX');
    return result === 'OK';
}

async function prHasProcessingLabel(prLabels: Label[]): Promise<boolean> {
    return hasValidTriggerLabel(prLabels);
}

function getCommentEventDetails(
    payload: IssueCommentEvent | PullRequestReviewCommentEvent,
    eventType: CommentEventType,
    repoFullName: string,
    correlatedLogger: ReturnType<typeof logger.withCorrelation>,
): { prNumber: number; comment: PRComment } | null {
    if (eventType === 'issue_comment') {
        const issuePayload = payload as IssueCommentEvent;
        if (!issuePayload.issue.pull_request) {
            correlatedLogger.debug({ repository: repoFullName }, 'Issue comment is not on a PR, skipping');
            return null;
        }

        return {
            prNumber: issuePayload.issue.number,
            comment: issuePayload.comment,
        };
    }

    if (eventType === 'pull_request_review_comment') {
        const prPayload = payload as PullRequestReviewCommentEvent;
        return {
            prNumber: prPayload.pull_request.number,
            comment: prPayload.comment,
        };
    }

    correlatedLogger.warn({ eventType }, 'Unknown event type for comment processing');
    return null;
}

const WITHDRAW_PENDING_COMMENT_SCRIPT = `
local comments = redis.call('lrange', KEYS[1], 0, -1)
for _, value in ipairs(comments) do
    local ok, comment = pcall(cjson.decode, value)
    if ok and type(comment) == 'table' and comment.id == tonumber(ARGV[1]) and comment.type == ARGV[2] then
        redis.call('lrem', KEYS[1], 0, value)
    end
end
`;

async function withdrawCommentWork(
    { owner, repo, prNumber, eventType, commentId }: CommentContext & { commentId: number },
    reason: 'comment_deleted' | 'comment_edited', redisClient: Redis,
    correlatedLogger: ReturnType<typeof logger.withCorrelation>,
): Promise<void> {
    const commentType = eventType === 'issue_comment' ? 'issue' : 'review';
    await redisClient.eval(WITHDRAW_PENDING_COMMENT_SCRIPT, 1, getPendingPrCommentsKey(owner, repo, prNumber), String(commentId), commentType);
    // Take one queue snapshot. A job can move between any of these states as
    // readiness changes, and separate reads can miss it during that transition.
    const queue = await getIssueQueue();
    const jobs = await queue.getJobs(['active', 'waiting', 'delayed', 'prioritized', 'waiting-children']) as Job<PRJobData>[];
    const withdrawals = await Promise.allSettled(jobs.map(async job => {
        if ((job.name !== 'processPullRequestComment' && job.name !== 'processPullRequestPreview')
            || job.data.pullRequestNumber !== prNumber || job.data.repoOwner !== owner || job.data.repoName !== repo) return;

        const matches = job.data.comments
            ? job.data.comments.some(comment => comment.id === commentId && comment.type === commentType)
            : commentType === 'issue' && job.data.commentId === commentId;
        if (!matches) return;

        correlatedLogger.info({ jobId: job.id, pullRequestNumber: prNumber, commentId, reason }, 'Withdrawing queued PR comment work');
        const taskId = job.id ?? `${owner}-${repo}-${prNumber}`;
        await redisClient.set(`worker:abort:${taskId}`, JSON.stringify({ timestamp: new Date().toISOString(), reason, commentId }), 'EX', 3600);
        if (isAutomaticCiPrimaryDelivery(job)) {
            // Keep the delayed wake. Preflight sees this abort; after it
            // expires, execution still re-verifies every original revision.
            // A live writer must finish its withdrawal before an edit is admitted.
            if (await job.getState() === 'active') throw new Error('Automatic CI primary is processing a source withdrawal');
            return;
        }
        // If a worker locked the job, leave the abort signal and fail the
        // delivery so the removal can be retried.
        await job.remove();
    }));
    const failed = withdrawals.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    await redisClient.del(`pr-comment-processed:${owner}:${repo}:${prNumber}:${commentId}`);
}

function isProprCommentEdit(payload: CommentPayload): boolean {
    const author = payload.comment.user?.login ?? '';
    const sender = payload.sender?.login ?? '';
    const app = 'performed_via_github_app' in payload.comment ? payload.comment.performed_via_github_app : null;
    const ownApp = app && (String(app.id) === process.env.GH_APP_ID || isSystemBotLogin(`${app.slug}[bot]`));
    return Boolean(ownApp) || isSystemBotLogin(author) || isSystemBotLogin(sender);
}

export async function handleCommentDeleted(payload: CommentPayload, eventType: CommentEventType, correlationId: string, config: CommentEventConfig): Promise<void> {
    const correlatedLogger = logger.withCorrelation(correlationId);
    const owner = payload.repository.owner.login;
    const repo = payload.repository.name;
    const details = getCommentEventDetails(payload, eventType, `${owner}/${repo}`, correlatedLogger);
    if (!details) return;
    await withdrawCommentWork({ owner, repo, prNumber: details.prNumber, eventType, commentId: details.comment.id },
        'comment_deleted', config.redisClient, correlatedLogger);
}

export async function handleCommentEdited(payload: CommentPayload, eventType: CommentEventType, correlationId: string, config: CommentEventConfig): Promise<void> {
    const correlatedLogger = logger.withCorrelation(correlationId);
    const owner = payload.repository.owner.login;
    const repo = payload.repository.name;
    const details = getCommentEventDetails(payload, eventType, `${owner}/${repo}`, correlatedLogger);
    if (!details) return;
    const { prNumber, comment } = details;

    // ProPR's own edits include CI-failure updates for work already requested.
    if (isProprCommentEdit(payload)) {
        correlatedLogger.debug({ pullRequestNumber: prNumber, commentId: comment.id }, 'Ignoring ProPR comment edit');
        return;
    }

    await withdrawCommentWork({ owner, repo, prNumber, eventType, commentId: comment.id },
        'comment_edited', config.redisClient, correlatedLogger);
    // The edit withdraws the old request even during a pause. Admitting the
    // replacement requires readiness, including after the queue cleanup above.
    const blocker = await config.readIntakeBlocker?.();
    if (blocker && !(parseSlashCommand(comment.body)?.command === 'preview' && isCodingAgentCapabilityBlocker(blocker))) return;
    await withGitHubCaller('edited_comment', () => config.processCommentEvent?.(payload, eventType, correlationId, config));
}

interface SlashCommandComment { id: number; created_at: string; updated_at: string; body: string; path?: string; line?: number | null; diff_hunk?: string; pull_request_review_id?: number }

interface SlashCommandHandlerOptions {
    parsedCommand: ReturnType<typeof parseSlashCommand> & object;
    comment: SlashCommandComment;
    commentAuthor: string;
    eventContext: CommentContext;
    payload: IssueCommentEvent | PullRequestReviewCommentEvent;
    config: CommentEventConfig;
    correlationId: string;
    correlatedLogger: ReturnType<typeof logger.withCorrelation>;
    /** PR branch/labels already fetched by the caller, so the handler can avoid a second GitHub request. */
    prefetchedPRData?: PRBranchAndLabels;
}

type ManualCommandFenceOptions = Pick<SlashCommandHandlerOptions, 'comment' | 'eventContext' | 'config' | 'correlatedLogger'> & {
    commandMeta: CommandMeta;
};

async function fenceManualCommand(opts: ManualCommandFenceOptions): Promise<ManualCommandTakeover | null> {
    const { commandMeta, comment, eventContext, config, correlatedLogger } = opts;
    if (commandMeta.mode !== 'fix' && commandMeta.mode !== 'review') return null;

    const { owner, repo, prNumber } = eventContext;
    const commentRevisionIdentity = getCommentRevisionIdentity(comment, eventContext.eventType);
    const takeover = await loadUltrafixDeps().invalidateAutomaticWork(config.redisClient, {
        owner,
        repo,
        pr: prNumber,
        sourceCommentId: comment.id,
        sourceCommentRevision: commentRevisionIdentity,
    });
    correlatedLogger.info(
        { pullRequestNumber: prNumber, commentId: comment.id, command: commandMeta.mode, workEpoch: takeover.workEpoch },
        'Manual command invalidated deferred and queued Ultrafix actions',
    );
    return { ...takeover, commentRevisionIdentity };
}

export type CommentDispatchOutcome =
    | { state: 'queued'; jobId: string }
    | { state: 'batched' | 'handled' }
    | { state: 'refused' | 'failed' | 'unknown'; message: string };

async function handlePreviewCommand(opts: SlashCommandHandlerOptions, commandMeta: Extract<CommandMeta, { mode: 'preview' }>): Promise<CommentDispatchOutcome> {
    const { comment, commentAuthor, eventContext, payload, config, correlationId } = opts;
    const { redisClient } = config;
    // Only a human-authored GitHub comment can authorize capture, never the
    // synthetic envelope for API-posted comments or an ordinary prose batch.
    const { authorizePreviewCommand } = await import('./previewCommandIntake.js');
    // Only GitHub knows who changed a comment; never attribute another editor's instructions to its author.
    if (payload.action === 'edited' && (!payload.sender?.login || payload.sender.login.toLowerCase() !== commentAuthor.toLowerCase())) {
        return { state: 'refused', message: 'Please post a new preview request as yourself.' };
    }
    if (!comment.updated_at || !Number.isFinite(Date.parse(comment.updated_at))) {
        return { state: 'refused', message: 'A verifiable GitHub comment revision is required.' };
    }
    const result = await authorizePreviewCommand(eventContext, payload.comment?.user, commandMeta);
    if ('message' in result) return { state: 'refused', message: result.message };
    return enqueueNewCommentJob(comment, commentAuthor, eventContext, {
        payload, redisClient, correlationId, commandMeta, previewHeadSha: result.headSha,
        prefetchedPRData: { branchName: result.branchName, prLabels: result.labels },
        PR_FOLLOWUP_TRIGGER_KEYWORDS: [], onSubmissionAttempt: config.onSubmissionAttempt,
    });
}

async function handleSlashCommand(opts: SlashCommandHandlerOptions): Promise<CommentDispatchOutcome> {
    const { parsedCommand, comment, commentAuthor, eventContext, payload, config, correlationId, correlatedLogger, prefetchedPRData } = opts;
    const { prNumber, owner, repo } = eventContext;
    const { redisClient } = config;
    const commandMeta = buildCommandMeta(parsedCommand);

    if ('warning' in commandMeta && commandMeta.warning) {
        correlatedLogger.warn({ pullRequestNumber: prNumber, commentId: comment.id, commentAuthor }, commandMeta.warning);
    }

    if (commandMeta.mode === 'preview') return handlePreviewCommand(opts, commandMeta);

    // A scope decision is recorded by its acknowledgement alone: no job, no fence.
    if (commandMeta.mode === 'scope') {
        const result = await handleScopeCommand(
            { owner, repo, prNumber, comment, commentAuthor, text: commandMeta.text, edited: (payload as { action?: string }).action === 'edited' },
            { redisClient, correlatedLogger },
        );
        // A refusal has no GitHub work-evidence footer to reconcile on the next scan.
        // Mark only replies that actually posted, and only for this exact revision.
        if (result.state === 'refused' && result.replyPosted) {
            await redisClient.set(commandReceiptKey(eventContext, eventContext.eventType, comment), '1');
            return { state: 'refused', message: result.message };
        }
        return result;
    }

    if (commandMeta.mode === 'ultrafix') {
        return handleUltrafixCommand({ commandMeta: commandMeta as UltrafixCommandMeta, comment, commentAuthor, eventContext, payload, config, correlationId, correlatedLogger });
    }

    if (commandMeta.mode === 'merge') {
        return handleMergeSlashCommand({ comment, commentAuthor, eventContext, payload, config, correlationId, correlatedLogger, prefetchedPRData });
    }

    if (commandMeta.mode === 'switch') {
        return handleSwitchCommand({ commandMeta, comment, commentAuthor, eventContext, payload, config, correlationId, correlatedLogger });
    }

    if (commandMeta.mode === 'use' && commandMeta.models.length === 0) {
        correlatedLogger.warn({ pullRequestNumber: prNumber, commentId: comment.id, commentAuthor }, '/use command requires a model argument, ignoring');
        return { state: 'refused', message: '/use requires a model.' };
    }

    if (commandMeta.mode === 'use') {
        const resolvedModel = resolveModelAlias(commandMeta.models[0]);
        if (!await isKnownOrConfiguredModel(resolvedModel)) {
            correlatedLogger.warn({ pullRequestNumber: prNumber, invalidModels: [resolvedModel] }, '/use command contains unrecognized model(s), ignoring');
            return { state: 'refused', message: '/use requires a recognized model.' };
        }
    }

    const manualTakeover = await fenceManualCommand({ commandMeta, comment, eventContext, config, correlatedLogger });

    correlatedLogger.info({ pullRequestNumber: prNumber, commentId: comment.id, commentAuthor, command: commandMeta.mode }, `/${commandMeta.mode} command detected, enqueuing job`);
    // Strip the slash command line from the comment body so the downstream job
    // only sees the user's instructions, not the control syntax (consistent with /switch).
    const strippedComment = { ...comment, body: commandMeta.instructions || '' };

    // Check for existing active/waiting jobs for this PR (batching/concurrency guard).
    // The Redis loop state may already be inactive while its BullMQ job is still
    // finishing, so the post-invalidation queue snapshot is also authoritative.
    const existingJobs = await getExistingPRCommentJobs(prNumber, owner, repo);
    const requiresIndependentTakeover = shouldEnqueueIndependentManualTakeover(existingJobs, manualTakeover);

    if (existingJobs.length > 0 && !requiresIndependentTakeover) {
        await storeCommentForBatch({ ...strippedComment, ...buildPendingCommandFields(commandMeta) }, commentAuthor, eventContext, { redisClient, PR_FOLLOWUP_TRIGGER_KEYWORDS: config.PR_FOLLOWUP_TRIGGER_KEYWORDS, onSubmissionAttempt: config.onSubmissionAttempt, correlationId });
        correlatedLogger.info({ pullRequestNumber: prNumber, commentId: comment.id, command: commandMeta.mode }, `/${commandMeta.mode} command: existing job found for PR, stored comment for batch processing`);
        return { state: 'batched' };
    }

    if (existingJobs.length > 0 && requiresIndependentTakeover) {
        correlatedLogger.info(
            { pullRequestNumber: prNumber, commentId: comment.id, command: commandMeta.mode },
            'Manual Ultrafix takeover will run as an independent durable job',
        );
    }

    return enqueueNewCommentJob(strippedComment, commentAuthor, eventContext, { payload, redisClient, jobId: config.jobId, onSubmissionAttempt: config.onSubmissionAttempt, PR_FOLLOWUP_TRIGGER_KEYWORDS: config.PR_FOLLOWUP_TRIGGER_KEYWORDS, MODEL_LABEL_PATTERN: config.MODEL_LABEL_PATTERN, correlationId, commandMeta, commentRevisionIdentity: manualTakeover?.commentRevisionIdentity });
}

type MergeCommandOptions = Omit<SlashCommandHandlerOptions, 'parsedCommand'>;

async function handleMergeSlashCommand(opts: MergeCommandOptions): Promise<CommentDispatchOutcome> {
    const { comment, commentAuthor, eventContext, payload, config, correlationId, correlatedLogger, prefetchedPRData } = opts;
    const { prNumber, owner, repo } = eventContext;
    const { redisClient } = config;

    // Defense in depth: processCommentEvent already rejects unlabelled PRs, but never
    // dispatch automated merge work unless the PR carries a valid trigger label.
    const { prLabels } = prefetchedPRData ?? await getPRBranchAndLabels(eventContext.eventType, payload, { owner, repo, prNumber });
    if (!await hasValidTriggerLabel(prLabels)) {
        correlatedLogger.info({ pullRequestNumber: prNumber, commentId: comment.id, commentAuthor, prLabels: prLabels.map(l => l.name) }, '/merge command ignored: PR has no valid trigger label');
        return { state: 'refused', message: '/merge requires a valid processing label.' };
    }

    correlatedLogger.info({ pullRequestNumber: prNumber, commentId: comment.id, commentAuthor }, '/merge command detected, enqueuing merge job');
    try {
        const result = await handleMergeCommand({
            owner,
            repoName: repo,
            prNumber,
            ...(payload.sender?.id === undefined ? {} : { userId: String(payload.sender.id) }),
            // BullMQ also deduplicates a retry after ambiguous queue acceptance.
            commandIdentity: `${eventContext.eventType}-${comment.id}-${getCommentRevisionIdentity(comment, eventContext.eventType).replace(/[^a-zA-Z0-9_-]/g, '-')}`,
            // Only issue comments share the id space MCP command receipts follow.
            ...(eventContext.eventType === 'issue_comment' ? { commentId: comment.id } : {}),
            redisClient,
            correlationId,
            onSubmissionAttempt: config.onSubmissionAttempt,
        });
        return result?.outcome === 'queued' && result.jobId
            ? { state: 'queued', jobId: result.jobId }
            : { state: 'refused', message: result?.reason === 'dot_merge_route_unavailable'
                ? 'Select a single enabled Dot model on the pull request before retrying /merge.'
                : 'The pull request is not eligible for /merge.' };
    } catch (mergeError) {
        correlatedLogger.error({ pullRequestNumber: prNumber, error: (mergeError as Error).message }, 'Failed to handle /merge command');
        throw mergeError;
    }
}

type SwitchCommandOptions = Omit<SlashCommandHandlerOptions, 'parsedCommand'> & { commandMeta: CommandMeta & { mode: 'switch' } };

async function handleSwitchCommand(opts: SwitchCommandOptions): Promise<CommentDispatchOutcome> {
    const { commandMeta, comment, commentAuthor, eventContext, payload, config, correlationId, correlatedLogger } = opts;
    const { eventType, prNumber, owner, repo } = eventContext;
    const { redisClient } = config;

    if (commandMeta.models.length === 0) {
        correlatedLogger.warn({ pullRequestNumber: prNumber, commentId: comment.id, commentAuthor }, '/switch command requires a model argument, ignoring');
        return { state: 'refused', message: '/switch requires a model.' };
    }

    const resolvedModels = commandMeta.models.map(m => resolveModelAlias(m));
    const invalidModels: string[] = [];
    for (const model of resolvedModels) {
        if (!await isKnownOrConfiguredModel(model)) {
            invalidModels.push(model);
        }
    }
    if (invalidModels.length > 0) {
        correlatedLogger.warn({ pullRequestNumber: prNumber, invalidModels }, '/switch command contains unrecognized model(s), ignoring');
        return { state: 'refused', message: '/switch requires recognized models.' };
    }

    correlatedLogger.info({ pullRequestNumber: prNumber, commentId: comment.id, commentAuthor, models: commandMeta.models }, '/switch command detected, updating PR labels');
    const prData = await getPRBranchAndLabels(eventType, payload, { owner, repo, prNumber });
    const { prLabels } = prData;
    const modelLabelPattern = config.MODEL_LABEL_PATTERN || '^llm-(.+)$';
    const modelLabelRegex = new RegExp(modelLabelPattern);

    const existingLlmLabels = prLabels.filter(l => modelLabelRegex.test(l.name)).map(l => l.name);
    const { prefix, derived } = modelLabelPrefix(modelLabelPattern);
    if (!derived) {
        correlatedLogger.warn({ pullRequestNumber: prNumber, modelLabelPattern }, 'Could not derive label prefix from MODEL_LABEL_PATTERN, falling back to default "llm-". Labels may be mismatched.');
    }
    const newLabels = resolvedModels.map(m => `${prefix}${m}`);

    // Validate that newly constructed labels match the configured regex.
    // If they don't, a future /switch would fail to detect them as existing
    // model labels, causing duplicates instead of replacements.
    const mismatchedLabels = newLabels.filter(l => !modelLabelRegex.test(l));
    if (mismatchedLabels.length > 0) {
        correlatedLogger.error({ pullRequestNumber: prNumber, mismatchedLabels, modelLabelPattern, derivedPrefix: prefix }, '/switch: derived label prefix produces labels that do not match MODEL_LABEL_PATTERN — aborting to prevent label duplication');
        return { state: 'refused', message: 'Model label configuration does not match the requested labels.' };
    }

    const octokit = await getAuthenticatedOctokit();
    const labelResult = await safeUpdateLabels(
        { octokit, owner, repo, issueNumber: prNumber, logger: correlatedLogger },
        existingLlmLabels,
        newLabels
    );

    if (!labelResult.success) return { state: 'failed', message: 'Could not update the model labels.' };

    if (!commandMeta.instructions) {
        correlatedLogger.info({ pullRequestNumber: prNumber }, '/switch command has no instructions, label update complete');
        return { state: 'handled' };
    }

    correlatedLogger.info({ pullRequestNumber: prNumber }, '/switch command has instructions, enqueuing follow-up job');
    // Strip the /switch command line from the comment body so the downstream job
    // only sees the user's instructions, not the control syntax.
    const strippedComment = { ...comment, body: commandMeta.instructions };

    // Check for existing active/waiting jobs for this PR (batching/concurrency guard)
    const existingSwitchJob = await checkExistingJob(prNumber, owner, repo);
    if (existingSwitchJob) {
        await storeCommentForBatch({ ...strippedComment, ...buildPendingCommandFields(commandMeta) }, commentAuthor, eventContext, { redisClient, PR_FOLLOWUP_TRIGGER_KEYWORDS: config.PR_FOLLOWUP_TRIGGER_KEYWORDS, onSubmissionAttempt: config.onSubmissionAttempt, correlationId });
        correlatedLogger.info({ pullRequestNumber: prNumber, commentId: comment.id }, '/switch command: existing job found for PR, stored follow-up instructions for batch processing');
        return { state: 'batched' };
    }

    // Re-use already-fetched PR data to avoid a redundant GitHub API call.
    // The labels have been updated above, so reflect the new labels in the prefetched data.
    const updatedPRData = { branchName: prData.branchName, prLabels: [...prLabels.filter(l => !existingLlmLabels.includes(l.name)), ...newLabels.map(n => ({ id: 0, name: n, node_id: '', url: '', color: '', default: false, description: null }))] as Label[] };
    return enqueueNewCommentJob(strippedComment, commentAuthor, eventContext, { payload, redisClient, jobId: config.jobId, onSubmissionAttempt: config.onSubmissionAttempt, PR_FOLLOWUP_TRIGGER_KEYWORDS: config.PR_FOLLOWUP_TRIGGER_KEYWORDS, MODEL_LABEL_PATTERN: config.MODEL_LABEL_PATTERN, correlationId, commandMeta, prefetchedPRData: updatedPRData });
}

type UltrafixCommandOptions = Omit<SlashCommandHandlerOptions, 'parsedCommand'> & { commandMeta: UltrafixCommandMeta };

/** How the loop-started comment names a validation mode; `off` is not mentioned. */
export function ultrafixValidationNote(mode: UltrafixValidationMode): string {
    if (mode === 'off') return '';
    return `, validation: \`${mode}\` (${mode === 'static' ? 'findings without executed evidence are validated before each fix' : 'findings are validated before each fix once the score stalls'})`;
}

/** Replies to an `/ultrafix` command that cannot run as written; no loop is started. */
async function rejectUltrafixCommand(opts: UltrafixCommandOptions, error: string): Promise<CommentDispatchOutcome> {
    const { eventContext: { prNumber, owner, repo }, comment, correlatedLogger } = opts;
    correlatedLogger.info({ pullRequestNumber: prNumber, commentId: comment.id, error }, '/ultrafix command rejected');
    const octokit = await getAuthenticatedOctokit();
    await withRetry(
        () => octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
            owner, repo, issue_number: prNumber,
            body: `❌ **Ultrafix loop not started.** ${error}.` + (error.toLowerCase().includes('validat') ? `\n\nValid \`validate=\` values: ${ULTRAFIX_VALIDATION_MODES.map(mode => `\`${mode}\``).join(', ')}.` : ''),
        }),
        { maxAttempts: 3, baseDelay: 2000, maxDelay: 10000, exponentialBase: 2 },
        `post_ultrafix_rejection_${owner}_${repo}_${prNumber}`,
    );
    return { state: 'refused', message: error };
}

/** Loads the instance's Ultrafix defaults and applies the command's overrides. */
async function resolveUltrafixSettings(deps: UltrafixDeps, commandMeta: UltrafixCommandMeta) {
    const [dbGoal, dbMaxCycles, dbPauseSeconds, dbReviewModel, dbValidation] = await Promise.all([
        deps.loadUltrafixRatingGoal(),
        deps.loadUltrafixMaxCycles(),
        deps.loadUltrafixPauseSeconds(),
        deps.loadPrReviewModel(),
        deps.loadUltrafixValidation ? deps.loadUltrafixValidation() : DEFAULT_ULTRAFIX_VALIDATION_MODE,
    ]);

    // Command args override DB defaults; undefined means "not provided by user".
    return {
        effectiveGoal: commandMeta.goal ?? dbGoal,
        effectiveMaxCycles: commandMeta.maxCycles ?? dbMaxCycles,
        effectivePauseSeconds: commandMeta.pauseSeconds ?? dbPauseSeconds,
        effectiveReviewModel: commandMeta.reviewModel ?? dbReviewModel,
        // A plan's setting reaches this point as the `validate=` key of its automatic command.
        effectiveValidation: commandMeta.validation ?? dbValidation,
    };
}

async function strictLoopMeta(opts: UltrafixCommandOptions, deps: UltrafixDeps, pr: PRBranchAndLabels, effectiveReviewer: string): Promise<UltrafixCommandMeta> {
    const { commandMeta, eventContext: { prNumber }, config, correlatedLogger } = opts;
    const prModel = extractLlmFromLabels(pr.prLabels, config.MODEL_LABEL_PATTERN ?? '^llm-(.+)$', prNumber, correlatedLogger);
    if (!deps.resolvePins) throw new Error('Strict Ultrafix resolver is not available');
    const reviewer = commandMeta.reviewModel ?? await deps.loadStrictReviewModel?.() ?? effectiveReviewer;
    const pins = await deps.resolvePins(reviewer || prModel || 'default', commandMeta.fixModel ?? prModel, correlatedLogger);
    return { ...commandMeta, independent: true, pins, reviewModel: `${pins.reviewer.agentAlias}:${pins.reviewer.model}`, fixModel: `${pins.fixer.agentAlias}:${pins.fixer.model}` };
}

function describeFirstStep(loopMeta: UltrafixCommandMeta, initialAction: UltrafixInitialAction, predecessorIds: string[] | undefined, commentId: number) {
    const instructions = ultrafixInstructionText(loopMeta.instructions);
    const firstStep = predecessorIds ? 'First action: pending. Rechecking outstanding findings after earlier PR work settles.'
        : `First action: \`/${initialAction}\``;
    const count = ultrafixInstructionCount(instructions);
    const instructionNote = instructions
        ? `\n\nMaintainer instructions: [${count} item${count === 1 ? '' : 's'}](#${loopMeta.sourceCommentType === 'review' ? 'discussion_r' : 'issuecomment-'}${commentId}) · SHA-256 \`${createHash('sha256').update(instructions).digest('hex').slice(0, 12)}\`` : '';

    return firstStep + instructionNote;
}

function startupFields(predecessors: string[] | undefined, mode: UltrafixInitialAction, instructions: string) {
    return { ultrafixPredecessorIds: predecessors, ...(mode === 'fix' && instructions && { ultrafixInstructionFix: true as const }) };
}

async function handleUltrafixCommand(opts: UltrafixCommandOptions): Promise<CommentDispatchOutcome> {
    const { commandMeta, comment, commentAuthor, eventContext, payload, config, correlationId, correlatedLogger } = opts;
    const { prNumber, owner, repo } = eventContext;
    const { redisClient } = config;

    correlatedLogger.info({ pullRequestNumber: prNumber, commentId: comment.id, commentAuthor }, '/ultrafix command detected, initializing loop');

    // 1. Load configured defaults from settings, then override with command arguments
    const deps = loadUltrafixDeps();
    // A value the loop cannot run with (an unknown `validate=` mode) refuses the command before any state or label changes.
    if (commandMeta.error) return rejectUltrafixCommand(opts, commandMeta.error);
    const { effectiveGoal, effectiveMaxCycles, effectivePauseSeconds, effectiveReviewModel, effectiveValidation } =
        await resolveUltrafixSettings(deps, commandMeta);

    // Keep signed admission proofs in the original body, not in the agent request.
    const instructions = ultrafixInstructionText(commandMeta.instructions);
    const strippedComment = { ...comment, body: ultrafixInstructionSource(commandMeta.instructions) };
    const predecessors = await getExistingPRCommentJobs(prNumber, owner, repo);
    let predecessorIds: string[] | undefined;

    const octokit = await getAuthenticatedOctokit();
    let hasPendingReview = false;
    let pendingReviewComments: UltrafixPendingReviewComment[] = [];
    if (!predecessors.length) {
        const prComments = await withRetry(
            async () => {
                const [discussion, inline] = await Promise.all([
                    octokit.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo, issue_number: prNumber, per_page: 100 }),
                    octokit.paginate('GET /repos/{owner}/{repo}/pulls/{pull_number}/comments', { owner, repo, pull_number: prNumber, per_page: 100 }),
                ]);
                return [...discussion, ...inline];
            },
            { maxAttempts: 3, baseDelay: 2000, maxDelay: 10000, exponentialBase: 2 },
            `get_pr_comments_${owner}_${repo}_${prNumber}`
        ) as Array<{ id: number; body: string | null; user: { login: string; type?: string }; created_at: string }>;
        ({ hasPendingReview, unprocessedComments: pendingReviewComments = [] } = await deps.getPendingReviewState(
            prComments,
            { repoOwner: owner, repoName: repo, pullRequestNumber: prNumber, redisClient, correlatedLogger },
        ));
    }

    const identity = { owner, repo, pr: prNumber };
    let prData: PRBranchAndLabels | undefined;
    let workEpoch: number | undefined;
    let loopMeta: UltrafixCommandMeta = commandMeta;
    const independent = commandMeta.independent ?? await deps.loadIndependent?.() ?? false;
    let pinRefusal: string | undefined;
    let initialAction: UltrafixInitialAction = 'review';
    let labelIntroduced = false;
    let outcome: CommentDispatchOutcome;
    let enqueueAttempted = false;

    // The reserved epoch fences older queued, deferred, and in-flight automatic
    // continuations. State commit and rollback are both conditional on ownership.
    try {
        let olderPrWorkExists = false;
        await withUltrafixLabelTransition(redisClient, identity, async () => {
            // Read live label state while holding the same lease used by label
            // cleanup so rollback can distinguish an inherited circuit breaker
            // from one introduced by this startup.
            prData = await getLivePRBranchAndLabels({ owner, repo, prNumber });
            if (independent) {
                try {
                    loopMeta = await strictLoopMeta(opts, deps, prData, effectiveReviewModel);
                } catch (error) {
                    pinRefusal = (error as Error).message;
                    return;
                }
            }
            const labelWasPresent = prData.prLabels.some(label => label.name === 'ultrafix');
            // Snapshot live or deferred work before reservation invalidates it.
            const hadAutomaticWork = await deps.hasAutomaticWork(redisClient, owner, repo, prNumber);
            workEpoch = await deps.reserveAutomaticWork(redisClient, owner, repo, prNumber);
            loopMeta = { ...loopMeta, instructions: strippedComment.body, validation: effectiveValidation, workEpoch, sourceCommentId: comment.id, sourceCommentType: isReviewComment(comment, eventContext.eventType) ? 'review' : 'issue' };
            // Older jobs may publish or consume records. The first worker reselects under
            // the PR lease; do not make a stale snapshot a permanent review decision.
            predecessors.push(...await getExistingPRCommentJobs(prNumber, owner, repo));
            olderPrWorkExists = hadAutomaticWork || predecessors.length > 0;
            if (olderPrWorkExists) predecessorIds = [...new Set(predecessors.flatMap(job => job.id ? [job.id] : []))];

            // Publish the circuit breaker before the active state. Terminal label
            // removal uses this same transition lock, so no stale teardown can
            // open a label gap around a newer epoch.
            const labelResult = await safeUpdateLabels(
                { octokit, owner, repo, issueNumber: prNumber, logger: correlatedLogger },
                [],
                ['ultrafix'],
            );
            const labelAsserted = labelResult.added.includes('ultrafix');
            if (!labelAsserted) throw new Error('Failed to add the ultrafix circuit-breaker label');
            labelIntroduced = !labelWasPresent;

            // The loop decides its first step: a fix on pending findings may need a validation first.
            ({ initialAction } = await deps.startLoop(redisClient, {
                owner,
                repo,
                pr: prNumber,
                goal: effectiveGoal,
                maxCycles: effectiveMaxCycles,
                pauseSeconds: effectivePauseSeconds,
                reviewModel: loopMeta.reviewModel ?? effectiveReviewModel,
                ...(loopMeta.fixModel && { fixModel: loopMeta.fixModel }), ...(loopMeta.pins && { pins: loopMeta.pins }),
                ...(commandMeta.reviewPanelSize !== undefined ? { reviewPanelSize: commandMeta.reviewPanelSize } : {}),
                validation: effectiveValidation,
                workEpoch,
                sourceCommentId: comment.id,
                sourceCommentType: isReviewComment(comment, eventContext.eventType) ? 'review' : 'issue',
                instructions: loopMeta.instructions,
                ...(payload.sender?.id === undefined ? {} : { userId: String(payload.sender.id) }),
            }, hasPendingReview, pendingReviewComments));
        });

        if (pinRefusal !== undefined) return rejectUltrafixCommand(opts, pinRefusal);
        correlatedLogger.info(
            { pullRequestNumber: prNumber, initialAction, olderPrWorkExists, workEpoch, effectiveGoal, effectiveMaxCycles, effectivePauseSeconds, effectiveReviewModel, effectiveValidation },
            `/ultrafix initialized, first action: ${initialAction}`,
        );

        // 7. Build a command meta for the first action (review or fix), carrying ultrafix metadata
        const firstActionMeta: CommandMeta = initialAction === 'review'
            ? { mode: 'review', models: loopMeta.reviewModel ? [loopMeta.reviewModel] : effectiveReviewModel ? [effectiveReviewModel] : [], instructions }
            // No command line: an ultrafix loop selects blockers itself, so none of
            // its instruction prose may ever be read as a record selection.
            : initialAction === 'validate'
                ? { mode: 'validate', commandLine: '', instructions }
                : { mode: 'fix', commandLine: '', bodyInstructions: instructions, instructions };

        // 8. Enqueue the first step with ultrafix metadata
        enqueueAttempted = true;
        outcome = await enqueueNewCommentJob(strippedComment, commentAuthor, eventContext, {
            jobId: config.jobId, onSubmissionAttempt: config.onSubmissionAttempt,
            payload,
            redisClient,
            PR_FOLLOWUP_TRIGGER_KEYWORDS: config.PR_FOLLOWUP_TRIGGER_KEYWORDS,
            MODEL_LABEL_PATTERN: config.MODEL_LABEL_PATTERN,
            correlationId,
            commandMeta: firstActionMeta,
            startup: startupFields(predecessorIds, initialAction, instructions),
            prefetchedPRData: prData,
            ultrafixMeta: loopMeta,
        });
    } catch (error) {
        // API queue errors have uncertain acceptance; preserve the loop and label
        // for the possibly accepted job and return its receipt to the caller.
        if (config.jobId && enqueueAttempted) throw error;
        correlatedLogger.error({ pullRequestNumber: prNumber, error }, '/ultrafix startup failed before job enqueue, rolling back');
        try {
            let labelRemoved = false;
            const reservedWorkEpoch = workEpoch;
            if (reservedWorkEpoch !== undefined) {
                await withUltrafixLabelTransition(redisClient, identity, async () => {
                    const cleared = await deps.clearStateIfCurrent(
                        redisClient,
                        identity,
                        reservedWorkEpoch,
                    );
                    if (cleared && labelIntroduced) {
                        const labelResult = await safeUpdateLabels(
                            { octokit, owner, repo, issueNumber: prNumber, logger: correlatedLogger },
                            ['ultrafix'],
                            [],
                        );
                        labelRemoved = labelResult.removed.includes('ultrafix');
                    }
                });
            }
            const labelNote = labelRemoved
                ? 'The ultrafix label has been removed.'
                : 'No newer Ultrafix state or label was removed.';
            await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
                owner,
                repo,
                issue_number: prNumber,
                body: `❌ **Ultrafix loop failed to start.** ${labelNote} Please try again.\n\nIf the problem persists, check the system logs for details.`,
            });
        } catch (rollbackError) {
            correlatedLogger.error({ pullRequestNumber: prNumber, rollbackError }, '/ultrafix rollback also failed');
        }
        throw error;
    }

    const firstStep = describeFirstStep(loopMeta, initialAction, predecessorIds, comment.id);

    // 9. Post the circuit-breaker comment. State and job are already committed,
    //    so treat a comment-post failure as non-fatal — the loop will proceed
    //    regardless and the user can still stop it by removing the label.
    try {
        await withRetry(
            () => octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
                owner,
                repo,
                issue_number: prNumber,
                body: `🔄 **Ultrafix loop started** (goal: ${effectiveGoal}/10, max cycles: ${effectiveMaxCycles}${ultrafixValidationNote(effectiveValidation)})${loopMeta.pins ? `\n\nPinned reviewer: \`${loopMeta.reviewModel}\`; pinned fixer: \`${loopMeta.fixModel}\`.` : ''}\n\n${firstStep}\n\n> 💡 **Tip:** Remove the \`ultrafix\` label from this PR to stop further ultrafix cycles.`,
            }),
            { maxAttempts: 3, baseDelay: 2000, maxDelay: 10000, exponentialBase: 2 },
            `post_ultrafix_comment_${owner}_${repo}_${prNumber}`
        );
    } catch (commentError) {
        correlatedLogger.warn({ pullRequestNumber: prNumber, error: commentError }, '/ultrafix started successfully but failed to post the confirmation comment');
    }
    return outcome;
}

function acceptedCommentDisposition(commentId: number, seatConsumed: boolean): DeliveryDisposition {
    return {
        status: 'accepted',
        billing: { seatConsumed },
        evidence: { triggerCommentIds: [commentId] },
    };
}

function prepareCiFollowupComment(comment: PRComment, eventType: CommentEventType, configuredBotUsernames: Set<string>) {
    const app = configuredBotUsernames.has(comment.user.login);
    const isSystemCiFollowupComment = app && isCiFailureFollowupComment(comment.body);
    const automatic = eventType === 'issue_comment' && isAutomaticCiRequest(comment.user, comment.body, app);
    return { isSystemCiFollowupComment, comment: {
        ...comment,
        ciRequestOrigin: automatic ? 'automatic' as const : undefined,
        body: isSystemCiFollowupComment ? stripCiFailureFollowupMarker(comment.body) : comment.body,
    } };
}

async function automaticCiWithdrawn(comment: PRComment, labels: Label[]): Promise<boolean> {
    return comment.ciRequestOrigin === 'automatic' && !await hasAutoCiPrLabel(labels);
}

function shouldFilterSystemComment(shouldFilter: boolean, isSystemUltrafixComment: boolean, isSystemCiFollowupComment: boolean): boolean {
    return shouldFilter && !isSystemUltrafixComment && !isSystemCiFollowupComment;
}

function shouldIgnoreSystemComment(shouldIgnore: boolean, isSystemCiFollowupComment: boolean): boolean {
    return shouldIgnore && !isSystemCiFollowupComment;
}

function isMissingCommentTrigger(hasProcessingLabel: boolean, isTriggered: boolean, isSystemCiFollowupComment: boolean): boolean {
    return !hasProcessingLabel && !isTriggered && !isSystemCiFollowupComment;
}

interface FollowupGateCheck {
    comment: PRComment;
    commentAuthor: string;
    systemAuthored: boolean;
    repoContext: RepoContext;
    redisClient: Redis;
    correlatedLogger: ReturnType<typeof logger.withCorrelation>;
}

/**
 * The follow-up assignment gate. Returns the refusal disposition, or null when
 * the comment may proceed. A refusal is an acknowledged delivery: nothing is
 * claimed in Redis, queued or billed, but the refusal itself is recorded in
 * the record polling intake shares, so neither a redelivery nor a poll starts
 * work from the comment once its author is assigned. When the assignees could
 * not be read, or the refusal could not be recorded, the gate throws instead,
 * like any other failure during intake, so the delivery is left
 * unacknowledged and ProPR Connect can redeliver it.
 */
async function checkFollowupAssignmentGate(check: FollowupGateCheck): Promise<DeliveryDisposition | null> {
    const { comment, commentAuthor, systemAuthored, repoContext: { owner, repo, prNumber }, redisClient, correlatedLogger } = check;
    const decision = await commentAuthorMayFollowUp({
        repoOwner: owner,
        repoName: repo,
        pullRequestNumber: prNumber,
        authorId: comment.user.id,
        authorLogin: commentAuthor,
        systemAuthored,
    });
    if (decision.allowed) return null;
    if (decision.reason === 'author_not_assigned') {
        // Record before telling the author, so nobody is told a comment was
        // not acted on unless that is durable.
        await rememberRefusedComment(redisClient, { owner, repo, prNumber, commentId: comment.id });
    }
    await refuseGatedComment(
        { repoOwner: owner, repoName: repo, pullRequestNumber: prNumber, authorLogin: commentAuthor, commentId: comment.id, decision },
        { redisClient, correlatedLogger },
    );
    if (decision.reason === 'assignment_unavailable') {
        throw new Error(`Could not read the assignees of ${owner}/${repo}#${prNumber} for the follow-up assignment gate`);
    }
    return { status: 'ignored', reason: decision.reason };
}

interface SlashCommentOptions {
    parsedCommand: ReturnType<typeof parseSlashCommand> & object;
    comment: PRComment;
    commentAuthor: string;
    eventType: CommentEventType;
    payload: IssueCommentEvent | PullRequestReviewCommentEvent;
    config: CommentEventConfig;
    correlationId: string;
    correlatedLogger: ReturnType<typeof logger.withCorrelation>;
    configuredBotUsernames: Set<string>;
    gateCheck: FollowupGateCheck;
}

async function processSlashCommandComment(opts: SlashCommentOptions): Promise<DeliveryDisposition> {
    const { parsedCommand, comment, commentAuthor, eventType, payload, config, correlationId, correlatedLogger, configuredBotUsernames, gateCheck } = opts;
    const { redisClient } = config;
    const { owner, repo, prNumber } = gateCheck.repoContext;
    const repoFullName = `${owner}/${repo}`;

    // Deduplicate redelivered webhooks and synthetic+webhook races. This must be
    // atomic: system-created commands can be processed locally before GitHub
    // delivers the real issue_comment.created webhook for the same comment.
    // Claiming first also keeps a redelivery of a handled command from paying
    // for the assignment gate's GitHub read again.
    const slashCommentTrackingKey = commandClaimKey(gateCheck.repoContext, eventType, comment, payload.action);
    const isScope = parsedCommand.command === 'scope';
    const claimed = await claimCommentForProcessing(redisClient, slashCommentTrackingKey, isScope ? SCOPE_ATTEMPT_CLAIM_TTL_SECONDS : COMMENT_PROCESSED_TTL_SECONDS);
    if (!claimed) {
        correlatedLogger.debug({ repository: repoFullName, pullRequestNumber: prNumber, commentId: comment.id }, 'Slash command comment already processed, skipping redelivery');
        return { status: 'ignored', reason: 'duplicate_delivery' };
    }
    try {
        // A refused command releases its claim, so it leaves no processed
        // marker behind; its refusal record is what keeps it refused.
        const refusal = await checkFollowupAssignmentGate(gateCheck);
        if (refusal) {
            await redisClient.del(slashCommentTrackingKey);
            return refusal;
        }

        // /merge dispatches automated checkout/commit/push work, so it is only honoured on
        // PRs that were opted into ProPR via a valid trigger label. Reject before
        // dispatching or claiming a billing seat so nothing is allocated for unlabelled PRs.
        let prefetchedPRData: PRBranchAndLabels | undefined;
        if (parsedCommand.command === 'merge') {
            prefetchedPRData = await getPRBranchAndLabels(eventType, payload, { owner, repo, prNumber });
            if (!await hasValidTriggerLabel(prefetchedPRData.prLabels)) {
                correlatedLogger.info(
                    { repository: repoFullName, pullRequestNumber: prNumber, commentId: comment.id, commentAuthor, prLabels: prefetchedPRData.prLabels.map(l => l.name) },
                    '/merge command ignored: PR has no valid trigger label (AI, propr, or configured primary processing label)',
                );
                await redisClient.del(slashCommentTrackingKey);
                return { status: 'ignored', reason: 'no_trigger_label' };
            }
        }

        const outcome = await handleSlashCommand({ parsedCommand, comment, commentAuthor, eventContext: { eventType, prNumber, owner, repo }, payload, config, correlationId, correlatedLogger, prefetchedPRData });
        if (outcome.state === 'failed' || outcome.state === 'unknown') throw new Error(outcome.message);
        if (parsedCommand.command === 'preview' && outcome.state === 'refused') return { status: 'ignored', reason: 'preview_refused' };
        // The attempt completed: keep the claim like any processed command.
        if (isScope) await redisClient.set(slashCommentTrackingKey, Date.now().toString(), 'EX', COMMENT_PROCESSED_TTL_SECONDS);
    } catch (error) {
        await redisClient.del(slashCommentTrackingKey);
        throw error;
    }
    return acceptedCommentDisposition(comment.id, commentSeatConsumed(commentAuthor, comment.user.type ?? null, configuredBotUsernames));
}

type PluginCommandCommentOptions = Omit<SlashCommentOptions, 'parsedCommand'> & { resolution: MatchedPluginCommand };

/** The deterministic job ID of a plugin command's pull request follow-up: one per comment revision. */
function pluginCommandCommentJobId(
    context: { owner: string; repo: string; prNumber: number }, comment: Pick<PRComment, 'id' | 'body' | 'updated_at'>, eventType: CommentEventType, commentRevisionIdentity?: string,
): string {
    const slug = (commentRevisionIdentity ?? getCommentRevisionIdentity(comment, eventType)).replace(/[^a-zA-Z0-9_-]/g, '-');
    return `pr-plugin-command-${context.owner.toLowerCase()}-${context.repo.toLowerCase()}-${context.prNumber}-${comment.id}-${slug}`;
}

/**
 * Release the write grant of a command run whose follow-up was not queued.
 * The queue add can fail after Redis accepted the job, so the grant is
 * deleted only once the job ID is read back without a job carrying it; when
 * that read fails, or the job carries it, the grant stays and expires on its
 * own. A job already stored under the ID from an earlier attempt carries that
 * attempt's grant, not this one. Never throws: the intake error is reported.
 */
async function discardUnqueuedWriteGrant(run: PluginCommandRun, jobId: string, log: { warn(fields: object, message: string): void }): Promise<void> {
    try {
        const job = await (await getIssueQueue()).getJob(jobId);
        const carried = (job?.data as Partial<CommentJobData> | undefined)?.pluginCommand?.writeGrant?.id;
        if (carried === run.writeGrant!.id) return;
        await discardCommentPluginCommandWriteGrant(run);
    } catch (error) {
        log.warn({ plugin: run.pluginId, command: run.command, jobId, error: error instanceof Error ? error.message : String(error) }, 'Could not settle the unused write grant of a plugin command that was not queued; it expires on its own');
    }
}

/**
 * A plugin command on a pull request: the same claim and assignment gate as a
 * built-in command. A `prompt` command then queues one one-shot follow-up job
 * of its own whose instruction and library additions (and, for an allowed
 * `needsWrite` command, its single-use write grant) come from the plugin's
 * manifest. It is never batched into another job, so the additions cannot
 * reach other requests. A `handler` command records a delivery to the
 * plugin's handler instead. A `needsWrite` command's write permission is
 * read and its grant created only once the comment is claimed and passed the
 * gate, so a redelivered or refused comment leaves no unused grant.
 */
async function processPluginCommandComment(opts: PluginCommandCommentOptions): Promise<DeliveryDisposition> {
    const { comment, commentAuthor, eventType, payload, config, correlationId, correlatedLogger, configuredBotUsernames, gateCheck } = opts;
    const { redisClient } = config;
    const { owner, repo, prNumber } = gateCheck.repoContext;
    const trackingKey = commandClaimKey(gateCheck.repoContext, eventType, comment, payload.action);
    if (!await claimCommentForProcessing(redisClient, trackingKey)) {
        correlatedLogger.debug({ repository: `${owner}/${repo}`, pullRequestNumber: prNumber, commentId: comment.id }, 'Plugin command comment already processed, skipping redelivery');
        return { status: 'ignored', reason: 'duplicate_delivery' };
    }
    // The run once authorized: its write grant, if any, is this attempt's to release when no job carries it.
    let grantedRun: PluginCommandRun | undefined;
    try {
        const refusal = await checkFollowupAssignmentGate(gateCheck);
        if (refusal) {
            await redisClient.del(trackingKey);
            return refusal;
        }
        const resolution = await authorizeCommentPluginCommand(opts.resolution);
        if (resolution.status === 'refused') {
            correlatedLogger.info({ pullRequestNumber: prNumber, commentId: comment.id, plugin: resolution.pluginId, command: resolution.command }, 'Plugin command refused');
            const octokit = await getAuthenticatedOctokit();
            await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo, issue_number: prNumber, body: `@${commentAuthor} ${resolution.message}` });
            return { status: 'ignored', reason: 'plugin_command_refused' };
        }
        if (resolution.status === 'handler') {
            // No task: the plugin's handler gets the comment context as a delivery of kind `command`.
            const { delivery } = resolution;
            // A review comment and an issue comment can share a number: the comment type is part of its identity.
            const commentType = isReviewComment(comment, eventType) ? 'review' as const : 'issue' as const;
            const recorded = await enqueueCommentPluginCommand(delivery, { repository: `${owner}/${repo}`, number: prNumber, target: 'pull_request', commentType, actor: commentAuthor, commentId: comment.id });
            correlatedLogger.info({ pullRequestNumber: prNumber, commentId: comment.id, plugin: delivery.pluginId, command: delivery.command, recorded }, `Plugin command /${delivery.command} queued for its handler`);
            if (!recorded) return { status: 'ignored', reason: 'duplicate_delivery' };
            return acceptedCommentDisposition(comment.id, commentSeatConsumed(commentAuthor, comment.user.type ?? null, configuredBotUsernames));
        }
        const { run } = resolution;
        grantedRun = run;
        correlatedLogger.info({ pullRequestNumber: prNumber, commentId: comment.id, commentAuthor, plugin: run.pluginId, command: run.command }, `Plugin command /${run.command} detected, enqueuing follow-up job`);
        await enqueueNewCommentJob(comment, commentAuthor, { eventType, prNumber, owner, repo }, {
            payload, redisClient, onSubmissionAttempt: config.onSubmissionAttempt, PR_FOLLOWUP_TRIGGER_KEYWORDS: [],
            MODEL_LABEL_PATTERN: config.MODEL_LABEL_PATTERN, correlationId, pluginCommand: run,
        });
    } catch (error) {
        await redisClient.del(trackingKey);
        if (grantedRun?.writeGrant) await discardUnqueuedWriteGrant(grantedRun, pluginCommandCommentJobId({ owner, repo, prNumber }, comment, eventType), correlatedLogger);
        throw error;
    }
    return acceptedCommentDisposition(comment.id, commentSeatConsumed(commentAuthor, comment.user.type ?? null, configuredBotUsernames));
}

/** Register before posting: GitHub can deliver the webhook before POST returns. */
export async function prepareApiFollowup(
    redis: Redis, context: RepoContext, body: string,
): Promise<string> {
    const token = randomUUID();
    const postedBody = `${body}\n\n<!-- propr-api-followup:${token} -->`;
    await redis.setex(`api-followup:${token}`, 604800, JSON.stringify({ ...context, body: postedBody }));
    return postedBody;
}

async function isRegisteredApiFollowup(
    redis: Redis, context: RepoContext, comment: PRComment, configuredBots: Set<string>,
): Promise<boolean> {
    if (!configuredBots.has(comment.user.login)) return false;
    const token = /\n\n<!-- propr-api-followup:([a-f0-9-]{36}) -->$/.exec(comment.body)?.[1];
    if (!token) return false;
    const registered = await redis.get(`api-followup:${token}`);
    return registered === JSON.stringify({ ...context, body: comment.body });
}

/**
 * A comment ProPR registered before posting it, whose poster starts its work itself, so this delivery
 * (its webhook, which can arrive before or after that dispatch) must not: an API follow-up, or the
 * system `/ultrafix` command epic finalization posts on the epic PR. Finalization starts the loop from
 * that command only while it holds the plan's start authority, so a plan paused while the command was
 * being posted keeps the start owed until it resumes. Nothing is claimed or refused, so the poster's
 * own dispatch still runs.
 */
async function registeredPostedCommentDisposition({ redis, context, comment, configuredBots, parsedCommand, log }: {
    redis: Redis; context: RepoContext; comment: PRComment; configuredBots: Set<string>;
    parsedCommand: ReturnType<typeof parseSlashCommand>; log: ReturnType<typeof logger.withCorrelation>;
}): Promise<DeliveryDisposition | null> {
    // Only a server-registered, exact submission from a configured bot defers
    // intake. A marker alone never authorizes work or bypasses author filters.
    if (await isRegisteredApiFollowup(redis, context, comment, configuredBots)) {
        return { status: 'ignored', reason: 'duplicate_delivery' };
    }
    if (parsedCommand?.command === 'ultrafix' && await isRegisteredEpicPRUltrafixCommand(redis, context, comment, configuredBots)) {
        log.info({ repository: `${context.owner}/${context.repo}`, pullRequestNumber: context.prNumber, commentId: comment.id },
            'Epic PR Ultrafix command is started by epic finalization, not by comment intake; skipping');
        return { status: 'ignored', reason: 'epic_finalization_command' };
    }
    return null;
}

/**
 * Dispatch a comment already authorized and posted by the API. Keep webhook
 * author/trigger filters at the webhook boundary; never impersonate a human to
 * make a bot-authored API comment pass those filters.
 *
 * Pre-post registration keeps matching bot webhooks from claiming API work.
 * The atomic claim prevents repeated API dispatch from starting a second loop.
 * Retain the claim on failure: queue acceptance
 * may be uncertain, and the API returns the receipt for inspection. The
 * outcome explicitly distinguishes batching, handling, refusal and an unknown claim.
 */
export async function dispatchPostedFollowup(
    input: { owner: string; repo: string; prNumber: number; comment: PRComment; userId: string; branchName?: string },
    correlationId: string,
    config: CommentEventConfig,
): Promise<CommentDispatchOutcome> {
    const { owner, repo, prNumber, userId, branchName } = input;
    const comment = { ...input.comment, ciRequestOrigin: 'explicit_api' as const };
    const parsedCommand = parseSlashCommand(comment.body);
    const claimKey = parsedCommand ? commandClaimKey(input, 'issue_comment', comment) : `pr-comment-processed:${owner}:${repo}:${prNumber}:${comment.id}`;
    const claimed = await claimCommentForProcessing(config.redisClient, claimKey);
    if (!claimed) return { state: 'unknown', message: 'This comment is already claimed. Inspect it before retrying.' };
    // The PR identity is in eventContext; issue-comment handlers only read the sender.
    const payload = { sender: { id: userId } } as unknown as IssueCommentEvent;
    const eventContext: CommentContext = { owner, repo, prNumber, eventType: 'issue_comment' };
    if (parsedCommand) {
        const result = await handleSlashCommand({ parsedCommand, comment, commentAuthor: comment.user.login,
            eventContext, payload, config, correlationId, correlatedLogger: logger.withCorrelation(correlationId) });
        if (parsedCommand.command !== 'scope' && result.state !== 'failed' && result.state !== 'unknown') await config.redisClient.set(commandReceiptKey({ owner, repo, prNumber }, eventContext.eventType, comment), '1');
        return result;
    }
    // Explicit prose submissions preserve their existing direct-queue behavior.
    return enqueueNewCommentJob(comment, comment.user.login, eventContext, {
        payload, redisClient: config.redisClient, correlationId, jobId: config.jobId, onSubmissionAttempt: config.onSubmissionAttempt, beforeSubmission: config.beforeSubmission, requiresProcessingLabel: config.requiresProcessingLabel,
        PR_FOLLOWUP_TRIGGER_KEYWORDS: [], prefetchedPRData: { branchName: branchName ?? '', prLabels: [] },
    });
}

async function rememberCommandDisposition(redisClient: Redis, receiptKey: string | undefined, result: DeliveryDisposition): Promise<DeliveryDisposition> {
    if (receiptKey && (result.status === 'accepted' || result.reason === 'plugin_command_refused' || result.reason === 'preview_refused' || result.reason === 'no_trigger_label')) {
        await redisClient.set(receiptKey, '1');
    }
    return result;
}

async function explainUnsupportedCommand({ owner, repo, prNumber }: RepoContext, commandName: string, receiptKey: string, redisClient: Redis): Promise<DeliveryDisposition> {
    // Only explain unknown commands to an author who could otherwise start
    // a follow-up here. Never charge for, or forward, the unsupported text.
    if (!await claimCommentForProcessing(redisClient, receiptKey, SCOPE_ATTEMPT_CLAIM_TTL_SECONDS)) {
        return { status: 'ignored', reason: 'duplicate_delivery' };
    }
    try {
        const octokit = await getAuthenticatedOctokit();
        await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
            owner, repo, issue_number: prNumber,
            body: `ProPR did not start a run: \`/${commandName}\` is not a built-in or enabled plugin command for this pull request. Post a new comment without the slash command to request a normal follow-up.`,
        });
    } catch (error) {
        await redisClient.del(receiptKey);
        throw error;
    }
    await redisClient.set(receiptKey, '1');
    return { status: 'ignored', reason: 'unsupported_pr_command' };
}

async function processPrCommand(opts: Omit<SlashCommentOptions, 'parsedCommand'> & { parsedCommand: ReturnType<typeof parseSlashCommand>; isForeignOrigin: () => Promise<boolean> },
    skipIfPaused: (captureOnly?: boolean) => Promise<DeliveryDisposition | null>): Promise<DeliveryDisposition | null> {
    const { parsedCommand, comment, commentAuthor, eventType, payload, config, correlationId, correlatedLogger, configuredBotUsernames, gateCheck } = opts;
    const { owner, repo, prNumber } = gateCheck.repoContext;
    const { redisClient } = config;
    const repoFullName = `${owner}/${repo}`;
    const commandName = prCommandAttemptName(comment.body);
    // Unlike the short in-flight claim, a completed command must survive the
    // next scan of this PR's entire history. Keep revisions and GitHub's two
    // comment ID namespaces separate; only command-shaped comments allocate keys.
    if (!commandName) return null;
    if (await opts.isForeignOrigin()) return { status: 'ignored', reason: 'foreign_pr_origin' };
    const key = commandReceiptKey({ owner, repo, prNumber }, eventType, comment);
    if (await redisClient.get(key)) return { status: 'ignored', reason: 'duplicate_delivery' };
    // /scope handles refusal receipts itself; decisions still reconcile against GitHub.
    const receiptKey = commandName !== 'scope' ? key : undefined;
    if (parsedCommand) {
        const skipped = await skipIfPaused(parsedCommand.command === 'preview');
        if (skipped) return skipped;
        return rememberCommandDisposition(redisClient, receiptKey, await processSlashCommandComment({ parsedCommand, comment, commentAuthor, eventType, payload, config, correlationId, correlatedLogger, configuredBotUsernames, gateCheck }));
    }

    // Enabled plugin commands use the same path for both transports as well.
    const pluginCommand = await resolveCommentPluginCommand({ body: comment.body, repository: repoFullName, target: 'pull_request', author: commentAuthor, number: prNumber });
    if (pluginCommand.status !== 'none') {
        const skipped = await skipIfPaused();
        if (skipped) return skipped;
        return rememberCommandDisposition(redisClient, receiptKey, await processPluginCommandComment({ resolution: pluginCommand, comment, commentAuthor, eventType, payload, config, correlationId, correlatedLogger, configuredBotUsernames, gateCheck }));
    }

    if (receiptKey) {
        const { prLabels } = await getPRBranchAndLabels(eventType, payload, { owner, repo, prNumber });
        const triggered = checkCommentTrigger(comment.body, correlationId, config.PR_FOLLOWUP_TRIGGER_KEYWORDS).isTriggered;
        if (!await prHasProcessingLabel(prLabels) && !triggered) return { status: 'ignored', reason: 'no_comment_trigger' };
        const skipped = await skipIfPaused() ?? await checkFollowupAssignmentGate(gateCheck);
        if (skipped) return skipped;
        return explainUnsupportedCommand({ owner, repo, prNumber }, commandName, receiptKey, redisClient);
    }

    return null;
}

export async function processCommentEvent(payload: IssueCommentEvent | PullRequestReviewCommentEvent, eventType: CommentEventType, correlationId: string, config: CommentEventConfig): Promise<DeliveryDisposition> {
    const { redisClient } = config;
    const correlatedLogger = logger.withCorrelation(correlationId);
    const owner = payload.repository.owner.login;
    const repo = payload.repository.name;
    const repoFullName = `${owner}/${repo}`;

    const eventDetails = getCommentEventDetails(payload, eventType, repoFullName, correlatedLogger);
    if (!eventDetails) return { status: 'ignored', reason: 'not_pull_request_comment' };

    const { prNumber, comment: rawComment } = eventDetails;
    // A goal creates this inert resource before GitHub assigns the ID it signs.
    if (rawComment.body.trim() === '<!-- propr-parent-execution-pending -->') {
        return { status: 'ignored', reason: 'admission_parent_pending' };
    }

    const commentAuthor = rawComment.user.login;
    const parsedCommand = parseSlashCommand(rawComment.body);
    const configuredBotUsernames = getSystemBotUsernames();
    // An API follow-up or an epic finalization's /ultrafix command: its poster dispatches it.
    const registered = await registeredPostedCommentDisposition({ redis: redisClient, context: { owner, repo, prNumber },
        comment: rawComment, configuredBots: configuredBotUsernames, parsedCommand, log: correlatedLogger });
    if (registered) return registered;
    const isSystemUltrafixComment = parsedCommand?.command === 'ultrafix'
        && (
            configuredBotUsernames.has(commentAuthor)
        );
    // The marker authenticates the otherwise-filtered ProPR bot comment at the
    // intake boundary. It is control metadata and must never reach the agent.
    const { comment, isSystemCiFollowupComment } = prepareCiFollowupComment(
        rawComment, eventType, configuredBotUsernames,
    );

    const authorType = comment.user.type ?? null;
    const filterResult = filterCommentByAuthor(commentAuthor, authorType, correlationId);
    if (shouldFilterSystemComment(filterResult.shouldFilter, isSystemUltrafixComment, isSystemCiFollowupComment)) {
        return { status: 'ignored', reason: 'filtered_author' };
    }

    // Check for ignore keywords
    const ignoreKeywords = await loadFollowupIgnoreKeywords();
    const ignoreResult = checkCommentIgnore(comment.body, ignoreKeywords, correlationId);
    if (shouldIgnoreSystemComment(ignoreResult.shouldIgnore, isSystemCiFollowupComment)) {
        return { status: 'ignored', reason: 'ignore_keyword' };
    }

    const gateCheck: FollowupGateCheck = {
        comment,
        commentAuthor,
        systemAuthored: isSystemCiFollowupComment || isSystemUltrafixComment,
        repoContext: { owner, repo, prNumber },
        redisClient,
        correlatedLogger,
    };

    // A comment the gate already refused stays refused, whichever intake saw it.
    // An unreadable record fails the delivery rather than risk starting work.
    if (await wasRefused(redisClient, { owner, repo, prNumber, commentId: comment.id })) {
        correlatedLogger.debug({ repository: repoFullName, pullRequestNumber: prNumber, commentId: comment.id, commentAuthor }, 'PR comment already refused by the assignment gate, skipping');
        return { status: 'ignored', reason: 'author_not_assigned' };
    }

    const skipIfPaused = async (captureOnly = false): Promise<DeliveryDisposition | null> => {
        const blocker = await config.readIntakeBlocker?.();
        if (captureOnly && isCodingAgentCapabilityBlocker(blocker)) return null;
        return blocker ? skipAgentIntake(redisClient, { repository: repoFullName, number: prNumber, kind: 'pr' }, blocker) : null;
    };

    const isForeignOrigin = async (): Promise<boolean> => {
        const lookup = await readPrOriginRegistry();
        if (lookup?.(payload.repository, prNumber) !== 'foreign') return false;
        correlatedLogger.debug({ repository: repoFullName, pullRequestNumber: prNumber, commentId: comment.id }, 'Ignoring PR comment for a verified foreign origin');
        return true;
    };
    const command = await processPrCommand({
        parsedCommand, comment, commentAuthor, eventType, payload, config, correlationId,
        correlatedLogger, configuredBotUsernames, gateCheck, isForeignOrigin,
    }, skipIfPaused);
    if (command) return command;

    // Reuse the live branch and labels for intake and the queue payload.
    const prData = await getPRBranchAndLabels(eventType, payload, { owner, repo, prNumber });
    const { branchName, prLabels } = prData;
    if (await automaticCiWithdrawn(comment, prLabels)) return { status: 'ignored', reason: 'missing_ci_pr_label' };
    const hasProcessingLabel = await prHasProcessingLabel(prLabels);

    // Check trigger: PR must have a processing label OR comment must contain trigger keyword
    const triggerResult = checkCommentTrigger(comment.body, correlationId, config.PR_FOLLOWUP_TRIGGER_KEYWORDS);
    if (isMissingCommentTrigger(hasProcessingLabel, triggerResult.isTriggered, isSystemCiFollowupComment)) {
        correlatedLogger.debug({ pullRequestNumber: prNumber, commentId: comment.id }, 'PR does not have processing label and comment does not contain trigger keyword, skipping');
        return { status: 'ignored', reason: 'no_comment_trigger' };
    }

    if (await isForeignOrigin()) return { status: 'ignored', reason: 'foreign_pr_origin' };
    const skipped = await skipIfPaused();
    if (skipped) return skipped;

    // Gate only comments that would start work, so ordinary discussion on a
    // pull request costs no GitHub call and draws no notice.
    const refusal = await checkFollowupAssignmentGate(gateCheck);
    if (refusal) return refusal;

    const commentTrackingKey = `pr-comment-processed:${owner}:${repo}:${prNumber}:${comment.id}`;
    const alreadyQueued = await redisClient.get(commentTrackingKey);
    if (alreadyQueued) {
        correlatedLogger.debug({ repository: repoFullName, pullRequestNumber: prNumber, commentId: comment.id, commentAuthor }, 'PR comment already queued/processed, skipping');
        return { status: 'ignored', reason: 'duplicate_delivery' };
    }

    const automatic = await considerAutomaticCiFollowup({
        config, rawComment, ciRequestOrigin: comment.ciRequestOrigin, context: { owner, repo, prNumber, eventType },
        branchName, prLabels, configuredBotUsernames, parsedCommand, triggerResult, correlatedLogger,
    });
    if (automatic.collected) return acceptedCommentDisposition(comment.id, false);
    const automaticCiReport = automatic.evidence;

    const existingJob = await checkExistingJob(prNumber, owner, repo);
    if (existingJob) {
        await storeCommentForBatch(comment, commentAuthor, { eventType, prNumber, owner, repo }, { ...config, correlationId, automaticCiReport });
        correlatedLogger.info({ pullRequestNumber: prNumber, repository: repoFullName, commentId: comment.id }, 'A job for this PR is already active or waiting, stored comment for batch processing');
        return acceptedCommentDisposition(comment.id, commentSeatConsumed(commentAuthor, authorType, configuredBotUsernames));
    }

    await enqueueNewCommentJob(comment, commentAuthor, { eventType, prNumber, owner, repo }, { payload, redisClient, prefetchedPRData: prData, PR_FOLLOWUP_TRIGGER_KEYWORDS: config.PR_FOLLOWUP_TRIGGER_KEYWORDS, MODEL_LABEL_PATTERN: config.MODEL_LABEL_PATTERN, correlationId, automaticCiReport });
    return acceptedCommentDisposition(comment.id, commentSeatConsumed(commentAuthor, authorType, configuredBotUsernames));
}

async function considerAutomaticCiFollowup(params: {
    config: CommentEventConfig;
    rawComment: PRComment;
    ciRequestOrigin?: PRComment['ciRequestOrigin'];
    context: CommentContext;
    branchName: string;
    prLabels: Label[];
    configuredBotUsernames: Set<string>;
    parsedCommand: ReturnType<typeof parseSlashCommand>;
    triggerResult: ReturnType<typeof checkCommentTrigger>;
    correlatedLogger: ReturnType<typeof logger.withCorrelation>;
}): Promise<{ evidence?: AutomaticCiReport; collected?: true }> {
    const { config, rawComment, context: { owner, repo, prNumber, eventType }, branchName, prLabels, configuredBotUsernames,
        parsedCommand, triggerResult, correlatedLogger } = params;
    const collect = config.collectAutomaticCiReport;
    if (!collect || params.ciRequestOrigin !== 'automatic' || eventType !== 'issue_comment'
        || parentScopeFromIssueBody(rawComment.body, { repoOwner: owner, repoName: repo, number: prNumber, commentId: rawComment.id, commentType: 'issue' })) return {};
    const evidence = classifyAutomaticCiReport({ owner, repo, prNumber }, rawComment, {
        eventType, hasExplicitCommand: Boolean(parsedCommand), hasExplicitModel: Boolean(triggerResult.extractedLlm),
    }, configuredBotUsernames);
    if (!evidence) return {};
    if (!await collect({ evidence, route: {
        repoOwner: owner, repoName: repo, pullRequestNumber: prNumber, branchName,
        llm: resolveLlm(null, prLabels, { modelLabelPattern: config.MODEL_LABEL_PATTERN ?? '^llm-(.+)$', prNumber, correlatedLogger }),
        reasoningLevel: parseReasoningLevelFromLabels(prLabels),
    } })) return { evidence };
    return { evidence, collected: true };
}

async function checkExistingJob(prNumber: number, owner: string, repo: string): Promise<boolean> {
    const existingJobs = await getExistingPRCommentJobs(prNumber, owner, repo);
    return existingJobs.length > 0;
}

async function getExistingPRCommentJobs(prNumber: number, owner: string, repo: string): Promise<Job<PRJobData>[]> {
    const queue = await getIssueQueue();
    const [activeJobs, waitingJobs, delayedJobs] = await Promise.all([
        queue.getActive(),
        queue.getWaiting(),
        queue.getDelayed(),
    ]);
    const existingJobs = [...activeJobs, ...waitingJobs, ...delayedJobs] as Job<PRJobData>[];
    return existingJobs.filter(job => job.name === 'processPullRequestComment' && job.data.pullRequestNumber === prNumber && job.data.repoOwner === owner && job.data.repoName === repo);
}

function shouldEnqueueIndependentManualTakeover(
    existingJobs: Job<PRJobData>[],
    manualTakeover: ManualCommandTakeover | null,
): boolean {
    if (manualTakeover === null) return false;
    const hasCurrentManualJob = existingJobs.some(job =>
        !job.data.ultrafixMeta
        && (job.data.commandMode === 'fix' || job.data.commandMode === 'review')
    );
    if (hasCurrentManualJob) return false;

    return manualTakeover.hadAutomaticWork || existingJobs.some(job =>
        job.data.ultrafixMeta != null
        && (job.data.ultrafixMeta.workEpoch ?? 0) < manualTakeover.workEpoch
    );
}

async function storeCommentForBatch(comment: BatchComment, commentAuthor: string, eventContext: CommentContext, config: StoreCommentConfig): Promise<void> {
    const { eventType, prNumber, owner, repo } = eventContext;
    const { redisClient, PR_FOLLOWUP_TRIGGER_KEYWORDS } = config;
    const pendingCommentsKey = getPendingPrCommentsKey(owner, repo, prNumber);
    const strippedCommentBody = PR_FOLLOWUP_TRIGGER_KEYWORDS.length > 0 ? stripKeywordsFromBody(comment.body, PR_FOLLOWUP_TRIGGER_KEYWORDS) : comment.body;
    const reviewComment = isReviewComment(comment, eventType);
    let pendingCommentBody = strippedCommentBody;

    if (reviewComment) {
        const codeContext = buildCodeContext(comment);
        if (codeContext.length > 0) pendingCommentBody = `${pendingCommentBody}\n\n--- Review Comment Context ---\n${codeContext.join('\n')}`;
    }

    const pendingComment: UnprocessedComment = {
        ...(comment.ciRequestOrigin ? { ciRequestOrigin: comment.ciRequestOrigin } : {}),
        id: comment.id,
        createdAt: comment.created_at,
        body: pendingCommentBody,
        ...(config.automaticCiReport ? { automaticCiReport: config.automaticCiReport } : { agentAdmissionParentProof: comment.body }),
        agentAdmissionParent: parentScopeFromIssueBody(comment.body, { repoOwner: owner, repoName: repo, number: prNumber, commentId: comment.id, commentType: reviewComment ? 'review' : 'issue' }),
        author: commentAuthor,
        type: reviewComment ? 'review' : 'issue',
        hasCodeContext: reviewComment && !!comment.diff_hunk,
        commandMeta: comment.commandMeta,
        commandMode: comment.commandMode,
        requestedModels: comment.requestedModels,
        commandInstructions: comment.commandInstructions,
        llmOverride: comment.llmOverride,
        ultrafixMeta: comment.ultrafixMeta,
    };
    config.onSubmissionAttempt?.();
    await redisClient.rpush(pendingCommentsKey, JSON.stringify(pendingComment));
    await redisClient.expire(pendingCommentsKey, 3600);
    // Stored is not yet accepted: make sure a job will claim the comment. A
    // failure here fails the delivery, so it is redelivered rather than lost.
    const pendingRetainedUntil = await pendingCommentsRetainedUntil(redisClient, pendingCommentsKey);
    await ensurePendingCommentDrain({ owner, repo, prNumber, pendingRetainedUntil }, logger.withCorrelation(config.correlationId ?? generateCorrelationId()));
}

async function getPRBranchAndLabels(eventType: CommentEventType, payload: IssueCommentEvent | PullRequestReviewCommentEvent, repoContext: RepoContext): Promise<PRBranchAndLabels> {
    if (eventType === 'issue_comment') {
        return getLivePRBranchAndLabels(repoContext);
    }
    const prPayload = payload as PullRequestReviewCommentEvent;
    return { branchName: prPayload.pull_request.head.ref, prLabels: prPayload.pull_request.labels || [] };
}

async function getLivePRBranchAndLabels(repoContext: RepoContext): Promise<PRBranchAndLabels> {
    const { owner, repo, prNumber } = repoContext;
    const octokit = await getAuthenticatedOctokit();
    // Retry up to ~1 minute: 3s + 6s + 12s + 20s + 20s = 61s total
    const { data: pr } = await withRetry(
        () => octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: prNumber }),
        { maxAttempts: 6, baseDelay: 3000, maxDelay: 20000, exponentialBase: 2 },
        `get_pr_details_${owner}_${repo}_${prNumber}`
    );
    return { branchName: pr.head.ref, prLabels: pr.labels || [] };
}

function prepareComment(comment: { ciRequestOrigin?: 'automatic' | 'explicit_api'; id: number; created_at: string; body: string; path?: string; line?: number | null; diff_hunk?: string; pull_request_review_id?: number }, commentAuthor: string, eventType: CommentEventType, keywords: string[]): { enhancedBody: string; unprocessedComment: UnprocessedComment; llmFromKeywords: string | null } {
    const llmFromKeywords = keywords.length > 0 ? extractLlmFromKeywords(comment.body, keywords) : null;
    let enhancedBody = keywords.length > 0 ? stripKeywordsFromBody(comment.body, keywords) : comment.body;

    if (isReviewComment(comment, eventType)) {
        const codeContext = buildCodeContext(comment);
        if (codeContext.length > 0) enhancedBody = `${enhancedBody}\n\n--- Review Comment Context ---\n${codeContext.join('\n')}`;
    }

    const commentType = isReviewComment(comment, eventType) ? 'review' as const : 'issue' as const;
    const unprocessedComment: UnprocessedComment = { ...(comment.ciRequestOrigin ? { ciRequestOrigin: comment.ciRequestOrigin } : {}), agentAdmissionParentProof: comment.body, id: comment.id, createdAt: comment.created_at, body: enhancedBody, author: commentAuthor, type: commentType, hasCodeContext: commentType === 'review' && !!comment.diff_hunk };
    return { enhancedBody, unprocessedComment, llmFromKeywords };
}

function resolveLlm(llmFromKeywords: string | null, prLabels: Label[], options: { modelLabelPattern: string; prNumber: number; correlatedLogger: ReturnType<typeof logger.withCorrelation>; commandMeta?: CommandMeta }): string | null {
    const { modelLabelPattern, prNumber, correlatedLogger, commandMeta } = options;
    let llm = llmFromKeywords;
    if (!llm && prLabels.length > 0) llm = extractLlmFromLabels(prLabels, modelLabelPattern, prNumber, correlatedLogger);

    if (commandMeta && (commandMeta.mode === 'switch' || commandMeta.mode === 'use') && commandMeta.models.length > 0) {
        const resolvedModel = resolveModelAlias(commandMeta.models[0]);
        correlatedLogger.info({ pullRequestNumber: prNumber, commandMode: commandMeta.mode, resolvedModel }, `Overriding LLM from /${commandMeta.mode} command`);
        llm = resolvedModel;
    }
    return llm;
}

/**
 * Build flattened job fields from structured CommandMeta for queue serialization.
 *
 * Note: downstream job processing (processPullRequestCommentJob) only branches
 * on 'review' and 'fix' modes. The 'switch' and 'use' modes fall through to the
 * default processing path; their model travels as `llmOverride`, which the job
 * prefers over the pull request's model label.
 */
function buildCommandJobFields(commandMeta: CommandMeta): CommandJobFields {
    const commandMode = commandMeta.mode === 'review'
        || commandMeta.mode === 'fix'
        || commandMeta.mode === 'validate'
        || commandMeta.mode === 'switch'
        || commandMeta.mode === 'use'
        || commandMeta.mode === 'ultrafix'
        || commandMeta.mode === 'preview'
        ? commandMeta.mode
        : 'default';

    const requestedModels = commandMeta.mode === 'review'
        ? commandMeta.models
        : commandMeta.mode === 'use' && commandMeta.models.length > 0
            ? [resolveModelAlias(commandMeta.models[0])]
            : undefined;

    return {
        commandMeta,
        commandMode,
        requestedModels,
        commandInstructions: 'instructions' in commandMeta ? commandMeta.instructions : undefined,
    };
}

function buildPendingCommandFields(commandMeta: CommandMeta): Pick<UnprocessedComment, 'commandMeta' | 'commandMode' | 'requestedModels' | 'commandInstructions' | 'llmOverride'> {
    return {
        ...buildCommandJobFields(commandMeta),
        llmOverride: (commandMeta.mode === 'switch' || commandMeta.mode === 'use') && commandMeta.models.length > 0
            ? resolveModelAlias(commandMeta.models[0])
            : undefined,
    };
}

/** Manual commands get a stable job ID derived from the comment so redeliveries dedupe. */
const MANUAL_COMMAND_MODES = new Set(['fix', 'review', 'validate']);
function isManualCommand(commandMeta: CommandMeta | undefined): boolean {
    return commandMeta !== undefined && MANUAL_COMMAND_MODES.has(commandMeta.mode);
}

// Refresh the exact claim, using the original command before instruction stripping.
function queuedCommentTrackingKey(context: CommentContext, options: EnqueueCommentOptions, comment: Pick<PRComment, 'id' | 'body' | 'updated_at'>): string {
    if (options.commandMeta || options.pluginCommand) {
        return commandClaimKey(context, context.eventType, options.payload.comment ?? comment, options.payload.action);
    }
    return `pr-comment-processed:${context.owner}:${context.repo}:${context.prNumber}:${comment.id}`;
}

function attachAutomaticCiReport(comment: UnprocessedComment, evidence?: AutomaticCiReport): void {
    if (!evidence) return;
    comment.automaticCiReport = evidence;
    delete comment.agentAdmissionParentProof;
}

function commentQueueJobId(eventContext: CommentContext, comment: Pick<PRComment, 'id' | 'body' | 'updated_at'>, options: EnqueueCommentOptions): string {
    const { eventType, prNumber, owner, repo } = eventContext;
    const { commandMeta, commentRevisionIdentity, pluginCommand } = options;
    const manualCommand = isManualCommand(commandMeta);
    const commentRevisionSlug = (commentRevisionIdentity ?? getCommentRevisionIdentity(comment, eventType)).replace(/[^a-zA-Z0-9_-]/g, '-');
    return options.jobId ?? (commandMeta?.mode === 'preview'
        ? `pr-preview-${owner.toLowerCase()}-${repo.toLowerCase()}-${prNumber}-${eventType}-${comment.id}-${commentRevisionSlug}`
        : pluginCommand
        ? pluginCommandCommentJobId({ owner, repo, prNumber }, comment, eventType, commentRevisionIdentity)
        : manualCommand
        ? `pr-comments-batch-${owner.toLowerCase()}-${repo.toLowerCase()}-${prNumber}-${comment.id}-${commentRevisionSlug}`
        : `pr-comments-batch-${owner}-${repo}-${prNumber}-${Date.now()}`);
}

async function beforeCommentSubmission(options: EnqueueCommentOptions, jobId: string): Promise<void> {
    await options.beforeSubmission?.();
    options.onSubmissionAttempt?.(jobId);
}

async function enqueueNewCommentJob(comment: { id: number; created_at: string; updated_at: string; body: string; path?: string; line?: number | null; diff_hunk?: string; pull_request_review_id?: number }, commentAuthor: string, eventContext: CommentContext, options: EnqueueCommentOptions): Promise<CommentDispatchOutcome> {
    const { eventType, prNumber, owner, repo } = eventContext;
    const { payload, redisClient, PR_FOLLOWUP_TRIGGER_KEYWORDS, correlationId, MODEL_LABEL_PATTERN = '^llm-(.+)$', commandMeta, prefetchedPRData, ultrafixMeta, pluginCommand } = options;
    const correlatedLogger = logger.withCorrelation(correlationId);

    const { unprocessedComment, llmFromKeywords } = prepareComment(comment, commentAuthor, eventType, PR_FOLLOWUP_TRIGGER_KEYWORDS);
    attachAutomaticCiReport(unprocessedComment, options.automaticCiReport);
    if (options.requiresProcessingLabel) unprocessedComment.requiresProcessingLabel = true;
    const { branchName, prLabels } = prefetchedPRData || await getPRBranchAndLabels(eventType, payload, { owner, repo, prNumber });
    const llm = resolveLlm(llmFromKeywords, prLabels, { modelLabelPattern: MODEL_LABEL_PATTERN, prNumber, correlatedLogger, commandMeta });
    // The /use or /switch model rides on the comment too, so a batch, handoff
    // restore or pending-comment drain that replays it keeps the chosen model.
    const captureOnly = commandMeta?.mode === 'preview';
    if (captureOnly) unprocessedComment.body = comment.body;
    const llmOverride = commandMeta ? buildPendingCommandFields(commandMeta).llmOverride : undefined;
    if (llmOverride) unprocessedComment.llmOverride = llmOverride;

    const jobData: CommentJobData = {
        ...(payload.sender?.id === undefined ? {} : { userId: String(payload.sender.id) }),
        pullRequestNumber: prNumber, comments: [unprocessedComment], repoOwner: owner, repoName: repo, branchName, llm, correlationId: generateCorrelationId(),
        ...(commandMeta ? {
            ...buildCommandJobFields(commandMeta),
            commandCommentId: comment.id,
            commandCommentCreatedAt: comment.created_at,
            commandCommentType: unprocessedComment.type,
        } : {}),
        ...(llmOverride ? { llmOverride } : {}),
        ...(ultrafixMeta ? { ultrafixMeta } : {}),
        ...(options.previewHeadSha ? { previewHeadSha: options.previewHeadSha, commandCommentUpdatedAt: comment.updated_at } : {}),
        ...options.startup,
        ...(pluginCommand ? { pluginCommand } : {}),
    };
    jobData.agentAdmissionParent = parentScopeFromCommentJob(jobData, jobData.comments);
    const jobId = commentQueueJobId(eventContext, comment, options);
    const commentTrackingKey = queuedCommentTrackingKey(eventContext, options, comment);

    try {
        const queue = await getIssueQueue();
        await beforeCommentSubmission(options, jobId);
        await queue.add(captureOnly ? 'processPullRequestPreview' : 'processPullRequestComment', jobData, {
            jobId,
            delay: COMMENT_BATCH_DELAY_MS,
            attempts: 3,
            backoff: { type: 'exponential', delay: 10000 },  // 10s, 20s, 40s
        });
    } catch (error) {
        const err = error as Error;
        if (err.message?.includes('Job already exists')) correlatedLogger.warn({ pullRequestNumber: prNumber }, 'PR comment job ID already exists; surfacing enqueue failure');
        else handleError(error, `Failed to add PR comment to queue`, { correlationId });
        throw error;
    }

    try {
        await redisClient.setex(commentTrackingKey, 86400, Date.now().toString());
    } catch (error) {
        // The queue insertion above is the durable handoff. Do not report it as
        // failed (or skip takeover invalidation) merely because refreshing the
        // comment-tracking TTL failed afterward.
        handleError(error, 'PR comment job was queued but its tracking TTL could not be refreshed', { correlationId });
    }
    correlatedLogger.info({ jobId, pullRequestNumber: prNumber, commentId: comment.id, commentType: unprocessedComment.type, delayMs: COMMENT_BATCH_DELAY_MS }, `Successfully added PR comment job with ${COMMENT_BATCH_DELAY_MS}ms delay`);
    return { state: 'queued', jobId };
}
