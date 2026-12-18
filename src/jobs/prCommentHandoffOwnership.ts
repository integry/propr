import type { Redis } from 'ioredis';
import { HANDOFF_ACTIVE, loadFollowupHandoff, type FollowupHandoffRecord } from './followupHandoffStore.js';

/** The slice of processing state the turn and its recovery share. */
export interface HandoffCarrier {
    followupHandoff?: FollowupHandoffRecord | null;
    /** After loss or failed verification, this worker cannot publish or clean up the worktree. */
    followupHandoffOwnershipLost?: boolean;
}

export class FollowupHandoffOwnershipLostError extends Error {
    constructor(reason: string, cause?: unknown) {
        super(`Follow-up publication handoff ownership was lost (${reason}); stopping before further publication`, { cause });
        this.name = 'FollowupHandoffOwnershipLostError';
    }
}

export function sameActiveFollowupHandoffOwner(expected: FollowupHandoffRecord, fresh: FollowupHandoffRecord | undefined): fresh is FollowupHandoffRecord {
    return Boolean(fresh && fresh.task_id === expected.task_id && fresh.incarnation === expected.incarnation
        && fresh.status === HANDOFF_ACTIVE && fresh.lock_token === expected.lock_token
        && fresh.successor_task_id === expected.successor_task_id);
}

export function loseFollowupHandoffOwnership(state: HandoffCarrier, reason: string, cause?: unknown): never {
    state.followupHandoff = null;
    state.followupHandoffOwnershipLost = true;
    throw new FollowupHandoffOwnershipLostError(reason, cause);
}

/**
 * Read both ownership records without checkpointing the unpushed merge. The
 * last Redis read narrows the compare-to-send gap, but is not atomic with Git.
 */
export async function assertFollowupHandoffOwnsPublication(
    state: HandoffCarrier, redis: Pick<Redis, 'get'>, lockKey: string, lockToken: string,
): Promise<void> {
    if (state.followupHandoffOwnershipLost) throw new FollowupHandoffOwnershipLostError('handoff_ownership_already_lost');
    const record = state.followupHandoff;
    if (!record || record.lock_key !== lockKey || record.lock_token !== lockToken) {
        loseFollowupHandoffOwnership(state, 'handoff_owner_missing_before_push');
    }
    let fresh: FollowupHandoffRecord | undefined;
    try { fresh = await loadFollowupHandoff({}, record); }
    catch (error) { loseFollowupHandoffOwnership(state, 'handoff_read_failed_before_push', error); }
    if (!sameActiveFollowupHandoffOwner(record, fresh) || fresh.lock_key !== lockKey) {
        loseFollowupHandoffOwnership(state, fresh ? 'handoff_record_changed' : 'handoff_record_missing');
    }
    let lease: string | null;
    try { lease = await redis.get(lockKey); }
    catch (error) { loseFollowupHandoffOwnership(state, 'pr_lease_read_failed_before_push', error); }
    if (lease !== lockToken) loseFollowupHandoffOwnership(state, 'pr_lease_changed_before_push');
}
