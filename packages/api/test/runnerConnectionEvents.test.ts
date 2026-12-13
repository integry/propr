import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, afterEach, beforeEach, test } from 'node:test';
import type { Knex } from 'knex';
import type { Redis } from 'ioredis';
import { closeConnection, emitRunnerConnectionEvent, runnerDependentsOf, setRunnerEventSinks, type RemoteRunnerService, type RunnerSessionHubOptions } from '@propr/core';
import type { AgentRunnerDefinition, RunnerUpdatePayload } from '@propr/shared';
import { up as createRepositoryEvents } from '../../core/src/db/migrations/20261112160000_create_repository_events.js';
import { up as addRepositoryEventsNocaseIndex } from '../../core/src/db/migrations/20261113000000_add_repository_events_nocase_index.js';
import { up as allowPlanRepositoryEvents } from '../../core/src/db/migrations/20261205000000_allow_plan_repository_events.js';
import { up as allowRunnerRepositoryEvents } from '../../core/src/db/migrations/20261214000000_allow_runner_repository_events.js';
import { startRunnerSessions } from '../runnerSessionSetup.js';
import { admin, environment, openRunnerFixture, runnerKeys, START_TIME } from './runnerTestHelpers.js';

after(async () => closeConnection());

let database: Knex;
let service: RemoteRunnerService;
let published: RunnerUpdatePayload[];
let restoreSinks: () => void;
let sessions: { close(): Promise<void> } | undefined;

/** Enough of ioredis for the session setup: nothing here is published or subscribed for real. */
function stubRedis(): Redis {
  const client = {
    duplicate: () => stubRedis(),
    on: () => client,
    subscribe: async () => 1,
    publish: async () => 0,
    disconnect: () => undefined,
  };
  return client as unknown as Redis;
}

/** The hub's connection callbacks, as `startRunnerSessions` wires them. */
function hubCallbacks(): Pick<RunnerSessionHubOptions, 'onConnected' | 'onDisconnected'> {
  const started = startRunnerSessions({ server: createServer(), database, redis: stubRedis(), environment });
  sessions = started;
  return (started.hub as unknown as { options: RunnerSessionHubOptions }).options;
}

async function journalled(): Promise<Array<{ repository: string; domain: string; type: string; entity_id: string }>> {
  return database('repository_events').select('repository', 'domain', 'type', 'entity_id').orderBy('seq', 'asc');
}

/**
 * The announcements are fire and forget: wait until `done` holds. Generous,
 * because a journalled event first reads the agents using the runner from
 * the instance configuration, which is slow when test files run side by side.
 */
async function until(done: () => Promise<boolean> | boolean): Promise<void> {
  for (let attempt = 0; attempt < 1000 && !(await done()); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
}

beforeEach(async () => {
  ({ database, service } = await openRunnerFixture(() => START_TIME));
  await createRepositoryEvents(database);
  await addRepositoryEventsNocaseIndex(database);
  await allowPlanRepositoryEvents(database);
  await allowRunnerRepositoryEvents(database);
  published = [];
  restoreSinks = setRunnerEventSinks({ database, publish: async payload => { published.push(payload); } });
});

afterEach(async () => {
  await sessions?.close();
  sessions = undefined;
  restoreSinks();
  await database.destroy();
});

test('a provider machine connecting and disconnecting writes no runner journal event', async () => {
  const { enrolment } = await service.provisionRunner({ id: 'cloud-m1', name: 'cloud-m1', kind: 'ephemeral', providerPlugin: 'fly-machines', labels: ['provisioned'] });
  await service.enrol({ token: enrolment.token, publicKey: runnerKeys().publicKey, ephemeral: true });
  const { onConnected, onDisconnected } = hubCallbacks();

  await onConnected!('cloud-m1');
  await onDisconnected!('cloud-m1');
  await until(() => published.length === 2);
  // A journal append would run beside the socket update; give one a chance to land.
  await new Promise(resolve => setTimeout(resolve, 50));

  assert.deepEqual(await journalled(), [], 'no runner.connected / runner.disconnected for a machine no agent names');
  assert.deepEqual(published.map(update => [update.runnerId, update.change]), [['cloud-m1', 'connected'], ['cloud-m1', 'disconnected']],
    'the Runners page still hears about it');
});

test('a runner operators added still journals its connection events', async () => {
  const { enrolment } = await service.createRunner(admin, { name: 'Build box', id: 'build-box' });
  await service.enrol({ token: enrolment.token, publicKey: runnerKeys().publicKey });
  const { onConnected, onDisconnected } = hubCallbacks();

  await onConnected!('build-box');
  await onDisconnected!('build-box');
  await until(async () => published.length === 2 && (await journalled()).length === 2);

  // The two announcements run side by side, so either may be journalled first.
  assert.deepEqual((await journalled()).sort((a, b) => a.type.localeCompare(b.type)), [
    { repository: '_instance/runners', domain: 'runner', type: 'connected', entity_id: 'build-box' },
    { repository: '_instance/runners', domain: 'runner', type: 'disconnected', entity_id: 'build-box' },
  ]);
});

test('connection events name every affected alias once and never borrow a colliding definition', async () => {
  const restore = setRunnerEventSinks({
    database, publish: async payload => { published.push(payload); },
    readDefinitions: async (): Promise<AgentRunnerDefinition[]> => [
      { id: 'gpu', enabled: true, kind: 'remote', settings: { PROPR_REMOTE_RUNNER_ID: 'mac-1' } },
      { id: 'gpu-alt', enabled: true, kind: 'ephemeral', settings: { PROPR_REMOTE_RUNNER_ID: 'mac-1' } },
      { id: 'mac-1', enabled: true, kind: 'remote', settings: { PROPR_REMOTE_RUNNER_ID: 'other' } },
      { id: 'local', enabled: true, kind: 'docker', settings: { PROPR_REMOTE_RUNNER_ID: 'mac-1' } },
      { id: 'direct', enabled: true, kind: 'remote', settings: {} },
    ],
    readDependents: async () => runnerDependentsOf([
      { alias: 'claude', enabled: true, runtime: ['gpu', 'gpu-alt'] },
      { alias: 'codex', enabled: true, runtime: 'gpu-alt' },
      { alias: 'off', enabled: false, runtime: 'gpu' },
      { alias: 'other', enabled: true, runtime: ['mac-1', 'local'] },
      { alias: 'explicit', enabled: true, runtime: ['direct', 'raw'] },
    ], {}),
  });
  try {
    await emitRunnerConnectionEvent('connected', { id: 'mac-1' });
    await emitRunnerConnectionEvent('disconnected', { id: 'mac-1' });
    await emitRunnerConnectionEvent('connected', { id: 'gpu' });
    await emitRunnerConnectionEvent('connected', { id: 'direct' });
    await emitRunnerConnectionEvent('connected', { id: 'raw' });
    await emitRunnerConnectionEvent('connected', { id: 'mac-1', providerPlugin: 'test-provider' });
    const rows: Array<{ entity_id: string; type: string; payload: string }> = await database('repository_events')
      .select('entity_id', 'type', 'payload').orderBy('seq', 'asc');
    assert.deepEqual(rows.map(row => [row.entity_id, row.type, JSON.parse(row.payload).usedBy]), [
      ['mac-1', 'connected', ['claude', 'codex']], ['mac-1', 'disconnected', ['claude', 'codex']],
      ['gpu', 'connected', []], ['direct', 'connected', ['explicit']], ['raw', 'connected', ['explicit']],
    ]);
    assert.deepEqual(published.map(frame => frame.runnerId), ['mac-1', 'mac-1', 'gpu', 'direct', 'raw', 'mac-1']);
  } finally { restore(); }
});
