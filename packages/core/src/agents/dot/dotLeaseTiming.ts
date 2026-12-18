import type { Knex } from 'knex';

export const DOT_IMPLEMENTATION_START_ACK_MS = 60_000;
export const DOT_LEASE_MS = 5 * 60_000;

export function startAckMode(requested: boolean | undefined, reviewsOnly: boolean | undefined, supported: boolean) {
    if (!requested || reviewsOnly) return 'legacy';
    if (!supported) throw new Error('Dot implementation start confirmation is not available');
    return 'confirm';
}

/** Calculated in the same SQL update that takes or replaces the lease. */
export function dotClaimTiming(db: Knex,
    { now, reviews, startAckSupported, mode }: { now: number; reviews: boolean; startAckSupported: boolean; mode: 'legacy' | 'confirm' },
) {
    // Only the first successful review claim converts its wait deadline to a result deadline.
    const expiry = reviews ? "case when state = 'awaiting' and attempts = 0 then ? + review_result_timeout_ms else work_expires_at end" : 'work_expires_at';
    const bindings = reviews ? [now] : [];
    return {
        ...(reviews && { work_expires_at: db.raw(expiry, bindings) }),
        lease_expires_at: mode === 'confirm'
            ? db.raw(`min(${expiry}, case when kind = 'execute' then ? else ? end)`,
                [...bindings, now + DOT_IMPLEMENTATION_START_ACK_MS, now + DOT_LEASE_MS])
            : db.raw(`min(${expiry}, ?)`, [...bindings, now + DOT_LEASE_MS]),
        ...(startAckSupported && { implementation_start_pending: mode === 'confirm'
            ? db.raw("case when kind = 'execute' then 1 else null end") : null }),
    };
}

export function confirmingDotProgress(db: Knex, now: number) {
    return {
        lease_expires_at: db.raw(`case when implementation_start_pending = 1
            then min(work_expires_at, ?) else lease_expires_at end`, [now + DOT_LEASE_MS]),
        implementation_start_pending: null,
    };
}

export function dotWorkLeaseState<T extends string>(
    row: { state: T; work_expires_at: number; lease_expires_at: number | null; implementation_start_pending?: number | null }, now: number,
): Exclude<T, 'awaiting'> | 'pending' | 'expired' {
    const { state } = row;
    if (['awaiting', 'pending', 'leased'].includes(state) && row.work_expires_at <= now) return 'expired';
    if (state === 'leased' && row.implementation_start_pending === 1 && row.lease_expires_at !== null && row.lease_expires_at <= now) return 'pending';
    return state === 'awaiting' ? 'pending' : state as Exclude<T, 'awaiting'>;
}
