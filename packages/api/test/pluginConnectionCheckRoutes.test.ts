import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import knex from 'knex';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { getOfficialPlugin, loadPluginHandlers } from '../../plugins/src/index.js';
import { PluginStore } from '../../core/src/plugins/pluginStore.js';
import type { PluginHttpTransport, PluginHttpTransportRequest } from '../../core/src/plugins/pluginHttp.js';
import { up as identityMigration } from '../../core/src/db/migrations/20261013210000_extension_profiles.js';
import { up as pluginMigration } from '../../core/src/db/migrations/20261114000000_plugin_installations.js';
import { up as pluginStateMigration } from '../../core/src/db/migrations/20261114180000_plugin_state.js';
import { up as journalMigration } from '../../core/src/db/migrations/20261112160000_create_repository_events.js';
import { up as deliveriesMigration } from '../../core/src/db/migrations/20261115000000_plugin_event_deliveries.js';
import { up as webhookKeysMigration } from '../../core/src/db/migrations/20261116000000_plugin_webhook_keys.js';
import { up as commandSettingsMigration } from '../../core/src/db/migrations/20261116120000_plugin_command_settings.js';
import { up as grantMigration } from '../../core/src/db/migrations/20261013220000_extension_grant_network.js';
import { up as libraryMigration } from '../../core/src/db/migrations/20261113000000_extension_library.js';
import { up as oauthMigration } from '../../core/src/db/migrations/20261113120000_extension_oauth.js';

/**
 * `PUT /api/instance/plugins/v1/:pluginId/connections/:connectionName` with a
 * token whose connection declares a check (the official Hetzner Cloud
 * plugin): the route runs the check through its handler options, answers 400
 * with the reason when Hetzner rejects the token, and returns the plugin with
 * the connection's check state otherwise. No response carries the token.
 */

const BASE = '/api/instance/plugins/v1';
const TOKEN = 'hetzner-route-sentinel-0123456789abcdefghij';

test('setting a checked token answers with the check: refused with the reason, or saved with its check state', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-check-api-'));
  process.env.DB_FILENAME = path.join(root, 'fixture.sqlite');
  const { createPluginRoutes } = await import('../routes/pluginRoutes.js');
  const { createPluginRouteEntries } = await import('../pluginRouteRegistry.js');
  const { registerRouteEntries } = await import('../routeRegistry.js');
  const { createPluginActivityRoutes } = await import('../routes/pluginActivityRoutes.js');
  const { createPluginWebhookAdminRoutes } = await import('../routes/pluginWebhookRoutes.js');
  const schemas = await import('../openapi/schemasPlugins.js');

  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await database.schema.createTable('instance_members', c => { c.string('github_user_id').primary(); c.string('role'); });
  await database.schema.createTable('agent_definitions', c => { c.string('id').primary(); c.string('name'); });
  for (const migrate of [identityMigration, grantMigration, libraryMigration, oauthMigration, pluginMigration, pluginStateMigration, journalMigration, deliveriesMigration, webhookKeysMigration, commandSettingsMigration]) await migrate(database);
  await database('instance_members').insert({ github_user_id: '1', role: 'admin' });
  const manifest = getOfficialPlugin('hetzner-cloud', { includeDevelopment: false })!.manifest;
  const catalog = async () => [manifest];
  const environment = { SYSTEM_TASK_SECRET: 'plugin-check-custody' };
  const store = new PluginStore(database, environment, catalog);
  const requests: PluginHttpTransportRequest[] = [];
  let status = 401;
  const transport: PluginHttpTransport = async request => {
    requests.push(request);
    return { status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(status === 200 ? { servers: [] } : { error: { code: 'unauthorized' } })) };
  };
  const runOptions = {
    catalog, transport, handlers: (id: string) => loadPluginHandlers(id, { includeDevelopment: false }),
    lookup: async (host: string) => (host === 'api.hetzner.cloud' ? [{ address: '35.0.0.1', family: 4 }] : Promise.reject(new Error('ENOTFOUND'))),
  };

  const app = express();
  app.use(rateLimit({ windowMs: 60_000, limit: 1000 }));
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: '1', username: 'fixture' } as typeof req.user;
    req.authorization = { role: 'admin', permissions: ['instance.manage_settings'], source: 'local' };
    next();
  });
  registerRouteEntries(app, createPluginRouteEntries(createPluginRoutes(store, environment, database, runOptions), createPluginActivityRoutes(store, database), createPluginWebhookAdminRoutes(store, database, {})));
  const server = app.listen(0, '127.0.0.1'); await new Promise<void>(r => server.once('listening', r));
  t.after(async () => { await new Promise<void>(r => server.close(() => r())); await database.destroy(); await (await import('@propr/core')).closeConnection(); await fs.rm(root, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const put = async (value: string) => {
    const response = await fetch(`${origin}${BASE}/hetzner-cloud/connections/api-token`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-propr-plugins': '1' }, body: JSON.stringify({ value }) });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) as Record<string, unknown> };
  };

  await store.install('1', 'hetzner-cloud');
  const refused = await put(TOKEN);
  assert.equal(refused.status, 400);
  assert.match(String(refused.body.error), /^The Hetzner Cloud API token was not saved\. Any previously saved token was left unchanged\. Hetzner Cloud refused the API token \(HTTP 401, unauthorized\)/);
  assert.equal(requests.length, 1, 'the route ran the check with its own handler options');
  assert.equal(requests[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(await store.connectionSecret('hetzner-cloud', 'api-token'), null, 'nothing stored');

  status = 200;
  const saved = await put(TOKEN);
  assert.equal(saved.status, 200);
  const connection = (saved.body.plugin as { connections: { name: string; state: string; check?: { status: string } }[] }).connections[0];
  assert.deepEqual([connection.state, connection.check?.status], ['connected', 'verified']);
  assert.ok(schemas.PluginView.safeParse(saved.body.plugin).success, 'the response matches the documented schema');
  for (const answer of [refused, saved]) assert.equal(answer.text.includes(TOKEN), false);
});
