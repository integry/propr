import type { Redis } from 'ioredis';
import { loadOwnedState, saveOwnedState } from './ultrafixOrchestrationService.js';

/** The parts of an epic review, other than its plan section, derived from the same plan read. */
export interface RetainedEpicReview {
    epicScope?: string;
    epicPartialLine?: string;
    epicProgress?: { partial: boolean; mergedCount: number; totalCount: number; mergedIssues: readonly number[] };
}

interface ReviewScope { scope: string; epicPlan?: string; epicReview?: RetainedEpicReview; epicCarriedFindings?: string }

/** The epic sections of a resolved review scope, or nothing for a non-epic one. */
function epicSections(params: { epicPlan?: string; epicReview?: RetainedEpicReview; epicCarriedFindings?: string }): Omit<ReviewScope, 'scope'> {
    if (params.epicPlan === undefined) return {};
    // An epic review without scope details (a complete epic's first review) carries none.
    const epicReview = params.epicReview && Object.keys(params.epicReview).length > 0 ? params.epicReview : undefined;
    return {
        epicPlan: params.epicPlan,
        ...(epicReview && { epicReview }),
        ...(params.epicCarriedFindings && { epicCarriedFindings: params.epicCarriedFindings }),
    };
}

/**
 * Like retainOriginalScope, for a review whose scope may be an epic plan. The first epic
 * plan objective (`epicPlan` given) replaces a captured fallback or legacy scope, then is
 * kept. The plan section and the unresolved findings carried from issue reviews are stored
 * with it, so a later cycle whose plan cannot be resolved still reviews the retained epic
 * objective as an epic review (plan section, carried findings, integration guidance, no
 * linked-issue criteria) rather than pairing it with the fallback's review mode. The epic
 * review scope, partial-review line and progress read with that plan are kept with it, so
 * an unresolved cycle of an incomplete epic stays a partial epic review.
 */
export async function retainOriginalReviewScope(
    redis: Redis,
    params: {
        owner: string; repo: string; pr: number; scope: string; workEpoch?: number;
        epicPlan?: string; epicReview?: RetainedEpicReview; epicCarriedFindings?: string;
    },
): Promise<ReviewScope> {
    const sections = epicSections(params);
    const requested = { scope: params.scope, ...sections };
    const state = await loadOwnedState(redis, params, params.workEpoch);
    if (!state) return requested;

    if (state.originalScopeIsEpic === true) {
        const scope = state.originalScope ?? '';
        if (params.epicPlan === undefined) {
            return { scope, epicPlan: state.originalScopeEpicPlan ?? '',
                ...(state.originalScopeEpicReview && { epicReview: state.originalScopeEpicReview }),
                ...(state.originalScopeEpicCarriedFindings && { epicCarriedFindings: state.originalScopeEpicCarriedFindings }) };
        }
        // Keep the latest resolved progress for a later cycle whose plan cannot be read.
        if (state.originalScopeEpicPlan !== params.epicPlan
            || JSON.stringify(state.originalScopeEpicReview ?? null) !== JSON.stringify(sections.epicReview ?? null)
            || state.originalScopeEpicCarriedFindings !== sections.epicCarriedFindings) {
            await saveOwnedState(redis, { ...state, originalScopeEpicPlan: params.epicPlan,
                originalScopeEpicReview: sections.epicReview, originalScopeEpicCarriedFindings: sections.epicCarriedFindings }, params.workEpoch);
        }
        return { scope, ...sections };
    }

    if (params.epicPlan !== undefined) {
        Object.assign(state, { originalScope: params.scope, originalScopeIsEpic: true, originalScopeEpicPlan: params.epicPlan,
            originalScopeEpicReview: sections.epicReview, originalScopeEpicCarriedFindings: sections.epicCarriedFindings });
    } else if (state.originalScopeCaptured === true) {
        return { scope: state.originalScope ?? '' };
    } else {
        // Preserve populated legacy state; an empty legacy placeholder was not captured.
        state.originalScope ||= params.scope;
    }
    const saved = await saveOwnedState(redis, { ...state, originalScopeCaptured: true }, params.workEpoch);
    if (!saved) return requested;
    return { scope: state.originalScope ?? '', ...sections };
}
