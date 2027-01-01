import { ultrafixPinLabels } from '@propr/shared';
import type { Redis } from 'ioredis';
import type { PullRequestStatusUltrafix } from './pullRequestStatus.js';

export function parseStatusJson(value: unknown): Record<string, unknown> {
    if (value && typeof value === 'object') return value as Record<string, unknown>;
    if (typeof value !== 'string') return {};
    try {
        const parsed: unknown = JSON.parse(value);
        return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
    } catch {
        return {};
    }
}

/** Ultrafix keeps its loop state, and any CI wait, under these Redis keys. */
export function ultrafixStatusKeys(owner: string, repo: string, prNumber: number): { state: string; ciWait: string } {
    return { state: `ultrafix:state:${owner}:${repo}:${prNumber}`, ciWait: `ultrafix:ci-wait:${owner}:${repo}:${prNumber}` };
}

export async function loadUltrafix(redis: Pick<Redis, 'get'> | null | undefined, owner: string, repo: string, prNumber: number): Promise<PullRequestStatusUltrafix | null> {
    if (!redis) return null;
    const keys = ultrafixStatusKeys(owner, repo, prNumber);
    const [rawState, rawWait] = await Promise.all([redis.get(keys.state), redis.get(keys.ciWait)]);
    const state = parseStatusJson(rawState);
    if (!rawState || typeof state.goal !== 'number') return null;
    const number = (value: unknown, fallback: number): number => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
    const text = (value: unknown): string | null => typeof value === 'string' ? value : null;
    const pinnedRoles = ultrafixPinLabels(state.pins);
    const pending = Boolean(state.reviewCompletionClaim);
    return {
        ...(pinnedRoles && { pinnedRoles }),
        active: state.active === true || pending,
        cycleCount: number(state.cycleCount, 0),
        maxCycles: number(state.maxCycles, 0),
        goal: state.goal,
        completionStatus: !pending && (state.completionStatus === 'succeeded' || state.completionStatus === 'failed') ? state.completionStatus : null,
        completionReason: text(state.completionReason),
        finalScore: typeof state.finalScore === 'number' ? state.finalScore : null,
        finalCycle: typeof state.finalCycle === 'number' && Number.isFinite(state.finalCycle) ? state.finalCycle : null,
        completedAt: text(state.completedAt),
        waitingForCi: state.active === true && Boolean(rawWait),
    };
}
