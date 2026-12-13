import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import knex from 'knex';
import { defaultRunnerProviderControllerDeps, providerInstanceId } from '../src/runners/providers/runnerProviders.js';

// The production dependencies over the fully migrated instance schema.
const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await database.migrate.latest({ directory: fileURLToPath(new URL('../src/db/migrations/', import.meta.url)) });
test.after(() => database.destroy());

const deps = () => defaultRunnerProviderControllerDeps({ database, environment: { API_PUBLIC_URL: 'https://propr.test.example' }, catalog: async () => [], definitions: () => [] });

test('machineRunner reads the state and connection of a machine runner from the migrated runners table', async () => {
  const { machineRunner } = await deps();
  await database('runners').insert([
    { id: 'pm-pending', name: 'pending-machine', state: 'pending' },
    { id: 'pm-joined', name: 'joined-machine', state: 'active', connected_at: new Date() },
    { id: 'pm-dropped', name: 'dropped-machine', state: 'active', connected_at: null, disconnected_at: new Date() },
    { id: 'pm-revoked', name: 'revoked-machine', state: 'revoked' },
  ]);
  assert.deepEqual(await machineRunner('pm-pending'), { state: 'pending', connected: false });
  assert.deepEqual(await machineRunner('pm-joined'), { state: 'active', connected: true });
  assert.deepEqual(await machineRunner('pm-dropped'), { state: 'active', connected: false });
  assert.deepEqual(await machineRunner('pm-revoked'), { state: 'revoked', connected: false });
  assert.deepEqual(await machineRunner('pm-unknown'), { state: 'missing', connected: false });
});

test('without PROPR_INSTANCE_ID the machine tag is an id generated once per instance database, not a shared constant', async () => {
  const first = (await deps()).instanceId;
  assert.match(first, /^propr-[0-9a-f-]{36}$/);
  // Every worker over the same database agrees on it, also when they start together.
  const again = await Promise.all([providerInstanceId(database, {}), providerInstanceId(database, {}), (await deps()).instanceId]);
  assert.deepEqual(again, [first, first, first]);
  // Another instance (its own database) gets another tag, so its orphan cleanup never matches these machines.
  const other = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  try {
    await other.migrate.latest({ directory: fileURLToPath(new URL('../src/db/migrations/', import.meta.url)) });
    assert.notEqual(await providerInstanceId(other, {}), first);
  } finally { await other.destroy(); }
  assert.equal(await providerInstanceId(database, { PROPR_INSTANCE_ID: ' registry-id ' }), 'registry-id', 'PROPR_INSTANCE_ID is used when set');
});
