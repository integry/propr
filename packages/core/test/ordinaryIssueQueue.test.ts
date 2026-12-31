import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { DelayedError, Queue, Worker, type Job } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import knex from 'knex';
import { issueDispatchLedger } from '../src/queue/issueDispatchLedger.js';
import { consumeIssueDispatch, deliverIssueDispatches, DURABLE_ISSUE_JOB, type IssueDispatchEnvelope } from '../src/queue/issueDispatchDelivery.js';
import { GitHubRateLimitError } from '../src/auth/githubRateLimit.js';
import { installSqliteRetry } from '../src/db/sqliteRetry.js';
import { rollbackIssueDispatch, readIssueDispatchMode } from '../src/queue/issueDispatchCutover.js';
import { type OrdinaryIssueRead } from '../src/queue/ordinaryIssueQueueAdmission.js';
import { OrdinaryIssueQueueObservationCache } from '../src/queue/ordinaryIssueQueueObservations.js';
import { up as migrateRankProgress } from '../src/db/migrations/20261231000000_create_ordinary_issue_queue_rank_progress.js';
import { up as migrateLabelObservations } from '../src/db/migrations/20261230010000_create_ordinary_issue_queue_label_observations.js';
import { recordOrdinaryQueueLabelObservations, recordOrdinaryQueueWebhookObservation } from '../src/queue/ordinaryIssueQueueLabelObservations.js';
import { addCutoverLegacyFixture, dispatchMigrations } from './fixtures/issueDispatchCutover.js';

const policy = { priorityLabels: ['p1', 'p2', 'p3'], respectBlockedBy: true };
const repository = 'fixture/repo';
const ISSUE = 'GET /repos/{owner}/{repo}/issues/{issue_number}';
const BLOCKED_BY = 'GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by';
const issue = (number: number, labels = ['AI'], state = 'open', id = number) => ({ id, number, state, labels: labels.map(name => ({ name })), body: '' });
const blocker = (number: number, state = 'closed', repo = repository, id = number) => ({ id, number, state, repository_url: `https://api.github.com/repos/${repo}`, labels: [] });

async function setup(t: TestContext, realTime = false) {
    const dir = await mkdtemp(join(tmpdir(), 'propr-ordinary-queue-'));
    const connect = () => installSqliteRetry(knex({ client: 'better-sqlite3', connection: { filename: join(dir, 'state.sqlite') }, useNullAsDefault: true, pool: { min: 0, max: 1 } }));
    const database = connect();
    const second = connect();
    await Promise.all([database.raw('PRAGMA busy_timeout = 20'), second.raw('PRAGMA busy_timeout = 20')]);
    t.after(async () => { await Promise.all([database.destroy(), second.destroy()]); await rm(dir, { force: true, recursive: true }); });
    await addCutoverLegacyFixture(database);
    for (const migration of dispatchMigrations) await migration.up(database);
    await migrateLabelObservations(database);
    await migrateRankProgress(database);
    await database('issue_dispatch_mode').update({ mode: 'durable' });
    let time = 10_000;
    const now = realTime ? Date.now : () => time;
    const ledger = issueDispatchLedger(database, now);
    const restart = issueDispatchLedger(second, now);
    const setPolicy = async (value?: typeof policy) => {
        await database('system_configs').insert({ key: 'repos_to_monitor', value: JSON.stringify([{ name: repository, ordinaryIssueQueue: value }]) }).onConflict('key').merge();
    };
    await setPolicy(policy);
    const create = async (number: number, repo = repository, extras: Record<string, unknown> = {}, source = 'label', occurrence = {}) => {
        const [repoOwner, repoName] = repo.split('/');
        const data = { repoOwner, repoName, number, triggeringLabel: 'AI', durableTriggerEventId: `${number}00`, ...extras };
        const reserved = await ledger.reserve({ issue: `github/issue/${number}`, jobPrefix: `fixture-${number}`, observedGeneration: 0,
            requestKey: `github-label:${number}00`, intent: { request: { kind: source }, occurrence: { repository: repo, issueNumber: number, ...occurrence } }, parentPayload: data, requireDurable: true });
        assert.equal(reserved.outcome, 'accepted');
        if (reserved.outcome !== 'accepted') throw new Error('fixture reserve');
        return { identity: reserved.identity, jobId: reserved.jobId, kind: 'parent' as const, payload: data };
    };
    const labels = new Map<number, string[]>();
    const calls: Array<{ route: string; number: number; repo: string; page?: number }> = [];
    const state = new Map<string, unknown>();
    const links = new Map<number, (page: number) => unknown | Promise<unknown>>();
    const read: OrdinaryIssueRead = async (route, params) => {
        const repo = `${params.owner}/${params.repo}`;
        calls.push({ route, number: params.issue_number, repo, page: params.page });
        if (route === BLOCKED_BY) return { data: await (links.get(params.issue_number)?.(params.page ?? 1) ?? []) };
        const result = state.get(`${repo}#${params.issue_number}`);
        if (result instanceof Error) throw result;
        return { data: result ?? issue(params.issue_number, labels.get(params.issue_number) ?? ['AI']) };
    };
    const launches: number[] = [];
    const deferred: number[] = [];
    const admissions: boolean[] = [];
    async function consume(item: IssueDispatchEnvelope, target = ledger, reader = read, observationCache?: OrdinaryIssueQueueObservationCache) {
        const job = { name: DURABLE_ISSUE_JOB, id: item.jobId, data: item, token: 'queue-lock', moveToDelayed: async (when: number) => { deferred.push(when); } } as unknown as Job<IssueDispatchEnvelope>;
        try {
            return await consumeIssueDispatch(target, job, async (owner, payload, admission) => {
                admissions.push(admission.withdrawalOnly);
                launches.push((payload as { number: number }).number);
                return owner;
            }, { now, read: reader, observationCache });
        } catch (error) {
            assert.ok(error instanceof DelayedError, `expected a retryable delay, got ${error}`);
            return { outcome: 'defer' as const };
        }
    }
    return { database, second, ledger, restart, setPolicy, create, labels, calls, state, links, read, launches, deferred, admissions, consume,
        now, advance: (delta: number) => { time += delta; } };
}

test('two ledger connections order live priorities, FIFO ties and a waiting label edit; duplicate transport cannot claim', async t => {
    const f = await setup(t);
    const a = await f.create(1), b = await f.create(2), c = await f.create(3), d = await f.create(4);
    f.labels.set(1, ['AI', 'p3']); f.labels.set(2, ['AI', 'p1']); f.labels.set(3, ['AI', 'P1']);
    const [low, high] = await Promise.all([f.consume(a), f.consume(b, f.restart)]);
    assert.equal(low.outcome, 'defer'); assert.equal(high.outcome, 'processed');
    assert.deepEqual(f.launches, [2]);
    // Equal current priorities, not original label snapshots: oldest durable
    // request wins even after its label is edited while waiting.
    f.labels.set(1, ['AI', 'P1']);
    assert.equal((await f.consume(c, f.restart)).outcome, 'defer');
    assert.equal((await f.consume(a)).outcome, 'processed');
    assert.equal((await f.consume(d)).outcome, 'defer');
    assert.equal((await f.consume(c, f.restart)).outcome, 'processed');
    assert.equal((await f.consume(d)).outcome, 'processed');
    assert.deepEqual(f.launches, [2, 1, 3, 4]);
    assert.equal((await f.consume(a, f.restart)).outcome, 'stale');
    assert.equal(await f.database('issue_dispatch_attempts').count('* as n').first().then(row => row?.n), 4);
});

test('a larger-than-budget backlog never overtakes unread newest p1; two connections resume only missing observations', { timeout: 45_000 }, async t => {
    const f = await setup(t, true);
    const candidates: IssueDispatchEnvelope[] = [];
    for (let n = 1; n <= 80; n++) {
        candidates.push(await f.create(n));
        f.labels.set(n, ['AI', n >= 78 ? 'p1' : 'p3']);
    }
    f.links.set(78, () => [blocker(900, 'open')]);
    f.state.set(`${repository}#79`, Object.assign(new Error('forbidden'), { status: 403 }));
    const slow: OrdinaryIssueRead = async (route, params) => { await sleep(180); return f.read(route, params); };
    const cache = new OrdinaryIssueQueueObservationCache();
    assert.equal((await f.consume(candidates[0], f.ledger, slow, cache)).outcome, 'defer', 'unread peers are not proven unavailable');
    assert.ok(!f.calls.some(call => call.number === 80), 'newest high priority was genuinely unread on the first budget');
    assert.deepEqual(f.launches, []);
    const [low, high] = await Promise.all([f.consume(candidates[1], f.ledger, slow, cache), f.consume(candidates[79], f.restart, slow, cache)]);
    assert.equal(low.outcome, 'defer');
    assert.equal(high.outcome, 'processed');
    assert.deepEqual(f.launches, [80]);
    assert.ok(f.calls.some(call => call.number === 78 && call.route === BLOCKED_BY), 'open blocker was actually evaluated');
    assert.ok(f.calls.some(call => call.number === 79 && call.route === ISSUE), 'genuine forbidden read was actually attempted');
    assert.ok(f.calls.length <= 2 * candidates.length + 24, `expected bounded incremental reads, got ${f.calls.length}`);
});

test('a slow but valid high-priority proof remains unevaluated, then its own full-window delivery can finish without a duplicate proof', { timeout: 35_000 }, async t => {
    const f = await setup(t, true);
    const low = await f.create(1), high = await f.create(2);
    f.labels.set(1, ['AI', 'p3']); f.labels.set(2, ['AI', 'p1']);
    const cache = new OrdinaryIssueQueueObservationCache();
    const slow: OrdinaryIssueRead = async (route, params) => {
        if (route === BLOCKED_BY && params.issue_number === 2) await sleep(6_500);
        return f.read(route, params);
    };
    assert.equal((await f.consume(low, f.ledger, slow, cache)).outcome, 'defer', 'a budget-shortened peer proof is not a genuine failure');
    assert.deepEqual(f.launches, []);
    assert.equal((await f.consume(high, f.restart, slow, cache)).outcome, 'processed', 'the high-priority delivery gets its full proof deadline');
    assert.deepEqual(f.launches, [2]);
    assert.equal((await f.database('issue_dispatch_jobs').where('id', high.jobId).first()).hold_until, null);
});

test('a concurrent unchanged lower-priority refresh cannot turn a slow valid P1 proof into a hold', { timeout: 30_000 }, async t => {
    const f = await setup(t, true);
    const low = await f.create(1), high = await f.create(2);
    f.labels.set(1, ['AI', 'p3']); f.labels.set(2, ['AI', 'p1']);
    const cache = new OrdinaryIssueQueueObservationCache();
    // Warm the same durable wave; the lower-ranked delivery loses.
    assert.equal((await f.consume(low, f.ledger, f.read, cache)).outcome, 'defer');
    let entered!: () => void;
    const inside = new Promise<void>(resolve => { entered = resolve; });
    let blockers = 0;
    f.links.set(2, async () => { blockers++; entered(); await sleep(6_500); return []; });
    const admission = f.consume(high, f.restart, f.read, cache);
    await inside;
    // A uses the first SQLite connection and refreshes its unchanged P3.
    // B's full valid P1 proof is still underway on the second connection.
    assert.equal((await f.consume(low, f.ledger, f.read, cache)).outcome, 'defer');
    assert.equal((await admission).outcome, 'processed');
    assert.equal(blockers, 1, 'a stable lower rank cannot force a shortened duplicate proof');
    assert.equal((await f.database('issue_dispatch_jobs').where('id', high.jobId).first()).hold_until, null);
    assert.equal((await f.consume(low, f.ledger, f.read, cache)).outcome, 'processed');
    assert.deepEqual(f.launches, [2, 1]);
});

test('a first-time cohort recheck that exhausts only the remaining delivery budget never persists a false hold', { timeout: 35_000 }, async t => {
    const f = await setup(t, true);
    const low = await f.create(1), high = await f.create(2);
    f.labels.set(1, ['AI', 'p3']); f.labels.set(2, ['AI', 'p1']);
    const cache = new OrdinaryIssueQueueObservationCache();
    let blockers = 0;
    f.links.set(2, async () => {
        // First full proof is valid; first-time peer observation requires a
        // final recheck with only the rest of the original 8s budget.
        await sleep(++blockers === 2 ? 6_500 : 5_000);
        return [];
    });
    assert.equal((await f.consume(high, f.ledger, f.read, cache)).outcome, 'defer');
    assert.equal(blockers, 2, 'the first-time cohort really required a final live recheck');
    const pending = await f.database('issue_dispatch_jobs').where('id', high.jobId).first();
    assert.equal(pending.state, 'pending');
    assert.equal(pending.hold_until, null, 'our shortened recheck was not a provider failure');
    assert.deepEqual(f.launches, []);
    // A complete rank wave lets the next normal full-window P1 proof finish.
    assert.equal((await f.consume(high, f.restart, f.read, cache)).outcome, 'processed');
    assert.equal(blockers, 3);
    assert.equal((await f.consume(low, f.ledger, f.read, cache)).outcome, 'processed');
    assert.deepEqual(f.launches, [2, 1]);
});

test('ordering age survives equal rank and genuine hold refresh but not new exclusions, recovery or a clock rollback', async t => {
    const f = await setup(t);
    const low = await f.create(1), high = await f.create(2);
    const snapshot = await f.ledger.ordinaryQueueSnapshot(high.identity, high.jobId, high.kind);
    assert.ok(snapshot);
    let clock = 100;
    const cache = new OrdinaryIssueQueueObservationCache(() => clock);
    const { wave } = cache.get(snapshot, f.now());
    const id = low.identity.dispatch_id, current = high.identity.dispatch_id;
    cache.recordDirect(wave, id, { state: 'ranked', rank: 2 });
    clock = 200;
    const started = clock;
    clock = 300;
    cache.recordDirect(wave, id, { state: 'ready', rank: 2 });
    assert.equal(cache.peersObservedBefore(wave, snapshot.candidates, current, started), true, 'unchanged rank is older than its refresh');
    assert.equal(wave.observedAt.get(id), clock, 'transient readiness freshness still advances');
    clock = 400;
    cache.recordDirect(wave, id, { state: 'held', rank: 2, retryAt: f.now() + 30_000 });
    assert.equal(cache.peersObservedBefore(wave, snapshot.candidates, current, started), false, 'new negative proof cannot borrow the old rank age');
    clock = 500;
    const heldStarted = clock;
    clock = 600;
    cache.recordDirect(wave, id, { state: 'held', rank: 2, retryAt: f.now() + 31_000 });
    assert.equal(cache.peersObservedBefore(wave, snapshot.candidates, current, heldStarted), true, 'unchanged live hold retains its original exclusion age');
    clock = 700;
    cache.recordDirect(wave, id, { state: 'ready', rank: 2 });
    assert.equal(cache.peersObservedBefore(wave, snapshot.candidates, current, heldStarted), false, 'recovery is contradictory evidence');
    const reset = cache.get(snapshot, f.now() - 1).wave;
    assert.equal(reset.entries.has(id), false, 'wall-clock rollback invalidates stable in-process observations');
});

test('completed cohort observations are shared by losing deliveries, but a live priority edit invalidates the wave', async t => {
    const f = await setup(t);
    const a = await f.create(1), b = await f.create(2), c = await f.create(3);
    f.labels.set(1, ['AI', 'p3']); f.labels.set(2, ['AI', 'p1']); f.labels.set(3, ['AI', 'p2']);
    const cache = new OrdinaryIssueQueueObservationCache();
    assert.equal((await f.consume(a, f.ledger, f.read, cache)).outcome, 'defer');
    const peerReads = f.calls.filter(call => call.number === 2).length;
    for (let i = 0; i < 5; i++) assert.equal((await f.consume(a, f.restart, f.read, cache)).outcome, 'defer');
    assert.equal(f.calls.filter(call => call.number === 2).length, peerReads, 'losing deliveries never rescan the complete cohort');
    f.labels.set(1, ['AI', 'P1']);
    assert.equal((await f.consume(a, f.restart, f.read, cache)).outcome, 'defer', 'newly observed rank invalidates the original claim revision');
    assert.equal((await f.consume(a, f.restart, f.read, cache)).outcome, 'processed');
    assert.equal(f.calls.filter(call => call.number === 2).length, peerReads, 'earliest p1 does not need younger peer reads after its own revision is fenced');
    assert.deepEqual(f.launches, [1]);
    assert.equal((await f.consume(c, f.ledger, f.read, cache)).outcome, 'defer');
    assert.equal((await f.consume(b, f.restart, f.read, cache)).outcome, 'processed');
    assert.deepEqual(f.launches, [1, 2]);
});

test('a known peer edit invalidates completed waves across worker processes and fences a claim already waiting on SQLite', async t => {
    const f = await setup(t);
    const a = await f.create(1), b = await f.create(2), c = await f.create(3);
    f.labels.set(1, ['AI', 'p2']); f.labels.set(2, ['AI', 'p3']); f.labels.set(3, ['AI', 'p3']);
    const left = new OrdinaryIssueQueueObservationCache(), right = new OrdinaryIssueQueueObservationCache();
    // Losing c fills a complete wave which says a outranks b. Neither a nor
    // b must deliver for a later observed edit to invalidate that wave.
    assert.equal((await f.consume(c, f.ledger, f.read, left)).outcome, 'defer');
    assert.equal((await f.consume(c, f.restart, f.read, right)).outcome, 'defer');
    const old = await f.ledger.ordinaryQueueSnapshot(a.identity, a.jobId, a.kind);
    assert.ok(old);
    f.labels.set(2, ['AI', 'p1']);
    const payload = { action: 'labeled', label: { name: 'p1' }, issue: issue(2, ['AI', 'p1']) };
    await recordOrdinaryQueueWebhookObservation(f.second, { repository, eventType: 'issues', payload, deliveryId: 'event-2' });
    const updated = await f.restart.ordinaryQueueSnapshot(a.identity, a.jobId, a.kind);
    assert.equal(updated?.labelRevision, old.labelRevision + 1);
    await recordOrdinaryQueueWebhookObservation(f.database, { repository, eventType: 'issues', payload, deliveryId: 'event-2' });  // replay
    await recordOrdinaryQueueLabelObservations(f.database, repository, [issue(2, ['p1', 'AI'])]); // identical poll
    assert.equal((await f.ledger.ordinaryQueueSnapshot(a.identity, a.jobId, a.kind))?.labelRevision, updated?.labelRevision);
    assert.equal((await f.ledger.claimOrdinaryDelivery({ identity: a.identity, jobId: a.jobId, kind: a.kind }, a.jobId, old)).outcome, 'changed');
    assert.equal((await f.consume(a, f.ledger, f.read, left)).outcome, 'defer');
    assert.equal((await f.consume(a, f.restart, f.read, right)).outcome, 'defer');
    assert.deepEqual(f.launches, []);
    assert.equal((await f.consume(b, f.restart, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'processed');
    assert.deepEqual(f.launches, [2]);
    assert.equal(await f.database('issue_dispatch_attempts').count('* as n').first().then(row => row?.n), 3);
});

test('poll observations catch a rank returning to its prior poll value after a live worker read; disabled policy has no writes', async t => {
    const f = await setup(t);
    const a = await f.create(1), b = await f.create(2), c = await f.create(3);
    f.labels.set(1, ['AI', 'p2']); f.labels.set(2, ['AI', 'p1']); f.labels.set(3, ['AI', 'p3']);
    await f.setPolicy(undefined);
    await recordOrdinaryQueueLabelObservations(f.database, repository, [issue(2, ['AI', 'p1'])]);
    assert.equal(await f.database('ordinary_issue_queue_label_observations').count('* as n').first().then(row => row?.n), 0);
    await f.setPolicy(policy);
    await recordOrdinaryQueueLabelObservations(f.database, repository, [issue(2, ['AI', 'p1'])]);
    const cache = new OrdinaryIssueQueueObservationCache();
    f.labels.set(2, ['AI', 'p3']); // missed webhook; worker sees intervening rank
    assert.equal((await f.consume(c, f.ledger, f.read, cache)).outcome, 'defer');
    assert.equal((await f.consume(c, f.ledger, f.read, cache)).outcome, 'defer');
    const before = await f.ledger.ordinaryQueueSnapshot(a.identity, a.jobId, a.kind);
    assert.ok(before);
    f.labels.set(2, ['AI', 'p1']);
    await recordOrdinaryQueueLabelObservations(f.second, repository, [issue(2, ['AI', 'p1'])]);
    assert.equal((await f.ledger.ordinaryQueueSnapshot(a.identity, a.jobId, a.kind))?.labelRevision, before.labelRevision + 1);
    assert.equal((await f.consume(a, f.ledger, f.read, cache)).outcome, 'defer');
    assert.equal((await f.consume(b, f.restart, f.read, cache)).outcome, 'processed');
    assert.deepEqual(f.launches, [2]);
});

test('new receipt or observed label edit invalidates durable rank coverage; idle progress is refreshed after restart', async t => {
    const f = await setup(t);
    const a = await f.create(1), b = await f.create(2);
    f.labels.set(1, ['AI', 'p3']); f.labels.set(2, ['AI', 'p2']);
    const cache = new OrdinaryIssueQueueObservationCache();
    assert.equal((await f.consume(a, f.ledger, f.read, cache)).outcome, 'defer');
    const before = await f.ledger.ordinaryQueueSnapshot(a.identity, a.jobId, a.kind);
    assert.ok(before);
    assert.equal((await f.restart.loadOrdinaryQueueRanks(before)).ranks.length, 2);
    const c = await f.create(3); f.labels.set(3, ['AI', 'p1']);
    const after = await f.ledger.ordinaryQueueSnapshot(a.identity, a.jobId, a.kind);
    assert.ok(after);
    assert.equal((await f.restart.loadOrdinaryQueueRanks(after)).ranks.length, 0, 'new cohort cannot reuse the old completed ordering');
    assert.equal((await f.consume(a, f.restart, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'defer');
    assert.ok(f.calls.some(call => call.number === 3));
    f.labels.set(3, ['AI', 'p3']);
    await recordOrdinaryQueueLabelObservations(f.second, repository, [issue(3, ['AI', 'p3'])]);
    assert.equal((await f.consume(a, f.restart, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'defer'); // b p2 wins
    f.labels.set(2, ['AI', 'p3']);
    f.advance(5 * 60_000 + 1); // idle outage, not an actively progressing wave
    assert.equal((await f.consume(a, f.restart, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'defer', 'newly observed edit fences prior revision');
    assert.equal((await f.consume(a, f.restart, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'processed');
    assert.deepEqual(f.launches, [1]);
    assert.equal((await f.consume(c, f.ledger, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'defer'); // b older tied
    assert.equal((await f.consume(b, f.restart, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'processed');
});

test('genuine peer cooldown expires and is rechecked even before the cohort changes', async t => {
    const f = await setup(t);
    const a = await f.create(1), b = await f.create(2), c = await f.create(3);
    f.labels.set(1, ['AI', 'p3']); f.labels.set(2, ['AI', 'p2']); f.labels.set(3, ['AI', 'p1']);
    f.links.set(3, () => { throw new GitHubRateLimitError(100_000); });
    const cache = new OrdinaryIssueQueueObservationCache();
    assert.equal((await f.consume(a, f.ledger, f.read, cache)).outcome, 'defer'); // b genuinely ready
    assert.ok(f.calls.some(call => call.number === 3 && call.route === BLOCKED_BY));
    f.advance(90_001);
    f.links.set(3, () => []);
    assert.equal((await f.consume(b, f.restart, f.read, cache)).outcome, 'defer'); // c is now ready p1
    assert.equal((await f.consume(c, f.ledger, f.read, cache)).outcome, 'processed');
    assert.deepEqual(f.launches, [3]);
});

test('129+ distinct waiting receipts make bounded durable rank progress without overtaking the newest p1', async t => {
    const f = await setup(t);
    await f.setPolicy({ priorityLabels: ['p1', 'p2', 'p3'], respectBlockedBy: false });
    const candidates: IssueDispatchEnvelope[] = [];
    for (let n = 1; n <= 145; n++) {
        candidates.push(await f.create(n));
        f.labels.set(n, ['AI', n === 145 ? 'p1' : 'p3']);
    }
    for (let attempt = 0; attempt < 4; attempt++) {
        const before = f.calls.length;
        assert.equal((await f.consume(candidates[attempt], attempt % 2 ? f.restart : f.ledger, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'defer');
        assert.ok(f.calls.length - before <= 51, `bounded peer page, got ${f.calls.length - before} reads`);
        assert.deepEqual(f.launches, [], 'no lower rank may overtake unseen or known higher work');
        f.advance(7_000);
    }
    const newest = candidates.at(-1)!;
    assert.equal((await f.consume(newest, f.restart, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'processed');
    assert.deepEqual(f.launches, [145]);
    assert.ok(f.calls.length <= 165, `restart should reuse each durable rank, got ${f.calls.length} reads`);
    for (let retry = 0; retry < 5 && f.launches.length === 1; retry++) await f.consume(candidates[0], f.restart, f.read, new OrdinaryIssueQueueObservationCache());
    assert.deepEqual(f.launches, [145, 1], 'remaining 144 ready ties preserve oldest FIFO and continue to drain');
});

test('bounded pages of genuine unavailable peers survive fresh worker caches and expire at their original retry time', async t => {
    const f = await setup(t);
    await f.setPolicy({ priorityLabels: ['p1', 'p2', 'p3'], respectBlockedBy: false });
    const peers: IssueDispatchEnvelope[] = [];
    for (let n = 1; n <= 49; n++) {
        peers.push(await f.create(n));
        f.state.set(`${repository}#${n}`, Object.assign(new Error('forbidden'), { status: 403 }));
    }
    const newest = await f.create(50); f.labels.set(50, ['AI', 'p1']);
    assert.equal((await f.consume(newest, f.ledger, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'defer');
    assert.equal(f.calls.some(call => call.number === 49), false);
    const snapshot = await f.restart.ordinaryQueueSnapshot(newest.identity, newest.jobId, newest.kind);
    assert.ok(snapshot);
    const progress = await f.restart.loadOrdinaryQueueRanks(snapshot);
    assert.equal(progress.ranks.filter(fact => fact.heldUntil === f.now() + 30_000).length, 48);
    f.advance(1001);
    assert.equal((await f.consume(newest, f.restart, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'processed');
    assert.ok(f.calls.some(call => call.number === 49));
    assert.deepEqual(f.launches, [50]);
    // Repeat with a fresh current cohort and let the genuine hold expire:
    // the recovered oldest P1 must win, never an old advisory exclusion.
    const next = await f.create(51); f.labels.set(51, ['AI', 'p1']);
    assert.equal((await f.consume(next, f.ledger, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'defer');
    f.advance(30_001);
    f.state.delete(`${repository}#1`); f.labels.set(1, ['AI', 'p1']);
    assert.equal((await f.consume(next, f.restart, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'defer');
    assert.equal((await f.consume(peers[0], f.ledger, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'processed');
    assert.deepEqual(f.launches, [50, 1]);
});

test('known-rank blocked peers persist only genuine negative readiness across bounded fresh worker pages', async t => {
    const f = await setup(t);
    for (let n = 1; n <= 49; n++) {
        await f.create(n); f.labels.set(n, ['AI', 'p1']);
        f.links.set(n, () => [blocker(100 + n, 'open')]);
    }
    const newest = await f.create(50); f.labels.set(50, ['AI', 'p1']);
    // One page of rank discovery, one page of blocked verdicts, then the
    // final peer; readiness itself is never persisted as launch authority.
    for (let attempt = 0; attempt < 4 && !f.launches.length; attempt++) {
        await f.consume(newest, attempt % 2 ? f.restart : f.ledger, f.read, new OrdinaryIssueQueueObservationCache());
        f.advance(1001);
    }
    assert.deepEqual(f.launches, [50]);
    assert.equal(f.calls.filter(call => call.route === BLOCKED_BY && call.number < 50).length, 49);
});

test('a persisted peer hold that expires just before the claim writer lock cannot authorize younger P1', async t => {
    const f = await setup(t);
    const a = await f.create(1), b = await f.create(2);
    f.labels.set(1, ['AI', 'p1']); f.labels.set(2, ['AI', 'p1']);
    const snapshot = await f.ledger.ordinaryQueueSnapshot(b.identity, b.jobId, b.kind);
    assert.ok(snapshot);
    const progress = await f.ledger.beginOrdinaryQueueRanks(b, snapshot);
    assert.ok(progress.waveId);
    const expiry = f.now() + 30_000;
    await f.ledger.recordOrdinaryQueueRanks(b, snapshot, { waveId: progress.waveId, revision: progress.revision, ranks: [{
        dispatchId: a.identity.dispatch_id, issue: a.identity.issue, heldUntil: expiry,
    }] });
    let reachedClaim = false;
    const target = { ...f.restart, claimOrdinaryDelivery: async (...args: Parameters<typeof f.restart.claimOrdinaryDelivery>) => {
        reachedClaim = true;
        f.advance(30_001); // same epoch/cohort; only the relevant hold has expired
        return f.restart.claimOrdinaryDelivery(...args);
    } };
    assert.equal((await f.consume(b, target, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'defer');
    assert.ok(reachedClaim, 'the expired peer evidence is checked inside the actual claim path');
    assert.deepEqual(f.launches, []);
    assert.equal((await f.consume(a, f.ledger, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'processed');
    assert.deepEqual(f.launches, [1]);
});

test('a newer contradictory recovery recorded by another worker fences the previously ready lower claim', async t => {
    const f = await setup(t);
    const a = await f.create(1), b = await f.create(2);
    f.labels.set(1, ['AI', 'p1']); f.labels.set(2, ['AI', 'p1']);
    const snapshot = await f.ledger.ordinaryQueueSnapshot(b.identity, b.jobId, b.kind);
    assert.ok(snapshot);
    const progress = await f.ledger.beginOrdinaryQueueRanks(b, snapshot);
    const waveId = progress.waveId;
    assert.ok(waveId);
    const identity = { dispatchId: a.identity.dispatch_id, issue: a.identity.issue };
    const initial = await f.ledger.recordOrdinaryQueueRanks(b, snapshot, { waveId, revision: progress.revision, ranks: [{ ...identity, heldUntil: f.now() + 30_000 }] });
    assert.ok(initial);
    let recovered = false;
    const target = { ...f.restart, claimOrdinaryDelivery: async (...args: Parameters<typeof f.restart.claimOrdinaryDelivery>) => {
        f.advance(1001);
        const live = await f.ledger.recordOrdinaryQueueRanks(b, snapshot, { waveId, revision: initial.revision, ranks: [{ ...identity, rank: 0 }] });
        assert.ok(live); assert.equal(live.revision, initial.revision + 1);
        recovered = true;
        return f.restart.claimOrdinaryDelivery(...args);
    } };
    assert.equal((await f.consume(b, target, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'defer');
    assert.ok(recovered); assert.deepEqual(f.launches, []);
    const after = await f.restart.loadOrdinaryQueueRanks(snapshot);
    assert.equal(after.waveId, waveId, 'contradictory recovery preserves established rank coverage');
    assert.equal(after.ranks.length, 2);
    assert.equal((await f.consume(b, f.restart, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'defer');
    assert.equal((await f.consume(a, f.ledger, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'processed');
    assert.deepEqual(f.launches, [1]);
});

test('a late rankless observation cannot overwrite a more recent successful rank within the same durable epoch', async t => {
    const f = await setup(t);
    const a = await f.create(1), b = await f.create(2);
    const snapshot = await f.ledger.ordinaryQueueSnapshot(b.identity, b.jobId, b.kind);
    assert.ok(snapshot);
    const progress = await f.ledger.beginOrdinaryQueueRanks(b, snapshot);
    const waveId = progress.waveId;
    assert.ok(waveId);
    const identity = { dispatchId: a.identity.dispatch_id, issue: a.identity.issue };
    const earlier = f.now(); f.advance(1001);
    assert.ok(await f.restart.recordOrdinaryQueueRanks(b, snapshot, { waveId, revision: progress.revision, ranks: [{ ...identity, rank: 0, observedAt: f.now() }] }));
    assert.equal(await f.ledger.recordOrdinaryQueueRanks(b, snapshot, { waveId, revision: progress.revision, ranks: [{ ...identity, heldUntil: earlier + 30_000, observedAt: earlier }] }), null);
    assert.deepEqual((await f.restart.loadOrdinaryQueueRanks(snapshot)).ranks, [{ ...identity, rank: 0 }]);
    f.labels.set(1, ['AI', 'p1']); f.labels.set(2, ['AI', 'p1']);
    assert.equal((await f.consume(b, f.restart, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'defer');
    assert.equal((await f.consume(a, f.ledger, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'processed');
    assert.deepEqual(f.launches, [1]);
});

test('sixteen individually valid 7s observations keep rank progress beyond the former 90s wave limit and restart', async t => {
    const f = await setup(t);
    const candidates: IssueDispatchEnvelope[] = [];
    for (let n = 1; n <= 16; n++) {
        candidates.push(await f.create(n));
        f.labels.set(n, ['AI', n === 16 ? 'p1' : 'p3']);
    }
    let clock = 0;
    for (let i = 0; i < 16; i++) {
        const item = candidates[i];
        const target = i % 2 ? f.restart : f.ledger;
        const snapshot = await target.ordinaryQueueSnapshot(item.identity, item.jobId, item.kind);
        assert.ok(snapshot);
        const progress = await target.beginOrdinaryQueueRanks(item, snapshot);
        const cache = new OrdinaryIssueQueueObservationCache(() => clock);
        const { wave } = cache.get(snapshot, f.now(), progress);
        assert.equal(wave.entries.size, i, 'every prior rank survives a separate connection and fresh process cache');
        // One valid full-window delivery consumes seven seconds. No shortened
        // peer blocker proof can be assumed ready or unavailable in that time.
        clock += 7000;
        f.advance(7000);
        const observed = { id: i + 1, labels: ['AI', i === 15 ? 'p1' : 'p3'], state: 'open' };
        const rank = i === 15 ? 0 : 2;
        cache.recordDirect(wave, item.identity.dispatch_id, { state: 'ready', rank, observation: observed });
        await target.recordOrdinaryQueueLabels(snapshot, [observed]);
        assert.ok(await target.recordOrdinaryQueueRanks(item, snapshot, {
            waveId: progress.waveId, revision: progress.revision, ranks: [{ dispatchId: item.identity.dispatch_id, issue: item.identity.issue, rank }],
        }));
    }
    assert.ok(clock > 90_000);
    const high = candidates[15];
    assert.equal((await f.consume(high, f.restart, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'processed');
    assert.deepEqual(f.launches, [16]);
    assert.equal(f.calls.filter(call => call.route === BLOCKED_BY).length, 1, 'only the real winner requires blocker proof after rank discovery');
});

test('earliest verified p1 needs no younger rank or dependency reads even in a large cohort', async t => {
    const f = await setup(t);
    const first = await f.create(1);
    f.labels.set(1, ['AI', 'p1']);
    for (let n = 2; n <= 130; n++) await f.create(n);
    assert.equal((await f.consume(first)).outcome, 'processed');
    assert.deepEqual(f.launches, [1]);
    assert.equal(f.calls.length, 2);
    assert.ok(f.calls.every(call => call.number === 1));
});

test('a consumed durable rank epoch cannot be resurrected by a suspended worker after an identical retry', async t => {
    const f = await setup(t);
    const item = await f.create(1);
    const snapshot = await f.ledger.ordinaryQueueSnapshot(item.identity, item.jobId, item.kind);
    assert.ok(snapshot);
    const progress = await f.ledger.beginOrdinaryQueueRanks(item, snapshot);
    assert.ok(progress.waveId);
    await f.ledger.recordOrdinaryQueueLabels(snapshot, [issue(1, ['AI', 'p1'])]);
    const oldDelta = { waveId: progress.waveId, revision: progress.revision, ranks: [{ dispatchId: item.identity.dispatch_id, issue: item.identity.issue, rank: 0 }] };
    const fence = await f.ledger.recordOrdinaryQueueRanks(item, snapshot, oldDelta);
    assert.deepEqual(fence, { waveId: progress.waveId, revision: progress.revision });
    assert.ok(fence);
    const claim = await f.ledger.claimOrdinaryDelivery(item, item.jobId, snapshot, { rankFence: fence });
    assert.equal(claim.outcome, 'claimed');
    if (claim.outcome !== 'claimed') throw new Error('claim required');
    assert.ok(await f.ledger.allowRetry(claim.claimed.owner));
    const retried = await f.restart.ordinaryQueueSnapshot(item.identity, item.jobId, item.kind);
    assert.ok(retried);
    const replacement = await f.restart.beginOrdinaryQueueRanks(item, retried);
    assert.ok(replacement.waveId);
    assert.notEqual(replacement.waveId, progress.waveId);
    assert.deepEqual(replacement.ranks, []);
    assert.equal(await f.ledger.recordOrdinaryQueueRanks(item, snapshot, oldDelta), null, 'stale writer cannot restore old rank evidence');
    assert.equal((await f.ledger.claimOrdinaryDelivery(item, item.jobId, snapshot, { rankFence: fence })).outcome, 'changed');
    assert.deepEqual((await f.restart.loadOrdinaryQueueRanks(retried)).ranks, []);
});

test('observed label revision fences a stale rank writer and two independent caches order one claim', async t => {
    const f = await setup(t);
    const low = await f.create(1), high = await f.create(2);
    f.labels.set(1, ['AI', 'p3']); f.labels.set(2, ['AI', 'p2']);
    const old = await f.ledger.ordinaryQueueSnapshot(low.identity, low.jobId, low.kind);
    assert.ok(old);
    const progress = await f.ledger.beginOrdinaryQueueRanks(low, old);
    assert.ok(progress.waveId);
    f.labels.set(2, ['AI', 'p1']);
    await recordOrdinaryQueueLabelObservations(f.second, repository, [issue(2, ['AI', 'p1'])]);
    assert.equal(await f.ledger.recordOrdinaryQueueRanks(low, old, { waveId: progress.waveId, revision: progress.revision,
        ranks: [{ dispatchId: low.identity.dispatch_id, issue: low.identity.issue, rank: 2 }] }), null);
    const [loser, winner] = await Promise.all([
        f.consume(low, f.ledger, f.read, new OrdinaryIssueQueueObservationCache()),
        f.consume(high, f.restart, f.read, new OrdinaryIssueQueueObservationCache()),
    ]);
    assert.equal(loser.outcome, 'defer');
    if (winner.outcome !== 'processed') assert.equal((await f.consume(high, f.restart, f.read, new OrdinaryIssueQueueObservationCache())).outcome, 'processed');
    assert.deepEqual(f.launches, [2]);
});

test('40 healthy slow reads never authorize the older p3 ahead of a newer p1', { timeout: 30_000 }, async t => {
    const f = await setup(t, true);
    const candidates: IssueDispatchEnvelope[] = [];
    for (let n = 1; n <= 40; n++) {
        candidates.push(await f.create(n));
        f.labels.set(n, ['AI', n === 40 ? 'p1' : 'p3']);
    }
    const slow: OrdinaryIssueRead = async (route, params) => { await sleep(400); return f.read(route, params); };
    assert.equal((await f.consume(candidates[0], f.ledger, slow, new OrdinaryIssueQueueObservationCache())).outcome, 'defer');
    assert.deepEqual(f.launches, []);
    for (let retry = 0; retry < 3 && !f.launches.length; retry++) await f.consume(candidates[39], f.restart, slow, new OrdinaryIssueQueueObservationCache());
    assert.deepEqual(f.launches, [40]);
});

test('a pending receipt not claimable by this transport cannot starve independent ready work', async t => {
    const f = await setup(t);
    const a = await f.create(1), b = await f.create(2);
    f.labels.set(1, ['AI', 'p1']); f.labels.set(2, ['AI', 'p2']);
    const incompatible = await f.ledger.admit(a.identity, a.jobId, 'older-run-key');
    assert.ok(incompatible);
    assert.ok(await f.ledger.allowRetry(incompatible));
    assert.equal((await f.consume(b, f.restart)).outcome, 'processed');
    assert.equal((await f.consume(a)).outcome, 'stale');
    assert.deepEqual(f.launches, [2]);
});

test('a new reservation/config edit invalidates an observed ordering beneath the claim writer lock', async t => {
    const f = await setup(t);
    const a = await f.create(1);
    const original = await f.ledger.ordinaryQueueSnapshot(a.identity, a.jobId, a.kind);
    assert.ok(original);
    await f.create(2);
    assert.deepEqual(await f.restart.claimOrdinaryDelivery(a, a.jobId, original), { outcome: 'changed' });
    const current = await f.ledger.ordinaryQueueSnapshot(a.identity, a.jobId, a.kind);
    assert.ok(current);
    await f.setPolicy({ priorityLabels: ['p2'], respectBlockedBy: true });
    assert.deepEqual(await f.restart.claimOrdinaryDelivery(a, a.jobId, current), { outcome: 'changed' });
    assert.equal((await f.database('issue_dispatch_jobs').where('id', a.jobId).first()).state, 'pending');
});

test('a live proof that expires while awaiting the SQLite writer cannot claim', async t => {
    const f = await setup(t);
    const candidate = await f.create(1);
    const snapshot = await f.ledger.ordinaryQueueSnapshot(candidate.identity, candidate.jobId, candidate.kind);
    assert.ok(snapshot);
    assert.deepEqual(await f.restart.claimOrdinaryDelivery(candidate, candidate.jobId, snapshot, performance.now() - 1), { outcome: 'changed' });
    assert.deepEqual(await f.restart.claimOrdinaryDelivery(candidate, candidate.jobId, snapshot, { deadlineAt: performance.now() + 1000, stillCurrent: () => false }), { outcome: 'changed' });
    assert.equal((await f.database('issue_dispatch_jobs').where('id', candidate.jobId).first()).state, 'pending');
});

test('enabling while a disabled ordinary delivery awaits claim cannot bypass the newly active dependency policy', async t => {
    const f = await setup(t);
    const candidate = await f.create(1);
    await f.setPolicy(undefined);
    f.links.set(1, () => [blocker(90, 'open')]);
    const racing = { ...f.ledger, ordinaryQueueSnapshot: async (...args: Parameters<typeof f.ledger.ordinaryQueueSnapshot>) => {
        const snapshot = await f.ledger.ordinaryQueueSnapshot(...args);
        assert.ok(snapshot && !snapshot.settings.respectBlockedBy && !snapshot.settings.priorityLabels.length);
        await f.setPolicy(policy);
        return snapshot;
    } };
    assert.equal((await f.consume(candidate, racing)).outcome, 'defer');
    assert.equal(f.calls.length, 0, 'disabled observations do not make GitHub reads');
    assert.equal((await f.consume(candidate, f.restart)).outcome, 'defer');
    assert.deepEqual(f.launches, []);
    assert.equal((await f.database('issue_dispatch_jobs').where('id', candidate.jobId).first()).state, 'pending');
});

test('a temporary hold expiring between null observation and claim cannot bypass active ordinary policy', async t => {
    const f = await setup(t);
    const candidate = await f.create(1);
    f.links.set(1, () => [blocker(90, 'open')]);
    const racing = { ...f.ledger, ordinaryQueueSnapshot: async (...args: Parameters<typeof f.ledger.ordinaryQueueSnapshot>) => {
        await f.database('issue_dispatch_jobs').where('id', candidate.jobId).update({ hold_until: f.now() + 1 });
        const snapshot = await f.ledger.ordinaryQueueSnapshot(...args);
        assert.equal(snapshot, null);
        f.advance(2);
        return snapshot;
    } };
    assert.equal((await f.consume(candidate, racing)).outcome, 'defer');
    assert.equal(f.calls.length, 0);
    assert.equal((await f.consume(candidate, f.restart)).outcome, 'defer');
    assert.deepEqual(f.launches, []);
    assert.equal((await f.database('issue_dispatch_jobs').where('id', candidate.jobId).first()).state, 'pending');
});

test('a concurrent active hold preserves the pending transport at its exact deadline rather than a stale ACK', async t => {
    const f = await setup(t);
    const candidate = await f.create(1);
    const until = f.now() + 50_000;
    const racing = { ...f.ledger, ordinaryQueueSnapshot: async (...args: Parameters<typeof f.ledger.ordinaryQueueSnapshot>) => {
        await f.database('issue_dispatch_jobs').where('id', candidate.jobId).update({ hold_until: until });
        return f.ledger.ordinaryQueueSnapshot(...args);
    } };
    assert.equal((await f.consume(candidate, racing)).outcome, 'defer');
    assert.equal(f.deferred.at(-1), until);
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.launches, []);
    assert.equal((await f.database('issue_dispatch_jobs').where('id', candidate.jobId).first()).state, 'pending');
});

test('lost dependency hold race keeps the exact existing hold and does not ACK a pending receipt', async t => {
    const f = await setup(t);
    const candidate = await f.create(1);
    f.links.set(1, () => [blocker(90, 'open')]);
    const until = f.now() + 100_000;
    const racing = { ...f.ledger, holdOrdinaryDelivery: async (...args: Parameters<typeof f.ledger.holdOrdinaryDelivery>) => {
        await f.database('issue_dispatch_jobs').where('id', candidate.jobId).update({ hold_until: until });
        return f.ledger.holdOrdinaryDelivery(...args);
    } };
    assert.equal((await f.consume(candidate, racing)).outcome, 'defer');
    assert.equal(f.deferred.at(-1), until);
    assert.deepEqual(f.launches, []);
    assert.equal((await f.database('issue_dispatch_jobs').where('id', candidate.jobId).first()).state, 'pending');
});

test('winner must re-prove a blocker that reopens while its waiting peers are read', async t => {
    const f = await setup(t);
    const b = await f.create(2), a = await f.create(1);
    f.labels.set(1, ['AI', 'p1']); f.labels.set(2, ['AI', 'p2']);
    f.links.set(1, () => [blocker(90)]);
    f.state.set(`${repository}#90`, issue(90, [], 'closed'));
    const racing: OrdinaryIssueRead = async (route, params) => {
        if (route === ISSUE && params.issue_number === 2) f.state.set(`${repository}#90`, issue(90, [], 'open'));
        return f.read(route, params);
    };
    assert.equal((await f.consume(a, f.restart, racing)).outcome, 'defer');
    assert.ok(f.calls.filter(call => call.route === ISSUE && call.number === 90).length >= 2);
    assert.equal((await f.consume(b)).outcome, 'processed');
    assert.deepEqual(f.launches, [2]);
});

test('winner whose live priority changes during cohort read is re-ranked before it can claim', async t => {
    const f = await setup(t);
    const b = await f.create(2), a = await f.create(1);
    f.labels.set(1, ['AI', 'p1']); f.labels.set(2, ['AI', 'p2']);
    const racing: OrdinaryIssueRead = async (route, params) => {
        if (route === ISSUE && params.issue_number === 2) f.labels.set(1, ['AI', 'p3']);
        return f.read(route, params);
    };
    assert.equal((await f.consume(a, f.restart, racing)).outcome, 'defer');
    assert.equal((await f.consume(b)).outcome, 'processed');
    assert.equal((await f.consume(a)).outcome, 'processed');
    assert.deepEqual(f.launches, [2, 1]);
});

test('blocked, unknown or cross-repo unauthorized high priority issues do not prevent ready work', async t => {
    const f = await setup(t);
    const a = await f.create(1), b = await f.create(2), c = await f.create(3);
    f.labels.set(1, ['AI', 'p1']); f.labels.set(2, ['AI', 'p1']); f.labels.set(3, ['AI', 'p3']);
    f.links.set(1, () => [blocker(90, 'open')]);
    f.links.set(2, () => [blocker(91, 'closed', 'other/repo')]);
    f.state.set('other/repo#91', Object.assign(new Error('forbidden'), { status: 403 }));
    assert.equal((await f.consume(c)).outcome, 'processed');
    assert.equal((await f.consume(a)).outcome, 'defer');
    assert.equal((await f.consume(b, f.restart)).outcome, 'defer');
    assert.deepEqual(f.launches, [3]);
    assert.equal((await f.database('issue_dispatch_jobs').where('id', b.jobId).first()).hold_until, 40_000);
    assert.ok(f.calls.some(call => call.route === ISSUE && call.repo === 'other/repo' && call.number === 91));
    f.links.set(1, () => [blocker(90)]); f.state.set(`${repository}#90`, issue(90, [], 'closed'));
    f.state.set('other/repo#91', issue(91, [], 'closed'));
    f.advance(30_001);
    assert.equal((await f.consume(b, f.restart)).outcome, 'defer'); // FIFO when both become ready
    assert.equal((await f.consume(a, f.restart)).outcome, 'processed');
    assert.equal((await f.consume(b)).outcome, 'processed');
    assert.deepEqual(f.launches, [3, 1, 2]);
});

test('incomplete/overfull blocked-by pages and malformed/mismatched closure hold; complete cross-page exact proof releases', async t => {
    const f = await setup(t);
    await f.setPolicy({ priorityLabels: [], respectBlockedBy: true });
    const candidate = await f.create(1);
    f.links.set(1, () => ({ malformed: true }));
    assert.equal((await f.consume(candidate)).outcome, 'defer');
    f.advance(30_001);
    f.links.set(1, page => Array.from({ length: 100 }, (_, index) => blocker(1000 + page * 100 + index)));
    const allClosed: OrdinaryIssueRead = async (route, params) => route === ISSUE && params.issue_number >= 1000
        ? { data: issue(params.issue_number, [], 'closed') } : f.read(route, params);
    assert.equal((await f.consume(candidate, f.restart, allClosed)).outcome, 'defer');
    assert.ok(f.calls.some(call => call.route === BLOCKED_BY && call.page === 10));
    f.advance(30_001);
    f.links.set(1, page => page === 1 ? Array.from({ length: 100 }, (_, index) => blocker(1000 + index)) : [blocker(91, 'closed', 'other/repo')]);
    f.state.set('other/repo#91', issue(91, [], 'closed', 92));
    assert.equal((await f.consume(candidate, f.restart, allClosed)).outcome, 'defer');
    f.advance(30_001);
    f.state.set('other/repo#91', issue(91, [], 'closed'));
    assert.equal((await f.consume(candidate, f.restart, allClosed)).outcome, 'processed');
    assert.deepEqual(f.launches, [1]);
});

test('cooldown is retained across restart; withdrawal is handed to existing guard rather than bypassed by dependencies', async t => {
    const f = await setup(t);
    const candidate = await f.create(1);
    f.links.set(1, () => { throw new GitHubRateLimitError(100_000); });
    assert.equal((await f.consume(candidate)).outcome, 'defer');
    assert.equal((await f.database('issue_dispatch_jobs').where('id', candidate.jobId).first()).hold_until, 100_000);
    const reads = f.calls.length;
    assert.equal((await f.consume(candidate, f.restart)).outcome, 'defer');
    assert.equal(f.calls.length, reads);
    assert.equal(f.deferred.at(-1), 100_000);
    f.advance(90_001);
    f.state.set(`${repository}#1`, issue(1, [], 'closed'));
    // In production this executes the original exact trigger-withdrawal guard
    // before effects. Confirm the held parent reaches that path, not the failed
    // dependency endpoint, and the same original receipt is consumed.
    const before = f.calls.filter(call => call.route === BLOCKED_BY).length;
    assert.equal((await f.consume(candidate, f.restart)).outcome, 'processed');
    assert.equal(f.calls.filter(call => call.route === BLOCKED_BY).length, before);
    assert.deepEqual(f.admissions, [true]);
    assert.equal(await f.database('issue_dispatch_attempts').count('* as n').first().then(row => row?.n), 1);
});

test('default-off and plan/submission/retry/goal/publication receipts make no scheduling GitHub reads', async t => {
    const f = await setup(t);
    const ordinary = await f.create(1);
    await f.setPolicy(undefined);
    assert.equal((await f.consume(ordinary)).outcome, 'processed');
    assert.equal(f.calls.length, 0);
    await f.setPolicy(policy);
    const excluded = [await f.create(2, repository, {}, 'plan'), await f.create(3, repository, {}, 'label', { plan: { id: 1 } }),
        await f.create(4, repository, {}, 'label', { submission: { id: 's' } }), await f.create(5, repository, {}, 'retry'),
        await f.create(6, repository, { agentAdmissionParent: 'goal:fixture' }), await f.create(7, repository, { issuePublication: {} }),
        await f.create(8, repository, { isRetryFromRateLimit: true }), await f.create(9, 'other/repo')];
    for (const item of excluded) assert.equal((await f.consume(item)).outcome, 'processed');
    assert.equal(f.calls.length, 0);
});

test('a pending initial execution remains ordered after matrix creation; actual started sibling stays on prior path', async t => {
    const f = await setup(t);
    const a = await f.create(1), b = await f.create(2);
    f.labels.set(1, ['AI', 'p1']); f.labels.set(2, ['AI', 'p2']);
    const result = await f.consume(a);
    assert.equal(result.outcome, 'processed');
    if (result.outcome !== 'processed') throw new Error('parent');
    assert.ok(await f.ledger.completeParent(result.result, [{ key: 'a', payload: { ...(a.payload as object), isChildJob: true } }, { key: 'b', payload: { ...(a.payload as object), isChildJob: true } }]));
    const rows = await f.database('issue_dispatch_jobs').where({ dispatch_id: a.identity.dispatch_id, kind: 'execution' }).orderBy('rowid');
    const child = (row: typeof rows[number]) => ({ identity: a.identity, jobId: row.id, kind: 'execution' as const, payload: JSON.parse(row.payload) });
    assert.equal((await f.consume(b, f.restart)).outcome, 'defer');
    assert.equal((await f.consume(child(rows[1]), f.restart)).outcome, 'defer');
    const first = await f.consume(child(rows[0]));
    assert.equal(first.outcome, 'processed');
    if (first.outcome !== 'processed') throw new Error('child');
    assert.ok(await f.ledger.recordExecutionStart(first.result));
    f.links.set(1, () => { throw Error('already running'); });
    const before = f.calls.length;
    assert.equal((await f.consume(child(rows[1]), f.restart)).outcome, 'processed');
    assert.equal(f.calls.length, before);
});

test('rollback cannot silently bypass enabled ordinary issue scheduling', async t => {
    const f = await setup(t);
    const queue = { toKey: (key: string) => key, getBackend: () => ({ client: Promise.resolve({ llen: async () => 0 }) }), isPaused: async () => true, getJobs: async () => [] };
    const proof = { producersStopped: true, executionsReconciled: true };
    await assert.rejects(rollbackIssueDispatch(f.database, queue, proof, 'durable'), /Disable ordinary issue/);
    assert.equal(await readIssueDispatchMode(f.database), 'durable');
    await f.setPolicy(undefined);
    assert.equal((await rollbackIssueDispatch(f.database, queue, proof, 'durable')).state, 'legacy_restored');
});

const redisPort = Number(process.env.PROPR_TEST_REDIS_PORT ?? (process.env.PROPR_REQUIRE_REDIS_INTEGRATION === '1' ? process.env.REDIS_PORT ?? 6379 : undefined));
test('real BullMQ two-slot durable admission observes priority edits and stable FIFO while unrelated work continues', { skip: !redisPort, timeout: 20_000 }, async t => {
    const f = await setup(t, true);
    const connection = { host: '127.0.0.1', port: redisPort };
    const queue = new Queue<IssueDispatchEnvelope>(`ordinary-order-${randomUUID()}`, { connection });
    const hold = new Map<number, () => void>();
    const launches: number[] = [];
    const worker = new Worker<IssueDispatchEnvelope>(queue.name, job => consumeIssueDispatch(f.restart, job, async (owner, payload) => {
        const number = (payload as { number: number }).number;
        launches.push(number);
        await new Promise<void>(resolve => hold.set(number, resolve));
        await f.restart.finish(owner, 'completed');
    }, { read: f.read }), { connection, concurrency: 2, autorun: false });
    t.after(async () => { hold.forEach(release => release()); await worker.close(true); await queue.obliterate({ force: true }); await queue.close(); });
    await worker.waitUntilReady();
    await f.create(1);
    const b = await f.create(2), c = await f.create(3), d = await f.create(4);
    // Reserve explicitly in deterministic receipt order for ties.
    const firstTwo = await f.database('issue_dispatch_attempts').orderBy('rowid').select('issue');
    assert.equal(firstTwo.length, 4);
    f.labels.set(1, ['AI', 'p3']); f.labels.set(2, ['AI', 'p1']); f.labels.set(3, ['AI', 'p2']); f.labels.set(4, ['AI', 'p1']);
    f.links.set(4, () => [blocker(90, 'open')]);
    await deliverIssueDispatches(f.ledger, queue);
    void worker.run();
    async function until(check: () => boolean) {
        const deadline = Date.now() + 10_000;
        while (!check()) { if (Date.now() > deadline) assert.fail('worker admission did not converge'); await sleep(20); }
    }
    await until(() => launches.length === 2);
    assert.deepEqual(launches, [2, 3]);
    f.labels.set(1, ['AI', 'p1']);
    hold.get(2)!();
    await until(() => launches.length === 3);
    assert.deepEqual(launches, [2, 3, 1]);
    assert.equal((await f.database('issue_dispatch_jobs').where('id', d.jobId).first()).state, 'pending');
    assert.equal((await f.database('issue_dispatch_jobs').where('id', b.jobId).first()).state, 'completed');
    assert.equal((await f.database('issue_dispatch_jobs').where('id', c.jobId).first()).state, 'running');
});
