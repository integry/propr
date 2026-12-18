import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import knex from 'knex';
import { closeConnection, DotAgentQueue, DotCheckoutStore, makeDotCheckoutTar } from '@propr/core';
import { up } from '../../core/src/db/migrations/20261216000000_create_dot_agent_work.js';
import { up as addPlanWorkspace } from '../../core/src/db/migrations/20261216010000_add_dot_plan_workspace.js';
import { up as addMergeSnapshot } from '../../core/src/db/migrations/20261216020000_add_dot_merge_snapshot.js';
import { up as addSubagentDefaults } from '../../core/src/db/migrations/20261216030000_add_dot_subagent_defaults.js';
import { createDotCheckoutHandler } from '../mcp/dotCheckout.js';

after(closeConnection);

const repository = 'owner/repo';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'dot-checkout-test-'));
  const clones = join(root, 'clones');
  const worktrees = join(root, 'worktrees');
  const clone = join(clones, repository);
  const worktree = join(worktrees, repository, 'task');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(clone, { recursive: true });
  git(clone, 'init', '-q');
  git(clone, 'config', 'user.name', 'Dot test');
  git(clone, 'config', 'user.email', 'dot@example.invalid');
  writeFileSync(join(clone, '.gitattributes'), 'notes.txt export-ignore\n');
  writeFileSync(join(clone, 'notes.txt'), 'Pinned bytes\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-qm', 'Fixture');
  git(clone, 'worktree', 'add', '--detach', worktree, 'HEAD');
  const baseSha = git(worktree, 'rev-parse', 'HEAD');
  const store = new DotCheckoutStore(join(root, 'private'), worktrees, clones);
  const expiresAt = Date.now() + 10 * 60_000;
  return { root, clone, worktree, pin: { id: randomUUID(), repository, baseSha, expiresAt }, store };
}

test('streamed checkout is exact, private, scoped to an execute lease, and revocable', async t => {
  const { root, clone, worktree, pin, store } = fixture(t);
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await up(db);
  await addPlanWorkspace(db);
  await addMergeSnapshot(db);
  await addSubagentDefaults(db);
  const queue = new DotAgentQueue(db);
  const signal = AbortSignal.timeout(10_000);
  assert.equal(await store.publish(pin, worktree, signal), true);
  await queue.enqueue({ ...pin, kind: 'execute', prompt: 'Edit the notes', model: 'test' });
  const app = express();
  let monitored = true;
  // Bound requests to this loopback-only fixture without changing production middleware.
  app.post('/api/mcp/dot/checkout/:id', rateLimit({ windowMs: 60_000, limit: 30 }), createDotCheckoutHandler(db, {
    authenticate: bearer => ['test-owner', 'test-other'].includes(bearer)
      ? { id: bearer, tokenSha256: '', repositories: [repository] } : undefined,
    monitored: async repo => monitored && repo === repository, queue, store,
  }));
  const server = createServer(app);
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const download = (lease: string, bearer = 'test-owner', repo = repository, id = pin.id) =>
    fetch(`http://127.0.0.1:${port}/api/mcp/dot/checkout/${id}`, { method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'X-ProPR-Dot-Lease': lease, 'X-ProPR-Dot-Repository': repo } });
  assert.equal((await download('0'.repeat(64))).status, 404);
  const assignment = await queue.claim(repository, 'test-owner');
  assert.ok(assignment);
  assert.equal((await download(assignment.lease, 'invalid')).status, 401);
  assert.equal((await download(assignment.lease, 'test-other')).status, 404);
  assert.equal((await download(assignment.lease, 'test-owner', 'owner/other')).status, 404);
  monitored = false;
  assert.equal((await download(assignment.lease)).status, 404);
  monitored = true;
  // Source is Git objects, not arbitrary bytes in the workspace.
  writeFileSync(join(worktree, 'notes.txt'), 'Dirty worktree bytes\n');
  writeFileSync(join(worktree, '.env'), 'Synthetic untracked credential\n');
  const response = await download(assignment.lease);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-propr-dot-commit'), pin.baseSha);
  assert.match(response.headers.get('cache-control') ?? '', /no-store/);
  const tar = join(root, 'received.tar');
  writeFileSync(tar, Buffer.from(await response.arrayBuffer()));
  assert.deepEqual(git(root, '--version').startsWith('git version'), true);
  const files = execFileSync('tar', ['-tf', tar], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(files, ['.gitattributes', 'notes.txt']);
  assert.equal(execFileSync('tar', ['-xOf', tar, 'notes.txt'], { encoding: 'utf8' }), 'Pinned bytes\n');

  writeFileSync(join(clone, 'other.md'), 'Different commit\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-qm', 'Another commit');
  git(worktree, 'checkout', '--detach', '-f', git(clone, 'rev-parse', 'HEAD'));
  assert.equal((await download(assignment.lease)).status, 404);
  git(worktree, 'checkout', '--detach', '-f', pin.baseSha);
  assert.equal(await queue.cancel(pin.id), true);
  assert.equal((await download(assignment.lease)).status, 404);
  await store.remove(pin.id);
});

test('export rejects archive bounds, credential paths, special entries, and wrong SHA', async t => {
  const { clone, worktree, pin, store } = fixture(t);
  const signal = AbortSignal.timeout(10_000);
  const generous = { maxTreeBytes: 8192, maxFiles: 50, maxArchiveBytes: 4096 };
  const expected = await makeDotCheckoutTar(worktree, pin.baseSha, signal, generous);
  assert.equal(expected.size, 3072);
  assert.equal(expected.chunks.reduce((size, chunk) => size + chunk.length, 0), expected.size);
  await assert.rejects(makeDotCheckoutTar(worktree, pin.baseSha, signal, { ...generous, maxArchiveBytes: 2048 }), /export limit/);
  await assert.rejects(store.publish({ ...pin, baseSha: '0'.repeat(40) }, worktree, signal), /pinned assignment/);
  for (const bad of ['.env', '.git-credentials', 'nested/.Docker/Config.JSON', '.pypirc', '.kube/config', 'nested/Credentials.JSON', 'C:unsafe', 'tracked-link']) {
    if (bad === 'tracked-link') symlinkSync('notes.txt', join(clone, bad));
    else {
      mkdirSync(dirname(join(clone, bad)), { recursive: true });
      writeFileSync(join(clone, bad), 'Synthetic fixture');
    }
    git(clone, 'add', '--', bad);
    git(clone, 'commit', '-qm', 'Unsupported entry');
    await assert.rejects(makeDotCheckoutTar(worktree, git(clone, 'rev-parse', 'HEAD'), signal, generous),
      /ineligible path|non-regular/);
    git(clone, 'rm', '-q', '--', bad);
    git(clone, 'commit', '-qm', 'Remove unsupported entry');
  }
});
