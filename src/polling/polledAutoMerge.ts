import { logger, reevaluatePRAutoMerge, type PrOriginLookup } from '@propr/core';

interface PollContext {
    owner: string;
    repo: string;
    correlationId: string;
    inCooldown: () => boolean;
    readPrOrigins?: () => Promise<PrOriginLookup | undefined>;
}

interface ListedPR {
    number: number;
    labels: ReadonlyArray<{ name: string }>;
    draft?: boolean;
    auto_merge?: unknown;
}

/** A cheap prefilter only. The evaluator verifies the live PR and its head before it can act. */
export function isOrdinaryAutoMergeCandidate(pr: ListedPR): boolean {
    return !pr.draft && !pr.auto_merge && pr.labels?.some(l => l.name === 'auto-merge') && !pr.labels.some(l => l.name === 'ultrafix');
}

/** CI and review can change without a comment or head change. Retry open candidates each cycle. */
export async function reconcilePolledAutoMerge(numbers: readonly number[], ctx: PollContext): Promise<void> {
    if (!numbers.length || ctx.inCooldown()) return;
    const origin = await ctx.readPrOrigins?.();
    const { owner, repo, correlationId } = ctx;
    for (const prNumber of new Set(numbers)) {
        if (ctx.inCooldown()) return;
        try {
            await reevaluatePRAutoMerge(owner, repo, prNumber, { correlationId, polledLabel: { origin, mayProceed: () => !ctx.inCooldown() } });
        } catch (error) {
            logger.withCorrelation(correlationId).warn({ owner, repo, prNumber, error: (error as Error).message }, 'Polled auto-merge evaluation failed; retrying next cycle');
        }
    }
}

/** With comment polling off, list only open items bearing the label (not every PR or comment). */
export async function pollLabelledPullRequests(
    octokit: { paginate: <T>(endpoint: string, options: Record<string, unknown>) => Promise<T[]> },
    ctx: PollContext,
): Promise<void> {
    const listed = await octokit.paginate<{ number: number; pull_request?: object }>('GET /repos/{owner}/{repo}/issues', {
        owner: ctx.owner, repo: ctx.repo, state: 'open', labels: 'auto-merge', per_page: 100,
    });
    await reconcilePolledAutoMerge(listed.filter(issue => issue.pull_request).map(issue => issue.number), ctx);
}
