/**
 * F3: a rollback's restore-only boot on a Fly dashboard launch, whose GitHub
 * credentials the setup wizard saved on the volume, and the rollback guard
 * taking over a restore-only boot that keeps failing.
 *
 * Run with: npx tsx --test packages/api/test/proprUpdateRollbackRestoreBoot.test.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, test } from 'node:test';
import {
  FLY_ROLLBACK_REFUSED_METADATA_KEY,
  FLY_ROLLBACK_RESTORE_ENTRY,
  FLY_ROLLBACK_RESTORE_ENV,
  buildFlyMachineRollbackSwitch,
  buildFlyRollbackRestoreBoot,
  flyMachineAppImage,
  flyRollbackRestorePlan,
  resolveGithubAuthMode,
  type FlyMachineEvent,
  type FlyMachineImageUpdate,
  type FlyMachineSnapshot,
} from '@propr/shared';
import {
  RESTORE_BOOT_FAILED_EXITS,
  RESTORE_BOOT_STALL_MS,
  RESTORE_BOOT_TAKEOVER_MARGIN_MS,
  ROLLBACK_GUARD_LIFETIME_MS,
  createRollbackGuard,
  flyMachineFailedExitsSince,
  hashRollbackKey,
  type RollbackGuardConfig,
} from '../services/proprUpdate/rollbackGuard.js';
import { prepareRollbackRestoreEnv } from '../services/proprUpdate/rollbackRestoreEnv.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const BOOT_MODULE = fileURLToPath(new URL('../services/proprUpdate/rollbackRestoreEnv.ts', import.meta.url));
const RESTORE_MODULE = fileURLToPath(new URL('../services/proprUpdate/rollbackRestore.ts', import.meta.url));

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const NEW = 'docker.io/propr/app:0.9.91@sha256:' + '1a'.repeat(32);
const OLD = 'docker.io/propr/app:0.9.90@sha256:' + '0a'.repeat(32);
const SERVICE = { protocol: 'tcp', internal_port: 4000, ports: [{ port: 443, handlers: ['tls', 'http'] }], checks: [{ type: 'http', port: 4000, path: '/health' }] };

/** A dashboard-launched Machine on the update, as the rollback restarts it: the restore-only boot set up. */
function restoringMachine(requestedAt: string): FlyMachineSnapshot {
  const machine: FlyMachineSnapshot = {
    id: 'm-123', region: 'iad', state: 'started', instance_id: 'inst-1',
    config: { image: NEW, init: { cmd: ['sh', 'scripts/fly-launch-entrypoint.sh'] }, env: { PROPR_FLY_LAUNCH: '1' }, services: [SERVICE], metadata: {} },
  };
  return { ...machine, config: buildFlyRollbackRestoreBoot(machine, { toImage: OLD, token: { secretName: 'PROPR_FLY_UPDATE_TOKEN' }, requestedAt }).body.config };
}

/** A volume a setup-wizard launch left: the relay credentials and the boot secrets only there, none in the environment. */
function wizardVolume(): string {
  const dataDir = mkdtempSync(join(tmpdir(), 'propr-restore-boot-'));
  dirs.push(dataDir);
  const store = join(dataDir, 'fly-launch');
  mkdirSync(store, { recursive: true, mode: 0o700 });
  writeFileSync(join(store, 'config.json'), JSON.stringify({
    version: 1, completedAt: '2026-12-01T10:00:00.000Z',
    env: { PROPR_GH_RELAY_URL: 'https://relay.invalid', PROPR_GH_RELAY_TOKEN: 'relay-token-from-volume', GH_INSTALLATION_ID: '42' },
    connect: { installationId: '42', accountLogin: 'acme', label: 'l', tokenId: 't', tokenPrefix: 'p' },
  }), { mode: 0o600 });
  writeFileSync(join(store, 'secrets.json'), JSON.stringify({ SESSION_SECRET: 's'.repeat(64) }), { mode: 0o600 });
  return dataDir;
}

/** The environment Fly starts the restore-only boot with: no GitHub setting, a production process. */
function bootEnv(dataDir: string, plan: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(GH_|PROPR_GH_|PROPR_DEMO_MODE$|SESSION_SECRET$|DB_FILENAME$)/.test(name)) continue;
    env[name] = value;
  }
  return {
    ...env, NODE_ENV: 'production', PROPR_FLY_LAUNCH: '1', DATA_DIR: dataDir, FLY_APP_NAME: 'my-propr', FLY_MACHINE_ID: 'm-123',
    PROPR_FLY_UPDATE_TOKEN: 'FlyV1 test-token', [FLY_ROLLBACK_RESTORE_ENV]: plan, REDIS_HOST: '127.0.0.1', REDIS_PORT: '1',
  };
}

/** Runs `entry` (the restore boot, or the restore module directly) in a production process against an in-memory Machine. */
function runBoot(entry: 'boot' | 'restore-only', env: NodeJS.ProcessEnv, machine: FlyMachineSnapshot) {
  const script = `
    const { ${entry === 'boot' ? 'runRollbackRestoreBoot: run' : 'runRollbackRestoreFromEnv: run'} } = await import(${JSON.stringify(entry === 'boot' ? BOOT_MODULE : RESTORE_MODULE)});
    let machine = ${JSON.stringify(machine)};
    const seen = {};
    const result = await run(process.env, {
      client: {
        getMachine: async () => structuredClone(machine),
        updateMachine: async body => { machine = { ...machine, config: body.config }; return machine; },
      },
      restoreDatabase: async () => {
        seen.relayToken = process.env.PROPR_GH_RELAY_TOKEN === 'relay-token-from-volume';
        seen.sessionSecret = process.env.SESSION_SECRET === ${JSON.stringify('s'.repeat(64))};
        return { status: 'compatible' };
      },
      releaseHeldWork: async () => { seen.released = true; },
    });
    console.log('RESULT ' + JSON.stringify({ result, seen, config: machine.config }));
    process.exit(0);
  `;
  return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: ROOT, env, encoding: 'utf8', timeout: 120_000 });
}

describe('the restore-only boot of a setup-wizard launch (F3)', () => {
  test('applies what the wizard saved on the volume and turns GitHub auth off before @propr/core loads', () => {
    const dataDir = wizardVolume();
    const env: NodeJS.ProcessEnv = { PROPR_FLY_LAUNCH: '1', DATA_DIR: dataDir, FLY_APP_NAME: 'my-propr' };
    const prepared = prepareRollbackRestoreEnv(env, () => undefined);
    assert.deepEqual(prepared.problems, []);
    assert.equal(env.PROPR_GH_RELAY_TOKEN, 'relay-token-from-volume');
    assert.equal(env.SESSION_SECRET, 's'.repeat(64), 'the boot secrets the database and the update store were written with');
    assert.equal(env.API_PUBLIC_URL, 'https://my-propr.fly.dev', 'the env a normal Fly boot derives');
    assert.equal(resolveGithubAuthMode({ ghAuthMode: env.GH_AUTH_MODE }).mode, 'demo', '@propr/core never exits over GitHub auth');

    // An unreadable volume is reported, never fatal: the boot still restores and switches.
    const broken = mkdtempSync(join(tmpdir(), 'propr-restore-boot-'));
    dirs.push(broken);
    writeFileSync(join(broken, 'fly-launch'), 'not a directory');
    const without: NodeJS.ProcessEnv = { PROPR_FLY_LAUNCH: '1', DATA_DIR: broken };
    assert.equal(prepareRollbackRestoreEnv(without, () => undefined).problems.length, 1);
    assert.equal(without.GH_AUTH_MODE, 'demo');
  });

  test('with GitHub credentials only on the volume, it starts, restores and switches the Machine to the earlier image', () => {
    const machine = restoringMachine('2026-12-09T10:00:00.000Z');
    const plan = flyRollbackRestorePlan(machine.config);
    assert.ok(plan);
    const env = bootEnv(wizardVolume(), JSON.stringify(plan));

    // What 3ca0b16 did: @propr/core loaded on the bare environment and exited at once.
    const bare = runBoot('restore-only', env, machine);
    assert.equal(bare.status, 1, bare.stdout + bare.stderr);
    assert.match(bare.stderr, /GitHub auth is not configured/);

    const boot = runBoot('boot', env, machine);
    assert.equal(boot.status, 0, boot.stdout + boot.stderr);
    const line = boot.stdout.split('\n').find(text => text.startsWith('RESULT '));
    assert.ok(line, boot.stdout + boot.stderr);
    const { result, seen, config } = JSON.parse(line.slice('RESULT '.length));
    assert.deepEqual(result, { status: 'switched', database: 'compatible' });
    assert.deepEqual(seen, { relayToken: true, sessionSecret: true, released: true }, 'the restore ran on the environment a normal boot has');
    assert.equal(flyMachineAppImage(config), OLD);
    assert.equal(flyRollbackRestorePlan(config), null, 'switched with the app command, without PROPR_UPDATE_ROLLBACK');
    assert.equal(JSON.stringify(config).includes(FLY_ROLLBACK_RESTORE_ENTRY), false);
  });
});

describe('the rollback guard and a restore-only boot that keeps failing (F3)', () => {
  const STARTED = Date.parse('2026-12-09T10:00:00.000Z');
  const exit = (at: number, code: number, requested = false): FlyMachineEvent => ({
    type: 'exit', status: 'stopped', source: 'flyd', timestamp: at,
    request: { exit_event: { exit_code: code, requested_stop: requested, restarting: !requested } },
  });

  function guardHarness(options: { watch?: boolean } = {}) {
    let clock = STARTED;
    const requestedAt = new Date(STARTED).toISOString();
    let machine = restoringMachine(requestedAt);
    // The guard's config: fromImage is the image rolled back to, toImage the update the Machine leaves.
    const config: RollbackGuardConfig = {
      app: 'my-propr', machineId: 'm-123', fromImage: OLD, toImage: NEW, fromVersion: '0.9.90', toVersion: '0.9.91',
      keyHash: hashRollbackKey('k'), port: 4000, deadlineAt: STARTED + ROLLBACK_GUARD_LIFETIME_MS,
      ...(options.watch ? { image: NEW, watch: { rollbackStartedAt: requestedAt, instanceId: 'inst-0' } } : {}),
    };
    const updates: FlyMachineImageUpdate['body'][] = [];
    const guard = createRollbackGuard({
      config,
      client: {
        getMachine: async () => structuredClone(machine),
        updateMachine: async body => { updates.push(body); machine = { ...machine, config: body.config }; return machine; },
      },
      token: { secretName: 'PROPR_FLY_UPDATE_TOKEN' },
      instanceVersion: async () => null,
      instanceHealthy: async () => !flyRollbackRestorePlan(machine.config) && flyMachineAppImage(machine.config) === OLD,
      now: () => clock,
      log: () => undefined,
    });
    return {
      guard, updates, config,
      machine: () => machine,
      setConfig: (next: NonNullable<FlyMachineSnapshot['config']>) => { machine = { ...machine, config: next }; },
      addEvents: (...events: FlyMachineEvent[]) => { machine = { ...machine, events: [...events.reverse(), ...(machine.events ?? [])] }; },
      advance: (ms: number) => { clock += ms; },
      now: () => clock,
      status: async () => ((await guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback/status', body: { key: 'k' } })).body as { rollback: { phase: string; image: string | null } }).rollback,
    };
  }

  test('counts only exits nobody asked for since the rollback began', () => {
    const machine: FlyMachineSnapshot = {
      id: 'm', events: [
        exit(STARTED + 3_000, 1), exit(STARTED + 2_000, 0), exit(STARTED + 1_000, 143, true), exit(STARTED - 1_000, 1),
        { type: 'exit', timestamp: STARTED + 4_000, request: { exit_event: { exit_code: 0, oom_killed: true } } },
        { type: 'start', timestamp: STARTED + 5_000 },
      ],
    };
    assert.equal(flyMachineFailedExitsSince(machine, STARTED), 2);
    assert.equal(flyMachineFailedExitsSince({ id: 'm' }, STARTED), 0);
  });

  /** What the guard's takeover asked for: a boot on the update's image that restores the database itself, then switches to OLD. */
  function assertTakeoverBoot(body: FlyMachineImageUpdate['body'], reason: RegExp) {
    assert.equal(flyMachineAppImage(body.config), NEW, 'still on the update: the database is restored before switching back');
    const plan = flyRollbackRestorePlan(body.config);
    assert.equal(plan?.toImage, OLD);
    assert.match(plan?.takeover?.reason ?? '', reason);
    assert.deepEqual(body.config.init, { cmd: ['sh', 'scripts/fly-launch-entrypoint.sh'] }, 'the launch script, which starts the boot for the plan');
    assert.deepEqual(plan?.original, { init: { cmd: ['sh', 'scripts/fly-launch-entrypoint.sh'] } }, 'the app command is kept for the switch');
  }

  for (const watch of [false, true]) {
    test(`a restore-only boot that exits repeatedly: the guard takes it over, restoring the database before switching to fromImage, within its deadline (${watch ? 'a rollback from Settings' : 'a rollback the guard ran'})`, async () => {
      const g = guardHarness({ watch });
      if (!watch) {
        // The guard of an update rolls back on the page's request; here the restore-only boot is already set up.
        assert.equal((await g.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback', body: { key: 'k' } })).status, 202);
      }
      // Fly's own stop for the restart into the restore-only boot is not a failure.
      g.addEvents(exit(g.now() + 500, 143, true));
      for (let attempt = 1; attempt < RESTORE_BOOT_FAILED_EXITS; attempt++) {
        g.advance(15_000);
        g.addEvents(exit(g.now(), 1));
        assert.equal(await g.guard.watch(), false);
        assert.equal(g.updates.length, 0, `${attempt} failed boot(s): Fly may still restart it into a working one`);
      }
      g.advance(15_000);
      g.addEvents(exit(g.now(), 1));
      assert.equal(await g.guard.watch(), false);
      assert.equal(g.updates.length, 1, 'the guard took the rollback over');
      assert.ok(g.now() < g.config.deadlineAt);
      assertTakeoverBoot(g.updates[0], /restore-only boot failed 3 times/);
      assert.equal((await g.status()).phase, 'rolling_back');
      // Not taken over twice, also while the earlier failures are still listed.
      await g.guard.watch();
      assert.equal(g.updates.length, 1);
      // The taken-over boot restored the database and switched: the earlier image with its own command.
      g.setConfig(buildFlyMachineRollbackSwitch(g.machine(), OLD).body.config);
      const switched = g.machine().config;
      assert.equal(flyRollbackRestorePlan(switched), null);
      assert.equal(JSON.stringify(switched).includes(FLY_ROLLBACK_RESTORE_ENV), false, 'no PROPR_UPDATE_ROLLBACK left');
      assert.deepEqual(await g.status(), { phase: 'rolled_back', image: OLD });
    });
  }

  test('a restore-only boot that never switches is taken over once it has run too long, even near the deadline', async () => {
    const g = guardHarness();
    g.advance(ROLLBACK_GUARD_LIFETIME_MS - 60_000);
    assert.equal((await g.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback', body: { key: 'k' } })).status, 202);
    g.advance(RESTORE_BOOT_STALL_MS - 60_000);
    assert.equal(await g.guard.watch(), false, 'a rollback under way keeps the guard past its deadline');
    assert.equal(g.updates.length, 0, 'not yet: a restore may take a while');
    g.advance(60_000);
    assert.equal(await g.guard.watch(), false);
    assert.equal(g.updates.length, 1);
    assertTakeoverBoot(g.updates[0], /did not switch the Machine within 10 minutes/);
    g.advance(RESTORE_BOOT_TAKEOVER_MARGIN_MS - 60_000);
    assert.equal(await g.guard.watch(), false, 'the guard stays to see how the takeover ends');
  });

  test('a takeover that finds no usable copy switches nothing, and the guard reports why', async () => {
    const g = guardHarness();
    await g.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback', body: { key: 'k' } });
    for (let attempt = 0; attempt < RESTORE_BOOT_FAILED_EXITS; attempt++) {
      g.advance(15_000);
      g.addEvents(exit(g.now(), 1));
    }
    await g.guard.watch();
    assert.equal(g.updates.length, 1);
    // rollbackTakeover.ts notes the refusal on the Machine, without restarting it.
    const refusal = 'The rollback to 0.9.90 was not made: the copy of the database taken before 0.9.91 migrated it is missing. Roll back from a terminal with `propr deploy fly --update --rollback --app my-propr`.';
    g.setConfig({ ...g.machine().config, metadata: { [FLY_ROLLBACK_REFUSED_METADATA_KEY]: refusal } });
    assert.deepEqual(await g.status(), { phase: 'failed', image: NEW, message: refusal });
    assert.equal(g.updates.length, 1, 'the guard never switches the Machine to an image that would refuse the database');
  });

  test('a takeover boot that fails too is reported, with the terminal fallback', async () => {
    const g = guardHarness();
    await g.guard.handle({ method: 'POST', path: '/api/updates/fly/guard/rollback', body: { key: 'k' } });
    for (let attempt = 0; attempt < RESTORE_BOOT_FAILED_EXITS; attempt++) {
      g.advance(15_000);
      g.addEvents(exit(g.now(), 1));
    }
    await g.guard.watch();
    for (let attempt = 0; attempt < RESTORE_BOOT_FAILED_EXITS; attempt++) {
      g.advance(15_000);
      g.addEvents(exit(g.now(), 1));
    }
    const status = await g.status() as { phase: string; message: string };
    assert.equal(status.phase, 'failed');
    assert.match(status.message, /propr deploy fly --update --rollback --app my-propr/);
    assert.equal(g.updates.length, 1);
  });
});
