import { GitHubRateLimitError } from '../auth/githubRateLimit.js';
import { parentScopeFromIssueBody } from '../agents/agentRunNesting.js';
import logger from '../utils/logger.js';
import type { OrdinaryObservedIssue } from './ordinaryIssueQueueLabelObservations.js';
import type { OrdinaryIssueQueueSnapshot, OrdinaryWaitingIssue } from './ordinaryIssueQueueLedger.js';
import { distinctOrdinaryCandidates, ordinaryIssueQueueObservationCache, ORDINARY_TRANSIENT_OBSERVATION_MS,
    type OrdinaryIssueQueueObservationCache, type OrdinaryObservationWave, type OrdinaryPeerObservation, type OrdinaryPeerVerdict } from './ordinaryIssueQueueObservations.js';
import { MAX_ORDINARY_RANK_DELTA, type OrdinaryRankProgress, type OrdinaryRankFact, type OrdinaryRankFence } from './ordinaryIssueQueueRankProgress.js';

const ISSUE = 'GET /repos/{owner}/{repo}/issues/{issue_number}';
const BLOCKED_BY = 'GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by';
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const READ_TIMEOUT_MS = 8_000;
const WINNER_RECHECK_RESERVE_MS = 2_000;
const BLOCKER_READ_BATCH = 4;
const PEER_READ_CONCURRENCY = 4;
const MAX_PEER_CHECKS_PER_DELIVERY = 48;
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

function heldPeer(error: unknown, context: { snapshot: OrdinaryIssueQueueSnapshot; candidate: OrdinaryWaitingIssue; now: () => number },
    evidence: { observation?: OrdinaryObservedIssue; rank?: number } = {}): OrdinaryPeerVerdict {
    const { snapshot, candidate, now } = context;
    const retryAt = error instanceof GitHubRateLimitError ? Math.max(now() + ORDINARY_QUEUE_RECHECK_MS, error.retryAt) : now() + ORDINARY_QUEUE_RECHECK_MS;
    logger.debug({ repository: snapshot.repository, issue: candidate.data.number, retryAt }, 'Ordinary issue readiness could not be verified; retaining its dispatch');
    return { state: 'held', retryAt, ...evidence };
}

async function evaluateRank(candidate: OrdinaryWaitingIssue, snapshot: OrdinaryIssueQueueSnapshot, read: OrdinaryIssueRead, now: () => number): Promise<OrdinaryPeerObservation> {
    const { data } = candidate;
    let observation: OrdinaryObservedIssue | undefined;
    try {
        const issue = exactIssue((await read(ISSUE, { owner: data.repoOwner, repo: data.repoName, issue_number: data.number })).data);
        if (`github/issue/${issue.id}` !== candidate.issue || issue.number !== data.number) throw new Error('Issue identity changed');
        observation = { id: issue.id, labels: issue.labels, state: issue.state };
        if (parentScopeFromIssueBody(issue.body, data)) return { state: 'exempt', observation };
        if (issue.state === 'closed' || !data.triggeringLabel || !issue.labels.includes(data.triggeringLabel)) return { state: 'withdrawal', observation };
        const labels = new Set(issue.labels.map(label => label.toLowerCase()));
        const rank = snapshot.settings.priorityLabels.findIndex(label => labels.has(label.toLowerCase()));
        return { state: 'ranked', rank: rank < 0 ? snapshot.settings.priorityLabels.length : rank, observation };
    } catch (error) {
        return error instanceof CohortReadBudgetExhausted ? { state: 'unevaluated' } : heldPeer(error, { snapshot, candidate, now }, { observation });
    }
}

async function completeReadiness(candidate: OrdinaryWaitingIssue, snapshot: OrdinaryIssueQueueSnapshot, ranked: OrdinaryPeerVerdict,
    { read, now }: { read: OrdinaryIssueRead; now: () => number }): Promise<OrdinaryPeerObservation> {
    if (ranked.state !== 'ranked') return ranked;
    const { data } = candidate;
    try {
        if (snapshot.settings.respectBlockedBy && !await blockersClosed(read, { owner: data.repoOwner, repo: data.repoName, issue_number: data.number })) {
            return { state: 'held', retryAt: now() + ORDINARY_QUEUE_RECHECK_MS, observation: ranked.observation, rank: ranked.rank };
        }
        return { ...ranked, state: 'ready' };
    } catch (error) {
        // A shortened peer dependency budget cannot negate its independently
        // confirmed label rank. Preserve rank, not a held/ready verdict.
        return error instanceof CohortReadBudgetExhausted ? ranked : heldPeer(error, { snapshot, candidate, now }, { observation: ranked.observation, rank: ranked.rank });
    }
}

async function evaluate(candidate: OrdinaryWaitingIssue, snapshot: OrdinaryIssueQueueSnapshot, read: OrdinaryIssueRead, now: () => number): Promise<OrdinaryPeerObservation> {
    const ranked = await evaluateRank(candidate, snapshot, read, now);
    return ranked.state === 'unevaluated' ? ranked : completeReadiness(candidate, snapshot, ranked, { read, now });
}

export type OrdinaryQueueDecision = ({ outcome: 'claim'; withdrawalOnly?: true; deadlineAt?: number; observationCurrent?: () => boolean; observationConsumed?: () => void } | { outcome: 'defer'; until: number; persist: boolean }) & { observedIssues?: OrdinaryObservedIssue[]; rankProgress?: OrdinaryRankProgress; observationsPersisted?: (fence: OrdinaryRankFence) => void; observationsRejected?: () => void };

function withObservations(decision: OrdinaryQueueDecision, ...verdicts: OrdinaryPeerVerdict[]): OrdinaryQueueDecision {
    const issues = [...verdicts.flatMap(verdict => verdict.observation ? [verdict.observation] : []), ...(decision.observedIssues ?? [])];
    return { ...decision, observedIssues: [...new Map(issues.map(issue => [issue.id, issue])).values()] };
}

function deferOrdering(now: () => number): OrdinaryQueueDecision {
    return { outcome: 'defer', until: now() + ORDINARY_QUEUE_ORDER_RECHECK_MS, persist: false };
}

function earlier(left: OrdinaryWaitingIssue, right: OrdinaryWaitingIssue): boolean {
    return left.fifo < right.fifo || (left.fifo === right.fifo && left.jobOrder < right.jobOrder);
}

function outranks(peer: OrdinaryWaitingIssue, peerRank: number, current: OrdinaryWaitingIssue, rank: number): boolean {
    return peerRank < rank || (peerRank === rank && earlier(peer, current));
}

type PeerScanContext = { cache: OrdinaryIssueQueueObservationCache; wave: OrdinaryObservationWave; read: OrdinaryIssueRead; now: () => number; budget: AbortSignal; current: OrdinaryWaitingIssue; rank: number };

function needsPeerProof(item: OrdinaryWaitingIssue, context: PeerScanContext): boolean {
    const existing = context.wave.entries.get(item.dispatchId);
    return !existing || (existing.state === 'ranked' && outranks(item, existing.rank, context.current, context.rank));
}

async function scanBatch(items: OrdinaryWaitingIssue[], context: PeerScanContext,
    observe: (item: OrdinaryWaitingIssue, bounded: OrdinaryIssueRead) => Promise<OrdinaryPeerObservation>, stop?: () => boolean): Promise<void> {
    const { cache, wave, read, budget } = context;
    const generation = wave.generation;
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(PEER_READ_CONCURRENCY, items.length) }, async () => {
        while (next < items.length && !budget.aborted && cache.isCurrent(wave, generation) && !stop?.()) {
            const item = items[next++];
            const observed = await observe(item, timeoutRead(read, budget, budget));
            if (observed.state !== 'unevaluated') cache.recordPeer(wave, generation, item.dispatchId, observed);
        }
    }));
}

async function scanMissingPeers(candidates: OrdinaryWaitingIssue[], snapshot: OrdinaryIssueQueueSnapshot, context: PeerScanContext): Promise<void> {
    const { wave, now, budget, current, rank } = context;
    // Rank discovery is independent of slow dependency checks. Finish a
    // bounded page of unseen labels first; a slow superior peer cannot keep
    // all subsequent ranks unexamined on each retry.
    const missing = candidates.filter(item => !wave.entries.has(item.dispatchId)).slice(0, MAX_PEER_CHECKS_PER_DELIVERY);
    await scanBatch(missing, context, (item, bounded) => evaluateRank(item, snapshot, bounded, now));
    if (budget.aborted || candidates.some(item => !wave.entries.has(item.dispatchId))) return;
    const superior = candidates.filter(item => {
        const observed = wave.entries.get(item.dispatchId);
        return observed?.state === 'ranked' && outranks(item, observed.rank, current, rank);
    }).sort((a, b) => (wave.entries.get(a.dispatchId) as { rank: number }).rank - (wave.entries.get(b.dispatchId) as { rank: number }).rank
        || a.fifo - b.fifo || a.jobOrder - b.jobOrder).slice(0, Math.max(0, MAX_PEER_CHECKS_PER_DELIVERY - missing.length));
    // A single live ready superior is enough to defer this delivery.
    // Avoid re-proving every other superior on each losing worker restart.
    const readySuperior = () => candidates.some(item => {
        const seen = wave.entries.get(item.dispatchId);
        return seen?.state === 'ready' && outranks(item, seen.rank, current, rank);
    });
    await scanBatch(superior, context, (item, bounded) => evaluate(item, snapshot, bounded, now), readySuperior);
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
    if (candidates.every(item => !needsPeerProof(item, context)) && cache.markComplete(wave, candidates)) return true;
    const joined = wave.scanning;
    if (joined) {
        await waitForSharedScan(joined, budget);
        if (candidates.every(item => !needsPeerProof(item, context)) && cache.markComplete(wave, candidates)) return true;
    }
    // A lower-ranked arrival's scan may legitimately stop once it knows it
    // loses. A joining winner can spend its own bounded page on the remaining
    // relevant peers if the shared scan finished within its delivery budget.
    if (!wave.scanning && !budget.aborted) {
        const scan = scanMissingPeers(candidates, snapshot, context);
        wave.scanning = scan;
        void scan.finally(() => { if (wave.scanning === scan) wave.scanning = null; }).catch(() => undefined);
        await waitForSharedScan(scan, budget);
    }
    return candidates.every(item => !needsPeerProof(item, context)) && cache.markComplete(wave, candidates);
}

function winnerFor(snapshot: OrdinaryIssueQueueSnapshot, entries: Map<string, OrdinaryPeerVerdict>): string | undefined {
    const eligible = snapshot.candidates.filter(item => entries.get(item.dispatchId)?.state === 'ready');
    eligible.sort((left, right) => (entries.get(left.dispatchId) as { rank: number }).rank - (entries.get(right.dispatchId) as { rank: number }).rank
        || left.fifo - right.fifo || left.jobOrder - right.jobOrder);
    return eligible[0]?.jobId;
}

async function confirmWinner(current: OrdinaryWaitingIssue, snapshot: OrdinaryIssueQueueSnapshot, originalRank: number,
    context: { read: OrdinaryIssueRead; now: () => number; deadlineAt: number; cache: OrdinaryIssueQueueObservationCache; wave: OrdinaryObservationWave; relevant: ReadonlySet<string> }): Promise<OrdinaryQueueDecision> {
    const { cache, wave, now, deadlineAt } = context;
    const generation = wave.generation;
    // The target may have been observed before its peers. Reuse this delivery's
    // same absolute deadline for the final full live proof, never a cached launch.
    const fresh = await evaluate(current, snapshot, context.read, now);
    if (fresh.state === 'unevaluated' || fresh.state === 'ranked') return deferOrdering(now);
    if (cache.isCurrent(wave, generation)) cache.recordDirect(wave, current.dispatchId, fresh);
    if (fresh.state === 'held') return withObservations({ outcome: 'defer', until: fresh.retryAt, persist: true }, fresh);
    if (fresh.state !== 'ready' || fresh.rank !== originalRank || !cache.proofCurrent(wave, generation, now(), context.relevant)) return withObservations(deferOrdering(now), fresh);
    return withObservations(liveClaim(deadlineAt, now, undefined, observationProof(cache, wave, generation, { now, relevant: context.relevant })), fresh);
}

function observationProof(cache: OrdinaryIssueQueueObservationCache, wave: OrdinaryObservationWave, generation: number, { now, relevant }: { now: () => number; relevant: ReadonlySet<string> }) {
    return { observationCurrent: () => cache.proofCurrent(wave, generation, now(), relevant), observationConsumed: () => cache.consume(wave) };
}

function liveClaim(deadlineAt: number, now: () => number, withdrawalOnly?: true, proof?: ReturnType<typeof observationProof>): OrdinaryQueueDecision {
    // Timer delivery can be delayed by a busy event loop. Carry the absolute
    // monotonic deadline into SQLite as well as bounding the HTTP reads.
    return performance.now() >= deadlineAt ? deferOrdering(now) : { outcome: 'claim', withdrawalOnly, deadlineAt, ...proof };
}

/** Publish only bounded fresh evidence, never rewrite the whole wave on each delivery. */
function finishObservation(decision: OrdinaryQueueDecision, snapshot: OrdinaryIssueQueueSnapshot, current: OrdinaryWaitingIssue,
    context: { cache: OrdinaryIssueQueueObservationCache; wave: OrdinaryObservationWave; now: () => number }): OrdinaryQueueDecision {
    const { cache, wave, now } = context;
    const currentEntry = wave.dirty.get(current.dispatchId);
    const batch = [...(currentEntry ? [[current.dispatchId, currentEntry] as [string, OrdinaryPeerVerdict]] : []),
        ...[...wave.dirty].filter(([id]) => id !== current.dispatchId)].slice(0, MAX_ORDINARY_RANK_DELTA);
    if (decision.outcome === 'claim' && wave.dirty.size > batch.length) decision = deferOrdering(now);
    const byId = new Map(snapshot.candidates.map(item => [item.dispatchId, item]));
    const ranks = batch.flatMap<OrdinaryRankFact>(([dispatchId, verdict]) => {
        const item = byId.get(dispatchId);
        if (!item) return [];
        const observedAge = cache.monotonicNow() - (wave.observedAt.get(dispatchId) ?? -Infinity);
        const identity = { dispatchId, issue: item.issue, observedAt: Math.max(0, Math.floor(now() - observedAge)) };
        if ('rank' in verdict && verdict.rank !== undefined) return [{ ...identity, rank: verdict.rank,
            ...(verdict.state === 'held' && verdict.retryAt > now() ? { heldUntil: verdict.retryAt } : {}) }];
        // Genuine no-rank terminal/held reads are advisory exclusions only.
        // Preserve the original retry horizon (never extend it on persistence).
        const remaining = ORDINARY_TRANSIENT_OBSERVATION_MS - observedAge;
        const heldUntil = verdict.state === 'held' ? verdict.retryAt : now() + Math.floor(remaining);
        return Number.isSafeInteger(heldUntil) && heldUntil > now() ? [{ ...identity, heldUntil }] : [];
    });
    const revision = wave.durableRevision;
    const generation = wave.generation;
    return withObservations({
        ...decision, rankProgress: { ranks, waveId: wave.durableWaveId, revision }, observationsPersisted: fence => cache.persisted(wave, batch, fence),
        observationsRejected: () => { if (wave.durableRevision === revision && cache.isCurrent(wave, generation)) cache.consume(wave); },
    }, ...batch.map(([, verdict]) => verdict));
}

function missingRankEpoch(snapshot: OrdinaryIssueQueueSnapshot, progress?: OrdinaryRankProgress): boolean {
    return !!snapshot.settings.priorityLabels.length && !!progress && !progress.waveId;
}

/** Rank current waiting receipts by live labels, then SQLite receipt order.
 * Evaluate a bounded number concurrently, under a single deadline. Unreadable
 * candidates remain held, and do not prevent an independently verified one
 * from taking a worker slot. No GitHub writes, agents or task effects here. */
export async function decideOrdinaryIssueAdmission(snapshot: OrdinaryIssueQueueSnapshot, jobId: string,
    options: { read?: OrdinaryIssueRead; now?: () => number; observationCache?: OrdinaryIssueQueueObservationCache; rankProgress?: OrdinaryRankProgress } = {}): Promise<OrdinaryQueueDecision> {
    const now = options.now ?? Date.now;
    if (!snapshot.settings.respectBlockedBy && snapshot.settings.priorityLabels.length === 0) return { outcome: 'claim' };
    // A changed initial snapshot has no exact durable epoch. Do not retain
    // observations that could later be mistaken for a newly allocated wave.
    if (missingRankEpoch(snapshot, options.rankProgress)) return deferOrdering(now);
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
    if (currentVerdict.state === 'unevaluated' || currentVerdict.state === 'ranked') return deferOrdering(now);
    if (currentVerdict.state === 'held') return withObservations({ outcome: 'defer', until: currentVerdict.retryAt, persist: true }, currentVerdict);
    if (currentVerdict.state === 'withdrawal') return withObservations(liveClaim(deadlineAt, now, true), currentVerdict);
    if (currentVerdict.state !== 'ready' || !snapshot.settings.priorityLabels.length) return withObservations(liveClaim(deadlineAt, now), currentVerdict);
    // A P1 candidate can only lose to a prior FIFO receipt; younger
    // unexamined candidates cannot beat the earliest possible priority.
    const allCandidates = currentVerdict.rank === 0
        ? snapshot.candidates.filter(item => item.dispatchId === current.dispatchId || earlier(item, current)) : snapshot.candidates;
    const candidates = distinctOrdinaryCandidates({ ...snapshot, candidates: allCandidates });
    const relevant = new Set(candidates.map(item => item.dispatchId));
    const { wave } = cache.get(snapshot, now(), options.rankProgress);
    cache.recordDirect(wave, current.dispatchId, currentVerdict);
    const peerBudget = Math.max(1, Math.floor(deadlineAt - performance.now() - WINNER_RECHECK_RESERVE_MS));
    const budget = AbortSignal.any([deadline, AbortSignal.timeout(peerBudget)]);
    const finish = (decision: OrdinaryQueueDecision) => {
        if (options.rankProgress?.waveId && (wave.durableWaveId !== options.rankProgress.waveId || wave.durableRevision !== options.rankProgress.revision)) return withObservations(deferOrdering(now), currentVerdict);
        return finishObservation(decision, snapshot, current, { cache, wave, now });
    };
    if (!await fillObservationWave(candidates, snapshot, { cache, wave, read, now, budget, current, rank: currentVerdict.rank })) return finish(deferOrdering(now));
    if (winnerFor({ ...snapshot, candidates: allCandidates }, wave.entries) !== jobId) return finish(deferOrdering(now));
    if (cache.peersObservedBefore(wave, candidates, current.dispatchId, directStartedAt)) {
        return finish(liveClaim(deadlineAt, now, undefined, observationProof(cache, wave, wave.generation, { now, relevant })));
    }
    // The final proof has only the remainder of this delivery's deadline,
    // just like the bounded peer scan. A cutoff in our own remaining budget
    // is unevaluated, not evidence that the provider or target is unavailable.
    const recheck = timeoutRead(read, deadline, deadline);
    return finish(await confirmWinner(current, snapshot, currentVerdict.rank, { read: recheck, now, deadlineAt, cache, wave, relevant }));
}
