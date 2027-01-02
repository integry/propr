import type { Redis } from 'ioredis';
import type { AutoUltrafixOpenReceipt } from '@propr/core';
import type { UltrafixLoopState } from './ultrafixOrchestrationService.js';
import { completedUltrafixHeadKey, ULTRAFIX_COMPLETION_TTL_SECONDS, getUltrafixAutomaticWorkEpochKey, getUltrafixDeferredKey } from './ultrafixAutomaticWorkEpoch.js';
import { getUltrafixRearmRetryKey, ULTRAFIX_RESUME_INDEX_KEY, type UltrafixPrRef } from './ultrafixResumeIndex.js';

export interface AutoUltrafixStartup {
    receipt: AutoUltrafixOpenReceipt;
    jobId: string;
    phase: 'reserved' | 'label-uncertain' | 'label-confirmed' | 'enqueue-uncertain' | 'admitted' | 'failed';
    deadline: number;
}
export const AUTO_START_RETRY_REASON = 'automatic_open_startup_pending';
const stateKey = ({ owner, repo, pr }: UltrafixPrRef) => `ultrafix:state:${owner}:${repo}:${pr}`;
const epochKey = ({ owner, repo, pr }: UltrafixPrRef) => getUltrafixAutomaticWorkEpochKey(owner, repo, pr);
const retryKey = ({ owner, repo, pr }: UltrafixPrRef) => getUltrafixRearmRetryKey(owner, repo, pr);
// Stable GitHub ids survive slug renames and are never reused for another PR.
const admissionKey = ({ repositoryId, prId }: AutoUltrafixOpenReceipt) => `ultrafix:auto-open-admission:${repositoryId}:${prId}`;

const RESERVE = `
-- reserve automatic-open startup
if (redis.call('GET', KEYS[1]) or '0') ~= ARGV[4] or redis.call('EXISTS', KEYS[3], KEYS[4], KEYS[7]) ~= 0 then return 0 end
local prior = redis.call('GET', KEYS[5])
if prior and prior ~= KEYS[2] and prior ~= '1' and redis.call('EXISTS', prior) == 1 then return 0 end
local current = redis.call('GET', KEYS[2])
if current and cjson.decode(current).active ~= false then return 0 end
redis.call('INCR', KEYS[1])
redis.call('SET', KEYS[2], ARGV[1])
redis.call('SET', KEYS[3], ARGV[2])
redis.call('SET', KEYS[5], KEYS[2], 'EX', ARGV[5])
redis.call('SADD', KEYS[6], ARGV[3])
return 1`;

/** Reserve the next epoch and resume obligation together. The bounded stable-ID
 * pointer protects an existing loop across renames without blocking later runs. */
export async function reserveAutoUltrafixStartup(redis: Redis, state: UltrafixLoopState & { autoOpenStartup: AutoUltrafixStartup }): Promise<boolean> {
    const { owner, repo, pr, autoOpenStartup } = state;
    const identity = { owner, repo, pr };
    const retry = { ...identity, workEpoch: state.workEpoch, reason: AUTO_START_RETRY_REASON, savedAt: new Date().toISOString() };
    return Number(await redis.eval(RESERVE, 7, epochKey(identity), stateKey(identity), retryKey(identity),
        getUltrafixDeferredKey(owner, repo, pr), admissionKey(autoOpenStartup.receipt), ULTRAFIX_RESUME_INDEX_KEY,
        completedUltrafixHeadKey(identity, autoOpenStartup.receipt.head),
        JSON.stringify(state), JSON.stringify(retry), JSON.stringify([owner, repo, pr]), String(state.workEpoch - 1), String(ULTRAFIX_COMPLETION_TTL_SECONDS))) === 1;
}

export interface AutoStartupSnapshot { raw: string; state: UltrafixLoopState & { autoOpenStartup: AutoUltrafixStartup } }
export async function readAutoStartup(redis: Redis, identity: UltrafixPrRef): Promise<AutoStartupSnapshot | null> {
    const raw = await redis.get(stateKey(identity));
    if (!raw) return null;
    const state = JSON.parse(raw) as UltrafixLoopState;
    return state.autoOpenStartup ? { raw, state: { ...state, autoOpenStartup: state.autoOpenStartup } } : null;
}

const ADVANCE = `
-- transition automatic-open startup
if (redis.call('GET', KEYS[1]) or '0') ~= ARGV[1] or redis.call('GET', KEYS[2]) ~= ARGV[2] then return 0 end
if ARGV[4] == 'failed' then
    redis.call('INCR', KEYS[1])
    redis.call('DEL', KEYS[2], KEYS[4])
else
    redis.call('SET', KEYS[2], ARGV[3])
end
if ARGV[4] == 'admitted' or ARGV[4] == 'failed' then
    local retry = redis.call('GET', KEYS[3])
    if retry then
        local ok, value = pcall(cjson.decode, retry)
        if ok and value.reason == ARGV[5] and tostring(value.workEpoch) == ARGV[1] then redis.call('DEL', KEYS[3]) end
    end
end
return 1`;

/** Exact state CAS; the failed terminal transition also fences any queued work. */
export async function advanceAutoStartup(redis: Redis, snapshot: AutoStartupSnapshot, phase: AutoUltrafixStartup['phase'], reason?: string): Promise<AutoStartupSnapshot | null> {
    const { state, raw } = snapshot;
    const next = { ...state, autoOpenStartup: { ...state.autoOpenStartup, phase }, ...(phase === 'failed' && {
        workEpoch: state.workEpoch + 1, active: false, completionStatus: 'failed' as const,
        completionReason: reason ?? 'Automatic Ultrafix startup could not be verified; use /ultrafix to retry', completedAt: new Date().toISOString(),
    }) };
    const serialized = JSON.stringify(next);
    const advanced = Number(await redis.eval(ADVANCE, 4, epochKey(state), stateKey(state), retryKey(state), getUltrafixDeferredKey(state.owner, state.repo, state.pr),
        String(state.workEpoch), raw, serialized, phase, AUTO_START_RETRY_REASON));
    return advanced === 1 ? { raw: serialized, state: next } : null;
}

const DISCARD_SUPERSEDED = `
-- discard superseded automatic-open obligation
if (redis.call('GET', KEYS[1]) or '0') == ARGV[1] or redis.call('GET', KEYS[2]) ~= ARGV[2] then return 0 end
local retry = redis.call('GET', KEYS[3])
if retry then
    local ok, value = pcall(cjson.decode, retry)
    if ok and value.reason == ARGV[3] and tostring(value.workEpoch) == ARGV[1] then return redis.call('DEL', KEYS[3]) end
end
return 0`;

/** A manual takeover keeps its newer epoch/state. Discard only the old startup's retry. */
export async function discardSupersededAutoStartup(redis: Redis, snapshot: AutoStartupSnapshot): Promise<void> {
    const { state, raw } = snapshot;
    await redis.eval(DISCARD_SUPERSEDED, 3, epochKey(state), stateKey(state), retryKey(state), String(state.workEpoch), raw, AUTO_START_RETRY_REASON);
}
