import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection } from '@propr/core';
import type { Request, Response } from 'express';
import knex from 'knex';
import { up as migrateMcp } from '../../core/src/db/migrations/20260910220000_add_mcp.js';
import { up as migrateSettings } from '../../core/src/db/migrations/20260911000000_add_mcp_admin_settings.js';
import { up as migrateActivity } from '../../core/src/db/migrations/20260923010000_add_mcp_access_log.js';
import { AGENT_RUN_MCP_CLIENT_ID } from '../mcp/agentRunGrants.js';
import { invalidateMcpConfigCache, resolveMcpConfig, saveMcpAdminSettingRows } from '../mcp/configResolver.js';
import { McpStore } from '../mcp/store.js';
import { createMcpSetupHandler } from '../routes/mcpSetupRoutes.js';

after(closeConnection);

test('setup reports local and public configurations and only the caller’s active client grants', async t => {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => database.destroy());
  t.after(invalidateMcpConfigCache);
  const env = {
    MCP_ENABLED: '', MCP_PUBLIC_ORIGIN: '', API_PUBLIC_URL: 'http://127.0.0.1:4000', GH_OAUTH_CALLBACK_URL: '',
    SESSION_SECRET: 'test-secret', PROPR_DEMO_MODE: 'false', PROPR_UI_TUNNEL_ENABLED: 'false',
  };
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  await database.schema.createTable('task_drafts', table => { table.string('draft_id').primary(); });
  await migrateMcp(database);
  await migrateSettings(database);
  await migrateActivity(database);

  const handler = createMcpSetupHandler(database);
  async function setup() {
    let body: Record<string, unknown> | undefined;
    await handler({ user: { id: '42' } } as Request, { json(value: Record<string, unknown>) { body = value; } } as Response);
    assert.ok(body);
    return body;
  }
  assert.deepEqual(await setup(), {
    enabled: false, resource: undefined, reachability: 'local-only', managedByConnect: false,
    connectedAppsUrl: null, moreApps: false, apps: [],
  });

  process.env.API_PUBLIC_URL = 'https://workshop.example.com';
  assert.equal((await setup()).reachability, 'public');
  assert.equal((await setup()).enabled, false);
  await saveMcpAdminSettingRows({ enabled: 'true' }, database);
  invalidateMcpConfigCache();
  const config = await resolveMcpConfig(database);
  assert.ok(config);
  const store = new McpStore(database, config.encryptionKey);
  const now = Date.now();
  const lastUsed = now - 60_000;
  const activeGrant = { id: 'active', ownerId: '42', clientName: 'Codex CLI', clientId: 'codex', resource: config.resource, instanceId: config.instanceId, expiresAt: now + 60_000, revoked: false };
  for (const grant of [
    activeGrant,
    { ...activeGrant, id: 'other-user', ownerId: '43' },
    { ...activeGrant, id: 'old-instance', instanceId: 'old-instance' },
    { ...activeGrant, id: 'expired', expiresAt: now - 1 },
    { ...activeGrant, id: 'revoked', revoked: true },
    { ...activeGrant, id: 'agent-run', clientId: AGENT_RUN_MCP_CLIENT_ID },
  ]) await store.put('grant', grant.id, grant, { expiresAt: grant.expiresAt });
  await database('mcp_access_log').insert({ grant_id: activeGrant.id, occurred_at: lastUsed, kind: 'tool', name: 'get_connection', status: 200, outcome: 'success' });

  assert.deepEqual(await setup(), {
    enabled: true, resource: 'https://workshop.example.com/api/mcp', reachability: 'public', managedByConnect: false,
    connectedAppsUrl: 'https://workshop.example.com/mcp/apps', moreApps: false,
    apps: [{ id: 'active', name: 'Codex CLI', lastUsedAt: new Date(lastUsed).toISOString() }],
  });
});
