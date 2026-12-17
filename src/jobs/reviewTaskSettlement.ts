import type { TaskStateData } from '@propr/core';

export const REVIEW_PROCESSOR_SETTLES = 'review_processor' as const;
export const REVIEW_SETTLEMENT_ID = 'reviewSettlementId';

export interface ReviewTaskSettlement {
    state: 'completed' | 'failed';
    id: string;
}

/** A completed BullMQ receipt has no authority to settle a review already owned by its processor. */
export function reviewProcessorReceipt<T extends { status: string }>(result: T) {
    return { ...result, taskStateFinalization: REVIEW_PROCESSOR_SETTLES };
}

/** Match the actual terminal history entry, not merely the terminal phase. */
export function ownsReviewTaskSettlement(task: TaskStateData | null, settlement: ReviewTaskSettlement): boolean {
    const entry = task?.history.at(-1);
    return task?.state === settlement.state && entry?.state === settlement.state
        && entry.metadata?.[REVIEW_SETTLEMENT_ID] === settlement.id;
}
