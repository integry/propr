import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import knex from 'knex';
import { compareShadowOwnership, type ShadowSnapshot } from '../src/intake/shadowOwnership.js';
import {
    createSharedOccurrenceJournal, observeSharedOccurrence, type SharedOccurrence,
} from '../src/intake/sharedOccurrenceJournal.js';

const target = { host: 'github.com', repositoryId: '9007199254740992', number: 31 };
const label = (timelineEvent = '17'): SharedOccurrence => ({ ...target, source: { kind: 'label', timelineEvent } });
const comment = (commentId = '17'): SharedOccurrence => ({
    ...target, source: { kind: 'issue-comment', commentId, revision: 'original' },
});

async function fixture(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'propr-occurrences-'));
    const connect = () => knex({
        client: 'better-sqlite3', connection: { filename: join(dir, 'shadow.sqlite') },
        pool: { min: 0, max: 1 }, useNullAsDefault: true,
    });
    const first = connect();
    const second = connect();
    t.after(async () => {
        await Promise.all([first.destroy(), second.destroy()]);
        await rm(dir, { recursive: true, force: true });
    });
    await createSharedOccurrenceJournal(first);
    return { first, second, connect };
}

test('poll and webhook race records one application; relabel is a new occurrence in the same lane', async t => {
    const { first, second } = await fixture(t);
    const poll = { ...label(), host: 'GITHUB.com.', instance: 'A', repository: 'old/name' };
    const hook = { ...label(), deliveryId: 'new-delivery', instance: 'B', repository: 'new/name' };
    const attempts = await Promise.all(Array.from({ length: 20 }, (_, i) =>
        i % 2 ? observeSharedOccurrence(first, poll) : observeSharedOccurrence(second, hook)));
    assert.equal(attempts.filter(a => a.outcome === 'recorded').length, 1);
    for (const attempt of attempts) assert.deepEqual(attempt.receipt, attempts[0].receipt);
    const applied = await observeSharedOccurrence(second, label('18'));
    assert.equal(applied.outcome, 'recorded');
    assert.equal(applied.receipt.lane, attempts[0].receipt.lane);
    assert.ok(applied.receipt.sequence > attempts[0].receipt.sequence);
    assert.equal((await first('shared_occurrences')).length, 2);
});

test('distinct commands remain ordered; lost responses replay the original receipt after restart', async t => {
    const { first, second, connect } = await fixture(t);
    const original = { ...comment(), body: 'private command text' };
    const [a, b] = await Promise.all([observeSharedOccurrence(first, original), observeSharedOccurrence(second, comment())]);
    assert.deepEqual([a.outcome, b.outcome].sort(), ['recorded', 'replay']);
    assert.deepEqual(a.receipt, b.receipt);
    const next = await observeSharedOccurrence(second, comment('18'));
    const edited: SharedOccurrence = { ...target, source: { kind: 'issue-comment', commentId: '17', revision: { editId: 'E_1' } } };
    const edit = await observeSharedOccurrence(first, edited);
    const later = await observeSharedOccurrence(second, label());
    assert.ok(a.receipt.sequence < next.receipt.sequence && next.receipt.sequence < edit.receipt.sequence
        && edit.receipt.sequence < later.receipt.sequence);
    await Promise.all([first.destroy(), second.destroy()]);
    const reopened = connect();
    try {
        assert.deepEqual(await observeSharedOccurrence(reopened, comment()), { outcome: 'replay', receipt: a.receipt });
        assert.deepEqual(await observeSharedOccurrence(reopened, edited), { outcome: 'replay', receipt: edit.receipt });
        const rows = await reopened('shared_occurrences').where({ lane: a.receipt.lane }).orderBy('sequence');
        assert.deepEqual(rows, [a.receipt, next.receipt, edit.receipt, later.receipt]);
        assert.doesNotMatch(JSON.stringify(rows), /private command text/);
    } finally { await reopened.destroy(); }
});

test('IDs remain lossless across repositories and hosts; contradictory targets fail closed', async t => {
    const { first, second } = await fixture(t);
    const a = await observeSharedOccurrence(first, label('9007199254740992'));
    const b = await observeSharedOccurrence(second, label('9007199254740993'));
    assert.notEqual(a.receipt.occurrence, b.receipt.occurrence);
    for (const change of [{ repositoryId: '9007199254740993' }, { host: 'github.example' }]) {
        const c = await observeSharedOccurrence(second, { ...label('9007199254740992'), ...change });
        assert.equal(c.outcome, 'recorded');
        assert.notEqual(c.receipt.lane, a.receipt.lane);
    }
    await assert.rejects(observeSharedOccurrence(second, { ...label('9007199254740992'), number: 32 }), /target/);
    assert.deepEqual(await observeSharedOccurrence(first, label('9007199254740992')), { outcome: 'replay', receipt: a.receipt });
});

test('unresolved or malformed evidence never creates a row', async t => {
    const { first } = await fixture(t);
    for (const patch of [
        { host: 'https://github.com' }, { host: 'github..com' }, { host: 'github.com/path' },
        { repositoryId: '01' }, { repositoryId: 123 }, { number: 0 }, { number: 2 ** 53 },
        { source: { kind: 'label', timelineEvent: 'AI' } }, { source: { kind: 'label', timelineEvent: 12 } },
        { source: { kind: 'issue-comment', commentId: '1' } },
        { source: { kind: 'issue-comment', commentId: '1', revision: { editId: '' } } },
        { source: { kind: 'unsupported' } },
    ]) {
        await assert.rejects(observeSharedOccurrence(first, { ...label(), ...patch } as SharedOccurrence));
    }
    assert.deepEqual(await first('shared_occurrences'), []);
});

test('a failed transaction leaves no observation to suppress a retry', async t => {
    const { first, second } = await fixture(t);
    await assert.rejects(first.transaction(async trx => {
        assert.equal((await observeSharedOccurrence(trx, comment())).outcome, 'recorded');
        throw new Error('injected rollback');
    }), /injected rollback/);
    assert.equal((await observeSharedOccurrence(second, comment())).outcome, 'recorded');
});

test('two observers compare the same pending occurrence without admitting or consuming it', async t => {
    const { first, second } = await fixture(t);
    const [poll, hook] = await Promise.all([observeSharedOccurrence(first, comment()), observeSharedOccurrence(second, comment())]);
    const next = await observeSharedOccurrence(second, comment('18'));
    const request = { agent: 'agent-a', model: 'm1' };
    const a = { instance: 'A', incarnation: '1', ready: true, authorized: true, capabilities: [request] };
    const b = { ...a, instance: 'B' };
    const snapshot: ShadowSnapshot = {
        state: 'idle', writesReconciled: true, head: poll.receipt, owner: null, pin: null, required: [request], peers: [a, b],
    };
    const candidate = { outcome: 'candidate', instance: 'A', incarnation: '1' };
    assert.deepEqual(compareShadowOwnership(poll.receipt, snapshot), candidate);
    assert.deepEqual(compareShadowOwnership(hook.receipt, { ...snapshot, peers: [b, a] }), candidate);
    const held = { outcome: 'hold', reason: 'not-head' };
    assert.deepEqual(compareShadowOwnership(next.receipt, snapshot), held);
    const advanced = { ...snapshot, head: next.receipt };
    assert.deepEqual(compareShadowOwnership(poll.receipt, advanced), held);
    assert.deepEqual(compareShadowOwnership(next.receipt, advanced), candidate);
    for (const patch of [{ lane: 'different' }, { occurrence: 'different' }, { sequence: 999 }]) {
        assert.deepEqual(compareShadowOwnership({ ...poll.receipt, ...patch }, snapshot), held);
    }
    assert.deepEqual(await first('shared_occurrences').orderBy('sequence'), [poll.receipt, next.receipt]);
});
