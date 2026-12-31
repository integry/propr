import { DEFAULT_SYSTEM_ULTRAFIX_REASON, optionalUltrafixRoles, ultrafixRoleOptions, ultrafixRoleArgs, type UltrafixRoles } from '@propr/shared';
import type { Logger } from 'pino';
import {
    getEpicExecutionQueue,
    getBotUsername,
    getFollowupKeywords,
    findIssueSubmission,
    findPlanIssueByRepoAndNumber,
    gateAutoMergeArming,
    generateCompletionComment,
    getAuthenticatedOctokit,
    linkPRToPlanIssue,
    processCommentEvent,
    db,
    type CommentEventConfig,
    type ClaudeCodeResponse,
    type DeliveryDisposition,
    type IssueJobData,
    type SubmissionPayload,
} from '@propr/core';
import { enableAutoMerge } from '../github/autoMergeOperations.js';
import { isAutoMergeDisabledForRepository, suggestEnablingAutoMerge } from '../github/autoMergeAvailability.js';
import type { PostProcessingResult } from './issueJobHelpers.js';
import { redisClient } from './issueJob/config.js';
import { resolveImplementationPrUltrafixTrigger } from './implementationPrUltrafix.js';
import { completeNoChangeIssue } from './noChangeCompletion.js';
import { isUltrafixValidationMode, isUnfinishedRun, UNFINISHED_NO_CHANGE_HEADLINE, type UltrafixValidationMode } from '@propr/shared';

type Octokit = {
    request: <T = unknown>(endpoint: string, options: Record<string, unknown>) => Promise<T>;
};

const ULTRAFIX_GOAL_MIN = 1;
const ULTRAFIX_GOAL_MAX = 10;
const ULTRAFIX_MAX_CYCLES_MIN = 1;

function sanitizeUltrafixGoal(value: number | null | undefined): number | null {
    return Number.isInteger(value) && (value as number) >= ULTRAFIX_GOAL_MIN && (value as number) <= ULTRAFIX_GOAL_MAX
        ? (value as number)
        : null;
}

function sanitizeUltrafixMaxCycles(value: number | null | undefined): number | null {
    return Number.isInteger(value) && (value as number) >= ULTRAFIX_MAX_CYCLES_MIN
        ? (value as number)
        : null;
}

function parseDraftContextConfig(contextConfig: unknown): Record<string, unknown> | null {
    if (!contextConfig) return null;
    if (typeof contextConfig !== 'string') {
        return typeof contextConfig === 'object' && !Array.isArray(contextConfig)
            ? contextConfig as Record<string, unknown>
            : null;
    }
    try {
        const parsed = JSON.parse(contextConfig) as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : null;
    } catch {
        return null;
    }
}

async function resolveEffectiveUltrafixSettings(planIssue: {
    draft_id: string;
    issue_number: number;
    run_ultrafix: number | boolean | null;
    ultrafix_goal: number | null;
    ultrafix_max_cycles: number | null;
}): Promise<UltrafixRoles & { runUltrafix: boolean; goal: number | null; maxCycles: number | null; validation: UltrafixValidationMode | null }> {
    const issueRunUltrafix = planIssue.run_ultrafix === true || planIssue.run_ultrafix === 1
        ? true
        : planIssue.run_ultrafix === false || planIssue.run_ultrafix === 0
            ? false
            : null;

    const draft = await db('task_drafts')
        .where({ draft_id: planIssue.draft_id })
        .select('context_config')
        .first();
    const contextConfig = parseDraftContextConfig(draft?.context_config);
    // The validation mode is a plan execution setting with no per-issue override.
    const validation = isUltrafixValidationMode(contextConfig?.ultrafixValidation) ? contextConfig.ultrafixValidation : null;

    if (issueRunUltrafix !== null) {
        return {
            ...ultrafixRoleOptions(contextConfig),
            runUltrafix: issueRunUltrafix,
            goal: issueRunUltrafix ? sanitizeUltrafixGoal(planIssue.ultrafix_goal) : null,
            maxCycles: issueRunUltrafix ? sanitizeUltrafixMaxCycles(planIssue.ultrafix_max_cycles) : null,
            validation,
        };
    }

    const plannerRunUltrafix = contextConfig?.runUltrafix === true;

    return {
        validation,
        ...ultrafixRoleOptions(contextConfig),
        runUltrafix: plannerRunUltrafix,
        goal: plannerRunUltrafix ? sanitizeUltrafixGoal((contextConfig?.ultrafixGoal as number | null | undefined) ?? null) : null,
        maxCycles: plannerRunUltrafix ? sanitizeUltrafixMaxCycles((contextConfig?.ultrafixMaxCycles as number | null | undefined) ?? null) : null,
    };
}

const NO_ULTRAFIX = { runUltrafix: false, goal: null, maxCycles: null } as const;

/**
 * A directly submitted task's opt-in is applied as the shared `ultrafix` label,
 * so the label owns the request and the stored payload only supplies its bounds.
 * Reading the label again at pull request time is what lets a user withdraw the
 * request while the agent runs, after the job's issue snapshot was taken.
 */
async function resolveCurrentSourceIssueLabels(
    issueRef: IssueJobData,
    snapshotLabels: ReadonlyArray<{ name: string }>,
    correlatedLogger: Logger,
): Promise<ReadonlyArray<{ name: string }>> {
    try {
        const octokit = await getAuthenticatedOctokit();
        const response = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', {
            owner: issueRef.repoOwner,
            repo: issueRef.repoName,
            issue_number: issueRef.number,
        });
        const labels = response.data?.labels as Array<{ name?: string } | string> | undefined;
        if (!Array.isArray(labels)) return snapshotLabels;
        return labels
            .map((label) => ({ name: typeof label === 'string' ? label : label?.name ?? '' }))
            .filter((label) => label.name.length > 0);
    } catch (error) {
        // Without fresh evidence of a withdrawal the submitted request still stands.
        correlatedLogger.warn({
            issueNumber: issueRef.number,
            error: (error as Error).message,
        }, 'Could not re-read source issue labels, using the labels from the start of the run');
        return snapshotLabels;
    }
}

/**
 * A directly submitted task carries its own Ultrafix choice, so its bounds come
 * from the submission the way a planned issue's come from Planner settings. The
 * shared `ultrafix` label carries the opt-in itself, so removing it withdraws the
 * request no matter what the stored payload says.
 */
async function resolveSubmissionUltrafixSettings(
    issueRef: IssueJobData,
    sourceIssueLabels: ReadonlyArray<{ name: string }>,
    correlatedLogger: Logger,
): Promise<{ runUltrafix: boolean; goal: number | null; maxCycles: number | null }> {
    if (!sourceIssueLabels.some((label) => label.name === 'ultrafix')) return NO_ULTRAFIX;
    try {
        const submission = await findIssueSubmission(issueRef);
        if (!submission) return NO_ULTRAFIX;
        const payload = JSON.parse(submission.payload) as SubmissionPayload;
        if (payload.runUltrafix !== true) return NO_ULTRAFIX;
        return {
            runUltrafix: true,
            goal: sanitizeUltrafixGoal(payload.ultrafixGoal),
            maxCycles: sanitizeUltrafixMaxCycles(payload.ultrafixMaxCycles),
        };
    } catch (error) {
        correlatedLogger.warn({
            issueNumber: issueRef.number,
            error: (error as Error).message,
        }, 'Could not read submitted task ultrafix settings');
        return NO_ULTRAFIX;
    }
}

export function buildSystemUltrafixComment(goal: number | null, maxCycles: number | null,
    validation: UltrafixValidationMode | null = null, details: string | { reason?: string; roles?: UltrafixRoles } = DEFAULT_SYSTEM_ULTRAFIX_REASON): string {
    const { reason = DEFAULT_SYSTEM_ULTRAFIX_REASON, roles = {} } = typeof details === 'string' ? { reason: details } : details;
    const parts = ['/ultrafix'];
    if (goal != null) parts.push(`goal=${goal}`);
    if (maxCycles != null) parts.push(`max=${maxCycles}`);
    // The plan's setting becomes a command key, so the loop starts with it and an explicit command still wins.
    if (validation != null) parts.push(`validate=${validation}`);
    return `${parts.join(' ')}${ultrafixRoleArgs(roles)}\n${reason}`;
}

function createCommentConfig(): CommentEventConfig {
    return {
        redisClient,
        PR_FOLLOWUP_TRIGGER_KEYWORDS: getFollowupKeywords(),
        MODEL_LABEL_PATTERN: process.env.MODEL_LABEL_PATTERN || '^llm-(.+)$',
    };
}

export async function triggerSystemUltrafix(options: {
    owner: string;
    repo: string;
    prNumber: number;
    goal: number | null;
    maxCycles: number | null;
    /** The plan's validation mode; null: the instance value. */
    validation?: UltrafixValidationMode | null;
    roles?: UltrafixRoles;
    correlatedLogger: Logger;
    /** The line under the command saying why it was posted. */
    reason?: string;
    /** A hidden marker appended to the posted comment only, so a later run can find it. */
    marker?: string;
    /**
     * Rechecks the caller's authority once the awaited post returns, right before the loop is started
     * from the comment. When it returns false the posted comment stays and nothing is dispatched.
     */
    canDispatch?: () => Promise<boolean>;
}): Promise<SystemUltrafixDispatch> {
    const { owner, repo, prNumber, goal, maxCycles, correlatedLogger, reason, marker, canDispatch } = options;
    const sanitizedGoal = sanitizeUltrafixGoal(goal);
    const sanitizedMaxCycles = sanitizeUltrafixMaxCycles(maxCycles);
    const validation = isUltrafixValidationMode(options.validation) ? options.validation : null;
    const body = buildSystemUltrafixComment(sanitizedGoal, sanitizedMaxCycles, validation, { reason, roles: options.roles });
    const octokit = await getAuthenticatedOctokit();
    const response = await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
        owner,
        repo,
        issue_number: prNumber,
        body: marker ? `${body}\n\n${marker}` : body,
    });

    const commentId = response.data.id;
    // The post was awaited: the caller may have lost authority (a paused plan, say) meanwhile.
    if (canDispatch && !await canDispatch()) {
        correlatedLogger.info({ prNumber, commentId }, 'Posted system ultrafix command but lost authority before starting the loop; not dispatched');
        return { commentId, dispatched: false };
    }
    const disposition = await dispatchSystemUltrafixComment({ owner, repo, prNumber, commentId, body,
        botLogin: response.data.user?.login });
    correlatedLogger.info({ prNumber, goal: sanitizedGoal, maxCycles: sanitizedMaxCycles, disposition }, 'Triggered system ultrafix for PR');
    return { commentId, dispatched: true, disposition };
}

/**
 * The posted command and what the comment handler did with it. `dispatched: false` means the command
 * was posted but the caller lost authority before the loop was started from it.
 */
export type SystemUltrafixDispatch = {
    commentId: number;
    dispatched: true;
    /**
     * `ignored` / `duplicate_delivery` only means another delivery of the same comment (such as its
     * real webhook) holds or held the processing claim; it does not prove that delivery started a loop.
     */
    disposition: DeliveryDisposition;
} | {
    commentId: number;
    dispatched: false;
};

/**
 * Starts the loop from a system `/ultrafix` comment already on the PR, as its webhook would.
 * `body` is the command without any hidden marker, so the marker never becomes loop instructions.
 * Repeating it for the same comment is a duplicate delivery the comment handler ignores. Returns the
 * handler's disposition, so a caller can tell a started command from one another delivery claimed.
 */
export async function dispatchSystemUltrafixComment(options: {
    owner: string;
    repo: string;
    prNumber: number;
    commentId: number;
    body: string;
    botLogin?: string | null;
}): Promise<DeliveryDisposition> {
    const { owner, repo, prNumber, commentId, body } = options;
    const botLogin = options.botLogin || getBotUsername() || 'propr-dev[bot]';
    const syntheticPayload = {
        action: 'created',
        repository: {
            name: repo,
            owner: { login: owner },
            full_name: `${owner}/${repo}`,
        },
        issue: {
            number: prNumber,
            pull_request: { url: `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}` },
        },
        comment: {
            id: commentId,
            body,
            user: {
                login: botLogin,
                type: 'Bot',
            },
        },
    } as Parameters<typeof processCommentEvent>[0];

    return await processCommentEvent(
        syntheticPayload,
        'issue_comment',
        `system-ultrafix-${owner}-${repo}-${prNumber}`,
        createCommentConfig(),
    );
}

export async function handleNoCodeChanges(options: {
    octokit: Octokit;
    issueRef: IssueJobData;
    claudeResult: ClaudeCodeResponse;
    currentIssueData: { data: { labels: Array<{ name: string }> } };
    AI_PROCESSING_TAG: string;
    AI_DONE_TAG: string;
    correlatedLogger: Logger;
}): Promise<PostProcessingResult> {
    const {
        octokit,
        issueRef,
        claudeResult,
        currentIssueData,
        AI_PROCESSING_TAG,
        AI_DONE_TAG,
        correlatedLogger,
    } = options;

    correlatedLogger.info({ issueNumber: issueRef.number }, 'No code changes needed - work was already complete');
    const completionComment = await generateCompletionComment(claudeResult, {
        number: issueRef.number,
        repoOwner: issueRef.repoOwner,
        repoName: issueRef.repoName,
    }, { publishedAs: 'issue_comment', noCodeChanges: true });
    const headline = claudeResult.success && isUnfinishedRun(claudeResult)
        ? UNFINISHED_NO_CHANGE_HEADLINE
        : '✅ **No code changes needed - the implementation was already complete.**';
    await completeNoChangeIssue({
        octokit,
        issueRef,
        labels: currentIssueData.data.labels.map((label) => label.name),
        comment: `${headline}\n\n${completionComment}`,
        AI_PROCESSING_TAG,
        AI_DONE_TAG,
        correlatedLogger,
    });
    return { success: true, pr: null, updatedLabels: [AI_DONE_TAG],
        ...(issueRef.durableDispatchId !== undefined ? { noChangeAutoMerge: currentIssueData.data.labels.some(label => label.name === 'auto-merge') } : {}),
    };
}

export function optionalDispatch(issueRef: IssueJobData): [] | [string] {
    return issueRef.durableDispatchId === undefined ? [] : [issueRef.durableDispatchId];
}

async function planForCreatedPR(issueRef: IssueJobData, prNumber: number, correlatedLogger: Logger) {
    const repository = `${issueRef.repoOwner}/${issueRef.repoName}`;
    await linkPRToPlanIssue(repository, issueRef.number, prNumber, ...optionalDispatch(issueRef));
    correlatedLogger.info({ repository, issueNumber: issueRef.number, prNumber }, 'Linked PR to plan issue');

    const planIssue = await findPlanIssueByRepoAndNumber(repository, issueRef.number,
        issueRef.durableDispatchId !== undefined ? { durableDispatchId: issueRef.durableDispatchId, throwOnError: true } : undefined);
    // The first linked sibling owns plan-driven automation; do not arm an alternative PR as its queue head.
    if (issueRef.durableDispatchId !== undefined && planIssue && planIssue.pr_number !== prNumber) return undefined;
    return planIssue ?? null;
}

async function isQueuedMergeHead(draftId: string | undefined, issueNumber: number) {
    // An active Epic queue arms each head's PR as the queue advances.
    const epicQueue = draftId ? await getEpicExecutionQueue(draftId) : null;
    // The sequential head is the first issue that is neither done nor skipped; a parallel execution has none.
    // A graph execution advances through every claimed issue it has in flight.
    const unsettled = (item: { state: string }) => item.state !== 'done' && item.state !== 'skipped';
    return epicQueue?.status === 'active' && !epicQueue.parallel && (epicQueue.mode === 'graph'
        ? epicQueue.items.some(item => item.issueNumber === issueNumber && unsettled(item) && item.dispatchedAt !== null)
        : epicQueue.items.find(unsettled)?.issueNumber === issueNumber);
}

async function startAutomaticRepositoryUltrafix(options: { issueRef: IssueJobData; prNumber: number; correlatedLogger: Logger;
    autoUltrafixReceipt?: import('@propr/core').AutoUltrafixOpenReceipt }, sourceIssueLabels: ReadonlyArray<{ name: string }>): Promise<void> {
    const { issueRef, prNumber, correlatedLogger, autoUltrafixReceipt } = options;
    if (issueRef.durableDispatchId !== undefined || !autoUltrafixReceipt || sourceIssueLabels.some(label => label.name.toLowerCase() === 'no-auto-ultrafix')) return;
    const repository = `${issueRef.repoOwner}/${issueRef.repoName}`;
    try {
        const { autoUltrafixOnOpen } = await import('./autoUltrafixOnOpen.js');
        await autoUltrafixOnOpen({ owner: issueRef.repoOwner, repo: issueRef.repoName, pullRequestNumber: prNumber,
            redisClient, correlatedLogger, correlationId: issueRef.correlationId ?? repository, receipt: autoUltrafixReceipt });
    } catch (error) {
        correlatedLogger.warn({ repository, prNumber, error }, 'Failed to start automatic Ultrafix on the opened pull request');
    }
}

export async function handleCreatedPlanIssuePR(options: {
    issueRef: IssueJobData;
    currentIssueData: { data: { labels: Array<{ name: string }> } };
    prNumber: number;
    correlatedLogger: Logger;
    taskId?: string;
    autoUltrafixReceipt?: import('@propr/core').AutoUltrafixOpenReceipt;
}): Promise<void> {
    const { issueRef, currentIssueData, prNumber, correlatedLogger, taskId } = options;
    const repository = `${issueRef.repoOwner}/${issueRef.repoName}`;
    const planIssue = await planForCreatedPR(issueRef, prNumber, correlatedLogger);
    if (planIssue === undefined) return;
    // A directly submitted task states every opt-in through the shared labels, so
    // its automation reads them as they stand now rather than as the run began.
    const sourceIssueLabels = planIssue
        ? currentIssueData.data.labels
        : await resolveCurrentSourceIssueLabels(issueRef, currentIssueData.data.labels, correlatedLogger);
    const hasAutoMergeLabel = sourceIssueLabels.some((label) => label.name === 'auto-merge');
    const effectiveUltrafix = planIssue
        ? await resolveEffectiveUltrafixSettings(planIssue)
        : await resolveSubmissionUltrafixSettings(issueRef, sourceIssueLabels, correlatedLogger);

    const ultrafixTrigger = resolveImplementationPrUltrafixTrigger(
        sourceIssueLabels,
        effectiveUltrafix,
    );

    if (ultrafixTrigger) {
        try {
            await triggerSystemUltrafix({
                owner: issueRef.repoOwner,
                repo: issueRef.repoName,
                prNumber,
                goal: ultrafixTrigger.goal,
                maxCycles: ultrafixTrigger.maxCycles,
                validation: ultrafixTrigger.validation,
                ...optionalUltrafixRoles(ultrafixTrigger),
                correlatedLogger,
            });
        } catch (error) {
            correlatedLogger.warn({
                repository,
                issueNumber: issueRef.number,
                prNumber,
                error: (error as Error).message,
            }, 'Failed to trigger system ultrafix for PR');
        }
        return;
    }

    if (!planIssue && !hasAutoMergeLabel) await startAutomaticRepositoryUltrafix(options, sourceIssueLabels);

    if (!hasAutoMergeLabel) return;

    correlatedLogger.info({ prNumber }, 'Auto-merge label detected, evaluating the repository auto-merge policy');
    const queueHead = await isQueuedMergeHead(planIssue?.draft_id, issueRef.number);
    const gate = await gateAutoMergeArming({
        owner: issueRef.repoOwner,
        repo: issueRef.repoName,
        prNumber,
        opportunity: queueHead ? 'epic_queue_advance' : 'initial_pr',
        taskId,
        issueNumber: issueRef.number,
        log: correlatedLogger,
    });
    if (!gate.arm || !gate.pullRequest) {
        correlatedLogger.info({ prNumber, reason: gate.reason, matchedPaths: gate.matchedPaths }, 'Auto-merge not armed by repository policy');
        return;
    }
    if (gate.directMergeOnly) {
        // `require_up_to_date`: GitHub's auto-merge would merge a behind head. ProPR
        // merges it itself (check events and the sweep) once it is current and green.
        correlatedLogger.info({ prNumber }, 'require_up_to_date: not arming GitHub auto-merge; ProPR merges this PR itself');
        return;
    }
    // Arm only the head the policy evaluated; a newer head needs its own decision.
    const autoMergeResult = await enableAutoMerge({
        owner: issueRef.repoOwner,
        repoName: issueRef.repoName,
        prNumber,
        mergeMethod: gate.mergeMethod,
        expectedHead: { headSha: gate.pullRequest.headSha, baseRef: gate.pullRequest.baseRef },
    });
    if (autoMergeResult.success) {
        correlatedLogger.info({ prNumber, autoMergeEnabled: autoMergeResult.autoMergeEnabled }, 'Auto-merge enabled successfully');
        return;
    }

    correlatedLogger.warn({ prNumber, error: autoMergeResult.error }, 'Failed to enable auto-merge on PR');
    // ProPR still merges the PR itself (check events and the daemon's auto-merge
    // sweep); point out the setting that lets GitHub do it.
    if (isAutoMergeDisabledForRepository(autoMergeResult.error)) {
        const suggestionError = await suggestEnablingAutoMerge(issueRef.repoOwner, issueRef.repoName, prNumber);
        if (suggestionError) correlatedLogger.warn({ prNumber, error: suggestionError.message }, 'Failed to suggest enabling GitHub auto-merge');
    }
}
