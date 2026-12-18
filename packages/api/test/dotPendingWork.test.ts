import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import express from 'express';
import knex from 'knex';
import { closeConnection, db, runMigrations, saveAgents } from '@propr/core';
import * as base from '../../core/src/db/migrations/20261216000000_create_dot_agent_work.js';
import * as reviews from '../../core/src/db/migrations/20261217233000_add_dot_review_claim_window.js';
import * as preview from '../../core/src/db/migrations/20261218000000_index_dot_pending_work.js';
import { createAgentRoutes } from '../routes/agentRoutes.js';
import { pendingDotWorkerEligibility, readDotPendingWork } from '../services/dotPendingWork.js';

after(closeConnection);

const now = Date.parse('2026-12-18T00:00:00Z');
const queued = {
  id: 'secret-work-id', repository: 'private/repo', kind: 'execute', enqueued_at: now - 100,
  attempts: 0, state: 'pending', work_expires_at: now + 60_000, prompt: 'secret-prompt', model: 'secret-model', work_digest: 'secret-digest',
  task_id: 'secret-task', issue_number: 123, pr_number: 456, result_json: 'secret-result',
};

test('reads the migrated SQLite queue only, oldest first; no rows are updated or exposed beyond metadata', async t => {
  const local = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => local.destroy());
  assert.deepEqual(await readDotPendingWork(local, undefined, now), { status: 'unavailable' });
  await base.up(local);
  await reviews.up(local);
  assert.deepEqual(await readDotPendingWork(local, undefined, now), { status: 'unavailable' });
  await preview.up(local);
  assert.deepEqual(await readDotPendingWork(local, undefined, now), { status: 'checked', entries: [], hasMore: false });

  await local('dot_agent_work').insert([
    queued,
    { ...queued, id: 'a', repository: 'private/second', kind: 'analyze', state: 'awaiting', review_result_timeout_ms: 60_000 },
    { ...queued, id: 'old', kind: 'plan', enqueued_at: now - 2_000 },
    { ...queued, id: 'expired', work_expires_at: now },
    { ...queued, id: 'active', state: 'leased', attempts: 1, lease_expires_at: now + 500, lease_hash: 'secret-lease' },
    { ...queued, id: 'reclaimable', state: 'leased', attempts: 1, lease_expires_at: now },
    { ...queued, id: 'reclaimed', state: 'leased', attempts: 2, lease_expires_at: now + 500 },
    { ...queued, id: 'not-new', state: 'pending', attempts: 1 },
    { ...queued, id: 'complete', state: 'completed' },
    { ...queued, id: 'cancelled', state: 'cancelled' },
  ]);
  const before = await local('dot_agent_work').select('*').orderBy('id');
  const scope = pendingDotWorkerEligibility({ mcpStatus: 'verified', legacy: new Set(['private/repo']), oauth: new Set() });
  const result = await readDotPendingWork(local, scope, now);
  assert.deepEqual(result, { status: 'checked', hasMore: false, entries: [
    { kind: 'plan', enqueuedAt: new Date(now - 2_000).toISOString(), eligibility: 'eligible' },
    { kind: 'review', enqueuedAt: new Date(now - 100).toISOString(), eligibility: 'not_claimable' },
    { kind: 'execute', enqueuedAt: new Date(now - 100).toISOString(), eligibility: 'eligible' },
  ] });
  assert.doesNotMatch(JSON.stringify(result), /secret|private/);
  assert.deepEqual(await local('dot_agent_work').select('*').orderBy('id'), before);

  await local('dot_agent_work').insert(Array.from({ length: 20 }, (_, i) =>
    ({ ...queued, id: `extra-${i}`, enqueued_at: now - i, kind: 'merge' })));
  const capped = await readDotPendingWork(local, undefined, now);
  assert.equal(capped.status, 'checked');
  assert.equal(capped.entries.length, 10);
  assert.equal(capped.hasMore, true);
  assert.ok(capped.entries.every(entry => entry.eligibility === 'unknown'));
  assert.equal(capped.entries.at(-1)?.enqueuedAt, new Date(now - 13).toISOString());
  await preview.down(local);
  assert.deepEqual(await readDotPendingWork(local, scope, now), { status: 'unavailable' });
});

test('eligibility distinguishes known repository denial and disabled MCP from an unknown scope', () => {
  const legacy = new Set(['seen/legacy']);
  const oauth = new Set(['seen/oauth']);
  const verified = pendingDotWorkerEligibility({ mcpStatus: 'verified', legacy, oauth });
  assert.equal(verified('seen/legacy'), 'eligible');
  assert.equal(verified('seen/oauth'), 'eligible');
  assert.equal(verified('unseen/repo'), 'not_claimable');
  assert.equal(pendingDotWorkerEligibility({ mcpStatus: 'not_configured', legacy, oauth })('seen/oauth'), 'not_claimable');
  assert.equal(pendingDotWorkerEligibility({ mcpStatus: 'unknown', legacy, oauth })('seen/oauth'), 'unknown');
  assert.equal(pendingDotWorkerEligibility({ mcpStatus: 'verified', legacy, oauth: undefined })('unseen/repo'), 'unknown');
});

test('the real health route denies non-managers, requires an explicit Dot refresh, and hands back no queue identifiers', async t => {
  await runMigrations();
  const defaults = { configPath: '', dockerImage: '', supportedModels: [] };
  await saveAgents([
    { ...defaults, id: 'dot', alias: 'dot', type: 'dot', enabled: true },
    { ...defaults, id: 'codex', alias: 'codex', type: 'codex', enabled: false },
  ]);
  await db('dot_agent_work').insert({ ...queued, enqueued_at: Date.now() - 10_000, work_expires_at: Date.now() + 60_000 });
  const app = express();
  app.use((req, _res, next) => {
    if (req.header('x-fixture-role') === 'admin') req.authorization = { role: 'admin', source: 'local', permissions: ['instance.manage_agents'] };
    if (req.header('x-fixture-role') === 'member') req.authorization = { role: 'member', source: 'implicit', permissions: [] };
    next();
  });
  app.use('/api/agents', createAgentRoutes().router);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await new Promise<void>(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/agents/dot/health`;
  const call = (role: string, fresh = false, agent = 'dot') => fetch(origin.replace('/dot/health', `/${agent}/health`) + (fresh ? '?fresh=true' : ''), { method: 'POST', headers: { 'x-fixture-role': role } });
  let queueReads = 0;
  const observeQuery = ({ sql }: { sql: string }) => {
    if (sql.includes('dot_agent_work_new_pending_deadline')) queueReads++;
  };
  db.on('query', observeQuery);
  t.after(() => { db.off('query', observeQuery); });
  assert.deepEqual(await (await call('admin', true, 'codex')).json(), { agentId: 'codex', status: 'disabled' });
  for (const role of ['anonymous', 'member']) {
    const response = await call(role, true);
    assert.equal(response.status, 403);
    assert.doesNotMatch(await response.text(), /dotPendingWork|secret|private/);
  }
  for (const fresh of [false, true]) {
    const response = await call('admin', fresh);
    assert.equal(response.status, 200);
    const raw = await response.text();
    assert.doesNotMatch(raw, /secret|private/);
    const parsed = JSON.parse(raw);
    assert.equal(parsed.dotPendingWork?.status, fresh ? 'checked' : undefined);
    if (fresh) {
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(parsed.dotPendingWork.entries.length, 1);
      assert.equal(parsed.dotPendingWork.entries[0].kind, 'execute');
    }
    assert.equal(queueReads, fresh ? 1 : 0);
  }
});
