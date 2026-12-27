import { isUltrafixAutomaticWorkCurrent, loadState, type UltrafixLoopState } from './ultrafixOrchestrationService.js';
import type { ContinuationResult, UltrafixContinuationParams } from './ultrafixLoopContinuation.js';
import { matchesAutoOpenStep } from './ultrafixStepIdentity.js';

/** Validate both the current epoch and the unconsumed logical step before recording a completion. */
export async function loadCurrentContinuationState(
    params: UltrafixContinuationParams, workEpoch: number,
): Promise<{ state: UltrafixLoopState } | { result: ContinuationResult }> {
    const { owner, repo, pullRequestNumber, completedAction, redisClient, correlatedLogger } = params;
    if (!await isUltrafixAutomaticWorkCurrent(
        redisClient,
        { owner, repo, pr: pullRequestNumber },
        workEpoch,
    )) {
        return { result: { continued: false, reason: 'ultrafix_superseded', outcome: 'stopped' } };
    }

    // 1. Load current loop state
    const state = await loadState(redisClient, owner, repo, pullRequestNumber);
    const stateWorkEpoch = typeof state?.workEpoch === 'number' ? state.workEpoch : 0;
    if (!state || !state.active || stateWorkEpoch !== workEpoch) {
        correlatedLogger.info(
            { pullRequestNumber, hasState: !!state },
            'Ultrafix loop: no active loop state, skipping continuation',
        );
        return { result: {
            continued: false,
            reason: state && stateWorkEpoch !== workEpoch ? 'ultrafix_superseded' : 'no_active_loop',
            outcome: 'stopped',
        } };
    }

    if (state.autoOpenStartup && (state.autoOpenStartup.phase !== 'admitted' || !matchesAutoOpenStep(state, completedAction, params.ultrafixMeta))) {
        return { result: { continued: false, reason: 'ultrafix_superseded', outcome: 'stopped' } };
    }

    return { state };
}
