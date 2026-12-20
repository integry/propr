import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import knex from 'knex';
import { up } from './helpers/accountUsageSnapshots.js';
import { AccountUsageLedger, usageAccount } from '../packages/core/src/services/accountUsageLedger.js';

const sample = (measuredAt: number, pct = 0) => ({ measuredAt, windows: [{ type: 'session', label: 'Session', model: null,
  used_percent: pct, remaining_percent: 100 - pct, resets_at: null, resets_in_seconds: null }] });
const account = usageAccount('nightly', 'codex', ['key-A']);
const sibling = usageAccount('weekly', 'codex', ['key-B']);
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function gate() {
  let open!: () => void;
  const wait = new Promise<void>(r => { open = r; });
  return { wait, open };
}

test('independent API/worker connections share a cold refresh, handle partial failure, and read the measured account after restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'propr-usage-'));
  const opts = { client: 'better-sqlite3', connection: { filename: join(dir, 'usage.sqlite') }, useNullAsDefault: true };
  const dbA = knex(opts), dbB = knex(opts);
  t.after(async () => { await Promise.all([dbA.destroy(), dbB.destroy()]); await rm(dir, { recursive: true, force: true }); });
  await up(dbA);
  let now = Date.now();
  const api = new AccountUsageLedger(dbA, () => now), worker = new AccountUsageLedger(dbB, () => now);
  const started = gate(), release = gate();
  let calls = 0;
  const measure = async () => { calls++; started.open(); await release.wait; return sample(now, 0); };
  assert.equal((await api.read(account)).state, 'unknown');
  const cold = await api.refresh(account, measure, { waitMs: 0 });
  assert.equal(cold.state, 'unknown'); await started.wait;
  const same = worker.refresh(account, measure, { waitMs: 1000 });
  assert.equal((await worker.refresh(sibling, async () => { throw Error('provider went away'); })).state, 'error');
  release.open();
  assert.equal((await same).sample?.windows[0].used_percent, 0);
  assert.equal(calls, 1);
  assert.equal((await api.read(sibling)).sample, undefined);
  const dbC = knex(opts); t.after(() => dbC.destroy());
  assert.equal((await new AccountUsageLedger(dbC, () => now).read(account)).state, 'fresh');
  assert.equal((await worker.read(usageAccount('nightly', 'codex', ['reassigned']))).state, 'unknown');
  const previous = now;
  now += 301_000;
  assert.equal((await api.read(account)).state, 'stale');
  assert.equal((await api.read(account, 3_600_000)).state, 'fresh');
  assert.equal((await worker.refresh(account, async () => sample(previous))).state, 'stale', 'stale upstream data is not re-timestamped');
  let retried = 0;
  const retained = await api.refresh(account, async () => { retried++; throw Error('transport'); });
  assert.equal(retried, 0);
  assert.equal(retained.sample?.measuredAt, previous);
  now += 16_000;
  const failed = await api.refresh(account, async () => undefined);
  assert.equal(failed.state, 'error');
  assert.equal(failed.sample?.measuredAt, previous, 'a failed refresh preserves the capture time for cache-only consumers');
  now += 16_000;
  assert.equal((await worker.refresh(account, async () => sample(now, 7))).sample?.windows[0].used_percent, 7);
  assert.equal((await worker.read(account)).state, 'fresh');
});

test('lease takeover fences a prior late measurement and global budget bounds concurrent probes for different accounts', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await up(db);
  let now = Date.now();
  const first = new AccountUsageLedger(db, () => now), other = new AccountUsageLedger(db, () => now);
  const a = gate(), b = gate();
  await first.refresh(account, async () => { await a.wait; return sample(now, 85); }, { waitMs: 0 });
  await first.refresh(sibling, async () => { await b.wait; return sample(now, 81); }, { waitMs: 0 });
  let extra = 0;
  const extraAccount = usageAccount('third', 'claude', ['X']);
  await other.refresh(extraAccount, async () => { extra++; return sample(now); }, { waitMs: 0 });
  assert.equal(extra, 0);
  now += 31_000;
  const next = await other.refresh(account, async () => sample(now, 22));
  assert.equal(next.sample?.windows[0].used_percent, 22);
  a.open(); b.open();
  await delay(20);
  assert.equal((await other.read(account)).sample?.windows[0].used_percent, 22);
  assert.equal((await other.refresh(extraAccount, async () => sample(now, 66))).state, 'fresh');
});

test('a saturated global budget respects the caller deadline without leaving a queued probe', { timeout: 3000 }, async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await up(db);
  const now = Date.now();
  await db('account_usage_snapshots').insert(['a', 'b'].map(scope => ({
    scope, touched_at: now, lease_owner: scope, lease_until: now + 30_000,
  })));
  const ledger = new AccountUsageLedger(db);
  let probes = 0;
  const measure = async () => { probes++; return sample(Date.now()); };
  assert.equal((await ledger.refresh(account, measure, { waitMs: 125 })).state, 'unknown');
  await db('account_usage_snapshots').where({ scope: 'a' }).del();
  await delay(100);
  assert.equal(probes, 0, 'a timed-out slot waiter must not start a new measurement');
  assert.equal((await ledger.refresh(account, measure)).state, 'fresh');
  assert.equal(probes, 1);
});

test('a post-call reader may take over a joined lease that expires during its wait', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await up(db);
  let now = Date.now();
  await db('account_usage_snapshots').insert({ scope: account.scope, touched_at: now, lease_owner: 'crashed', lease_until: now + 30_000 });
  const ledger = new AccountUsageLedger(db, () => now);
  const pending = ledger.refresh(account, async () => sample(now, 31), { force: true, afterCall: true, waitMs: 2000 });
  // The initial claim uses the pre-expiry clock. Only the second, fenced claim can take over.
  now += 30_000;
  const result = await pending;
  assert.equal(result.state, 'fresh');
  assert.deepEqual(result.sample, sample(now, 31));
});

test('Retry-After survives a new ledger, sibling and failed manual probes but not successful recovery', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await up(db);
  let now = Date.now();
  const api = new AccountUsageLedger(db, () => now);
  const a = usageAccount('a', 'claude', ['one']), b = usageAccount('b', 'claude', ['two']);
  await api.refresh(a, async () => sample(now, 17));
  const deadline = now + 600_000;
  const limited = await api.refresh(a, async () => ({ failure: 'rate_limit', retryAfterMs: 600_000 }), { force: true });
  assert.equal(limited.sample?.windows[0].used_percent, 17);
  assert.equal(limited.retryAt, deadline);
  const worker = new AccountUsageLedger(db, () => now);
  now += 90_000;
  assert.equal((await worker.refresh(b, async () => sample(now))).state, 'fresh');
  let probes = 0;
  const good = async () => { probes++; return sample(now); };
  assert.equal((await worker.refresh(a, good, { force: true })).failure, 'rate_limit');
  assert.equal(probes, 0, 'non-operator force cannot bypass the provider deadline');
  const manual = { force: true, operator: true };
  const failed = await worker.refresh(a, async () => { probes++; return { failure: 'timeout' }; }, manual);
  assert.equal(probes, 1);
  assert.equal(failed.retryAt, deadline);
  assert.equal(failed.failure, 'rate_limit');
  now = deadline - 1;
  await api.refresh(a, good);
  assert.equal(probes, 1);
  now++;
  assert.equal((await api.refresh(a, good)).state, 'fresh');
  assert.equal(probes, 2);
  assert.equal((await worker.read(a)).failure, undefined);
  await worker.refresh(a, async () => ({ failure: 'rate_limit', retryAfterMs: 300_000 }), { force: true });
  assert.equal((await api.refresh(a, good, manual)).state, 'fresh');
  assert.equal((await worker.read(a)).retryAt, undefined);
  assert.equal(probes, 3);
});

test('failure classification migration preserves existing samples and round-trips without raw error storage', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  const create = await import('../packages/core/src/db/migrations/20261211020000_account_usage_snapshots.js');
  const migration = await import('../packages/core/src/db/migrations/20261212010000_account_usage_failure_kind.js');
  await create.up(db);
  const now = Date.now();
  await db('account_usage_snapshots').insert({ scope: account.scope, touched_at: now, measured_at: now,
    windows_json: JSON.stringify(sample(now, 17).windows), outcome: 'success' });
  await migration.up(db);
  const ledger = new AccountUsageLedger(db, () => now);
  assert.equal((await ledger.read(account)).sample?.windows[0].used_percent, 17);
  const { classifyUsageFailure, describeUsageFailure } = await import('../packages/core/src/services/accountUsageFailure.js');
  for (const [raw, kind] of [['HTTP 403 private-blob', 'auth'], ['timed out: private-blob', 'timeout'],
    ['HTTP 429 private-blob', 'rate_limit'], ['private-blob', undefined]] as const) {
    const failure = classifyUsageFailure(raw);
    assert.equal(failure?.failure, kind);
    assert.equal(describeUsageFailure(failure?.failure).includes('private-blob'), false);
  }
  await migration.down(db);
  assert.equal(await db.schema.hasColumn('account_usage_snapshots', 'failure_kind'), false);
  assert.equal((await ledger.read(account)).sample?.windows[0].used_percent, 17);
});

test('only the operator’s own fresh fenced probe carries a refresh receipt', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await up(db);
  t.after(() => db.destroy());
  const now = Date.now();
  const ledger = new AccountUsageLedger(db, () => now);
  const started = gate(), release = gate();
  const background = ledger.refresh(account, async () => {
    started.open();
    await release.wait;
    return sample(now - 1000, 41);
  });
  await started.wait;
  const ownerRead = gate();
  let extraProbes = 0;
  const onQuery = ({ sql }: { sql: string }) => {
    if (sql.startsWith('select * from `account_usage_snapshots`')) ownerRead.open();
  };
  db.on('query', onQuery);
  const joined = ledger.refresh(account, async () => {
    extraProbes++;
    return sample(now, 60);
  }, { operator: true, force: true });
  await ownerRead.wait;
  db.removeListener('query', onQuery);
  release.open();
  assert.equal((await background).operatorRefreshVerified, undefined);
  const unrelated = await joined;
  assert.equal(extraProbes, 0);
  assert.equal(unrelated.sample?.windows[0].used_percent, 41);
  assert.equal(unrelated.operatorRefreshVerified, undefined);

  const observed = await ledger.refresh(account, async () => sample(now, 24), { operator: true, force: true });
  assert.equal(observed.operatorRefreshVerified, true);
  assert.equal(observed.sample?.windows[0].used_percent, 24);
  assert.equal((await ledger.read(account)).operatorRefreshVerified, undefined);

  const stale = await ledger.refresh(sibling, async () => sample(now - 60 * 60_000, 99), { operator: true, force: true });
  assert.equal(stale.state, 'stale');
  assert.equal(stale.operatorRefreshVerified, undefined);
});

test('a Docker identity mismatch stays withheld through retries and clears only on a valid committed sample', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await up(db);
  t.after(() => db.destroy());
  let now = Date.now();
  const ledger = new AccountUsageLedger(db, () => now);
  const retry = { force: true, operator: true };
  await ledger.refresh(account, async () => sample(now, 83), retry);
  now++;
  assert.equal((await ledger.refresh(account, async () => 'identity_unverified', retry)).identityUnverified, true);
  assert.equal((await ledger.read(account)).sample, undefined);
  for (const failed of [
    async () => undefined,
    async () => ({ failure: 'timeout' as const }),
    async () => 'discarded' as const,
    async () => ({ ...sample(now, 99), windows: [] }),
    async () => { throw new Error('fixture interrupted'); },
  ]) {
    now += 60_000;
    const retained = await ledger.refresh(account, failed, retry);
    assert.equal(retained.identityUnverified, true);
    assert.equal(retained.sample, undefined);
  }
  now += 60_000;
  const recovered = await ledger.refresh(account, async () => sample(now, 7), retry);
  assert.equal(recovered.identityUnverified, undefined);
  assert.equal(recovered.state, 'fresh');
  assert.equal(recovered.sample?.windows[0].used_percent, 7);
});
