import { GitHubRateLimitError } from '../auth/githubRateLimit.js';
import { parentScopeFromIssueBody } from '../agents/agentRunNesting.js';
import logger from '../utils/logger.js';
import type { OrdinaryIssueQueueSnapshot, OrdinaryWaitingIssue } from './ordinaryIssueQueueLedger.js';

const ISSUE = 'GET /repos/{owner}/{repo}/issues/{issue_number}';
const BLOCKED_BY = 'GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by';
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const READ_TIMEOUT_MS = 8_000;
const WINNER_RECHECK_RESERVE_MS = 2_000;
const BLOCKER_READ_BATCH = 4;
export const ORDINARY_QUEUE_RECHECK_MS = 30_000;
export const ORDINARY_QUEUE_ORDER_RECHECK_MS = 500;

type IssueParams = { owner: string; repo: string; issue_number: number; per_page?: number; page?: number; request?: { signal: AbortSignal } };
export type OrdinaryIssueRead = (route: typeof ISSUE | typeof BLOCKED_BY, params: IssueParams) => Promise<{ data: unknown; headers?: Record<string, unknown> }>;
type IssueState = 'open' | 'closed';
type ReadIssue = { id: number; number: number; state: IssueState; labels: string[]; body?: unknown };
type Verdict = { state: 'ready'; rank: number } | { state: 'withdrawal' | 'exempt' } | { state: 'held'; retryAt: number };

function exactIssue(value: unknown): ReadIssue {
    const issue = value as { id?: unknown; number?: unknown; state?: unknown; labels?: unknown; body?: unknown; pull_request?: unknown } | null;
    if (!issue || !Number.isSafeInteger(issue.id) || Number(issue.id) < 1 || !Number.isSafeInteger(issue.number) || Number(issue.number) < 1
        || !['open', 'closed'].includes(String(issue.state)) || issue.pull_request || !Array.isArray(issue.labels)) throw new Error('Unverified GitHub issue');
    const labels = issue.labels.map(label => typeof label === 'string' ? label : label?.name);
    if (!labels.every(label => typeof label === 'string')) throw new Error('Unverified GitHub issue labels');
    return { id: Number(issue.id), number: Number(issue.number), state: issue.state as IssueState, labels, body: issue.body };
}

function blockerRepository(raw: Record<string, unknown>): [string, string] {
    const name = (raw.repository as { full_name?: unknown } | undefined)?.full_name;
    const url = raw.repository_url;
    const urlName = typeof url === 'string' ? /^https:\/\/api\.github\.com\/repos\/([\w.-]+\/[\w.-]+)\/?$/i.exec(url)?.[1] : undefined;
    if (typeof name === 'string' && urlName && name.toLowerCase() !== urlName.toLowerCase()) throw new Error('Conflicting blocker repository');
    const repository = typeof name === 'string' ? name : urlName;
    if (!repository || !/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('Unverified blocker repository');
    return repository.split('/') as [string, string];
}

/** Never treat a partial/overflow response or a redacted cross-repository
 * blocker as closed. Read each closed blocker directly under the installation's
 * authorization and require its exact immutable issue ID. */
function verifiedBlocker(raw: unknown, seen: Set<number>): { id: number; number: number; state: IssueState; repository: [string, string] } {
    const entry = raw as Record<string, unknown> | null;
    if (!entry || !Number.isSafeInteger(entry.id) || Number(entry.id) < 1 || !Number.isSafeInteger(entry.number) || Number(entry.number) < 1
        || seen.has(Number(entry.id)) || !['open', 'closed'].includes(String(entry.state)) || entry.pull_request) throw new Error('Unverified blocked-by issue');
    return { id: Number(entry.id), number: Number(entry.number), state: entry.state as IssueState, repository: blockerRepository(entry) };
}

type VerifiedBlocker = ReturnType<typeof verifiedBlocker>;

async function confirmClosedBlockers(read: OrdinaryIssueRead, entries: VerifiedBlocker[]): Promise<boolean> {
    if (entries.some(entry => entry.state !== 'closed')) return false;
    for (let offset = 0; offset < entries.length; offset += BLOCKER_READ_BATCH) {
        const batch = await Promise.all(entries.slice(offset, offset + BLOCKER_READ_BATCH).map(async entry => {
            const [owner, repo] = entry.repository;
            const issue = exactIssue((await read(ISSUE, { owner, repo, issue_number: entry.number })).data);
            return issue.id === entry.id && issue.number === entry.number && issue.state === 'closed';
        }));
        if (batch.some(closed => !closed)) return false;
    }
    return true;
}

async function blockersClosed(read: OrdinaryIssueRead, target: IssueParams): Promise<boolean> {
    const seen = new Set<number>();
    for (let page = 1; page <= MAX_PAGES; page++) {
        const response = await read(BLOCKED_BY, { ...target, page, per_page: PAGE_SIZE });
        if (!Array.isArray(response.data) || response.data.length > PAGE_SIZE) throw new Error('Unverified blocked-by list');
        const entries: VerifiedBlocker[] = response.data.map(raw => {
            const entry = verifiedBlocker(raw, seen);
            seen.add(entry.id);
            return entry;
        });
        if (!await confirmClosedBlockers(read, entries)) return false;
        // A short page with a next link is contradictory, not proof of completeness.
        const link = response.headers?.link;
        if (response.data.length < PAGE_SIZE && !(typeof link === 'string' && /rel="next"/i.test(link))) return true;
    }
    throw new Error('Blocked-by list exceeds the supported page limit');
}

function timeoutRead(read: OrdinaryIssueRead, signal: AbortSignal): OrdinaryIssueRead {
    return async (route, params) => {
        if (signal.aborted) throw signal.reason;
        let stop: () => void = () => {};
        try {
            return await Promise.race([read(route, { ...params, request: { signal } }), new Promise<never>((_, reject) => {
                stop = () => reject(signal.reason);
                signal.addEventListener('abort', stop, { once: true });
                // The client may synchronously take time to create its request.
                if (signal.aborted) stop();
            })]);
        } finally { signal.removeEventListener('abort', stop); }
    };
}

async function evaluate(candidate: OrdinaryWaitingIssue, snapshot: OrdinaryIssueQueueSnapshot, read: OrdinaryIssueRead, now: () => number): Promise<Verdict> {
    const { data } = candidate;
    try {
        const issue = exactIssue((await read(ISSUE, { owner: data.repoOwner, repo: data.repoName, issue_number: data.number })).data);
        if (`github/issue/${issue.id}` !== candidate.issue || issue.number !== data.number) throw new Error('Issue identity changed');
        // A verified goal child's policy belongs to its parent, not ordinary work.
        if (parentScopeFromIssueBody(issue.body, data)) return { state: 'exempt' };
        // Release to the existing withdrawal guard rather than hide a withdrawn
        // receipt behind a dependency. Never authorize a launch on this read.
        if (issue.state === 'closed' || !data.triggeringLabel || !issue.labels.includes(data.triggeringLabel)) return { state: 'withdrawal' };
        if (snapshot.settings.respectBlockedBy && !await blockersClosed(read, { owner: data.repoOwner, repo: data.repoName, issue_number: data.number })) {
            return { state: 'held', retryAt: now() + ORDINARY_QUEUE_RECHECK_MS };
        }
        const labels = new Set(issue.labels.map(label => label.toLowerCase()));
        const rank = snapshot.settings.priorityLabels.findIndex(label => labels.has(label.toLowerCase()));
        return { state: 'ready', rank: rank < 0 ? snapshot.settings.priorityLabels.length : rank };
    } catch (error) {
        const retryAt = error instanceof GitHubRateLimitError ? Math.max(now() + ORDINARY_QUEUE_RECHECK_MS, error.retryAt) : now() + ORDINARY_QUEUE_RECHECK_MS;
        logger.debug({ repository: snapshot.repository, issue: data.number, retryAt }, 'Ordinary issue readiness could not be verified; retaining its dispatch');
        return { state: 'held', retryAt };
    }
}

export type OrdinaryQueueDecision = { outcome: 'claim'; withdrawalOnly?: true; deadlineAt?: number } | { outcome: 'defer'; until: number; persist: boolean };

function deferOrdering(now: () => number): OrdinaryQueueDecision {
    return { outcome: 'defer', until: now() + ORDINARY_QUEUE_ORDER_RECHECK_MS, persist: false };
}

async function readPeerVerdicts(others: OrdinaryWaitingIssue[], verdicts: Map<string, Verdict>, snapshot: OrdinaryIssueQueueSnapshot,
    context: { read: OrdinaryIssueRead; now: () => number }): Promise<void> {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(2, others.length) }, async () => {
        while (next < others.length) {
            const candidate = others[next++];
            verdicts.set(candidate.dispatchId, await evaluate(candidate, snapshot, context.read, context.now));
        }
    }));
}

async function confirmWinner(current: OrdinaryWaitingIssue, snapshot: OrdinaryIssueQueueSnapshot, originalRank: number,
    context: { read: OrdinaryIssueRead; now: () => number; deadlineAt: number }): Promise<OrdinaryQueueDecision> {
    // The target was observed before its peers, possibly seconds ago. Reuse
    // the same absolute deadline for its final complete proof; never extend
    // the worker's read budget after a slow cohort or claim with stale proof.
    const fresh = await evaluate(current, snapshot, context.read, context.now);
    if (fresh.state === 'held') return { outcome: 'defer', until: fresh.retryAt, persist: true };
    return fresh.state === 'ready' && fresh.rank === originalRank ? liveClaim(context.deadlineAt, context.now) : deferOrdering(context.now);
}

function liveClaim(deadlineAt: number, now: () => number, withdrawalOnly?: true): OrdinaryQueueDecision {
    // Timer delivery can be delayed by a busy event loop. Carry the absolute
    // monotonic deadline into SQLite as well as bounding the HTTP reads.
    return performance.now() >= deadlineAt ? deferOrdering(now) : { outcome: 'claim', withdrawalOnly, deadlineAt };
}

/** Rank current waiting receipts by live labels, then SQLite receipt order.
 * Evaluate a bounded number concurrently, under a single deadline. Unreadable
 * candidates remain held, and do not prevent an independently verified one
 * from taking a worker slot. No GitHub writes, agents or task effects here. */
export async function decideOrdinaryIssueAdmission(snapshot: OrdinaryIssueQueueSnapshot, jobId: string,
    options: { read?: OrdinaryIssueRead; now?: () => number } = {}): Promise<OrdinaryQueueDecision> {
    const now = options.now ?? Date.now;
    if (!snapshot.settings.respectBlockedBy && snapshot.settings.priorityLabels.length === 0) return { outcome: 'claim' };
    let read = options.read;
    if (!read) {
        try {
            const { getAuthenticatedOctokit } = await import('../auth/githubAuth.js');
            const client = await getAuthenticatedOctokit();
            read = (route, params) => client.request(route, params);
        } catch { return { outcome: 'defer', until: now() + ORDINARY_QUEUE_RECHECK_MS, persist: true }; }
    }
    const deadlineAt = performance.now() + READ_TIMEOUT_MS;
    const deadline = AbortSignal.timeout(READ_TIMEOUT_MS);
    const boundedRead = timeoutRead(read, deadline);
    const current = snapshot.candidates.find(item => item.jobId === jobId);
    if (!current) return deferOrdering(now);
    // Read the arriving delivery first, so a large or unhealthy cohort cannot
    // prevent its own withdrawal or independently ready dependency decision.
    const currentVerdict = await evaluate(current, snapshot, boundedRead, now);
    if (currentVerdict.state === 'held') return { outcome: 'defer', until: currentVerdict.retryAt, persist: true };
    if (currentVerdict.state === 'withdrawal') return liveClaim(deadlineAt, now, true);
    if (currentVerdict.state !== 'ready' || !snapshot.settings.priorityLabels.length) return liveClaim(deadlineAt, now);
    const others = [...new Map(snapshot.candidates.filter(item => item.dispatchId !== current.dispatchId).map(item => [item.dispatchId, item])).values()];
    const verdicts = new Map<string, Verdict>([[current.dispatchId, currentVerdict]]);
    // Bound the peer scan within the original deadline, reserving time for
    // the winning target's final observation. Unreadable peers remain held.
    const peerBudget = Math.max(1, Math.floor(deadlineAt - performance.now() - WINNER_RECHECK_RESERVE_MS));
    const peerRead = timeoutRead(read, AbortSignal.any([deadline, AbortSignal.timeout(peerBudget)]));
    await readPeerVerdicts(others, verdicts, snapshot, { read: peerRead, now });
    const eligible = snapshot.candidates.filter(item => verdicts.get(item.dispatchId)?.state === 'ready');
    eligible.sort((left, right) => (verdicts.get(left.dispatchId) as { rank: number }).rank - (verdicts.get(right.dispatchId) as { rank: number }).rank
        || left.fifo - right.fifo || left.jobOrder - right.jobOrder);
    if (eligible[0]?.jobId !== jobId) return deferOrdering(now);
    if (!others.length) return liveClaim(deadlineAt, now);
    return confirmWinner(current, snapshot, currentVerdict.rank, { read: boundedRead, now, deadlineAt });
}
