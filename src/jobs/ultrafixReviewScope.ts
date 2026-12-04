import type { Redis } from 'ioredis';
import { loadOwnedState, saveOwnedState } from './ultrafixOrchestrationService.js';

/**
 * Like retainOriginalScope, for a review whose scope may be an epic plan. The first epic
 * plan objective (`epicPlan` given) replaces a captured fallback or legacy scope, then is
 * kept. The plan section is stored with it, so a later cycle whose plan cannot be resolved
 * still reviews the retained epic objective as an epic review (plan section, integration
 * guidance, no linked-issue criteria) rather than pairing it with the fallback's review mode.
 */
export async function retainOriginalReviewScope(
    redis: Redis,
    params: { owner: string; repo: string; pr: number; scope: string; workEpoch?: number; epicPlan?: string },
): Promise<{ scope: string; epicPlan?: string }> {
    const requested = { scope: params.scope, ...(params.epicPlan !== undefined && { epicPlan: params.epicPlan }) };
    const state = await loadOwnedState(redis, params, params.workEpoch);
    if (!state) return requested;

    if (state.originalScopeIsEpic === true) {
        const scope = state.originalScope ?? '';
        if (params.epicPlan === undefined) return { scope, epicPlan: state.originalScopeEpicPlan ?? '' };
        // Keep the latest resolved progress for a later cycle whose plan cannot be read.
        if (state.originalScopeEpicPlan !== params.epicPlan) {
            await saveOwnedState(redis, { ...state, originalScopeEpicPlan: params.epicPlan }, params.workEpoch);
        }
        return { scope, epicPlan: params.epicPlan };
    }

    if (params.epicPlan !== undefined) {
        Object.assign(state, { originalScope: params.scope, originalScopeIsEpic: true, originalScopeEpicPlan: params.epicPlan });
    } else if (state.originalScopeCaptured === true) {
        return { scope: state.originalScope ?? '' };
    } else {
        // Preserve populated legacy state; an empty legacy placeholder was not captured.
        state.originalScope ||= params.scope;
    }
    const saved = await saveOwnedState(redis, { ...state, originalScopeCaptured: true }, params.workEpoch);
    if (!saved) return requested;
    return { scope: state.originalScope ?? '', ...(params.epicPlan !== undefined && { epicPlan: params.epicPlan }) };
}
