import { createHash } from 'node:crypto';
import { getActionCounts } from '@propr/shared';
import type { UltrafixCommandMeta } from '@propr/core';
import type { UltrafixAction, UltrafixLoopState } from './ultrafixOrchestrationService.js';

/**
 * Deterministic queue identity for one Ultrafix step. The epoch scopes it to the
 * owning automatic work and the step number separates later cycles in that epoch,
 * so concurrent resume triggers for the same step collapse into one job.
 *
 * The readable prefix is joined with `-`, which owner and repository names may
 * also contain (`acme-tools/web` vs `acme/tools-web`), so the suffix hashes the
 * structured tuple to keep one PR's step from matching another repository's.
 */
export function getUltrafixStepJobId(
    owner: string,
    repo: string,
    pullRequestNumber: number,
    step: { action: UltrafixAction; workEpoch: number; stepNumber: number },
): string {
    const identity = createHash('sha256')
        .update(JSON.stringify([owner, repo, pullRequestNumber, step.action, step.workEpoch, step.stepNumber]))
        .digest('hex')
        .slice(0, 32);
    return `pr-comments-batch-${owner}-${repo}-${pullRequestNumber}-ultrafix-${step.action}-${step.workEpoch}-${step.stepNumber}-${identity}`;
}

/**
 * Ordinal of the next step for `action` (completed steps of that action + 1).
 * Automatic validation belongs to its completed review, including when every
 * finding was declined and no fix ran. Preserve legacy manual queue IDs.
 */
export function getNextStepNumber(state: UltrafixLoopState, action: UltrafixAction): number {
    const { reviewCount, fixCount } = getActionCounts(state);
    if (action === 'validate' && state.autoOpenStartup) return reviewCount;
    return (action === 'review' ? reviewCount : fixCount) + 1;
}

export interface AutoOpenStepMeta {
    workEpoch?: number;
    autoOpenReceiptId?: string;
    autoOpenStepId?: string;
}

/** A queue replacement may have a new physical ID, but never a new logical step
 * identity. Advance only the next unconsumed action ordinal of this owned loop. */
export function matchesAutoOpenStep(state: UltrafixLoopState, action: unknown, meta: AutoOpenStepMeta | undefined): boolean {
    const startup = state.autoOpenStartup;
    if (!startup || !meta || meta.autoOpenReceiptId !== startup.jobId || meta.workEpoch !== state.workEpoch) return false;
    if (action !== 'review' && action !== 'fix' && action !== 'validate') return false;
    if (state.reviewCount === 0 && action !== 'review') return false;
    if (action === 'validate' && state.lastAction !== 'review') return false;
    return meta.autoOpenStepId === getUltrafixStepJobId(state.owner, state.repo, state.pr, {
        action, workEpoch: state.workEpoch, stepNumber: getNextStepNumber(state, action),
    });
}

/** Legacy/manual commands do not carry startup lineage; an automatic-owned
 * callback must instead prove that its admitted logical step remains current. */
export function hasAutoOpenLineage(meta: AutoOpenStepMeta | null | undefined): boolean {
    return Boolean(meta?.autoOpenReceiptId || meta?.autoOpenStepId);
}

export function permitsAutoOpenStep(state: UltrafixLoopState, action: unknown, meta: AutoOpenStepMeta | null | undefined): boolean {
    if (!state.autoOpenStartup) return !hasAutoOpenLineage(meta);
    return state.autoOpenStartup.phase === 'admitted' && matchesAutoOpenStep(state, action, meta ?? undefined);
}

/** Freeze a deferred action's own identity, never the action that completed before it. */
export function metaForDeferredStep(state: UltrafixLoopState, action: UltrafixAction, meta: UltrafixCommandMeta | undefined): UltrafixCommandMeta | undefined {
    if (!state.autoOpenStartup || !meta) return meta;
    return { ...meta, autoOpenReceiptId: state.autoOpenStartup.jobId, autoOpenStepId: getUltrafixStepJobId(state.owner, state.repo, state.pr, { action, workEpoch: state.workEpoch, stepNumber: getNextStepNumber(state, action) }) };
}

/** Attach logical identity without modifying ordinary manual command metadata. */
export function withAutoOpenStepId(meta: UltrafixCommandMeta | undefined, jobId: string): UltrafixCommandMeta | undefined {
    return meta?.autoOpenReceiptId ? { ...meta, autoOpenStepId: jobId } : meta;
}
