import { up as refusalMigration } from '../src/db/migrations/20261217000000_bind_runner_provider_refusals.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import knex, { type Knex } from 'knex';
import {
  PluginDeliveryError, parsePluginManifest, type AgentRunnerDefinition, type PluginHandlerInput, type PluginHandlerRun, type PluginManifest, type PluginManifestInput, type PluginRunnerProvider,
} from '@propr/shared';
import { createFakeRunnerProvider, createTestPluginContext, type FakeRunnerProvider } from '../../plugins/testing/index.js';
import { up as machinesMigration } from '../src/db/migrations/20261213000000_create_runner_provider_machines.js';
import { up as handoffsMigration } from '../src/db/migrations/20261213100000_create_runner_bootstrap_handoffs.js';
import { RunnerBootstrapHandoffs } from '../src/runners/runnerBootstrapHandoff.js';
import { RunnerProviderController } from '../src/runners/providers/runnerProviderController.js';
import { ProviderCallFailures, RunnerAvailability } from '../src/runners/providers/runnerProviderFailures.js';
import { DESTROY_FAILURE_NOTICE_AFTER, PROVIDER_FAILING_COOLDOWN_MS, PROVISION_MAX_ATTEMPTS, type EnrolledMachineRunner, type RunnerProviderCall } from '../src/runners/providers/runnerProviderTypes.js';
import type { ProviderMachine } from '../src/runners/providers/runnerProviderMachines.js';
import { providerRunnerRefusal, runnerProviderPriceSource, setRunnerProviderController, setRunnerProviderManifests } from '../src/runners/providers/runnerProviders.js';
import { setAgentRunnerDefinitions } from '../src/agents/runtime/runtimeSelection.js';
import { resolveAgentRunner, resolveAgentRunnerList } from '../src/agents/runtime/registry.js';

const INSTANCE_URL = 'https://propr.test.example';
const manifestInput = (mode: 'host' | 'ephemeral'): PluginManifestInput => ({
  manifestVersion: 1, id: 'acme-cloud', name: 'Acme Cloud', description: 'Runs ProPR runners on Acme Cloud.', version: '1.0.0',
  category: 'other', homepage: 'https://acme.example.com', icon: 'icon.svg', permissions: ['runners.provision'], outboundHosts: ['api.acme.example.com'],
  contributes: { runnerProviders: [{
    id: 'vm', name: 'Acme VM', mode,
    settings: { type: 'object', properties: { size: { type: 'string', label: 'Size', default: 'small' }, region: { type: 'string', label: 'Region' } }, required: [] },
    handlers: { provision: 'provision', status: 'status', destroy: 'destroy', list: 'list', price: 'price' },
    machine: { size: 'size', region: 'region' },
  }] },
});
const manifestOf = (mode: 'host' | 'ephemeral'): PluginManifest => {
  const parsed = parsePluginManifest(manifestInput(mode));
  if (!parsed.ok) throw new Error(parsed.errors.join('\n'));
  return parsed.manifest;
};
const definition = (settings: Record<string, string | number | boolean> = {}, id = 'cloud'): AgentRunnerDefinition => ({
  id, kind: 'plugin', enabled: true,
  settings: { plugin: 'acme-cloud', provider: 'vm', maxMachines: 2, runsPerMachine: 1, idleSeconds: 120, joinTimeoutSeconds: 300, 'provider.size': 'small', 'provider.region': 'eu', ...settings },
});

interface Harness {
  database: Knex; fake: FakeRunnerProvider; controller: RunnerProviderController; clock: { now: number };
  runners: Map<string, EnrolledMachineRunner>; tokens: string[]; retired: string[]; notices: ProviderMachine[];
  health: { usable: boolean; reason?: string; generation?: string; retiring?: boolean }; definitions: AgentRunnerDefinition[]; invocations: { handler: string; input: PluginHandlerInput; secrets: readonly string[] }[];
  join(provisioningId?: string): Promise<void>;
  restart(): RunnerProviderController;
}

async function invokeFake(fake: FakeRunnerProvider, handler: string, input: PluginHandlerInput, secrets: readonly string[] = []): Promise<PluginHandlerRun> {
  const kit = createTestPluginContext({ secretInputs: secrets });
  try {
    const result = await fake.handlers[handler as keyof FakeRunnerProvider['handlers']](input, kit.ctx);
    return { outcome: 'succeeded', timedOut: false, durationMs: 1, error: null, logs: kit.logs, ...(result === undefined ? {} : { result: result as never }) };
  } catch (error) {
    return { outcome: 'failed', timedOut: false, durationMs: 1, error: (error as Error).message, logs: kit.logs, ...((error as { permanent?: unknown }).permanent === true ? { permanent: true } : {}) };
  }
}

async function harness(t: TestContext, options: { mode?: 'host' | 'ephemeral'; definitions?: AgentRunnerDefinition[]; environment?: NodeJS.ProcessEnv; database?: Knex; fake?: FakeRunnerProvider; handoffs?: boolean } = {}): Promise<Harness> {
  const database = options.database ?? knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  if (!options.database) {
    await machinesMigration(database);
    await refusalMigration(database);
    if (options.handoffs) await handoffsMigration(database);
  }
  const handoffs = options.handoffs ? new RunnerBootstrapHandoffs({ database, now: () => clock.now }) : undefined;
  const fake = options.fake ?? createFakeRunnerProvider();
  const manifest = manifestOf(options.mode ?? 'host');
  setRunnerProviderManifests([manifest]);
  const clock = { now: Date.parse('2026-12-12T12:00:00Z') };
  const runners = new Map<string, EnrolledMachineRunner>();
  const tokens: string[] = []; const retired: string[] = []; const notices: ProviderMachine[] = [];
  const invocations: Harness['invocations'] = [];
  const health = { usable: true, generation: 'a'.repeat(64) } as { usable: boolean; reason?: string; generation?: string; retiring?: boolean };
  const definitions = options.definitions ?? [definition()];
  const build = () => new RunnerProviderController({
    database, now: () => clock.now, instanceId: 'test-instance', instanceUrl: INSTANCE_URL, environment: options.environment ?? {},
    definitions: () => definitions,
    manifest: async id => (id === manifest.id ? manifest : undefined),
    invoke: async (_plugin, handler, input, secrets = []): Promise<RunnerProviderCall> => {
      invocations.push({ handler, input, secrets });
      const generation = health.generation;
      const run = await invokeFake(fake, handler, input, secrets);
      if (run.outcome === 'failed' && /answered HTTP 40[13]/.test(run.error ?? '') && generation) {
        return { ...run, credentialRefusal: { connection: 'api-token', generation } };
      }
      return run;
    },
    pluginHealth: async () => ({ usable: health.usable, reason: health.reason, ...(health.retiring ? { retiring: true } : {}) }),
    credentialGeneration: async (_plugin, connection) => connection === 'api-token' ? health.generation ?? null : null,
    createMachineRunner: async ({ id }) => { runners.set(id, { state: 'pending', connected: false }); const token = `prre_${id}.${tokens.length}`; tokens.push(token); return { token }; },
    mintMachineRunnerToken: async id => { const token = `prre_${id}.${tokens.length}`; tokens.push(token); return { token }; },
    machineRunner: async id => runners.get(id) ?? { state: 'missing', connected: false },
    retireMachineRunner: async id => { retired.push(id); runners.delete(id); await handoffs?.revoke(id); },
    ...(handoffs ? { createBootstrapHandoff: async ({ runnerId, token, ttlMs }: { runnerId: string; token: string; ttlMs: number }) => ({ code: (await handoffs.create({ runnerId, token, ttlMs })).code }) } : {}),
    notifyDestroyFailure: async machine => { notices.push(machine); },
    listIntervalMs: 60 * 60_000,
  });
  const h: Harness = {
    database, fake, clock, runners, tokens, retired, notices, health, definitions, invocations, controller: build(),
    async join(provisioningId) {
      const machines = await h.controller.store.live();
      for (const machine of machines.filter(m => (!provisioningId || m.provisioningId === provisioningId) && m.runnerId)) runners.set(machine.runnerId!, { state: 'active', connected: true });
      await h.controller.tick();
    },
    restart() { h.controller = build(); return h.controller; },
  };
  if (!options.database) t.after(async () => { await h.controller.stop(); await database.destroy(); });
  return h;
}

const until = async (check: () => boolean | Promise<boolean>, what: string) => {
  for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.fail(`timed out waiting for ${what}`);
};

test('runs waiting on a provider runner start a machine with a one-time token; the run starts once its runner joins', async t => {
  const h = await harness(t);
  let resolved = false;
  const acquiring = h.controller.acquire('cloud', { pollMs: 10 }).then(value => { resolved = true; return value; });
  await until(() => h.fake.machines.size === 1, 'the machine to be provisioned');
  const [provision] = h.invocations.filter(i => i.handler === 'provision');
  assert.equal(provision.input.kind, 'runner_provision');
  const input = provision.input as Extract<PluginHandlerInput, { kind: 'runner_provision' }>;
  assert.equal(input.enrolmentToken, h.tokens[0]);
  assert.equal(input.instanceUrl, INSTANCE_URL);
  assert.deepEqual(input.settings, { size: 'small', region: 'eu' });
  assert.equal(input.environment.PROPR_RUNNER_TOKEN, h.tokens[0]);
  assert.deepEqual([...provision.secrets], [h.tokens[0], INSTANCE_URL], 'the token and URL are secret inputs of the call');
  assert.equal(input.tags['propr-instance'], 'test-instance');
  // Ready when the runner joins, not when provision returns.
  await h.controller.tick();
  assert.equal(resolved, false);
  assert.equal((await h.controller.store.live())[0].state, 'starting');
  h.clock.now += 30_000;
  await h.join();
  const acquired = await acquiring;
  assert.equal(acquired.machine.state, 'ready');
  assert.ok(acquired.waitedMs >= 30_000, 'the wait is reported');
  assert.equal(h.invocations.filter(i => i.handler === 'provision').length, 1);
});

test('with a bootstrap handoff, provision also gets a one-time code that redeems the token once, and the code is a secret input', async t => {
  const h = await harness(t, { handoffs: true });
  void h.controller.acquire('cloud', { pollMs: 10 }).catch(() => undefined);
  await until(() => h.fake.machines.size === 1, 'the machine to be provisioned');
  const [provision] = h.invocations.filter(i => i.handler === 'provision');
  const input = provision.input as Extract<PluginHandlerInput, { kind: 'runner_provision' }>;
  assert.equal(input.bootstrap?.url, `${INSTANCE_URL}/api/runners/bootstrap`);
  assert.match(input.bootstrap?.code ?? '', /^prbc_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual([...provision.secrets], [h.tokens[0], INSTANCE_URL, input.bootstrap!.code]);
  const handoffs = new RunnerBootstrapHandoffs({ database: h.database, now: () => h.clock.now });
  const rows = await h.database('runner_bootstrap_handoffs').select();
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes(h.tokens[0]) && !JSON.stringify(rows).includes(input.bootstrap!.code), 'neither the token nor the code is stored in the clear');
  assert.equal(await handoffs.redeem(input.bootstrap!.code), h.tokens[0]);
  assert.equal(await handoffs.redeem(input.bootstrap!.code), null, 'a code is redeemed once');
  await h.controller.stop();
});

test('a retried provision with the same provisioning id does not create a second machine', async t => {
  const h = await harness(t);
  h.fake.loseNextProvisionReply();
  // The first orphan pass cannot see it either, so the retry must find it.
  h.fake.failNext('list');
  const acquiring = h.controller.acquire('cloud', { pollMs: 10 });
  await until(async () => typeof (await h.controller.store.live())[0]?.lastError === 'string', 'the failed attempt');
  assert.equal(h.fake.machines.size, 1, 'the service created the machine; only the reply was lost');
  let [machine] = await h.controller.store.live();
  assert.equal(machine.state, 'provisioning');
  h.clock.now += 60_000;
  await h.controller.tick();
  [machine] = await h.controller.store.live();
  assert.equal(machine.state, 'starting', 'the retry adopted the machine list reports for the provisioning id');
  assert.equal(machine.machineId, [...h.fake.machines.keys()][0]);
  assert.equal(h.fake.machines.size, 1);
  assert.equal(h.invocations.filter(i => i.handler === 'provision').length, 1, 'provision was not called a second time');
  // A provider asked again with the same id returns the same machine (the contract the fake keeps).
  const again = await h.fake.handlers.provision({ ...(h.invocations[0].input as Extract<PluginHandlerInput, { kind: 'runner_provision' }>), attempt: 2 }, createTestPluginContext().ctx) as { machineId: string };
  assert.equal(again.machineId, machine.machineId);
  assert.equal(h.fake.machines.size, 1);
  await h.join();
  await acquiring;
});

test('a machine whose runner does not join in time is destroyed and its runner retired', async t => {
  const h = await harness(t);
  const controller = new AbortController();
  const acquiring = h.controller.acquire('cloud', { pollMs: 10, signal: controller.signal }).catch(error => error);
  await until(() => h.fake.machines.size === 1, 'the machine');
  const [machine] = await h.controller.store.live();
  controller.abort();
  await acquiring;
  h.clock.now += 301_000;
  await h.controller.tick();
  assert.equal(h.fake.machines.size, 0);
  const row = await h.controller.store.get(machine.provisioningId);
  assert.equal(row?.state, 'destroyed');
  assert.equal(row?.destroyReason, 'join_timeout');
  assert.equal(row?.slot, null, 'its slot is freed');
  assert.deepEqual(h.retired, [machine.runnerId]);
});

test('an idle host machine is destroyed after the idle time, keeping minWarm machines', async t => {
  const h = await harness(t, { definitions: [definition({ minWarm: 1, maxMachines: 3 })] });
  // minWarm starts one machine without any run waiting.
  await h.controller.tick();
  assert.equal(h.fake.machines.size, 1);
  await h.join();
  // Two runs at once: the second needs another machine.
  const first = await h.controller.acquire('cloud', { pollMs: 10 });
  const second = h.controller.acquire('cloud', { pollMs: 10 });
  await until(() => h.fake.machines.size === 2, 'a second machine');
  await h.join();
  const claimed = await second;
  await h.controller.release(first.claimId);
  await h.controller.release(claimed.claimId);
  h.clock.now += 60_000;
  await h.controller.tick();
  assert.equal(h.fake.machines.size, 2, 'not idle long enough yet');
  h.clock.now += 61_000;
  await h.controller.tick();
  assert.equal(h.fake.machines.size, 1, 'one idle machine destroyed, minWarm kept');
  const destroyed = (await h.controller.store.all()).filter(m => m.state === 'destroyed');
  assert.deepEqual(destroyed.map(m => m.destroyReason), ['idle']);
});

test('a disabled runner, or one whose plugin is disabled, keeps no machine warm', async t => {
  for (const turnOff of ['runner', 'plugin'] as const) {
    const h = await harness(t, { definitions: [definition({ minWarm: 1, maxMachines: 2 })] });
    await h.controller.tick();
    await h.join();
    assert.equal(h.fake.machines.size, 1, `${turnOff}: minWarm starts one machine`);
    if (turnOff === 'runner') h.definitions[0] = { ...h.definitions[0], enabled: false };
    else Object.assign(h.health, { usable: false, retiring: true, reason: 'plugin acme-cloud is disabled' });
    h.clock.now += 121_000;
    await h.controller.tick();
    await h.controller.tick();
    assert.equal(h.fake.machines.size, 0, `${turnOff}: the warm machine is destroyed once idle`);
    assert.deepEqual((await h.controller.store.all()).map(m => m.destroyReason), ['idle'], turnOff);
  }
});

test('machines that boot but whose runner never joins are not replaced without end: three join timeouts block the runner', async t => {
  // A machine that cannot reach the instance (wrong URL, firewall) runs until the join timeout; each one used to be
  // replaced while a run waited, a new billable machine every five minutes without limit.
  const h = await harness(t);
  h.fake.handlers.status = async () => ({ state: 'running' });
  let settled = false;
  const waiting = h.controller.acquire('cloud', { pollMs: 10, signal: AbortSignal.timeout(10_000) }).finally(() => { settled = true; });
  const rejected = assert.rejects(waiting, /3 machines in a row did not get their runner joined; the last: its runner did not join within 300 s/);
  for (let round = 0; round < 5 && !settled; round++) {
    await h.controller.tick();
    h.clock.now += 301_000;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  await rejected;
  const rows = await h.database('runner_provider_machines').select('state', 'destroy_reason');
  assert.equal(rows.length, PROVISION_MAX_ATTEMPTS, 'no machine after the third');
  assert.ok(rows.every(row => row.state === 'destroyed' && row.destroy_reason === 'join_timeout'));
  assert.equal(h.controller.availabilityOf('cloud').usable, false);
});

test('an ephemeral machine runs one run and is destroyed when it ends', async t => {
  const h = await harness(t, { mode: 'ephemeral' });
  const acquiring = h.controller.acquire('cloud', { pollMs: 10 });
  await until(() => h.fake.machines.size === 1, 'the machine');
  const machineEnvironment = [...h.fake.machines.values()][0].environment;
  assert.equal(machineEnvironment.PROPR_RUNNER_EPHEMERAL, '1');
  await h.join();
  const { claimId, machine } = await acquiring;
  // It is used once: another run gets its own machine.
  const another = h.controller.acquire('cloud', { pollMs: 10 });
  await until(() => h.fake.machines.size === 2, 'a second machine');
  await h.controller.release(claimId);
  assert.equal((await h.controller.store.get(machine.provisioningId))?.state, 'destroyed');
  assert.equal((await h.controller.store.get(machine.provisioningId))?.destroyReason, 'run_ended');
  await h.join();
  await h.controller.release((await another).claimId);
  assert.equal(h.fake.machines.size, 0);
});

test('ephemeral task teardown enriches only its original attempt with a matched provider receipt', async t => {
  const { PassThrough } = await import('node:stream');
  const { ProviderRunnerRuntime } = await import('../src/runners/providers/runnerProviderRuntime.js');
  const { AgentRunSpecBuilder, agentRunNetwork } = await import('../src/agents/runtime/agentRunSpec.js');
  const { RemoteRunnerRuntime } = await import('../src/agents/runtime/remoteRunnerRuntime.js');
  const { remoteRunTimelineRecorder } = await import('../src/agents/runtime/remote/remoteRunTimeline.js');
  for (const receipt of ['matched', 'matched-after-cancellation', 'accepted', 'other-machine', 'other-provisioning'] as const) {
    await t.test(receipt, async sub => {
      const h = await harness(sub, { mode: 'ephemeral' });
      await h.database.schema.createTable('task_history', t => {
        t.increments('history_id'); t.string('task_id'); t.string('state'); t.string('timestamp'); t.text('reason'); t.text('metadata');
      });
      type Row = { history_id: number; task_id: string; state: string; timestamp: string; reason: string; metadata: string };
      const rows = () => h.database<Row>('task_history').where({ task_id: 'original-task' }).orderBy('history_id');
      const meta = (row: Row) => JSON.parse(row.metadata) as { remoteRunner?: { step?: string; status?: string; providerMachineRemovedAt?: string }; cancellationReason?: string };
      let before: Row[] = [];
      const destroy = h.fake.handlers.destroy;
      h.fake.handlers.destroy = async (input, ctx) => {
        assert.ok(input.kind === 'runner_destroy' && input.machineId);
        await until(async () => (await rows()).some(row => meta(row).remoteRunner?.status === 'completed'), 'machine-ready history');
        if (receipt === 'matched-after-cancellation') {
          const original = (await rows()).find(row => meta(row).remoteRunner?.status === 'completed')!;
          // A later matching-looking row must not receive the old attempt's receipt.
          await h.database<Row>('task_history').insert({ task_id: original.task_id, state: original.state,
            timestamp: original.timestamp, reason: 'Different attempt', metadata: original.metadata });
          // Closing the issue commits canonical cancellation while the provider serves DELETE.
          await h.database<Row>('task_history').insert({ task_id: original.task_id, state: 'cancelled', timestamp: new Date().toISOString(),
            reason: 'Issue closed by owner', metadata: JSON.stringify({ cancellationReason: 'cancelled_issue_closed' }) });
        }
        before = await rows();
        await destroy(input, ctx);
        if (receipt === 'accepted') return;
        return { removedMachineId: receipt === 'other-machine' ? 'other' : input.machineId,
          provisioningId: receipt === 'other-provisioning' ? 'other' : input.provisioningId };
      };
      const runtime = new ProviderRunnerRuntime(h.definitions[0], {
        controller: async () => h.controller, provider: () => undefined,
        timeline: remoteRunTimelineRecorder(undefined, async () => h.database),
        machineRuntime: () => ({
          kind: 'remote', capabilities: RemoteRunnerRuntime.capabilities,
          start: spec => ({ spec, stdout: new PassThrough().end(), stderr: new PassThrough().end(),
            wait: async () => ({ stdout: '', stderr: '', exitCode: 0, messageTimestamps: new Map<string, string>() }),
            stop: async () => {}, inspect: async () => ({ liveness: 'stopped', name: spec.name, diagnostics: [] }), isAlive: async () => false }),
        }),
      });
      const spec = new AgentRunSpecBuilder({ agentType: 'codex', image: 'agent:test', name: 'attempt-a', stdin: true,
        network: agentRunNetwork('bridge'), workspace: { hostPath: '/tmp/work', containerPath: '/work', readOnly: false },
      }).workspaceMount().command('codex', 'exec').build();
      const completed = runtime.start(spec, { taskId: 'original-task' }).wait();
      await until(() => h.fake.machines.size === 1, 'fake machine provision');
      await h.join();
      await completed;
      const after = await rows();
      if (receipt === 'matched-after-cancellation') {
        assert.equal(after.at(-1)?.reason, 'Issue closed by owner');
        assert.equal(meta(after.at(-1)!).cancellationReason, 'cancelled_issue_closed');
        assert.deepEqual(await h.database<Row>('task_history').where({ task_id: 'original-task' })
          .orderBy('timestamp', 'desc').orderBy('history_id', 'desc').first(), before.at(-1));
      }
      if (!receipt.startsWith('matched')) {
        assert.deepEqual(after, before, 'a successful destroy without a matching receipt does not prove removal');
        return;
      }
      const original = before.find(row => meta(row).remoteRunner?.step === 'machine' && meta(row).remoteRunner?.status === 'completed')!;
      const enriched = after.find(row => row.history_id === original.history_id)!;
      const observedAt = meta(enriched).remoteRunner?.providerMachineRemovedAt;
      assert.ok(observedAt && Number.isFinite(Date.parse(observedAt)), 'the original attempt carries the provider observation');
      assert.deepEqual(after, before.map(row => row === original ? { ...row, metadata: JSON.stringify({ ...meta(row),
        remoteRunner: { ...meta(row).remoteRunner, providerMachineRemovedAt: observedAt } }) } : row),
      'only the exact original row metadata can change; no new lifecycle row');
    });
  }
});

test('an ephemeral machine whose run stopped waiting before it joined is destroyed once idle', async t => {
  const h = await harness(t, { mode: 'ephemeral' });
  const aborts = new AbortController();
  const acquiring = h.controller.acquire('cloud', { pollMs: 10, signal: aborts.signal }).catch(error => error);
  await until(() => h.fake.machines.size === 1, 'the machine');
  // The run is stopped before the machine's runner joins: nobody will claim the machine.
  aborts.abort();
  await acquiring;
  await h.join();
  const [machine] = await h.controller.store.live();
  assert.equal(machine.state, 'ready');
  assert.equal(machine.runId, null);
  h.clock.now += 60_000;
  await h.controller.tick();
  assert.equal((await h.controller.store.get(machine.provisioningId))?.state, 'ready', 'not idle long enough yet');
  h.clock.now += 61_000;
  await h.controller.tick();
  const row = await h.controller.store.get(machine.provisioningId);
  assert.equal(row?.state, 'destroyed');
  assert.equal(row?.destroyReason, 'idle');
  assert.equal(row?.slot, null, 'its slots are freed');
  assert.equal(h.fake.machines.size, 0);
  assert.deepEqual(h.retired, [machine.runnerId]);
});

test('an unused ephemeral machine claimed after the idle check is not destroyed', async t => {
  const h = await harness(t, { mode: 'ephemeral' });
  const aborts = new AbortController();
  const acquiring = h.controller.acquire('cloud', { pollMs: 10, signal: aborts.signal }).catch(error => error);
  await until(() => h.fake.machines.size === 1, 'the machine');
  aborts.abort();
  await acquiring;
  await h.join();
  await h.controller.stop();
  h.clock.now += 121_000;
  const [stale] = await h.controller.store.live();
  // A run claims the machine between the idle check's reads and its destroy.
  const claimed = await h.controller.store.claim('cloud', 1, 5 * 60_000);
  assert.ok(claimed);
  const [target] = (await h.controller.targets()).targets;
  await (h.controller as unknown as { reconcileReady(machine: ProviderMachine, target: unknown): Promise<void> }).reconcileReady(stale, target);
  assert.equal(await h.controller.store.markIdleDestroying(stale.provisioningId, h.clock.now, 0), false, 'a used machine is never marked idle, even with its claim lapsed');
  assert.equal((await h.controller.store.get(stale.provisioningId))?.state, 'ready', 'the claimed machine is kept for its run');
  assert.equal(h.invocations.filter(i => i.handler === 'destroy').length, 0);
});

test('a ready machine whose runner disconnected and the service reports gone takes no runs and is replaced', async t => {
  const h = await harness(t);
  const first = await (async () => {
    const acquiring = h.controller.acquire('cloud', { pollMs: 10 });
    await until(() => h.fake.machines.size === 1, 'the machine');
    await h.join();
    return acquiring;
  })();
  await h.controller.release(first.claimId);
  const dead = first.machine;
  // The service lost the machine: its runner is still active but no longer connected.
  h.runners.set(dead.runnerId!, { state: 'active', connected: false });
  h.fake.setState(dead.machineId!, 'gone');
  h.fake.machines.delete(dead.machineId!);
  let resolved = false;
  const next = h.controller.acquire('cloud', { pollMs: 10 }).then(value => { resolved = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(resolved, false, 'the run is not placed on the disconnected machine');
  h.clock.now += 61_000;
  await h.controller.tick();
  const row = await h.controller.store.get(dead.provisioningId);
  assert.equal(row?.state, 'destroyed');
  assert.equal(row?.destroyReason, 'failed');
  assert.ok(h.retired.includes(dead.runnerId!));
  await until(async () => (await h.controller.store.live()).some(m => m.provisioningId !== dead.provisioningId), 'a replacement machine');
  await h.join();
  const placed = await next;
  assert.notEqual(placed.machine.provisioningId, dead.provisioningId, 'the waiting run gets the new machine');
});

test('a ready machine whose runner stays disconnected is skipped, replaced, and destroyed after the join timeout', async t => {
  const h = await harness(t);
  const acquiring = h.controller.acquire('cloud', { pollMs: 10 });
  await until(() => h.fake.machines.size === 1, 'the machine');
  await h.join();
  const first = await acquiring;
  await h.controller.release(first.claimId);
  const stuck = first.machine;
  // The service still reports it running, but its runner is gone.
  h.runners.set(stuck.runnerId!, { state: 'active', connected: false });
  await h.controller.tick();
  assert.equal((await h.controller.store.get(stuck.provisioningId))?.state, 'ready', 'within the grace period it is kept');
  assert.equal(await h.controller.store.claim('cloud', 1, 5 * 60_000, async () => false), null, 'claim skips a machine refused by accept');
  const next = h.controller.acquire('cloud', { pollMs: 10 });
  await until(() => h.fake.machines.size === 2, 'a replacement: the disconnected machine has no room');
  // Only the new machine joins; the stuck one stays disconnected.
  const replacement = (await h.controller.store.live()).find(m => m.provisioningId !== stuck.provisioningId)!;
  await h.join(replacement.provisioningId);
  const placed = await next;
  assert.notEqual(placed.machine.provisioningId, stuck.provisioningId);
  h.clock.now += 301_000;
  await h.controller.tick();
  const row = await h.controller.store.get(stuck.provisioningId);
  assert.equal(row?.state, 'destroyed');
  assert.equal(row?.destroyReason, 'failed');
  assert.equal((await h.controller.store.get(placed.machine.provisioningId))?.state, 'ready', 'the connected machine running a run is kept');
});

test('two runs waiting when one ephemeral machine joins: only one claims it, the other keeps waiting', async t => {
  const h = await harness(t, { mode: 'ephemeral', definitions: [definition({ maxMachines: 1 })] });
  const aborts = new AbortController();
  const settled: string[] = [];
  const waits = [0, 1].map(i => h.controller.acquire('cloud', { pollMs: 10, signal: aborts.signal }).then(value => { settled.push(`run-${i}`); return value; }, () => undefined));
  await until(() => h.fake.machines.size === 1, 'the machine');
  // The join wakes both waiters in the same tick.
  await h.join();
  await until(() => settled.length >= 1, 'a run to get the machine');
  for (let i = 0; i < 5; i++) { await h.controller.tick(); await new Promise(resolve => setTimeout(resolve, 15)); }
  assert.equal(settled.length, 1, 'the other run still waits (the runner is at its maximum)');
  const [machine] = (await h.controller.store.live()).filter(m => m.state === 'ready');
  assert.equal(Number((await h.database('runner_provider_claims').where({ provisioning_id: machine.provisioningId }).count({ count: '*' }).first())?.count), 1);
  assert.equal(h.fake.machines.size, 1, 'the machine is still up for the run that holds it');
  aborts.abort();
  const [first, second] = await Promise.all(waits);
  const held = first ?? second;
  assert.ok(held);
  assert.equal(held.machine.provisioningId, machine.provisioningId);
});

test('an idle host machine claimed after the idle check is not destroyed', async t => {
  const h = await harness(t);
  const acquired = h.controller.acquire('cloud', { pollMs: 10 });
  await until(() => h.fake.machines.size === 1, 'the machine');
  await h.join();
  await h.controller.release((await acquired).claimId);
  await h.controller.tick();
  await h.controller.stop();
  h.clock.now += 121_000;
  const [stale] = await h.controller.store.live();
  assert.equal(stale.state, 'ready');
  assert.ok(stale.idleSince !== null);
  // A run claims the machine between the idle check's reads and its destroy.
  const store = h.controller.store;
  const live = store.live.bind(store);
  let claimed: Awaited<ReturnType<typeof store.claim>> | undefined;
  let claiming = false;
  store.live = async runner => {
    if (runner && !claiming) { claiming = true; claimed = await store.claim('cloud', 1, 5 * 60_000); }
    return live(runner);
  };
  const [target] = (await h.controller.targets()).targets;
  await (h.controller as unknown as { reconcileReady(machine: ProviderMachine, target: unknown): Promise<void> }).reconcileReady(stale, target);
  store.live = live;
  assert.ok(claimed, 'the run got the machine');
  assert.equal((await store.get(stale.provisioningId))?.state, 'ready', 'the claimed machine is kept');
  assert.equal(h.fake.machines.size, 1);
  assert.equal(h.invocations.filter(i => i.handler === 'destroy').length, 0);
});

test('a second worker leaves a machine whose provision is in flight alone: no second token or provision', async t => {
  const h = await harness(t);
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  const provision = h.fake.handlers.provision;
  h.fake.handlers.provision = async (input, ctx) => { await gate; return provision(input, ctx); };
  const first = h.controller;
  const acquiring = first.acquire('cloud', { pollMs: 10 });
  await until(() => h.invocations.some(i => i.handler === 'provision'), 'the provision call');
  assert.equal(h.tokens.length, 1);
  // Another worker's passes run while the call is in flight.
  const second = h.restart();
  await second.tick();
  h.clock.now += 20_000;
  await second.tick();
  assert.equal(h.invocations.filter(i => i.handler === 'provision').length, 1, 'provision is not called again');
  assert.equal(h.tokens.length, 1, 'no second token replaces the one the machine boots with');
  open();
  await until(async () => (await second.store.live())[0]?.state === 'starting', 'the machine to be provisioned');
  const [machine] = await second.store.live();
  assert.equal(machine.provisionAttempts, 1);
  assert.equal(machine.nextAttemptAt, null, 'the attempt is released once provision returned');
  assert.equal(h.fake.machines.size, 1);
  await h.join();
  await acquiring;
  await first.stop();
});

test('a machine destroyed while its runner is created is not provisioned, and the runner is retired', async t => {
  const h = await harness(t);
  const create = h.controller.deps.createMachineRunner;
  let destroyed: ProviderMachine | undefined;
  (h.controller.deps as { createMachineRunner: typeof create }).createMachineRunner = async input => {
    (h.controller.deps as { createMachineRunner: typeof create }).createMachineRunner = create;
    // Another worker destroys the machine meanwhile (a removed runner definition, say).
    [destroyed] = await h.controller.store.live();
    await h.controller.store.transition(destroyed.provisioningId, ['provisioning'], { state: 'destroying', destroy_reason: 'runner_removed' });
    return create(input);
  };
  const aborts = new AbortController();
  const acquiring = h.controller.acquire('cloud', { pollMs: 10, signal: aborts.signal }).catch(() => undefined);
  await until(() => h.retired.length === 1, 'the runner to be retired');
  const provisioned = h.invocations.filter(i => i.handler === 'provision').map(i => (i.input as Extract<PluginHandlerInput, { kind: 'runner_provision' }>).provisioningId);
  assert.ok(!provisioned.includes(destroyed!.provisioningId), 'the destroyed machine is not provisioned');
  assert.equal((await h.controller.store.get(destroyed!.provisioningId))?.runnerId, null);
  aborts.abort();
  await acquiring;
});

test('the maximum per runner and the instance-wide maximum are never exceeded', async t => {
  const h = await harness(t, {
    definitions: [definition({ maxMachines: 2 }), definition({ maxMachines: 3 }, 'cloud-b')],
    environment: { PROPR_PROVIDER_MACHINES_MAX: '3' },
  });
  const aborts = new AbortController();
  const waits = [...Array(5)].map(() => h.controller.acquire('cloud', { pollMs: 10, signal: aborts.signal }).catch(() => undefined))
    .concat([...Array(5)].map(() => h.controller.acquire('cloud-b', { pollMs: 10, signal: aborts.signal }).catch(() => undefined)));
  await until(() => h.fake.machines.size === 3, 'three machines');
  for (let i = 0; i < 5; i++) await h.controller.tick();
  const live = await h.controller.store.live();
  assert.equal(live.length, 3, 'the instance-wide maximum');
  assert.ok(live.filter(m => m.runner === 'cloud').length <= 2, 'the runner maximum');
  assert.equal(h.fake.machines.size, 3);
  aborts.abort();
  await Promise.all(waits);
});

test('a periodic list destroys machines the instance no longer tracks and never touches others', async t => {
  const h = await harness(t);
  h.fake.addForeignMachine({ machineId: 'other-instance', tags: { 'propr-instance': 'another-instance', 'propr-provisioning-id': 'prv-x' } });
  h.fake.addForeignMachine({ machineId: 'untagged' });
  h.fake.addForeignMachine({ machineId: 'orphan', tags: { 'propr-instance': 'test-instance', 'propr-provisioning-id': 'prv-forgotten' } });
  const destroyed = await h.controller.reapOrphans();
  assert.equal(destroyed, 1);
  assert.deepEqual([...h.fake.machines.keys()].sort(), ['other-instance', 'untagged']);
  // A tracked machine is kept.
  await h.controller.store.reserve({ runner: 'cloud', pluginId: 'acme-cloud', providerId: 'vm', mode: 'host', settings: {}, maxMachines: 2, instanceMax: 10 });
  h.fake.addForeignMachine({ machineId: 'tracked', tags: { 'propr-instance': 'test-instance', 'propr-provisioning-id': (await h.controller.store.live())[0].provisioningId } });
  assert.equal(await h.controller.reapOrphans(), 0);
  assert.ok(h.fake.machines.has('tracked'));
});

test('a manifest outage blocks placement without retiring a claimed host; explicit removal still cleans up', async t => {
  const h = await harness(t, { definitions: [definition({ minWarm: 1, runsPerMachine: 2 })] });
  await h.controller.tick();
  await h.join();
  const { machine, claimId } = await h.controller.acquire('cloud');
  const { manifest } = h.controller.deps;
  h.controller.deps.manifest = async () => { throw new Error('catalog unavailable'); };
  await h.controller.tick();
  assert.equal(h.controller.availabilityOf('cloud').usable, false);
  await assert.rejects(h.controller.acquire('cloud'), /known provider/);
  assert.equal((await h.controller.store.get(machine.provisioningId))?.state, 'ready');
  assert.deepEqual(h.retired, []);
  await h.controller.renew(claimId);
  h.controller.deps.manifest = manifest;
  await h.controller.tick();
  const second = await h.controller.acquire('cloud', { signal: AbortSignal.timeout(1_000) });
  assert.equal(second.machine.provisioningId, machine.provisioningId);
  assert.equal((await h.controller.store.claimCounts([machine.provisioningId], 300_000)).get(machine.provisioningId), 2);
  h.definitions.length = 0;
  await h.controller.tick();
  assert.equal((await h.controller.store.get(machine.provisioningId))?.destroyReason, 'runner_removed');
  assert.equal(h.fake.machines.size, 0);
});

// Keep two independent machine services: an idempotent destroy on the wrong one
// succeeds without removing the original machine.
function replaceProvider(h: Harness, plugin = 'acme-cloud', provider = 'job') {
  const replacement = createFakeRunnerProvider({ machineIdPrefix: 'other-' });
  const origin = manifestOf('host');
  const vm = origin.contributes.runnerProviders[0];
  const next = { ...vm, id: provider, handlers: { ...vm.handlers, destroy: 'destroyReplacement' } };
  const manifest = { ...origin, id: plugin, contributes: { ...origin.contributes, runnerProviders: plugin === origin.id ? [vm, next] : [next] } };
  h.definitions[0] = definition({ plugin, provider, maxMachines: 1, 'provider.region': 'us' });
  const { invoke } = h.controller.deps;
  h.controller.deps.manifest = async id => id === plugin ? manifest : id === origin.id ? origin : undefined;
  h.controller.deps.invoke = (id, handler, input, secrets) => {
    if (id === plugin && 'provider' in input && input.provider === provider) {
      return invokeFake(replacement, handler === 'destroyReplacement' ? 'destroy' : handler, input, secrets);
    }
    return invoke(id, handler, input, secrets);
  };
  return replacement;
}

test('replacing a provider destroys an idle host on its original service with its saved settings', async t => {
  const h = await harness(t, { definitions: [definition({ minWarm: 1 })] });
  await h.controller.tick();
  await h.join();
  const [machine] = await h.controller.store.live();
  const next = replaceProvider(h);
  h.clock.now += 121_000;
  await h.controller.tick();
  assert.equal(h.fake.machines.size, 0);
  assert.deepEqual(h.fake.calls.find(c => c.role === 'destroy')?.input, {
    kind: 'runner_destroy', provider: 'vm', provisioningId: machine.provisioningId, machineId: machine.machineId,
    settings: { size: 'small', region: 'eu' }, attempt: 1,
  });
  assert.equal(next.calls.length, 0);
  assert.equal((await h.controller.store.get(machine.provisioningId))?.state, 'destroyed');
});

test('a different plugin with the same provider id cannot service a starting machine; a missing origin retries and holds both slots', async t => {
  const h = await harness(t, { definitions: [definition({ minWarm: 1 })] });
  await h.controller.tick();
  const [machine] = await h.controller.store.live();
  const next = replaceProvider(h, 'other-cloud', 'vm');
  const { manifest } = h.controller.deps;
  h.controller.deps.manifest = async id => id === 'acme-cloud' ? undefined : manifest(id);
  h.definitions[0].settings = { ...h.definitions[0].settings, minWarm: 1 };
  await h.controller.tick();
  const [pending] = await h.controller.store.live();
  assert.equal(pending.state, 'destroying');
  assert.match(pending.lastError!, /acme-cloud.*vm/);
  assert.deepEqual([pending.slot, pending.instanceSlot], [machine.slot, machine.instanceSlot]);
  assert.equal(next.calls.length, 0, 'no status, destroy or replacement while the only slot is occupied');
  assert.equal(h.fake.machines.size, 1);
  h.controller.deps.manifest = manifest;
  h.clock.now = pending.nextAttemptAt!;
  await h.controller.tick();
  assert.equal(h.fake.machines.size, 0);
  assert.equal((await h.controller.store.get(machine.provisioningId))?.state, 'destroyed');
  assert.deepEqual(next.calls.map(c => c.role), ['provision']);
});

test('a replaced host drains live claims but accepts no new ones, even before the next pass', async t => {
  const h = await harness(t, { definitions: [definition({ minWarm: 1, runsPerMachine: 2 })] });
  await h.controller.tick();
  await h.join();
  const first = await h.controller.acquire('cloud');
  const next = replaceProvider(h);
  h.definitions[0].settings = { ...h.definitions[0].settings, maxMachines: 2, runsPerMachine: 2 };
  const waiting = h.controller.acquire('cloud', { pollMs: 20, signal: AbortSignal.timeout(3_000) });
  await until(() => next.machines.size === 1 || !h.controller.waiting('cloud'), 'the replacement');
  assert.equal(next.machines.size, 1);
  assert.equal(h.fake.machines.size, 1);
  await h.join();
  const second = await waiting;
  assert.equal(second.machine.providerId, 'job');
  await h.controller.release(first.claimId);
  await h.controller.tick();
  assert.equal(h.fake.machines.size, 0);
  assert.equal(next.machines.size, 1);
});

test('a provider switch during a provision lease cannot lose the machine or retry it on the new service', async t => {
  const h = await harness(t, { definitions: [definition({ minWarm: 1, maxMachines: 1 })] });
  h.fake.loseNextProvisionReply();
  h.fake.failNext('list');
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  const provision = h.fake.handlers.provision;
  h.fake.handlers.provision = async (input, ctx) => { await gate; return provision(input, ctx); };
  const first = h.controller.tick();
  await until(() => h.invocations.some(i => i.handler === 'provision'), 'the in-flight call');
  const second = h.restart();
  const next = replaceProvider(h);
  const [machine] = await second.store.live();
  try {
    await second.tick();
    assert.equal((await second.store.get(machine.provisioningId))?.state, 'provisioning');
    assert.equal(h.fake.calls.some(c => c.role === 'destroy'), false);
  } finally { open(); await first; }
  assert.equal(h.fake.machines.size, 1);
  next.addForeignMachine({ machineId: 'unrelated', tags: { 'propr-instance': 'test-instance', 'propr-provisioning-id': machine.provisioningId } });
  await second.reapOrphans();
  assert.equal((await second.store.get(machine.provisioningId))?.machineId, null, 'a different service cannot supply its id');
  h.clock.now = (await second.store.get(machine.provisioningId))!.nextAttemptAt!;
  await second.tick();
  assert.equal(h.fake.machines.size, 0);
  assert.equal(next.machines.has('unrelated'), true);
  assert.equal(next.calls.some(c => c.role !== 'list'), false);
  assert.equal(h.tokens.length, 1);
  assert.equal((await second.store.get(machine.provisioningId))?.state, 'destroyed');
});

for (const outcome of ['success', 'lost reply'] as const) {
  test(`removing a runner while provision is in flight keeps both slots through cleanup (${outcome})`, async t => {
    const h = await harness(t, { definitions: [definition({ minWarm: 1, maxMachines: 1 })] });
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    if (outcome === 'lost reply') {
      h.fake.loseNextProvisionReply();
      h.fake.failNext('list'); // The original worker cannot recover the id on its last list.
    }
    const provision = h.fake.handlers.provision;
    h.fake.handlers.provision = async (input, ctx) => { await gate; return provision(input, ctx); };
    const first = h.controller.tick();
    await until(() => h.invocations.some(i => i.handler === 'provision'), 'the in-flight call');
    h.definitions.length = 0;
    const second = h.restart();
    const [machine] = await second.store.live();
    try {
      await second.tick();
      const pending = await second.store.get(machine.provisioningId);
      assert.equal(pending?.state, 'provisioning');
      assert.deepEqual([pending.slot, pending.instanceSlot, pending.nextAttemptAt], [0, 0, machine.nextAttemptAt]);
      assert.equal(h.fake.calls.some(c => c.role === 'destroy'), false);
      assert.deepEqual(h.retired, []);
    } finally { open(); await first; }

    const [machineId] = h.fake.machines.keys();
    assert.ok(machineId);
    const settled = await second.store.get(machine.provisioningId);
    assert.equal(settled?.machineId, outcome === 'success' ? machineId : null);
    if (settled?.nextAttemptAt) h.clock.now = settled.nextAttemptAt;
    h.fake.failNext('destroy');
    await second.tick();
    const [retry] = await second.store.live();
    assert.equal(retry.state, 'destroying');
    assert.equal(retry.destroyReason, 'runner_removed');
    assert.deepEqual([retry.slot, retry.instanceSlot], [0, 0]);
    assert.deepEqual(h.retired, []);
    assert.deepEqual(h.fake.calls.find(c => c.role === 'destroy')?.input, {
      kind: 'runner_destroy', provider: 'vm', provisioningId: machine.provisioningId,
      machineId: settled!.machineId, settings: { size: 'small', region: 'eu' }, attempt: 1,
    });
    h.clock.now = retry.nextAttemptAt!;
    await h.restart().tick();
    assert.equal(h.fake.machines.size, 0);
    assert.equal(h.tokens.length, 1);
    assert.deepEqual(h.retired, [machine.runnerId]);
    const done = await h.controller.store.get(machine.provisioningId);
    assert.deepEqual([done?.state, done?.slot, done?.instanceSlot], ['destroyed', null, null]);
  });
}

test('a stale destroy cannot beat a new provision lease, but removal cleans up after a lost worker', async t => {
  const h = await harness(t, { definitions: [] });
  const machine = await h.controller.store.reserve({
    runner: 'cloud', pluginId: 'acme-cloud', providerId: 'vm', mode: 'host', settings: {}, maxMachines: 1, instanceMax: 1,
  });
  assert.ok(machine);
  const deadline = h.clock.now + 120_000;
  assert.ok(await h.controller.store.takeProvisionAttempt(machine, deadline));
  // Each decision was made from the same pre-lease snapshot on another worker.
  for (const reason of ['join_timeout', 'revoked', 'runner_removed'] as const) await h.controller.destroy(machine, reason);
  h.clock.now = deadline - 1;
  await h.restart().tick();
  assert.equal(h.invocations.length, 0);
  assert.equal((await h.controller.store.get(machine.provisioningId))?.state, 'provisioning');
  h.clock.now = deadline;
  await h.controller.tick();
  assert.equal((await h.controller.store.get(machine.provisioningId))?.state, 'destroyed');
  assert.equal(h.fake.calls.filter(c => c.role === 'destroy').length, 1);
});

test('a final failed provision retires immediately without waiting for another provision lease', async t => {
  const h = await harness(t, { definitions: [definition({ minWarm: 1, maxMachines: 1 })] });
  h.fake.fail('provision');
  await h.controller.tick();
  const [machine] = await h.controller.store.live();
  for (let attempt = 2; attempt <= PROVISION_MAX_ATTEMPTS; attempt++) {
    h.clock.now = (await h.controller.store.get(machine.provisioningId))!.nextAttemptAt!;
    if (attempt === PROVISION_MAX_ATTEMPTS) h.definitions[0] = definition();
    await h.controller.tick();
  }
  const done = await h.controller.store.get(machine.provisioningId);
  assert.equal(done?.state, 'destroyed');
  assert.equal(done.destroyReason, 'provision_failed');
  assert.equal(done.provisionAttempts, PROVISION_MAX_ATTEMPTS);
  assert.deepEqual(h.retired, [machine.runnerId]);
});

test('a provision the service refuses is not retried, and the runner takes no runs until the cooldown ends or its settings change', async t => {
  // Hetzner Cloud with no capacity for the server type in the location answers 412 `resource_unavailable`:
  // the attempt used to be retried, and once the machine was given up a waiting run reserved a new one at
  // once, so the same refused server was requested every minute or two for as long as runs waited.
  const h = await harness(t, { definitions: [definition({ minWarm: 1, maxMachines: 1 })] });
  const provision = h.fake.handlers.provision;
  let calls = 0;
  h.fake.handlers.provision = async () => { calls++; throw new PluginDeliveryError('Acme Cloud answered HTTP 412 (resource_unavailable)', { permanent: true }); };
  await h.controller.tick();
  assert.equal(calls, 1);
  const [given] = await h.database('runner_provider_machines').select('state', 'destroy_reason', 'provision_attempts');
  assert.deepEqual({ ...given }, { state: 'destroyed', destroy_reason: 'provision_failed', provision_attempts: 1 }, 'not retried');
  // A run waiting on the runner fails with the reason (or moves down its agent's runner list).
  await assert.rejects(h.controller.acquire('cloud', { pollMs: 10, signal: AbortSignal.timeout(2_000) }),
    /its last machine could not be provisioned \(Acme Cloud answered HTTP 412 \(resource_unavailable\)\)/);
  h.clock.now += 60_000;
  await h.controller.tick();
  assert.equal(calls, 1, 'no new machine during the cooldown');
  // Changed settings (another server type or location) are tried at once.
  h.definitions[0] = definition({ minWarm: 1, maxMachines: 1, 'provider.size': 'large' });
  await h.controller.tick();
  assert.equal(calls, 2);
  // After the cooldown the runner is tried again, and a machine that starts clears the block.
  h.fake.handlers.provision = provision;
  h.clock.now += PROVIDER_FAILING_COOLDOWN_MS;
  await h.controller.tick();
  assert.equal(h.fake.machines.size, 1);
  assert.equal(h.controller.availabilityOf('cloud').usable, true);
});

test('machines that stop before their runner joins are not replaced without end: after three in a row the runner is blocked with the reason', async t => {
  // A Fly Machine whose image's entrypoint exits (an agent image without the runner mode) is gone within a second
  // of starting. Each one used to be replaced at once while a run waited: a new billable machine every minute.
  const h = await harness(t);
  h.fake.handlers.status = async () => ({ state: 'failed', detail: 'Acme machine stopped (exit code 64)' });
  let settled = false;
  const waiting = h.controller.acquire('cloud', { pollMs: 10, signal: AbortSignal.timeout(10_000) }).finally(() => { settled = true; });
  const rejected = assert.rejects(waiting,
    /its last machine could not be provisioned \(3 machines in a row did not get their runner joined; the last: Acme machine stopped \(exit code 64\)\)/);
  // One status ask per machine a minute; stop before the cooldown (after which the runner is rightly tried again).
  for (let minute = 0; minute < 4 && !settled; minute++) {
    await h.controller.tick();
    h.clock.now += 61_000;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  await rejected;
  const rows = await h.database('runner_provider_machines').select('state', 'destroy_reason');
  assert.equal(rows.length, PROVISION_MAX_ATTEMPTS, 'no machine after the third');
  assert.ok(rows.every(row => row.state === 'destroyed' && row.destroy_reason === 'failed'));
  assert.equal(h.controller.availabilityOf('cloud').usable, false);
});

test('a machine that joins clears the count of machines that stopped before joining', async t => {
  const h = await harness(t);
  const status = h.fake.handlers.status;
  // Two machines stop at boot, then the image is fixed.
  const stopped = new Set<string>();
  h.fake.handlers.status = async (input, ctx) => {
    if (stopped.size < PROVISION_MAX_ATTEMPTS - 1 || stopped.has(input.machineId)) { stopped.add(input.machineId); return { state: 'gone' }; }
    return status(input, ctx);
  };
  const first = h.controller.acquire('cloud', { pollMs: 10, signal: AbortSignal.timeout(10_000) });
  for (let minute = 0; minute < 4 && stopped.size < PROVISION_MAX_ATTEMPTS - 1; minute++) {
    await h.controller.tick();
    h.clock.now += 61_000;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(stopped.size, PROVISION_MAX_ATTEMPTS - 1);
  await until(async () => (await h.controller.store.live()).some(m => m.state === 'starting' && m.machineId && !stopped.has(m.machineId)), 'a third machine');
  await h.join();
  const joined = await first;
  await h.controller.release(joined.claimId);
  assert.equal(h.controller.availabilityOf('cloud').usable, true);
  // Retire the joined machine, so the next run needs a new one.
  h.runners.set(joined.machine.runnerId!, { state: 'revoked', connected: false });
  await h.controller.tick();
  // The count started again: two more early stops do not block the runner.
  stopped.clear();
  h.fake.handlers.status = async (input, ctx) => {
    if (stopped.size < PROVISION_MAX_ATTEMPTS - 1 || stopped.has(input.machineId)) { stopped.add(input.machineId); return { state: 'gone' }; }
    return status(input, ctx);
  };
  const second = h.controller.acquire('cloud', { pollMs: 10, signal: AbortSignal.timeout(10_000) }).catch(error => error as Error);
  for (let minute = 0; minute < 4 && stopped.size < PROVISION_MAX_ATTEMPTS - 1; minute++) {
    await h.controller.tick();
    h.clock.now += 61_000;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(stopped.size, PROVISION_MAX_ATTEMPTS - 1);
  assert.equal(h.controller.availabilityOf('cloud').usable, true, 'two stops after a join do not block the runner');
  await until(async () => (await h.controller.store.live()).some(m => m.state === 'starting' && m.machineId && !stopped.has(m.machineId)), 'a machine after two stops');
  await h.join();
  const placed = await second;
  assert.ok(!(placed instanceof Error), String(placed));
});

test('a waiter rechecks a disabled runner when a machine joins', async t => {
  const h = await harness(t);
  const waiting = h.controller.acquire('cloud', { pollMs: 2_000, signal: AbortSignal.timeout(3_000) });
  await until(() => h.fake.machines.size === 1, 'a machine for the waiter');
  h.definitions[0] = { ...h.definitions[0], enabled: false };
  const rejected = assert.rejects(waiting, /disabled/);
  await h.join();
  await rejected;
  assert.equal(h.controller.waiting('cloud'), 0);
});

test('a paused plugin cannot retry a failed provision until it recovers', async t => {
  const h = await harness(t, { definitions: [definition({ minWarm: 1 })] });
  h.fake.failNext('provision');
  await h.controller.tick();
  h.health.usable = false;
  h.clock.now += 60_000;
  await h.controller.tick();
  assert.equal(h.fake.machines.size, 0);
  assert.equal(h.tokens.length, 1);
  h.health.usable = true;
  await h.controller.tick();
  assert.equal(h.fake.machines.size, 1);
});

for (const limit of ['runner', 'instance']) {
  test(`a reduced ${limit} cap counts surviving slots above the new maximum`, async t => {
    const h = await harness(t, { definitions: [definition({ minWarm: 2 })] });
    await h.controller.tick();
    const low = (await h.controller.store.live()).find(machine => machine.slot === 0)!;
    h.definitions[0] = definition({ minWarm: 1 });
    await h.controller.destroy(low, 'revoked');
    await h.controller.stop();
    const config = {
      runner: 'cloud', pluginId: 'acme-cloud', providerId: 'vm', mode: 'host' as const, settings: {},
      maxMachines: limit === 'runner' ? 1 : 2, instanceMax: limit === 'instance' ? 1 : 2,
    };
    assert.equal(await h.controller.store.reserve(config), null);
    assert.ok(await h.controller.store.reserve({ ...config, maxMachines: 2, instanceMax: 2 }), 'capacity can be raised again');
  });
}

test('a paused plugin makes its runner unavailable to placement, so runs spill, while running machines keep working', async t => {
  const h = await harness(t, { definitions: [definition({ runsPerMachine: 2 })] });
  setAgentRunnerDefinitions([h.definitions[0], { id: 'backup', kind: 'docker', settings: {}, enabled: true }]);
  setRunnerProviderController(h.controller);
  t.after(() => { setRunnerProviderController(undefined); setAgentRunnerDefinitions([]); });
  const acquiring = h.controller.acquire('cloud', { pollMs: 10 });
  await until(() => h.fake.machines.size === 1, 'the machine');
  await h.join();
  const running = await acquiring;
  h.health.usable = false; h.health.reason = 'plugin acme-cloud is paused';
  await h.controller.tick();
  assert.match(providerRunnerRefusal({ id: 'cloud', kind: 'plugin' }) ?? '', /paused/);
  const listed = resolveAgentRunnerList({ runtime: ['cloud', 'backup'] } as never);
  assert.match(listed[0].refusal ?? '', /unavailable: plugin acme-cloud is paused/);
  assert.equal(resolveAgentRunner({ runtime: ['cloud', 'backup'] } as never).id, 'backup', 'runs spill to the next runner');
  await assert.rejects(h.controller.acquire('cloud', { pollMs: 10 }), /paused/);
  // The machine already running is not destroyed: its runs do not pass through the plugin.
  h.clock.now += 60 * 60_000;
  await h.controller.renew(running.claimId);
  await h.controller.tick();
  assert.equal((await h.controller.store.get(running.machine.provisioningId))?.state, 'ready');
  assert.equal(h.fake.machines.size, 1);
});

test('replacing a refused token ends the runner\'s block at once, in a process that runs no pass too', async t => {
  // A revoked token: Fly answers 403 when a run or login starts a machine. Saving a new token used to leave the
  // runner blocked (and the plugin failing) for the cooldown, so the next login said no runner could take it.
  const h = await harness(t, { definitions: [definition({ minWarm: 1, maxMachines: 1 })] });
  const provision = h.fake.handlers.provision;
  let calls = 0;
  h.fake.handlers.provision = async () => { calls++; throw new PluginDeliveryError('Acme Cloud answered HTTP 403 (the API token was refused)', { permanent: true }); };
  await h.controller.tick();
  assert.equal(calls, 1);
  assert.match(h.controller.availabilityOf('cloud').reason ?? '', /its last machine could not be provisioned \(Acme Cloud answered HTTP 403/);
  // An administrator replaces the exact connection version.
  h.fake.handlers.provision = provision;
  h.clock.now += 1_000;
  h.health.generation = 'b'.repeat(64);
  h.clock.now += 1_000;
  // The API process reads it at once (no tick there); the worker on its next pass.
  await h.controller.pluginChanged('acme-cloud');
  assert.equal(h.controller.availabilityOf('cloud').usable, true);
  await h.controller.tick();
  assert.equal(calls, 1, 'the refused provision is not repeated');
  assert.equal(h.fake.machines.size, 1, 'a machine starts with the new token, well before the cooldown ends');
});

test('a destroy that failed before the token was replaced is retried at once, not after its backoff', async t => {
  const h = await harness(t);
  const aborts = new AbortController();
  const acquiring = h.controller.acquire('cloud', { pollMs: 10, signal: aborts.signal }).catch(() => undefined);
  await until(() => h.fake.machines.size === 1, 'the machine');
  aborts.abort();
  await acquiring;
  h.fake.fail('destroy', 'Acme Cloud answered HTTP 403 (the API token was refused)');
  h.clock.now += 301_000;
  await h.controller.tick();
  const [machine] = await h.controller.store.live();
  assert.equal(machine.state, 'destroying');
  h.fake.recover('destroy');
  h.clock.now += 1_000;
  await h.controller.tick();
  assert.equal((await h.controller.store.get(machine.provisioningId))?.state, 'destroying', 'still in its backoff');
  h.health.generation = 'b'.repeat(64);
  h.definitions[0].enabled = false; // A retained cleanup is independent of placement eligibility.
  h.clock.now += 1_000;
  assert.ok(machine.nextAttemptAt! > h.clock.now);
  await h.controller.tick();
  assert.equal((await h.controller.store.get(machine.provisioningId))?.state, 'destroyed');
});

test('credential rotation drops matching old failures only', async () => {
  const failures = new ProviderCallFailures(() => 1_000);
  const failed = { outcome: 'failed', error: 'synthetic failure' } as const;
  const binding = { connection: 'api-token', generation: 'a'.repeat(64) };
  for (let i = 0; i < 2; i++) failures.note('acme-cloud', failed as never);
  failures.note('acme-cloud', failed as never, binding);
  assert.match(await failures.failingReason('acme-cloud', async () => false) ?? '', /provider calls are failing/);
  assert.equal(await failures.failingReason('acme-cloud', async candidate => candidate.generation === binding.generation), null);
  failures.note('acme-cloud', failed as never, { ...binding, generation: 'b'.repeat(64) });
  assert.match(await failures.failingReason('acme-cloud', async candidate => candidate.generation === binding.generation) ?? '', /provider calls are failing/, 'old refusal removed but ordinary failures and the new refusal remain');
});

test('a deferred refusal from the previous credential cannot block the replacement or record a refusal', async t => {
  const h = await harness(t, { definitions: [definition({ minWarm: 1, maxMachines: 1 })] });
  const originalProvision = h.fake.handlers.provision;
  const entered = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  h.fake.handlers.provision = async () => {
    entered.resolve();
    await complete.promise;
    throw new PluginDeliveryError('Acme Cloud answered HTTP 403 (old credential)', { permanent: true });
  };
  const pass = h.controller.tick();
  await entered.promise;
  // The actual version changes without advancing the clock at all.
  h.health.generation = 'b'.repeat(64);
  h.fake.handlers.provision = originalProvision;
  await h.controller.pluginChanged('acme-cloud');
  complete.resolve();
  await pass;
  await h.controller.pluginChanged('acme-cloud');
  assert.equal(h.controller.availabilityOf('cloud').usable, true);
  assert.ok((await h.controller.store.all()).every(machine => !machine.lastError?.includes('old credential')));
  await h.controller.tick();
  assert.equal(h.fake.machines.size, 1, 'a machine launches with the replacement before cooldown');
});

test('an old provision result cannot overwrite the successful connection-save refresh while it stores the error', { timeout: 5000 }, async t => {
  const h = await harness(t, { definitions: [definition({ minWarm: 1, maxMachines: 1 })] });
  const persist = h.controller.store.failProvisionAttempt.bind(h.controller.store);
  const oldFailureReadyToPersist = Promise.withResolvers<void>();
  const continuePersistingOldFailure = Promise.withResolvers<void>();
  t.mock.method(h.controller.store, 'failProvisionAttempt', async (...args: Parameters<typeof persist>) => {
    oldFailureReadyToPersist.resolve();
    await continuePersistingOldFailure.promise;
    return persist(...args);
  });
  h.fake.handlers.provision = async () => { throw new PluginDeliveryError('Acme Cloud answered HTTP 403 (previous credential)', { permanent: true }); };
  h.fake.fail('destroy', 'Acme Cloud answered HTTP 503 (temporary cleanup error)');
  const pass = h.controller.tick();
  try {
    await oldFailureReadyToPersist.promise;
    h.health.generation = 'b'.repeat(64);
    await h.controller.pluginChanged('acme-cloud');
    assert.equal(h.controller.availabilityOf('cloud').usable, true, 'the connection-save refresh succeeds');
  } finally {
    continuePersistingOldFailure.resolve();
  }
  await pass;
  assert.equal(h.controller.availabilityOf('cloud').usable, true, 'an old credential must not re-block the cached worker/API admission');
});

test('an earlier refresh carrying a prior-credential snapshot cannot replace the latest admission', { timeout: 5000 }, async t => {
  const h = await harness(t, { definitions: [definition({ minWarm: 1, maxMachines: 1 })] });
  h.fake.handlers.provision = async () => { throw new PluginDeliveryError('Acme Cloud answered HTTP 403 (previous credential)', { permanent: true }); };
  h.fake.fail('destroy', 'Acme Cloud answered HTTP 503 (temporary cleanup error)');
  await h.controller.tick();
  assert.equal(h.controller.availabilityOf('cloud').usable, false);
  const oldReadInProgress = Promise.withResolvers<void>();
  const releaseOldRead = Promise.withResolvers<void>();
  const read = h.controller.deps.credentialGeneration;
  let readCount = 0;
  t.mock.method(h.controller.deps, 'credentialGeneration', async (...args: Parameters<typeof read>) => {
    const snapshot = await read(...args);
    if (++readCount === 2) {
      oldReadInProgress.resolve();
      await releaseOldRead.promise;
    }
    return snapshot;
  });
  const olderRefresh = h.controller.pluginChanged('acme-cloud');
  try {
    await oldReadInProgress.promise;
    h.health.generation = 'b'.repeat(64);
    await h.controller.pluginChanged('acme-cloud');
    assert.equal(h.controller.availabilityOf('cloud').usable, true);
  } finally {
    releaseOldRead.resolve();
  }
  await olderRefresh;
  assert.equal(h.controller.availabilityOf('cloud').usable, true, 'slow previous refresh must not re-block admission');
});

test('availability keeps the newest refresh, including a genuine new refusal', async () => {
  const availability = new RunnerAvailability();
  const old = Promise.withResolvers<{ usable: boolean; reason?: string }>();
  const oldRead = availability.refresh('cloud', () => old.promise);
  const refusal = { usable: false, reason: 'replacement refused' };
  const fresh = await availability.refresh('cloud', async () => refusal);
  old.resolve({ usable: true });
  assert.deepEqual(fresh, refusal);
  assert.deepEqual(await oldRead, refusal);
  assert.deepEqual(availability.get('cloud'), refusal);
});

test('a plugin metadata update does not clear a noncredential provisioning refusal', async t => {
  const h = await harness(t, { definitions: [definition({ minWarm: 1, maxMachines: 1 })] });
  h.fake.handlers.provision = async () => { throw new PluginDeliveryError('Acme Cloud answered HTTP 422 (bad size)', { permanent: true }); };
  await h.controller.tick();
  assert.match(h.controller.availabilityOf('cloud').reason ?? '', /bad size/);
  h.clock.now += 1_000;
  await h.controller.pluginChanged('acme-cloud');
  assert.match(h.controller.availabilityOf('cloud').reason ?? '', /bad size/);
});

test('a failed destroy is retried with backoff and surfaced to the operators', async t => {
  const h = await harness(t);
  const aborts = new AbortController();
  const acquiring = h.controller.acquire('cloud', { pollMs: 10, signal: aborts.signal }).catch(() => undefined);
  await until(() => h.fake.machines.size === 1, 'the machine');
  aborts.abort();
  await acquiring;
  h.fake.fail('destroy', 'the service is down');
  h.clock.now += 301_000;
  await h.controller.tick();
  let [machine] = await h.controller.store.live();
  assert.equal(machine.state, 'destroying');
  assert.equal(machine.lastError, 'the service is down');
  assert.ok(machine.nextAttemptAt! > h.clock.now);
  for (let i = 1; i < DESTROY_FAILURE_NOTICE_AFTER; i++) {
    h.clock.now = (await h.controller.store.live())[0].nextAttemptAt! + 1;
    await h.controller.tick();
  }
  [machine] = await h.controller.store.live();
  assert.equal(machine.destroyAttempts, DESTROY_FAILURE_NOTICE_AFTER);
  assert.equal(h.notices.length, 1, 'the operators are told');
  h.fake.recover('destroy');
  h.clock.now = machine.nextAttemptAt! + 1;
  await h.controller.tick();
  assert.equal((await h.controller.store.get(machine.provisioningId))?.state, 'destroyed');
  assert.equal(h.fake.machines.size, 0);
});

test('provisioned machines and their state survive a worker restart', async t => {
  const h = await harness(t);
  const aborts = new AbortController();
  const acquiring = h.controller.acquire('cloud', { pollMs: 10, signal: aborts.signal }).catch(() => undefined);
  await until(() => h.fake.machines.size === 1, 'the machine');
  aborts.abort();
  await acquiring;
  await h.controller.stop();
  // A new worker over the same database picks the machine up: it joins, and a run gets it without a second provision.
  const restarted = h.restart();
  await h.join();
  const { machine } = await restarted.acquire('cloud', { pollMs: 10 });
  assert.equal(machine.state, 'ready');
  assert.equal(h.invocations.filter(i => i.handler === 'provision').length, 1);
});

test('the price handler supplies the rate of runs on the provider runner', async t => {
  const h = await harness(t);
  const source = runnerProviderPriceSource(h.controller.deps.invoke);
  const machine = source.machineOf(definition());
  assert.deepEqual(machine, { size: 'small', region: 'eu', provider: 'acme-cloud/vm' });
  assert.deepEqual(await source.fetchRate(machine!), { perHourUsd: 0.1 });
  assert.deepEqual(h.invocations.at(-1)?.input, { kind: 'runner_price', provider: 'vm', size: 'small', region: 'eu' });
});

// Editing a runner's settings (PUT /api/admin/runners/:id/settings) replaces its definition in place: the same id,
// new settings. The controller sees the new definition on its next pass.
const provisions = (h: Harness) => h.invocations.filter(i => i.handler === 'provision').map(i => (i.input as Extract<PluginHandlerInput, { kind: 'runner_provision' }>));

test('edited provider settings: a busy machine keeps its run but takes no new one, new runs get a machine with the new settings, and the old one is retired once its run ends', async t => {
  const h = await harness(t, { definitions: [definition({ maxMachines: 2, runsPerMachine: 2 })] });
  const first = h.controller.acquire('cloud', { pollMs: 10 });
  await until(() => h.fake.machines.size === 1, 'the first machine');
  await h.join();
  const old = await first;
  h.definitions[0] = definition({ maxMachines: 2, runsPerMachine: 2, 'provider.size': 'large', 'provider.region': 'us' });
  await h.controller.tick();
  assert.equal((await h.controller.store.get(old.machine.provisioningId))?.state, 'ready', 'a machine running a run is not destroyed');
  assert.equal(h.fake.machines.size, 1);
  // The old machine has room for another run, but it was started with the old server type and location.
  const second = h.controller.acquire('cloud', { pollMs: 10 });
  await until(() => h.fake.machines.size === 2, 'a machine with the new settings');
  assert.deepEqual(provisions(h).at(-1)?.settings, { size: 'large', region: 'us' });
  await h.join();
  const fresh = await second;
  assert.notEqual(fresh.machine.provisioningId, old.machine.provisioningId);
  assert.deepEqual(fresh.machine.settings, { size: 'large', region: 'us' });
  // Its run ends: the old machine is retired at once, without waiting for the idle time.
  await h.controller.release(old.claimId);
  await h.controller.tick();
  const retired = await h.controller.store.get(old.machine.provisioningId);
  assert.equal(retired?.state, 'destroyed');
  assert.equal(retired?.destroyReason, 'settings_changed');
  assert.deepEqual(h.retired, [old.machine.runnerId]);
  assert.equal(h.fake.machines.size, 1);
  assert.equal((await h.controller.store.get(fresh.machine.provisioningId))?.state, 'ready', 'the machine with the new settings stays');
});

test('edited provider settings retire an idle warm machine at once, and a warm machine with the new settings replaces it', async t => {
  const h = await harness(t, { definitions: [definition({ minWarm: 1, maxMachines: 1 })] });
  await h.controller.tick();
  await h.join();
  const [warm] = await h.controller.store.live();
  assert.equal(warm.state, 'ready');
  h.definitions[0] = definition({ minWarm: 1, maxMachines: 1, 'provider.size': 'large' });
  await h.controller.tick();
  assert.equal((await h.controller.store.get(warm.provisioningId))?.destroyReason, 'settings_changed', 'minWarm does not keep a machine with the old settings');
  const live = await h.controller.store.live();
  assert.equal(live.length, 1, 'within maxMachines 1: the old slot was freed first');
  assert.deepEqual(live[0].settings, { size: 'large', region: 'eu' });
  assert.deepEqual(provisions(h).at(-1)?.settings, { size: 'large', region: 'eu' });
});

test('changed scaling limits alone keep the machines: they are not retired, and still take runs', async t => {
  const h = await harness(t, { definitions: [definition({ minWarm: 1, maxMachines: 2 })] });
  await h.controller.tick();
  await h.join();
  const [warm] = await h.controller.store.live();
  // The same provider settings, written in another key order, with other scaling limits.
  const { 'provider.size': size, 'provider.region': region, ...core } = definition({ minWarm: 1, maxMachines: 3, idleSeconds: 900 }).settings;
  h.definitions[0] = { ...h.definitions[0], settings: { 'provider.region': region, ...core, 'provider.size': size } };
  await h.controller.tick();
  assert.equal((await h.controller.store.get(warm.provisioningId))?.state, 'ready');
  const { machine } = await h.controller.acquire('cloud', { pollMs: 10 });
  assert.equal(machine.provisioningId, warm.provisioningId);
  assert.equal(provisions(h).length, 1);
});

test('lowering maxMachines below the machines running destroys no busy machine and starts none above the new maximum', async t => {
  const h = await harness(t, { definitions: [definition({ maxMachines: 2 })] });
  const first = h.controller.acquire('cloud', { pollMs: 10 });
  const second = h.controller.acquire('cloud', { pollMs: 10 });
  await until(() => h.fake.machines.size === 2, 'two machines');
  await h.join();
  const [a, b] = await Promise.all([first, second]);
  h.definitions[0] = definition({ maxMachines: 1 });
  await h.controller.tick();
  assert.deepEqual((await h.controller.store.live()).map(m => m.state), ['ready', 'ready'], 'both busy machines keep running');
  const aborts = new AbortController();
  const third = h.controller.acquire('cloud', { pollMs: 10, signal: aborts.signal }).catch(error => error);
  await h.controller.tick();
  assert.equal(provisions(h).length, 2, 'no machine above the new maximum');
  aborts.abort();
  await third;
  // Once a run ends, its machine goes by the normal idle path.
  await h.controller.release(a.claimId);
  h.clock.now += 121_000;
  await h.controller.tick();
  assert.equal((await h.controller.store.get(a.machine.provisioningId))?.destroyReason, 'idle');
  assert.equal((await h.controller.store.get(b.machine.provisioningId))?.state, 'ready');
});

test('a provision waiting for its retry with the old settings is retired, not retried with them, and the new settings are provisioned', async t => {
  const h = await harness(t, { definitions: [definition({ minWarm: 1, maxMachines: 1 })] });
  h.fake.failNext('provision', 1, 'Acme Cloud answered HTTP 503');
  await h.controller.tick();
  const [pending] = await h.controller.store.live();
  assert.equal(pending.state, 'provisioning');
  assert.ok(pending.nextAttemptAt, 'a retry is scheduled');
  h.definitions[0] = definition({ minWarm: 1, maxMachines: 1, 'provider.size': 'large' });
  h.clock.now = pending.nextAttemptAt! + 1;
  await h.controller.tick();
  assert.equal((await h.controller.store.get(pending.provisioningId))?.destroyReason, 'settings_changed');
  assert.deepEqual(provisions(h).map(p => [p.provisioningId === pending.provisioningId, p.settings.size]), [[true, 'small'], [false, 'large']]);
});

test('a provision block is lifted by edited provider settings but not by the same settings in another key order', async t => {
  const h = await harness(t, { definitions: [definition({ minWarm: 1, maxMachines: 1 })] });
  const provision = h.fake.handlers.provision;
  h.fake.handlers.provision = async () => { throw new PluginDeliveryError('Acme Cloud answered HTTP 412 (resource_unavailable)', { permanent: true }); };
  await h.controller.tick();
  assert.equal(h.controller.availabilityOf('cloud').usable, false);
  h.fake.handlers.provision = provision;
  const { 'provider.size': size, ...rest } = h.definitions[0].settings;
  h.definitions[0] = { ...h.definitions[0], settings: { ...rest, 'provider.size': size } };
  await h.controller.tick();
  assert.equal(h.controller.availabilityOf('cloud').usable, false, 'reordered keys are the same settings');
  assert.equal(h.fake.machines.size, 0);
  h.definitions[0] = definition({ minWarm: 1, maxMachines: 1, 'provider.size': 'medium' });
  await h.controller.tick();
  assert.equal(h.controller.availabilityOf('cloud').usable, true);
  assert.equal(h.fake.machines.size, 1);
  assert.equal([...h.fake.machines.values()][0].settings.size, 'medium');
});

test('a machine size of several settings is priced by their values joined in order, unset ones at their defaults', () => {
  const provider = {
    id: 'vm', handlers: { price: 'price' }, machine: { size: ['kind', 'cpus', 'memory'], region: 'region' },
    settings: { type: 'object', properties: { kind: { type: 'string', default: 'shared' }, cpus: { type: 'number', default: 2 }, memory: { type: 'number' }, region: { type: 'string' } }, required: [] },
  } as unknown as PluginRunnerProvider;
  const source = runnerProviderPriceSource(async () => ({ outcome: 'succeeded', result: null }) as never, () => provider);
  const runner = (settings: Record<string, unknown>) => ({ id: 'fly', kind: 'plugin', settings: { plugin: 'acme-cloud', provider: 'vm', maxMachines: 1, ...settings } }) as never;
  assert.deepEqual(source.machineOf(runner({ 'provider.memory': 4096, 'provider.region': 'fra' })), { size: 'shared:2:4096', region: 'fra', provider: 'acme-cloud/vm' });
  assert.deepEqual(source.machineOf(runner({ 'provider.kind': 'performance', 'provider.cpus': 4, 'provider.memory': 8192 })), { size: 'performance:4:8192', provider: 'acme-cloud/vm' });
  assert.equal(source.machineOf(runner({ 'provider.region': 'fra' })), null, 'memory has no value and no default');
});
