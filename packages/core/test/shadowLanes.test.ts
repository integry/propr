import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import knex, { type Knex } from 'knex';
import { createSharedOccurrenceJournal, observeSharedOccurrence, type SharedOccurrenceReceipt } from '../src/intake/sharedOccurrenceJournal.js';
import { createShadowLanes, reserveShadowLane, settleShadowLane, type ShadowReservation } from '../src/intake/shadowLanes.js';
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
