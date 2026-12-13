import test from 'node:test';
import assert from 'node:assert/strict';
import knex from 'knex';
import { up } from '../src/db/migrations/20261213100000_create_runner_bootstrap_handoffs.js';
import { RunnerBootstrapHandoffs } from '../src/runners/runnerBootstrapHandoff.js';

async function setup(t: test.TestContext) {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await up(database);
  t.after(() => database.destroy());
  const clock = { now: Date.parse('2026-12-13T12:00:00Z') };
  return { database, clock, handoffs: new RunnerBootstrapHandoffs({ database, now: () => clock.now }) };
}

test('a bootstrap code redeems its token once and stores neither in the clear', async t => {
  const { database, handoffs } = await setup(t);
  const token = 'prre_m-1.secret-value';
  const { code } = await handoffs.create({ runnerId: 'm-1', token, ttlMs: 60_000 });
  assert.match(code, /^prbc_[A-Za-z0-9_-]{43}$/);
  const stored = JSON.stringify(await database('runner_bootstrap_handoffs').select());
  assert.ok(!stored.includes(token) && !stored.includes(code));
  const [first, second] = await Promise.all([handoffs.redeem(code), handoffs.redeem(code)]);
  assert.deepEqual([first, second].sort(), [null, token].sort(), 'concurrent redemptions: exactly one gets the token');
  assert.equal(await handoffs.redeem(code), null);
});

test('an expired, unknown, malformed or replaced code redeems nothing', async t => {
  const { clock, handoffs } = await setup(t);
  const expired = await handoffs.create({ runnerId: 'm-1', token: 'prre_m-1.a', ttlMs: 60_000 });
  clock.now += 60_000;
  assert.equal(await handoffs.redeem(expired.code), null);
  assert.equal(await handoffs.redeem(`prbc_${'A'.repeat(43)}`), null);
  for (const bad of [undefined, 42, 'prre_m-1.a', 'prbc_short', { code: 'x' }]) assert.equal(await handoffs.redeem(bad), null);
  // A retried provision mints a fresh token: its handoff replaces the earlier one.
  const earlier = await handoffs.create({ runnerId: 'm-2', token: 'prre_m-2.a', ttlMs: 60_000 });
  const later = await handoffs.create({ runnerId: 'm-2', token: 'prre_m-2.b', ttlMs: 60_000 });
  assert.equal(await handoffs.redeem(earlier.code), null);
  assert.equal(await handoffs.redeem(later.code), 'prre_m-2.b');
  // A destroyed machine's handoff is revoked.
  const revoked = await handoffs.create({ runnerId: 'm-3', token: 'prre_m-3.a', ttlMs: 60_000 });
  await handoffs.revoke('m-3');
  assert.equal(await handoffs.redeem(revoked.code), null);
});
