import { usageLimitRetry } from '@propr/core/usage-limits';
/**
 * The validation step of an Ultrafix loop, run by the `/validate` job
 * (prCommentValidateJob.ts) when the job carries `ultrafixMeta`.
 *
 * - The run receives the selected findings the loop's validation mode calls
 *   for (ultrafixValidationStep.ts); none starts when there are none.
 * - Afterwards the loop continues with `validate` as the completed action:
 *   `not_reproduced` and `out_of_scope` findings are declined, and the fix runs on what is left,
 *   or the next review runs when nothing is left.
 * - A failed run declines nothing and the loop continues with the fix on all
 *   selected findings.
 */

import type { Job } from 'bullmq';
import { TaskStates, redactSecrets, type CommentJobData, type JobResult } from '@propr/core';
import type { WorkerStateManager } from '@propr/core';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { ValidationSelection } from './reviewFindingValidation.js';
import type { DeclinedFinding } from './reviewFindingDeclines.js';
import { loadState } from './ultrafixOrchestrationService.js';
import { selectUltrafixValidationComments, ultrafixValidationMode } from './ultrafixValidationStep.js';
import { handleUltrafixContinuation } from './ultrafixJobHelpers.js';
import { isAgentCapacityRefusal } from './agentCapacityDeferral.js';

interface UltrafixValidationContext {
    job: Job<CommentJobData>;
    taskId: string;
    stateManager: WorkerStateManager;
    redisClient: Redis;
    repoOwner: string;
    repoName: string;
    pullRequestNumber: number;
    correlatedLogger: Logger;
    correlationId: string;
}

/** The loop's validation of one review: what the run receives, and how many findings the fix would take without it. */
export interface UltrafixValidationPlan {
    selection: ValidationSelection;
    /** Selected findings the fix takes when nothing is declined. */
    fixCandidates: number;
}

/**
 * Narrows the open merge blockers to the findings the loop's mode validates:
 * never a must-implement finding, and under `static` only findings without
 * `executed:` evidence.
 */
export async function planUltrafixValidation(
    context: Pick<UltrafixValidationContext, 'job' | 'redisClient' | 'repoOwner' | 'repoName' | 'pullRequestNumber'>,
    selection: ValidationSelection,
): Promise<UltrafixValidationPlan> {
    const { job, redisClient, repoOwner, repoName, pullRequestNumber } = context;
    const fixCandidates = selection.comments.reduce((total, comment) => total + comment.actionableFindings.length, 0);
    // The loop's step carries its mode; a step queued before it did reads the loop state.
    const mode = job.data.ultrafixMeta?.validation
        ?? ultrafixValidationMode(await loadState(redisClient, repoOwner, repoName, pullRequestNumber));
    const comments = selectUltrafixValidationComments(selection.comments, mode, job.data.ultrafixMustImplementFindings);
    const findingIds = comments.flatMap(comment => comment.actionableFindings.map(finding => finding.id.toUpperCase()));
    return { selection: { ...selection, comments, findingIds }, fixCandidates };
}

/** Continues the loop after a validation that completed: declined findings are left out of the fix. */
export async function continueAfterUltrafixValidation(
    context: UltrafixValidationContext,
    plan: UltrafixValidationPlan,
    declined: readonly DeclinedFinding[],
): Promise<void> {
    await handleUltrafixContinuation('validate', {
        ...context,
        ...(declined.length > 0 && { declinedFindings: [...declined] }),
        validationResult: { remaining: Math.max(0, plan.fixCandidates - declined.length), declined: declined.length },
    });
}

/**
 * Errors the job's ordinary handling owns: a cancellation, a capacity deferral
 * or a usage-limit retry. Every other failure of an Ultrafix validation run is
 * settled here, so the loop goes on to the fix.
 */
function ownedByJobHandling(error: unknown): boolean {
    const message = (error as Error | null)?.message ?? '';
    return isAgentCapacityRefusal(error) || !!usageLimitRetry(error)
        || (error as Error | null)?.name === 'RepositoryWorkflowCapacityError'
        || /aborted by user/i.test(message);
}

/**
 * Settles a failed Ultrafix validation run: the task fails, the starting
 * comment says so, and the loop continues with the fix on all selected
 * findings. Returns null when the error belongs to the job's own handling.
 */
export async function settleFailedUltrafixValidation(
    context: UltrafixValidationContext & {
        error: unknown;
        updateStartingComment: (body: string) => Promise<void>;
    },
): Promise<JobResult | null> {
    const { error, taskId, stateManager, correlatedLogger, pullRequestNumber, updateStartingComment } = context;
    if (ownedByJobHandling(error)) return null;
    if ((await stateManager.getTaskState(taskId))?.state === TaskStates.CANCELLED) return null;
    const message = redactSecrets((error as Error)?.message || 'The validation run did not complete');
    correlatedLogger.warn({ pullRequestNumber, error: message }, 'Ultrafix validation run failed; continuing with the fix on all selected findings');
    try {
        await updateStartingComment(`⚠️ **Finding validation failed.** ${message}\n\nNo finding was declined. The Ultrafix loop continues with the fix on all selected findings.`);
    } catch (commentError) {
        correlatedLogger.warn({ pullRequestNumber, error: (commentError as Error).message }, 'Could not update the validation comment after a failed run');
    }
    await stateManager.updateTaskState(taskId, TaskStates.FAILED, {
        reason: 'Finding validation failed; the Ultrafix loop continues with the fix',
        error: { message },
        historyMetadata: { commandMode: 'validate' },
    });
    // No validation result: the loop records a failed validation and fixes every selected finding.
    await handleUltrafixContinuation('validate', context);
    return { status: 'failed', reason: 'ultrafix_validation_failed', pullRequestNumber };
}

/** Continues the loop when the mode left nothing to validate: no run starts and the fix takes every selected finding. */
export async function skipUltrafixValidation(context: UltrafixValidationContext, plan: UltrafixValidationPlan): Promise<JobResult> {
    const { taskId, stateManager, correlatedLogger, pullRequestNumber } = context;
    correlatedLogger.info({ pullRequestNumber, fixCandidates: plan.fixCandidates }, 'Ultrafix validation: no selected finding to validate, continuing with the fix');
    await stateManager.updateTaskState(taskId, TaskStates.COMPLETED, {
        reason: 'No selected finding needed validation',
        historyMetadata: { commandMode: 'validate', notificationRecap: 'Nothing to validate: the fix takes every selected finding.' },
    });
    await handleUltrafixContinuation('validate', {
        ...context, validationResult: { remaining: plan.fixCandidates, declined: 0 },
    });
    return { status: 'skipped', reason: 'no_findings_to_validate', pullRequestNumber };
}
