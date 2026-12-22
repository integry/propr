import { observeOAuthSetup, readDotSetupChecklist } from '../services/dotSetupChecklist.js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { after, test } from 'node:test';
import { activeDotOAuthRegistrationIds, closeConnection, DotCheckoutStore } from '@propr/core';
import { DOT_WORKER_MCP_PATH, DOT_WORKER_RESOURCE_METADATA_PATH, DOT_WORKER_SCOPE } from '../mcp/config.js';
import { saveMcpAdminSettingRows } from '../mcp/configResolver.js';
import { createDotWorkerOAuth, validDotOAuthGrantIds } from '../mcp/dotOAuth.js';
import { DOT_OAUTH_POLL_HISTORY_SECONDS, readDotWorkerPolling } from '../mcp/dotWorkerPolling.js';
import { digest } from '../mcp/store.js';
import type { PendingAuthorization } from '../mcp/oauth.js';
import { admin, call, callback, csrf, fixture, ordinary, origin, repo, tool, toolValue, worker, type Tokens } from './dotWorkerOAuth.fixture.js';

after(closeConnection);

test('the dedicated worker is explicit, durable-admin-only and audience-bound over the real OAuth routes', async t => {
  const f = await fixture(t);
  const metadata = await f.request(DOT_WORKER_RESOURCE_METADATA_PATH).then(r => r.json());
  assert.deepEqual(metadata, { resource: worker, authorization_servers: [origin + '/'], scopes_supported: [DOT_WORKER_SCOPE],
    bearer_methods_supported: ['header'], resource_name: 'ProPR Dot worker' });
  const standard = await f.request('/.well-known/oauth-protected-resource/api/mcp').then(r => r.json());
  assert.equal(standard.resource, ordinary);
  assert.ok(!standard.scopes_supported.includes(DOT_WORKER_SCOPE));
  const unauthorized = await call(f, 'invalid', 'tools/list');
  assert.equal(unauthorized.status, 401);
  assert.match(unauthorized.response.headers.get('WWW-Authenticate')!, /oauth-protected-resource\/api\/mcp\/dot.*dot-worker/);
  const crossScope = await f.authorize(ordinary);
  assert.ok(crossScope.status === 400 || f.redirectValue(crossScope).searchParams.has('error'));
  const crossAudience = await f.authorize(worker, 'read');
  assert.ok(crossAudience.status === 400 || f.redirectValue(crossAudience).searchParams.has('error'));

  const requestId = await f.pending();
  const consent = `/mcp/consent?request=${requestId}`;
  assert.equal((await f.request(consent, { headers: { 'X-Fixture-Role': 'bootstrap' } })).status, 403);
  assert.equal((await f.approve(requestId, { 'X-Fixture-Role': 'bootstrap' })).status, 403);
  const response = await f.request(consent);
  assert.match(response.headers.get('Content-Security-Policy') ?? '', /form-action 'self' http:\/\/127\.0\.0\.1:8765;/);
  const page = await response.text();
  assert.match(page, /Allow Dot worker access/);
  assert.match(page, /all enabled monitored repositories/);
  assert.match(page, /cannot browse unrelated repositories/);
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), []);
  const approved = await f.approve(requestId);
  assert.equal(approved.status, 302);
  const location = f.redirectValue(approved);
  assert.equal(location.origin + location.pathname, callback);
  const repeated = await f.approve(requestId);
  assert.equal(repeated.status, 400);
  assert.match(await repeated.text(), /<h1>Request expired<\/h1>/);
  const code = location.searchParams.get('code')!;
  assert.equal((await f.exchange(code, ordinary)).status, 400);
  assert.equal((await f.exchange(code, worker, 'x'.repeat(43))).status, 400);
  const exchanged = await f.exchange(code);
  assert.equal(exchanged.status, 200, await exchanged.clone().text());
  const token: Tokens = await exchanged.json();
  assert.equal(token.scope, DOT_WORKER_SCOPE);
  assert.equal(token.expires_in, 900);
  assert.equal((await f.exchange(code)).status, 400);
  assert.deepEqual(await f.workerOAuth.store.get('credential', admin.id), undefined, 'worker approval stores no GitHub credential');
  const authorization = await f.workerOAuth.verifyAccessToken(token.access_token);
  const id = authorization.extra.grantId;
  assert.deepEqual(await validDotOAuthGrantIds(f.workerOAuth), [id]);
  assert.deepEqual((await f.workerOAuth.grant(id)).repositories, []);
  assert.equal((await call(f, token.access_token, 'tools/list', { path: '/api/mcp' })).status, 401);
  const direct = await f.oauth.issueDelegatedGrant({ credential: admin, clientId: 'fixture-ordinary', clientName: 'Ordinary',
    scopes: ['read', 'execute'], repositories: [repo], membershipSource: 'local', ttlMs: 60_000 });
  assert.equal((await call(f, direct.accessToken, 'tools/list')).status, 401);
  assert.equal((await f.request('/mcp/apps').then(r => r.text())).includes('Enabled monitored repositories, only through assigned work.'), true);
  assert.equal((await f.posted('/mcp/apps/revoke', { csrf, grant: id })).status, 302);
  assert.equal((await call(f, token.access_token, 'tools/list')).status, 401);
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), []);
  assert.equal((await f.refresh(token)).status, 400);
});

test('Dot consent denial retains the registered return and stale/mismatched consent never falls back to repositories', async t => {
  const f = await fixture(t);
  const id = await f.pending();
  const denied = await f.posted('/mcp/consent', { request: id, csrf, decision: 'deny' });
  assert.equal(denied.status, 302);
  const returned = f.redirectValue(denied);
  assert.equal(returned.origin + returned.pathname, callback);
  assert.equal(returned.searchParams.get('error'), 'access_denied');
  assert.equal(returned.searchParams.get('state'), 'synthetic-state');
  assert.equal(returned.searchParams.get('iss'), origin + '/');
  assert.ok(!returned.searchParams.has('code'));
  const repeatedDeny = await f.posted('/mcp/consent', { request: id, csrf, decision: 'deny' });
  assert.equal(repeatedDeny.status, 400);
  assert.match(await repeatedDeny.text(), /<h1>Request expired<\/h1>/);

  const stale = await f.pending();
  const store = f.workerOAuth.store;
  const record = await store.get<PendingAuthorization>('pending', digest(stale));
  assert.ok(record);
  for (const params of [
    { ...record.params, resource: 'https://old-fixture.invalid/api/mcp/dot' },
    { ...record.params, redirectUri: 'https://unregistered-fixture.invalid/callback' },
  ]) {
    await store.put('pending', digest(stale), { ...record, params }, { expiresAt: Date.now() + 60_000 });
    const response = await f.request(`/mcp/consent?request=${stale}`);
    assert.equal(response.status, 400);
    assert.match(await response.text(), /<h1>Authorization unavailable<\/h1>/);
    const approval = await f.approve(stale);
    assert.equal(approval.status, 400);
    assert.match(await approval.text(), /<h1>Authorization unavailable<\/h1>/);
    assert.equal(approval.headers.get('Location'), null);
  }
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), []);
});

test('worker instructions do not claim, empty polls are real evidence and a refreshed lease only serves the same grant', async t => {
  const f = await fixture(t);
  const token = await f.connect();
  const tokenInfo = await f.workerOAuth.verifyAccessToken(token.access_token);
  const grantIds = [tokenInfo.extra.grantId];
  const mcp = { config: f.config, status: 'verified' as const, endpoint: f.config };
  const checklist = () => readDotSetupChecklist(f.redis as never, { readMcp: async () => mcp,
    readRegistration: async () => ({ status: 'worker_not_configured', eligible: [] }),
    readOAuth: setup => observeOAuthSetup(setup, f.database) });
  assert.deepEqual(await checklist(), {
    dotSetupStatus: 'configured',
    dotSetupChecks: { mcpHttps: 'verified', workerRegistration: 'not_configured', workerPolling: 'not_verified' },
    dotWorkerSetup: { endpointUrl: worker, oauthAuthorization: 'authorized', oauthPolling: 'not_seen', lastOAuthPollAt: null },
  });
  const list = await call(f, token.access_token, 'tools/list');
  assert.deepEqual(list.json.result.tools.map((entry: { name: string }) => entry.name).sort(), [
    'claim_dot_work', 'complete_dot_work', 'get_dot_worker_instructions', 'heartbeat_dot_work',
    'list_dot_checkout_files', 'read_dot_checkout_file', 'report_dot_work_progress',
  ]);
  assert.match(toolValue(await tool(f, token.access_token, 'get_dot_worker_instructions')).instructions, /Never push/);
  assert.equal(f.marked.size, 0);
  assert.equal((await tool(f, token.access_token, 'claim_dot_work', { repository: 'fixture/disabled' })).json.result.isError, true);
  assert.equal(f.marked.size, 0);
  assert.deepEqual(toolValue(await tool(f, token.access_token, 'claim_dot_work')), { assignment: null });
  assert.equal(await readDotWorkerPolling(f.redis as never, f.config, [], grantIds), 'verified');
  assert.equal((await checklist()).dotSetupChecks.workerPolling, 'verified');
  assert.equal((await checklist()).dotWorkerSetup?.oauthPolling, 'recent');
  assert.ok((await checklist()).dotWorkerSetup?.lastOAuthPollAt, 'the successful empty OAuth claim records a check time');

  const task = { id: randomUUID(), repository: 'fixture/second', kind: 'execute' as const, model: 'synthetic-model',
    baseSha: 'b'.repeat(40), prompt: 'Return the fixed harmless fixture marker.', expiresAt: Date.now() + 60_000 };
  await f.queue.enqueue({ ...task, id: randomUUID(), repository: 'fixture/disabled' });
  await f.queue.enqueue(task);
  const { assignment } = toolValue(await tool(f, token.access_token, 'claim_dot_work'));
  assert.equal(assignment.id, task.id);
  assert.equal(assignment.repository, task.repository);
  const fence = { repository: task.repository, id: task.id, lease: assignment.lease };
  const other = await f.connect();
  assert.deepEqual(toolValue(await tool(f, other.access_token, 'heartbeat_dot_work', fence)), { leaseExpiresAt: null });
  const progress = { stage: 'testing', message: 'Checked the synthetic fixture.' };
  const refreshed = await f.refresh(token);
  assert.equal(refreshed.status, 200, await refreshed.clone().text());
  const rotated: Tokens = await refreshed.json();
  assert.equal((await f.refresh(other, ordinary)).status, 400);
  assert.equal((await f.refresh(other, worker, { scope: 'execute' })).status, 400);
  assert.deepEqual(toolValue(await tool(f, rotated.access_token, 'report_dot_work_progress', { ...fence, progress })), { accepted: true });
  assert.equal((await f.request(`${DOT_WORKER_MCP_PATH}/checkout/${task.id}`, { method: 'POST', headers: {
    Authorization: `Bearer ${rotated.access_token}`, 'X-ProPR-Dot-Repository': task.repository, 'X-ProPR-Dot-Lease': assignment.lease,
  } })).status, 404, 'no fabricated workspace or Git credential for a legitimate lease without a checkout pin');
  const outcome = { status: 'succeeded', summary: 'Synthetic fixture marker.' };
  assert.deepEqual(toolValue(await tool(f, rotated.access_token, 'complete_dot_work', { ...fence, result: outcome })), { accepted: true });
  assert.equal((await f.queue.read(task.id))?.result?.summary, outcome.summary);

  assert.equal((await f.refresh(token)).status, 400, 'refresh-token reuse revokes its whole grant');
  assert.equal((await call(f, rotated.access_token, 'tools/list')).status, 401);
  assert.equal(await readDotWorkerPolling(f.redis as never, f.config, [], await validDotOAuthGrantIds(f.workerOAuth)), 'not_verified');
  assert.equal((await checklist()).dotSetupChecks.workerPolling, 'not_verified');
  assert.equal((await checklist()).dotWorkerSetup?.oauthPolling, 'not_seen');
  const noExecute = createDotWorkerOAuth(f.workerOAuth.store, f.config, () => ['read', 'review']);
  assert.ok(await f.workerOAuth.verifyAccessToken(other.access_token));
  await assert.rejects(() => noExecute.verifyAccessToken(other.access_token));
  assert.deepEqual([...noExecute.allowedScopes()], []);
  await f.database('mcp_records').where({ kind: 'access', id: digest(other.access_token) }).update({ expires_at: Date.now() - 1 });
  assert.equal((await call(f, other.access_token, 'tools/list')).status, 401);
  await f.database('instance_members').where({ github_user_id: admin.id }).update({ role: 'member' });
  assert.equal((await f.refresh(other)).status, 400);
  assert.deepEqual(await validDotOAuthGrantIds(f.workerOAuth), []);
  assert.deepEqual((await checklist()).dotWorkerSetup, { endpointUrl: worker, oauthAuthorization: 'not_authorized', oauthPolling: 'not_seen' });
});

test('separate connections for one administrator can identify themselves but cannot adopt another connection’s lease', async t => {
  const f = await fixture(t);
  const a = await f.connect();
  const b = await f.connect();
  const identity = async (token: string) => toolValue(await tool(f, token, 'get_dot_worker_instructions')).workerConnectionId;
  const [aId, bId] = await Promise.all([identity(a.access_token), identity(b.access_token)]);
  assert.equal(aId, (await f.workerOAuth.verifyAccessToken(a.access_token)).extra.grantId);
  assert.equal(bId, (await f.workerOAuth.verifyAccessToken(b.access_token)).extra.grantId);
  assert.notEqual(aId, bId);
  const page = await f.request('/mcp/apps').then(r => r.text());
  for (const id of [aId, bId]) assert.ok(page.includes(`Worker connection ID: <span class="chip" title="${id}">${id}</span>`));
  assert.equal(f.marked.size, 0, 'looking up an identity is not a poll');

  const task = { id: randomUUID(), repository: repo, kind: 'execute' as const, model: 'synthetic-model',
    baseSha: 'b'.repeat(40), prompt: 'Return the synthetic marker.', expiresAt: Date.now() + 60_000 };
  await f.queue.enqueue(task);
  const { assignment } = toolValue(await tool(f, a.access_token, 'claim_dot_work', { repository: repo }));
  assert.equal(assignment.id, task.id);
  assert.deepEqual(toolValue(await tool(f, b.access_token, 'claim_dot_work', { repository: repo })), { assignment: null });
  const fence = { repository: repo, id: task.id, lease: assignment.lease };
  const progress = { stage: 'testing', message: 'Checked synthetic fixture.' };
  const result = { status: 'succeeded', summary: 'Synthetic marker.' };
  assert.deepEqual(toolValue(await tool(f, b.access_token, 'heartbeat_dot_work', fence)), { leaseExpiresAt: null });
  assert.deepEqual(toolValue(await tool(f, b.access_token, 'report_dot_work_progress', { ...fence, progress })), { accepted: false });
  assert.deepEqual(toolValue(await tool(f, b.access_token, 'complete_dot_work', { ...fence, result })), { accepted: false });

  const replacement: Tokens = await (await f.refresh(a)).json();
  assert.equal(await identity(replacement.access_token), aId);
  assert.equal((await f.posted('/mcp/apps/revoke', { csrf, grant: bId })).status, 302);
  assert.equal((await call(f, b.access_token, 'tools/list')).status, 401);
  assert.equal((await f.refresh(b)).status, 400);
  assert.deepEqual(toolValue(await tool(f, replacement.access_token, 'complete_dot_work', { ...fence, result })), { accepted: true });
});

test('last work check is historical OAuth claim evidence, not a heartbeat, tool read or failed poll', async t => {
  const f = await fixture(t);
  const token = (await f.connect()).access_token;
  const mcp = { config: f.config, status: 'verified' as const, endpoint: f.config };
  const checklist = (redis = f.redis) => readDotSetupChecklist(redis as never, { readMcp: async () => mcp,
    readRegistration: async () => ({ status: 'worker_not_configured', eligible: [] }),
    readOAuth: setup => observeOAuthSetup(setup, f.database) });
  const last = async () => (await checklist()).dotWorkerSetup?.lastOAuthPollAt;
  const work = { id: randomUUID(), repository: repo, kind: 'analyze' as const, model: 'fixture',
    prompt: 'Return a harmless fixture marker', expiresAt: Date.now() + 60_000 };
  await f.queue.enqueue(work);

  const { assignment } = toolValue(await tool(f, token, 'claim_dot_work', { repository: repo }));
  assert.equal(assignment.id, work.id);
  const claimRow = [...f.marked.entries()].find(([key]) => key.startsWith('propr:dot:claim-time:v1:'));
  assert.ok(claimRow);
  const [key, record] = claimRow;
  assert.equal(record.expiresAt - Number(record.value), DOT_OAUTH_POLL_HISTORY_SECONDS * 1000);
  assert.equal(await last(), new Date(Number(record.value)).toISOString());

  const earlier = Date.now() - 3 * 60 * 60_000;
  f.marked.set(key, { value: String(earlier), expiresAt: earlier + DOT_OAUTH_POLL_HISTORY_SECONDS * 1000 });
  const presence = [...f.marked.values()].find(marker => marker.value === '1')!;
  presence.expiresAt = Date.now() - 1;
  const old = await checklist();
  assert.equal(old.dotWorkerSetup?.oauthPolling, 'not_seen');
  assert.equal(old.dotWorkerSetup?.lastOAuthPollAt, new Date(earlier).toISOString());

  assert.ok(toolValue(await tool(f, token, 'heartbeat_dot_work', { repository: repo, id: work.id, lease: assignment.lease })).leaseExpiresAt);
  await tool(f, token, 'get_dot_worker_instructions');
  await call(f, token, 'tools/list');
  assert.equal((await tool(f, token, 'claim_dot_work', { repository: 'fixture/disabled' })).json.result.isError, true);
  assert.equal((await call(f, 'invalid', 'tools/list')).status, 401);
  assert.equal(await last(), new Date(earlier).toISOString());
  assert.equal((await checklist({ ...f.redis, isReady: false })).dotWorkerSetup?.lastOAuthPollAt, undefined);
  f.marked.get(key)!.expiresAt = Date.now() - 1;
  assert.equal(await last(), null);
});

test('OAuth can claim each supported work kind without separate flags, and explicit narrowing still works', async t => {
  const f = await fixture(t);
  const token = (await f.connect()).access_token;
  const base = { repository: repo, model: 'synthetic-model',
    prompt: 'Read only the assigned mock fixture.', expiresAt: Date.now() + 60_000 };
  const id = { plan: randomUUID(), merge: randomUUID(), analyze: randomUUID() };
  await f.queue.enqueue({ ...base, id: id.plan, kind: 'plan',
    planWorkspace: { kind: 'generate', inputDigest: 'a'.repeat(64), files: [{ path: 'example.md', text: 'Sample plan input.' }] } });
  await f.queue.enqueue({ ...base, id: id.merge, kind: 'merge', prNumber: 1, mergeSnapshot: {
    snapshotId: 'b'.repeat(64), previousHeadSha: 'b'.repeat(40), baseCommit: 'c'.repeat(40),
    files: [{ path: 'example.md', base: 'base', ours: 'ours', theirs: 'theirs', marked: 'synthetic conflict' }],
  } });
  await f.queue.enqueue({ ...base, id: id.analyze, kind: 'analyze', baseSha: 'd'.repeat(40) });
  const narrow = toolValue(await tool(f, token, 'claim_dot_work', { includePlanning: false, includeMergeConflicts: false }));
  assert.equal(narrow.assignment.id, id.analyze);
  const matches = [];
  for (let i = 0; i < 2; i++) {
    const { assignment } = toolValue(await tool(f, token, 'claim_dot_work'));
    matches.push(assignment.id);
    assert.ok(assignment.planWorkspace?.inputDigest || assignment.mergeSnapshot?.snapshotId);
  }
  assert.deepEqual(new Set(matches), new Set([id.plan, id.merge]));
});

test('unexchanged consent is not a worker, while current instance policy fences exchange and claims', async t => {
  const f = await fixture(t);
  const approved = await f.approve(await f.pending());
  const code = f.redirectValue(approved).searchParams.get('code')!;
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), []);
  await saveMcpAdminSettingRows({ scope_ceiling: '["read"]' }, f.database);
  assert.equal((await f.exchange(code)).status, 400, 'fresh execute ceiling applies despite cached endpoint config');
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), []);
  await f.database('mcp_admin_settings').where({ key: 'scope_ceiling' }).update({ value: '["read","execute"]' });
  const result = await f.exchange(code);
  assert.equal(result.status, 200, await result.clone().text());
  const tokens: Tokens = await result.json();
  const id = (await f.workerOAuth.verifyAccessToken(tokens.access_token)).extra.grantId;
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), [id]);
  const settings = { key: 'scope_ceiling' };
  await f.database('mcp_admin_settings').where(settings).update({ value: '["read"]' });
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), []);
  assert.equal((await f.refresh(tokens)).status, 400);
  assert.equal((await call(f, tokens.access_token, 'tools/list')).status, 401);
  await f.database('mcp_admin_settings').where(settings).update({ value: '["read","execute"]' });
  process.env.MCP_ENABLED = 'false';
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), []);
  process.env.MCP_ENABLED = 'true';
  process.env.MCP_INSTANCE_ID = 'different-fixture-id';
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), []);
  process.env.MCP_INSTANCE_ID = f.config.instanceId;
  process.env.MCP_PUBLIC_ORIGIN = 'https://other.invalid';
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), []);
  process.env.MCP_PUBLIC_ORIGIN = f.config.origin;
  process.env.MCP_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), []);
  process.env.MCP_ENCRYPTION_KEY = f.config.encryptionKey.toString('base64');
  delete process.env.MCP_ENABLED;
  await saveMcpAdminSettingRows({ enabled: 'false' }, f.database);
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), []);
  await saveMcpAdminSettingRows({ enabled: 'true' }, f.database);
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), [id]);
  const refresh = f.database('mcp_records').where({ kind: 'refresh', id: digest(tokens.refresh_token) });
  await refresh.update({ expires_at: Date.now() - 1 });
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), []);
  const other = await f.connect();
  assert.equal((await activeDotOAuthRegistrationIds(f.database)).length, 1);
  assert.equal((await f.request('/api/admin/mcp/revoke-all', { method: 'POST' })).status, 200);
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), []);
  assert.equal((await call(f, other.access_token, 'tools/list')).status, 401);
  assert.equal((await f.database('mcp_records').select('id')).length, 0);
});

test('exchanged OAuth worker can retrieve only the exact pinned local archive from the mounted route', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dot-oauth-archive-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const clones = join(root, 'clones');
  const worktrees = join(root, 'worktrees');
  const clone = join(clones, repo);
  const worktree = join(worktrees, repo, 'task');
  const f = await fixture(t, { DATA_DIR: join(root, 'data'), GIT_CLONES_BASE_PATH: clones, GIT_WORKTREES_BASE_PATH: worktrees });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: clone, encoding: 'utf8' }).trim();
  mkdirSync(clone, { recursive: true });
  git('init', '-q');
  writeFileSync(join(clone, 'example.md'), 'Pinned synthetic bytes.\n');
  git('add', 'example.md');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Fixture');
  git('worktree', 'add', '--detach', worktree, 'HEAD');
  const pin = { id: randomUUID(), repository: repo, baseSha: git('rev-parse', 'HEAD'), expiresAt: Date.now() + 60_000 };
  assert.equal(await new DotCheckoutStore().publish(pin, worktree, AbortSignal.timeout(10_000)), true);
  await f.queue.enqueue({ ...pin, kind: 'execute', model: 'synthetic-model', prompt: 'Read one synthetic file.' });
  const { access_token: token } = await f.connect();
  const { assignment } = toolValue(await tool(f, token, 'claim_dot_work'));
  const checkout = (bearer: string) => f.request(`${DOT_WORKER_MCP_PATH}/checkout/${pin.id}`, { method: 'POST', headers: {
    Authorization: `Bearer ${bearer}`, 'X-ProPR-Dot-Repository': repo, 'X-ProPR-Dot-Lease': assignment.lease,
  } });
  assert.equal((await checkout((await f.connect()).access_token)).status, 404);
  const response = await checkout(token);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-propr-dot-commit'), pin.baseSha);
  assert.equal(response.headers.get('content-type'), 'application/x-tar');
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.subarray(0, 100).toString().replace(/\0.*$/su, ''), 'example.md');
  assert.equal(bytes.subarray(512, 512 + 24).toString().replace(/\0.*$/su, ''), 'Pinned synthetic bytes.\n');
  await f.workerOAuth.revokeGrant((await f.workerOAuth.verifyAccessToken(token)).extra.grantId);
  assert.equal((await checkout(token)).status, 401);
});
