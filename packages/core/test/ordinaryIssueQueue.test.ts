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
import { MAX_ORDINARY_PRIORITY_COHORT, ORDINARY_OBSERVATION_BACKOFF_MS, ORDINARY_OBSERVATION_COMPLETE_REUSE_MS, ORDINARY_OBSERVATION_MAX_WAVE_MS, OrdinaryIssueQueueObservationCache } from '../src/queue/ordinaryIssueQueueObservations.js';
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
    assert.ok(f.calls.filter(call => call.number === 2).length > peerReads, 'live rank change forces a fresh wave');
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

test('new receipt, completed cache expiry and a process restart all require fresh complete observations', async t => {
    const f = await setup(t);
    const a = await f.create(1), b = await f.create(2);
    f.labels.set(1, ['AI', 'p3']); f.labels.set(2, ['AI', 'p2']);
    let clock = 0;
    const cache = new OrdinaryIssueQueueObservationCache(() => clock);
    assert.equal((await f.consume(a, f.ledger, f.read, cache)).outcome, 'defer');
    const c = await f.create(3); f.labels.set(3, ['AI', 'p1']);
    assert.equal((await f.consume(a, f.restart, f.read, cache)).outcome, 'defer');
    assert.ok(f.calls.some(call => call.number === 3));
    const before = f.calls.filter(call => call.number === 3).length;
    clock += ORDINARY_OBSERVATION_COMPLETE_REUSE_MS + 1;
    f.labels.set(3, ['AI', 'p3']);
    assert.equal((await f.consume(a, f.ledger, f.read, cache)).outcome, 'defer'); // b p2 wins
    assert.ok(f.calls.filter(call => call.number === 3).length > before, 'expired complete observations were refreshed');
    const again = f.calls.filter(call => call.number === 2).length;
    const restarted = new OrdinaryIssueQueueObservationCache();
    f.labels.set(2, ['AI', 'p3']);
    assert.equal((await f.consume(a, f.restart, f.read, restarted)).outcome, 'defer', 'restart observes a new durable rank revision');
    assert.equal((await f.consume(a, f.restart, f.read, restarted)).outcome, 'processed');
    assert.ok(f.calls.filter(call => call.number === 2).length > again, 'a new process/cache starts from no observations');
    assert.deepEqual(f.launches, [1]);
    assert.equal((await f.consume(c, f.ledger, f.read, restarted)).outcome, 'defer'); // b older tied
    assert.equal((await f.consume(b, f.restart, f.read, restarted)).outcome, 'processed');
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

test('oversized cohort and expired partial observation wave visibly back off without silent FIFO or terminal ACK', async t => {
    const f = await setup(t);
    const a = await f.create(1);
    for (let n = 2; n <= MAX_ORDINARY_PRIORITY_COHORT + 1; n++) await f.create(n);
    const cache = new OrdinaryIssueQueueObservationCache();
    assert.equal((await f.consume(a, f.ledger, f.read, cache)).outcome, 'defer');
    assert.equal(f.deferred.at(-1), f.now() + ORDINARY_OBSERVATION_BACKOFF_MS);
    assert.equal(f.calls.length, 2, 'oversized cohort does not amplify peer reads');
    assert.deepEqual(f.launches, []);
    const other = await f.create(999, 'other/repo');
    assert.equal((await f.consume(other, f.restart, f.read, cache)).outcome, 'processed');
    assert.equal((await f.database('issue_dispatch_jobs').where('id', a.jobId).first()).state, 'pending');
    // Reduce the ready cohort, then simulate an interrupted partial wave aging
    // past its bounded proof window. It backs off instead of claiming.
    await f.database('issue_dispatch_jobs').whereNot('id', a.jobId).where('state', 'pending').update({ hold_until: f.now() + 100_000 });
    const b = await f.create(500);
    let clock = 0;
    const expiring = new OrdinaryIssueQueueObservationCache(() => clock);
    const snap = await f.ledger.ordinaryQueueSnapshot(a.identity, a.jobId, a.kind);
    assert.ok(snap);
    expiring.get(snap, f.now());
    clock = ORDINARY_OBSERVATION_MAX_WAVE_MS + 1;
    assert.equal((await f.consume(a, f.restart, f.read, expiring)).outcome, 'defer');
    assert.equal(f.deferred.at(-1), f.now() + ORDINARY_OBSERVATION_BACKOFF_MS);
    assert.equal((await f.database('issue_dispatch_jobs').where('id', b.jobId).first()).state, 'pending');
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
    const a = await f.create(1), b = await f.create(2);
    f.labels.set(1, ['AI', 'p1']); f.labels.set(2, ['AI', 'p2']);
    f.links.set(1, () => [blocker(90)]);
    f.state.set(`${repository}#90`, issue(90, [], 'closed'));
    const racing: OrdinaryIssueRead = async (route, params) => {
        if (route === BLOCKED_BY && params.issue_number === 2) f.state.set(`${repository}#90`, issue(90, [], 'open'));
        return f.read(route, params);
    };
    assert.equal((await f.consume(a, f.restart, racing)).outcome, 'defer');
    assert.ok(f.calls.filter(call => call.route === ISSUE && call.number === 90).length >= 2);
    assert.equal((await f.consume(b)).outcome, 'processed');
    assert.deepEqual(f.launches, [2]);
});

test('winner whose live priority changes during cohort read is re-ranked before it can claim', async t => {
    const f = await setup(t);
    const a = await f.create(1), b = await f.create(2);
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
