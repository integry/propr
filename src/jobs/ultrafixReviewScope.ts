import type { Redis } from 'ioredis';
import { loadOwnedState, saveOwnedState } from './ultrafixOrchestrationService.js';

interface ReviewScope { scope: string; epicPlan?: string; epicCarriedFindings?: string }

/** The epic sections of a resolved review scope, or nothing for a non-epic one. */
function epicSections(params: { epicPlan?: string; epicCarriedFindings?: string }): Omit<ReviewScope, 'scope'> {
    if (params.epicPlan === undefined) return {};
    return { epicPlan: params.epicPlan, ...(params.epicCarriedFindings && { epicCarriedFindings: params.epicCarriedFindings }) };
}

/**
 * Like retainOriginalScope, for a review whose scope may be an epic plan. The first epic
 * plan objective (`epicPlan` given) replaces a captured fallback or legacy scope, then is
 * kept. The plan section and the unresolved findings carried from issue reviews are stored
 * with it, so a later cycle whose plan cannot be resolved still reviews the retained epic
 * objective as an epic review (plan section, carried findings, integration guidance, no
 * linked-issue criteria) rather than pairing it with the fallback's review mode.
 */
export async function retainOriginalReviewScope(
    redis: Redis,
    params: { owner: string; repo: string; pr: number; scope: string; workEpoch?: number; epicPlan?: string; epicCarriedFindings?: string },
): Promise<ReviewScope> {
    const requested = { scope: params.scope, ...epicSections(params) };
    const state = await loadOwnedState(redis, params, params.workEpoch);
    if (!state) return requested;

    if (state.originalScopeIsEpic === true) {
        const scope = state.originalScope ?? '';
        if (params.epicPlan === undefined) {
            return { scope, epicPlan: state.originalScopeEpicPlan ?? '',
                ...(state.originalScopeEpicCarriedFindings && { epicCarriedFindings: state.originalScopeEpicCarriedFindings }) };
        }
        // Keep the latest resolved progress for a later cycle whose plan cannot be read.
        const carried = params.epicCarriedFindings || undefined;
        if (state.originalScopeEpicPlan !== params.epicPlan || state.originalScopeEpicCarriedFindings !== carried) {
            await saveOwnedState(redis, { ...state, originalScopeEpicPlan: params.epicPlan, originalScopeEpicCarriedFindings: carried }, params.workEpoch);
        }
        return { scope, ...epicSections(params) };
    }

    if (params.epicPlan !== undefined) {
        Object.assign(state, { originalScope: params.scope, originalScopeIsEpic: true, originalScopeEpicPlan: params.epicPlan,
            originalScopeEpicCarriedFindings: params.epicCarriedFindings || undefined });
    } else if (state.originalScopeCaptured === true) {
        return { scope: state.originalScope ?? '' };
    } else {
        // Preserve populated legacy state; an empty legacy placeholder was not captured.
        state.originalScope ||= params.scope;
    }
    const saved = await saveOwnedState(redis, { ...state, originalScopeCaptured: true }, params.workEpoch);
    if (!saved) return requested;
    return { scope: state.originalScope ?? '', ...epicSections(params) };
}
