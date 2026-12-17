const REVIEW_PROCESSOR_SETTLES = 'review_processor' as const;

/** A completed BullMQ receipt has no authority to settle a review already owned by its processor. */
export function reviewProcessorReceipt<T extends { status: string }>(result: T) {
    return { ...result, taskStateFinalization: REVIEW_PROCESSOR_SETTLES };
}

export function isReviewProcessorReceipt(value: unknown): boolean {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        && Object.hasOwn(value, 'taskStateFinalization')
        && 'taskStateFinalization' in value
        && value.taskStateFinalization === REVIEW_PROCESSOR_SETTLES;
}
