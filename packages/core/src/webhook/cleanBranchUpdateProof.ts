import { cleanMergeTreeKey } from './cleanBranchReview.js';
import type { UpToDateRedis } from './autoMergeUpToDateRetry.js';

export interface TrialMarker { key: string; value: string }

export function cleanTrialMarker({ repository, prNumber, head }: { repository: string; prNumber: number; head: string }, trial: { base: string; tree: string }, attemptId: string): TrialMarker {
    return { key: cleanMergeTreeKey(repository, prNumber, head), value: JSON.stringify({ ...trial, attemptId }) };
}

export async function discardUnsentCleanProof(redis: Pick<UpToDateRedis, 'eval'>, marker: TrialMarker, discardWitness: () => Promise<void>) {
    // An unacknowledged write may have reached Redis. The token is part of the
    // marker value, so a newer attempt's proof is never removed.
    const confirmed = Number(await redis.eval(`
        if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end
        return 1
    `, 1, marker.key, marker.value)) === 1;
    if (!confirmed) throw new Error('Clean branch trial cleanup was not confirmed');
    await discardWitness();
}

export function observedCleanTrial(pr: { headRefOid: string; baseRefOid: string; potentialMergeCommit?: { tree: { oid: string }; parents: { nodes: { oid: string }[] } } | null }) {
    const parents = pr.potentialMergeCommit?.parents?.nodes;
    const tree = pr.potentialMergeCommit?.tree?.oid;
    return Array.isArray(parents) && parents.length === 2 && parents[0]?.oid === pr.baseRefOid && parents[1]?.oid === pr.headRefOid
        && typeof tree === 'string' && tree ? { base: pr.baseRefOid, tree } : null;
}
