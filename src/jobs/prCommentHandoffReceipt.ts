/** A relinquished queue delivery is not authority to finalize a task. */
export const FOLLOWUP_HANDOFF_OWNERSHIP_LOST = 'followup_handoff_ownership_lost';

export function isFollowupHandoffOwnershipLossReceipt(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const result = value as { status?: unknown; reason?: unknown };
    return result.status === 'skipped' && result.reason === FOLLOWUP_HANDOFF_OWNERSHIP_LOST;
}
