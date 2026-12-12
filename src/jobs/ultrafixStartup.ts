import type { CommentJobData } from '@propr/core';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { ultrafixInstructionText } from '@propr/shared';
import { getPendingReviewState } from './reviewCommentGatherer.js';
import { initialUltrafixAction } from './ultrafixValidationStep.js';
import { loadOwnedState, saveOwnedState } from './ultrafixOrchestrationService.js';

/** Only wait for the observed predecessors, never a later job that could be waiting for us. */
export async function waitingForUltrafixPredecessor(
    data: CommentJobData, ownId: string | undefined, readState: (id: string) => Promise<string>,
): Promise<boolean> {
    if (!data.ultrafixMeta) return false;
    for (const id of data.ultrafixPredecessorIds ?? []) {
        if (id !== ownId && !['completed', 'failed', 'unknown'].includes(await readState(id))) return true;
    }
    return false;
}

/** Under the PR lease after handoff recovery. Use the same comments and consumption sets as /fix.
 * A superseded first job must not alter another loop's routing or run an agent. */
export async function reselectUltrafixStartup(
    data: CommentJobData, redisClient: Redis, correlatedLogger: Logger,
    readComments: () => Promise<Parameters<typeof getPendingReviewState>[0]>,
): Promise<boolean> {
    const meta = data.ultrafixMeta;
    if (!meta || !data.ultrafixPredecessorIds) return true;
    const { repoOwner, repoName, pullRequestNumber } = data;
    const epoch = meta.workEpoch ?? 0;
    const { hasPendingReview, unprocessedComments } = await getPendingReviewState(await readComments(), {
        repoOwner, repoName, pullRequestNumber, redisClient, correlatedLogger,
    });
    const state = await loadOwnedState(redisClient, { owner: repoOwner, repo: repoName, pr: pullRequestNumber }, epoch);
    if (!state?.active || state.reviewCount || state.fixCount || state.lastValidation) return false;
    const instructions = ultrafixInstructionText(meta.instructions);
    const mode = initialUltrafixAction(hasPendingReview || !!state.pendingInstructionFix, state.validationMode, unprocessedComments);
    state.lastAction = mode;
    if (!await saveOwnedState(redisClient, state, epoch)) return false;
    const models = state.reviewModel ? [state.reviewModel] : [];
    data.commandMode = mode;
    data.commandMeta = mode === 'review' ? { mode, models, instructions }
        : mode === 'fix' ? { mode, commandLine: '', bodyInstructions: instructions, instructions }
            : { mode, commandLine: '', instructions };
    data.commandInstructions = instructions;
    data.requestedModels = mode === 'review' ? models : undefined;
    data.ultrafixInstructionFix = mode === 'fix' && state.pendingInstructionFix ? true : undefined;
    delete data.ultrafixPredecessorIds;
    return true;
}
