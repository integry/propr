import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

// Simulated host ONLY. Does not start ProPR, OAuth, the planner, or a scheduler.
const MIN = 60_000, WAIT = 45 * MIN, RUN = 15 * MIN, LEASE = 5 * MIN;
const START = 1_800_000_000_000;
const LIMIT = 2048;
const SCOPE = { repo: 'fixture/plans', holder: 'simulated-host', kind: 'private-draft-plan' };
const hash = value => createHash('sha256').update(value).digest('hex');
const INPUT = hash('synthetic input snapshot');
const DRAFT = { inputDigest: INPUT, path: 'tasks/001.json', text: '{"title":"Write the widget draft"}' };

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE ordinary_work(id TEXT PRIMARY KEY, kind TEXT, state TEXT);
    INSERT INTO ordinary_work VALUES
      ('existing-review', 'analyze', 'pending'), ('existing-implementation', 'execute', 'pending'),
      ('existing-plan', 'plan', 'pending'), ('existing-merge', 'merge', 'pending');
    CREATE TABLE scopes(repo TEXT, holder TEXT, enabled INTEGER, active INTEGER, PRIMARY KEY(repo, holder));
    CREATE TABLE scheduled_fixture_work(
      id TEXT PRIMARY KEY, repo TEXT, holder TEXT, kind TEXT, private INTEGER, input_digest TEXT,
      wait_until INTEGER, run_until INTEGER, lease_until INTEGER, lease_hash TEXT,
      state TEXT DEFAULT 'awaiting', attempts INTEGER DEFAULT 0, private_result TEXT
    );
  `);
  db.prepare('INSERT INTO scopes VALUES (?, ?, 1, 1)').run(SCOPE.repo, SCOPE.holder);
  const scopeAuthorized = `EXISTS (
    SELECT 1 FROM scopes s WHERE s.repo = :repo AND s.holder = :holder AND s.active = 1
  )`;
  const live = `id = :id AND repo = :repo AND holder = :holder AND kind = 'private-draft-plan'
    AND private = 1 AND state = 'leased' AND lease_hash = :hash
    AND lease_until > :now AND run_until > :now AND ${scopeAuthorized}`;
  function seed(id, { repo = SCOPE.repo, holder = SCOPE.holder, kind = SCOPE.kind, privateDraft = true } = {}) {
    db.prepare(`INSERT INTO scheduled_fixture_work(id, repo, holder, kind, private, input_digest, wait_until)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, repo, holder, kind, Number(privateDraft), INPUT, START + WAIT);
  }
  function claim(now, { repo, holder, kind } = SCOPE) {
    if (!repo || !holder || kind !== SCOPE.kind) return null;
    const lease = randomBytes(32).toString('hex');
    // Filter the exact opt-in lane before mutation; start the result clock only once.
    const row = db.prepare(`
      UPDATE scheduled_fixture_work
      SET state = 'leased', run_until = COALESCE(run_until, :now + :resultMs),
          lease_until = MIN(COALESCE(run_until, :now + :resultMs), :now + :leaseMs),
          lease_hash = :hash, attempts = attempts + 1
      WHERE id = (
        SELECT w.id FROM scheduled_fixture_work w
        WHERE w.repo = :repo AND w.holder = :holder AND w.kind = :kind AND w.private = 1
          AND ((w.state = 'awaiting' AND w.wait_until > :now)
            OR (w.state = 'leased' AND w.lease_until <= :now AND w.run_until > :now AND w.attempts < 2))
          AND ${scopeAuthorized}
          AND EXISTS (SELECT 1 FROM scopes s WHERE s.repo = :repo AND s.holder = :holder AND s.enabled = 1)
          AND NOT EXISTS (
            SELECT 1 FROM scheduled_fixture_work other
            WHERE other.repo = :repo AND other.holder = :holder AND other.state = 'leased'
              AND other.lease_until > :now AND other.run_until > :now
          )
        ORDER BY w.wait_until, w.id LIMIT 1
      )
      RETURNING id, input_digest, run_until, lease_until
    `).get({ now, repo, holder, kind, resultMs: RUN, leaseMs: LEASE, hash: hash(lease) });
    return row ? { ...row, lease } : null;
  }
  const owner = (now, job, { repo, holder }) => ({ now, id: job.id, repo, holder, hash: hash(job.lease) });
  function heartbeat(now, job, scope = SCOPE) {
    return db.prepare(`
      UPDATE scheduled_fixture_work SET lease_until = MIN(run_until, MAX(lease_until, :now + :leaseMs))
      WHERE ${live} RETURNING lease_until
    `).get({ ...owner(now, job, scope), leaseMs: LEASE })?.lease_until ?? null;
  }
  function complete(now, job, result, scope = SCOPE) {
    // This is a fixed synthetic text output, not the live planner's canonical validator.
    if (!result || Object.keys(result).length !== 3 || result.path !== DRAFT.path ||
        typeof result.inputDigest !== 'string' || typeof result.text !== 'string' ||
        !result.text || Buffer.byteLength(result.text) > LIMIT) return false;
    return db.prepare(`
      UPDATE scheduled_fixture_work SET state = 'finished', private_result = :result,
        lease_hash = NULL, lease_until = NULL
      WHERE ${live} AND input_digest = :input
    `).run({ ...owner(now, job, scope), input: result.inputDigest, result: result.text }).changes === 1;
  }
  const cancel = id => db.prepare(
    "UPDATE scheduled_fixture_work SET state = 'cancelled', lease_hash = NULL, lease_until = NULL WHERE id = ? AND state IN ('awaiting', 'leased')",
  ).run(id).changes === 1;
  const revoke = () => db.prepare('UPDATE scopes SET active = 0 WHERE repo = ? AND holder = ?').run(SCOPE.repo, SCOPE.holder);
  const pause = () => db.prepare('UPDATE scopes SET enabled = 0 WHERE repo = ? AND holder = ?').run(SCOPE.repo, SCOPE.holder);
  const row = id => db.prepare('SELECT * FROM scheduled_fixture_work WHERE id = ?').get(id);
  const ordinary = () => db.prepare('SELECT id, state FROM ordinary_work ORDER BY id').all();
  return { seed, claim, heartbeat, complete, cancel, revoke, pause, ordinary, row };
}

test('leases only the exact authorized private draft; no legacy/default queue row changes', t => {
  const f = fixture(t), unaffected = f.ordinary();
  f.seed('a-execute', { kind: 'execute' });
  f.seed('a-merge', { kind: 'merge' });
  f.seed('a-other-repo', { repo: 'fixture/other' });
  f.seed('a-other-holder', { holder: 'other-host' });
  f.seed('a-publishing-plan', { privateDraft: false });
  f.seed('z-private-draft');
  f.seed('zz-other-private-draft');
  for (const change of [{ repo: undefined }, { kind: 'execute' }, { holder: 'other-host' }, { repo: 'fixture/other' }]) {
    assert.equal(f.claim(START, { ...SCOPE, ...change }), null);
  }
  assert.equal(f.claim(START).id, 'z-private-draft');
  assert.equal(f.claim(START), null, 'one live assignment in this scope');
  for (const id of ['a-execute', 'a-merge', 'a-other-repo', 'a-other-holder', 'a-publishing-plan', 'zz-other-private-draft']) {
    assert.equal(f.row(id).attempts, 0);
  }
  assert.deepEqual(f.ordinary(), unaffected);
});

test('first-claim expiry is strict; a late eligible claim gets a separate bounded result clock', t => {
  const expired = fixture(t);
  expired.seed('too-late');
  assert.equal(expired.claim(START + WAIT), null);
  assert.equal(expired.row('too-late').attempts, 0);
  const f = fixture(t);
  f.seed('draft');
  const at = START + WAIT - 1;
  const job = f.claim(at);
  assert.equal(job.run_until, at + RUN);
  assert.equal(job.lease_until, at + LEASE);
  assert.equal(f.heartbeat(at + 4 * MIN, job), at + 9 * MIN);
  assert.equal(f.heartbeat(at + 8 * MIN, job), at + 13 * MIN);
  assert.equal(f.heartbeat(at + 12 * MIN, job), at + RUN);
  assert.equal(f.complete(at + RUN, job, DRAFT), false);
  assert.equal(f.claim(at + RUN), null);
});

test('one replacement rotates the lease without resetting the result deadline', t => {
  const f = fixture(t);
  f.seed('draft');
  const first = f.claim(START);
  assert.equal(f.claim(START + LEASE - 1), null);
  const second = f.claim(START + LEASE);
  assert.notEqual(first.lease, second.lease);
  assert.equal(second.run_until, first.run_until);
  assert.equal(f.heartbeat(START + LEASE, first), null);
  assert.equal(f.complete(START + LEASE, first, DRAFT), false);
  assert.equal(f.claim(START + 2 * LEASE), null);
  assert.equal(f.row(first.id).attempts, 2);
});

test('completion accepts only the live exact holder, input and bounded private draft, once', t => {
  const f = fixture(t);
  f.seed('draft');
  const job = f.claim(START), now = START + 1;
  for (const result of [{ ...DRAFT, inputDigest: 'different' }, { ...DRAFT, path: 'README.md' },
    { ...DRAFT, text: 'a'.repeat(LIMIT + 1) }, { ...DRAFT, patch: 'not a draft' }]) {
    assert.equal(f.complete(now, job, result), false);
  }
  assert.equal(f.complete(now, job, DRAFT, { ...SCOPE, holder: 'other-host' }), false);
  assert.equal(f.complete(now, job, DRAFT, { ...SCOPE, repo: 'fixture/other' }), false);
  assert.equal(f.complete(now, job, DRAFT), true);
  assert.equal(f.complete(now, job, { ...DRAFT, text: 'replace prior result' }), false);
  assert.equal(f.row(job.id).private_result, DRAFT.text);
});

test('pause blocks new work; revocation and cancellation fence a previously live result', t => {
  const paused = fixture(t);
  paused.seed('draft');
  paused.pause();
  assert.equal(paused.claim(START), null);
  assert.equal(paused.row('draft').attempts, 0);

  const f = fixture(t);
  f.seed('a-cancelled');
  f.seed('b-revoked');
  const a = f.claim(START);
  assert.equal(f.cancel(a.id), true);
  assert.equal(f.complete(START + 1, a, DRAFT), false);
  const b = f.claim(START + 1);
  f.pause();
  assert.equal(f.heartbeat(START + 2, b), START + 2 + LEASE);
  f.revoke();
  assert.equal(f.heartbeat(START + 3, b), null);
  assert.equal(f.complete(START + 3, b, DRAFT), false);
});
