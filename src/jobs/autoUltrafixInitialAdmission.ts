import type { Logger } from 'pino';
import type { Redis } from 'ioredis';
import { readAutoStartup } from './autoUltrafixStartupStore.js';

type Job = { id?: string; data: { repoOwner: string; repoName: string; pullRequestNumber: number; ultrafixMeta?: { workEpoch?: number; autoOpenReceiptId?: string } } };
/** Keep legacy explicit/manual jobs and their dependency graph unchanged. */
export async function authorizeInitialAutoUltrafixJob(job: Job, runtime: { redisClient: Redis; correlatedLogger: Logger }, reviewedHead?: string): Promise<boolean> {
    if (!job.data.ultrafixMeta) return true;
    const { repoOwner: owner, repoName: repo, pullRequestNumber: pr, ultrafixMeta } = job.data;
    const snapshot = await readAutoStartup(runtime.redisClient, { owner, repo, pr });
    if (!snapshot || snapshot.state.workEpoch !== (ultrafixMeta.workEpoch ?? 0)) return !ultrafixMeta.autoOpenReceiptId;
    return (await import('./autoUltrafixOnOpen.js')).authorizeOwnedInitialAutoUltrafixJob(job, runtime, reviewedHead);
}

export class AutomaticOpenAdmissionRevoked extends Error {
    constructor() { super('Automatic Ultrafix startup no longer authorized'); }
}

export async function assertAutomaticOpenReviewAdmission(confirm: ((reviewedHead: string) => Promise<boolean>) | undefined, reviewedHead?: string): Promise<void> {
    if (confirm && !await confirm(reviewedHead ?? '')) throw new AutomaticOpenAdmissionRevoked();
}
