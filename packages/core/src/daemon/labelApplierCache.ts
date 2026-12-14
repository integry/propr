import type { Logger } from 'pino';
import type { PaginatedOctokitInstance } from '../auth/githubAuth.js';
import { readTriggerApplicationEvidence, type TriggerEvidence } from './triggerApplicationEvidence.js';

// Cache resolved label-applier per issue to avoid N+1 timeline API calls on
// every poll cycle. Keyed by "owner/repo#number:updatedAt:labels" so the entry
// is invalidated whenever the issue changes.
const labelApplierCache = new Map<string, { evidence: TriggerEvidence; expiresAt: number }>();
const LABEL_APPLIER_CACHE_MAX = 500;
// Stale evidence (no reapplication after the stale marker) may only reflect
// timeline lag behind the issue's updatedAt, so it is rechecked periodically.
const STALE_EVIDENCE_CACHE_TTL_MS = 5 * 60 * 1000;

function getLabelApplierCacheKey(opts: { owner: string; repo: string; issueNumber: number; updatedAt: string; targetLabels: string[]; staleMarkers: string[]; appliedMarkers?: string[] }): string {
    return `${opts.owner}/${opts.repo}#${opts.issueNumber}:${opts.updatedAt}:${opts.targetLabels.join(',')}:${opts.staleMarkers.join(',')}:${(opts.appliedMarkers ?? []).join(',')}`;
}

export async function resolveLabelApplierCached(opts: {
    octokit: PaginatedOctokitInstance;
    owner: string;
    repo: string;
    issueNumber: number;
    updatedAt: string;
    targetLabels: string[];
    staleMarkers: string[];
    appliedMarkers?: string[];
    log?: Logger;
}): Promise<TriggerEvidence | null> {
    const cacheKey = getLabelApplierCacheKey(opts);
    const cached = labelApplierCache.get(cacheKey);
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached.evidence;

    try {
        // Let API errors propagate to here. Errors must NOT be cached because
        // the cache key only rotates when the issue's updatedAt changes, which
        // would stall the issue indefinitely after a transient failure.
        const result = await readTriggerApplicationEvidence(opts);
        // Only cache resolved actors. A missing actor from a successful timeline
        // lookup means the labeled event isn't visible yet (GitHub timeline
        // eventual consistency). Caching it would stall the issue until
        // updatedAt changes, since that's the only thing that rotates the cache key.
        if (result.actor !== null) {
            // FIFO eviction — oldest-inserted key is dropped (not LRU).
            labelApplierCache.delete(cacheKey);
            if (labelApplierCache.size >= LABEL_APPLIER_CACHE_MAX) {
                const first = labelApplierCache.keys().next().value;
                if (first !== undefined) labelApplierCache.delete(first);
            }
            labelApplierCache.set(cacheKey, {
                evidence: result,
                expiresAt: !result.activeApplicationId || result.staleSinceApplied || result.orderingUnverified || result.appliedMarkerUnseen
                    ? Date.now() + STALE_EVIDENCE_CACHE_TTL_MS : Infinity,
            });
        }
        return result;
    } catch (err) {
        // Transient API error (rate limit, network blip). Return null but do NOT
        // cache so the issue is retried on the next poll cycle. The caller fails
        // closed when actor identity is required for whitelist authorization.
        opts.log?.warn(
            { owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber, error: (err as Error).message },
            'Timeline API lookup failed — actor unknown. Will retry on next poll.'
        );
        return null;
    }
}
