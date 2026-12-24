import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { activeDotOAuthRegistrations, closeConnection, DotCheckoutStore, saveDotWakeSettings, type DotCheckoutPin } from '@propr/core';
import { admin, call, fixture, repo, tool, toolValue } from './dotWorkerOAuth.fixture.js';

after(closeConnection);
const LIST = 'list_dot_checkout_files';
const READ = 'read_dot_checkout_file';
const KEY_SHAPE_FIXTURE = 'propr_mcp_' + 'SUBSTITUTE'.repeat(5);

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' },
  }).trim();
}

async function checkoutFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'dot-checkout-mcp-text-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clones = join(root, 'clones');
  const worktrees = join(root, 'worktrees');
  const clone = join(clones, repo);
  const worktree = join(worktrees, repo, 'task');
  mkdirSync(join(clone, 'src'), { recursive: true });
  git(clone, 'init', '-q');
  writeFileSync(join(clone, 'a.txt'), 'A🌍é\r\nz');
  writeFileSync(join(clone, 'b.bin'), Buffer.from([0, 255, 42, 1]));
  writeFileSync(join(clone, 'c-opaque.txt'), `Synthetic rejected shape: ${KEY_SHAPE_FIXTURE}\n`);
  writeFileSync(join(clone, 'd.md'), 'Read the pinned checkout.\n');
  writeFileSync(join(clone, 'large.txt'), Buffer.alloc(128 * 1024 + 1, 0x61));
  writeFileSync(join(clone, 'src', 'e.ts'), 'export const fixture = true;\n');
  git(clone, 'add', '.');
  const commit = () => git(clone, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Synthetic fixture');
  commit();
  git(clone, 'worktree', 'add', '--detach', worktree, 'HEAD');
  const f = await fixture(t, { DATA_DIR: join(root, 'data'), GIT_CLONES_BASE_PATH: clones, GIT_WORKTREES_BASE_PATH: worktrees });
  const store = new DotCheckoutStore();
  const { access_token: token } = await f.connect();
  const nextCommit = () => {
    git(clone, 'add', '.');
    commit();
    return git(clone, 'rev-parse', 'HEAD');
  };
  const activate = async (kind: 'execute' | 'analyze' = 'execute') => {
    const pin = { id: randomUUID(), repository: repo, baseSha: git(worktree, 'rev-parse', 'HEAD'), expiresAt: Date.now() + 60_000 };
    assert.equal(await store.publish(pin, worktree, AbortSignal.timeout(10_000)), true);
    await f.queue.enqueue({ ...pin, kind, model: 'synthetic-model', prompt: 'Read the harmless local fixture only.' });
    const { assignment } = toolValue(await tool(f, token, 'claim_dot_work', { repository: repo }));
    assert.equal(assignment.id, pin.id);
    const fence = { repository: repo, id: assignment.id, lease: assignment.lease as string, baseSha: assignment.baseSha as string };
    return { pin, fence };
  };
  return { f, clone, worktree, store, token, activate, nextCommit };
}

function reject(result: Awaited<ReturnType<typeof tool>>): void {
  assert.ok(result.json.result?.isError || result.json.error);
  assert.doesNotMatch(JSON.stringify(result.json.result?.content ?? []), /pinned checkout\.|SUBSTITUTESUBSTITUTE|\/worktrees\//i,
    'no file text, rejected credential shape or local path should be reflected');
}

test('OAuth worker lists only eligible pinned text paths, continuing past empty pages, and reads exact UTF-8 slices', async t => {
  const { f, token, activate, worktree } = await checkoutFixture(t);
  const { pin, fence } = await activate();
  // An ordinary edit and untracked file are neither part of the pinned object tree nor exposed.
  writeFileSync(join(worktree, 'a.txt'), 'This live edit must never be visible.');
  writeFileSync(join(worktree, 'untracked.txt'), 'This untracked file must never be visible.');
  const catalog = await call(f, token, 'tools/list');
  for (const name of [LIST, READ]) {
    const entry = catalog.json.result.tools.find((item: { name: string }) => item.name === name);
    assert.equal(entry.annotations.readOnlyHint, true);
    assert.equal(entry.annotations.openWorldHint, false);
  }
  const list = async (cursor?: number, limit?: number) => toolValue(await tool(f, token, LIST, { ...fence, cursor, limit }));
  assert.deepEqual(await list(0, 1), { baseSha: pin.baseSha, files: [{ path: 'a.txt', size: 10 }], nextCursor: 1 });
  assert.deepEqual(await list(1, 2), { baseSha: pin.baseSha, files: [], nextCursor: 3 });
  assert.deepEqual(await list(3, 2), {
    baseSha: pin.baseSha, files: [{ path: 'd.md', size: Buffer.byteLength('Read the pinned checkout.\n') }], nextCursor: 5,
  });
  assert.deepEqual(await list(5, 2), {
    baseSha: pin.baseSha, files: [{ path: 'src/e.ts', size: Buffer.byteLength('export const fixture = true;\n') }], nextCursor: null,
  });
  assert.deepEqual(await list(1, 2), await list(1, 2));

  const read = async (offset: number, maxBytes: number) => toolValue(await tool(f, token, READ, { ...fence, path: 'a.txt', offset, maxBytes }));
  assert.deepEqual(await read(0, 4), { baseSha: pin.baseSha, path: 'a.txt', offset: 0, text: 'A', size: 10, nextOffset: 1 });
  assert.equal((await read(1, 4)).text, '🌍');
  assert.equal((await read(1, 4)).nextOffset, 5);
  assert.equal((await read(5, 8192)).text, 'é\r\nz');
  assert.equal((await read(5, 8192)).nextOffset, null);
  reject(await tool(f, token, READ, { ...fence, path: 'a.txt', offset: 2 }));
  reject(await tool(f, token, READ, { ...fence, path: 'a.txt', maxBytes: 16 * 1024 + 1 }));
  reject(await tool(f, token, LIST, { ...fence, limit: 65 }));
  for (const path of ['../a.txt', 'untracked.txt', '.git/config', 'c-opaque.txt', 'b.bin', 'large.txt']) {
    reject(await tool(f, token, READ, { ...fence, path, offset: 0, maxBytes: 4 }));
  }
});

test('text tools require the current worker grant, monitored repository, execute lease, pin and exact base', async t => {
  const { f, token, activate, worktree, clone, store, nextCommit } = await checkoutFixture(t);
  const { pin, fence } = await activate();
  const other = await f.connect();
  const ordinary = await f.oauth.issueDelegatedGrant({ credential: admin, clientId: 'fixture-normal', clientName: 'Normal',
    scopes: ['read', 'execute'], repositories: [repo], membershipSource: 'local', ttlMs: 60_000 });
  assert.equal((await call(f, ordinary.accessToken, 'tools/list')).status, 401);
  reject(await tool(f, other.access_token, LIST, fence));
  for (const wrong of [
    { ...fence, repository: 'fixture/second' }, { ...fence, repository: 'fixture/disabled' },
    { ...fence, lease: 'd'.repeat(64) }, { ...fence, baseSha: 'b'.repeat(40) }, { ...fence, id: randomUUID() },
  ]) reject(await tool(f, token, READ, { ...wrong, path: 'a.txt' }));

  const monitored = f.database('system_configs').where({ key: 'repos_to_monitor' });
  await monitored.update({ value: JSON.stringify([{ name: repo, enabled: false }]) });
  reject(await tool(f, token, LIST, fence));
  await monitored.update({ value: JSON.stringify([{ name: repo, enabled: true }]) });
  // A changed checkout must not become a second source for the same pinned lease.
  writeFileSync(join(clone, 'new.txt'), 'Different base.\n');
  git(worktree, 'checkout', '--detach', nextCommit());
  reject(await tool(f, token, LIST, fence));
  git(worktree, 'checkout', '--detach', pin.baseSha);

  const published = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const originalWorktree = DotCheckoutStore.prototype.worktree;
  let checksUntilFinal = 2;
  t.mock.method(DotCheckoutStore.prototype, 'worktree', async function (this: DotCheckoutStore, pin: DotCheckoutPin, signal: AbortSignal) {
    const value = await originalWorktree.call(this, pin, signal);
    if (--checksUntilFinal === 0) { published.resolve(); await release.promise; }
    return value;
  });
  const inFlight = tool(f, token, READ, { ...fence, path: 'a.txt' });
  const deadline = new AbortController();
  try {
    await Promise.race([published.promise, delay(5_000, undefined, { signal: deadline.signal })
      .then(() => assert.fail('Expected to reach the final pinned-worktree check.'))]);
    const duplicate = await tool(f, token, LIST, fence);
    assert.equal(duplicate.json.result.isError, true);
    assert.match(duplicate.json.result.content[0].text, /Another checkout read is in progress/);
    const binary = await f.request(`/api/mcp/dot/checkout/${pin.id}`, { method: 'POST', headers: {
      Authorization: `Bearer ${token}`, 'X-ProPR-Dot-Repository': repo, 'X-ProPR-Dot-Lease': fence.lease,
    } });
    assert.equal(binary.status, 429, 'the existing archive and fallback share the same per-assignment budget');
    await f.database('dot_agent_work').where({ id: pin.id }).update({ lease_expires_at: Date.now() - 1 });
  } finally { deadline.abort(); release.resolve(); }
  reject(await inFlight);
  reject(await tool(f, token, LIST, fence));
  // This part tests replacement of a lease by the SAME grant. Explicitly pin
  // the repository to that grant instead of relying on the old first-poller policy.
  const ownerId = (await f.workerOAuth.verifyAccessToken(token)).extra.grantId;
  const owner = (await activeDotOAuthRegistrations(f.database)).find(r => r.id === ownerId)!;
  await saveDotWakeSettings(f.database, { repository: repo, connections: [{ connectionId: owner.id, generation: owner.generation }] });
  assert.deepEqual(toolValue(await tool(f, other.access_token, 'claim_dot_work', { repository: repo })), { assignment: null });
  const { assignment } = toolValue(await tool(f, token, 'claim_dot_work'));
  assert.equal(assignment.id, fence.id);
  assert.notEqual(assignment.lease, fence.lease);
  const successor = { ...fence, lease: assignment.lease };
  assert.equal((await tool(f, token, LIST, successor)).json.result.isError, undefined);
  reject(await tool(f, token, LIST, fence));

  await store.remove(pin.id);
  reject(await tool(f, token, LIST, successor));
  const analysis = await activate('analyze');
  reject(await tool(f, token, LIST, analysis.fence));
  const grant = (await f.workerOAuth.verifyAccessToken(token)).extra.grantId;
  await f.workerOAuth.revokeGrant(grant);
  assert.equal((await tool(f, token, LIST, successor)).status, 401);
});

test('model fallback cannot bypass archive refusal for credential paths or symbolic links in a snapshot', async t => {
  const { f, token, activate, clone, worktree, nextCommit } = await checkoutFixture(t);
  writeFileSync(join(clone, '.env'), 'SYNTHETIC_UNREADABLE=1\n');
  git(worktree, 'checkout', '--detach', nextCommit());
  const unavailable = 'Pinned checkout is unavailable for this assignment or file.';
  const ineligible = 'Checkout export policy blocked this snapshot. No files were returned.';
  const verifyError = (result: Awaited<ReturnType<typeof tool>>, expected: string) => {
    reject(result);
    assert.deepEqual(result.json.result?.content, [{ type: 'text', text: expected }]);
  };
  const verifyPolicyRefusal = async (input: Awaited<ReturnType<typeof activate>>['fence']) => {
    verifyError(await tool(f, token, LIST, input), ineligible);
    verifyError(await tool(f, token, READ, { ...input, path: 'a.txt' }), ineligible);
    verifyError(await tool(f, token, LIST, { ...input, baseSha: 'b'.repeat(40) }), unavailable);
  };
  const withCredentials = await activate();
  await verifyPolicyRefusal(withCredentials.fence);

  git(clone, 'rm', '.env');
  symlinkSync('a.txt', join(clone, 'link.txt'));
  git(worktree, 'checkout', '--detach', nextCommit());
  const withSymlink = await activate();
  await verifyPolicyRefusal(withSymlink.fence);

  // The harmless policy reason is also fenced against losing this lease
  // between the tree check and the tool response.
  const originalWorktree = DotCheckoutStore.prototype.worktree;
  let checks = 0;
  t.mock.method(DotCheckoutStore.prototype, 'worktree', async function (this: DotCheckoutStore, pin: DotCheckoutPin, signal: AbortSignal) {
    const value = await originalWorktree.call(this, pin, signal);
    if (++checks === 2) await f.database('dot_agent_work').where({ id: withSymlink.pin.id }).update({ lease_expires_at: Date.now() - 1 });
    return value;
  });
  verifyError(await tool(f, token, LIST, withSymlink.fence), unavailable);
});

test('large tracked assets do not block bounded text fallback, but the archive stays size-limited', async t => {
  const { f, token, activate, clone, worktree, nextCommit } = await checkoutFixture(t);
  const asset = join(clone, 'oversized-asset.bin');
  writeFileSync(asset, Buffer.from([0, 255, 1, 2]));
  truncateSync(asset, 33 * 1024 * 1024);
  git(worktree, 'checkout', '--detach', nextCommit());
  const { pin, fence } = await activate();
  const listed = toolValue(await tool(f, token, LIST, fence));
  assert.equal(listed.baseSha, pin.baseSha);
  assert.ok(listed.files.some((file: { path: string }) => file.path === 'src/e.ts'));
  assert.ok(!listed.files.some((file: { path: string }) => file.path === 'oversized-asset.bin'));
  const source = toolValue(await tool(f, token, READ, { ...fence, path: 'src/e.ts' }));
  assert.equal(source.text, 'export const fixture = true;\n');
  reject(await tool(f, token, READ, { ...fence, path: 'oversized-asset.bin' }));
  const binary = await f.request(`/api/mcp/dot/checkout/${pin.id}`, { method: 'POST', headers: {
    Authorization: `Bearer ${token}`, 'X-ProPR-Dot-Repository': repo, 'X-ProPR-Dot-Lease': fence.lease,
  } });
  assert.equal(binary.status, 404);
  assert.equal(await binary.text(), '');
});


test('an expired unpinned checkout lease rotates to the next Dot without conveying old checkout or completion authority', async t => {
  const { f, token, activate } = await checkoutFixture(t);
  const { pin, fence } = await activate();
  const { access_token: other } = await f.connect();
  await f.database('dot_agent_work').where({ id: pin.id }).update({ lease_expires_at: Date.now() - 1 });
  assert.deepEqual(toolValue(await tool(f, token, 'claim_dot_work', { repository: repo })), { assignment: null });
  const { assignment } = toolValue(await tool(f, other, 'claim_dot_work', { repository: repo }));
  assert.equal(assignment.id, pin.id);
  assert.notEqual(assignment.lease, fence.lease);
  const successor = { ...fence, lease: assignment.lease };
  assert.equal((await tool(f, other, LIST, successor)).json.result.isError, undefined);
  reject(await tool(f, token, LIST, fence));
  reject(await tool(f, token, LIST, successor));
  reject(await tool(f, other, LIST, fence));
  const result = { status: 'succeeded', summary: 'Synthetic fixture' };
  const { repository, id, lease } = fence;
  assert.deepEqual(toolValue(await tool(f, token, 'complete_dot_work', { repository, id, lease, result })), { accepted: false });
  assert.deepEqual(toolValue(await tool(f, token, 'complete_dot_work', { repository, id, lease: successor.lease, result })), { accepted: false });
  assert.deepEqual(toolValue(await tool(f, other, 'complete_dot_work', { repository, id, lease: successor.lease, result })), { accepted: true });
});

test('an unresponsive next Dot cannot indefinitely reserve an expired checkout lease', async t => {
  const { f, token, activate } = await checkoutFixture(t);
  const { pin, fence } = await activate(); await f.connect();
  await f.database('dot_agent_work').where({ id: pin.id }).update({ lease_expires_at: Date.now() - 1 });
  assert.deepEqual(toolValue(await tool(f, token, 'claim_dot_work', { repository: repo })), { assignment: null });
  // Age the arbitration window, not the original work deadline. No sleeps or
  // changes to the immutable pinned checkout; the silent grant never polls.
  const before = Date.now() - 31_000;
  await f.database('dot_repo_worker_cursor').where({ repository: repo }).update({ claimed_at: before });
  await f.database('dot_agent_work').where({ id: pin.id }).update({ enqueued_at: before });
  const { assignment } = toolValue(await tool(f, token, 'claim_dot_work', { repository: repo }));
  assert.equal(assignment.id, fence.id); assert.notEqual(assignment.lease, fence.lease);
  assert.equal((await tool(f, token, LIST, { ...fence, lease: assignment.lease })).json.result.isError, undefined);
  reject(await tool(f, token, LIST, fence));
});
