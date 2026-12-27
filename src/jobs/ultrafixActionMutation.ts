import { getActionCounts } from '@propr/shared';
import type { UltrafixAction, UltrafixLoopState } from './ultrafixOrchestrationService.js';
import { permitsAutoOpenStep, type AutoOpenStepMeta } from './ultrafixStepIdentity.js';
import { recordFinalFix } from './ultrafixFinalReview.js';
import { settleSelectedFindings, type UltrafixDeclinedFinding, type UltrafixUnresolvedFinding } from './ultrafixFindingDisputes.js';
import { recordValidationStep, type UltrafixValidationResult } from './ultrafixValidationStep.js';

export interface RecordUltrafixActionParams {
    owner: string; repo: string; pr: number; action: UltrafixAction; workEpoch?: number; publishedFixCommit?: string;
    /** The logical step which completed, not a physical replacement queue ID. */
    stepMeta?: AutoOpenStepMeta;
    declinedFindings?: readonly UltrafixDeclinedFinding[]; unresolvedFindings?: readonly UltrafixUnresolvedFinding[]; validation?: UltrafixValidationResult;
}

/** Legacy manual loops keep their epoch rules; an automatic-open completion
 * must also own its unconsumed logical step in an active admitted state. */
export function canRecordCompletedAction(state: UltrafixLoopState, params: RecordUltrafixActionParams): boolean {
    const { workEpoch, action, stepMeta } = params;
    return (workEpoch === undefined || state.workEpoch === workEpoch)
        && permitsAutoOpenStep(state, action, stepMeta)
        && (!state.autoOpenStartup || (state.active && workEpoch !== undefined));
}

/** Apply one completed action to a fresh state snapshot. Persistence decides
 * whether this mutation is still permitted; a CAS failure discards it. */
export function applyCompletedAction(state: UltrafixLoopState, params: RecordUltrafixActionParams): void {
    const { action } = params;
    const { reviewCount, fixCount } = getActionCounts(state);
    state.lastAction = action;
    state.lastActionTimestamp = new Date().toISOString();
    state.reviewCount = reviewCount + (action === 'review' ? 1 : 0);
    if (action === 'fix') delete state.pendingInstructionFix;
    state.fixCount = fixCount + (action === 'fix' ? 1 : 0);
    state.cycleCount = Math.min(state.reviewCount, state.fixCount);
    recordFinalFix(state, action, params.publishedFixCommit);
    if (action === 'fix' && state.findingLifecycle) settleSelectedFindings(state.findingLifecycle, params.declinedFindings, params.unresolvedFindings);
    recordValidationStep(state, action, params.declinedFindings, params.validation);
}
