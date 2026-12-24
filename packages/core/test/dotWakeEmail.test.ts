import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import knex from 'knex';
import { DotAgentQueue } from '../src/agents/dot/DotAgentQueue.js';
import { dispatchDotWake, getDotWakeSettings, saveDotWakeSettings } from '../src/agents/dot/dotWakeEmail.js';
import { up as work } from '../src/db/migrations/20261216000000_create_dot_agent_work.js';
import { up as plan } from '../src/db/migrations/20261216010000_add_dot_plan_workspace.js';
import { up as merge } from '../src/db/migrations/20261216020000_add_dot_merge_snapshot.js';
import { up as defaults } from '../src/db/migrations/20261216030000_add_dot_subagent_defaults.js';
import { up as reviews } from '../src/db/migrations/20261217233000_add_dot_review_claim_window.js';
import { up, down } from '../src/db/migrations/20261221000000_add_dot_wake_email.js';

import { up as routes, down as removeRoutes } from '../src/db/migrations/20261222000000_add_dot_worker_wake_routes.js';
import { type WakeDirectory } from '../src/agents/dot/dotWakeRoutes.js';

import { up as routing } from '../src/db/migrations/20261223000000_add_dot_repo_worker_routing.js';

const recipient = 'unit@dotmail.com';
const relay = { DOT_WAKE_SMTP_HOST: 'mail.example.test', DOT_WAKE_FROM: 'notices@example.test',
    DOT_WAKE_SMTP_USER: 'fixture', DOT_WAKE_SMTP_PASSWORD: 'fake-password' };
async function fixture(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'propr-dotmail-'));
    const config = { client: 'better-sqlite3', connection: { filename: join(dir, 'db.sqlite') }, useNullAsDefault: true };
    const db = knex(config), peer = knex(config);
    await peer.raw('PRAGMA busy_timeout = 10'); await db.raw('PRAGMA busy_timeout = 10');
    t.after(async () => { await Promise.all([db.destroy(), peer.destroy()]); await rm(dir, { recursive: true, force: true }); });
    for (const migration of [work, plan, merge, defaults, reviews, up, routes, routing]) await migration(db);
    const now = 1_798_000_000_000, sent: string[] = [];
    const queue = new DotAgentQueue(db, () => now);
    const enqueue = (id: string, expiry = now + 3_600_000) => queue.enqueue({
        id, repository: 'example/private', kind: 'execute', prompt: 'private and never emailed', model: 'dot', expiresAt: expiry,
    });
    const options = { now: () => now, relayFrom: () => relay.DOT_WAKE_FROM, send: async (target: string) => { sent.push(target); } };
    const enable = () => saveDotWakeSettings(db, { enabled: true, recipient }, relay);
    const count = async () => Number((await db('dot_wake_pending').count('* as n').first())?.n);
    return { db, peer, now, queue, enqueue, enable, count, sent, options };
}
test('real queue: opt-in, no retroactive or duplicate notices; an external wake never claims an assignment', async t => {
    const { db, enqueue, enable, sent, options, count, queue } = await fixture(t);
    assert.deepEqual(await getDotWakeSettings(db, {}, emptyDirectory), { enabled: false, sender: null, recipient: '', relayConfigured: false, workers: [], repositories: [], repoRouting: {} });
    await enqueue('before'); await enable(); assert.equal(await count(), 0);
    await enqueue('before'); assert.equal(await count(), 0);
    await enqueue('new'); await enqueue('new');
    assert.equal(await count(), 1);
    assert.equal(await dispatchDotWake(db, options), 'sent');
    assert.deepEqual(sent, [recipient]); assert.equal(await count(), 0);
    assert.equal((await queue.read('new'))?.state, 'pending');
    assert.equal((await queue.read('new'))?.attempts, 0);
    await enqueue('new'); assert.equal(await count(), 0);
});
test('two API connections send a single batch; the next burst survives cooldown; SMTP failure cannot lose work', async t => {
    const { db, peer, enqueue, enable, now, options, sent, queue, count } = await fixture(t);
    await enable(); await Promise.all(['one', 'two', 'three'].map(id => enqueue(id)));
    assert.deepEqual((await Promise.all([dispatchDotWake(db, options), dispatchDotWake(peer, options)])).sort(), ['idle', 'sent']);
    assert.deepEqual(sent, [recipient]);
    await enqueue('next');
    assert.equal(await dispatchDotWake(db, options), 'idle'); assert.equal(await count(), 1);
    const later = { ...options, now: () => now + 300_000 };
    assert.equal(await dispatchDotWake(peer, { ...later, send: async () => { throw new Error('simulated outage'); } }), 'failed');
    assert.equal(await dispatchDotWake(db, later), 'idle');
    assert.equal((await queue.read('next'))?.state, 'pending');
    assert.ok(await queue.claim('example/private', 'registered-holder'));
});
test('already claimed, cancelled, expired or rolled-back work does not generate a message', async t => {
    const { db, enable, enqueue, now, queue, options, sent, count } = await fixture(t);
    await enable(); await enqueue('claim'); await queue.claim('example/private', 'holder');
    await enqueue('cancel'); await queue.cancel('cancel'); assert.equal(await count(), 0);
    await assert.rejects(db.transaction(async trx => {
        await new DotAgentQueue(trx, () => now).enqueue({ id: 'rollback', repository: 'example/private', kind: 'analyze',
            prompt: 'private', model: 'dot', expiresAt: now + 300_000 });
        throw new Error('rolled back');
    }), /rolled back/);
    await enqueue('expire', now + 1);
    assert.equal(await dispatchDotWake(db, { ...options, now: () => now + 1 }), 'idle');
    assert.equal(await count(), 0); assert.deepEqual(sent, []);
    assert.equal(await queue.read('rollback'), null);
});
test('fresh pinned review (awaiting) wakes; changing recipient, disabling and missing transport do not replay', async t => {
    const { db, enable, enqueue, queue, options, sent, count } = await fixture(t);
    await enable(); await queue.enqueue({ id: 'review', repository: 'example/private', kind: 'analyze', prompt: 'review',
        model: 'dot', responseFormat: 'text', baseSha: 'a'.repeat(40), prNumber: 7, reviewResultTimeoutMs: 120_000 });
    assert.equal(await count(), 1);
    assert.equal(await dispatchDotWake(db, { ...options, relayFrom: () => null }), 'idle');
    await saveDotWakeSettings(db, { enabled: true, recipient }, relay); assert.equal(await count(), 1);
    await saveDotWakeSettings(db, { enabled: true, recipient: 'other@dotmail.com' }, relay); assert.equal(await count(), 0);
    await enqueue('current'); await saveDotWakeSettings(db, { enabled: false, recipient: 'other@dotmail.com' }, {});
    await enqueue('disabled'); assert.equal(await count(), 0);
    await enable(); assert.equal(await dispatchDotWake(db, options), 'idle'); assert.deepEqual(sent, []);
});
test('reject invalid/private-setting inputs; apply and reverse migration without changing work', async t => {
    const { db, enqueue, queue } = await fixture(t);
    for (const input of [{ enabled: true, recipient: 'not@other.test' }, { enabled: true, recipient: '' },
        { enabled: 'true', recipient }, { enabled: false, recipient, subject: 'caller-selected' }]) {
        await assert.rejects(saveDotWakeSettings(db, input, relay), TypeError);
    }
    await assert.rejects(saveDotWakeSettings(db, { enabled: true, recipient }, {}), /relay/);
    await enqueue('preserved'); await removeRoutes(db); await down(db); assert.equal((await queue.read('preserved'))?.state, 'pending');
    await up(db); await routes(db); assert.equal((await getDotWakeSettings(db, relay, emptyDirectory)).enabled, false);
});

const emptyDirectory: WakeDirectory = { registrations: async () => [], repositories: async () => [] };
function workers() {
    const id = (n: number) => `aaaaaaaa-aaaa-4aaa-baaa-${String(n).padStart(12, '0')}`;
    const a = { connectionId: id(1), generation: id(11), label: 'Same name', recipient: 'a@dotmail.com', enabled: true };
    const b = { ...a, connectionId: id(2), generation: id(12), recipient: 'b@dotmail.com' };
    const registry = [a, b].map(w => ({ id: w.connectionId, generation: w.generation }));
    const directory: WakeDirectory = { registrations: async () => registry, repositories: async () => ['example/private'] };
    return { a, b, registry, directory };
}
test('per-worker shared queue: stable identities, one wake per burst, fair selection and no lease', async t => {
    const { db, peer, enqueue, now, options, sent, queue } = await fixture(t);
    const { a, b, directory } = workers();
    await enqueue('old');
    await saveDotWakeSettings(db, a, relay, directory); await saveDotWakeSettings(db, b, relay, directory);
    assert.deepEqual((await getDotWakeSettings(db, relay, directory)).workers, [a, b].map(w => ({ ...w, lastCheckedAt: null })));
    await assert.rejects(saveDotWakeSettings(db, { recipient, enabled: true }, relay, directory), /Disable connected/);
    const send = { ...options, directory };
    assert.equal(await dispatchDotWake(db, send), 'idle');
    await enqueue('shared'); await enqueue('shared-two');
    assert.deepEqual((await Promise.all([dispatchDotWake(db, send), dispatchDotWake(peer, send)])).sort(), ['idle', 'sent']);
    await enqueue('next'); assert.equal(await dispatchDotWake(peer, send), 'idle');
    assert.equal(await dispatchDotWake(db, { ...send, now: () => now + 300_000 }), 'sent');
    assert.deepEqual(sent, [a.recipient, b.recipient]);
    assert.equal((await queue.read('shared'))?.state, 'pending');
});
test('revocation, changed generation, repository removal and last-moment revocation cannot wake stale targets', async t => {
    const { db, enqueue, options, sent, queue } = await fixture(t), { a, b, directory, registry } = workers();
    await saveDotWakeSettings(db, a, relay, directory);
    const old = registry.shift()!;
    await assert.rejects(saveDotWakeSettings(db, a, relay, directory), /no longer active/);
    await enqueue('gone'); assert.equal(await dispatchDotWake(db, { ...options, directory }), 'idle');
    registry.unshift({ ...old, generation: b.generation });
    assert.equal((await getDotWakeSettings(db, relay, directory)).workers[0].enabled, false);
    await enqueue('reconsent'); assert.equal(await dispatchDotWake(db, { ...options, directory }), 'idle');
    await saveDotWakeSettings(db, b, relay, directory); await enqueue('foreign');
    assert.equal(await dispatchDotWake(db, { ...options, directory: { ...directory, repositories: async () => [] } }), 'idle');
    await enqueue('race'); let reads = 0;
    assert.equal(await dispatchDotWake(db, { ...options, directory: { ...directory,
        registrations: async () => ++reads === 1 ? registry : [] } }), 'idle');
    assert.equal(reads, 2); assert.deepEqual(sent, []);
    assert.equal((await queue.read('race'))?.state, 'pending');
});
test('legacy transition is explicit; duplicate mailboxes do not merge identities or send twice', async t => {
    const { db, enqueue, options, sent, enable } = await fixture(t), { a, b, registry, directory } = workers();
    await enable(); await assert.rejects(saveDotWakeSettings(db, a, relay, directory), /Disable single/);
    await enqueue('legacy'); await saveDotWakeSettings(db, { recipient, enabled: false }, {}, directory);
    await saveDotWakeSettings(db, a, relay, directory); await saveDotWakeSettings(db, { ...b, recipient: a.recipient }, relay, directory);
    assert.equal(await dispatchDotWake(db, { ...options, directory }), 'idle');
    registry.shift();
    await enqueue('eligible'); assert.equal(await dispatchDotWake(db, { ...options, directory }), 'sent');
    assert.deepEqual(sent, [a.recipient]); assert.equal((await getDotWakeSettings(db, relay, directory)).workers[0].connectionId, b.connectionId);
});
test('a re-added or new alias for a recently nudged mailbox does not jump ahead of a waiting mailbox', async t => {
    const { db, now, options, sent, enqueue } = await fixture(t), { a, b, registry, directory } = workers();
    const waiting = { ...b, connectionId: b.connectionId.slice(0, -1) + '3' };
    registry.push({ id: waiting.connectionId, generation: waiting.generation });
    await saveDotWakeSettings(db, a, relay, directory); await saveDotWakeSettings(db, waiting, relay, directory);
    await enqueue('first'); assert.equal(await dispatchDotWake(db, { ...options, directory }), 'sent');
    registry.shift(); // The first grant is revoked; its replacement sorts before the waiting worker.
    await saveDotWakeSettings(db, { ...b, recipient: a.recipient.toUpperCase() }, relay, directory);
    await enqueue('again'); assert.equal(await dispatchDotWake(db, { ...options, directory, now: () => now + 300_000 }), 'sent');
    assert.deepEqual(sent, [a.recipient, waiting.recipient]);
});
test('editing a worker to a new mailbox does not inherit the previous mailbox’s send time', async t => {
    const { db, now, options, sent, enqueue } = await fixture(t), { a, b, directory } = workers();
    await saveDotWakeSettings(db, a, relay, directory); await saveDotWakeSettings(db, b, relay, directory);
    await enqueue('first'); assert.equal(await dispatchDotWake(db, { ...options, directory }), 'sent');
    const changed = { ...a, recipient: 'never-before@dotmail.com' };
    await saveDotWakeSettings(db, changed, relay, directory);
    await enqueue('again'); assert.equal(await dispatchDotWake(db, { ...options, directory, now: () => now + 300_000 }), 'sent');
    assert.deepEqual(sent, [a.recipient, changed.recipient]);
});

test('repo-specific mail survives another repo’s cooldown, never wakes an unselected Dot, preserves single-address fallback', async t => {
    const { db, now, options, sent, queue, enqueue, enable } = await fixture(t);
    const { a, b, registry } = workers(), second = 'example/second';
    const directory: WakeDirectory = { registrations: async () => registry, repositories: async () => ['example/private', second] };
    await saveDotWakeSettings(db, a, relay, directory); await saveDotWakeSettings(db, b, relay, directory);
    const ref = ({ connectionId, generation }: typeof a) => ({ connectionId, generation });
    await saveDotWakeSettings(db, { repository: 'example/private', connections: [ref(b)] }, relay, directory);
    await saveDotWakeSettings(db, { repository: second, connections: [ref(a)] }, relay, directory);
    await enqueue('1-first'); await queue.enqueue({ id: '2-second', repository: second, kind: 'execute', prompt: 'fixture', model: 'dot', expiresAt: now + 3_600_000 });
    assert.equal(await dispatchDotWake(db, { ...options, directory }), 'sent');
    assert.equal(await dispatchDotWake(db, { ...options, directory }), 'idle');
    assert.equal(await dispatchDotWake(db, { ...options, directory, now: () => now + 300_000 }), 'sent');
    assert.deepEqual(sent, [b.recipient, a.recipient]);
    await saveDotWakeSettings(db, { ...a, enabled: false }, relay, directory); await saveDotWakeSettings(db, { ...b, enabled: false }, relay, directory);
    await enable(); await enqueue('pinned');
    assert.equal(await dispatchDotWake(db, { ...options, directory, now: () => now + 600_000 }), 'idle');
    await saveDotWakeSettings(db, { repository: 'example/private', connections: [] }, relay, directory);
    await enqueue('unpinned'); assert.equal(await dispatchDotWake(db, { ...options, directory, now: () => now + 600_001 }), 'sent');
    assert.deepEqual(sent, [b.recipient, a.recipient, recipient]);
});

test('fallback-only mailbox stays queued until its recipient can claim the repository turn', async t => {
    const { db, now, options, sent, queue, enqueue, count } = await fixture(t);
    const { a, b, directory } = workers();
    const ref = ({ connectionId, generation }: typeof a) => ({ connectionId, generation });
    await saveDotWakeSettings(db, a, relay, directory);
    await saveDotWakeSettings(db, { repository: 'example/private', connections: [ref(a), ref(b)] }, relay, directory);
    await db('dot_repo_worker_cursor').insert({ repository: 'example/private', last_id: a.connectionId, last_generation: a.generation, claimed_at: now });
    await enqueue('pending');
    assert.equal(await dispatchDotWake(db, { ...options, directory, now: () => now + 10_000 }), 'idle');
    assert.equal(await count(), 1); assert.deepEqual(sent, []);
    assert.equal(await dispatchDotWake(db, { ...options, directory, now: () => now + 30_000 }), 'sent');
    assert.deepEqual(sent, [a.recipient]);
    assert.equal((await queue.read('pending'))?.state, 'pending');
});
