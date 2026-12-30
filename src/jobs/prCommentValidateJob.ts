/**
 * The `/validate` run: an agent tries to demonstrate the selected merge-blocker
 * findings in a checkout of the pull request head, and ProPR posts a "Finding
 * validation" comment with a verdict per finding.
 *
 * The run never commits or pushes. Not by asking the agent: this path has no
 * commit or push step at all (unlike `handlePostExecution`), the agent's
 * GitHub token is the read-only one every follow-up agent gets, and the
 * worktree is removed with everything the agent wrote by the job's cleanup.
 */
import { assertBoundStepHead, assertCurrentBoundStep } from './ultrafixBoundStepExecution.js';
import { ReviewedHeadChangedError } from './ultrafixReviewedHead.js';
import type { Redis } from 'ioredis';
import { formatGitHubActor } from '@propr/shared';
import {
    TaskStates, createLogFiles, ensureGitRepository, getAuthenticatedOctokit, getBotUsername, recordLLMMetrics, redactSecrets, retryConfigs, withRetry,
} from '@propr/core';
import type { JobResult } from '@propr/core';
import { buildCombinedComment, fetchAllComments, toClaudeResult } from './prCommentJobUtils.js';
import { fetchLinkedIssueContext, updateTaskTitleForPR } from './prCommentJobHelpers.js';
import { collectAuthorizedFollowupRequests, formatAuthorizedFollowupRequests, validationScopeRequests } from './reviewFollowupRequests.js';
import { loadPullRequestScopeExclusions, type IssueBodyGitHub } from './reviewScopeExclusions.js';
import { prepareReviewRepositoryWorkflow, type ExecuteReviewParams } from './prCommentReviewJob.js';
import type { ExecuteProcessingParams } from './prPublicationRecovery.js';
import type { PRData } from './reviewContextHelpers.js';
import { createPullRequestHeadWorktree, resolvePullRequestGitTarget } from './prGitOperations.js';
import { admitAgentCapacity, checkJobAgentCapacity, runWithJobAgentCapacity } from './agentCapacityDeferral.js';
import { resolveAndExecuteAgent, resolvePRCommentAdmissionAgent } from './prCommentAgentUtils.js';
import { buildPrTaskTitle } from './prTaskTitleHelpers.js';
import { taskPageUrl } from './taskPageUrl.js';
import { markReviewFindingsProcessed } from './reviewCommentGatherer.js';
import { buildWorkEvidenceMarker, buildDeclinedFindingMarkers, filterRealComments } from '../shared/workEvidenceMarker.js';
import { buildAttributionLine, buildSlashCommandsBlock } from '../shared/slashCommandsBlock.js';
import {
    buildValidationPrompt, declinedComments, validationCompletionHistory, prepareValidationFindings, resolveValidationReports, type ValidationSelection,
} from './reviewFindingValidation.js';
import { buildNothingToValidateBody, buildValidatedFindingMarkers, buildValidationCommentBody } from './reviewFindingValidationComment.js';
import type { GitHubToken } from './githubTypes.js';
import {
    continueAfterUltrafixValidation, planUltrafixValidation, settleFailedUltrafixValidation, skipUltrafixValidation, type UltrafixValidationPlan,
} from './ultrafixValidationJob.js';

export interface ExecuteValidationParams extends ExecuteProcessingParams {
    redisClient: Redis;
    validatePRAndComments: ExecuteReviewParams['validatePRAndComments'];
}

type Octokit = Awaited<ReturnType<typeof getAuthenticatedOctokit>>;

/** `_Processing comment ID…_` and the completed work-evidence marker, so the command is not taken up again. */
function completedEvidence(params: ExecuteValidationParams, markers: string[] = []): { processed: string; markers: string } {
    const ids = filterRealComments(params.state.unprocessedComments).map(comment => comment.id);
    return {
        processed: ids.length > 0 ? `_Processing comment ID${ids.length > 1 ? 's' : ''}: ${ids.map(id => `${id}✓`).join(', ')}_` : '',
        markers: [buildWorkEvidenceMarker('completed', ids), ...markers].filter(Boolean).join('\n'),
    };
}

function selectionProblems(selection: ValidationSelection): string[] {
    const problems: string[] = [];
    if (selection.malformedIds.length > 0) problems.push(`These are not valid review identifiers: ${selection.malformedIds.join(', ')}.`);
    if (selection.unresolvedIds.length > 0) {
        problems.push(`No current review offers ${selection.unresolvedIds.join(', ')} as an open merge blocker. `
            + 'They may have been addressed or declined already, or they belong to a review of an older head.');
    }
    if (selection.ignoredSuggestionIds.length > 0) problems.push(`Suggestions are not validated: ${selection.ignoredSuggestionIds.join(', ')}.`);
    return problems;
}

/** Replies that there is nothing to validate; no agent run is started. */
async function replyNothingToValidate(params: ExecuteValidationParams, octokit: Octokit, selection: ValidationSelection): Promise<JobResult> {
    const { taskId, stateManager, context: { repoOwner, repoName, pullRequestNumber, correlatedLogger } } = params;
    const { processed, markers } = completedEvidence(params);
    const footer = `${processed ? `\n\n---\n${processed}` : ''}${markers ? `\n${markers}` : ''}`;
    const body = buildNothingToValidateBody(selectionProblems(selection), taskPageUrl(taskId), footer);
    const reply = await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
        owner: repoOwner, repo: repoName, issue_number: pullRequestNumber, body,
    }) as { data: { html_url: string } };
    correlatedLogger.info({ pullRequestNumber, unresolved: selection.unresolvedIds, malformedIds: selection.malformedIds }, 'Skipping validation: no open merge blockers were selected');
    await stateManager.updateTaskState(taskId, TaskStates.COMPLETED, {
        reason: 'Validation skipped because no open merge blockers were selected',
        historyMetadata: { commandMode: 'validate', notificationRecap: 'Nothing to validate: no open merge blockers were selected.', githubComment: { url: reply.data.html_url, body } },
    });
    return { status: 'skipped', reason: 'no_open_merge_blockers', pullRequestNumber };
}

/** What a validation judges `out_of_scope` against: the issue's and plan's exclusions, and the `/scope` decisions. */
interface ValidationScope { scopeExclusions?: string; scopeDecisions?: string }

/**
 * The validation's exclusions, read like a review's: the linked issues' "Out of
 * scope" / "Non-goals" sections and the plan's constraints, then the
 * authorized requests ProPR's own identity acknowledged, newest first (see
 * `validationScopeRequests`): with exclusions, every completed follow-up
 * request and `/scope` decision, since any of them may put excluded work back
 * in scope; without, the decisions and the requests newer than the oldest.
 * A failed read of the linked issues leaves the run without their exclusions.
 */
async function readValidationScope(params: ExecuteValidationParams, octokit: Octokit, prData: PRData, allComments: Parameters<typeof collectAuthorizedFollowupRequests>[0]): Promise<ValidationScope> {
    const { repoOwner, repoName, pullRequestNumber, correlationId, correlatedLogger } = params.context;
    let linkedIssues: Array<{ number: number; body: string }> = [];
    try {
        linkedIssues = (await fetchLinkedIssueContext(octokit as unknown as Parameters<typeof fetchLinkedIssueContext>[0], prData,
            { repoOwner, repoName, pullRequestNumber }, { correlationId, correlatedLogger })).issueBodies ?? [];
    } catch (error) {
        correlatedLogger.warn({ pullRequestNumber, error: (error as Error).message }, 'Could not read the linked issues for scope exclusions; validating without them');
    }
    const scopeExclusions = await loadPullRequestScopeExclusions({
        repoOwner, repoName, pullRequestNumber, head: { ref: prData.data.head.ref, sha: prData.data.head.sha }, linkedIssues,
        github: octokit as unknown as IssueBodyGitHub, logger: correlatedLogger,
    });
    // Every authorized request when there are exclusions (any may restore excluded work), else the decisions with the newer requests.
    const decisions = validationScopeRequests(collectAuthorizedFollowupRequests(allComments, getBotUsername()), { exclusionsGiven: Boolean(scopeExclusions) });
    const scopeDecisions = formatAuthorizedFollowupRequests(decisions) || undefined;
    return { ...(scopeExclusions && { scopeExclusions }), ...(scopeDecisions && { scopeDecisions }) };
}

interface ValidationRunEvidence {
    selection: ValidationSelection;
    scope: ValidationScope;
    executionAgent: Awaited<ReturnType<typeof resolvePRCommentAdmissionAgent>>;
}

async function runValidationAgent(params: ExecuteValidationParams, octokit: Octokit, prData: PRData, { selection, scope, executionAgent }: ValidationRunEvidence) {
    const { job, taskId, stateManager, state, redisClient, context: { repoOwner, repoName, pullRequestNumber, correlationId, correlatedLogger } } = params;
    const headSha = prData.data.head.sha ?? '';
    await ensureGitRepository(correlatedLogger);
    const githubToken = await octokit.auth({ type: 'installation' }) as GitHubToken;
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19);
    const prepared = await createPullRequestHeadWorktree({
        target: resolvePullRequestGitTarget(prData.data.head, { repoOwner, repoName }),
        authToken: githubToken.token, worktreeDirName: `pr-${pullRequestNumber}-validate-${timestamp}`,
        ...(headSha && { requiredHeadSha: headSha }),
    });
    // Recorded at once, so the job's cleanup discards the worktree and everything written in it.
    state.localRepoPath = prepared.localRepoPath;
    state.worktreeInfo = prepared.worktreeInfo;
    await assertCurrentBoundStep(job, correlatedLogger, prepared.worktreeInfo.worktreePath);
    const prompt = buildValidationPrompt({ pullRequestNumber, repoOwner, repoName, headSha, selection, ...scope });
    const agentCapacity = await checkJobAgentCapacity(job, [executionAgent], { taskId });
    await admitAgentCapacity(job);
    const { claudeResult } = await runWithJobAgentCapacity(agentCapacity, () => resolveAndExecuteAgent({
        llm: params.llm, pinnedAgent: job.data.ultrafixMeta?.pins?.fixer, worktreePath: prepared.worktreeInfo.worktreePath, branchName: prepared.worktreeInfo.branchName, prompt,
        pullRequestNumber, repoOwner, repoName, stateManager, correlatedLogger, githubToken: githubToken.token, taskId, redisClient,
        reasoningLevel: job.data.reasoningLevel, repositoryWorkflow: params.state.repositoryWorkflow,
    }));
    state.claudeResult = claudeResult;
    await recordLLMMetrics(toClaudeResult(claudeResult), { number: pullRequestNumber, repoOwner, repoName }, { jobType: 'pr_comment', correlationId, taskId, reasoningLevel: claudeResult.reasoningLevel });
    await createLogFiles(claudeResult as unknown, { number: pullRequestNumber, repoOwner, repoName });
    return claudeResult;
}

/** Posts the starting comment, which the result (or a failure notice) later replaces. */
async function postStartingComment(params: ExecuteValidationParams, octokit: Octokit, selection: ValidationSelection): Promise<void> {
    const { state, taskId, context: { repoOwner, repoName, pullRequestNumber } } = params;
    const ids = filterRealComments(state.unprocessedComments).map(comment => comment.id);
    const started = buildWorkEvidenceMarker('started', ids);
    const suffix = ids.length > 0 ? `\n\n---\n_Processing comment ID${ids.length > 1 ? 's' : ''}: ${ids.join(', ')}_` : '';
    state.startingWorkComment = await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
        owner: repoOwner, repo: repoName, issue_number: pullRequestNumber,
        body: `🧪 **Validating review findings** ${selection.findingIds.join(', ')}, requested by ${state.authorsText}\n\n`
            + `Trying to demonstrate each finding in a checkout of the pull request head. Nothing will be committed or pushed.\n\n[View Task Progress](${taskPageUrl(taskId)})${suffix}${started ? `\n${started}` : ''}`,
    });
}

type UltrafixStepContext = Parameters<typeof settleFailedUltrafixValidation>[0];

/**
 * Runs the validation agent. A failed run of an Ultrafix step is settled here
 * (the loop goes on to the fix); any other failure is thrown to the job.
 */
async function runOrSettleValidation(
    params: ExecuteValidationParams, octokit: Octokit,
    run: ValidationRunEvidence & { prData: PRData; ultrafix: Omit<UltrafixStepContext, 'error' | 'updateStartingComment'> | null },
): Promise<{ claudeResult: Awaited<ReturnType<typeof runValidationAgent>> } | { settled: JobResult }> {
    const { taskId, stateManager, state, context: { repoOwner, repoName } } = params;
    const { prData, selection, scope, ultrafix, executionAgent } = run;
    try {
        const claudeResult = await runValidationAgent(params, octokit, prData, { selection, scope, executionAgent });
        const current = await stateManager.getTaskState(taskId);
        if (current?.state === TaskStates.CANCELLED) throw new Error('Execution aborted by user request');
        // A failed run records no verdict: every finding stays open and unchanged.
        if (!claudeResult.success) throw new Error(claudeResult.error || 'The validation run did not complete');
        return { claudeResult };
    } catch (error) {
        if (error instanceof ReviewedHeadChangedError) throw error;
        await assertCurrentBoundStep(params.job, params.context.correlatedLogger);
        // An Ultrafix loop does not stop on a failed validation: it fixes every selected finding instead.
        if ((error as Error).name === 'UnavailableUltrafixPin' || (params.job.data.ultrafixMeta?.pins && (error as Error).name === 'UsageLimitError')) throw error;
        const settled = ultrafix && await settleFailedUltrafixValidation({
            ...ultrafix, error,
            updateStartingComment: async body => {
                await octokit.request('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', {
                    owner: repoOwner, repo: repoName, comment_id: state.startingWorkComment!.data.id,
                    body: `${body}\n\n[View Task Progress](${taskPageUrl(taskId)})\n\n---\n${Object.values(completedEvidence(params)).filter(Boolean).join('\n')}`,
                });
            },
        });
        if (settled) return { settled };
        throw error;
    }
}

export async function executeValidationProcessing(params: ExecuteValidationParams): Promise<JobResult> {
    const { job, context, taskId, stateManager, state, redisClient, lockKey, lockToken } = params;
    const { pullRequestNumber, repoOwner, repoName, correlationId, correlatedLogger } = context;
    const octokit = state.octokit = await withRetry(() => getAuthenticatedOctokit(), { ...retryConfigs.githubApi, correlationId }, 'get_authenticated_octokit');
    const validation = await params.validatePRAndComments(octokit, { ...context, llm: params.llm });
    if (validation.skip) {
        correlatedLogger.info({ pullRequestNumber, reason: validation.reason }, 'Skipping validation processing');
        return { status: 'skipped', reason: validation.reason, pullRequestNumber };
    }
    const prData = validation.prData!;
    assertBoundStepHead(job, prData.data.head.sha);
    state.unprocessedComments = validation.unprocessedComments!;
    params.llm = job.data.ultrafixMeta?.fixModel ?? validation.llm;
    state.authorsText = buildCombinedComment(state.unprocessedComments).commentAuthors.map(formatGitHubActor).join(', ');
    // Like a review: no repository workflow run, but its spend cap and network block apply.
    state.repositoryWorkflow = await prepareReviewRepositoryWorkflow(octokit, prData, context);

    const allComments = await fetchAllComments(octokit, repoOwner, repoName, pullRequestNumber);
    const prepared = await prepareValidationFindings({ commandMeta: job.data.commandMeta, allComments, repoOwner, repoName, pullRequestNumber, redisClient, correlatedLogger });
    // An Ultrafix validation step validates what the loop's mode calls for, and the loop goes on afterwards.
    const ultrafix = job.data.ultrafixMeta ? { ...context, job, taskId, stateManager, redisClient } : null;
    const plan: UltrafixValidationPlan | null = ultrafix ? await planUltrafixValidation(ultrafix, prepared) : null;
    const selection = plan?.selection ?? prepared;
    if (ultrafix && plan && selection.comments.length === 0) return skipUltrafixValidation(ultrafix, plan);
    if (selection.comments.length === 0) return replyNothingToValidate(params, octokit, selection);
    const executionAgent = await resolvePRCommentAdmissionAgent(params.llm, correlatedLogger, state.unprocessedComments, job.data.ultrafixMeta);

    job.data.title = buildPrTaskTitle({ workflow: 'validate', pullRequestNumber, prTitle: prData.data.title });
    job.data.subtitle = `Validate ${selection.findingIds.join(', ')}`;
    await updateTaskTitleForPR({ taskId, jobData: job.data, stateManager, correlatedLogger, redisClient });
    await postStartingComment(params, octokit, selection);
    await stateManager.updateTaskState(taskId, TaskStates.PROCESSING, { reason: 'Validating review findings', historyMetadata: { commandMode: 'validate' } });

    const scope = await readValidationScope(params, octokit, prData, allComments);
    const run = await runOrSettleValidation(params, octokit, { prData, selection, scope, ultrafix, executionAgent });
    if ('settled' in run) return run.settled;
    const { claudeResult } = run;
    await assertCurrentBoundStep(job, correlatedLogger);

    const { verdicts, declined } = resolveValidationReports(claudeResult.validatedFindings, selection, correlatedLogger,
        { scopeExclusionsGiven: Boolean(scope.scopeExclusions || scope.scopeDecisions) });
    const body = buildValidationCommentBody({
        authorsText: state.authorsText, headSha: prData.data.head.sha ?? '', findingIds: selection.findingIds, verdicts, declined,
        ignoredSuggestionIds: selection.ignoredSuggestionIds, taskUrl: taskPageUrl(taskId), redact: redactSecrets,
        footer: {
            help: buildSlashCommandsBlock(), attribution: buildAttributionLine(),
            evidence: Object.values(completedEvidence(params, [buildDeclinedFindingMarkers(declined), buildValidatedFindingMarkers(verdicts)])).filter(Boolean).join('\n'),
        },
    });
    const result = await octokit.request('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', {
        owner: repoOwner, repo: repoName, comment_id: state.startingWorkComment!.data.id, body,
    }) as { data: { html_url: string } };
    if (declined.length > 0) {
        await assertCurrentBoundStep(job, correlatedLogger);
        // A not-reproduced or out-of-scope finding is consumed and recorded as declined, exactly like a `/fix` decline.
        await markReviewFindingsProcessed(declinedComments(selection.comments, declined), {
            repoOwner, repoName, pullRequestNumber, redisClient, correlatedLogger, prProcessingLockKey: lockKey, prProcessingLockToken: lockToken, declined,
        });
    }
    const { counts, ...history } = validationCompletionHistory(selection.findingIds, verdicts);
    await stateManager.updateTaskState(taskId, TaskStates.COMPLETED, {
        reason: 'Finding validation completed',
        historyMetadata: { commandMode: 'validate', ...history, githubComment: { url: result.data.html_url, body } },
    });
    correlatedLogger.info({ pullRequestNumber, verdicts: counts, declined: declined.map(decline => decline.findingId) }, 'Finding validation completed');
    if (ultrafix && plan) await continueAfterUltrafixValidation(ultrafix, plan, declined);
    return { status: 'complete', pullRequestNumber, verdicts: verdicts.length };
}
