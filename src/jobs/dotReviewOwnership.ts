import { createHash } from 'node:crypto';
import type { AnalyzeOptions } from '@propr/core';

/** Verified by the PR processing lock; the same request identity survives a job retry. */
export interface DotReviewRun {
    request: string;
    isCurrent(): Promise<boolean>;
}

export function dotReviewOptions(
    run: DotReviewRun | undefined, agentType: string, reviewer: { agentAlias: string; model: string },
): Pick<AnalyzeOptions, 'dotReviewOwner'> {
    if (!run || agentType !== 'dot') return {};
    const key = createHash('sha256').update(JSON.stringify([run.request, reviewer.agentAlias, reviewer.model])).digest('hex');
    return { dotReviewOwner: { key, isCurrent: run.isCurrent } };
}
