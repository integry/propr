/**
 * The Fly dashboard config pulls the release image and the source config
 * builds from the checkout. Both use the `propr deploy fly` builders.
 * Run with: npx tsx --test test/flyLaunchLayout.test.ts
 * Regenerate fly.toml with: npx tsx packages/cli/scripts/render-fly-launch-toml.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { test } from 'node:test';
import { FLY_GENERATED_SECRETS } from '@propr/shared';
import { buildAppEnv, FLY_DEFAULTS, FLY_REDIS_PERSISTENCE_FLAGS, type FlyDeployPlan } from '../packages/cli/src/commands/deploy/flyMachineConfig.ts';
import {
    FLY_LAUNCH_BOOT_ENV_KEYS, FLY_LAUNCH_DOCKERFILE, FLY_LAUNCH_ENTRYPOINT, FLY_LAUNCH_PROCESS_COMMAND,
    FLY_LAUNCH_CONFIG_PATHS, FLY_LAUNCH_SOURCE_CONFIG, flyLaunchEnv, flyLaunchPlan, renderFlyLaunchToml,
} from '../packages/cli/src/commands/deploy/flyLaunchToml.ts';
import { applyLaunchEnv, readLaunchConfig } from '../src/flyLaunch/launchConfig.ts';
import { createLaunchStore } from '../src/flyLaunch/launchStore.ts';
import { resolveFlyMachineStop } from '../src/flyMachineStop.ts';

const root = new URL('..', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8');

const configPaths = FLY_LAUNCH_CONFIG_PATHS;
const { version } = JSON.parse(read('package.json'));

test('the committed fly.toml files are the generated ones (npx tsx packages/cli/scripts/render-fly-launch-toml.ts)', () => {
    assert.deepEqual(configPaths, ['fly.toml', FLY_LAUNCH_SOURCE_CONFIG]);
    for (const path of configPaths) assert.equal(read(path), renderFlyLaunchToml(path, version), path);
});

test('the dashboard config pulls the image tagged with the root package version', () => {
    const toml = read('fly.toml');
    const image = /^\[build\]\n  image = "([^"]+)"$/m.exec(toml)?.[1];
    assert.equal(image, `docker.io/propr/app:${version}`);
    assert.doesNotMatch(toml, /^\s*dockerfile\s*=/m);
});

test('the source config builds the app Dockerfile from the checkout', () => {
    const path = FLY_LAUNCH_SOURCE_CONFIG;
    const toml = read(path);
    const dockerfile = /^  dockerfile = "([^"]+)"$/m.exec(toml)?.[1];
    assert.ok(dockerfile, 'dockerfile is set');
    const resolved = posix.join(posix.dirname(path), dockerfile);
    assert.equal(resolved, FLY_LAUNCH_DOCKERFILE);
    assert.ok(existsSync(new URL(resolved, root)));
    assert.doesNotMatch(toml, /^\s*image\s*=/m);
});

for (const path of configPaths) test(`${path} sizes a Free Plan Machine: 512 MB plus 512 MB swap`, () => {
    const toml = read(path);
    assert.match(toml, /^swap_size_mb = 512$/m);
    assert.match(toml, /^\[\[vm\]\]\n(?:\s*#.*\n)*  size = "shared-cpu-1x"\n  memory = "512mb"$/m);
});

test('propr deploy fly keeps its own 1 GB sizing', () => {
    assert.equal(FLY_DEFAULTS.memoryMb, 1024);
});

test('the two configs have the same settings after the build table', () => {
    const [primary, nested] = configPaths.map(read);
    const runtimeSettings = (toml: string) => toml.slice(toml.indexOf('[processes]'));
    assert.equal(runtimeSettings(nested), runtimeSettings(primary));
});

for (const path of configPaths) test(`${path} holds no secrets and no account-specific values`, () => {
    const toml = read(path);
    assert.doesNotMatch(toml, /^app\s*=/m);
    assert.doesNotMatch(toml, /^primary_region\s*=/m);
    for (const spec of FLY_GENERATED_SECRETS) assert.ok(!toml.includes(spec.name), spec.name);
    for (const key of FLY_LAUNCH_BOOT_ENV_KEYS) assert.ok(!(key in flyLaunchEnv()), `${key} is derived or chosen at boot`);
    assert.doesNotMatch(toml, /fly\.dev/);
    assert.match(toml, /auto_start_machines = true/);
    assert.match(toml, /auto_stop_machines = "off"/);
    assert.match(toml, /min_machines_running = 0/);
    assert.match(toml, /\[\[restart\]\][^[]*policy = "on-failure"\n  retries = 10/);
    assert.doesNotMatch(toml, /^\s*PROPR_IDLE_SHUTDOWN(?:_AFTER)?\s*=/m);
});

test('env at boot matches what propr deploy fly sets for the same app', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fly-launch-layout-'));
    try {
        const store = createLaunchStore(join(dir, 'fly-launch'));
        const env: NodeJS.ProcessEnv = { ...flyLaunchEnv(), FLY_APP_NAME: 'my-propr' };
        applyLaunchEnv(env, store, readLaunchConfig(store), { mcp: true, keyExists: () => false });
        for (const key of ['FLY_APP_NAME', 'PROPR_FLY_LAUNCH', 'PROPR_FLY_EXIT_STOPS_MACHINE']) delete env[key];
        const plan: FlyDeployPlan = { ...flyLaunchPlan(), app: 'my-propr' };
        assert.deepEqual(env, buildAppEnv(plan));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('the entry runs Redis with the CLI flags and starts the launch entry', () => {
    const script = read(FLY_LAUNCH_ENTRYPOINT);
    assert.ok(script.includes(`--bind 127.0.0.1 --port "$redis_port" --dir "$redis_dir" ${FLY_REDIS_PERSISTENCE_FLAGS} "$@" &`));
    assert.match(script, /^\s*node dist\/src\/flyLaunch\.js &$/m);
    // A rollback's restore-only boot (#4118) runs in place of ProPR, with Redis up, when its plan is set.
    assert.match(script, /if \[ -n "\$\{PROPR_UPDATE_ROLLBACK:-\}" \]; then\n\s*node dist\/packages\/api\/services\/proprUpdate\/rollbackRestoreMain\.js &\nelse\n\s*node dist\/src\/flyLaunch\.js &\nfi\napp_pid=\$!/);
    for (const path of configPaths) assert.ok(read(path).includes(`  app = ${JSON.stringify(FLY_LAUNCH_PROCESS_COMMAND)}\n`), path);
    const dockerfile = read(FLY_LAUNCH_DOCKERFILE);
    assert.match(dockerfile, new RegExp(`COPY ${FLY_LAUNCH_ENTRYPOINT} \\./${FLY_LAUNCH_ENTRYPOINT}`));
    assert.match(dockerfile, /apk add --no-cache [^\n]* valkey valkey-cli valkey-lua /);
});

test('the entry loads the Valkey Lua module when the image has it, and the image build checks EVAL (#4131)', () => {
    const script = read(FLY_LAUNCH_ENTRYPOINT);
    assert.match(script, /^lua_module=\/usr\/lib\/valkey\/modules\/lua\.so$/m);
    assert.match(script, /^\[ -f "\$lua_module" \] && set -- --loadmodule "\$lua_module"$/m);
    const dockerfile = read(FLY_LAUNCH_DOCKERFILE);
    const copy = dockerfile.indexOf(`COPY ${FLY_LAUNCH_ENTRYPOINT} `);
    const check = dockerfile.indexOf(`sh ${FLY_LAUNCH_ENTRYPOINT} --check-redis`);
    assert.ok(copy >= 0 && check > copy, 'the build runs the Redis check after copying the entry');
});

const stubValkey = (dir: string, evalReply: string): NodeJS.ProcessEnv => {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    // valkey-server stays up until killed; valkey-cli answers PING and EVAL, and SHUTDOWN stops the server.
    writeFileSync(join(bin, 'valkey-server'), `#!/bin/sh\necho "$@" > "${dir}/server-args"\necho $$ > "${dir}/server-pid"\nexec sleep 30\n`, { mode: 0o755 });
    writeFileSync(join(bin, 'valkey-cli'), [
        '#!/bin/sh',
        'case "$*" in',
        '  *" ping") echo PONG ;;',
        `  *" EVAL return 1 0") echo ${JSON.stringify(evalReply)} ;;`,
        `  *" shutdown nosave") kill "$(cat "${dir}/server-pid")" ;;`,
        '  *) echo unexpected "$*" >&2; exit 2 ;;',
        'esac',
        '',
    ].join('\n'), { mode: 0o755 });
    return { ...process.env, PATH: `${bin}:${process.env.PATH}`, DATA_DIR: join(dir, 'data'), REDIS_PORT: '6390' };
};

for (const [reply, status] of [['1', 0], ["ERR Could not find scripting engine 'lua'", 1]] as const) {
    test(`--check-redis exits ${status} when EVAL replies ${JSON.stringify(reply)} and does not start ProPR`, () => {
        const dir = mkdtempSync(join(tmpdir(), 'fly-launch-check-'));
        try {
            const result = spawnSync('sh', [FLY_LAUNCH_ENTRYPOINT, '--check-redis'], {
                cwd: new URL('.', root).pathname, env: stubValkey(dir, reply), encoding: 'utf8', timeout: 20_000,
            });
            assert.equal(result.status, status, result.stderr);
            if (status) assert.match(result.stderr, /cannot run Lua scripts/);
            assert.doesNotMatch(result.stderr, /flyLaunch\.js/);
            assert.match(readFileSync(join(dir, 'server-args'), 'utf8'), new RegExp(`--port 6390 --dir ${join(dir, 'data', 'redis')} ${FLY_REDIS_PERSISTENCE_FLAGS}`));
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
}

test('the default process starts the entrypoint and fails if the image is missing it', () => {
    const command = JSON.parse(/^  app = ("[^"]+")$/m.exec(read('fly.toml'))![1]);
    const dir = mkdtempSync(join(tmpdir(), 'fly-launch-process-'));
    try {
        const missing = spawnSync('sh', ['-c', command], { cwd: dir, encoding: 'utf8' });
        assert.ok(missing.status && missing.status > 0);
        assert.ok(missing.stderr.includes(FLY_LAUNCH_ENTRYPOINT));

        const entry = join(dir, FLY_LAUNCH_ENTRYPOINT);
        mkdirSync(dirname(entry), { recursive: true });
        writeFileSync(entry, 'echo started\nexit 3\n');
        const present = spawnSync('sh', ['-c', command], { cwd: dir, encoding: 'utf8' });
        assert.equal(present.status, 3, 'the entry exit code is the container exit code');
        assert.equal(present.stdout.trim(), 'started');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('in the one-container launch an idle exit is the stop; the CLI layout still needs its token', () => {
    const machine = { FLY_MACHINE_ID: 'm1', FLY_APP_NAME: 'my-propr' };
    assert.equal(resolveFlyMachineStop({ ...machine, PROPR_FLY_EXIT_STOPS_MACHINE: '1' }).kind, 'not_fly');
    assert.equal(resolveFlyMachineStop(machine).kind, 'unavailable');
});
