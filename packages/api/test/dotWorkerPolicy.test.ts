import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { randomBytes } from 'node:crypto';
import knex from 'knex';
import { closeConnection } from '@propr/core';
import { deriveKeyCheckValue, readDotWorkerRuntimePolicy, sameMcpIdentity, tunnelMcpKeyPath } from '@propr/core/mcp';
import { up as createMcpAdmin } from '../../core/src/db/migrations/20260911000000_add_mcp_admin_settings.js';
import { configureDemoMode } from '../demoMode.js';
import { canAuthorizeDotWorker } from '../mcp/dotOAuth.js';
import { invalidateMcpConfigCache, readDotMcpSetup, resolveMcpConfig, saveMcpAdminSettingRows } from '../mcp/configResolver.js';

after(closeConnection);

async function fixture(t: TestContext) {
  configureDemoMode(false);
  invalidateMcpConfigCache();
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await createMcpAdmin(database);
  t.after(async () => { invalidateMcpConfigCache(); await database.destroy(); });
  const save = (rows: Record<string, string>) => saveMcpAdminSettingRows(rows, database);
  const resolve = (env: NodeJS.ProcessEnv) => resolveMcpConfig(database, env);
  const setup = (env: NodeJS.ProcessEnv) => readDotMcpSetup(database, env, true);
  const runtime = (env: NodeJS.ProcessEnv) => readDotWorkerRuntimePolicy(database, env);
  return { database, save, resolve, setup, runtime };
}

test('web setup and worker share one identity, while only ordinary bootstrap may initialize it', async t => {
  const f = await fixture(t);
  const key = randomBytes(32);
  const env = { API_PUBLIC_URL: 'https://dot-policy.invalid/health', MCP_ENCRYPTION_KEY: key.toString('base64') };
  await f.save({ enabled: 'true', scope_ceiling: '["read","execute"]' });
  assert.deepEqual(await f.setup(env), { status: 'unknown' });
  assert.equal(await f.runtime(env), null);
  const before = await f.database('mcp_admin_settings').select('key');
  assert.deepEqual(before.map(row => row.key).sort(), ['enabled', 'scope_ceiling']);
  const bootstrapped = await f.resolve(env);
  assert.ok(bootstrapped);
  assert.equal(bootstrapped.origin, 'https://dot-policy.invalid');
  const setup = await f.setup(env);
  const current = await f.runtime(env);
  assert.ok(setup.status === 'verified' && setup.config && current);
  assert.ok(sameMcpIdentity(bootstrapped, setup.config));
  assert.ok(sameMcpIdentity(bootstrapped, current));
  assert.equal(sameMcpIdentity(bootstrapped, { ...current, encryptionKey: randomBytes(32) }), false);
  assert.equal(sameMcpIdentity(bootstrapped, { ...current, instanceId: 'another-instance' }), false);
  assert.equal(sameMcpIdentity(bootstrapped, { ...current, origin: 'https://other.invalid' }), false);

  const malformed = { ...env, MCP_INSTANCE_ID: 'bad id' };
  invalidateMcpConfigCache();
  assert.equal(await f.resolve(malformed), null);
  assert.deepEqual(await f.setup(malformed), { status: 'unknown' });
  assert.equal(await f.runtime(malformed), null);

  await f.save({ key_check_value: deriveKeyCheckValue(randomBytes(32)) });
  invalidateMcpConfigCache();
  assert.equal(await f.resolve(env), null);
  assert.deepEqual(await f.setup(env), { status: 'unknown' });
  assert.equal(await f.runtime(env), null);
  await f.save({ enabled: 'false' });
  assert.deepEqual(await f.setup(env), { status: 'not_configured' });
  assert.equal(await f.runtime(env), null);
});

test('forced MCP keeps the ordinary issuer enabled but Dot respects the explicitly persisted ceiling', async t => {
  const f = await fixture(t);
  const env = { MCP_ENABLED: 'true', MCP_PUBLIC_ORIGIN: 'https://forced-dot.invalid', MCP_INSTANCE_ID: 'forced-dot-instance',
    MCP_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
  assert.ok(await f.runtime(env), 'an unset forced ceiling is unrestricted');
  await f.save({ scope_ceiling: '["read","review"]' });
  assert.equal(await f.runtime(env), null);
  assert.equal((await f.resolve(env))?.scopeCeiling, undefined);
  assert.equal((await f.setup(env)).status, 'verified', 'configured HTTPS is not Dot authorization');
  await f.save({ scope_ceiling: '["read","execute"]' });
  const current = await f.runtime(env);
  assert.deepEqual(current?.scopeCeiling, ['read', 'execute']);
  assert.deepEqual(await f.setup({ ...env, MCP_ENABLED: 'false' }), { status: 'not_configured' });
  assert.equal(await f.runtime({ ...env, MCP_ENABLED: 'false' }), null);
});

test('hosted Dot uses the already initialized key and the same current tunnel identity as MCP bootstrap', async t => {
  const f = await fixture(t);
  const dir = mkdtempSync(join(tmpdir(), 'dot-worker-shared-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { DATA_DIR: dir, PROPR_UI_TUNNEL_ENABLED: 'true', PROPR_INSTANCE_ID: '12345678-1234-4234-8234-123456789abc',
    GH_INSTALLATION_ID: '42', PROPR_GH_RELAY_TOKEN: 'prt_synthetic_fixture_only' };
  const keyPath = tunnelMcpKeyPath(env);
  await f.save({ scope_ceiling: '["read","execute"]' });
  assert.deepEqual(await f.setup(env), { status: 'unknown' });
  assert.equal(await f.runtime(env), null);
  assert.equal(existsSync(keyPath), false);
  const bootstrapped = await f.resolve(env);
  const current = await f.runtime(env);
  assert.ok(bootstrapped && current && sameMcpIdentity(bootstrapped, current));
  assert.equal(existsSync(keyPath), true);
  assert.equal((await f.setup(env)).status, 'verified');
  assert.deepEqual(await f.setup({ ...env, MCP_ENCRYPTION_KEY: randomBytes(32).toString('base64') }), { status: 'unknown' });
  await f.save({ connect_enabled: 'false' });
  invalidateMcpConfigCache();
  assert.equal(await f.resolve(env), null);
  assert.equal(await f.runtime(env), null);
  assert.deepEqual(await f.setup(env), { status: 'not_configured' });
});

test('only a current durable administrator can share the same consent and registration policy', async t => {
  const f = await fixture(t);
  await f.database.schema.createTable('instance_members', table => {
    table.string('github_user_id').primary();
    table.string('github_username');
    table.string('role');
  });
  await f.database('instance_members').insert([
    { github_user_id: '123', github_username: 'admin-policy-fixture', role: 'admin' },
    { github_user_id: '456', github_username: 'member-policy-fixture', role: 'member' },
  ]);
  assert.equal(await canAuthorizeDotWorker('123', f.database), true);
  assert.equal(await canAuthorizeDotWorker('456', f.database), false);
  assert.equal(await canAuthorizeDotWorker('789', f.database), false);
  assert.equal(await canAuthorizeDotWorker('0123', f.database), false);
  await f.database('instance_members').where({ github_user_id: '123' }).update({ role: 'member' });
  assert.equal(await canAuthorizeDotWorker('123', f.database), false);
});
