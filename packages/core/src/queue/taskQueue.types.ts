import type { AutomaticCiReport } from '../webhook/automaticCiFollowupEvidence.js';
import type { ManualDotMergeRoute } from '../config/manualDotMergeRoute.js';
// Task queue type definitions
import type { Job } from 'bullmq';
import type { IssueDispatchEnvelope } from './issueDispatchDelivery.js';
import type { ConversationStep, TokenUsage } from '../utils/llmMetrics.types.js';
import type { SubscriptionUsageMetrics } from '../utils/github/formatSubscriptionUsage.js';
import type { AgentRunComputeUsage } from '../agents/runtime/computeUsage.js';
import type { CommandMeta, UltrafixCommandMeta } from '../webhook/slashCommandParser.js';
import type { ReasoningLevel } from '@propr/shared';
import type { ResolvedRepositoryWorkflow } from '../workflow/repositoryWorkflow.js';
import type { DurablePlanPreparation } from '../services/taskPlanning/durablePlanPreparation.js';
import type { PluginCommandRun } from '../plugins/pluginCommands.js';

/** Retained only while the same job waits for repository capacity; cleared on admission. */
export interface RepositoryWorkflowDeferralData {
    /** Policy resolved before the first refusal; `null` when the base has no workflow file. */
    repositoryWorkflow?: ResolvedRepositoryWorkflow | null;
    /** Base branch the policy was resolved for (`null` when unknown), so a retargeted task reloads it. */
    repositoryWorkflowBaseBranch?: string | null;
    repositoryWorkflowDeferrals?: number;
    /** Epoch milliseconds of the next admission attempt, shared by the delayed job and the task timeline. */
    repositoryWorkflowRetryAt?: number;
}

/**
 * Retained only while the same job waits for its direct agent's per-agent
 * ceiling (`PROPR_AGENT_RUN_ALIAS_LIMITS`); cleared once the job proceeds.
 */
export interface AgentCapacityDeferralData {
    /** Separate from physical capacity; set only for a capped synthetic job awaiting a usage probe. */
    subscriptionUsageDeferrals?: number;
    subscriptionUsageRetryAt?: number;
    agentCapacityDeferrals?: number;
    /** Epoch milliseconds of the next capacity check, shared by the delayed job and the task timeline. */
    agentCapacityRetryAt?: number;
    /** When this wait began; orders the alias's waiters oldest first. */
    agentCapacityWaitingSince?: number;
    /** Direct agent aliases the job is waiting for. */
    agentCapacityAliases?: string[];
    /**
     * Synthetic members chosen by the capacity pre-check, reused after a deferral
     * so the job does not select (or advance the round-robin cursor) twice.
     */
    agentCapacitySelections?: Array<{ requestedAlias: string; requestedModel?: string; directAlias: string; memberId?: string; accountScope?: string }>;
}

/** Worker-owned checkpoint for a finished implementation whose remote branch is already pushed. */
export interface IssuePublicationCheckpoint {
    taskId: string;
    repository: string;
    issueNumber: number;
    triggeringLabel: string;
    prLabel: string;
    branch: string;
    baseBranch: string;
    defaultBranch?: string;
    commit: { commitHash: string; commitMessage: string };
    outcome: { success: boolean; summary: string | null; terminationReason?: import('../agents/types.js').AgentTerminationReason };
    request: { title: string; body: string; marker: string };
    retryAt: number;
    /** A GitHub-confirmed PR; once bound, never create a second PR. */
    pullRequestNumber?: number;
    /** Consecutive bound-receipt verification failures, persisted across workers. */
    boundVerificationFailures?: number;
    /** New unbound checkpoints are fenced before the first POST; a retry then permits lookup only. */
    unboundCreateRecovery?: 'initial_unbound' | 'retry_once' | 'lookup_only';
}

export interface IssueJobData extends RepositoryWorkflowDeferralData, AgentCapacityDeferralData {
    /** Resume publication only; never invoke an agent for this job. */
    issuePublication?: IssuePublicationCheckpoint;
    /** Same task waiting for repository capacity, rather than a failed execution retry. */
    repositoryWorkflowDeferred?: boolean;
    /** Stable GitHub user ID when a verified triggering recipient is known. */
    userId?: string;
    /** Who asked for the task when it was not a GitHub user: `plugin:<id>` for a task a plugin handler created. */
    requestedBy?: string;
    /** The plugin `prompt` command, run from an issue comment, this implementation task carries out. */
    pluginCommand?: PluginCommandRun;
    /**
     * The token of the issue's command intent this job carries `pluginCommand`
     * for. The dispatcher settles that intent before it starts the work, so a
     * settlement the intake could not record does not leave the consumed
     * command pending for a later label event, and drops the command when
     * ProPR reported it as not started after this job was queued with it.
     */
    pluginCommandIntent?: string;
    /** Authenticated user retrying failed submission-backed work; owns that retry instead of the submitter. */
    retryRequesterId?: string;
    /** Issue comment carrying a requested retry's instructions; posted by the app, so exempt from author filtering. */
    retryCommentId?: number;
    /** When the trigger write the requested retry's job confirms began; ties that evidence to that write only. */
    retryPublishedAt?: number;
    repoOwner: string;
    repoName: string;
    number: number;
    repository?: string;
    agentAlias?: string;       // Agent to use (e.g., 'claude', 'antigravity', 'codex')
    modelName?: string;
    correlationId?: string;
    triggeringLabel?: string;
    /** Deduplication only: never authorizes or restores a request. */
    legacyPollEventId?: string;
    /** Configured markers at ordinary legacy label intake, checked again before the first matrix. */
    legacyProcessingMarkers?: string[];
    /** First ordinary single-child delivery only. Recheck these markers before creating a task. */
    initialProcessingMarkers?: string[];
    /** Verified timeline application that authorized this durable label intent. */
    durableTriggerEventId?: string;
    /** Configured exclusions at reservation; a new marker must fence a delayed label parent. */
    durableTriggerExclusions?: string[];
    /** Mutations owned by an accepted durable parent, in desired order.
     * The trigger (if needed) belongs last. Do not copy to children. */
    durableLabels?: { add: string[]; remove?: string[] };
    durableRouteLabels?: string[];
    /** Frozen, worker-owned preparation; never perform it from intake. */
    durablePlanPreparation?: DurablePlanPreparation;
    durableFollowup?: { body: string; commentStarted?: boolean };
    baseBranch?: string;
    baseLabel?: string | null;
    modelLabel?: string | null;
    /** Per-issue reasoning level override from a level-* label. */
    reasoningLevel?: ReasoningLevel;
    isChildJob?: boolean;
    /**
     * The matrix dispatch that enqueued this child, shared by every model and base
     * of one request so a sibling's completion label does not skip the others.
     */
    dispatchId?: string;
    /** SQLite claim identifier; set by the durable worker, not by legacy queue payloads. */
    durableDispatchId?: string;
    /** Verified trigger written by a previously fenced explicit parent. */
    durableProjectedTriggerId?: string;
    /** Explicit plan start snapshots; null suppresses prior Redis overrides. */
    durablePlanBudgetUsd?: number | null;
    durableCostCapOverrideUsd?: number | null;
    /** The issue's label names when the dispatch first ran; its retries keep them. */
    dispatchIssueLabels?: string[];
    /**
     * True reconciles late updates at turn boundaries; false uses event intake.
     * A worker switched to polling also reconciles event jobs against their original boundary.
     */
    pollingOnly?: boolean;
    /** Original trigger-job timestamp, retained across child admission and retries. */
    issueUpdatesSince?: number;
    /** Original trigger-body snapshot; only separately authorized changes may extend it. */
    issueBodySnapshot?: { body: string | null };
    /** At least one other distinct (agent, model, base) child in this matrix. */
    hasDispatchSibling?: boolean;
    issuePayload?: Record<string, unknown>;
    repoPayload?: Record<string, unknown>;
    title?: string;
    subtitle?: string;
    issueNumber?: number;
    isRetryFromRateLimit?: boolean;  // Set when job is retried after rate limit
    /** Task this job replaces after an infrastructure-lost or transient provider failure. */
    replacesTaskId?: string;
    /** 1-based attempt number within the replacement lineage. */
    attemptNumber?: number;
    /** First task of the replacement lineage. */
    lineageRootTaskId?: string;
    /** Why this replacement attempt was dispatched. */
    replacementCause?: 'infra_lost' | 'provider_transient';
    /** Pushed work branch of the replaced attempt, continued instead of a fresh worktree. */
    replacementBranch?: string;
    /** Per-task spend cap override in USD; beats `.propr/workflow.yml` and the instance default. */
    maxCostUsd?: number;
    /** Task IDs of earlier attempts (replaced runs) whose spend counts toward this run's cap. */
    costBudgetTaskIds?: string[];
    /**
     * Verified admission parent scope (`goal:<nonce>`) from the issue body's
     * signed, resource-bound `propr-parent-execution` marker. The processor
     * validates the durable proof again; this scope alone grants no authority.
     * While that goal session runs, admission charges the task under it.
     */
    agentAdmissionParent?: string;
}

export type SystemAction = 'auto_resolve_merge_conflicts';

export interface AutoResolveContext {
    baseBranch: string;
    headBranch: string;
    headSha: string;
    baseSha: string;
    triggerSource: 'pull_request' | 'push' | 'auto_merge' | 'comment' | 'sweep';
}

export type AutomaticCiCooldownJob = {
    generation: string;
    role: 'primary' | 'fallback';
    primaryJobId: string;
    fallbackJobId: string;
    /** Exact authenticated PR head pinned by both registered queue jobs. */
    expectedHeadSha?: string;
    /** Original batch route; agent selection can update fields on the live job attempt. */
    route: { branchName: string; llm?: string | null; reasoningLevel?: ReasoningLevel };
};

export interface CommentJobData extends RepositoryWorkflowDeferralData, AgentCapacityDeferralData {
    /** Internal generation reference; automatic reports stay in a separate Redis ledger. */
    automaticCiCooldown?: AutomaticCiCooldownJob;
    /** Verified goal parent from the triggering comment; scope alone grants no authority. */
    agentAdmissionParent?: string;
    /** Stable GitHub user ID when a verified triggering recipient is known. */
    userId?: string;
    /** Per-task spend cap override in USD; beats `.propr/workflow.yml` and the instance default. */
    maxCostUsd?: number;
    /** Task IDs of earlier attempts (usage-limit retries) whose spend counts toward this run's cap. */
    costBudgetTaskIds?: string[];
    pullRequestNumber: number;
    commentId?: number;
    commentBody?: string;
    commentAuthor?: string;
    comments?: UnprocessedComment[];
    branchName?: string;
    repoOwner: string;
    repoName: string;
    llm?: string | null;
    correlationId: string;
    title?: string;
    subtitle?: string;
    systemAction?: SystemAction;
    autoResolveContext?: AutoResolveContext;
    /** Exact verified open PR head for a capture-only processPullRequestPreview job. */
    previewHeadSha?: string;
    /** Structured slash-command metadata (e.g. /review, /fix) */
    commandMeta?: CommandMeta;
    /** Flattened command mode for queue serialization; defaults to 'default' when absent */
    commandMode?: 'default' | 'review' | 'fix' | 'validate' | 'switch' | 'use' | 'ultrafix' | 'preview';
    /** Explicit model selections from /review or /use commands */
    requestedModels?: string[];
    /** Model chosen by /use or /switch for this run; it beats the pull request's model label. */
    llmOverride?: string | null;
    /**
     * Pending comments this job claimed but could not hand back to the pending
     * list; the next attempt claims them again before anything else.
     */
    claimedPendingComments?: UnprocessedComment[];
    /** Extra instructions from the slash command body */
    commandInstructions?: string;
    /** GitHub comment that established the queued command context. */
    commandCommentId?: number;
    /** Creation time of the GitHub comment that established the queued command context. */
    commandCommentCreatedAt?: string;
    /** Exact accepted GitHub revision timestamp, required for capture-only preview work. */
    commandCommentUpdatedAt?: string;
    /** GitHub resource type of the comment that established the queued command context. */
    commandCommentType?: 'review' | 'issue';
    /** Ultrafix-specific settings when commandMode is 'ultrafix' */
    ultrafixMeta?: UltrafixCommandMeta;
    /** The plugin `prompt` command this one-shot follow-up carries out; its instruction replaces the comment text. */
    pluginCommand?: PluginCommandRun;
    /** Initial step only: reselect after the jobs seen at intake settle under the PR lease. */
    ultrafixPredecessorIds?: string[];
    /** Only the first fix may implement explicit Ultrafix instructions as independent work. */
    ultrafixInstructionFix?: true;
    /** Ultrafix fix step: findings raised again after a decline, which this run may not decline again. */
    ultrafixMustImplementFindings?: Array<{ sourceCommentId: number; id: string }>;
    /** Reasoning level override resolved from PR or linked issue level-* labels. */
    reasoningLevel?: ReasoningLevel;
    /** Internal PR lease token for the most recent execution of this job. */
    prProcessingLockToken?: string;
    /** Times this job has waited in place for another job's PR processing lock; drives the backoff. */
    prLockWaitAttempts?: number;
    /** Times this job has waited in place behind a blocked predecessor follow-up handoff; drives the backoff. */
    predecessorWaitAttempts?: number;
    /** Legacy original task whose live container a recovery job must wait for. */
    containerCollisionTaskId?: string;
    /** Every preceding task whose live container a recovery job must wait for. */
    containerCollisionTaskIds?: string[];
    /** Consecutive unavailable remote liveness checks that deferred this follow-up. */
    remoteLivenessUnavailableAttempts?: number;
}

export interface UnprocessedComment {
    /** Compact authenticated source evidence; not execution authority. */
    automaticCiReport?: AutomaticCiReport;
    /** A verified live batch revision which normal validation must not replace after an edit. */
    automaticCiExact?: true;
    /** Handoff receipt only. Never return this live overlay to the generic pending queue. */
    automaticCiOverlay?: true;
    /** Scoped external prose requires a processing label at execution, including after handoff or batching. */
    requiresProcessingLabel?: true;
    /** Trusted per-comment provenance. Explicit API submissions can quote or reproduce a CI report. */
    ciRequestOrigin?: 'automatic' | 'explicit_api';
    /** Original body retaining the signed resource proof before trigger keywords are stripped. */
    agentAdmissionParentProof?: string;
    /** Verified parent hint; the selected comment body is validated again before admission. */
    agentAdmissionParent?: string;
    id: number;
    /** GitHub creation time used to order issue and review comments together. */
    createdAt?: string;
    body: string;
    body_html?: string;  // HTML with signed image URLs (from accept: application/vnd.github.full+json)
    author: string;
    type: 'review' | 'issue';
    hasCodeContext?: boolean;
    commandMeta?: CommandMeta;
    commandMode?: 'default' | 'review' | 'fix' | 'validate' | 'switch' | 'use' | 'ultrafix' | 'preview';
    /** Explicit model selections from /review or /use commands */
    requestedModels?: string[];
    commandInstructions?: string;
    llmOverride?: string | null;
    /** Ultrafix-specific settings when commandMode is 'ultrafix' */
    ultrafixMeta?: UltrafixCommandMeta;
    /**
     * SHA-256 of the GitHub comment body this run accepted, recorded when the
     * worker validates the comment. The completion comment binds it so a later
     * edit cannot inherit this run's completion evidence.
     */
    acceptedBodySha256?: string;
}

export interface TaskImportJobData extends AgentCapacityDeferralData {
    taskDescription: string;
    repository: string;
    correlationId: string;
    /** Stable GitHub user ID used for user-scoped views. */
    userId: string;
    user?: string;
}

/** One continuation of the same native provider goal task/session. */
export interface GoalJobData extends AgentCapacityDeferralData {
    goalId: string;
    taskId: string;
    repoOwner: string;
    repoName: string;
    generation: number;
    /** Opaque durable claim for this exact generation. */
    claimId: string;
    /** Exact initial native command or an ordinary same-session continuation. */
    input?: string;
    recovery?: boolean;
    /** Ordinary replies do not by themselves declare the provider-owned goal complete. */
    continuationKind?: 'run' | 'input';
}

export interface SystemTaskJobData {
    type: 'revert';
    repoName: string;
    prNumber: number;
    commitHash: string;
    targetCommentId: number;
    prBranch: string;
    owner: string;
    correlationId: string;
    /** Stable GitHub user ID used for user-scoped views and bound by authToken. */
    userId: string;
    requestingUser: string;
    authToken: string;
    authTimestamp: number;
    /** The PR head SHA at queue time — re-validated before force-push to prevent wiping newer commits */
    prHeadSha?: string;
    /** For fork PRs: the owner of the head (fork) repository where the force-push targets */
    headRepoOwner?: string;
    /** For fork PRs: the name of the head (fork) repository where the force-push targets */
    headRepoName?: string;
}

export interface IndexingJobData {
    repository: string;      // Full repo name (e.g., 'owner/repo')
    repoPath: string;        // Path to the cloned repository
    correlationId: string;
    priority?: 'high' | 'normal' | 'low';
    fullReindex?: boolean;   // Force full re-index even if summaries exist
    baseBranch?: string;     // Optional specific branch to index (defaults to repo default branch)
    ignoreCooldown?: boolean; // Manual/admin indexing override for summarization cooldowns
}

export interface MergeConflictJobData extends AgentCapacityDeferralData {
    /** Stable GitHub user ID for comment-triggered jobs; absent for system detection. */
    userId?: string;
    pullRequestNumber: number;
    repoOwner: string;
    repoName: string;
    headBranch: string;
    baseBranch: string;
    headSha: string;
    baseSha: string;
    triggerSource: 'pull_request' | 'push' | 'auto_merge' | 'comment' | 'sweep';
    /** The `/merge` comment that requested this run, so its task can be traced back to it. */
    commandCommentId?: number;
    /** Exact Dot account selected by a manual /merge on the labeled pull request. */
    manualDotRoute?: ManualDotMergeRoute;
    correlationId: string;
    systemGenerated: true;    // Distinguishes from user-authored follow-up comments
}

/** Agent run phase names; each maps to its own job name on the issue queue. */
export type AgentRunPhase = 'report' | 'action';

/** One phase of an agent run: `processAgentRun` (report) or `processAgentAction` (action). */
export interface AgentRunJobData extends AgentCapacityDeferralData {
    runId: string;
    definitionId: string;
    ownerId: string;
    phase: AgentRunPhase;
    correlationId: string;
    /** Action phase only: guidance the approver added, appended to the acting prompt. */
    operatorNote?: string;
    /**
     * Action phase only: the mutation count (null when unknown) this job's claimed
     * acting step still owes its run. Kept with the job when a delivery could not
     * store it, so the retry settles it although the grant that counted it is gone.
     */
    actingMutationsOwed?: { actingMutations: number | null };
}

export type JobData = IssueDispatchEnvelope | IssueJobData | CommentJobData | TaskImportJobData | GoalJobData | SystemTaskJobData | IndexingJobData | MergeConflictJobData | AgentRunJobData;

export interface ClaudeOutputResult {
    type?: string;
    subtype?: string;
    is_error?: boolean;
    result?: string;
    total_cost_usd?: number;
    cost_usd?: number;
    num_turns?: number;
    model?: string;
    conversation_id?: string;
}

export interface ClaudeResult {
    success: boolean;
    /** Identifies the agent execution for metrics; see `AgentExecutionResult.executionId`. */
    executionId?: string;
    sessionId?: string | null;
    conversationId?: string;
    executionTime?: number;
    model?: string;
    finalResult?: ClaudeOutputResult | null;
    conversationLog?: ConversationStep[];
    claudeCostUsd?: number;
    costUsd?: number;
    claudeNumTurns?: number;
    output?: {
        rawOutput?: string;
    };
    rawOutput?: string;
    error?: string;
    terminationReason?: 'timeout' | 'max_turns' | 'cost_cap' | 'stalled' | 'degenerate_output' | 'runtime_crash';
    tokenUsage?: TokenUsage;
    usageMetrics?: SubscriptionUsageMetrics | null;
    /** What the agent's sandbox consumed (wall time, CPU, memory, compute cost). */
    computeUsage?: AgentRunComputeUsage | null;
}

export interface JobResult {
    status: string;
    claudeResult?: ClaudeResult;
    correlationId?: string;
    [key: string]: unknown;
}

export interface AiMetrics {
    timestamp: number;
    cost: number;
    model: string;
    turns: number;
    executionTimeMs: number;
    issueNumber?: number;
    repo: string | null;
    status: 'success' | 'failed';
    correlationId?: string;
    error?: string;
    /** A failure BullMQ does not retry: the job's last attempt (`finishedOn` is set). */
    final?: boolean;
}

export interface WorkerCreateOptions {
    concurrency?: number;
    autorun?: boolean;
}

export interface ActivityLog {
    id: string;
    type: string;
    timestamp: string;
    repository: string | null;
    issueNumber?: number;
    description: string;
    status: 'success' | 'error' | 'info';
}

export interface MetricsUpdateOptions {
    duration: number;
    repoFullName: string | null;
}

export type ProcessorFunction<T = JobData, R = JobResult> = (job: Job<T>) => Promise<R>;
