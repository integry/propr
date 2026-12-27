import type { Redis } from 'ioredis';
import type { UltrafixLoopState } from './ultrafixOrchestrationService.js';
import { completeDeferredAtState, loadDeferredContinuationSnapshot } from './ultrafixDeferredContinuationStore.js';
import { loadStateSnapshot } from './ultrafixResumeClaim.js';
import { getUltrafixAutomaticWorkEpoch } from './ultrafixAutomaticWorkEpoch.js';
import { hasAutoOpenLineage, permitsAutoOpenStep, type AutoOpenStepMeta } from './ultrafixStepIdentity.js';
import { signalPullRequestStatus } from './pullRequestStatusSignal.js';

type WaitIdentity = { owner: string; repo: string; pr: number; workEpoch: number };

/** A genuine automatic CI wait exists only for the same unconsumed deferred review. */
async function snapshotForWait(redis: Redis, id: WaitIdentity, meta: AutoOpenStepMeta | undefined) {
    if (await getUltrafixAutomaticWorkEpoch(redis, id.owner, id.repo, id.pr) !== id.workEpoch) return null;
    const deferred = await loadDeferredContinuationSnapshot(redis, id.owner, id.repo, id.pr);
    const snapshot = await loadStateSnapshot(redis, id.owner, id.repo, id.pr);
    if (!deferred || !snapshot?.state.active || snapshot.state.workEpoch !== id.workEpoch) return null;
    if (deferred.deferred.nextAction !== 'review' || !permitsAutoOpenStep(snapshot.state, 'review', meta)
        || !permitsAutoOpenStep(snapshot.state, 'review', deferred.deferred.ultrafixMeta)) return null;
    return { workEpoch: id.workEpoch, rawState: snapshot.raw, rawDeferred: deferred.raw };
}

/** Avoid stale wait notices and timeout attempts. Legacy manual waits stay unchanged. */
export async function currentAutoOpenCiWait(redis: Redis, id: WaitIdentity, meta: AutoOpenStepMeta | undefined): Promise<boolean> {
    return !hasAutoOpenLineage(meta) || !!await snapshotForWait(redis, id, meta);
}

/** Build the exact state+deferral commit; loss of this snapshot proves no authority to stop. */
export async function autoOpenCiTimeoutCommit(redis: Redis, id: WaitIdentity, meta: AutoOpenStepMeta | undefined): Promise<((next: UltrafixLoopState) => Promise<boolean>) | null | undefined> {
    if (!hasAutoOpenLineage(meta)) return undefined;
    const snapshot = await snapshotForWait(redis, id, meta);
    if (!snapshot) return null;
    return async next => {
        const saved = await completeDeferredAtState(redis, id, snapshot, next);
        if (saved) signalPullRequestStatus(`${id.owner}/${id.repo}`, id.pr);
        return saved;
    };
}
