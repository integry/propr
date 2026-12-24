import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import knex, { type Knex } from 'knex';
import { claimHostedExecution as claim, confirmHostedExecutionStopped as stopped } from '../src/budget/hostedExecutionFence.js';
import { up, down } from '../src/db/migrations/20261220000000_create_hosted_execution_fence.js';

const now = () => Math.floor(Date.now() / 1000);
const scope = { accountId: 'account', tenantId: 'tenant', instanceId: 'instance', runtimeGeneration: 'gen-1', scopeRevision: 7 };
const input = (id: string) => ({ ...scope, executionId: `execution-${id}`, runId: `run-${id}`, reservedSeconds: 30, notAfter: now() + 1800, reservationState: 'held' as const });
const open = (file: string) => knex({ client: 'better-sqlite3', connection: { filename: file }, useNullAsDefault: true, pool: { min: 0, max: 1 } });
async function fixture(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'propr-execution-fence-'));
    const file = join(dir, 'fixture.sqlite');
    const db = open(file);
    t.after(async () => { await db.destroy(); await rm(dir, { recursive: true, force: true }); });
    await db.raw('PRAGMA journal_mode = WAL');
    await db.transaction(up);
    return { file, db };
}
async function bind(db: Knex, overrides: Record<string, string | number> = {}) {
    await db('hosted_execution_binding').insert({ singleton: 1, account_id: scope.accountId, tenant_id: scope.tenantId,
        instance_id: scope.instanceId, runtime_generation: scope.runtimeGeneration, scope_revision: scope.scopeRevision,
        starts_at: now() - 300, ends_at: now() + 3600, concurrent_limit: 2, run_limit_seconds: 900, ...overrides });
}

test('additive migration is empty, leaves unrelated data alone, and rolls back only if unused', async t => {
    const { db } = await fixture(t);
    await db.raw('CREATE TABLE local_only (n INTEGER)');
    await db('local_only').insert({ n: 1 });
    assert.equal(await claim(db, input('one')), null);
    await db.transaction(down);
    assert.equal(await db.schema.hasTable('hosted_execution_binding'), false);
    await db.transaction(up);
    assert.deepEqual(await db('local_only'), [{ n: 1 }]);
    await bind(db);
    await assert.rejects(db.transaction(down), /populated/);
    assert.ok(await claim(db, input('one')));
});

test('scope, reservation, deadline and per-run cap are each required; no refused input consumes a slot', async t => {
    const { db } = await fixture(t); await bind(db);
    const original = input('one');
    for (const extra of [{ accountId: 'other' }, { tenantId: 'other' }, { instanceId: 'other' }, { runtimeGeneration: 'other' }, { scopeRevision: 6 },
        { reservedSeconds: 901 }, { reservedSeconds: -1 }, { reservedSeconds: 1.5 }, { scopeRevision: 1.5 }, { notAfter: now() }, { notAfter: Infinity },
        { executionId: 'bad\n' }, { runId: '' }]) assert.equal(await claim(db, { ...original, ...extra }), null);
    assert.equal(await claim(db, { ...original, reservationState: 'settled' } as never), null);
    await db('hosted_execution_binding').update({ starts_at: now() + 1_000 });
    assert.equal(await claim(db, original), null);
    await db('hosted_execution_binding').update({ starts_at: now() - 500, ends_at: now() - 1 });
    assert.equal(await claim(db, original), null);
    assert.equal((await db('hosted_execution_claims')).length, 0);
});

test('absolute launch deadline is the earliest of handoff expiry, binding end and the original reservation duration', async t => {
    const { db } = await fixture(t); await bind(db, { concurrent_limit: 3 });
    const cutoff = now() + 10;
    assert.deepEqual(await claim(db, { ...input('handoff'), notAfter: cutoff }), { deadlineAt: cutoff });
    assert.ok(await claim(db, input('duration')));
    const row = await db('hosted_execution_claims').where({ run_id: 'run-duration' }).first();
    assert.equal(row.deadline_at - row.claimed_at, 30);
    await db('hosted_execution_binding').update({ ends_at: cutoff + 2 });
    assert.deepEqual(await claim(db, input('binding')), { deadlineAt: cutoff + 2 });
});

test('separate SQLite clients share the concurrency ceiling and cannot consume one reservation or execution twice', async t => {
    const { db, file } = await fixture(t); await bind(db);
    const clients = Array.from({ length: 5 }, () => open(file));
    t.after(async () => { await Promise.all(clients.map(c => c.destroy())); });
    const attempts = await Promise.all(clients.map((c, i) => claim(c, input(`${i}`))));
    assert.equal(attempts.filter(Boolean).length, 2);
    const rows = await db('hosted_execution_claims'); assert.equal(rows.length, 2);
    for (const { run_id: id } of rows) assert.equal(await stopped(db, input(id.slice(4)), `stopped-${id}`), true);
    const shared = input('same');
    const repeated = await Promise.all(clients.map((c, i) => claim(c, { ...shared, executionId: `other-${i}` })));
    assert.equal(repeated.filter(Boolean).length, 1);
    const executionId = `other-${repeated.findIndex(Boolean)}`;
    assert.equal(await claim(db, { ...input('fresh'), executionId }), null);
    assert.equal(await stopped(db, { ...shared, executionId }, 'confirmed'), true);
    assert.equal(await claim(db, input('same')), null, 'terminal replay must not launch again');
});

test('clock expiry and restart/rotation never release an uncertain execution', async t => {
    const { db, file } = await fixture(t); await bind(db);
    const a = input('old'); assert.ok(await claim(db, a));
    // Deterministically model a prior process which never received a stop receipt.
    await db('hosted_execution_claims').update({ claimed_at: now() - 50, deadline_at: now() - 20 });
    await db('hosted_execution_binding').update({ scope_revision: 8, runtime_generation: 'gen-2' });
    const otherProcess = open(file); t.after(() => otherProcess.destroy());
    const b = { ...input('new'), scopeRevision: 8, runtimeGeneration: 'gen-2' };
    assert.equal(await claim(otherProcess, b), null, 'past deadline even with spare concurrency');
    for (const bad of [{ tenantId: 'wrong' }, { runtimeGeneration: 'gen-2' }, { scopeRevision: 8 }, { runId: 'run-new' }, { executionId: 'wrong' }]) {
        assert.equal(await stopped(otherProcess, { ...a, ...bad }, 'stop-one'), false);
    }
    assert.equal(await stopped(otherProcess, a, 'stop-one'), true, 'old generation can confirm its original run only');
    assert.equal(await stopped(otherProcess, a, 'stop-one'), true);
    assert.equal(await stopped(otherProcess, a, 'changed'), false);
    assert.equal(await claim(otherProcess, a), null);
    assert.ok(await claim(otherProcess, b));
    assert.equal(await stopped(otherProcess, b, 'stop-one'), false, 'proof cannot free another run');
    assert.equal(await stopped(otherProcess, b, 'stop-two'), true);
});

test('rolling back the caller transaction does not spend a reservation or release a real claim', async t => {
    const { db } = await fixture(t); await bind(db, { concurrent_limit: 1 });
    const r = input('atomic');
    await assert.rejects(db.transaction(async trx => { assert.ok(await claim(trx, r)); throw new Error('rollback'); }), /rollback/);
    assert.ok(await claim(db, r));
    await assert.rejects(db.transaction(async trx => { assert.ok(await stopped(trx, r, 'stop')); throw new Error('rollback'); }), /rollback/);
    assert.equal(await claim(db, input('next')), null);
    assert.equal(await stopped(db, r, 'stop'), true);
    assert.ok(await claim(db, input('next')));
});


test('two OS processes contending for the last slot produce one launch', { timeout: 15_000 }, async t => {
    const { db, file } = await fixture(t); await bind(db, { concurrent_limit: 1 });
    const children = [0, 1].map(() => fork(new URL('./fixtures/hostedExecutionContender.mjs', import.meta.url), [file], {
        execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    }));
    t.after(() => { for (const child of children) if (child.exitCode === null) child.kill(); });
    const exits = children.map(child => once(child, 'exit'));
    await Promise.all(children.map(async child => assert.deepEqual(await once(child, 'message'), ['ready', undefined])));
    const replies = children.map(child => once(child, 'message'));
    children.forEach((child, i) => child.send(input(String(i))));
    const claims = (await Promise.all(replies)).map(([claimed]) => claimed);
    assert.deepEqual(claims.sort(), [false, true]);
    for (const [code] of await Promise.all(exits)) assert.equal(code, 0);
    assert.equal((await db('hosted_execution_claims')).length, 1);
});
