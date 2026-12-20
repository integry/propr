import type { Knex } from 'knex';
import { DOT_REVIEW_CLAIM_WINDOW_MS } from '@propr/shared';
import type { DotAgentWorkSubmission } from './DotAgentQueue.js';
import { implementationFence } from './dotImplementationValidation.js';

export const DOT_IMPLEMENTATION_START_ACK_MS = 60_000;
export const DOT_LEASE_MS = 5 * 60_000;
export const DOT_MAX_RESULT_TIMEOUT_MS = 60 * 60_000;
const PENDING_START = 'start-v1:';
const PENDING_VALIDATED_START = 'start-impl-v1:';

/** Pending reservation encodings fit the existing 64-character column and are
 * not accepted as active leases by either earlier encoding. Authenticated
 * inspecting progress installs the matching active encoding atomically. */
export function dotLeaseFences(digest: string) {
    const encoded = Buffer.from(digest, 'hex').toString('base64url');
    return { digest, validated: implementationFence(digest),
        pending: PENDING_START + encoded, pendingValidated: PENDING_VALIDATED_START + encoded };
}

type DotLeaseFences = ReturnType<typeof dotLeaseFences>;
type StartMode = 'legacy' | 'confirm';

export function dotClaimLeaseHash(db: Knex,
    { fences, mode, validated }: { fences: DotLeaseFences; mode: StartMode; validated?: boolean }) {
    const execute = mode === 'confirm' ? fences.pending : fences.digest;
    const pinned = validated ? (mode === 'confirm' ? fences.pendingValidated : fences.validated) : execute;
    if (execute === fences.digest && pinned === fences.digest) return fences.digest;
    return db.raw("case when kind <> 'execute' then ? when base_sha is not null then ? else ? end", [fences.digest, pinned, execute]);
}

export function startAckMode(requested: boolean | undefined, reviewsOnly: boolean | undefined, supported: boolean) {
    if (!requested || reviewsOnly) return 'legacy';
    if (!supported) throw new Error('Dot implementation start confirmation is not available');
    return 'confirm';
}

/** Calculated in the same SQL update that takes or replaces the lease. */
export function dotClaimTiming(db: Knex,
    { now, reviews, startAckSupported, mode }: { now: number; reviews: boolean; startAckSupported: boolean; mode: StartMode },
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

export function confirmingDotProgress(db: Knex,
    { fences, entry, maxProgress }: { fences: DotLeaseFences; entry: { stage: string; message: string; at: number }; maxProgress: number }) {
    // All RHS expressions observe the same pre-update lease. The nullable
    // column gates schema support but may be stale after an older API reclaims.
    // Retry an identical initial acknowledgment without replacing later progress.
    const replay = "json_extract(progress_json, '$[0].implementationStartAck') = 1 and json_extract(progress_json, '$[0].message') = ?";
    return {
        acceptance: db.raw(`(json_array_length(progress_json) < ? or (${replay}))`, [maxProgress, entry.message]),
        fields: {
            progress_json: db.raw(`case when lease_hash in (?, ?) then json_insert(progress_json, '$[#]', json(?))
                when ${replay} then progress_json else json_insert(progress_json, '$[#]', json(?)) end`,
            [fences.pending, fences.pendingValidated, JSON.stringify({ ...entry, implementationStartAck: true }), entry.message, JSON.stringify(entry)]),
            lease_hash: db.raw('case lease_hash when ? then ? when ? then ? else lease_hash end',
                [fences.pending, fences.digest, fences.pendingValidated, fences.validated]),
            lease_expires_at: db.raw(`case when lease_hash in (?, ?)
                then min(work_expires_at, ?) else lease_expires_at end`, [fences.pending, fences.pendingValidated, entry.at + DOT_LEASE_MS]),
            implementation_start_pending: null,
        },
    };
}

export function dotWorkLeaseState<T extends string>(
    row: { state: T; work_expires_at: number; lease_expires_at: number | null; lease_hash: string | null }, now: number,
): Exclude<T, 'awaiting'> | 'pending' | 'expired' {
    const { state } = row;
    if (['awaiting', 'pending', 'leased'].includes(state) && row.work_expires_at <= now) return 'expired';
    const pending = row.lease_hash?.startsWith(PENDING_START) || row.lease_hash?.startsWith(PENDING_VALIDATED_START);
    if (state === 'leased' && pending && row.lease_expires_at !== null && row.lease_expires_at <= now) return 'pending';
    return state === 'awaiting' ? 'pending' : state as Exclude<T, 'awaiting'>;
}

export function checkWorkTiming(work: DotAgentWorkSubmission): void {
    if (work.reviewResultTimeoutMs === undefined) {
        if (work.reviewOwner !== undefined || !Number.isSafeInteger(work.expiresAt) || work.expiresAt < 1) throw new TypeError('Invalid Dot work request');
    } else if (work.expiresAt !== undefined || work.kind !== 'analyze' || !work.prNumber || !work.baseSha || work.responseFormat !== 'text'
        || !Number.isSafeInteger(work.reviewResultTimeoutMs) || work.reviewResultTimeoutMs < 1_000 || work.reviewResultTimeoutMs > DOT_MAX_RESULT_TIMEOUT_MS
        || (work.reviewOwner !== undefined && (!/^[a-f0-9]{64}$/.test(work.reviewOwner.key) || typeof work.reviewOwner.assertCurrent !== 'function'))) {
        throw new TypeError('Invalid scheduled Dot PR review');
    }
}

export function identityTiming(work: DotAgentWorkSubmission) {
    if (work.reviewResultTimeoutMs === undefined) return { work_expires_at: work.expiresAt };
    return { review_result_timeout_ms: work.reviewResultTimeoutMs, ...(work.reviewOwner && { review_request_key: work.reviewOwner.key }) };
}

export function admissionTiming(work: DotAgentWorkSubmission, now: number) {
    return work.reviewResultTimeoutMs === undefined ? { work_expires_at: work.expiresAt } : {
        review_result_timeout_ms: work.reviewResultTimeoutMs, state: 'awaiting' as const, work_expires_at: now + DOT_REVIEW_CLAIM_WINDOW_MS,
    };
}
