import type { UltrafixDeps } from '@propr/core';
import { loadUltrafixRatingGoal, loadUltrafixMaxCycles, loadUltrafixPauseSeconds, loadUltrafixValidation, loadPrReviewModel } from '@propr/core';
import {
    clearUltrafixStateIfCurrent,
    hasUltrafixAutomaticWork,
    invalidateUltrafixAutomaticWork,
    invalidateUltrafixAutomaticWorkForComment,
    startLoop,
} from './ultrafixOrchestrationService.js';
import { getPendingReviewState } from './reviewCommentGatherer.js';
import { installUltrafixCoreJournal } from './ultrafixJournal.js';
import { installEpicPRUltrafixTrigger } from './epicPrUltrafix.js';

/**
 * Ultrafix dependencies for a process that runs loops (daemon, worker, API server).
 * Such a process owns the database, so loop start and end are journaled there.
 * It may also finalize a completed epic, which starts Ultrafix on the epic PR.
 */
export function createUltrafixDeps(): UltrafixDeps {
    installUltrafixCoreJournal();
    installEpicPRUltrafixTrigger();
    return {
        autoStartOnOpen: async params => (await import('./autoUltrafixOnOpen.js')).autoUltrafixOnOpen(params),
        loadIndependent: async () => (await import('@propr/core')).getConfigStrict('ultrafix_independent', false),
        loadStrictReviewModel: async () => (await import('@propr/core')).getConfigStrict('pr_review_model', ''),
        resolvePins: async (...args) => (await import('./ultrafixPins.js')).resolveLoopPins(...args),
        loadUltrafixRatingGoal,
        loadUltrafixMaxCycles,
        loadUltrafixPauseSeconds,
        loadUltrafixValidation,
        loadPrReviewModel,
        startLoop,
        clearStateIfCurrent: clearUltrafixStateIfCurrent,
        hasAutomaticWork: hasUltrafixAutomaticWork,
        reserveAutomaticWork: invalidateUltrafixAutomaticWork,
        invalidateAutomaticWork: invalidateUltrafixAutomaticWorkForComment,
        getPendingReviewState,
    };
}
