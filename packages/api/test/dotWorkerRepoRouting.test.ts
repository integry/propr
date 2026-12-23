import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import knex from 'knex';
import { installSqliteRetry } from '../../core/src/db/sqliteRetry.js';
import { after, test } from 'node:test';
import { activeDotOAuthRegistrations, closeConnection, getDotWakeSettings, RoutedDotQueue, saveDotWakeSettings } from '@propr/core';
import { dispatchDotWake } from '../../core/src/agents/dot/dotWakeEmail.js';
import { call, csrf, fixture, repo, tool, toolValue } from './dotWorkerOAuth.fixture.js';

after(closeConnection);

test('real worker MCP: identity without claiming, per-repo round robin with/without pins, live leases and revocation', async t => {
  const f = await fixture(t), db = f.database;
  const connect = async () => {
    const token = (await f.connect()).access_token;
    const identity = toolValue(await tool(f, token, 'get_dot_worker_instructions'));
    assert.deepEqual(identity.workerIdentity, { displayName: null, shortId: identity.workerConnectionId.slice(0, 8) });
    const { id, generation } = (await activeDotOAuthRegistrations(db)).find(x => x.id === identity.workerConnectionId)!;
    return { token, ref: { connectionId: id, generation } };
  };
  const a = await connect(), b = await connect();
  await saveDotWakeSettings(db, { ...a.ref, label: 'Alpha', enabled: false, recipient: '' });
  assert.equal(toolValue(await tool(f, a.token, 'get_dot_worker_instructions')).workerIdentity.displayName, 'Alpha');
  assert.equal((await getDotWakeSettings(db)).workers.every(w => w.lastCheckedAt === null), true);
  const pin = (connections: typeof a.ref[], repository = repo) => saveDotWakeSettings(db, { repository, connections });
  const add = (id: string, repository = repo) => f.queue.enqueue({ id, repository, kind: 'execute', model: 'dot', prompt: 'fixture', expiresAt: Date.now() + 180_000 });
  const claim = async (w: typeof a, repository?: string, reviewsOnly = false) =>
    toolValue(await tool(f, w.token, 'claim_dot_work', { repository, reviewsOnly })).assignment;
  const finish = async (w: typeof a, assignment: { id: string; lease: string; repository: string }) => {
    assert.equal(toolValue(await tool(f, w.token, 'complete_dot_work', { id: assignment.id, repository: assignment.repository, lease: assignment.lease,
      result: { status: 'succeeded', summary: 'fixture' } })).accepted, true);
  };
  for (const [i, connections] of [[], [b.ref, a.ref]].entries()) {
    await pin(connections);
    await add(`first${i}`); await add(`second${i}`);
    const first = await claim(a, repo); assert.equal(first.id, `first${i}`); await finish(a, first);
    assert.equal(await claim(a), null, 'a broad poll cannot take the next worker’s turn');
    assert.equal(await claim(b, repo, true), null, 'routing must not widen a review-only claim');
    const second = await claim(b, repo); assert.equal(second.id, `second${i}`); await finish(b, second);
  }
  await pin([a.ref]); await add('pinned'); await add('second-repo', 'fixture/second');
  const otherRepo = await claim(b); assert.equal(otherRepo.id, 'second-repo', 'nonpreferred candidates do not block broad polls for other repos'); await finish(b, otherRepo);
  assert.equal(await claim(b, repo), null);
  const legacy = new RoutedDotQueue(db);
  assert.equal(await legacy.claim(repo, 'legacy-bearer-holder'), null);
  const picked = await claim(a, repo);
  await pin([b.ref]);
  assert.equal(toolValue(await tool(f, a.token, 'complete_dot_work', { id: picked.id, repository: repo, lease: picked.lease,
    result: { status: 'succeeded', summary: 'fixture' } })).accepted, true, 'admin edits do not steal an existing lease');
  await pin([a.ref, b.ref]); await add('contended');
  const contenders = await Promise.all([claim(a, repo), claim(b, repo)]);
  assert.deepEqual(contenders.filter(Boolean).map(x => x.id), ['contended']);
  assert.equal((await f.queue.read('contended'))?.attempts, 1);
  await finish(contenders[0] ? a : b, contenders.find(Boolean));
  await pin([a.ref]); await add('orphaned');
  assert.equal((await f.posted('/mcp/apps/revoke', { csrf, grant: a.ref.connectionId })).status, 302);
  assert.equal((await call(f, a.token, 'tools/list')).status, 401);
  assert.equal(await claim(b, repo), null, 'revoking the only pinned Dot must not open the repository to others');
  assert.deepEqual((await getDotWakeSettings(db)).repoRouting[repo], [a.ref]);
  assert.equal((await f.queue.read('orphaned'))?.attempts, 0);
  await pin([]); assert.equal((await claim(b, repo)).id, 'orphaned');
  assert.ok((await getDotWakeSettings(db)).workers.find(w => w.connectionId === b.ref.connectionId)?.lastCheckedAt);
});

test('when a preferred Dot never polls another selected Dot can take its turn after 30 seconds; an unselected Dot never can', async t => {
  const f = await fixture(t), db = f.database;
  await Promise.all([f.connect(), f.connect(), f.connect()]);
  const [a,b,c] = await activeDotOAuthRegistrations(db);
  await saveDotWakeSettings(db, { repository: repo, connections: [a,b].map(r => ({ connectionId: r.id, generation: r.generation })) });
  let now = Date.now();
  const queue = (reg: typeof a) => new RoutedDotQueue(db, reg, () => now);
  for (const id of ['one','two']) await f.queue.enqueue({ id, repository: repo, kind: 'analyze', model: 'test', prompt: 'fixture', expiresAt: now + 240_000 });
  now += 10;
  const first = await queue(a).claim(repo, `oauth:${a.id}`); assert.equal(first?.id, 'one');
  assert.ok(await queue(a).complete(repo, `oauth:${a.id}`, first!.id, first!.lease, { status: 'succeeded', summary: 'ok' }));
  now += 29_999; assert.equal(await queue(a).claim(repo, `oauth:${a.id}`), null);
  now += 1; assert.equal(await queue(c).claim(repo, `oauth:${c.id}`), null);
  assert.equal((await queue(a).claim(repo, `oauth:${a.id}`))?.id,'two');
});


test('independent API database connections share one claim cursor, no duplicate lease, and resume the turn after restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'propr-dot-round-robin-'));
  const filename = join(dir, 'fixture.db');
  const f = await fixture(t, {}, filename);
  const connection = () => knex({ client: 'better-sqlite3', connection: { filename }, useNullAsDefault: true });
  const peer = connection();
  installSqliteRetry(f.database); installSqliteRetry(peer);
  await f.database.raw('pragma journal_mode=WAL'); await peer.raw('pragma busy_timeout=10');
  t.after(async () => { await peer.destroy(); await rm(dir, { recursive: true, force: true }); });
  await f.connect(); await f.connect();
  const [a, b] = await activeDotOAuthRegistrations(f.database);
  for (const id of ['1-race', '2-follow']) await f.queue.enqueue({ id, repository: repo, kind: 'analyze', model: 'test', prompt: 'fixture', expiresAt: Date.now()+240_000 });
  const together = await Promise.all([new RoutedDotQueue(f.database, a).claim(repo, `oauth:${a.id}`), new RoutedDotQueue(peer, a).claim(repo, `oauth:${a.id}`)]);
  assert.deepEqual(together.filter(Boolean).map(r => r?.id), ['1-race']);
  const restarted = connection();
  try {
    assert.equal(await new RoutedDotQueue(restarted, a).claim(repo, `oauth:${a.id}`), null);
    assert.equal((await new RoutedDotQueue(restarted, b).claim(repo, `oauth:${b.id}`))?.id, '2-follow');
  } finally { await restarted.destroy(); }
});


test('silent middle of ring cannot starve the later healthy worker even when cadence exceeds the offer window', async t => {
  const f = await fixture(t); await f.connect(); await f.connect(); await f.connect();
  const [a, , c] = (await activeDotOAuthRegistrations(f.database)).sort((x,y) => x.id.localeCompare(y.id));
  let now = Date.now();
  const claimed = new Map<string, number>();
  const claim = async (reg: typeof a) => {
    const queue = new RoutedDotQueue(f.database, reg, () => now), holder = `oauth:${reg.id}`;
    const item = await queue.claim(repo, holder, { includePlanning: reg.id === a.id });
    if (item) { claimed.set(reg.id, (claimed.get(reg.id) ?? 0) + 1); assert.ok(await queue.complete(repo, holder, item.id, item.lease, { status: 'succeeded', summary: 'ok' })); }
  };
  for (let i = 0; i < 12; i++) await f.queue.enqueue({ id: `item${String(i).padStart(2,'0')}`, repository: repo, kind: 'analyze', model: 'test', prompt: 'fixture', expiresAt: now + 60 * 60_000 });
  for (let i = 0; i < 12; i++) { await claim(a); now += 1; await claim(c); now += 60_001; }
  assert.equal((claimed.get(a.id) ?? 0) + (claimed.get(c.id) ?? 0), 12);
  assert.ok((claimed.get(c.id) ?? 0) >= 4, 'C must get regular turns despite A always polling first');
});


test('the only wake-enabled Dot is not emailed before it can immediately claim', async t => {
  const f = await fixture(t); await f.connect(); await f.connect();
  const [a,b] = (await activeDotOAuthRegistrations(f.database)).sort((x,y) => x.id.localeCompare(y.id));
  const relay = { DOT_WAKE_SMTP_HOST: 'mail.example.test', DOT_WAKE_FROM: 'admin@example.test', DOT_WAKE_SMTP_USER: 'fixture', DOT_WAKE_SMTP_PASSWORD: 'fixture' };
  const ref = ({ id, generation }: typeof a) => ({ connectionId: id, generation });
  await saveDotWakeSettings(f.database, { repository: repo, connections: [ref(a), ref(b)] });
  let now = Date.now(); const queue = new RoutedDotQueue(f.database, a, () => now), holder = `oauth:${a.id}`;
  const add = (id: string) => f.queue.enqueue({ id, repository: repo, kind: 'analyze', model: 'test', prompt: 'fixture', expiresAt: now + 120_000 });
  await add('first'); const first = await queue.claim(repo, holder); assert.ok(first); assert.ok(await queue.complete(repo, holder, first.id, first.lease, { status: 'succeeded', summary: 'ok' }));
  await saveDotWakeSettings(f.database, { ...ref(a), label: 'Alpha', recipient: 'a@dotmail.com', enabled: true }, relay);
  await add('pending'); now += 10_000;
  const sent: string[] = [], dispatch = () => dispatchDotWake(f.database, { now: () => now, relayFrom: () => relay.DOT_WAKE_FROM, send: async to => { sent.push(to); } });
  assert.equal(await dispatch(), 'idle'); assert.equal(await queue.claim(repo, holder), null);
  assert.equal(Number((await f.database('dot_wake_pending').count('* as n').first())?.n), 1);
  now += 21_000;
  assert.equal(await dispatch(), 'sent'); assert.deepEqual(sent, ['a@dotmail.com']);
  assert.equal((await queue.claim(repo, holder))?.id, 'pending');
});

test('broad and review-only Dots share compatible reviews, while review-only demand does not hold execute turns', async t => {
  const f = await fixture(t); await f.connect(); await f.connect(); await f.connect();
  const [a, , c] = (await activeDotOAuthRegistrations(f.database)).sort((x,y) => x.id.localeCompare(y.id));
  let now = Date.now();
  const claim = async (reg: typeof a, reviewsOnly = false) => {
    const queue = new RoutedDotQueue(f.database, reg, () => now), holder = `oauth:${reg.id}`;
    const r = await queue.claim(repo, holder, { reviewsOnly });
    if (r) assert.ok(await queue.complete(repo, holder, r.id, r.lease, { status: 'succeeded', summary: 'ok' }));
    return r;
  };
  for (let i=0; i<6; i++) await f.queue.enqueue({ id: `review${i}`, repository: repo, kind: 'analyze', model: 'test', prompt: 'fixture', baseSha: 'a'.repeat(40), prNumber: 1, responseFormat: 'text', reviewResultTimeoutMs: 120_000 });
  let cClaims = 0;
  for (let i=0; i<6; i++) { await claim(a); if (await claim(c, true)) cClaims++; now += 60_001; }
  assert.ok(cClaims >= 2);
  assert.equal(Number((await f.database('dot_agent_work').whereIn('state', ['pending', 'awaiting']).count('* as n').first())?.n), 0);
  await claim(c, true); // record fresh review-only demand after the previous turn
  await f.queue.enqueue({ id: 'execute-only', repository: repo, kind: 'execute', model: 'test', prompt: 'fixture', expiresAt: now + 240_000 });
  // The newly enqueued work gets the ordinary 30s turn, never a new offer based on the incompatible demand.
  now += 31_000;
  assert.equal((await claim(a))?.id, 'execute-only');
});
