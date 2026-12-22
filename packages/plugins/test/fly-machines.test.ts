import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PluginDeliveryError, parsePluginManifest, pluginTokenProblem, parsePluginRunnerListResult, parsePluginRunnerProvisionResult, type PluginJsonValue, type PluginManifest } from '@propr/shared';
import {
  TEST_BOOTSTRAP_CODE, TEST_ENROLMENT_TOKEN, TEST_INSTANCE_ID, TEST_INSTANCE_URL, createTestPluginContext,
  testRunnerDestroyInput, testRunnerListInput, testRunnerProvisionInput, testRunnerStatusInput,
} from '../testing/index.js';
import * as handlers from '../fly-machines/handlers.js';

const parsed = parsePluginManifest(JSON.parse(readFileSync(new URL('../fly-machines/manifest.json', import.meta.url), 'utf8')));
if (!parsed.ok) throw new Error(parsed.errors.join('\n'));
const manifest: PluginManifest = parsed.manifest;
const provider = manifest.contributes.runnerProviders[0];
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../fly-machines/fixtures/${name}.json`, import.meta.url), 'utf8')) as PluginJsonValue;

const MACHINES = 'https://api.machines.dev/v1/apps/propr-runners/machines';
const IMAGE = `registry.example.com/propr/agent@sha256:${'0'.repeat(64)}`;
const SETTINGS = { app: 'propr-runners', region: 'fra', image: IMAGE, cpuKind: 'shared', cpus: 2, memoryMb: 4096 };
const PROVISIONING_ID = 'prv-00000000-0000-4000-8000-000000000001';

const kit = () => createTestPluginContext({
  pluginId: manifest.id, grantedPermissions: manifest.permissions, outboundHosts: manifest.outboundHosts,
  connections: manifest.connections.map(c => c.name), secretInputs: [TEST_ENROLMENT_TOKEN, TEST_INSTANCE_URL, TEST_BOOTSTRAP_CODE],
});
const provisionInput = (overrides = {}) => testRunnerProvisionInput({ provider: provider.id, mode: 'ephemeral', settings: SETTINGS, ...overrides });

test('the manifest declares an ephemeral provider over the Machines API host only, priced by its guest and region', () => {
  assert.equal(provider.mode, 'ephemeral');
  assert.deepEqual(manifest.outboundHosts, ['api.machines.dev']);
  assert.deepEqual(manifest.permissions, ['runners.provision']);
  assert.deepEqual(manifest.connections.map(c => [c.type, c.name]), [['token', 'api-token']]);
  assert.equal(provider.handlers.price, 'price');
  assert.deepEqual(provider.machine, { size: ['cpuKind', 'cpus', 'memoryMb'], region: 'region' });
  for (const name of Object.values(provider.handlers)) assert.equal(typeof (handlers as Record<string, unknown>)[name], 'function', name);
});

test('price is Fly\'s published list price of the guest in its region, without calling Fly', async () => {
  const { ctx, requests } = kit();
  const price = (size: string, region?: string) => handlers.price({ kind: 'runner_price', provider: provider.id, size, ...(region ? { region } : {}) }, ctx);
  // shared-cpu-2x ($4.39 a month, 512 MB included) + 3.5 GB at $6.00, times Frankfurt's 1.154, over 730 hours.
  assert.deepEqual(await price('shared:2:4096', 'fra'), { perHourUsd: 0.040137 });
  // performance-1x in Ashburn: $33.00 a month, 2 GB included.
  assert.deepEqual(await price('performance:1:2048', 'iad'), { perHourUsd: 0.045205 });
  // Memory below the preset's included amount is not discounted.
  assert.deepEqual(await price('performance:2:1024', 'iad'), { perHourUsd: Math.round(66 / 730 * 1e6) / 1e6 });
  assert.equal(await price('shared:2:4096'), null, 'no region: Fly picks one, so the price is unknown');
  assert.equal(await price('shared:2:4096', 'xyz'), null, 'a region the table does not list');
  assert.equal(await price('shared:3:4096', 'fra'), null, 'no shared-cpu-3x preset');
  assert.equal(await price('gpu:1:4096', 'fra'), null);
  assert.equal(await price('cx32', 'fra'), null);
  assert.deepEqual(requests, []);
});

test('provision starts the agent image as a one-off, private Machine with the join environment and tagged metadata', async () => {
  const { ctx, requests, logs, state, respond } = kit();
  respond(MACHINES, { json: fixture('machine-created') });
  const result = await handlers.provision(provisionInput(), ctx);
  assert.deepEqual(parsePluginRunnerProvisionResult(result), { machineId: '3d8d9ea7f19248', state: 'starting' });
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.url, MACHINES);
  assert.equal(request.init.method, 'POST');
  assert.equal(request.connection, 'api-token');
  const body = request.init.json as { name: string; region: string; config: Record<string, PluginJsonValue> };
  assert.equal(body.name, `propr-${PROVISIONING_ID}`);
  assert.equal(body.region, 'fra');
  const { config } = body;
  assert.equal(config.image, IMAGE);
  assert.deepEqual(config.env, { PROPR_RUNNER_URL: TEST_INSTANCE_URL, PROPR_RUNNER_TOKEN: TEST_ENROLMENT_TOKEN, PROPR_RUNNER_EPHEMERAL: '1' });
  assert.deepEqual(config.metadata, { 'propr-instance': TEST_INSTANCE_ID, 'propr-provisioning-id': PROVISIONING_ID, 'propr-runner': 'cloud', 'propr-plugin': 'fly-machines' });
  assert.deepEqual(config.restart, { policy: 'no' });
  assert.equal(config.auto_destroy, true);
  assert.deepEqual(config.guest, { cpu_kind: 'shared', cpus: 2, memory_mb: 4096 });
  assert.deepEqual(config.processes, [{ name: 'runner', user: 'root' }]);
  // Nothing public, nothing written to the guest's disk: no services, no files, no mounts.
  for (const key of ['services', 'files', 'mounts', 'checks']) assert.equal(config[key], undefined, key);
  // The token goes only to the Machine's environment: not to metadata, state or logs.
  assert.ok(!JSON.stringify(config.metadata).includes(TEST_ENROLMENT_TOKEN));
  assert.equal(state.size, 0);
  assert.doesNotMatch(JSON.stringify(logs), /fake-enrolment-token/);
});

test('a retried provision returns the Machine an earlier attempt started instead of starting another', async () => {
  const { ctx, requests, respond } = kit();
  respond(`${MACHINES}?`, { json: fixture('machines-list') });
  const result = await handlers.provision(provisionInput({ attempt: 2 }), ctx);
  assert.deepEqual(result, { machineId: '3d8d9ea7f19248', state: 'starting' });
  assert.deepEqual(requests.map(r => r.init.method ?? 'GET'), ['GET']);
  assert.equal(requests[0].url, `${MACHINES}?metadata.propr-plugin=fly-machines&metadata.propr-provisioning-id=${PROVISIONING_ID}`);
});

test('a name conflict on the first attempt adopts the existing Machine', async () => {
  const { ctx, respond } = kit();
  respond(MACHINES, (_url, init) => (init.method === 'POST' ? { status: 409, json: { error: 'machine name already taken' } } : { json: fixture('machines-list') }));
  assert.deepEqual(await handlers.provision(provisionInput(), ctx), { machineId: '3d8d9ea7f19248', state: 'starting' });
});

test('provision refuses host mode, missing settings and an environment without the ephemeral flag, before calling Fly', async () => {
  const { ctx, requests } = kit();
  await assert.rejects(handlers.provision(provisionInput({ mode: 'host' }), ctx), (e: unknown) => e instanceof PluginDeliveryError && e.permanent);
  await assert.rejects(handlers.provision(provisionInput({ settings: { image: IMAGE } }), ctx), /Fly app/);
  await assert.rejects(handlers.provision(provisionInput({ settings: { ...SETTINGS, image: 'agent:latest; rm' } }), ctx), /Agent image/);
  await assert.rejects(handlers.provision(provisionInput({ settings: { ...SETTINGS, memoryMb: 1000 } }), ctx), /multiple of 256/);
  await assert.rejects(handlers.provision(provisionInput({ environment: { PROPR_RUNNER_URL: TEST_INSTANCE_URL, PROPR_RUNNER_TOKEN: TEST_ENROLMENT_TOKEN } }), ctx), /ephemeral/);
  assert.deepEqual(requests, []);
});

test('status names the exit code of a Machine whose process exited, so a broken image is visible', async () => {
  const { ctx, respond } = kit();
  const machine = (fixture('machines-list') as Record<string, PluginJsonValue>[])[1];
  respond(`${MACHINES}/e7843d1a2b3c4d`, { json: { ...machine, events: [
    { type: 'start', status: 'started', timestamp: 1 },
    { type: 'exit', status: 'stopped', timestamp: 3, request: { exit_event: { exit_code: 64, oom_killed: false } } },
    { type: 'exit', status: 'stopped', timestamp: 2, request: { exit_event: { exit_code: 1 } } },
  ] } });
  assert.deepEqual(await handlers.status(testRunnerStatusInput({ machineId: 'e7843d1a2b3c4d', provisioningId: 'prv-00000000-0000-4000-8000-000000000002', settings: SETTINGS }), ctx),
    { state: 'failed', detail: 'Fly Machine stopped (its process exited with code 64)' });
});

test('status maps the Machine state; another provisioning\'s Machine or a missing one is gone', async () => {
  const { ctx, respond } = kit();
  const machines = fixture('machines-list') as PluginJsonValue[];
  respond(`${MACHINES}/3d8d9ea7f19248`, { json: machines[0] });
  respond(`${MACHINES}/e7843d1a2b3c4d`, { json: machines[1] });
  respond(`${MACHINES}/1781973f2e4d89`, { json: machines[2] });
  respond(`${MACHINES}/aaaa`, { status: 404, json: { error: 'machine not found' } });
  assert.deepEqual(await handlers.status(testRunnerStatusInput({ machineId: '3d8d9ea7f19248', settings: SETTINGS }), ctx), { state: 'running', detail: 'Fly Machine started' });
  assert.deepEqual(await handlers.status(testRunnerStatusInput({ machineId: 'e7843d1a2b3c4d', provisioningId: 'prv-00000000-0000-4000-8000-000000000002', settings: SETTINGS }), ctx), { state: 'failed', detail: 'Fly Machine stopped' });
  assert.deepEqual(await handlers.status(testRunnerStatusInput({ machineId: '1781973f2e4d89', settings: SETTINGS }), ctx), { state: 'gone' });
  assert.deepEqual(await handlers.status(testRunnerStatusInput({ machineId: 'aaaa', settings: SETTINGS }), ctx), { state: 'gone' });
});

test('destroy force-destroys only its own Machine, succeeds when it is gone and finds it by metadata without a machine id', async () => {
  const { ctx, requests, respond } = kit();
  const machines = fixture('machines-list') as PluginJsonValue[];
  respond(`${MACHINES}/3d8d9ea7f19248`, (_url, init) => (init.method === 'DELETE' ? { json: { ok: true } } : { json: machines[0] }));
  respond(`${MACHINES}/1781973f2e4d89`, { json: machines[2] });
  respond(`${MACHINES}/aaaa`, { status: 404, json: { error: 'machine not found' } });
  respond(`${MACHINES}?`, { json: fixture('machines-list') });
  await handlers.destroy(testRunnerDestroyInput({ machineId: '3d8d9ea7f19248', settings: SETTINGS }), ctx);
  await handlers.destroy(testRunnerDestroyInput({ machineId: 'aaaa', settings: SETTINGS }), ctx);
  await handlers.destroy(testRunnerDestroyInput({ machineId: '1781973f2e4d89', settings: SETTINGS }), ctx);
  await handlers.destroy(testRunnerDestroyInput({ machineId: null, settings: SETTINGS }), ctx);
  assert.deepEqual(requests.filter(r => r.init.method === 'DELETE').map(r => r.url), [`${MACHINES}/3d8d9ea7f19248?force=true`, `${MACHINES}/3d8d9ea7f19248?force=true`]);
});

test('list filters by this plugin and instance, and returns only those Machines with their tags', async () => {
  const { ctx, requests, respond } = kit();
  respond(`${MACHINES}?`, { json: fixture('machines-list') });
  const machines = parsePluginRunnerListResult(await handlers.list(testRunnerListInput({ settings: SETTINGS }), ctx));
  assert.equal(requests[0].url, `${MACHINES}?metadata.propr-plugin=fly-machines&metadata.propr-instance=${TEST_INSTANCE_ID}`);
  assert.deepEqual(machines?.map(m => [m.machineId, m.state, m.tags['propr-instance'], m.tags['propr-provisioning-id']]), [
    ['3d8d9ea7f19248', 'running', TEST_INSTANCE_ID, PROVISIONING_ID],
    ['e7843d1a2b3c4d', 'failed', TEST_INSTANCE_ID, 'prv-00000000-0000-4000-8000-000000000002'],
  ]);
  assert.ok(requests.every(r => new URL(r.url).hostname === 'api.machines.dev'));
});

test('a refused token is a permanent failure; an outage is retried', async () => {
  const { ctx, respond } = kit();
  respond(MACHINES, { status: 401, json: { error: 'unauthorized' } });
  await assert.rejects(handlers.provision(provisionInput(), ctx), (e: unknown) => e instanceof PluginDeliveryError && e.permanent
    && /HTTP 401 \(Fly\.io did not accept the saved deploy token: it is incomplete, expired or revoked\. Replace it under Plugins > Fly Machines > Connect\)/.test(e.message));
  respond(MACHINES, { status: 403, json: {} });
  await assert.rejects(handlers.provision(provisionInput(), ctx), (e: unknown) => e instanceof PluginDeliveryError && e.permanent
    && /HTTP 403 \(the saved deploy token has no access to the runner app: it was revoked or belongs to another app\./.test(e.message));
  respond(MACHINES, { status: 503, body: 'unavailable' });
  await assert.rejects(handlers.provision(provisionInput(), ctx), (e: unknown) => e instanceof PluginDeliveryError && !e.permanent);
});

test('the deploy token is pasted as printed, FlyV1 scheme included, and sent as the whole Authorization header', () => {
  const token = manifest.connections.find(c => c.name === 'api-token');
  assert.ok(token && token.type === 'token');
  assert.equal(token.authorization, 'raw');
  assert.deepEqual(token.prefixes, ['FlyV1 ']);
  assert.equal(pluginTokenProblem(token, 'FlyV1 fm2_lJPE,fm2_lJPE'), null);
  assert.match(pluginTokenProblem(token, 'fm2_lJPE,fm2_lJPE') ?? '', /must start with "FlyV1 "/);
});

const checkInput = (apps: string[]) => ({
  kind: 'connection_check' as const, connection: 'api-token',
  runners: apps.map((app, index) => ({ runner: `fly-${index}`, provider: provider.id, settings: { ...SETTINGS, app } })),
});

test('the deploy token declares a connection check that lists this plugin\'s Machines in each runner\'s app', async () => {
  const [connection] = manifest.connections;
  assert.equal(connection.type === 'token' && connection.check, 'checkConnection');
  const { ctx, requests, respond } = kit();
  respond(`${MACHINES}?`, { json: [] });
  respond('https://api.machines.dev/v1/apps/second-app/machines?', { json: [] });
  // Duplicates and invalid app names are dropped; at most three apps are asked.
  const result = await handlers.checkConnection(checkInput(['propr-runners', 'propr-runners', 'Not An App', 'second-app']), ctx);
  assert.deepEqual(result, { status: 'verified', reason: 'The token can read the Machines of propr-runners, second-app.' });
  assert.deepEqual(requests.map(r => [r.init.method ?? 'GET', r.url, r.connection]), [
    ['GET', `${MACHINES}?metadata.propr-plugin=fly-machines`, 'api-token'],
    ['GET', 'https://api.machines.dev/v1/apps/second-app/machines?metadata.propr-plugin=fly-machines', 'api-token'],
  ]);
  const many = kit();
  many.respond('https://api.machines.dev/', { json: [] });
  await handlers.checkConnection(checkInput(['app-a1', 'app-b2', 'app-c3', 'app-d4']), many.ctx);
  assert.equal(many.requests.length, 3);
});

test('without a runner the deploy token is saved unverified, with no request: it belongs to an app no runner names yet', async () => {
  const { ctx, requests } = kit();
  const result = await handlers.checkConnection(checkInput([]), ctx);
  assert.equal(result.status, 'unverified');
  assert.match(result.status === 'unverified' ? result.reason : '', /no Fly Machine runner names its app yet\. It is checked when the first run starts a Machine/);
  assert.equal(requests.length, 0);
});

test('a refusal with two configured apps identifies the denied app without advising a token that cannot cover both', async () => {
  const { ctx, respond, requests } = kit();
  respond(`${MACHINES}?`, { json: [] });
  respond('https://api.machines.dev/v1/apps/previous-app/machines?', { status: 403, json: { error: 'private-provider-detail' } });
  const result = await handlers.checkConnection(checkInput(['propr-runners', 'previous-app']), ctx);
  assert.equal(result.status, 'refused');
  assert.match(result.reason ?? '', /the Fly app previous-app, .* or it was revoked \(HTTP 403\)\. One deploy token covers one Fly app\./);
  assert.match(result.reason ?? '', /Settings > Runners\. Keep access to old apps until their runner machines are cleaned up\./);
  assert.doesNotMatch(result.reason ?? '', /fly tokens create|private-provider-detail/);
  assert.deepEqual(requests.map(r => [r.init.method ?? 'GET', new URL(r.url).pathname]), [
    ['GET', '/v1/apps/propr-runners/machines'], ['GET', '/v1/apps/previous-app/machines'],
  ]);
});

test('the connection check refuses a token Fly rejects and leaves a missing app or an unreachable service unverified', async () => {
  const { ctx, respond } = kit();
  respond(`${MACHINES}?`, { status: 401, json: { error: 'unauthorized' } });
  assert.deepEqual(await handlers.checkConnection(checkInput(['propr-runners']), ctx), {
    status: 'refused',
    reason: 'Fly.io did not accept this token: it is incomplete, expired or revoked (HTTP 401). Create one with fly tokens create deploy -a propr-runners and paste it whole, FlyV1 included.',
  });
  respond(`${MACHINES}?`, { status: 403, json: {} });
  assert.deepEqual(await handlers.checkConnection(checkInput(['propr-runners']), ctx), {
    status: 'refused',
    reason: 'This token has no access to the Fly app propr-runners, the app the runner Machines run in. A deploy token works for one app only, so it is probably for another app, or it was revoked (HTTP 403). Create one with fly tokens create deploy -a propr-runners and paste it whole, FlyV1 included.',
  });
  respond(`${MACHINES}?`, { status: 404, json: { error: 'app not found' } });
  assert.deepEqual(await handlers.checkConnection(checkInput(['propr-runners']), ctx), {
    status: 'unverified', reason: 'Fly.io has no app propr-runners that this token can see: check the runner\'s Fly app',
  });
  const unreachable = kit();
  assert.deepEqual(await handlers.checkConnection(checkInput(['propr-runners']), unreachable.ctx), { status: 'unverified', reason: 'propr-runners: Fly Machines could not be reached: http_failed' });
});

test('destroy reports removal only when Fly observed absence of the exact owned Machine', async () => {
  const id = '3d8d9ea7f19248';
  const machine = (fixture('machines-list') as Record<string, PluginJsonValue>[])[0];
  const input = testRunnerDestroyInput({ machineId: id, settings: SETTINGS });
  const expected = { removedMachineId: id, provisioningId: input.provisioningId };
  const remove = async (json: PluginJsonValue, getStatus = 200, deleteStatus = 202, deleteJson: PluginJsonValue = null) => {
    const { ctx, respond } = kit();
    respond(`${MACHINES}/${id}`, (_url, init) => init.method === 'DELETE' ? { status: deleteStatus, json: deleteJson } : { status: getStatus, json });
    return handlers.destroy(input, ctx);
  };
  assert.equal(await remove(null, 404), undefined);
  assert.equal(await remove({ error: 'app not found' }, 404), undefined);
  assert.equal(await remove({ error: 'machine not found' }, 404), undefined, 'no verified app/ownership on this call');
  assert.deepEqual(await remove({ ...machine, state: 'destroyed' }), expected);
  assert.deepEqual(await remove(machine, 200, 404, { error: 'machine not found' }), expected);
  assert.equal(await remove(machine, 200, 404, { error: 'app not found' }), undefined);
  assert.equal(await remove(machine, 200, 404), undefined);
  assert.equal(await remove(machine), undefined, 'an accepted delete is not removal');
  assert.equal(await remove({ ...machine, state: 'destroying' }), undefined);
  assert.equal(await remove({ ...machine, state: 'destroyed', config: { metadata: {} } }), undefined);
  await assert.rejects(remove({ ...machine, state: 'destroyed', id: 'other' }), /invalid Machine record/);
  await assert.rejects(remove({}), /invalid Machine record/);
  await assert.rejects(remove(null, 403), /HTTP 403/);
});

test('an accepted delete gets one bounded exact readback, never another delete', async () => {
  const id = '3d8d9ea7f19248', url = `${MACHINES}/${id}`;
  const machine = (fixture('machines-list') as Record<string, PluginJsonValue>[])[0];
  const input = testRunnerDestroyInput({ machineId: id, settings: SETTINGS });
  const expected = { removedMachineId: id, provisioningId: input.provisioningId };
  for (const [reply, confirmed] of [
    [{ status: 404, json: { error: 'machine not found' } }, true], [{ json: { ...machine, state: 'destroyed' } }, true],
    [{ status: 404, json: { error: 'app not found' } }, false], [{ status: 404 }, false],
    [{ json: { ...machine, state: 'destroyed', config: {} } }, false],
    [{ json: { ...machine, state: 'destroyed', id: 'foreign' } }, false],
    [{ json: { ...machine, state: 'destroying' } }, false],
    [{ status: 403 }, false], [{ status: 503 }, false], [{ json: {} }, false],
  ] as const) {
    const { ctx, respond, requests } = kit();
    let deleted = false;
    respond(url, (_url, init) => {
      if (init.method === 'DELETE') { deleted = true; return { status: 202 }; }
      return deleted ? reply : { json: machine };
    });
    assert.deepEqual(await handlers.destroy(input, ctx), confirmed ? expected : undefined);
    assert.deepEqual(requests.map(r => [r.init.method ?? 'GET', r.url]), [
      ['GET', url], ['DELETE', url + '?force=true'], ['GET', url],
    ]);
  }
});

test('a stalled readback cannot make an accepted delete fail', { timeout: 5_000 }, async () => {
  const id = '3d8d9ea7f19248', url = `${MACHINES}/${id}`;
  const machine = (fixture('machines-list') as PluginJsonValue[])[0];
  const { ctx, respond } = kit();
  respond(url, { json: machine });
  let calls = 0;
  const receipt = await handlers.destroy(testRunnerDestroyInput({ machineId: id, settings: SETTINGS }), {
    ...ctx, http: connection => (request, init) => ++calls === 3 ? new Promise(() => {}) : ctx.http(connection)(request, init),
  });
  assert.equal(calls, 3);
  assert.equal(receipt, undefined);
});
