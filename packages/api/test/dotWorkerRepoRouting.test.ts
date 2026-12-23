import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import knex from 'knex';
import { installSqliteRetry } from '../../core/src/db/sqliteRetry.js';
import { after, test } from 'node:test';
import { activeDotOAuthRegistrations, closeConnection, getDotWakeSettings, RoutedDotQueue, saveDotWakeSettings } from '@propr/core';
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
  for (const [i, connections] of [[], [b.ref, a.ref]].entries()) {
    await pin(connections);
    await add(`first${i}`); await add(`second${i}`);
    assert.equal((await claim(a, repo)).id, `first${i}`);
    assert.equal(await claim(a), null, 'a broad poll cannot take the next worker’s turn');
    assert.equal(await claim(b, repo, true), null, 'routing must not widen a review-only claim');
    assert.equal((await claim(b, repo)).id, `second${i}`);
  }
  await pin([a.ref]); await add('pinned'); await add('second-repo', 'fixture/second');
  assert.equal((await claim(b)).id, 'second-repo', 'nonpreferred candidates do not block broad polls for other repos');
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
  assert.equal((await queue(a).claim(repo, `oauth:${a.id}`))?.id, 'one');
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
  for (const id of ['race', 'follow']) await f.queue.enqueue({ id, repository: repo, kind: 'analyze', model: 'test', prompt: 'fixture', expiresAt: Date.now()+240_000 });
  const together = await Promise.all([new RoutedDotQueue(f.database, a).claim(repo, `oauth:${a.id}`), new RoutedDotQueue(peer, a).claim(repo, `oauth:${a.id}`)]);
  assert.deepEqual(together.filter(Boolean).map(r => r?.id), ['race']);
  const restarted = connection();
  try {
    assert.equal(await new RoutedDotQueue(restarted, a).claim(repo, `oauth:${a.id}`), null);
    assert.equal((await new RoutedDotQueue(restarted, b).claim(repo, `oauth:${b.id}`))?.id, 'follow');
  } finally { await restarted.destroy(); }
});
