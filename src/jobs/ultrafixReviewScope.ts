import type { Redis } from 'ioredis';
import { loadOwnedState, saveOwnedState } from './ultrafixOrchestrationService.js';

/** The parts of an epic review, other than its plan section, derived from the same plan read. */
export interface RetainedEpicReview {
    epicScope?: string;
    epicPartialLine?: string;
    epicProgress?: { partial: boolean; mergedCount: number; totalCount: number; mergedIssues: readonly number[] };
}


/**
 * Like retainOriginalScope, for a review whose scope may be an epic plan. The first epic
 * plan objective (`epicPlan` given) replaces a captured fallback or legacy scope, then is
 * kept. The plan section is stored with it, so a later cycle whose plan cannot be resolved
 * still reviews the retained epic objective as an epic review (plan section, integration
 * guidance, no linked-issue criteria) rather than pairing it with the fallback's review mode. The
 * epic review scope, partial-review line and progress read with that plan are kept with it, so
 * an unresolved cycle of an incomplete epic stays a partial epic review.
 */
export async function retainOriginalReviewScope(
    redis: Redis,
    params: { owner: string; repo: string; pr: number; scope: string; workEpoch?: number; epicPlan?: string; epicReview?: RetainedEpicReview },
): Promise<{ scope: string; epicPlan?: string; epicReview?: RetainedEpicReview }> {
    // An epic review without scope details (a complete epic's first review) carries none.
    const epicReview = params.epicPlan !== undefined && params.epicReview && Object.keys(params.epicReview).length > 0
        ? params.epicReview : undefined;
    const withEpic = (scope: string) => ({ scope, ...(params.epicPlan !== undefined && { epicPlan: params.epicPlan }), ...(epicReview && { epicReview }) });
    const requested = withEpic(params.scope);
    const state = await loadOwnedState(redis, params, params.workEpoch);
    if (!state) return requested;

    if (state.originalScopeIsEpic === true) {
        const scope = state.originalScope ?? '';
        if (params.epicPlan === undefined) {
            return { scope, epicPlan: state.originalScopeEpicPlan ?? '', ...(state.originalScopeEpicReview && { epicReview: state.originalScopeEpicReview }) };
        }
        // Keep the latest resolved progress for a later cycle whose plan cannot be read.
        if (state.originalScopeEpicPlan !== params.epicPlan
            || JSON.stringify(state.originalScopeEpicReview ?? null) !== JSON.stringify(epicReview ?? null)) {
            await saveOwnedState(redis, { ...state, originalScopeEpicPlan: params.epicPlan, originalScopeEpicReview: epicReview }, params.workEpoch);
        }
        return withEpic(scope);
    }

    if (params.epicPlan !== undefined) {
        Object.assign(state, { originalScope: params.scope, originalScopeIsEpic: true, originalScopeEpicPlan: params.epicPlan,
            originalScopeEpicReview: epicReview });
    } else if (state.originalScopeCaptured === true) {
        return { scope: state.originalScope ?? '' };
    } else {
        // Preserve populated legacy state; an empty legacy placeholder was not captured.
        state.originalScope ||= params.scope;
    }
    const saved = await saveOwnedState(redis, { ...state, originalScopeCaptured: true }, params.workEpoch);
    if (!saved) return requested;
    return withEpic(state.originalScope ?? '');
}
