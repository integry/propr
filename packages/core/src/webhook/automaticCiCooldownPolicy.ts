/**
 * Eligibility rules for a future automatic failed-CI cooldown collector.
 * These rules change scheduling only; they grant no intake or write authority.
 */
const ACTIONS_LOGIN = 'github-actions[bot]';
// The immutable ID returned by GitHub's users/github-actions%5Bbot%5D endpoint.
const ACTIONS_ACTOR_ID = 41898282;
const PROPR_FAILURE_HEADING = /^CI failed: \S[^\r\n]*\r?\n\r?\nPlease investigate and fix (?:this CI failure|these CI failures)\./;
const PROPR_FAILURE_RECEIPT = /^<!-- propr:ci-failure-followup key="[a-f0-9]{64}" -->$/;
const PROPR_FAILURE_HEAD = /^<!-- propr:ci-failure-head sha="(?:[a-f0-9]{40}|[a-f0-9]{64})" -->$/;

function hasProprFailureTrailer(body: string): boolean {
    const lines = body.trimEnd().split(/\r?\n/);
    let heads = 0;
    let receipts = 0;
    while (lines.length > 0) {
        const last = lines.pop()!;
        if (PROPR_FAILURE_HEAD.test(last)) heads++;
        else if (PROPR_FAILURE_RECEIPT.test(last)) receipts++;
        else return heads === 1 && receipts > 0 && !lines.some(line => PROPR_FAILURE_HEAD.test(line) || PROPR_FAILURE_RECEIPT.test(line));
    }
    return false;
}
const ACTIONS_BUILD_FAILURE = /^<!-- propr-build-check-results -->\r?\n### Checks Failed\r?\nValidation failed during /;
const ACTIONS_SUITE_FAILURE = /^<!-- propr-full-test-results -->\r?\n### Full Test Suite Results\r?\n\r?\nValidation (?:failed during: |did not complete successfully \()/;

/** The caller first uses the normal authorization/PR/write and slash-command gates. */
export function automaticCiFailureOrigin(input: {
    body: string;
    user: { login: string; id?: number; type?: string };
    eventType: string;
    hasExplicitCommand: boolean;
    hasExplicitModel: boolean;
}, configuredAppLogins: ReadonlySet<string>): 'propr-app' | 'github-actions' | undefined {
    const { body, user, eventType, hasExplicitCommand, hasExplicitModel } = input;
    if (eventType !== 'issue_comment' || hasExplicitCommand || hasExplicitModel || user.type !== 'Bot') return;
    if (user.login === ACTIONS_LOGIN) {
        if (user.id === ACTIONS_ACTOR_ID && (ACTIONS_BUILD_FAILURE.test(body) || ACTIONS_SUITE_FAILURE.test(body))) return 'github-actions';
        return;
    }
    if (configuredAppLogins.has(user.login) && PROPR_FAILURE_HEADING.test(body) && hasProprFailureTrailer(body)) return 'propr-app';
}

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
