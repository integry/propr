import { loadSettings } from '@propr/core';
import {
    DEFAULT_REVIEW_CONTEXT_BUDGET_PERCENT, DEFAULT_REVIEW_REPOSITORY_ACCESS, normalizeLegacyReviewMaxContextTokens,
    normalizeEpicSubPrCoverage, normalizeReviewContextBudgetPercent, normalizeReviewRepositoryAccess, type ReviewRepositoryAccessMode,
} from '@propr/shared';
import type { Logger } from 'pino';

export interface ReviewRuntimeSettings {
    reviewPromptOverride: string;
    reviewContextEnabled: boolean;
    reviewContextModel: string;
    fastAnalysisModel: string;
    /** Retained legacy absolute token cap (`pr_review_max_context_tokens`); 0 = none. */
    configuredReviewMaxContextTokens: number;
    /** Percentage of each reviewer's safe input capacity; missing/legacy 0 = 100. */
    reviewContextBudgetPercent: number;
    epicReviewSubPrCoverage: 'on' | 'off';
    /** Whether reviewers get a read-only checkout of the reviewed head; missing = `off`. */
    reviewRepositoryAccess: ReviewRepositoryAccessMode;
}

export async function loadReviewRuntimeSettings(correlatedLogger: Logger): Promise<ReviewRuntimeSettings> {
    const fastAnalysisModelDefault = '';
    const readFailureDefaults: ReviewRuntimeSettings = {
        reviewPromptOverride: '',
        reviewContextEnabled: true,
        reviewContextModel: '',
        fastAnalysisModel: fastAnalysisModelDefault,
        configuredReviewMaxContextTokens: 0,
        reviewContextBudgetPercent: DEFAULT_REVIEW_CONTEXT_BUDGET_PERCENT,
        epicReviewSubPrCoverage: 'off',
        reviewRepositoryAccess: DEFAULT_REVIEW_REPOSITORY_ACCESS,
    };
    try {
        // A best-effort read returns {} on failure, indistinguishable from an absent opt-out.
        const configured = await loadSettings({ fresh: true }) as Record<string, unknown>;
        if (!configured || typeof configured !== 'object' || Array.isArray(configured)) throw new Error('Invalid review settings');
        return {
            reviewPromptOverride: typeof configured.pr_review_prompt === 'string' ? configured.pr_review_prompt : '',
            reviewContextEnabled: typeof configured.pr_review_context_enabled === 'boolean' ? configured.pr_review_context_enabled : true,
            reviewContextModel: typeof configured.pr_review_context_model === 'string' ? configured.pr_review_context_model : '',
            fastAnalysisModel: typeof configured.analysis_model_fast === 'string'
                ? configured.analysis_model_fast
                : fastAnalysisModelDefault,
            configuredReviewMaxContextTokens: normalizeLegacyReviewMaxContextTokens(configured.pr_review_max_context_tokens),
            reviewContextBudgetPercent: normalizeReviewContextBudgetPercent(configured.pr_review_context_budget_percent),
            epicReviewSubPrCoverage: normalizeEpicSubPrCoverage(configured.epic_review_sub_pr_coverage),
            reviewRepositoryAccess: normalizeReviewRepositoryAccess(configured.pr_review_repository_access),
        };
    } catch (error) {
        correlatedLogger.warn({ error: (error as Error).message }, 'Failed to load review settings, using defaults');
        return readFailureDefaults;
    }
}
