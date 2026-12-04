import type { Redis } from 'ioredis';
import { loadOwnedState, saveOwnedState } from './ultrafixOrchestrationService.js';
import type { EpicReviewScopeText } from './epicReviewPrompt.js';

/** The parts of an epic review, other than its plan section, derived from the same plan read. */
export interface RetainedEpicReview {
    epicScope?: EpicReviewScopeText;
    epicPartialLine?: string;
    epicProgress?: { partial: boolean; mergedCount: number; totalCount: number; mergedIssues: readonly number[] };
    /**
     * Head SHA of the epic pull request the plan read was paired with: the progress
     * describes this head only. Null or absent when the head is unknown.
     */
    reviewedHeadSha?: string | null;
}

interface ReviewScope { scope: string; epicPlan?: string; epicReview?: RetainedEpicReview; epicCarriedFindings?: string }

/** The epic sections of a resolved review scope, or nothing for a non-epic one. */
function epicSections(params: { epicPlan?: string; epicReview?: RetainedEpicReview; epicCarriedFindings?: string }): Omit<ReviewScope, 'scope'> {
    if (params.epicPlan === undefined) return {};
    // A resolved plan read always carries its progress; an empty set of details is never stored.
    const epicReview = params.epicReview && Object.keys(params.epicReview).length > 0 ? params.epicReview : undefined;
    return {
        epicPlan: params.epicPlan,
        ...(epicReview && { epicReview }),
        ...(params.epicCarriedFindings && { epicCarriedFindings: params.epicCarriedFindings }),
    };
}

/**
 * Like retainOriginalScope, for a review whose scope may be an epic plan. An epic plan
 * objective (`epicPlan` given) replaces a captured fallback or legacy scope. Each cycle whose
 * plan resolves stores its objective with the plan section, scope, partial-review line,
 * progress and carried findings of the same plan read, so the objective always names the
 * issues the progress lists as merged. A later cycle whose plan cannot be resolved reuses the
 * last stored set as an epic review (plan section, carried findings, integration guidance, no
 * linked-issue criteria) rather than pairing it with the fallback's review mode, and an
 * unresolved cycle of an incomplete epic stays a partial epic review. The stored set keeps
 * the head it was read at (`epicReview.reviewedHeadSha`); the caller decides whether it still
 * describes the head under review.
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
        // The objective and progress come from the same plan read; keep both for a later
        // cycle whose plan cannot be read.
        if (state.originalScope !== params.scope
            || state.originalScopeEpicPlan !== params.epicPlan
            || JSON.stringify(state.originalScopeEpicReview ?? null) !== JSON.stringify(sections.epicReview ?? null)
            || state.originalScopeEpicCarriedFindings !== sections.epicCarriedFindings) {
            await saveOwnedState(redis, { ...state, originalScope: params.scope, originalScopeEpicPlan: params.epicPlan,
                originalScopeEpicReview: sections.epicReview, originalScopeEpicCarriedFindings: sections.epicCarriedFindings }, params.workEpoch);
        }
        return { scope: params.scope, ...sections };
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
