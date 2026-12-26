import { parentExecutionMarker, parentScopeFromCommentJob, runWithAgentAdmissionParent, currentAgentAdmissionNesting } from '../packages/core/src/agents/agentRunNesting.js';
import { SyntheticPoolExhaustedError } from '../packages/core/src/services/syntheticRoutingTypes.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import RedisMock from 'ioredis-mock';
import { AgentRunSpecBuilder, agentRunNetwork } from '../packages/core/src/agents/runtime/agentRunSpec.js';
import { SpritesRuntime } from '../packages/core/src/agents/runtime/spritesRuntime.js';
import { WORKSPACE_TRANSPORT_RESULT_DIR, WORKSPACE_TRANSPORT_SCRIPT } from '../packages/core/src/git/workspaceTransportScript.js';
import { FakeSpriteOrganization } from './helpers/fakeSprites.js';
import { refineWorkflowPreviews, repositoryWorkflowPrompt, loadRepositoryWorkflow, WORKFLOW_MAX_BYTES, WORKFLOW_PATH, RepositoryWorkflowPolicyError } from '../packages/core/src/workflow/repositoryWorkflow.js';
import type { ResolvedRepositoryWorkflow } from '../packages/core/src/workflow/repositoryWorkflow.js';
import { executeWithRepositoryWorkflow } from '../packages/core/src/workflow/workflowExecution.js';
import { executeWithNetworkPolicy, networkEgressReportFromError } from '../packages/core/src/network/egressExecution.js';
import { resolveNetworkPolicy } from '../packages/core/src/network/networkPolicy.js';
import { forgetRepositoryWorkflowWaiter, releaseRepositoryWorkflowSlot, withRepositoryWorkflowSlot } from '../packages/core/src/workflow/workflowConcurrency.js';
import { beforeEach, mock, test } from 'node:test';
import { getPendingPrCommentsKey } from '../packages/core/src/utils/constants.js';
import type { CommentJobData } from '@propr/core';

let events: string[] = [];
let refuseCapacity = false;
let observedParents: Array<string | undefined> = [];
let onPredecessorGate: ((params: { commentsToProcess: Array<{ id: number }> }) => Promise<void>) | undefined;
const admissionTarget = { repoOwner: 'upstream', repoName: 'project', number: 42, commentId: 5 };
let refuseAgentCapacity = false;
// Other runs holding repository slots; admission and reconciliation compare caps against them.
let otherRuns = 0;
const reconciledLimits: Array<number | undefined> = [];
let nothingSelected = false;
let persistError: Error | undefined;
class RepositoryWorkflowCapacityError extends Error {}
let continuation: { source_pr: number; continuation_pr: number; branch_name: string; publication_bundle?: string; publication_completion?: string } | undefined;
let preparationError: Error | undefined;
let onLockAcquired: (() => void) | undefined;
let blockedLock: string | undefined;
let onReviewLease: ((isCurrent: () => Promise<boolean>) => Promise<void>) | undefined;
const currentLockTokens = new Map<string, string>();
let resolutionError: Error | undefined;
let handledStartingComment: unknown;
let handledTaskIds: string[] = [];
let onPrepare: (() => void) | undefined;
let onTaskStateRead: ((taskId: string) => void) | undefined;
let collisionTaskId: string | undefined;
let spriteRuntime: SpritesRuntime | undefined;
let launchSprite: (() => Promise<void>) | undefined;
let queueAddError: Error | undefined;
const log = { info() {}, warn: mock.fn((..._args: unknown[]) => {}), error() {}, debug() {} };
const queueReplacement = mock.fn(async (_name: string, _data: CommentJobData, _options: { delay: number }): Promise<{ id: string }> => {
    events.push('queue-replacement');
    if (queueAddError) throw queueAddError;
    const count = queueReplacement.mock.callCount();
    return { id: count === 0 ? 'replacement-task' : `replacement-task-${count + 1}` };
});
const taskStates = new Map<string, string>();
let resolvedWorkflow: ResolvedRepositoryWorkflow | undefined;
let policyLoads = 0;
let agentError: Error | undefined;
let agentResult: unknown;
let onAgentExitedCheckpoint: ((state: { followupHandoffOwnershipLost?: boolean }) => Promise<void>) | undefined;
let onUsageLimitCheckpoint: ((state: { followupHandoffOwnershipLost?: boolean }, stage: string) => Promise<void>) | undefined;
let onHandleJobError: ((context: { checkpointUsageLimitRetry?(stage: string): Promise<void> }) => Promise<void>) | undefined;
/** Stands in for the real ownership-loss error class of the mocked handoff integration. */
class OwnershipLostError extends Error {}
let postExecutionParams: { visualPreviewSettings?: unknown } | undefined;
const processingMetadata: Array<Record<string, unknown>> = [];
const cancellations: Array<Record<string, unknown>> = [];
const deferralHistory: Array<{ state: string; metadata: { reason?: string; historyMetadata?: Record<string, unknown> } }> = [];
const stateManager = {
    updateTaskStateIfCurrent: async (taskId: string, _expectation: unknown, state: string, metadata: { reason?: string; historyMetadata?: Record<string, unknown> }) => {
        deferralHistory.push({ state, metadata });
        events.push(`deferral-history:${taskId}:${state}`);
        return { state };
    },
    markTaskCancelled: async (taskId: string, _by: string, metadata: Record<string, unknown>) => { taskStates.set(taskId, 'cancelled'); cancellations.push(metadata); },
    updateTaskState: async (taskId: string, state: string, metadata?: { isRetry?: boolean; historyMetadata?: Record<string, unknown> }) => {
        if (state === 'processing') processingMetadata.push(metadata?.historyMetadata ?? {});
        taskStates.set(taskId, state);
        events.push(`state:${taskId}:${state}${metadata?.isRetry ? ':retry' : ''}`);
    },
    updateHistoryMetadata: async () => undefined,
    createTaskStateIfAbsent: async (taskId: string) => {
        events.push(`create-task:${taskId}`);
        if (!taskStates.has(taskId)) taskStates.set(taskId, 'pending');
    },
    getTaskState: async (taskId: string) => {
        const current = taskStates.has(taskId) ? { state: taskStates.get(taskId) } : null;
        onTaskStateRead?.(taskId);
        return current;
    },
};
let pullRequestState: { state?: string; merged?: boolean; base?: { ref: string } } = {};
const githubRoutes: string[] = [];
const octokit = {
    auth: async () => ({ token: 'fixture-token' }),
    request: async (route: string, params: Record<string, unknown>) => {
        githubRoutes.push(route);
        if (route.startsWith('POST')) {
            events.push(`comment:${params.issue_number}`);
            return { data: { id: 123, html_url: 'https://github.com/upstream/project/issues/42#issuecomment-123' } };
        }
        return { data: { head: { ref: 'fork-branch' }, base: { ref: 'main' }, labels: [{ name: 'propr' }], title: 'Contribution', body: '', user: { login: 'contributor' }, ...pullRequestState } };
    },
};
const noOp = async () => {};
// Pending PR comments live in this list; only the claim and restore scripts are emulated.
const pendingCommentLists = new Map<string, string[]>();
await mock.module('ioredis', { namedExports: { Redis: class {
    async get(key: string) { return currentLockTokens.get(key) ?? null; }
    async lrange(key: string) { return [...pendingCommentLists.get(key) ?? []]; }
    async del(key: string) { pendingCommentLists.delete(key); return 1; }
    async eval(script: string, _keys: number, key: string, _ttl?: string, ...comments: string[]) {
        const current = pendingCommentLists.get(key) ?? [];
        if (!script.includes('lpush')) { pendingCommentLists.delete(key); return current; }
        pendingCommentLists.set(key, [...comments, ...current]);
        return pendingCommentLists.get(key)!.length;
    }
} } });
// The spend cap is covered by its own suites; this one keeps the run uncapped.
await mock.module('../src/jobs/runCostCap.js', { namedExports: {
    withRunCostCap: async (_target: unknown, operation: (guard: unknown) => Promise<unknown>) => operation({ setWorkflowCap: async () => undefined }),
    applyWorkflowCostCap: async (workflow: unknown) => workflow,
    pullRequestRunCostCapTarget: () => ({}),
} });
await mock.module('@propr/core', { namedExports: {
    parentScopeFromCommentJob, runWithAgentAdmissionParent,
    preventWithdrawnJob: async () => null,
    getAuthenticatedOctokit: async () => octokit,
    getBotUsername: () => 'propr-dev[bot]',
    hashTaskAttemptToken: () => 'hash', logger: { ...log, withCorrelation: () => log },
    retryConfigs: { githubApi: {} }, withRetry: async (fn: () => unknown) => fn(),
    runWithExecutionAbortSignal: async (_signal: unknown, fn: () => unknown) => fn(),
    getStateManager: () => stateManager, TaskStates: { PROCESSING: 'processing', COMPLETED: 'completed', FAILED: 'failed', CANCELLED: 'cancelled' },
    ensureGitRepository: noOp, createLogFiles: noOp, UsageLimitError: class extends Error {},
    recordLLMMetrics: noOp, loadPrimaryProcessingLabels: async () => ['propr'],
    loadRepositoryVisualPreviewSettings: async () => ({ enabled: true, types: ['image'] }),
    refineWorkflowPreviews, repositoryWorkflowPrompt,
    loadRepositoryWorkflow, loadSettings: async () => ({}), WORKFLOW_MAX_BYTES, WORKFLOW_PATH, RepositoryWorkflowPolicyError,
    executeWithRepositoryWorkflow, withRepositoryWorkflowSlot, releaseRepositoryWorkflowSlot, forgetRepositoryWorkflowWaiter, RepositoryWorkflowCapacityError, RepositoryWorkflowLeaseLostError: class extends Error {},
    reconcileRepositoryWorkflowSlot: async (limit: number | undefined) => {
        reconciledLimits.push(limit);
        if (limit && otherRuns + 1 > limit) throw new RepositoryWorkflowCapacityError();
    },
    // Used by the real recovery and pending-comment helpers.
    inspectTaskContainerLivenessForTask: async (taskId: string) => {
        events.push('docker-exact');
        if (spriteRuntime) return { liveness: 'unavailable', container: null }; // docker is missing (ENOENT).
        return taskId === collisionTaskId
            ? { liveness: 'running', container: { id: 'earlier-container' } }
            : { liveness: 'not_found', container: null };
    },
    inspectLegacyDockerContainerLivenessForTask: async () => {
        events.push('docker-legacy');
        return spriteRuntime ? 'unavailable' : 'not_found';
    },
    issueQueue: { add: queueReplacement }, getPendingPrCommentsKey,
    // Open network: no egress proxy and no timeline event.
    executeWithNetworkPolicy, networkEgressReportFromError, resolveNetworkPolicy,
    loadInstanceNetworkPolicy: async () => ({ mode: 'open', enforced: false, allow: [], ignoreRepositoryAllow: false }),
    db: () => { throw new Error('no database in this test'); },
} });
// Real helpers for re-entry tests; the rest of the suite keeps their fakes.
const realProcessingLock = await import('../src/jobs/prProcessingLock.js');
const realRecovery = await import('../src/jobs/prCommentCollisionRecovery.js');
const realPending = await import('../src/jobs/prPendingComments.js');
let realReentryHelpers = false;
const combinedComments: unknown[][] = [];
const admissionAgent = { agentAlias: 'claude', model: 'model' };
// Deferral and timeline helpers are real; GitHub policy loading and admission are faked.
const workflowJobs = await import('../src/jobs/repositoryWorkflow.js');
const modules: Record<string, Record<string, unknown>> = {
    // The real agent-capacity helpers are covered by agentCapacityDeferral.test.ts; here only the follow-up's path.
    agentCapacityDeferral: {
        checkJobAgentCapacity: async (_job: unknown, requests: unknown) => {
            observedParents.push(currentAgentAdmissionNesting()?.parent);
            assert.deepEqual(requests, [admissionAgent]);
            if (refuseAgentCapacity) throw Object.assign(new Error('Waiting for agent capacity'), { name: 'AgentCapacityError', aliases: ['claude'] });
            return undefined;
        },
        admitAgentCapacity: async () => undefined,
        isAgentCapacityRefusal: (error: unknown) => (error as Error | null)?.name === 'AgentCapacityError',
        persistAgentCapacityDeferral: async (options: { job: { data: object; updateData(data: object): Promise<unknown> }; extraData?: object }) => {
            await options.job.updateData({ ...options.job.data, ...options.extraData, agentCapacityDeferrals: 1 });
            events.push('persist-agent-deferral');
        },
        runWithJobAgentCapacity: (_context: unknown, operation: () => Promise<unknown>) => operation(),
    },
    // Publication fixtures have no repository workflow policy unless a test resolves one.
    repositoryWorkflow: {
        ...workflowJobs,
        prepareRepositoryWorkflow: async () => { policyLoads++; return resolvedWorkflow; },
        withRepositoryWorkflowAdmission: async (options: { workflow?: ResolvedRepositoryWorkflow }, execute: () => Promise<unknown>) => {
            const limit = options.workflow?.maxParallelTasks;
            if (refuseCapacity || (limit && otherRuns >= limit)) throw new RepositoryWorkflowCapacityError();
            return execute();
        },
        deferRepositoryWorkflowJob: async (_job: unknown, execute: () => Promise<unknown>) => execute(),
        RepositoryWorkflowCapacityError,
    },
    prCommentJobHelpers: {
        validateAndFilterComments: async (comments: unknown) => comments,
        filterUnprocessedComments: (comments: unknown) => comments,
        fetchLinkedIssueContext: async () => ({ context: '' }), buildCommentHistory: () => '',
        updateTaskTitleForPR: noOp, resolvePrReasoningLevelOverride: () => undefined,
    },
    issueJobHelpers: { localizeContentImages: noOp },
    // The follow-up CI suspension is covered by test/followupCiSuspension.test.ts.
    followupCiSuspension: { suspendObsoleteValidationForImplementation: noOp, releaseFollowupCiSuspensionsForTask: noOp },

    prCommentJobUtils: {
        buildCombinedComment: (comments: unknown[]) => { combinedComments.push(comments); return { combinedCommentBody: 'Implement', commentAuthors: ['contributor'] }; },
        extractModelFromLabels: () => 'model', fetchAllComments: async () => [], buildPrompt: () => '',
        handleJobError: async (_error: Error, _job: unknown, context: { startingWorkComment: unknown; taskId: string; checkpointUsageLimitRetry?(stage: string): Promise<void> }) => {
            await onHandleJobError?.(context);
            handledStartingComment = context.startingWorkComment;
            handledTaskIds.push(context.taskId);
            await stateManager.updateTaskState(context.taskId, 'failed');
        },
        cleanupJob: async (options: { skipPendingCommentFollowup?: boolean; worktreeInfo?: unknown; releaseLock: () => Promise<boolean> }) => {
            events.push(options.skipPendingCommentFollowup ? 'cleanup-capacity' : 'cleanup');
            if (options.worktreeInfo) events.push('cleanup-worktree');
            await options.releaseLock();
        }, toClaudeResult: noOp, buildStartingWorkCommentBody: () => 'Starting work',
    },
    prPendingComments: {
        restorePendingComments: async (...args: Parameters<typeof realPending.restorePendingComments>) => { events.push('restore'); if (realReentryHelpers) await realPending.restorePendingComments(...args); },
        pickUpPendingCommentsWithClaim: async (...args: Parameters<typeof realPending.pickUpPendingCommentsWithClaim>) => realReentryHelpers
            ? realPending.pickUpPendingCommentsWithClaim(...args) : { commentsToProcess: args[0], pickedUpComments: [] },
        applyPendingCommentCommandContext: (...args: Parameters<typeof realPending.applyPendingCommentCommandContext>) => { if (realReentryHelpers) realPending.applyPendingCommentCommandContext(...args); },
    },
    prCommentReviewJob: {
        executeReviewProcessing: async (params: { context: { pullRequestNumber: number }; isCurrentPRLease: () => Promise<boolean> }) => {
            observedParents.push(currentAgentAdmissionNesting()?.parent);
            events.push(`review:${params.context.pullRequestNumber}`);
            await onReviewLease?.(params.isCurrentPRLease);
            return { status: 'complete' };
        },
    },
    reviewFollowupRequests: { scopeDecisionsSectionForFix: () => '' },
    // Scope exclusions read the database; covered by test/reviewScopeExclusions.test.ts.
    reviewScopeExclusions: { scopeExclusionsSectionForFix: async () => '' },
    prCommentAgentUtils: {
        generateSummaryTitle: noOp, resolvePRCommentModelName: async () => 'model',
        resolvePRCommentAdmissionAgent: async () => admissionAgent,
        resolvePRCommentRuntime: async () => spriteRuntime ?? { kind: 'docker' },
        resolveAndExecuteAgent: async () => {
            observedParents.push(currentAgentAdmissionNesting()?.parent);
            events.push('agent');
            await launchSprite?.();
            if (agentError) throw agentError;
            return agentResult;
        },
    },
    reviewCommentFormatter: { isReviewComment: () => false },
    reviewFindingSelector: {
        hasAuthorizedFixFeedback: () => !nothingSelected, selectedReviewFeedbackIds: () => ({ findingIds: [], suggestionIds: [] }),
        prepareFixReviewFeedback: async () => ({ isFixMode: nothingSelected, selectedReviewComments: [], resolution: { unresolved: {}, malformedIds: [] } }),
    },
    // Escalation policy is exercised separately; publication keeps the resolved execution unchanged.
    ultrafixEscalation: {
        resolveUltrafixFixExecution: async ({ model, effort }: { model: string | null | undefined; effort?: string }) => ({ model, effort }),
    },
    ultrafixOrchestrationService: { retainOriginalScope: noOp, stopLoop: async () => { events.push('stop'); } },
    ultrafixJobHelpers: { handleUltrafixContinuation: noOp, markSelectedUltrafixFindings: noOp, restorePendingCommentsIfUltrafixJobSuperseded: async () => false },
    // Ultrafix startup selection is covered by test/ultrafixInstructionFix.test.ts.
    ultrafixStartup: { waitingForUltrafixPredecessor: async () => false, reselectUltrafixStartup: async () => true },
    ultrafixReviewExecutionGate: {
        shouldDeferUltrafixReview: async () => { events.push('check-gate'); return null; },
        ultrafixReviewDeferralUpdate: () => ({ reason: 'deferred', historyMetadata: {} }),
    },
    prCommentNoAuthorizedFindings: { handleNoAuthorizedFindings: async () => { events.push('no-authorized-findings'); } },
    prCompletionComment: { noChangeAnalysisSummary: () => '' },
    prCommentPostExecution: { handlePostExecution: async (params: typeof postExecutionParams) => { postExecutionParams = params; throw new Error('post-execution stopped by test'); } },
    prTaskTitleHelpers: Object.fromEntries(['buildDeterministicPrTaskSubtitle', 'buildPrTaskTitle', 'buildPrTaskTitleContext', 'buildPrTaskTitleContextHistoryMetadata', 'getPrTaskWorkflowLabel', 'resolvePrTaskWorkflow'].map(name => [name, noOp])),
    prProcessingLock: {
        acquirePRProcessingLock: async (_redis: unknown, key: string) => { events.push(key); if (key === blockedLock) return false; onLockAcquired?.(); return true; },
        acquireCurrentPRProcessingLock: async (_redis: unknown, { lockKey, lockToken, onContended }: { lockKey: string; lockToken: string; onContended: (key: string) => void }, resolveLockKey: () => Promise<string>) => {
            for (;;) {
                events.push(lockKey);
                if (lockKey === blockedLock) { onContended(lockKey); return null; }
                currentLockTokens.set(lockKey, lockToken);
                onLockAcquired?.();
                let resolved: string;
                try {
                    resolved = await resolveLockKey();
                } catch (error) {
                    events.push(`release:${lockKey}`);
                    currentLockTokens.delete(lockKey);
                    throw error;
                }
                if (resolved === lockKey) return lockKey;
                events.push(`release:${lockKey}`);
                currentLockTokens.delete(lockKey);
                lockKey = resolved;
            }
        },
        adoptPRProcessingLock: async () => 'adopted',
        isCurrentPRProcessingLock: realProcessingLock.isCurrentPRProcessingLock,
        persistPRProcessingLockToken: async () => 'token',
        releasePRProcessingLock: async (_redis: unknown, key: string, token: string) => {
            events.push(`release:${key}`);
            return currentLockTokens.get(key) === token && currentLockTokens.delete(key);
        },
        startPRProcessingLockHeartbeat: () => async () => { events.push('stop-heartbeat'); },
    },
    // Durable handoff recovery is covered by test/followupHandoffRecovery.test.ts.
    prCommentHandoffIntegration: {
        recordExecutionHandoff: noOp, markExecutionHandoffContainer: noOp,
        markExecutionHandoffAgentExited: async (state: { followupHandoffOwnershipLost?: boolean }) => { await onAgentExitedCheckpoint?.(state); },
        markExecutionHandoffCommitted: noOp, markExecutionHandoffPushed: noOp, markExecutionHandoffCommentPublished: noOp,
        markExecutionHandoffCleanupPending: noOp, retireExecutionHandoffAfterCleanup: noOp,
        gatePredecessorHandoff: async (params: { commentsToProcess: Array<{ id: number }> }) => { await onPredecessorGate?.(params); return undefined; },
        checkpointExecutionHandoffUsageLimitRetry: async (state: { followupHandoffOwnershipLost?: boolean }, stage: string) => { await onUsageLimitCheckpoint?.(state, stage); },
        FollowupHandoffOwnershipLostError: OwnershipLostError,
        settleExecutionHandoffAfterError: async () => { events.push('settle-handoff'); },
        // Mirrors of the real helpers (covered by test/followupHandoffCancelledClaims.test.ts).
        stopAfterHandoffOwnershipLoss: () => ({ status: 'skipped', reason: 'followup_handoff_ownership_lost' }),
        writerOwnedWorktree: (state: { followupHandoffOwnershipLost?: boolean; worktreeInfo?: unknown }) => state.followupHandoffOwnershipLost ? undefined : state.worktreeInfo,
    },
    // Closed pull request holds are covered by test/followupHandoffReviewBlockers.test.ts.
    closedPullRequestHandoffs: { readPullRequestClosure: async () => null },
    prCommentCollisionRecovery: {
        createPRCommentTaskStateIfMissing: async (params: Parameters<typeof realRecovery.createPRCommentTaskStateIfMissing>[0]) => { if (realReentryHelpers) await realRecovery.createPRCommentTaskStateIfMissing(params); },
        evaluatePRCommentPreExecutionRecovery: async (params: Parameters<typeof realRecovery.evaluatePRCommentPreExecutionRecovery>[0]) => realReentryHelpers ? realRecovery.evaluatePRCommentPreExecutionRecovery(params) : {},
        handlePRCommentLockContention: async () => ({ status: 'deferred' }),
    },
    prPublication: { PullRequestPublication: class {
        status = '';
        continuation: typeof continuation;
        get pendingCompletion() { return this.continuation?.publication_completion ? JSON.parse(this.continuation.publication_completion) : undefined; }
        async reconcilePublication() { events.push('reconcile'); }
        async announce() {}
        async prepare(_name: string, options?: { beforePublish?: () => Promise<void> }) {
            events.push('prepare'); onPrepare?.();
            if (preparationError) throw preparationError;
            // The real prepare() runs the guard after worktree creation, right before the checkpoint push.
            await options?.beforePublish?.();
            events.push('publish');
            return { localRepoPath: '/repo', worktreeInfo: { worktreePath: '/worktree', branchName: 'continuation' } };
        }
    } },
    prContinuation: {
        savePublicationCheckpoint: async (record: NonNullable<typeof continuation>, bundle: string | null, completion?: string | null) => {
            events.push(`checkpoint:${bundle}:${completion}`);
            record.publication_bundle = bundle ?? undefined;
            if (completion !== undefined) record.publication_completion = completion ?? undefined;
        },
        findPRContinuation: async () => { if (resolutionError) throw resolutionError; return continuation; },
        continuationStatus: () => 'Continue at https://github.com/upstream/project/pull/100',
    },
};
for (const [name, namedExports] of Object.entries(modules)) {
    await mock.module(`../src/jobs/${name}.js`, { namedExports });
}
// Any assignment attempt, wherever it came from, is recorded here.
const autoAssignmentCalls: unknown[] = [];
await mock.module('../src/github/prAutoAssignment.js', { namedExports: {
    autoAssignImplementationPullRequest: async (options: unknown) => { autoAssignmentCalls.push(options); return { status: 'assigned', reason: 'test' }; },
    recordAutoAssignmentEvent: noOp,
} });
const { processPullRequestCommentJob } = await import('../src/jobs/processPullRequestCommentJob.js');
const job = (commandMode = 'default', pullRequestNumber = 42) => ({
    id: 'task-1', updateData: async (data: { comments: unknown[] }) => { events.push('persist-comments'); if (persistError) throw persistError; assert.ok(data.comments.length); },
    data: { repoOwner: 'upstream', repoName: 'project', pullRequestNumber, commandMode, correlationId: 'correlation', commentId: 5, commentBody: 'Implement', commentAuthor: 'contributor' },
});
beforeEach(() => {
    observedParents = [];
    onPredecessorGate = undefined;
    process.env.SYSTEM_TASK_SECRET = 'pr-publication-parent-regression-root';
    refuseCapacity = false; refuseAgentCapacity = false; otherRuns = 0; reconciledLimits.length = 0; nothingSelected = false; persistError = undefined; resolvedWorkflow = undefined; policyLoads = 0; processingMetadata.length = 0; agentError = undefined; agentResult = undefined; postExecutionParams = undefined; onAgentExitedCheckpoint = undefined; onUsageLimitCheckpoint = undefined; onHandleJobError = undefined;
    onLockAcquired = undefined; blockedLock = undefined; onReviewLease = undefined; currentLockTokens.clear(); resolutionError = undefined; taskStates.clear();
    cancellations.length = 0; deferralHistory.length = 0;
    events = []; continuation = undefined; preparationError = undefined; handledStartingComment = undefined;
    handledTaskIds = []; onPrepare = undefined; onTaskStateRead = undefined; pullRequestState = {};
    collisionTaskId = undefined; queueAddError = undefined;
    queueReplacement.mock.resetCalls(); log.warn.mock.resetCalls();
    spriteRuntime = undefined; launchSprite = undefined;
    realReentryHelpers = false; pendingCommentLists.clear(); combinedComments.length = 0;
    githubRoutes.length = 0; autoAssignmentCalls.length = 0;
});

for (const [pullRequest, reason] of [[{ state: 'closed', merged: true }, 'pull_request_merged'], [{ state: 'closed', merged: false }, 'cancelled_pr_closed']] as const) {
    test(`a follow-up ends with ${reason} before any work`, async () => {
        pullRequestState = pullRequest;
        const result = await processPullRequestCommentJob(job('fix') as never);
        assert.deepEqual({ status: result.status, reason: result.reason }, { status: pullRequest.merged ? 'skipped' : 'cancelled', reason });
        if (!pullRequest.merged) assert.deepEqual(cancellations, [{
            reason: 'Cancelled because the pull request was closed without merging.', terminalReason: 'cancelled_pr_closed',
        }]);
        // No starting comment, no worktree for the deleted head branch, no agent.
        assert.ok(!events.includes('comment:42'));
        assert.ok(!events.includes('prepare'));
        assert.ok(!events.includes('agent'));
    });
}

for (const error of ['Preflight network error', 'Continuation creation failed']) {
    test(`${error} leaves a starting comment available to the error handler`, async () => {
        preparationError = new Error(error);
        await assert.rejects(processPullRequestCommentJob(job() as never), new RegExp(error));
        assert.ok(events.indexOf('comment:42') < events.indexOf('prepare'));
        assert.deepEqual(handledStartingComment, { data: { id: 123, html_url: 'https://github.com/upstream/project/issues/42#issuecomment-123' } });
        assert.ok(!events.includes('agent'));
    });
}

const savedStartingComment = { data: { id: 777, html_url: 'https://github.com/upstream/project/pull/42#issuecomment-777' } };
const pendingCompletion = () => {
    continuation = {
        source_pr: 42, continuation_pr: 100, branch_name: 'continuation', publication_bundle: 'bundle',
        publication_completion: JSON.stringify({ taskId: 'task-1', authorsText: '@contributor', unprocessedComments: [{ id: 5 }], startingWorkComment: savedStartingComment, jobData: {} }),
    };
    taskStates.set('task-1', 'failed');
};
for (const retryTaskId of ['task-1', 'replacement-task']) {
    test(`recovery preparation failure reaches the saved originating comment on retry ${retryTaskId}`, async () => {
        pendingCompletion();
        preparationError = new Error('Continuation creation failed');
        await assert.rejects(processPullRequestCommentJob({ ...job(), id: retryTaskId } as never), /Continuation creation failed/);
        assert.deepEqual(handledStartingComment, savedStartingComment);
        assert.ok(!events.includes('comment:42'));
        assert.ok(events.indexOf('state:task-1:processing:retry') < events.indexOf('reconcile'));
        assert.ok(events.indexOf('reconcile') < events.indexOf('prepare'));
        assert.ok(!events.includes('agent'));
        // Both the originating task and the triggering task end the attempt final.
        assert.deepEqual(handledTaskIds, [retryTaskId]);
        assert.equal(taskStates.get('task-1'), 'failed');
        assert.equal(taskStates.get(retryTaskId), 'failed');
        assert.equal(events.filter(event => event === 'state:task-1:failed').length, 1);
        if (retryTaskId !== 'task-1') assert.ok(events.indexOf('state:task-1:failed') < events.indexOf(`state:${retryTaskId}:failed`));
    });
}

test('recovery failure leaves an originating task cancelled during recovery untouched', async () => {
    pendingCompletion();
    onPrepare = () => { taskStates.set('task-1', 'cancelled'); };
    preparationError = new Error('Continuation creation failed');
    await assert.rejects(processPullRequestCommentJob({ ...job(), id: 'replacement-task' } as never), /Continuation creation failed/);
    assert.equal(taskStates.get('task-1'), 'cancelled');
    assert.ok(!events.includes('state:task-1:failed'));
    assert.deepEqual(handledTaskIds, ['replacement-task']);
});

// A /fix request on the original ends deterministically after recovery, which shows the
// replacement request continued as a fresh one instead of inheriting the retired checkpoint.
test('cancellation after the initial checkpoint read retires the checkpoint before preparation', async () => {
    pendingCompletion();
    let reads = 0;
    onTaskStateRead = taskId => { if (taskId === 'task-1' && ++reads === 1) taskStates.set('task-1', 'cancelled'); };
    const result = await processPullRequestCommentJob({ ...job('fix'), id: 'replacement-task' } as never);
    assert.equal(result.reason, 'review_moved_to_continuation');
    assert.ok(events.includes('checkpoint:null:null'));
    assert.equal(continuation?.publication_bundle, undefined);
    assert.equal(continuation?.publication_completion, undefined);
    assert.ok(!events.includes('reconcile'));
    assert.ok(!events.includes('prepare'));
    assert.ok(!events.includes('state:task-1:processing:retry'));
    assert.ok(!events.includes('state:task-1:failed'));
    assert.equal(taskStates.get('task-1'), 'cancelled');
    assert.deepEqual(handledTaskIds, []);
});

test('cancellation during preparation stops the recovery push and retires the checkpoint', async () => {
    pendingCompletion();
    onPrepare = () => { taskStates.set('task-1', 'cancelled'); };
    const result = await processPullRequestCommentJob({ ...job('fix'), id: 'replacement-task' } as never);
    assert.equal(result.reason, 'review_moved_to_continuation');
    assert.ok(events.indexOf('prepare') < events.indexOf('checkpoint:null:null'));
    assert.ok(!events.includes('publish'));
    assert.equal(continuation?.publication_bundle, undefined);
    assert.equal(continuation?.publication_completion, undefined);
    assert.ok(!events.includes('state:task-1:failed'));
    assert.equal(taskStates.get('task-1'), 'cancelled');
    assert.deepEqual(handledTaskIds, []);
});

for (const mode of ['review', 'fix']) {
    test(`${mode} on the original shares the source lock and stops before agent execution`, async () => {
        continuation = { source_pr: 42, continuation_pr: 100, branch_name: 'continuation' };
        const result = await processPullRequestCommentJob(job(mode) as never);
        assert.equal(result.reason, 'review_moved_to_continuation');
        assert.ok(events.includes('lock:pr:upstream:project:42'));
        assert.ok(events.includes('stop'));
        assert.ok(events.includes('comment:42'));
        assert.ok(!events.includes('review:42'));
        assert.ok(!events.includes('agent'));
        assert.ok(!events.includes('check-gate'));
    });
}

test('the review receives a live lock check and loses it after the lock is replaced', async () => {
    let checked = false;
    onReviewLease = async isCurrent => {
        assert.equal(await isCurrent(), true);
        assert.equal(currentLockTokens.size, 1);
        for (const key of currentLockTokens.keys()) currentLockTokens.set(key, 'successor-token');
        assert.equal(await isCurrent(), false);
        checked = true;
    };
    const result = await processPullRequestCommentJob(job('review') as never);
    assert.equal(result.status, 'complete');
    assert.equal(checked, true);
    assert.deepEqual([...currentLockTokens.values()], ['successor-token'], 'cleanup must not release a successor’s lock');
});

test('review on the continuation keeps its own PR context and exact-head check gate', async () => {
    continuation = { source_pr: 42, continuation_pr: 100, branch_name: 'continuation' };
    await processPullRequestCommentJob(job('review', 100) as never);
    assert.ok(events.includes('lock:pr:upstream:project:42'));
    assert.ok(events.includes('check-gate'));
    assert.ok(events.includes('review:100'));
    assert.ok(!events.includes('stop'));
});

for (const contended of [false, true]) {
    test(`mapping resolved after acquisition reacquires the source lock before processing (contention: ${contended})`, async () => {
        onLockAcquired = () => { continuation = { source_pr: 42, continuation_pr: 100, branch_name: 'continuation' }; };
        if (contended) blockedLock = 'lock:pr:upstream:project:42';
        const result = await processPullRequestCommentJob(job('review', 100) as never);
        assert.deepEqual(events.slice(0, 3), ['lock:pr:upstream:project:100', 'release:lock:pr:upstream:project:100', 'lock:pr:upstream:project:42']);
        assert.equal(result.status, contended ? 'deferred' : 'complete');
        assert.equal(events.includes('review:100'), !contended);
        assert.ok(!events.includes('agent'));
    });
}

test('failed mapping revalidation releases the acquired lock without processing', async () => {
    onLockAcquired = () => { resolutionError = new Error('Mapping lookup failed'); };
    await assert.rejects(processPullRequestCommentJob(job('review', 100) as never), /Mapping lookup failed/);
    assert.deepEqual(events, ['lock:pr:upstream:project:100', 'release:lock:pr:upstream:project:100']);
});

for (const scheduleFails of [false, true]) {
    test(`batch follow-up releases its lease on collision recovery (schedule failure: ${scheduleFails})`, async () => {
        realReentryHelpers = true;
        const batch = job();
        const pendingKey = getPendingPrCommentsKey('upstream', 'project', 42);
        const comment = { id: 5, body: 'Implement', author: 'contributor', type: 'issue' };
        pendingCommentLists.set(pendingKey, [JSON.stringify(comment)]);
        collisionTaskId = batch.id;
        if (scheduleFails) queueAddError = new Error('Queue unavailable');

        const attempt = processPullRequestCommentJob({
            ...batch, name: 'processPullRequestComment', data: { ...batch.data, comments: [] },
        } as never);
        if (scheduleFails) await assert.rejects(attempt, /Queue unavailable/);
        else assert.deepEqual(await attempt, {
            status: 'rescheduled', reason: 'agent_container_already_running', replacementTaskId: 'replacement-task',
        });

        assert.deepEqual(pendingCommentLists.get(pendingKey), [JSON.stringify(comment)]);
        assert.ok(events.indexOf('lock:pr:upstream:project:42') < events.indexOf('queue-replacement'));
        assert.ok(events.indexOf('queue-replacement') < events.indexOf('release:lock:pr:upstream:project:42'));
        assert.ok(!events.includes('agent'));
    });
}

for (const session of ['absent', 'live', 'unavailable'] as const) {
    test(`a Sprites PR comment job without Docker handles ${session} execution evidence`, async t => {
        realReentryHelpers = true;
        const dataDir = await mkdtemp(path.join(tmpdir(), 'pr-comment-sprites-'));
        const provider = new FakeSpriteOrganization();
        const redis = new RedisMock();
        const runtime = spriteRuntime = new SpritesRuntime(provider, {
            DATA_DIR: dataDir, PROPR_SPRITES_TOKEN: 'fixture-sprites-token',
        }, redis, async () => []);
        t.after(async () => {
            await runtime.close();
            redis.disconnect();
            await rm(dataDir, { recursive: true, force: true });
        });
        const spec = new AgentRunSpecBuilder({
            name: 'follow-up', agentType: 'claude', image: 'test', stdin: false, user: '0:0', network: agentRunNetwork('bridge'),
            workspace: {
                hostPath: '/unused', containerPath: '/home/node/workspace', readOnly: false, mode: 'clone',
                clone: { remote: 'unused', baseRef: 'base', baseCommit: '0123', branch: 'test',
                    resultDir: WORKSPACE_TRANSPORT_RESULT_DIR, script: WORKSPACE_TRANSPORT_SCRIPT },
            },
        }).command('claude', '--version').build();
        const attempt = job();

        if (session === 'absent') {
            launchSprite = async () => {
                const run = runtime.start(spec, { taskId: attempt.id });
                try { assert.equal((await run.wait()).exitCode, 0); }
                finally { await run.release?.(); }
            };
            agentError = new Error('agent finished in test');
            await assert.rejects(processPullRequestCommentJob(attempt as never), /agent finished in test/);
            assert.equal(provider.created[0].launches.length, 1);
            assert.ok(!events.includes('queue-replacement'));
        } else {
            const launched = Promise.withResolvers<void>();
            provider.setup = sprite => { sprite.hold = true; void sprite.launched.promise.then(launched.resolve); };
            const previous = runtime.start(spec, { taskId: attempt.id });
            try {
                await Promise.race([launched.promise, previous.wait()]);
                assert.equal(await runtime.inspectTaskLiveness('unrelated-task'), 'not_found');
                const sprite = provider.created[0];
                if (session === 'unavailable') {
                    t.mock.method(sprite, 'listSessions', async () => { throw new Error('Sprites API unavailable'); });
                    let retry = { ...attempt, name: 'processPullRequestComment', data: attempt.data as CommentJobData };
                    for (let count = 1; count <= 3; count++) {
                        const result = await processPullRequestCommentJob(retry as never);
                        assert.equal(result.status, 'rescheduled');
                        assert.equal(result.reason, 'agent_container_already_running');
                        assert.ok(typeof result.replacementTaskId === 'string' && result.replacementTaskId);
                        const [, data, options] = queueReplacement.mock.calls[count - 1].arguments;
                        assert.equal(options.delay, 60_000);
                        assert.equal(data.remoteLivenessUnavailableAttempts, count);
                        assert.ok(!events.includes('agent'));
                        retry = { ...retry, id: result.replacementTaskId, data };
                    }
                    agentError = new Error('agent finished in test');
                    await assert.rejects(processPullRequestCommentJob(retry as never), /agent finished in test/);
                    assert.ok(events.includes('agent'));
                    assert.equal(queueReplacement.mock.callCount(), 3);
                    assert.ok(log.warn.mock.calls.some(call => String(call.arguments[1]).includes('unavailable after three deferrals')));
                } else {
                    const sessions = await sprite.listSessions();
                    t.mock.method(sprite, 'listSessions', async () => sessions.map(item => ({ ...item, isActive: false })));
                    assert.deepEqual(await processPullRequestCommentJob(attempt as never), {
                        status: 'rescheduled', reason: 'agent_container_already_running', replacementTaskId: 'replacement-task',
                    });
                    assert.ok(!events.includes('agent'));
                }
            } finally {
                await previous.stop();
                await previous.release?.();
            }
        }
        assert.ok(!events.includes('docker-exact'));
        assert.ok(!events.includes('docker-legacy'));
    });
}

for (const persistenceFails of [false, true]) {
    test(`PR capacity refusal preserves claims before releasing its lock (persist failure: ${persistenceFails})`, async () => {
        refuseCapacity = true;
        if (persistenceFails) persistError = new Error('Queue data update failed');
        await assert.rejects(processPullRequestCommentJob(job() as never), persistenceFails ? /Queue data update failed/ : RepositoryWorkflowCapacityError);
        assert.ok(!events.includes('comment:42'));
        assert.ok(!events.includes('prepare'));
        assert.ok(!events.includes('agent'));
        assert.ok(events.includes('cleanup-capacity'), 'cleanup must not enqueue duplicate pending-comment jobs');
        // A refusal is scheduling, not failure; a refusal that could not be persisted ends this attempt visibly.
        assert.deepEqual(handledTaskIds, persistenceFails ? ['task-1'] : []);
        if (persistenceFails) assert.ok(events.indexOf('restore') < events.indexOf('state:task-1:failed'));
        assert.ok(events.indexOf('persist-comments') < events.indexOf('stop-heartbeat'));
        assert.equal(events.includes('restore'), persistenceFails);
        if (persistenceFails) assert.ok(events.indexOf('restore') < events.indexOf('stop-heartbeat'));
        assert.ok(events.indexOf('stop-heartbeat') < events.indexOf('release:lock:pr:upstream:project:42'));
    });
}


test('a follow-up whose agent is at its ceiling defers before the starting comment and worktree, keeping its comments and releasing the lock', async () => {
    refuseAgentCapacity = true;
    await assert.rejects(processPullRequestCommentJob(job() as never), (error: unknown) => (error as Error).name === 'AgentCapacityError');
    for (const work of ['comment:42', 'prepare', 'agent']) assert.ok(!events.includes(work), `no ${work}`);
    assert.ok(events.includes('cleanup-capacity'), 'cleanup must not enqueue duplicate pending-comment jobs');
    assert.deepEqual(handledTaskIds, [], 'a capacity wait is not a failure');
    assert.ok(events.indexOf('persist-comments') < events.indexOf('stop-heartbeat'), 'the claimed comments stay with the delayed job');
    assert.ok(events.indexOf('persist-agent-deferral') < events.indexOf('stop-heartbeat'));
    assert.ok(events.indexOf('stop-heartbeat') < events.indexOf('release:lock:pr:upstream:project:42'), 'no PR lock is held while it waits');
});

test('a persisted PR capacity refusal explains the wait on the task timeline without changing state', async () => {
    refuseCapacity = true;
    taskStates.set('task-1', 'pending');
    const waiting = job();
    waiting.updateData = async (data: Record<string, unknown>) => { events.push('persist-comments'); waiting.data = JSON.parse(JSON.stringify(data)); };
    await assert.rejects(processPullRequestCommentJob(waiting as never), RepositoryWorkflowCapacityError);
    assert.equal(deferralHistory.length, 1);
    assert.equal(deferralHistory[0].state, 'pending', 'the wait keeps the current state');
    assert.match(deferralHistory[0].metadata.reason!, /Waiting for repository workflow capacity/);
    const retryAt = (waiting.data as { repositoryWorkflowRetryAt?: number }).repositoryWorkflowRetryAt!;
    assert.deepEqual(deferralHistory[0].metadata.historyMetadata, { repositoryWorkflowDeferrals: 1, repositoryWorkflowRetryAt: new Date(retryAt).toISOString() });
    assert.ok(events.indexOf('persist-comments') < events.indexOf('deferral-history:task-1:pending'), 'the timeline never announces an unpersisted wait');
    assert.equal(taskStates.get('task-1'), 'pending');
});

test('a fix request with nothing selected is skipped before repository admission', async () => {
    refuseCapacity = true;
    nothingSelected = true;
    const result = await processPullRequestCommentJob(job('fix') as never) as { status: string; reason?: string };
    assert.deepEqual([result.status, result.reason], ['skipped', 'no_authorized_review_findings']);
    assert.ok(events.includes('no-authorized-findings'));
    assert.ok(!events.includes('cleanup-capacity'), 'no capacity was requested, so nothing is deferred');
    assert.ok(!events.includes('agent'));
});

test('capacity deferral cleans a worktree retained by publication recovery before releasing the PR lock', async () => {
    refuseCapacity = true;
    continuation = { source_pr: 42, continuation_pr: 100, branch_name: 'continuation', publication_bundle: 'legacy-bundle' };
    await assert.rejects(processPullRequestCommentJob(job('default', 100) as never), RepositoryWorkflowCapacityError);
    assert.ok(events.includes('prepare'), 'recovery prepared a worktree before admission');
    assert.ok(events.includes('cleanup-worktree'));
    assert.ok(events.indexOf('persist-comments') < events.indexOf('cleanup-worktree'));
    assert.ok(events.indexOf('cleanup-worktree') < events.indexOf('release:lock:pr:upstream:project:42'));
    assert.ok(!events.includes('agent'));
});

test('PR follow-ups record the workflow revision on PROCESSING and reuse it across capacity refusals', async () => {
    resolvedWorkflow = { revision: 'base-sha', baseBranch: 'main', fileRevision: 'blob-sha', config: {}, timeoutMs: 1000, maxParallelTasks: 1 };
    const waiting = job();
    const persisted: Array<Record<string, unknown>> = [];
    waiting.updateData = async (data: Record<string, unknown>) => { persisted.push(data); waiting.data = JSON.parse(JSON.stringify(data)); };
    refuseCapacity = true;
    for (let refusal = 0; refusal < 3; refusal++) await assert.rejects(processPullRequestCommentJob(waiting as never), RepositoryWorkflowCapacityError);
    assert.equal(policyLoads, 1, 'policy is fetched once across refusals');
    assert.equal((waiting.data as { repositoryWorkflowDeferrals?: number }).repositoryWorkflowDeferrals, 3);
    // The base branch advanced while the follow-up waited.
    resolvedWorkflow = { revision: 'advanced-sha', baseBranch: 'main', fileRevision: 'blob-2', config: {}, timeoutMs: 1000, maxParallelTasks: 1 };
    refuseCapacity = false;
    // Stop at the agent: the timeline and deferral state are settled before it starts.
    agentError = new Error('agent stopped by test');
    await assert.rejects(processPullRequestCommentJob(waiting as never), /agent stopped by test/);
    assert.ok(events.includes('agent'));
    assert.equal(policyLoads, 2, 'admission after a wait reads the current base policy once');
    assert.deepEqual(processingMetadata.at(-1)?.repositoryWorkflow, {
        path: '.propr/workflow.yml', baseBranch: 'main', revision: 'advanced-sha', fileRevision: 'blob-2', maxParallelTasks: 1, timeoutMs: 1000,
    });
    assert.equal((waiting.data as { repositoryWorkflow?: unknown }).repositoryWorkflow, undefined, 'ordinary retries reload base branch policy');
    assert.equal((waiting.data as { repositoryWorkflowDeferrals?: unknown }).repositoryWorkflowDeferrals, undefined);
});

test('a cap lowered while a follow-up waited is enforced after admission, and it defers with the refreshed policy', async () => {
    resolvedWorkflow = { revision: 'base-sha', baseBranch: 'main', fileRevision: 'blob-sha', config: {}, timeoutMs: 1000, maxParallelTasks: 3 };
    const waiting = job();
    waiting.updateData = async (data: Record<string, unknown>) => { events.push('persist-comments'); waiting.data = JSON.parse(JSON.stringify(data)); };
    otherRuns = 3;
    await assert.rejects(processPullRequestCommentJob(waiting as never), RepositoryWorkflowCapacityError);
    assert.deepEqual(reconciledLimits, [], 'a policy read by this attempt already governed its admission');
    // A maintainer lowers the cap to one; one of the three runs finishes.
    resolvedWorkflow = { revision: 'lowered-sha', baseBranch: 'main', fileRevision: 'blob-2', config: {}, timeoutMs: 1000, maxParallelTasks: 1 };
    otherRuns = 2;
    events = [];
    await assert.rejects(processPullRequestCommentJob(waiting as never), RepositoryWorkflowCapacityError,
        'the saved cap of three admits, the refreshed cap of one does not');
    assert.deepEqual(reconciledLimits, [1], 'admission is reconciled with the refreshed cap');
    assert.ok(!events.includes('agent'));
    assert.ok(!events.includes('comment:42'), 'no starting comment for a run that does not start');
    assert.equal(processingMetadata.length, 0);
    assert.ok(events.includes('cleanup-capacity'));
    const saved = waiting.data as { repositoryWorkflow?: ResolvedRepositoryWorkflow; repositoryWorkflowDeferrals?: number };
    assert.equal(saved.repositoryWorkflow?.maxParallelTasks, 1, 'the deferral saves the refreshed policy');
    assert.equal(saved.repositoryWorkflow?.revision, 'lowered-sha');
    assert.equal(saved.repositoryWorkflowDeferrals, 1);
    // The refreshed snapshot now governs admission itself.
    otherRuns = 1; reconciledLimits.length = 0;
    await assert.rejects(processPullRequestCommentJob(waiting as never), RepositoryWorkflowCapacityError);
    assert.deepEqual(reconciledLimits, [], 'the refreshed cap refuses before admission');
    otherRuns = 0;
    agentError = new Error('agent stopped by test');
    await assert.rejects(processPullRequestCommentJob(waiting as never), /agent stopped by test/);
    assert.deepEqual(reconciledLimits, [1]);
    assert.ok(events.includes('agent'));
});

test('a deferred single-comment follow-up resumes with its picked-up comments under the real recovery helpers', async () => {
    realReentryHelpers = true;
    const pendingKey = getPendingPrCommentsKey('upstream', 'project', 42);
    pendingCommentLists.set(pendingKey, [JSON.stringify({ id: 7, body: 'Also cover the empty case', author: 'reviewer', type: 'issue' })]);
    const waiting = job();
    waiting.updateData = async (data: Record<string, unknown>) => { events.push('persist-comments'); waiting.data = JSON.parse(JSON.stringify(data)); };
    refuseCapacity = true;
    await assert.rejects(processPullRequestCommentJob(waiting as never), RepositoryWorkflowCapacityError);
    assert.deepEqual((waiting.data as { comments?: Array<{ id: number }> }).comments?.map(comment => comment.id), [5, 7],
        'the original comment and the claimed pending comment are stored with the deferral');
    assert.equal(pendingCommentLists.has(pendingKey), false, 'the claim stays with the deferred job');
    assert.ok(!events.includes('restore'));
    assert.equal(taskStates.get('task-1'), 'pending');

    // Re-entry finds the task state left by the refused attempt.
    events = [];
    refuseCapacity = false;
    agentError = new Error('agent stopped by test');
    await assert.rejects(processPullRequestCommentJob(waiting as never), /agent stopped by test/);
    assert.ok(events.includes('agent'), 'the deferred attempt is neither a crashed nor a duplicate attempt');
    assert.ok(!events.includes('create-task:task-1'), 'the existing task state is kept');
    assert.ok(!events.includes('restore'));
    assert.deepEqual((combinedComments.at(-1) as Array<{ id: number }>).map(comment => comment.id), [5, 7], 'the picked-up comment reaches the agent prompt');
});

test('a follow-up refused on a base without a workflow loads the new base policy after the PR is retargeted', async () => {
    const waiting = job();
    waiting.updateData = async (data: Record<string, unknown>) => { waiting.data = JSON.parse(JSON.stringify(data)); };
    refuseCapacity = true;
    for (let refusal = 0; refusal < 2; refusal++) await assert.rejects(processPullRequestCommentJob(waiting as never), RepositoryWorkflowCapacityError);
    assert.equal(policyLoads, 1, 'the absent policy is reused while the base branch is unchanged');
    assert.equal((waiting.data as { repositoryWorkflow?: unknown }).repositoryWorkflow, null);
    assert.equal((waiting.data as { repositoryWorkflowBaseBranch?: unknown }).repositoryWorkflowBaseBranch, 'main');
    // A maintainer retargets the PR to a branch that has a workflow while the job is delayed.
    pullRequestState = { base: { ref: 'release' } };
    resolvedWorkflow = { revision: 'release-sha', baseBranch: 'release', fileRevision: 'blob-sha', config: {}, timeoutMs: 1000, maxParallelTasks: 2 };
    refuseCapacity = false;
    agentError = new Error('agent stopped by test');
    await assert.rejects(processPullRequestCommentJob(waiting as never), /agent stopped by test/);
    assert.equal(policyLoads, 2, 'the retargeted base branch policy is loaded');
    assert.equal((processingMetadata.at(-1)?.repositoryWorkflow as { baseBranch?: string } | undefined)?.baseBranch, 'release');
    assert.equal((waiting.data as { repositoryWorkflowBaseBranch?: unknown }).repositoryWorkflowBaseBranch, undefined);
});

test('PR follow-up publication receives the preview settings restricted by the run workflow', async () => {
    resolvedWorkflow = { revision: 'base-sha', baseBranch: 'main', fileRevision: 'blob-sha', config: { previews: { types: [] } }, timeoutMs: 1000, maxParallelTasks: 1 };
    agentResult = { claudeResult: { success: true }, agentType: 'agent' };
    await assert.rejects(processPullRequestCommentJob(job() as never), /post-execution stopped by test/);
    assert.deepEqual(postExecutionParams?.visualPreviewSettings, { enabled: false, types: [], requestableTypes: [], instructions: undefined });
});

test('legacy abort-only PR jobs return the canonical user cancellation reason', async () => {
    preparationError = new Error('Execution aborted by user');
    const result = await processPullRequestCommentJob(job() as never);
    assert.deepEqual({ status: result.status, reason: result.reason }, { status: 'cancelled', reason: 'cancelled_by_user' });
    const { completedJobTransition } = await import('../src/taskReconciliationTransitions.js');
    const { formatTaskTerminalReason } = await import('@propr/shared');
    assert.equal(completedJobTransition(result).metadata.terminalReason, 'cancelled_by_user');
    assert.notEqual(formatTaskTerminalReason(result.reason as 'cancelled_by_user'), 'The task ended.');
});

// Assignment follows work completing, never work starting: the starting-work
// comment and the switch to processing reach the agent without assigning.
test('resumed follow-up work performs no assignment and no review request before it completes', async () => {
    agentResult = { claudeResult: { success: true }, agentType: 'agent' };
    await assert.rejects(processPullRequestCommentJob(job() as never), /post-execution stopped by test/);
    assert.ok(events.includes('comment:42'), 'the starting-work comment was posted');
    assert.ok(events.includes('state:task-1:processing'));
    assert.ok(events.includes('agent'));
    assert.deepEqual(autoAssignmentCalls, []);
    assert.deepEqual(githubRoutes.filter(route => /\/assignees$|\/requested_reviewers$/.test(route)), []);
});

// Review 6230272784 F33: a writer whose handoff a recovery adopted stops at
// the checkpoint that detected it; the successor owns everything after.
test('a detected handoff ownership loss publishes no failure, settles nothing and leaves the retained worktree alone', async () => {
    agentResult = { claudeResult: { success: true }, agentType: 'agent' };
    onAgentExitedCheckpoint = async state => {
        // As the real checkpoint does when the row's owner token changed.
        state.followupHandoffOwnershipLost = true;
        throw new Error('Follow-up publication handoff ownership was lost (handoff_record_changed); stopping before further publication');
    };
    const result = await processPullRequestCommentJob(job() as never);
    assert.deepEqual({ status: result.status, reason: result.reason }, { status: 'skipped', reason: 'followup_handoff_ownership_lost' });
    assert.ok(events.includes('agent'));
    assert.deepEqual(handledTaskIds, [], 'the generic error handler never PATCHes the starting comment or fails the task');
    assert.equal(handledStartingComment, undefined);
    assert.ok(!events.includes('settle-handoff'), "the successor's handoff obligation is not settled by this writer");
    assert.deepEqual(githubRoutes.filter(route => route.startsWith('PATCH')), []);
    assert.notEqual(taskStates.get('task-1'), 'failed');
    assert.ok(events.includes('cleanup'), 'the lease is still released');
    assert.ok(!events.includes('cleanup-worktree'), "the successor's retained worktree is not detached");
});

// Review 6230432423 F35: a takeover discovered by the usage-limit retry's
// confirmation, inside the error handler, stops the delay comment and the
// error settlement exactly as a loss discovered before the handler does.
test('ownership loss observed while confirming the usage-limit retry stops publication and settlement', async () => {
    agentError = Object.assign(new Error('Claude usage limit reached'), { name: 'UsageLimitError' });
    onHandleJobError = async context => {
        // As the real handler: the retry is scheduled, then confirmed, then announced.
        await context.checkpointUsageLimitRetry?.('scheduled');
        events.push('delay-comment');
    };
    onUsageLimitCheckpoint = async (state, stage) => {
        if (stage !== 'scheduled') return;
        // As the real checkpoint does when a recovery installed its own owner token.
        state.followupHandoffOwnershipLost = true;
        throw new OwnershipLostError('Follow-up publication handoff ownership was lost (handoff_record_changed); stopping before further publication');
    };
    const result = await processPullRequestCommentJob(job() as never);
    assert.deepEqual({ status: result.status, reason: result.reason }, { status: 'skipped', reason: 'followup_handoff_ownership_lost' });
    assert.ok(!events.includes('delay-comment'), 'no delay comment is posted by the obsolete writer');
    assert.ok(!events.includes('settle-handoff'), "the successor's handoff obligation is not settled by this writer");
    assert.notEqual(taskStates.get('task-1'), 'failed');
    assert.ok(events.includes('cleanup'), 'the lease is still released');
    assert.ok(!events.includes('cleanup-worktree'), "the successor's retained worktree is not detached");
});

// The outer job must agree with the real handler's structured decision: a
// mixed pool throws its normal failure, while a quota-only delay is a requeue.
for (const allQuota of [false, true]) {
    test(`PR worker reports ${allQuota ? 'requeued' : 'failed'} after synthetic pool exhaustion`, async () => {
        agentError = new SyntheticPoolExhaustedError('pool', 'smart', 'fixture-call', [
            { memberId: 'first', directAgentAlias: 'primary', model: 'gpt-5-mini', eligible: false, reason: "attempt failed: You've hit your usage limit", usageLimit: { provider: 'codex' } },
            { memberId: 'second', directAgentAlias: 'fallback', model: 'claude-opus-4-6', eligible: false,
                reason: allQuota ? 'attempt failed: Claude usage limit reached' : 'attempt failed: OAuth session expired',
                ...(allQuota ? { usageLimit: { provider: 'claude' as const } } : {}) },
        ]);
        if (allQuota) {
            const result = await processPullRequestCommentJob(job() as never);
            assert.equal(result.status, 'requeued');
            assert.equal(result.reason, 'usage_limit');
        } else await assert.rejects(processPullRequestCommentJob(job() as never), /OAuth session expired/);
        assert.deepEqual(handledTaskIds, ['task-1']);
        assert.ok(events.includes('cleanup'));
    });
}

for (const mode of ['review', 'fix']) {
    test(`goal ${mode} executes and checks capacity under its explicit parent`, async () => {
        const request = job(mode);
        request.data.commentBody = `/${mode}\n${parentExecutionMarker('a'.repeat(40), admissionTarget)}`;
        if (mode === 'fix') {
            agentResult = { claudeResult: { success: true }, agentType: 'agent' };
            await assert.rejects(processPullRequestCommentJob(request as never), /post-execution stopped by test/);
        } else await processPullRequestCommentJob(request as never);
        assert.ok(observedParents.length > 0);
        assert.ok(observedParents.every(parent => parent === `goal:${'a'.repeat(40)}`));
        assert.equal(currentAgentAdmissionNesting(), undefined, 'context does not leak to unrelated jobs');
    });
}

for (const marked of [true, false]) {
    test(`pending review command resolves its own parent after pickup (marked: ${marked})`, async () => {
        realReentryHelpers = true;
        const request = job('review');
        request.data.commentBody = `/review\n${parentExecutionMarker('a'.repeat(40), admissionTarget)}`;
        const pendingKey = getPendingPrCommentsKey('upstream', 'project', 42);
        pendingCommentLists.set(pendingKey, [JSON.stringify({
            id: 7, body: marked ? `/review\n${parentExecutionMarker('b'.repeat(40), { ...admissionTarget, commentId: 7 })}` : '/review',
            author: 'reviewer', type: 'issue', commandMode: 'review',
        })]);
        await processPullRequestCommentJob(request as never);
        assert.deepEqual(observedParents, [marked ? `goal:${'b'.repeat(40)}` : undefined]);
    });
}

for (const mode of ['review', 'fix']) {
    test(`a removed parent command cannot exempt surviving ${mode} work after the awaited predecessor gate`, async () => {
        realReentryHelpers = true;
        const request = job(mode);
        request.data.commentBody = `/${mode}\n${parentExecutionMarker('a'.repeat(40), admissionTarget)}`;
        const pendingKey = getPendingPrCommentsKey('upstream', 'project', 42);
        pendingCommentLists.set(pendingKey, [JSON.stringify({ id: 7, body: 'Unrelated work', author: 'reviewer', type: 'issue' })]);
        onPredecessorGate = async ({ commentsToProcess }) => {
            await Promise.resolve();
            const removed = commentsToProcess.findIndex(comment => comment.id === 5);
            assert.notEqual(removed, -1);
            commentsToProcess.splice(removed, 1);
        };
        if (mode === 'fix') {
            agentResult = { claudeResult: { success: true }, agentType: 'agent' };
            await assert.rejects(processPullRequestCommentJob(request as never), /post-execution stopped by test/);
        } else await processPullRequestCommentJob(request as never);
        assert.ok(observedParents.length > 0);
        assert.ok(observedParents.every(parent => parent === undefined));
    });
}
