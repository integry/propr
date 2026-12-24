import type { TestContext } from 'node:test';
import { DotAgentQueue } from '@propr/core';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import knex from 'knex';
import { up as createMcpTables } from '../../core/src/db/migrations/20260910220000_add_mcp.js';
import { up as createMcpAdmin } from '../../core/src/db/migrations/20260911000000_add_mcp_admin_settings.js';
import { up as createAccessLog } from '../../core/src/db/migrations/20260923010000_add_mcp_access_log.js';
import { up as createWork } from '../../core/src/db/migrations/20261216000000_create_dot_agent_work.js';
import { up as addPlan } from '../../core/src/db/migrations/20261216010000_add_dot_plan_workspace.js';
import { up as addMerge } from '../../core/src/db/migrations/20261216020000_add_dot_merge_snapshot.js';
import { up as addDefaults } from '../../core/src/db/migrations/20261216030000_add_dot_subagent_defaults.js';
import { up as addReviewWindow } from '../../core/src/db/migrations/20261217233000_add_dot_review_claim_window.js';
import { up as addWake } from '../../core/src/db/migrations/20261221000000_add_dot_wake_email.js';
import { up as addWakeRoutes } from '../../core/src/db/migrations/20261222000000_add_dot_worker_wake_routes.js';
import { up as addRouting } from '../../core/src/db/migrations/20261223000000_add_dot_repo_worker_routing.js';
import { configureDemoMode } from '../demoMode.js';
import type { GitHubUser } from '../authTypes.js';
import { DOT_WORKER_MCP_PATH, DOT_WORKER_SCOPE, type McpConfig } from '../mcp/config.js';
import { invalidateMcpConfigCache } from '../mcp/configResolver.js';
import { createDotWorkerOAuth } from '../mcp/dotOAuth.js';
import { McpOAuthProvider } from '../mcp/oauth.js';
import { mountMcp } from '../mcp/server.js';
import { createAdminMcpRoutes } from '../routes/adminMcpRoutes.js';
import { McpStore } from '../mcp/store.js';

export const origin = 'https://worker-fixture.invalid';
export const ordinary = `${origin}/api/mcp`;
export const worker = `${origin}${DOT_WORKER_MCP_PATH}`;
export const callback = 'http://127.0.0.1:8765/callback';
export const csrf = 'csrf-fixture';
export const repo = 'fixture/monitored';
export const admin: GitHubUser = {
  id: '12345', username: 'admin-fixture', login: 'admin-fixture', displayName: 'Fixture',
  email: null, avatarUrl: null, accessToken: 'synthetic-browser-only-credential',
};
export const secondAdmin: GitHubUser = {
  ...admin, id: '56789', username: 'second-admin-fixture', login: 'second-admin-fixture',
};
export type Tokens = { access_token: string; refresh_token: string; scope: string; expires_in: number };

export async function fixture(t: TestContext, extraEnv = {}, filename = ':memory:') {
  const key = randomBytes(32);
  const config: McpConfig = { origin, instanceId: 'fixture-dot-oauth', resource: ordinary, encryptionKey: key };
  const environment = { MCP_ENABLED: 'true', MCP_CONNECT_TRUST: 'false', MCP_PUBLIC_ORIGIN: origin,
    MCP_INSTANCE_ID: config.instanceId, MCP_ENCRYPTION_KEY: key.toString('base64'), PROPR_ADMIN_USERS: 'bootstrap-fixture', ...extraEnv };
  const previous = Object.fromEntries(Object.keys(environment).map(name => [name, process.env[name]]));
  Object.assign(process.env, environment);
  configureDemoMode(false);
  invalidateMcpConfigCache();
  const database = knex({ client: 'better-sqlite3', connection: { filename }, useNullAsDefault: true });
  const marked = new Map<string, { value: string; expiresAt: number }>();
  const redis = {
    isReady: true,
    async sendCommand(args: string[]) {
      if (args[0] === 'SET') { marked.set(args[1], { value: args[2], expiresAt: Number(args[4]) }); return 'OK'; }
      if (args[0] === 'EVAL') {
        const [, script, keys, key, at, expiresAt] = args;
        assert.equal(keys, '1');
        assert.match(script, /prior >= tonumber\(ARGV\[1\]\)/);
        assert.match(key, /^propr:dot:claim-time:v1:/);
        if (Number(marked.get(key)?.value ?? 0) >= Number(at)) return 0;
        marked.set(key, { value: at, expiresAt: Number(expiresAt) });
        return 1;
      }
      assert.equal(args[0], 'MGET');
      return args.slice(1).map(id => {
        const marker = marked.get(id);
        return marker && marker.expiresAt > Date.now() ? marker.value : null;
      });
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
  for (const up of [addPlan, addMerge, addDefaults, addReviewWindow, addWake, addWakeRoutes, addRouting]) await up(database);
  await database('instance_members').insert([admin, secondAdmin].map(user => ({
    github_user_id: user.id, github_username: user.username, role: 'admin', source: 'local',
  })));
  await database('system_configs').insert({
    key: 'repos_to_monitor',
    value: JSON.stringify([{ name: repo, enabled: true }, { name: 'fixture/second', enabled: true }, { name: 'fixture/disabled', enabled: false }]),
  });

  app.use((req, _res, next) => {
    req.user = req.get('X-Fixture-Role') === 'bootstrap'
      ? { ...admin, id: '99999', username: 'bootstrap-fixture', login: 'bootstrap-fixture' }
      : req.get('X-Fixture-Role') === 'second-admin' ? secondAdmin : admin;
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
  const connect = async (browser?: Record<string, string>) => {
    const response = await approve(await pending(), browser);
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

export const call = async (f: Awaited<ReturnType<typeof fixture>>, bearer: string, method: string, { params = {}, path = DOT_WORKER_MCP_PATH }: { params?: object; path?: string } = {}) => {
  const response = await f.request(path, { method: 'POST',
    headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = await response.text();
  const event = body.split('\n').find(line => line.startsWith('data:'));
  return { status: response.status, json: JSON.parse(event ? event.slice(5) : body), response };
};
export const tool = (f: Awaited<ReturnType<typeof fixture>>, token: string, name: string, args: object = {}) =>
  call(f, token, 'tools/call', { params: { name, arguments: args } });
export const toolValue = (r: Awaited<ReturnType<typeof tool>>) => JSON.parse(r.json.result.content[0].text);
