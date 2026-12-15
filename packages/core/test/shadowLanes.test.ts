import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import knex, { type Knex } from 'knex';
import { createSharedOccurrenceJournal, observeSharedOccurrence, type SharedOccurrenceReceipt } from '../src/intake/sharedOccurrenceJournal.js';
import {
    bindShadowPR, createShadowLanes, readShadowAttempt, recoverShadowPR, renewShadowLane, reserveShadowFollowup,
    reserveShadowLane, settleShadowLane, type ShadowReservation,
} from '../src/intake/shadowLanes.js';
import type { ShadowSnapshot } from '../src/intake/shadowOwnership.js';

const complete = { stopped: true, writesReconciled: true, allChildrenSettled: true };

async function fixture(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'propr-lanes-'));
    const clients: Knex[] = [];
    const connect = () => {
        const db = knex({
            client: 'better-sqlite3', connection: { filename: join(dir, 'shadow.sqlite') },
            pool: { min: 0, max: 1 }, useNullAsDefault: true,
        });
        clients.push(db);
        return db;
    };
    t.after(async () => {
        await Promise.all(clients.map(db => db.destroy()));
        await rm(dir, { recursive: true, force: true });
    });
    const first = connect();
    await createSharedOccurrenceJournal(first);
    await createShadowLanes(first);
    const observe = async (timelineEvent: string, number = 4) => (await observeSharedOccurrence(first, {
        host: 'github.com', repositoryId: '23', number, source: { kind: 'label', timelineEvent },
    })).receipt;
    return { first, second: connect(), connect, observe };
}

function snapshot(head: SharedOccurrenceReceipt, instance = 'A'): ShadowSnapshot {
    const required = [{ agent: 'agent', model: 'model' }];
    return {
        head, state: 'idle', writesReconciled: true, owner: null, pin: null, required,
        peers: [{ instance, incarnation: 'boot-1', authorized: true, ready: true, capabilities: required }],
    };
}

test('two observers proposing different owners produce one reservation; stale heads cannot skip the queue', async t => {
    const { first, second, observe } = await fixture(t);
    const head = await observe('1');
    const next = await observe('2');
    assert.equal(await reserveShadowLane(second, next, snapshot(next)), null);
    const attempts = await Promise.all(Array.from({ length: 20 }, (_, i) =>
        i % 2 ? reserveShadowLane(first, head, snapshot(head)) : reserveShadowLane(second, head, snapshot(head, 'B'))));
    const winners = attempts.filter(row => row !== null);
    assert.equal(winners.length, 1);
    const winner = winners[0];
    assert.equal(await reserveShadowLane(second, next, snapshot(next)), null);
    const other = await observe('3', 5);
    assert.ok(await reserveShadowLane(first, other, snapshot(other)));
    for (const change of [{ epoch: winner.epoch + 1 }, { incarnation: 'boot-2' }, { instance: 'C' }, next]) {
        assert.equal(await settleShadowLane(second, { ...winner, ...change }, complete), false);
    }
    assert.equal(await settleShadowLane(first, winner, complete), true);
    assert.equal(await reserveShadowLane(second, head, snapshot(head)), null);
    const successor = await reserveShadowLane(second, next, snapshot(next));
    assert.ok(successor && successor.epoch > winner.epoch);
    assert.equal(await settleShadowLane(first, winner, complete), false);
    assert.equal(await settleShadowLane(second, successor, complete), true);
});

test('restart and expiry cannot release even a seemingly idle lane without terminal evidence', async t => {
    const { first, second, connect, observe } = await fixture(t);
    const head = await observe('1');
    const next = await observe('2');
    const winner = await reserveShadowLane(first, head, snapshot(head));
    assert.ok(winner);
    await first('shadow_reservations').update({ expires: 1 });
    await first.destroy();
    const restarted = connect();
    for (const key of Object.keys(complete)) {
        assert.equal(await settleShadowLane(restarted, { ...winner, expires: 1 }, { ...complete, [key]: false }), false);
    }
    assert.equal(await reserveShadowLane(restarted, head, snapshot(head, 'B')), null);
    assert.equal(await reserveShadowLane(second, next, snapshot(next)), null);
    assert.equal(await second('shadow_reservations').first().then(row => row.settled), 0);
});

test('unrecorded, inconsistent, or unsafe requests leave storage untouched', async t => {
    const { first, observe } = await fixture(t);
    const head = await observe('1');
    for (const fake of [{ ...head, lane: 'x' }, { ...head, occurrence: 'x' }, { ...head, sequence: 10 }]) {
        assert.equal(await reserveShadowLane(first, fake, snapshot(fake)), null);
    }
    assert.equal(await reserveShadowLane(first, head, snapshot(head, 'A\0B')), null);
    assert.equal(await reserveShadowLane(first, head, null), null);
    assert.equal(await reserveShadowLane(first, head, { ...snapshot(head), writesReconciled: false }), null);
    assert.deepEqual(await first('shadow_reservations'), []);
});

test('a rolled-back token cannot settle a same-owner retry reusing the epoch', async t => {
    const { first, second, observe } = await fixture(t);
    const head = await observe('1');
    const escaped: ShadowReservation[] = [];
    await assert.rejects(first.transaction(async trx => {
        const attempt = await reserveShadowLane(trx, head, snapshot(head));
        assert.ok(attempt);
        escaped.push(attempt);
        throw new Error('simulated interruption');
    }), /simulated interruption/);
    const winner = await reserveShadowLane(second, head, snapshot(head));
    assert.ok(winner);
    const [stale] = escaped;
    assert.equal(winner.epoch, stale.epoch);
    assert.notEqual(winner.nonce, stale.nonce);
    assert.equal(await settleShadowLane(first, stale, complete), false);
    // Force identical clocks even if the two inserts crossed a second boundary.
    assert.equal(await settleShadowLane(first, { ...stale, expires: winner.expires }, complete), false);
    assert.equal(await settleShadowLane(second, winner, complete), true);
});

const pr = { host: 'GITHUB.com.', repositoryId: '23', issue: 4, number: 10 };
const recovery = { stopped: true, childrenStopped: true, checkpointRecovered: true };

async function followupFixture(t: TestContext) {
    const db = await fixture(t);
    const issue = await db.observe('1');
    const origin = await reserveShadowLane(db.first, issue, snapshot(issue, 'B'));
    assert.ok(origin);
    const comment = async (commentId: string) => (await observeSharedOccurrence(db.second, {
        ...pr, source: { kind: 'issue-comment', commentId, revision: 'original' },
    })).receipt;
    const head = await comment('44');
    const next = await comment('45');
    const both = { ...snapshot(head), peers: [...snapshot(head).peers, ...snapshot(head, 'B').peers] };
    return { ...db, origin, head, next, both };
}

test('PR conversation follows the origin across restarts, despite stale observers and other capable peers', async t => {
    const { first, second, connect, origin, head, next, both } = await followupFixture(t);
    assert.equal(await reserveShadowFollowup(second, head, both), null);
    for (const change of [{ repositoryId: '24' }, { host: 'example.org' }, { issue: 2 }, { number: pr.issue }]) {
        assert.equal(await bindShadowPR(first, origin, { ...pr, ...change }), false);
    }
    assert.equal(await bindShadowPR(first, { ...origin, nonce: '0'.repeat(36) }, pr), false);
    assert.equal(await bindShadowPR(first, origin, pr), true);
    assert.equal(await bindShadowPR(second, origin, pr), false);
    assert.equal(await settleShadowLane(first, origin, complete), true);
    assert.equal(await bindShadowPR(second, origin, { ...pr, number: 11 }), false);
    await first.destroy();
    const restarted = connect();
    assert.equal(await reserveShadowLane(second, head, snapshot(head)), null);
    assert.equal(await reserveShadowFollowup(second, head, snapshot(head)), null);
    assert.equal(await reserveShadowFollowup(second, head, { ...both, pin: 'A' }), null);
    const changed = { ...both.peers[1], incarnation: 'boot-2' };
    assert.equal(await reserveShadowLane(second, head, { ...both, peers: [changed] }), null);
    const active = await reserveShadowFollowup(restarted, head, both);
    assert.ok(active && active.instance === 'B');
    assert.equal(await settleShadowLane(restarted, active, complete), true);
    assert.equal(await reserveShadowLane(second, next, snapshot(next)), null);
    assert.equal((await reserveShadowFollowup(second, next, { ...both, head: next }))?.instance, 'B');
});

test('a late origin cannot silently adopt a PR already admitted by another observer', async t => {
    const { first, second, origin, head } = await followupFixture(t);
    const prior = await reserveShadowLane(second, head, snapshot(head));
    assert.ok(prior);
    assert.equal(await settleShadowLane(second, prior, complete), true);
    assert.equal(await bindShadowPR(first, origin, pr), false);
});

async function inFlight(t: TestContext) {
    const db = await followupFixture(t);
    assert.equal(await bindShadowPR(db.first, db.origin, pr), true);
    const prior = await reserveShadowFollowup(db.second, db.head, db.both);
    assert.ok(prior);
    const facts: ShadowSnapshot = {
        ...db.both, state: 'expired', owner: { instance: prior.instance, incarnation: prior.incarnation },
    };
    assert.equal(await recoverShadowPR(db.first, prior, facts, recovery), null);
    await db.first('shadow_reservations').where({ epoch: prior.epoch }).update({ expires: 1 });
    return { ...db, prior: { ...prior, expires: 1 }, facts };
}

test('expiry alone, uncertain recovery, incompatible peers and stale credentials all hold the PR', async t => {
    const { first, second, facts, prior, next } = await inFlight(t);
    for (const key of Object.keys(recovery)) {
        assert.equal(await recoverShadowPR(second, prior, facts, { ...recovery, [key]: false }), null);
    }
    for (const change of [
        { writesReconciled: false }, { state: 'unknown' as const }, { owner: null }, { head: next }, { pin: 'B' },
        { peers: [{ ...facts.peers[0], capabilities: [] }] }, { peers: [...facts.peers, facts.peers[1]] },
    ]) {
        assert.equal(await recoverShadowPR(second, prior, { ...facts, ...change }, recovery), null);
    }
    for (const change of [{ epoch: 100 }, { nonce: '0'.repeat(36) }, { expires: 2 }]) {
        assert.equal(await recoverShadowPR(second, { ...prior, ...change }, facts, recovery), null);
    }
    assert.equal(await reserveShadowFollowup(second, next, snapshot(next, 'B')), null);
    assert.equal(await settleShadowLane(first, prior, complete), true);
    assert.equal(await recoverShadowPR(second, prior, facts, recovery), null);
});

test('racing recoveries advance the same occurrence once, fence stale completion and preserve ordered affinity', async t => {
    const { first, second, prior, next, facts, head, both } = await inFlight(t);
    await Promise.all([first, second].map(db => db.raw('PRAGMA busy_timeout = 0')));
    const results = await Promise.all([first, second].map(db => recoverShadowPR(db, prior, facts, recovery)));
    const winners = results.filter(r => r !== null);
    assert.equal(winners.length, 1);
    const winner = winners[0];
    assert.ok(winner.epoch > prior.epoch && winner.nonce !== prior.nonce);
    assert.equal(winner.instance, 'A');
    assert.equal(winner.sequence, prior.sequence);
    assert.equal(await settleShadowLane(first, prior, complete), false);
    assert.equal(await reserveShadowFollowup(second, next, snapshot(next)), null);
    assert.equal(await settleShadowLane(second, winner, complete), true);
    assert.equal(await reserveShadowFollowup(first, head, both), null);
    assert.equal(await reserveShadowLane(first, next, snapshot(next, 'B')), null);
    assert.equal((await reserveShadowFollowup(second, next, { ...both, head: next }))?.instance, 'A');
});

test('failed replacement rolls back retirement and ownership together', async t => {
    const { first, second, prior, facts, next } = await inFlight(t);
    await first.raw(`CREATE TRIGGER interrupt BEFORE INSERT ON shadow_reservations
        BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    await assert.rejects(recoverShadowPR(first, prior, facts, recovery), /interrupted/);
    await first.raw('DROP TRIGGER interrupt');
    assert.equal(await settleShadowLane(second, prior, complete), true);
    assert.equal((await reserveShadowFollowup(second, next, snapshot(next, 'B')))?.instance, 'B');
});

test('another recovery cannot revive a stopped incarnation, but can elect its capable restart', async t => {
    const { first, second, prior, facts } = await inFlight(t);
    const winner = await recoverShadowPR(first, prior, facts, recovery);
    assert.ok(winner);
    await first('shadow_reservations').where({ epoch: winner.epoch }).update({ expires: 2 });
    const expired = { ...winner, expires: 2 };
    const again = { ...facts, owner: { instance: winner.instance, incarnation: winner.incarnation } };
    assert.equal(await recoverShadowPR(second, expired, again, recovery), null);
    const restarted = { ...facts.peers[1], incarnation: 'boot-2' };
    const fresh = await recoverShadowPR(second, expired, { ...again, peers: [restarted] }, recovery);
    assert.ok(fresh && fresh.instance === prior.instance && fresh.incarnation === 'boot-2');
    assert.equal(await settleShadowLane(first, prior, complete), false);
    assert.equal(await settleShadowLane(first, expired, complete), false);
    assert.equal(await settleShadowLane(second, fresh, complete), true);
});

test('a concurrent reader blocking commit cannot leak uncommitted ownership into the pool', async t => {
    const { first, second, prior, facts } = await inFlight(t);
    await Promise.all([first, second].map(db => db.raw('PRAGMA busy_timeout = 0')));
    await second.transaction(async reader => {
        await reader('shadow_pr_owners').select('*');
        assert.equal(await recoverShadowPR(first, prior, facts, recovery), null);
    });
    for (const db of [first, second]) {
        assert.equal((await db('shadow_pr_owners').first()).instance, prior.instance);
    }
    assert.ok(await recoverShadowPR(first, prior, facts, recovery));
});

test('outer rollback leaves the old attempt current and fences a provisional replacement', async t => {
    const { first, second, prior, facts } = await inFlight(t);
    const escaped: ShadowReservation[] = [];
    await assert.rejects(first.transaction(async trx => {
        const attempt = await recoverShadowPR(trx, prior, facts, recovery);
        assert.ok(attempt);
        escaped.push(attempt);
        throw new Error('simulated crash');
    }), /simulated crash/);
    const current = await recoverShadowPR(second, prior, facts, recovery);
    assert.ok(current);
    assert.equal(current.epoch, escaped[0].epoch);
    assert.notEqual(current.nonce, escaped[0].nonce);
    assert.equal(await settleShadowLane(first, { ...escaped[0], expires: current.expires }, complete), false);
    assert.equal(await settleShadowLane(second, current, complete), true);
});

test('a stale report for a retired peer cannot starve the next eligible successor', async t => {
    const { first, second, prior, facts, head } = await inFlight(t);
    const winner = await recoverShadowPR(first, prior, facts, recovery);
    assert.ok(winner);
    await first('shadow_reservations').where({ epoch: winner.epoch }).update({ expires: 2 });
    const after = await recoverShadowPR(second, { ...winner, expires: 2 }, {
        ...facts, owner: { instance: winner.instance, incarnation: winner.incarnation },
        peers: [...facts.peers, ...snapshot(head, 'C').peers],
    }, recovery);
    assert.equal(after?.instance, 'C');
});

test('concurrent heartbeats extend a live attempt once; a lost response can be read back after restart', async t => {
    const { first, second, connect, observe } = await fixture(t);
    const head = await observe('1');
    const original = await reserveShadowLane(first, head, snapshot(head));
    assert.ok(original);
    const prior = { ...original, expires: original.expires - 30 };
    await first('shadow_reservations').update({ expires: prior.expires });
    const busy = { ...snapshot(head), state: 'busy' as const, owner: { instance: 'A', incarnation: 'boot-1' } };
    const results = await Promise.all([first, second].map(db => renewShadowLane(db, prior, busy)));
    const winners = results.filter(result => result !== null);
    assert.equal(winners.length, 1);
    const renewed = winners[0];
    assert.ok(renewed.expires > prior.expires);
    assert.deepEqual(renewed, { ...prior, expires: renewed.expires });
    await first.destroy();
    const restarted = connect();
    assert.equal(await renewShadowLane(restarted, prior, busy), null);
    assert.equal(await bindShadowPR(second, prior, pr), false);
    assert.equal(await settleShadowLane(second, prior, complete), false);
    assert.deepEqual(await readShadowAttempt(restarted, prior), renewed);
    assert.equal(await bindShadowPR(second, renewed, pr), true);
    assert.equal(await settleShadowLane(second, renewed, complete), true);
    assert.equal(await readShadowAttempt(restarted, prior), null);
    assert.equal(await renewShadowLane(second, renewed, busy), null);
});

test('missing evidence, a drain, a stale attempt or an ineligible owner cannot renew', async t => {
    const { first, second, origin, head, next, both } = await followupFixture(t);
    assert.ok(await bindShadowPR(first, origin, pr));
    const attempt = await reserveShadowFollowup(second, head, both);
    assert.ok(attempt);
    const prior = { ...attempt, expires: attempt.expires - 30 };
    await first('shadow_reservations').where({ epoch: prior.epoch }).update({ expires: prior.expires });
    const busy: ShadowSnapshot = { ...both, state: 'busy', owner: { instance: 'B', incarnation: 'boot-1' } };
    assert.equal(await renewShadowLane(first, prior, null), null);
    for (const change of [
        { state: 'draining' as const }, { owner: null }, { owner: { instance: 'A', incarnation: 'boot-1' } },
        { head: next }, { pin: 'A' }, { writesReconciled: false }, { peers: [both.peers[0]] },
        { peers: [{ ...both.peers[1], capabilities: [] }] },
    ]) {
        assert.equal(await renewShadowLane(second, prior, { ...busy, ...change }), null);
    }
    for (const change of [{ epoch: origin.epoch }, { nonce: origin.nonce }, { incarnation: 'boot-2' }, next]) {
        assert.equal(await renewShadowLane(first, { ...prior, ...change }, busy), null);
        assert.equal(await readShadowAttempt(first, { ...prior, ...change }), null);
    }
    assert.deepEqual(await readShadowAttempt(first, prior), prior);
    await assert.rejects(first.transaction(async trx => {
        assert.ok(await renewShadowLane(trx, prior, busy));
        throw new Error('interrupted heartbeat');
    }), /interrupted heartbeat/);
    assert.deepEqual(await readShadowAttempt(second, prior), prior);
    assert.ok(await renewShadowLane(second, prior, busy));
});

test('expiry fences heartbeat even before takeover and readback never follows a successor', async t => {
    const { first, second, prior, facts } = await inFlight(t);
    const busy = { ...facts, state: 'busy' as const };
    assert.equal(await renewShadowLane(second, prior, busy), null);
    assert.deepEqual(await readShadowAttempt(first, prior), prior);
    const replacement = await recoverShadowPR(first, prior, facts, recovery);
    assert.ok(replacement);
    assert.equal(await renewShadowLane(second, prior, busy), null);
    assert.equal(await readShadowAttempt(second, prior), null);
    assert.deepEqual(await readShadowAttempt(second, replacement), replacement);
});

test('the SQLite clock bounds extensions and excludes the precise expiry second', async t => {
    const { first, observe } = await fixture(t);
    const head = await observe('1');
    let now = 100;
    const connection = await first.client.acquireConnection();
    try {
        connection.function('unixepoch', () => now);
    } finally {
        await first.client.releaseConnection(connection);
    }
    const original = await reserveShadowLane(first, head, snapshot(head));
    assert.ok(original);
    assert.equal(original.expires, 160);
    const busy = { ...snapshot(head), state: 'busy' as const, owner: { instance: 'A', incarnation: 'boot-1' } };
    assert.equal(await renewShadowLane(first, original, busy), null);
    now = 159;
    const renewed = await renewShadowLane(first, original, busy);
    assert.ok(renewed);
    assert.equal(renewed.expires, 219);
    now = 219;
    assert.equal(await renewShadowLane(first, renewed, busy), null);
    assert.deepEqual(await readShadowAttempt(first, original), renewed);
});
