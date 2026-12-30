import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import knex from 'knex';
import { readHostedLiteBalance as read } from '../src/budget/hostedLiteBalance.js';
import { up } from '../src/db/migrations/20261220000000_create_hosted_execution_fence.js';

const scope = { accountId: 'private-account', tenantId: 'private-tenant', instanceId: 'private-instance', runtimeGeneration: 'gen-1', scopeRevision: 7 };
const future = 253402300799;
const missing = { state: 'unavailable' };
const grant = (kind: 'monthly' | 'trial' | 'pack', receipt: string, remainingSeconds: number, spendable = true) => ({
    kind, receipt, remainingSeconds, expiresAt: future, spendable,
});
const snapshot = () => ({ scope: { ...scope }, balance: {
    spendableSeconds: 115, grants: [grant('monthly', 'private-cycle', 90), grant('pack', 'private-order-a', 25), grant('pack', 'private-order-b', 65, false)],
} });
async function fixture(t: TestContext) {
    const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    t.after(() => db.destroy());
    await db.transaction(up);
    await db('hosted_execution_binding').insert({ singleton: 1, account_id: scope.accountId, tenant_id: scope.tenantId,
        instance_id: scope.instanceId, runtime_generation: scope.runtimeGeneration, scope_revision: scope.scopeRevision,
        starts_at: 1, ends_at: future, concurrent_limit: 2, run_limit_seconds: 900 });
    return db;
}

test('projects only visible credit; frozen packs remain distinct, receipts and tenant IDs stay off the wire', async t => {
    const db = await fixture(t);
    const v = await read(db, scope, async requested => { assert.deepEqual(requested, scope); return snapshot(); });
    assert.equal(v.state, 'available'); if (v.state !== 'available') return;
    assert.ok(v.readAt > 0);
    assert.deepEqual({ ...v, readAt: 0 }, { state: 'available', readAt: 0, spendableSeconds: 115,
        allowance: { kind: 'monthly', remainingSeconds: 90, expiresAt: future, spendable: true },
        packs: [{ remainingSeconds: 25, expiresAt: future, spendable: true }, { remainingSeconds: 65, expiresAt: future, spendable: false }] });
    assert.ok(!JSON.stringify(v).includes('private'));
    assert.deepEqual(await db('hosted_execution_claims'), []);
});

test('authentic zero and unavailable are different; an unbound or stale tenant cannot even issue a read', async t => {
    const db = await fixture(t); let calls = 0;
    const empty = async () => { calls++; return { scope, balance: { grants: [], spendableSeconds: 0 } }; };
    for (const change of [{ accountId: '' }, { tenantId: 'other' }, { instanceId: 'other' }, { scopeRevision: 8 }, { runtimeGeneration: 'gen-2' }]) {
        assert.deepEqual(await read(db, { ...scope, ...change }, empty), missing);
    }
    await db.transaction(async trx => assert.deepEqual(await read(trx, scope, empty), missing));
    assert.equal(calls, 0);
    const v = await read(db, scope, empty);
    assert.equal(v.state, 'available');
    if (v.state === 'available') { assert.equal(v.spendableSeconds, 0); assert.equal(v.allowance, null); assert.deepEqual(v.packs, []); }
    await db('hosted_execution_binding').update({ ends_at: 2 });
    assert.deepEqual(await read(db, scope, empty), missing);
    assert.equal(calls, 1);
});

test('refuses other owners and revisions, including binding changes while waiting for the meter', async t => {
    const db = await fixture(t);
    for (const change of [{ accountId: 'other' }, { tenantId: 'other' }, { instanceId: 'other' }, { runtimeGeneration: 'gen-2' }, { scopeRevision: 8 }]) {
        assert.deepEqual(await read(db, scope, async () => ({ ...snapshot(), scope: { ...scope, ...change } })), missing);
    }
    assert.deepEqual(await read(db, scope, async () => { throw new Error('test failure with private data'); }), missing);
    assert.deepEqual(await read(db, scope, async () => {
        await db('hosted_execution_binding').update({ scope_revision: 8, tenant_id: 'other' });
        return snapshot();
    }), missing);
});

test('inconsistent, duplicate, malformed and expired balances fail closed without substituting a zero', async t => {
    const db = await fixture(t);
    const pack = grant('pack', 'example', 25);
    for (const balance of [
        { grants: [pack], spendableSeconds: 0 }, { grants: [pack, pack], spendableSeconds: 50 },
        { grants: [grant('trial', 'trial', 10), grant('monthly', 'cycle', 20)], spendableSeconds: 30 },
        ...[{ remainingSeconds: -1 }, { remainingSeconds: 0.1 }, { remainingSeconds: 2147483648 }, { receipt: '' }, { expiresAt: 1 },
            { expiresAt: Number.MAX_SAFE_INTEGER }, { spendable: 1 }, { kind: 'subscription' }].map(change => ({ grants: [{ ...pack, ...change }], spendableSeconds: 25 })),
        null, { grants: null, spendableSeconds: 0 },
    ]) assert.deepEqual(await read(db, scope, async () => ({ scope, balance }) as never), missing);
    const trial = grant('trial', 'trial-id', 7);
    const v = await read(db, scope, async () => ({ scope, balance: { grants: [trial], spendableSeconds: 7 } }));
    assert.equal(v.state === 'available' && v.allowance?.kind, 'trial');
});
