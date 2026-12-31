import type { UpToDateRedis } from './autoMergeUpToDateRetry.js';
import type { UpToDateTarget, UpToDateSettings } from './autoMergeUpToDate.js';
import { keys, UPDATE_TURN_TTL_SECONDS } from './autoMergeUpdateTurn.js';

const HOUR_MS = 60 * 60_000;
/** A requested update that has not produced a new head yet is not requested again for this long. */
export const BRANCH_UPDATE_PENDING_MS = 10 * 60_000;
export const MARKER_TTL_SECONDS = 24 * 60 * 60;

export interface BranchUpdateMarker {
    fromHead: string;
    baseSha?: string;
    requestedAt: number;
    requestId?: string;
}

function parseJson<T>(raw: string | null): T | null {
    if (!raw) return null;
    try {
        return JSON.parse(raw) as T;
    } catch {
        return null;
    }
}

export async function readMarker(redis: UpToDateRedis, key: string, strict = false): Promise<{ marker: BranchUpdateMarker; raw: string } | null> {
    const raw = await redis.get(key);
    const marker = parseJson<BranchUpdateMarker>(raw);
    if (raw !== null && marker && typeof marker.fromHead === 'string' && Number.isFinite(marker.requestedAt)) return { marker, raw };
    if (strict && raw !== null) throw new Error('Invalid branch update marker');
    return null;
}

export async function recentUpdates(redis: UpToDateRedis, key: string, now: number): Promise<number[]> {
    const stored = parseJson<unknown>(await redis.get(key));
    return Array.isArray(stored) ? stored.filter((at): at is number => typeof at === 'number' && now - at < HOUR_MS && at <= now) : [];
}

export async function countUpdate(redis: UpToDateRedis, key: string, now: number): Promise<void> {
    const updates = [...await recentUpdates(redis, key, now), now];
    await redis.set(key, JSON.stringify(updates), 'EX', HOUR_MS / 1000);
}

/** Reserve the exact marker and update budget before sending a request. A
 * crash or lost response after the PUT cannot leave an unmarked new head. */
const RESERVE_PENDING_UPDATE_SCRIPT = `
if redis.call('get', KEYS[1]) ~= ARGV[1] or redis.call('get', KEYS[2]) ~= ARGV[2] then return 0 end
if (redis.call('get', KEYS[3]) or '') ~= ARGV[3] then return 0 end
if KEYS[5] and redis.call('get', KEYS[5]) ~= ARGV[8] then return 0 end
redis.call('set', KEYS[3], ARGV[4], 'EX', ARGV[5])
redis.call('set', KEYS[4], ARGV[6], 'EX', ARGV[7])
return 1
`;

const RENEW_PENDING_TURN_SCRIPT = `
if redis.call('get', KEYS[1]) ~= ARGV[1] or redis.call('get', KEYS[2]) ~= ARGV[2] or redis.call('get', KEYS[3]) ~= ARGV[3] then return 0 end
return redis.call('expire', KEYS[2], ARGV[4])
`;

export function durableUpdateEnabled(target: UpToDateTarget, settings: UpToDateSettings): boolean {
    return target.updateBeforeCi === true || settings.updateBeforeCi === true;
}

function pendingMarkerBlocks(target: UpToDateTarget, marker: BranchUpdateMarker, now: number): boolean {
    return (target.updateBeforeCi === true && marker.fromHead !== target.headSha)
        || (marker.fromHead === target.headSha && now - marker.requestedAt < BRANCH_UPDATE_PENDING_MS);
}

export interface PendingUpdateIntent { raw: string; previousRaw: string | null }

export async function reservePendingUpdate(redis: UpToDateRedis, target: UpToDateTarget, input: { settings: UpToDateSettings; baseSha?: string; now: number; proof?: { key: string; value: string; confirm(): Promise<boolean> } }): Promise<PendingUpdateIntent | null> {
    const { owner, repo, prNumber, headSha, mergeOwnershipToken } = target;
    if (!mergeOwnershipToken || !input.baseSha) return null;
    const k = keys(owner, repo, prNumber);
    const old = await readMarker(redis, k.marker, true);
    if (old && pendingMarkerBlocks(target, old.marker, input.now)) return null;
    const attempts = await recentUpdates(redis, k.updates, input.now);
    if (attempts.length >= input.settings.maxBranchUpdatesPerHour) return null;
    const raw = JSON.stringify({ fromHead: headSha, baseSha: input.baseSha, requestedAt: input.now, requestId: mergeOwnershipToken } satisfies BranchUpdateMarker);
    if (input.proof && !await input.proof.confirm()) return null;
    const guard = input.proof;
    const reserved = Number(await redis.eval(RESERVE_PENDING_UPDATE_SCRIPT, guard ? 5 : 4, k.merging, k.turn, k.marker, k.updates,
        ...(guard ? [guard.key] : []), mergeOwnershipToken, String(prNumber), old?.raw ?? '', raw, MARKER_TTL_SECONDS,
        JSON.stringify([...attempts, input.now]), HOUR_MS / 1000, ...(guard ? [guard.value] : [])));
    // Only a same-head retry might race a still-unobserved previous acceptance.
    // A different head already completed the old request's observation; normal
    // green-CI retries must retain the usual 422 resolver behavior.
    return reserved === 1 ? { raw, previousRaw: old?.marker.fromHead === headSha ? old.raw : null } : null;
}

/** A successful response renews only its own still-current receipt and turn. */
export async function renewPendingUpdateTurn(redis: UpToDateRedis, target: UpToDateTarget, raw: string): Promise<void> {
    const k = keys(target.owner, target.repo, target.prNumber);
    if (!target.mergeOwnershipToken) return;
    await redis.eval(RENEW_PENDING_TURN_SCRIPT, 3, k.merging, k.turn, k.marker, target.mergeOwnershipToken, String(target.prNumber), raw, UPDATE_TURN_TTL_SECONDS);
}

/** Only explicit HTTP rejections known not to accept an update clear the
 * receipt. Timeouts, lost acknowledgements and server errors stay pending. */
export function definiteUpdateRejection(error: unknown): boolean {
    const status = (error as { status?: number } | null)?.status;
    return typeof status === 'number' && [400, 401, 403, 404, 405, 409, 410, 422, 429].includes(status);
}

const RESTORE_PENDING_UPDATE_SCRIPT = `
if redis.call('get', KEYS[1]) ~= ARGV[1] or redis.call('get', KEYS[2]) ~= ARGV[2] then return 0 end
redis.call('set', KEYS[2], ARGV[3], 'EX', ARGV[4])
return 1
`;

export async function restorePriorPendingUpdate(redis: UpToDateRedis, target: UpToDateTarget, intent: PendingUpdateIntent): Promise<boolean> {
    if (!target.mergeOwnershipToken || !intent.previousRaw) return false;
    const k = keys(target.owner, target.repo, target.prNumber);
    return Number(await redis.eval(RESTORE_PENDING_UPDATE_SCRIPT, 2, k.merging, k.marker,
        target.mergeOwnershipToken, intent.raw, intent.previousRaw, MARKER_TTL_SECONDS)) === 1;
}
