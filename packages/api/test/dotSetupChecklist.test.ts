import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, test } from 'node:test';
import knex from 'knex';
import { closeConnection } from '@propr/core';
import { proprInstanceProxyUrl } from '@propr/shared';
import { invalidateMcpConfigCache, readDotMcpSetup, resolveMcpConfig } from '../mcp/configResolver.js';
import { authenticateDotWorker } from '../mcp/dotWorker.js';
import { DOT_WORKER_POLL_TTL_SECONDS, readDotWorkerPolling, recordDotWorkerPoll, type DotPollRedis } from '../mcp/dotWorkerPolling.js';
import { readDotSetupChecklist } from '../services/dotSetupChecklist.js';

after(closeConnection);

const endpoint = { instanceId: 'fixture-instance', resource: 'https://fixture.invalid/api/mcp' };
const repo = 'fixture/monitored';
const fixtureBearer = `propr_dot_${'1'.repeat(64)}`;
const worker = { id: 'fixture-worker', tokenSha256: createHash('sha256').update(fixtureBearer).digest('hex'), repositories: [repo] };

function pollStorage() {
  const records = new Map<string, { value: string; deadline: number }>();
  let now = Date.now();
  const redis = {
    isReady: true,
    async sendCommand(args: string[]) {
      const [name, key, value, expiryMode, deadline] = args;
      if (name === 'SET') {
        assert.equal(expiryMode, 'PXAT');
        assert.equal(value, '1');
        const expiry = Number(deadline);
        assert.ok(expiry >= now && expiry <= now + DOT_WORKER_POLL_TTL_SECONDS * 1000 + 1000);
        records.set(key, { value, deadline: expiry });
        return 'OK';
      }
      assert.equal(name, 'MGET');
      return args.slice(1).map(id => {
        const entry = records.get(id);
        return entry && entry.deadline > now ? entry.value : null;
      });
    },
  } as unknown as DotPollRedis;
  return { redis, records, advance: (ms: number) => { now += ms; } };
}

test('checklist verifies HTTPS from instance configuration only and does not initialize MCP keys', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await db.schema.createTable('mcp_admin_settings', table => { table.string('key').primary(); table.text('value'); });
  assert.deepEqual(await readDotMcpSetup(db, {}), { status: 'not_configured' });
  await db('mcp_admin_settings').insert({ key: 'enabled', value: 'true' });
  const env = { SESSION_SECRET: 'fixture-secret-unused-externally', API_PUBLIC_URL: 'https://fixture.invalid' };
  assert.deepEqual(await readDotMcpSetup(db, { ...env, API_PUBLIC_URL: 'http://fixture.invalid', 'X-Forwarded-Proto': 'https' }), { status: 'unknown' });
  assert.deepEqual(await readDotMcpSetup(db, env), { status: 'unknown' }, 'read does not create an MCP instance identifier');
  assert.deepEqual(await db('mcp_admin_settings').select('*'), [{ key: 'enabled', value: 'true' }]);
  await db('mcp_admin_settings').insert({ key: 'instance_id', value: endpoint.instanceId });
  assert.deepEqual(await readDotMcpSetup(db, env), { status: 'verified', endpoint });
  assert.deepEqual(await readDotMcpSetup(db, { ...env, MCP_ENABLED: 'false' }), { status: 'not_configured' });
});

test('hosted HTTPS is not guessed before normal MCP validation and respects the Connect toggle', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(async () => { invalidateMcpConfigCache(); await db.destroy(); });
  await db.schema.createTable('mcp_admin_settings', table => { table.string('key').primary(); table.text('value'); });
  const instanceId = 'fixture-tunnel-identity';
  const env = { PROPR_UI_TUNNEL_ENABLED: 'true', PROPR_INSTANCE_ID: instanceId, MCP_CONNECT_TRUST: 'false', MCP_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64') };
  assert.ok(proprInstanceProxyUrl(instanceId));
  assert.deepEqual(await readDotMcpSetup(db, env), { status: 'unknown' });
  assert.deepEqual(await db('mcp_admin_settings').select('*'), []);
  assert.ok(await resolveMcpConfig(db, env));
  assert.deepEqual(await readDotMcpSetup(db, env), {
    status: 'verified', endpoint: { instanceId, resource: `${proprInstanceProxyUrl(instanceId)}/api/mcp` },
  });
  await db('mcp_admin_settings').insert({ key: 'connect_enabled', value: 'false' });
  assert.deepEqual(await readDotMcpSetup(db, env), { status: 'not_configured' });
});

test('recent worker evidence is exact-scoped, expires, and serializes no identities or credentials', async () => {
  const { redis, records, advance } = pollStorage();
  const auth = authenticateDotWorker(fixtureBearer, JSON.stringify([worker]));
  assert.ok(auth);
  assert.equal(authenticateDotWorker(`propr_dot_${'2'.repeat(64)}`, JSON.stringify([worker])), undefined);
  const setup = async () => ({ status: 'verified' as const, endpoint });
  const registration = async () => ({ status: 'configured' as const, eligible: [{ worker, repositories: [repo] }] });
  const result = (workerPolling: 'verified' | 'not_verified') => ({ dotSetupStatus: 'configured', dotSetupChecks: {
    mcpHttps: 'verified', workerRegistration: 'verified', workerPolling,
  } });
  assert.deepEqual(await readDotSetupChecklist(redis, { readMcp: setup, readRegistration: registration }), result('not_verified'));
  await recordDotWorkerPoll(redis, endpoint, auth, 'fixture/not-granted');
  assert.equal(records.size, 0);
  await recordDotWorkerPoll(redis, endpoint, auth, repo);
  assert.deepEqual(await readDotSetupChecklist(redis, { readMcp: setup, readRegistration: registration }), result('verified'));
  for (const marker of [...records.keys(), JSON.stringify(await readDotSetupChecklist(redis, { readMcp: setup, readRegistration: registration }))]) {
    for (const raw of [fixtureBearer, worker.tokenSha256, worker.id, repo, endpoint.resource, endpoint.instanceId]) assert.ok(!marker.includes(raw));
  }
  assert.equal(await readDotWorkerPolling(redis, { ...endpoint, instanceId: 'another-instance' }, [{ worker, repositories: [repo] }]), 'not_verified');
  for (const replaced of [
    { ...worker, id: 'other-worker' },
    { ...worker, tokenSha256: 'a'.repeat(64) },
    { ...worker, repositories: [repo, 'fixture/re-scoped'] },
  ]) assert.equal(await readDotWorkerPolling(redis, endpoint, [{ worker: replaced, repositories: [repo] }]), 'not_verified');
  assert.equal(await readDotWorkerPolling(redis, endpoint, [{ worker, repositories: ['fixture/other'] }]), 'not_verified');
  assert.equal(await readDotWorkerPolling(redis, endpoint, []), 'not_verified');
  advance((DOT_WORKER_POLL_TTL_SECONDS + 1) * 1000);
  assert.deepEqual(await readDotSetupChecklist(redis, { readMcp: setup, readRegistration: registration }), result('not_verified'));
  assert.equal(await readDotWorkerPolling({ ...redis, isReady: false }, endpoint, [{ worker, repositories: [repo] }]), 'unknown');
});
