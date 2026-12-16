import { runPluginHandler } from '../src/plugins/pluginHandlerRunner.js';
import { up as refusalMigration } from '../src/db/migrations/20261217000000_bind_runner_provider_refusals.js';
import { currentPluginCredential, trackRunnerCredentialUse } from '../src/plugins/pluginCredentialGeneration.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_RUNNERS_CONFIG_KEY, type PluginView } from '@propr/shared';
import { loadPluginHandlers } from '../../plugins/src/index.js';
import { PluginError } from '../src/plugins/pluginStore.js';
import type { PluginHttpTransport, PluginHttpTransportRequest } from '../src/plugins/pluginHttp.js';
import type { PluginConnectionCheckOptions } from '../src/plugins/pluginConnectionCheck.js';
import { storedPluginRunners } from '../src/plugins/pluginConnectionCheck.js';
import { FIXTURE_ID, pluginHandlerFixture } from './helpers/pluginHandlerFixture.js';
import { up as machinesMigration } from '../src/db/migrations/20261213000000_create_runner_provider_machines.js';

/**
 * Saving a token whose connection declares a `check`: the official Hetzner
 * Cloud and Fly Machines plugins verify it with the service before it is
 * stored. A rejected token (401/403) is refused and not stored; an
 * unreachable service or a check that cannot tell stores it unverified; the
 * token never appears in what is returned, recorded or logged.
 */

const HETZNER_TOKEN = 'hetzner-check-sentinel-0123456789abcdefghijklmnop';
const FLY_TOKEN = 'FlyV1 fm2_flycheck-sentinel-0123456789abcdefghijklmnopqrstuvwxyz';
const OLD_TOKEN = 'hetzner-previous-sentinel-zyxwvutsrqponmlkjihgfedcba';

type Answer = { status: number; body?: unknown } | 'unreachable' | 'hang';

function scriptedTransport(answer: () => Answer) {
  const requests: PluginHttpTransportRequest[] = [];
  const transport: PluginHttpTransport = async request => {
    requests.push(request);
    const next = answer();
    if (next === 'unreachable') throw new Error('connect ECONNREFUSED');
    if (next === 'hang') return new Promise(() => {});
    return { status: next.status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(next.body ?? {})) };
  };
  return { transport, requests };
}

const lookup = async (host: string) => {
  if (host === 'api.hetzner.cloud' || host === 'api.machines.dev') return [{ address: '93.184.216.34', family: 4 }];
  throw new Error('ENOTFOUND');
};

async function providerFixture(t: TestContext, pluginId: 'hetzner-cloud' | 'fly-machines', answer: () => Answer) {
  const f = await pluginHandlerFixture(t, { pluginId, official: true, repositories: null, enabled: false });
  const http = scriptedTransport(answer);
  const check: PluginConnectionCheckOptions = {
    lookup, transport: http.transport, handlers: id => loadPluginHandlers(id, { includeDevelopment: false }),
  };
  return { ...f, http, check };
}

const tokenStatus = (view: PluginView) => view.connections.find(c => c.name === 'api-token')!;
const auditText = async (f: { database: import('knex').Knex }) => JSON.stringify(await f.database('plugin_audit').select());
const sealedRows = (f: { database: import('knex').Knex }, pluginId: string) => f.database('plugin_secrets').where({ plugin_id: pluginId, connection_name: 'api-token' }).select('set_at');

test('a Hetzner token the service accepts is stored and shows Verified, also after a reload', async t => {
  const f = await providerFixture(t, 'hetzner-cloud', () => ({ status: 200, body: { servers: [] } }));
  const view = await f.store.setConnection('1', 'hetzner-cloud', 'api-token', HETZNER_TOKEN, f.check);
  assert.equal(f.http.requests.length, 1);
  assert.equal(f.http.requests[0].url.href, 'https://api.hetzner.cloud/v1/servers?per_page=1');
  assert.equal(f.http.requests[0].method, 'GET');
  assert.equal(f.http.requests[0].headers.authorization, `Bearer ${HETZNER_TOKEN}`, 'the check sends the value being saved');
  const status = tokenStatus(view);
  assert.equal(status.state, 'connected');
  assert.equal(status.check?.status, 'verified');
  assert.match(status.check?.reason ?? '', /Read & Write access/);
  assert.equal(typeof status.check?.at, 'number');
  assert.equal(await f.store.connectionSecret('hetzner-cloud', 'api-token'), HETZNER_TOKEN);
  // Persisted with the audit event: a fresh read shows it too.
  assert.equal(tokenStatus(await f.store.get('1', 'hetzner-cloud')).check?.status, 'verified');
  assert.doesNotMatch(await auditText(f), /check-sentinel/);
});

test('a token the service rejects (401 or 403) is refused with the reason, and the stored token is kept', async t => {
  let answer: Answer = { status: 200 };
  const f = await providerFixture(t, 'hetzner-cloud', () => answer);
  await f.store.setConnection('1', 'hetzner-cloud', 'api-token', OLD_TOKEN, f.check);
  const before = await sealedRows(f, 'hetzner-cloud');

  answer = { status: 401, body: { error: { code: 'unauthorized', message: 'unable to authenticate' } } };
  await assert.rejects(f.store.setConnection('1', 'hetzner-cloud', 'api-token', HETZNER_TOKEN, f.check), (error: unknown) => {
    assert.ok(error instanceof PluginError);
    assert.equal(error.status, 400);
    assert.equal(error.message, 'The Hetzner Cloud API token was not saved. Any previously saved token was left unchanged. Hetzner Cloud refused the API token (HTTP 401, unauthorized). Create a Read & Write API token in the project (Security, API tokens) and paste it whole.');
    assert.doesNotMatch(error.message, /sentinel/);
    return true;
  });
  answer = { status: 403, body: { error: { code: 'forbidden' } } };
  await assert.rejects(f.store.setConnection('1', 'hetzner-cloud', 'api-token', HETZNER_TOKEN, f.check), /HTTP 403, forbidden/);
  assert.equal(await f.store.connectionSecret('hetzner-cloud', 'api-token'), OLD_TOKEN, 'the previous token stays');
  assert.deepEqual(await sealedRows(f, 'hetzner-cloud'), before);
  assert.equal(tokenStatus(await f.store.get('1', 'hetzner-cloud')).check?.status, 'verified', 'the previous token\'s check stays');
  assert.doesNotMatch(await auditText(f), /check-sentinel/);
});

test('a refused token cannot mask the check result by matching a protocol key or status', async t => {
  let status = 200;
  const f = await providerFixture(t, 'hetzner-cloud', () => ({ status }));
  await f.store.setConnection('1', 'hetzner-cloud', 'api-token', OLD_TOKEN, f.check);
  const before = await sealedRows(f, 'hetzner-cloud');

  for (const candidate of ['status', 'reason', 'refused', 'a', 'message']) {
    status = status === 401 ? 403 : 401;
    await assert.rejects(f.store.setConnection('1', 'hetzner-cloud', 'api-token', candidate, f.check), (error: unknown) => {
      assert.ok(error instanceof PluginError);
      assert.equal(error.status, 400);
      assert.match(error.message, /was not saved/);
      if (candidate === 'refused') assert.doesNotMatch(error.message, /refused/);
      return true;
    });
    assert.equal(await f.store.connectionSecret('hetzner-cloud', 'api-token'), OLD_TOKEN);
  }
  assert.equal(f.http.requests.length, 6);
  assert.deepEqual(await sealedRows(f, 'hetzner-cloud'), before);
});

test('an unreachable service, a server error or a check past its time limit stores the token unverified', async t => {
  let answer: Answer = 'unreachable';
  const f = await providerFixture(t, 'hetzner-cloud', () => answer);
  const unreachable = tokenStatus(await f.store.setConnection('1', 'hetzner-cloud', 'api-token', HETZNER_TOKEN, f.check));
  assert.equal(unreachable.state, 'connected');
  assert.equal(unreachable.check?.status, 'unverified');
  assert.match(unreachable.check?.reason ?? '', /Hetzner Cloud could not be reached/);
  assert.equal(await f.store.connectionSecret('hetzner-cloud', 'api-token'), HETZNER_TOKEN);

  answer = { status: 503, body: { error: { code: 'unavailable' } } };
  const failing = tokenStatus(await f.store.setConnection('1', 'hetzner-cloud', 'api-token', HETZNER_TOKEN, f.check));
  assert.deepEqual([failing.check?.status, failing.check?.reason], ['unverified', 'Hetzner Cloud answered HTTP 503 (unavailable)']);

  answer = 'hang';
  const started = Date.now();
  const slow = tokenStatus(await f.store.setConnection('1', 'hetzner-cloud', 'api-token', OLD_TOKEN, { ...f.check, timeoutMs: 150 }));
  assert.ok(Date.now() - started < 5_000);
  assert.deepEqual([slow.check?.status, slow.check?.reason], ['unverified', 'The check did not finish within 0.2 s']);
  assert.equal(await f.store.connectionSecret('hetzner-cloud', 'api-token'), OLD_TOKEN);
  assert.doesNotMatch(await auditText(f), /sentinel/);
});

test('the Fly deploy token is checked against each runner\'s app, and saved unverified while no runner names one', async t => {
  let answer: Answer = { status: 200, body: [] };
  const f = await providerFixture(t, 'fly-machines', () => answer);
  const none = tokenStatus(await f.store.setConnection('1', 'fly-machines', 'api-token', FLY_TOKEN, { ...f.check, runners: async () => [] }));
  assert.equal(none.check?.status, 'unverified');
  assert.match(none.check?.reason ?? '', /no Fly Machine runner names its app yet/);
  assert.equal(f.http.requests.length, 0, 'nothing to check against: no request');

  const runners = async (pluginId: string) => {
    assert.equal(pluginId, 'fly-machines');
    return [{ runner: 'fly', provider: 'machine', settings: { app: 'propr-runners', image: 'x' } }];
  };
  const verified = tokenStatus(await f.store.setConnection('1', 'fly-machines', 'api-token', FLY_TOKEN, { ...f.check, runners }));
  assert.equal(verified.check?.status, 'verified');
  assert.equal(f.http.requests[0].url.href, 'https://api.machines.dev/v1/apps/propr-runners/machines?metadata.propr-plugin=fly-machines');
  assert.equal(f.http.requests[0].method, 'GET');
  assert.equal(f.http.requests[0].headers.authorization, FLY_TOKEN, 'a raw token, as Fly expects');

  answer = { status: 401, body: { error: 'unauthorized' } };
  await assert.rejects(f.store.setConnection('1', 'fly-machines', 'api-token', `${FLY_TOKEN}x`, { ...f.check, runners }),
    /The Fly\.io deploy token was not saved\. Any previously saved token was left unchanged\. Fly\.io did not accept this token: it is incomplete, expired or revoked \(HTTP 401\)\. Create one with fly tokens create deploy -a propr-runners/);
  assert.equal(await f.store.connectionSecret('fly-machines', 'api-token'), FLY_TOKEN);
  assert.doesNotMatch(await auditText(f), /flycheck-sentinel|fm2_/);
});

test('the check reads the plugin\'s runners from the stored runner definitions', async t => {
  const f = await providerFixture(t, 'fly-machines', () => ({ status: 200, body: [] }));
  assert.deepEqual(await storedPluginRunners(f.database, 'fly-machines'), [], 'no runner definitions table: none');
  await f.database.schema.createTable('system_configs', c => { c.string('key').primary(); c.text('value'); });
  await f.database('system_configs').insert({
    key: AGENT_RUNNERS_CONFIG_KEY,
    value: JSON.stringify([
      { id: 'fly-cloud', kind: 'plugin', settings: { plugin: 'fly-machines', provider: 'machine', maxMachines: 2, 'provider.app': 'propr-runners', 'provider.image': 'img' } },
      { id: 'hetzner', kind: 'plugin', settings: { plugin: 'hetzner-cloud', provider: 'server', maxMachines: 1, 'provider.location': 'fsn1' } },
    ]),
  });
  assert.deepEqual(await storedPluginRunners(f.database, 'fly-machines'), [{ runner: 'fly-cloud', provider: 'machine', settings: { app: 'propr-runners', image: 'img' } }]);
  const view = await f.store.setConnection('1', 'fly-machines', 'api-token', FLY_TOKEN, f.check);
  assert.equal(tokenStatus(view).check?.status, 'verified');
  assert.equal(f.http.requests[0].url.pathname, '/v1/apps/propr-runners/machines');
});

test('no check runs for a non-administrator, a value refused anyway, a clear, or a connection without a check', async t => {
  const f = await providerFixture(t, 'hetzner-cloud', () => ({ status: 200 }));
  await f.database('instance_members').insert({ github_user_id: '2', role: 'member' });
  await assert.rejects(f.store.setConnection('2', 'hetzner-cloud', 'api-token', HETZNER_TOKEN, f.check), (error: unknown) => error instanceof PluginError && error.status === 403);
  await assert.rejects(f.store.setConnection('1', 'hetzner-cloud', 'api-token', 'two  spaces', f.check), (error: unknown) => error instanceof PluginError && error.status === 400);
  assert.equal(f.http.requests.length, 0);
  await f.store.setConnection('1', 'hetzner-cloud', 'api-token', HETZNER_TOKEN, f.check);
  const cleared = tokenStatus(await f.store.setConnection('1', 'hetzner-cloud', 'api-token', null, f.check));
  assert.deepEqual([cleared.state, cleared.check], ['not_connected', undefined]);
  assert.equal(f.http.requests.length, 1, 'clearing does not check');

  const plain = await pluginHandlerFixture(t, { enabled: false });
  const view = await plain.store.setConnection('1', FIXTURE_ID, 'api-token', HETZNER_TOKEN, f.check);
  assert.equal(tokenStatus(view).check, undefined, 'a connection without a check has no check state');
  assert.equal(f.http.requests.length, 1);
});

test('a stored provider token the service refused after it was saved shows on the plugin view, with the newest refusal only', async t => {
  const f = await providerFixture(t, 'fly-machines', () => ({ status: 200, body: [] }));
  // No runner names an app yet: the token is saved unverified, without a request.
  const view = await f.store.setConnection('1', 'fly-machines', 'api-token', FLY_TOKEN, { ...f.check, runners: async () => [] });
  const setAt = tokenStatus(view).setAt!;
  assert.equal(tokenStatus(view).refused, undefined);
  if (!await f.database.schema.hasTable('runner_provider_machines')) await machinesMigration(f.database);
  if (!await f.database.schema.hasColumn('runner_provider_machines', 'last_error_credential')) await refusalMigration(f.database);
  const generation = await currentPluginCredential(f.database, 'fly-machines', 'api-token');
  assert.ok(generation);
  const binding = JSON.stringify({ connection: 'api-token', generation });
  const machine = (id: string, runner: string, error: string | null, at: number | null, credential?: string) => ({
    provisioning_id: id, runner, plugin_id: 'fly-machines', provider_id: 'machine', mode: 'ephemeral', state: 'destroyed',
    last_error: error, last_error_at: at, last_error_credential: credential ?? null, requested_at: setAt - 60_000, updated_at: setAt,
  });
  await f.database('runner_provider_machines').insert([
    machine('prv-old', 'flym1', 'Fly Machines answered HTTP 403 (the old token)', setAt + 5, JSON.stringify({ connection: 'api-token', generation: 'a'.repeat(64) })),
    machine('prv-other', 'flym1', 'Fly Machines answered HTTP 422 (invalid_size)', setAt + 3),
    machine('prv-new', 'flym4', 'Fly Machines answered HTTP 403 (the saved deploy token has no access to the runner app)', setAt + 2, binding),
    machine('prv-older', 'flym4', 'Fly Machines answered HTTP 401 (incomplete)', setAt + 1, binding),
    machine('prv-ok', 'flym4', null, null),
  ]);
  assert.deepEqual(tokenStatus(await f.store.get('1', 'fly-machines')).refused, {
    reason: 'Fly Machines answered HTTP 403 (the saved deploy token has no access to the runner app)', at: setAt + 2, runner: 'flym4',
  });
  // A replaced token clears it: the refusals came before the new save.
  await new Promise(resolve => setTimeout(resolve, 10));
  const replaced = await f.store.setConnection('1', 'fly-machines', 'api-token', `${FLY_TOKEN}2`, { ...f.check, runners: async () => [] });
  assert.equal(tokenStatus(replaced).refused, undefined);
  assert.doesNotMatch(JSON.stringify(replaced), /flycheck-sentinel/);
});



test('a delayed official provider refusal is bound to the exact sealed row used by the guarded HTTP request', { timeout: 5000 }, async t => {
  const f = await providerFixture(t, 'hetzner-cloud', () => ({ status: 200 }));
  await f.store.setConnection('1', 'hetzner-cloud', 'api-token', OLD_TOKEN, f.check);
  await f.store.setEnabled('1', 'hetzner-cloud', true);
  const plugin = 'hetzner-cloud';
  const oldGeneration = await currentPluginCredential(f.database, plugin, 'api-token');
  const entered = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  const evidence = trackRunnerCredentialUse();
  const inFlight = runPluginHandler(plugin, f.manifest.contributes.runnerProviders[0].handlers.list, {
    kind: 'runner_list', provider: f.manifest.contributes.runnerProviders[0].id, instance: 'test-instance', settings: {},
  }, {
    ...f.options, lookup, observeCredential: evidence.observeCredential, onErrorCause: evidence.onErrorCause,
    transport: async request => {
      assert.equal(request.headers.authorization, `Bearer ${OLD_TOKEN}`);
      entered.resolve();
      await complete.promise;
      return { status: 403, headers: {}, body: Buffer.from('{"error":{"code":"forbidden"}}') };
    },
  });
  await entered.promise;
  try { await f.store.setConnection('1', plugin, 'api-token', HETZNER_TOKEN, f.check); }
  finally { complete.resolve(); }
  const run = await inFlight;
  assert.match(run.error ?? '', /HTTP 403/);
  assert.deepEqual(evidence.result().credentialRefusal, { connection: 'api-token', generation: oldGeneration });
  assert.notEqual(await currentPluginCredential(f.database, plugin, 'api-token'), oldGeneration);
  assert.doesNotMatch(JSON.stringify(run), /sentinel/);
});
