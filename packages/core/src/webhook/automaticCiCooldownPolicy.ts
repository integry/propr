export type AutomaticCiRoute = {
    repoOwner: string;
    repoName: string;
    pullRequestNumber: number;
    branchName?: string;
    llm?: string | null;
    reasoningLevel?: string;
};

export function compatibleAutomaticCiRoute(a: AutomaticCiRoute, b: AutomaticCiRoute): boolean {
    return a.repoOwner.toLowerCase() === b.repoOwner.toLowerCase()
        && a.repoName.toLowerCase() === b.repoName.toLowerCase()
        && a.pullRequestNumber === b.pullRequestNumber
        && !!a.branchName && a.branchName === b.branchName
        && (a.llm ?? null) === (b.llm ?? null)
        && a.reasoningLevel === b.reasoningLevel;
}

export const MAX_AUTOMATIC_CI_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1_000;
export const AUTOMATIC_CI_WAKE_SLACK_MS = 60 * 60 * 1_000;

// BullMQ encodes the timestamp in the high bits and orders jobs within a
// millisecond in the low 12 bits. Never use job.timestamp + job.delay.
export function boundedAutomaticCiWake(score: string | null, now: number): { wake: number; retainedUntil: number } | undefined {
    if (!score || !/^\d+$/.test(score)) return;
    const value = Number(score);
    if (!Number.isSafeInteger(value)) return;
    const wake = Math.floor(value / 0x1000);
    if (wake <= now || wake - now > MAX_AUTOMATIC_CI_COOLDOWN_MS) return;
    return { wake, retainedUntil: wake + AUTOMATIC_CI_WAKE_SLACK_MS };
}
