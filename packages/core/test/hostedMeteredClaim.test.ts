import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import knex from 'knex';
import { reserveAndClaimHostedExecution as claim, type MeteredAttempt, type ReserveAtAuthority } from '../src/budget/hostedMeteredClaim.js';
import { up } from '../src/db/migrations/20261220000000_create_hosted_execution_fence.js';

const now = () => Math.floor(Date.now() / 1000);
const input = (): MeteredAttempt => ({ accountId: 'account', tenantId: 'tenant', instanceId: 'instance', runtimeGeneration: 'gen-1',
    scopeRevision: 7, runId: 'run-1', executionId: 'execution-1', reservedSeconds: 30, notAfter: now() + 1800 });
const open = (filename: string) => knex({ client: 'better-sqlite3', connection: { filename }, useNullAsDefault: true, pool: { min: 0, max: 1 } });
async function fixture(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'propr-meter-bridge-'));
    const file = join(dir, 'fixture.sqlite');
    const db = open(file);
    t.after(async () => { await db.destroy(); await rm(dir, { recursive: true, force: true }); });
    await db.transaction(up);
    await db('hosted_execution_binding').insert({ singleton: 1, account_id: 'account', tenant_id: 'tenant', instance_id: 'instance',
        runtime_generation: 'gen-1', scope_revision: 7, starts_at: now() - 300, ends_at: now() + 3600, concurrent_limit: 1, run_limit_seconds: 900 });
    return { file, db };
}
const fresh = (attempt: MeteredAttempt) => ({ attempt, reservation: {
    state: 'held' as const, reserved_seconds: attempt.reservedSeconds, charged_seconds: null, created: true,
} });

test('unbound, over-limit, duplicate and rollbackable inputs never call the meter', async t => {
    const { db } = await fixture(t);
    const a = input(); let calls = 0;
    const reserve: ReserveAtAuthority = async attempt => { calls++; return fresh(attempt); };
    for (const change of [{ scopeRevision: 6 }, { tenantId: 'another' }, { runtimeGeneration: 'gen-2' }, { notAfter: now() },
        { reservedSeconds: 901 }, { reservedSeconds: NaN }, { runId: '' }]) {
        assert.deepEqual(await claim(db, { ...a, ...change }, reserve), { state: 'refused' });
    }
    await db.transaction(async trx => assert.deepEqual(await claim(trx, a, reserve), { state: 'refused' }));
    assert.equal(calls, 0);
    const cutoff = now() + 15;
    assert.deepEqual(await claim(db, { ...a, notAfter: cutoff }, reserve), { state: 'claimed', deadlineAt: cutoff });
    for (const other of [a, { ...a, runId: 'run-2', executionId: 'e2' }]) {
        assert.deepEqual(await claim(db, other, reserve), { state: 'refused' });
    }
    assert.equal(calls, 1);
});

test('refuses other operations, malformed and terminal receipts even when an adapter delivers them', async t => {
    const { db } = await fixture(t); const a = input();
    for (const k of Object.keys(a) as (keyof MeteredAttempt)[]) {
        assert.deepEqual(await claim(db, a, async x => ({ ...fresh(x), attempt: { ...x, [k]: typeof x[k] === 'string' ? 'different' : 1 } })), { state: 'reconcile' });
    }
    for (const extra of [{ created: false }, { state: 'settled' }, { state: 'canceled' }, { charged_seconds: 0 },
        { reserved_seconds: 29 }, { reserved_seconds: '30' }, { created: 1 }]) {
        assert.deepEqual(await claim(db, a, async x => ({ attempt: x, reservation: { ...fresh(x).reservation, ...extra } }) as never), { state: 'reconcile' });
    }
    for (const raw of [null, {}, { attempt: a, reservation: null }]) {
        assert.deepEqual(await claim(db, a, async () => raw as never), { state: 'reconcile' });
    }
    assert.equal((await db('hosted_execution_claims')).length, 0);
});

test('lost authority acknowledgement remains held across an instance restart; a replay cannot launch', async t => {
    const { db, file } = await fixture(t); const a = input();
    // Synthetic authority persists one hold independently of either client.
    const holds = new Map<string, number>();
    const reserve: ReserveAtAuthority = async x => {
        if (!holds.has(x.runId)) { holds.set(x.runId, x.reservedSeconds); throw new Error('simulated dropped ACK after commit'); }
        return { attempt: x, reservation: { ...fresh(x).reservation, created: false } };
    };
    assert.deepEqual(await claim(db, a, reserve), { state: 'reconcile' });
    const restarted = open(file); t.after(() => restarted.destroy());
    assert.deepEqual(await claim(restarted, { ...a, executionId: 'another-execution' }, reserve), { state: 'reconcile' });
    assert.equal(holds.size, 1); assert.equal(holds.get(a.runId), a.reservedSeconds);
    assert.deepEqual(await restarted('hosted_execution_claims'), []);
});

test('rotation while reserving leaves the remote hold for reconciliation and never claims the new generation', async t => {
    const { db } = await fixture(t); const a = input(); let held = false;
    const decision = await claim(db, a, async x => {
        held = true;
        await db('hosted_execution_binding').update({ runtime_generation: 'gen-2', scope_revision: 8 });
        return fresh(x);
    });
    assert.equal(held, true); assert.deepEqual(decision, { state: 'reconcile' });
    assert.deepEqual(await db('hosted_execution_claims'), []);
});

test('concurrent fresh holds on separate clients recheck the final slot in the writer, not at preflight', { timeout: 5000 }, async t => {
    const { db, file } = await fixture(t); const other = open(file); t.after(() => other.destroy());
    let calls = 0, ready!: () => void;
    const barrier = new Promise<void>(resolve => { ready = resolve; });
    const reserve: ReserveAtAuthority = async x => { if (++calls === 2) ready(); await barrier; return fresh(x); };
    const a = input();
    const results = await Promise.all([claim(db, a, reserve), claim(other, { ...a, runId: 'run-2', executionId: 'execution-2' }, reserve)]);
    assert.deepEqual(results.map(r => r.state).sort(), ['claimed', 'reconcile']);
    assert.equal((await db('hosted_execution_claims')).length, 1);
});
