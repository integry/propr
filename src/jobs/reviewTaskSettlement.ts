import type { TaskStateData } from '@propr/core';

export const REVIEW_SETTLEMENT_ID = 'reviewSettlementId';

export interface ReviewTaskSettlement {
    state: 'completed' | 'failed';
    id: string;
}

/** Match the actual terminal history entry, not merely the terminal phase. */
export function ownsReviewTaskSettlement(task: TaskStateData | null, settlement: ReviewTaskSettlement): boolean {
    const entry = task?.history.at(-1);
    return task?.state === settlement.state && entry?.state === settlement.state
        && entry.metadata?.[REVIEW_SETTLEMENT_ID] === settlement.id;
}
