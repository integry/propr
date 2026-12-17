import { observeOAuthSetup, readDotSetupChecklist } from '../services/dotSetupChecklist.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { after, test, type TestContext } from 'node:test';
import express from 'express';
import knex from 'knex';
import { activeDotOAuthRegistrationIds, closeConnection, DotAgentQueue, DotCheckoutStore } from '@propr/core';
import { up as createMcpTables } from '../../core/src/db/migrations/20260910220000_add_mcp.js';
import { up as createMcpAdmin } from '../../core/src/db/migrations/20260911000000_add_mcp_admin_settings.js';
import { up as createAccessLog } from '../../core/src/db/migrations/20260923010000_add_mcp_access_log.js';
import { up as createWork } from '../../core/src/db/migrations/20261216000000_create_dot_agent_work.js';
import { up as addPlan } from '../../core/src/db/migrations/20261216010000_add_dot_plan_workspace.js';
import { up as addMerge } from '../../core/src/db/migrations/20261216020000_add_dot_merge_snapshot.js';
import { up as addDefaults } from '../../core/src/db/migrations/20261216030000_add_dot_subagent_defaults.js';
import { configureDemoMode } from '../demoMode.js';
import type { GitHubUser } from '../authTypes.js';
import { DOT_WORKER_MCP_PATH, DOT_WORKER_RESOURCE_METADATA_PATH, DOT_WORKER_SCOPE, type McpConfig } from '../mcp/config.js';
import { invalidateMcpConfigCache, saveMcpAdminSettingRows } from '../mcp/configResolver.js';
import { createDotWorkerOAuth, validDotOAuthGrantIds } from '../mcp/dotOAuth.js';
import { readDotWorkerPolling } from '../mcp/dotWorkerPolling.js';
import { McpOAuthProvider } from '../mcp/oauth.js';
import { mountMcp } from '../mcp/server.js';
import { createAdminMcpRoutes } from '../routes/adminMcpRoutes.js';
import { digest, McpStore } from '../mcp/store.js';

after(closeConnection);

const origin = 'https://worker-fixture.invalid';
const ordinary = `${origin}/api/mcp`;
const worker = `${origin}${DOT_WORKER_MCP_PATH}`;
const callback = 'http://127.0.0.1:8765/callback';
const csrf = 'csrf-fixture';
const repo = 'fixture/monitored';
const admin: GitHubUser = {
  id: '12345', username: 'admin-fixture', login: 'admin-fixture', displayName: 'Fixture',
  email: null, avatarUrl: null, accessToken: 'synthetic-browser-only-credential',
};
type Tokens = { access_token: string; refresh_token: string; scope: string; expires_in: number };

async function fixture(t: TestContext, extraEnv = {}) {
  const key = randomBytes(32);
  const config: McpConfig = { origin, instanceId: 'fixture-dot-oauth', resource: ordinary, encryptionKey: key };
  const environment = { MCP_ENABLED: 'true', MCP_CONNECT_TRUST: 'false', MCP_PUBLIC_ORIGIN: origin,
    MCP_INSTANCE_ID: config.instanceId, MCP_ENCRYPTION_KEY: key.toString('base64'), PROPR_ADMIN_USERS: 'bootstrap-fixture', ...extraEnv };
  const previous = Object.fromEntries(Object.keys(environment).map(name => [name, process.env[name]]));
  Object.assign(process.env, environment);
  configureDemoMode(false);
  invalidateMcpConfigCache();
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  const marked = new Map<string, string>();
  const redis = {
    isReady: true,
    async sendCommand(args: string[]) {
      if (args[0] === 'SET') { marked.set(args[1], args[2]); return 'OK'; }
      assert.equal(args[0], 'MGET');
      return args.slice(1).map(id => marked.get(id) ?? null);
    },
  };
  const app = express();
  const local = createServer(app);
  t.after(async () => {
    if (local.listening) { local.closeAllConnections(); await new Promise<void>(resolve => local.close(() => resolve())); }
    invalidateMcpConfigCache();
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await database.destroy();
  });
  await database.schema.createTable('task_drafts', table => table.string('draft_id').primary());
  await database.schema.createTable('instance_members', table => {
    table.string('github_user_id').primary();
    table.string('role');
    table.string('github_username');
    table.string('source');
  });
  await database.schema.createTable('system_configs', table => { table.string('key').primary(); table.text('value'); });
  await createMcpTables(database);
  await createMcpAdmin(database);
  await createAccessLog(database);
  await createWork(database);
  for (const up of [addPlan, addMerge, addDefaults]) await up(database);
  await database('instance_members').insert({ github_user_id: admin.id, github_username: admin.username, role: 'admin', source: 'local' });
  await database('system_configs').insert({
    key: 'repos_to_monitor',
    value: JSON.stringify([{ name: repo, enabled: true }, { name: 'fixture/second', enabled: true }, { name: 'fixture/disabled', enabled: false }]),
  });

  app.use((req, _res, next) => {
    req.user = req.get('X-Fixture-Role') === 'bootstrap'
      ? { ...admin, id: '99999', username: 'bootstrap-fixture', login: 'bootstrap-fixture' } : admin;
    Object.assign(req, { isAuthenticated: () => true, session: { mcpCsrf: csrf } });
    next();
  });
  mountMcp(app, { db: database, taskQueue: {} as never, redisClient: redis as never, runtimeBuildQueue: {} as never });
  // Invoke the production bulk-revocation handler as the fixture owner only.
  app.post('/api/admin/mcp/revoke-all', (req, res, next) => {
    if (req.user?.id !== admin.id) { res.status(403).end(); return; }
    next();
  }, createAdminMcpRoutes({ database }).revokeAll);
  await new Promise<void>(resolve => local.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(local.address() as AddressInfo).port}`;
  const store = new McpStore(database, key);
  const workerOAuth = createDotWorkerOAuth(store, config);
  const oauth = new McpOAuthProvider(store, config);
  const queue = new DotAgentQueue(database);
  const request = (path: string, init?: RequestInit) => fetch(base + path, { redirect: 'manual', ...init });
  const register = await request('/register', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Synthetic worker client', redirect_uris: [callback], token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
  assert.equal(register.status, 201, await register.clone().text());
  const client = await register.json();
  const verifier = randomBytes(32).toString('base64url');
  const redirectValue = (response: Response) => new URL(response.headers.get('Location')!);
  const authorize = (resource = worker, scope: string = DOT_WORKER_SCOPE) => request('/authorize?' + new URLSearchParams({
    response_type: 'code', code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    client_id: client.client_id, redirect_uri: callback, resource, scope, state: 'synthetic-state',
  }));
  const posted = (path: string, params: Record<string, string>, extra: Record<string, string> = {}) =>
    request(path, { method: 'POST', headers: { Origin: origin, ...extra }, body: new URLSearchParams(params) });
  const approve = (id: string, extra?: Record<string, string>) => posted('/mcp/consent', { request: id, csrf, decision: 'approve' }, extra);
  const exchange = (code: string, resource = worker, codeVerifier = verifier) => posted('/token', {
    grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier: codeVerifier, redirect_uri: callback, resource,
  });
  const refresh = (tokens: Tokens, resource = worker, extras: Record<string, string> = {}) => posted('/token', {
    grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token, resource, ...extras,
  });
  const pending = async () => {
    const response = await authorize();
    assert.equal(response.status, 302);
    const location = redirectValue(response);
    assert.equal(location.pathname, '/mcp/consent');
    return location.searchParams.get('request')!;
  };
  const connect = async () => {
    const response = await approve(await pending());
    assert.equal(response.status, 302);
    const location = redirectValue(response);
    assert.equal(location.searchParams.get('iss'), origin + '/');
    assert.equal(location.searchParams.get('state'), 'synthetic-state');
    const exchanged = await exchange(location.searchParams.get('code')!);
    assert.equal(exchanged.status, 200, await exchanged.clone().text());
    return await exchanged.json() as Tokens;
  };
  return { database, config, workerOAuth, oauth, redis, marked, client, queue, request, authorize, approve, exchange, refresh, pending, connect, redirectValue, posted };
}

const call = async (f: Awaited<ReturnType<typeof fixture>>, bearer: string, method: string, { params = {}, path = DOT_WORKER_MCP_PATH }: { params?: object; path?: string } = {}) => {
  const response = await f.request(path, { method: 'POST',
    headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = await response.text();
  const event = body.split('\n').find(line => line.startsWith('data:'));
  return { status: response.status, json: JSON.parse(event ? event.slice(5) : body), response };
};
const tool = (f: Awaited<ReturnType<typeof fixture>>, token: string, name: string, args: object = {}) =>
  call(f, token, 'tools/call', { params: { name, arguments: args } });
const toolValue = (r: Awaited<ReturnType<typeof tool>>) => JSON.parse(r.json.result.content[0].text);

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
  const page = await f.request(consent).then(r => r.text());
  assert.match(page, /Allow Dot worker access/);
  assert.match(page, /all enabled monitored repositories/);
  assert.match(page, /cannot browse unrelated repositories/);
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), []);
  const approved = await f.approve(requestId);
  assert.equal(approved.status, 302);
  const location = f.redirectValue(approved);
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

test('worker instructions do not claim, empty polls are real evidence and a refreshed lease only serves the same grant', async t => {
  const f = await fixture(t);
  const token = await f.connect();
  const tokenInfo = await f.workerOAuth.verifyAccessToken(token.access_token);
  const grantIds = [tokenInfo.extra.grantId];
  const mcp = { config: f.config, status: 'verified' as const, endpoint: f.config };
  const checklist = () => readDotSetupChecklist(f.redis as never, async () => mcp,
    async () => ({ status: 'worker_not_configured', eligible: [] }),
    setup => observeOAuthSetup(setup, f.database));
  assert.deepEqual(await checklist(), {
    dotSetupStatus: 'configured',
    dotSetupChecks: { mcpHttps: 'verified', workerRegistration: 'not_configured', workerPolling: 'not_verified' },
    dotWorkerSetup: { endpointUrl: worker, oauthAuthorization: 'authorized' },
  });
  const list = await call(f, token.access_token, 'tools/list');
  assert.deepEqual(list.json.result.tools.map((entry: { name: string }) => entry.name).sort(), [
    'claim_dot_work', 'complete_dot_work', 'get_dot_worker_instructions', 'heartbeat_dot_work', 'report_dot_work_progress',
  ]);
  assert.match(toolValue(await tool(f, token.access_token, 'get_dot_worker_instructions')).instructions, /Never push/);
  assert.equal(f.marked.size, 0);
  assert.equal((await tool(f, token.access_token, 'claim_dot_work', { repository: 'fixture/disabled' })).json.result.isError, true);
  assert.equal(f.marked.size, 0);
  assert.deepEqual(toolValue(await tool(f, token.access_token, 'claim_dot_work')), { assignment: null });
  assert.equal(await readDotWorkerPolling(f.redis as never, f.config, [], grantIds), 'verified');
  assert.equal((await checklist()).dotSetupChecks.workerPolling, 'verified');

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
  const noExecute = createDotWorkerOAuth(f.workerOAuth.store, f.config, () => ['read', 'review']);
  assert.ok(await f.workerOAuth.verifyAccessToken(other.access_token));
  await assert.rejects(() => noExecute.verifyAccessToken(other.access_token));
  assert.deepEqual([...noExecute.allowedScopes()], []);
  await f.database('mcp_records').where({ kind: 'access', id: digest(other.access_token) }).update({ expires_at: Date.now() - 1 });
  assert.equal((await call(f, other.access_token, 'tools/list')).status, 401);
  await f.database('instance_members').where({ github_user_id: admin.id }).update({ role: 'member' });
  assert.equal((await f.refresh(other)).status, 400);
  assert.deepEqual(await validDotOAuthGrantIds(f.workerOAuth), []);
  assert.deepEqual((await checklist()).dotWorkerSetup, { endpointUrl: worker, oauthAuthorization: 'not_authorized' });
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
