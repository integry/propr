import { ultrafixHistoryPins } from '@propr/shared';
import type { Logger } from 'pino';
import type { UltrafixOutcome } from '@propr/shared';
import type { UltrafixCommandMeta, WorkerStateManager } from '@propr/core';
import { TaskStates, db } from '@propr/core';
import { ownsReviewTaskSettlement, REVIEW_SETTLEMENT_ID, type ReviewTaskSettlement } from './reviewTaskSettlement.js';

interface ContinuationMetaInput {
    continued: boolean;
    reason: string;
    nextAction?: string;
    score?: number | null;
    cycleCount?: number;
    deferred?: boolean;
    outcome?: UltrafixOutcome;
    goal?: number;
    maxCycles?: number;
    blockingChecks?: string[];
}

export function buildUltrafixHistoryMeta(
    ultrafixMeta: UltrafixCommandMeta,
    ufState: { cycleCount?: number; reviewCount?: number; fixCount?: number; goal?: number | string; maxCycles?: number } | null,
    action?: string,
): Record<string, unknown> {
    const cycle = action === 'review' ? (ufState?.reviewCount ?? ufState?.cycleCount ?? 0) + 1
        : action === 'fix' ? (ufState?.fixCount ?? ufState?.cycleCount ?? 0) + 1
        : (ufState?.cycleCount ?? 0) + 1;
    return { ...ultrafixHistoryPins(ultrafixMeta), ultrafixCycle: cycle, ultrafixGoal: ultrafixMeta.goal ?? ufState?.goal,
        ultrafixCycleCount: ufState?.cycleCount ?? 0, ultrafixMaxCycles: ultrafixMeta.maxCycles ?? ufState?.maxCycles };
}

export function buildContinuationMeta(r: ContinuationMetaInput, ultrafixMeta?: UltrafixCommandMeta): Record<string, unknown> {
    return { ...ultrafixHistoryPins(ultrafixMeta), ...(r.score != null && { ultrafixScore: r.score }),
        ...(r.cycleCount != null && { ultrafixCycleCount: r.cycleCount }),
        ...(r.nextAction && { ultrafixNextAction: r.nextAction }), ...(r.deferred && { ultrafixDeferred: true, ultrafixDeferralReason: r.reason }),
        ...(r.blockingChecks?.length && { ultrafixBlockingChecks: r.blockingChecks }),
        ...(!r.continued && { ultrafixStopReason: r.reason }), ...(r.outcome && { ultrafixOutcome: r.outcome }),
        ...((r.goal ?? ultrafixMeta?.goal) != null && { ultrafixGoal: r.goal ?? ultrafixMeta?.goal }),
        ...((r.maxCycles ?? ultrafixMeta?.maxCycles) != null && { ultrafixMaxCycles: r.maxCycles ?? ultrafixMeta?.maxCycles }) };
}

export async function patchUltrafixContinuationMeta(
    stateManager: WorkerStateManager,
    task: string | { taskId: string; settlement: ReviewTaskSettlement },
    continuationMeta: Record<string, unknown>, correlatedLogger: Logger,
): Promise<void> {
    const { taskId, settlement } = typeof task === 'string' ? { taskId: task, settlement: undefined } : task;
    const terminalState = settlement?.state ?? TaskStates.COMPLETED;
    try {
        const updated = await stateManager.updateHistoryMetadata(taskId, terminalState, continuationMeta,
            settlement ? { key: REVIEW_SETTLEMENT_ID, value: settlement.id } : undefined);
        if (settlement && !ownsReviewTaskSettlement(updated, settlement)) return;
    } catch (e) {
        correlatedLogger.warn({ error: (e as Error).message, taskId }, 'Failed to patch ultrafix metadata into Redis history entry');
        if (settlement) return;
    }
    try {
        const rows = db('task_history').where({ task_id: taskId, state: terminalState });
        if (settlement) rows.whereRaw('json_extract(metadata, ?) = ?', [`$.${REVIEW_SETTLEMENT_ID}`, settlement.id]);
        const row = await rows.orderBy('timestamp', 'desc').first();
        if (row) {
            const existing = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata ?? {});
            const update = db('task_history').where({ history_id: row.history_id });
            // Do not overwrite another writer's metadata even on the acknowledged row.
            if (settlement) update.where({ metadata: row.metadata });
            await update.update({ metadata: JSON.stringify({ ...existing, ...continuationMeta }) });
        }
    } catch (e) {
        correlatedLogger.warn({ error: (e as Error).message, taskId }, 'Failed to patch ultrafix metadata into SQLite history entry');
    }
}
