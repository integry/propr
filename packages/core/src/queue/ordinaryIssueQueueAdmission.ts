import { GitHubRateLimitError } from '../auth/githubRateLimit.js';
import { parentScopeFromIssueBody } from '../agents/agentRunNesting.js';
import logger from '../utils/logger.js';
import type { OrdinaryObservedIssue } from './ordinaryIssueQueueLabelObservations.js';
import type { OrdinaryIssueQueueSnapshot, OrdinaryWaitingIssue } from './ordinaryIssueQueueLedger.js';
import { distinctOrdinaryCandidates, MAX_ORDINARY_PRIORITY_COHORT, ORDINARY_OBSERVATION_BACKOFF_MS, ordinaryIssueQueueObservationCache,
    type OrdinaryIssueQueueObservationCache, type OrdinaryObservationWave, type OrdinaryPeerObservation, type OrdinaryPeerVerdict } from './ordinaryIssueQueueObservations.js';

const ISSUE = 'GET /repos/{owner}/{repo}/issues/{issue_number}';
const BLOCKED_BY = 'GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by';
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const READ_TIMEOUT_MS = 8_000;
const WINNER_RECHECK_RESERVE_MS = 2_000;
const BLOCKER_READ_BATCH = 4;
const PEER_READ_CONCURRENCY = 4;
export const ORDINARY_QUEUE_RECHECK_MS = 30_000;
export const ORDINARY_QUEUE_ORDER_RECHECK_MS = 1_000;

type IssueParams = { owner: string; repo: string; issue_number: number; per_page?: number; page?: number; request?: { signal: AbortSignal } };
export type OrdinaryIssueRead = (route: typeof ISSUE | typeof BLOCKED_BY, params: IssueParams) => Promise<{ data: unknown; headers?: Record<string, unknown> }>;
type IssueState = 'open' | 'closed';
type ReadIssue = { id: number; number: number; state: IssueState; labels: string[]; body?: unknown };
class CohortReadBudgetExhausted extends Error {}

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

function timeoutRead(read: OrdinaryIssueRead, signal: AbortSignal, cohortBudget?: AbortSignal): OrdinaryIssueRead {
    return async (route, params) => {
        const abortReason = () => cohortBudget?.aborted ? new CohortReadBudgetExhausted() : signal.reason;
        if (signal.aborted) throw abortReason();
        let stop: () => void = () => {};
        try {
            return await Promise.race([read(route, { ...params, request: { signal } }).catch(error => {
                // The client may reject its aborted request before our race
                // handler runs; still distinguish the cohort budget from a
                // genuine target-specific failure.
                if (signal.aborted) throw abortReason();
                throw error;
            }), new Promise<never>((_, reject) => {
                stop = () => reject(abortReason());
                signal.addEventListener('abort', stop, { once: true });
                // The client may synchronously take time to create its request.
                if (signal.aborted) stop();
            })]);
        } finally { signal.removeEventListener('abort', stop); }
    };
}

async function evaluate(candidate: OrdinaryWaitingIssue, snapshot: OrdinaryIssueQueueSnapshot, read: OrdinaryIssueRead, now: () => number): Promise<OrdinaryPeerObservation> {
    const { data } = candidate;
    let observation: OrdinaryObservedIssue | undefined;
    try {
        const issue = exactIssue((await read(ISSUE, { owner: data.repoOwner, repo: data.repoName, issue_number: data.number })).data);
        if (`github/issue/${issue.id}` !== candidate.issue || issue.number !== data.number) throw new Error('Issue identity changed');
        // Never retain body or other issue contents in the ranking cache.
        observation = { id: issue.id, labels: issue.labels, state: issue.state };
        // A verified goal child's policy belongs to its parent, not ordinary work.
        if (parentScopeFromIssueBody(issue.body, data)) return { state: 'exempt', observation };
        // Release to the existing withdrawal guard rather than hide a withdrawn
        // receipt behind a dependency. Never authorize a launch on this read.
        if (issue.state === 'closed' || !data.triggeringLabel || !issue.labels.includes(data.triggeringLabel)) return { state: 'withdrawal', observation };
        if (snapshot.settings.respectBlockedBy && !await blockersClosed(read, { owner: data.repoOwner, repo: data.repoName, issue_number: data.number })) {
            return { state: 'held', retryAt: now() + ORDINARY_QUEUE_RECHECK_MS, observation };
        }
        const labels = new Set(issue.labels.map(label => label.toLowerCase()));
        const rank = snapshot.settings.priorityLabels.findIndex(label => labels.has(label.toLowerCase()));
        return { state: 'ready', rank: rank < 0 ? snapshot.settings.priorityLabels.length : rank, observation };
    } catch (error) {
        if (error instanceof CohortReadBudgetExhausted) return { state: 'unevaluated' };
        const retryAt = error instanceof GitHubRateLimitError ? Math.max(now() + ORDINARY_QUEUE_RECHECK_MS, error.retryAt) : now() + ORDINARY_QUEUE_RECHECK_MS;
        logger.debug({ repository: snapshot.repository, issue: data.number, retryAt }, 'Ordinary issue readiness could not be verified; retaining its dispatch');
        return { state: 'held', retryAt, observation };
    }
}

export type OrdinaryQueueDecision = ({ outcome: 'claim'; withdrawalOnly?: true; deadlineAt?: number; observationCurrent?: () => boolean; observationConsumed?: () => void } | { outcome: 'defer'; until: number; persist: boolean }) & { observedIssues?: OrdinaryObservedIssue[] };

function withObservations(decision: OrdinaryQueueDecision, ...verdicts: OrdinaryPeerVerdict[]): OrdinaryQueueDecision {
    const issues = [...verdicts.flatMap(verdict => verdict.observation ? [verdict.observation] : []), ...(decision.observedIssues ?? [])];
    return { ...decision, observedIssues: [...new Map(issues.map(issue => [issue.id, issue])).values()] };
}

function deferOrdering(now: () => number): OrdinaryQueueDecision {
    return { outcome: 'defer', until: now() + ORDINARY_QUEUE_ORDER_RECHECK_MS, persist: false };
}

type PeerScanContext = { cache: OrdinaryIssueQueueObservationCache; wave: OrdinaryObservationWave; read: OrdinaryIssueRead; now: () => number; budget: AbortSignal };

async function scanMissingPeers(candidates: OrdinaryWaitingIssue[], snapshot: OrdinaryIssueQueueSnapshot, context: PeerScanContext): Promise<void> {
    const { cache, wave, read, budget, now } = context;
    const generation = wave.generation;
    const missing = candidates.filter(item => !wave.entries.has(item.dispatchId));
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(PEER_READ_CONCURRENCY, missing.length) }, async () => {
        while (next < missing.length && !budget.aborted && cache.isCurrent(wave, generation)) {
            const item = missing[next++];
            if (wave.entries.has(item.dispatchId)) continue;
            // A cohort deadline is not a target-specific failure, even
            // midway through several successful blocker pages. Leave that
            // peer unevaluated; its own full-window delivery can finish it.
            const observed = await evaluate(item, snapshot, timeoutRead(read, AbortSignal.any([budget]), budget), now);
            if (observed.state !== 'unevaluated') cache.recordPeer(wave, generation, item.dispatchId, observed);
        }
    }));
}

async function waitForSharedScan(scan: Promise<void>, budget: AbortSignal): Promise<void> {
    if (budget.aborted) return;
    let finish: () => void = () => {};
    try {
        await Promise.race([scan, new Promise<void>(resolve => {
            finish = resolve;
            budget.addEventListener('abort', finish, { once: true });
            if (budget.aborted) finish();
        })]);
    } finally { budget.removeEventListener('abort', finish); }
}

async function fillObservationWave(candidates: OrdinaryWaitingIssue[], snapshot: OrdinaryIssueQueueSnapshot, context: PeerScanContext): Promise<boolean> {
    const { cache, wave, budget } = context;
    if (cache.markComplete(wave, candidates)) return true;
    if (!wave.scanning) {
        // At most one bounded peer scan per exact cohort in this process.
        const scan = scanMissingPeers(candidates, snapshot, context);
        wave.scanning = scan;
        void scan.finally(() => { if (wave.scanning === scan) wave.scanning = null; }).catch(() => undefined);
    }
    await waitForSharedScan(wave.scanning, budget);
    return cache.markComplete(wave, candidates);
}

function winnerFor(snapshot: OrdinaryIssueQueueSnapshot, entries: Map<string, OrdinaryPeerVerdict>): string | undefined {
    const eligible = snapshot.candidates.filter(item => entries.get(item.dispatchId)?.state === 'ready');
    eligible.sort((left, right) => (entries.get(left.dispatchId) as { rank: number }).rank - (entries.get(right.dispatchId) as { rank: number }).rank
        || left.fifo - right.fifo || left.jobOrder - right.jobOrder);
    return eligible[0]?.jobId;
}

async function confirmWinner(current: OrdinaryWaitingIssue, snapshot: OrdinaryIssueQueueSnapshot, originalRank: number,
    context: { read: OrdinaryIssueRead; now: () => number; deadlineAt: number; cache: OrdinaryIssueQueueObservationCache; wave: OrdinaryObservationWave }): Promise<OrdinaryQueueDecision> {
    const { cache, wave, now, deadlineAt } = context;
    const generation = wave.generation;
    // The target may have been observed before its peers. Reuse this delivery's
    // same absolute deadline for the final full live proof, never a cached launch.
    const fresh = await evaluate(current, snapshot, context.read, now);
    if (fresh.state === 'unevaluated') return deferOrdering(now);
    if (cache.isCurrent(wave, generation)) cache.recordDirect(wave, current.dispatchId, fresh);
    if (fresh.state === 'held') return withObservations({ outcome: 'defer', until: fresh.retryAt, persist: true }, fresh);
    if (fresh.state !== 'ready' || fresh.rank !== originalRank || !cache.proofCurrent(wave, generation, now())) return withObservations(deferOrdering(now), fresh);
    return withObservations(liveClaim(deadlineAt, now, undefined, observationProof(cache, wave, generation, now)), fresh);
}

function observationProof(cache: OrdinaryIssueQueueObservationCache, wave: OrdinaryObservationWave, generation: number, now: () => number) {
    return { observationCurrent: () => cache.proofCurrent(wave, generation, now()), observationConsumed: () => cache.consume(wave) };
}

function liveClaim(deadlineAt: number, now: () => number, withdrawalOnly?: true, proof?: ReturnType<typeof observationProof>): OrdinaryQueueDecision {
    // Timer delivery can be delayed by a busy event loop. Carry the absolute
    // monotonic deadline into SQLite as well as bounding the HTTP reads.
    return performance.now() >= deadlineAt ? deferOrdering(now) : { outcome: 'claim', withdrawalOnly, deadlineAt, ...proof };
}

function deferredObservation(snapshot: OrdinaryIssueQueueSnapshot, cache: OrdinaryIssueQueueObservationCache, candidates: OrdinaryWaitingIssue[], now: () => number) {
    if (candidates.length > MAX_ORDINARY_PRIORITY_COHORT) {
        if (cache.warnOverfull(snapshot.repository)) logger.warn({ repository: snapshot.repository, waiting: candidates.length, limit: MAX_ORDINARY_PRIORITY_COHORT },
            'Ordinary priority cohort exceeds the safe observation limit; reduce waiting processing-label receipts or disable priority ordering. No lower-priority receipt will bypass it.');
        return { outcome: 'defer' as const, until: now() + ORDINARY_OBSERVATION_BACKOFF_MS, persist: false };
    }
    return null;
}

/** Rank current waiting receipts by live labels, then SQLite receipt order.
 * Evaluate a bounded number concurrently, under a single deadline. Unreadable
 * candidates remain held, and do not prevent an independently verified one
 * from taking a worker slot. No GitHub writes, agents or task effects here. */
export async function decideOrdinaryIssueAdmission(snapshot: OrdinaryIssueQueueSnapshot, jobId: string,
    options: { read?: OrdinaryIssueRead; now?: () => number; observationCache?: OrdinaryIssueQueueObservationCache } = {}): Promise<OrdinaryQueueDecision> {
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
    const cache = options.observationCache ?? ordinaryIssueQueueObservationCache;
    const directStartedAt = cache.monotonicNow();
    const current = snapshot.candidates.find(item => item.jobId === jobId);
    if (!current) return deferOrdering(now);
    // Read the arriving delivery first, so a large or unhealthy cohort cannot
    // prevent its own withdrawal or independently ready dependency decision.
    const currentVerdict = await evaluate(current, snapshot, boundedRead, now);
    if (currentVerdict.state === 'unevaluated') return deferOrdering(now);
    if (currentVerdict.state === 'held') return withObservations({ outcome: 'defer', until: currentVerdict.retryAt, persist: true }, currentVerdict);
    if (currentVerdict.state === 'withdrawal') return withObservations(liveClaim(deadlineAt, now, true), currentVerdict);
    if (currentVerdict.state !== 'ready' || !snapshot.settings.priorityLabels.length) return withObservations(liveClaim(deadlineAt, now), currentVerdict);
    const candidates = distinctOrdinaryCandidates(snapshot);
    const overfull = deferredObservation(snapshot, cache, candidates, now);
    if (overfull) return withObservations(overfull, currentVerdict);
    // A matrix sibling may have the same dispatch but still has its own FIFO
    // job order. Keep the exact full cohort in the writer-lock comparison.
    const { wave, waitingMs, expiredIncomplete } = cache.get(snapshot, now());
    if (waitingMs > 0) {
        if (expiredIncomplete) logger.warn({ repository: snapshot.repository, waiting: candidates.length },
            'Ordinary priority observations did not complete within the bounded wave; waiting rather than bypassing unread peers. Reduce the backlog if this persists.');
        return withObservations({ outcome: 'defer', until: now() + Math.ceil(waitingMs), persist: false }, currentVerdict);
    }
    cache.recordDirect(wave, current.dispatchId, currentVerdict);
    const peerBudget = Math.max(1, Math.floor(deadlineAt - performance.now() - WINNER_RECHECK_RESERVE_MS));
    const budget = AbortSignal.any([deadline, AbortSignal.timeout(peerBudget)]);
    const finish = (decision: OrdinaryQueueDecision) => withObservations(decision, ...wave.entries.values(), currentVerdict);
    if (!await fillObservationWave(candidates, snapshot, { cache, wave, read, now, budget })) return finish(deferOrdering(now));
    if (winnerFor(snapshot, wave.entries) !== jobId) return finish(deferOrdering(now));
    if (cache.peersObservedBefore(wave, candidates, current.dispatchId, directStartedAt)) {
        return finish(liveClaim(deadlineAt, now, undefined, observationProof(cache, wave, wave.generation, now)));
    }
    return finish(await confirmWinner(current, snapshot, currentVerdict.rank, { read: boundedRead, now, deadlineAt, cache, wave }));
}
