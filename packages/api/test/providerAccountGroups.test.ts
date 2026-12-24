import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Request, Response } from 'express';
import knex from 'knex';
import { closeConnection, loadProviderAccountGroups, loadSyntheticAgents, saveConfig } from '@propr/core';
import { createProviderAccountGroupRoutes } from '../routes/configProviderAccountGroups.js';
import { createAgentConfigRouteEntries } from '../agentConfigRouteRegistry.js';
import { requireManageAgents, refuseDemoViewer } from '../permissionGuards.js';

after(() => closeConnection());
test('operator opt-in is per provider; both endpoints guard access and do not write user synthetic pools', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await db.schema.createTable('system_configs', table => { table.string('key').primary(); table.text('value'); table.timestamps(); });
  const published: string[] = [];
  const handlers = createProviderAccountGroupRoutes({ set: async () => 'OK', eval: async () => 1 } as never, db,
    async subtype => { published.push(subtype); }, async () => undefined);
  const routes = createAgentConfigRouteEntries(handlers as never).filter(([, path]) => path.startsWith('/api/config/provider-account-groups'));
  assert.equal(routes.length, 2);
  for (const route of routes) { assert.ok(route.includes(requireManageAgents)); assert.ok(route.includes(refuseDemoViewer)); }
  async function call(provider?: string, enabled?: unknown) {
    const req = { params: { provider }, body: { enabled } } as unknown as Request;
    let status = 200, body: unknown;
    const res = { json(v: unknown) { body = v; }, status(v: number) { status = v; return res; } } as unknown as Response;
    if (provider) await handlers.putProviderAccountGroup(req, res); else await handlers.getProviderAccountGroups(req, res);
    return { status, body };
  }
  assert.deepEqual(await call(), { status: 200, body: { providers: [], coverage: {} } });
  assert.equal((await call('pi', true)).status, 400);
  assert.equal((await call('codex','yes')).status, 400);
  const rows = ['a','b'].map(alias => ({ id: alias, alias, type: 'codex', enabled: true, configPath: '/fixture/a', supportedModels: ['m'] }));
  await saveConfig('agents', rows, db);
  assert.equal((await call('codex', true)).status, 409);
  rows[1].configPath = '/fixture/b'; await saveConfig('agents', rows, db);
  assert.deepEqual(await call('codex', true), { status: 200, body: { providers: ['codex'], coverage: { codex: { accountIds: ['a','b'], models: { m: 2 } } } } });
  assert.deepEqual(await call('codex', true), { status: 200, body: { providers: ['codex'], coverage: { codex: { accountIds: ['a','b'], models: { m: 2 } } } } });
  assert.deepEqual(published, ['synthetic_agents_update']);
  await saveConfig('agents', [...rows, { ...rows[0], id: 'excluded', alias: 'z-env', supportedModels: ['impossible'], envVars: { A: 'B' } },
    { ...rows[0], id: 'duplicate', alias: 'z-copy', supportedModels: ['duplicate-only'] }], db);
  assert.deepEqual((await call()).body, { providers: ['codex'], coverage: { codex: { accountIds: ['a','b'], models: { m: 2 } } } });
  await saveConfig('agents', [], db);
  assert.deepEqual((await call()).body, { providers: ['codex'], coverage: { codex: { accountIds: [], models: {} } } });
  await saveConfig('agents', rows, db);

  await saveConfig('settings', { default_agent_alias: 'accounts-codex' }, db);
  assert.equal((await call('codex', false)).status, 409);
  await saveConfig('settings', { default_agent_alias: 'a' }, db);
  assert.deepEqual(await call('codex', false), { status: 200, body: { providers: [], coverage: {} } });
  rows[0].alias = 'accounts-codex'; await saveConfig('agents', rows, db);
  assert.equal((await call('codex', true)).status, 409);
  assert.deepEqual(await loadProviderAccountGroups(db), []);
  assert.deepEqual(await loadSyntheticAgents(db), []);
});

test('direct updates cannot introduce an identity collision with a native route; existing accounts can still be edited', async () => {
  const { validateDirectAgentUpdateIntegrity } = await import('../routes/configRoutesAgentsIntegrity.js');
  const colliding = { id: 'provider-accounts/codex', type: 'codex' as const, alias: 'my-account', enabled: true, configPath: '/fixture', dockerImage: '', supportedModels: [] };
  assert.equal(validateDirectAgentUpdateIntegrity([], [colliding], [])?.status, 409);
  assert.equal(validateDirectAgentUpdateIntegrity([colliding], [colliding], []), undefined);
});
