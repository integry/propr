import { createHash } from 'node:crypto';
import type { AnalyzeOptions } from '@propr/core';

/** Verified by the PR processing lock; the same request identity survives a job retry. */
export class DotReviewRun {
    private participated = false;
    private lost = false;

    constructor(readonly request: string, private readonly checkPRLease: () => Promise<boolean>) {}

    readonly isCurrent = async (): Promise<boolean> => {
        this.participated = true; // Invoked only by the Dot adapter, including synthetic fallback.
        return this.mayPublish();
    };

    async mayPublish(): Promise<boolean> {
        if (!this.participated) return true;
        if (!this.lost) {
            try { if (!await this.checkPRLease()) this.lost = true; }
            catch { this.lost = true; }
        }
        return !this.lost;
    }
}

export function beginDotReviewRun(request: string, checkPRLease?: () => Promise<boolean>): DotReviewRun | undefined {
    return checkPRLease && new DotReviewRun(request, checkPRLease);
}

export function dotReviewOptions(
    run: DotReviewRun | undefined, reviewer: { agentAlias: string; model: string },
): Pick<AnalyzeOptions, 'dotReviewOwner'> {
    if (!run) return {};
    const key = createHash('sha256').update(JSON.stringify([run.request, reviewer.agentAlias, reviewer.model])).digest('hex');
    return { dotReviewOwner: { key, isCurrent: run.isCurrent } };
}

export async function dotReviewCanPublish(run?: DotReviewRun): Promise<boolean> {
    return run ? run.mayPublish() : true;
}

export async function publishWhileDotReviewOwned(run: DotReviewRun | undefined, steps: ReadonlyArray<() => Promise<unknown>>): Promise<boolean> {
    for (const step of steps) {
        if (!await dotReviewCanPublish(run)) return false;
        await step();
    }
    return true;
}

export async function isStoppedDotReview(agentType: string, error: unknown, run?: DotReviewRun): Promise<boolean> {
    return (agentType === 'dot' && (error as Error).name === 'ExecutionAbortedError') || !await dotReviewCanPublish(run);
}

export async function assertDotReviewCanPublish(run?: DotReviewRun): Promise<void> {
    if (!await dotReviewCanPublish(run)) throw new Error('Could not confirm PR review ownership');
}
