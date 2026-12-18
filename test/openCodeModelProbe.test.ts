import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import type { Sprite } from '@fly/sprites';
import { createOpenCodeModelDiscovery } from '../packages/api/services/openCodeModelDiscovery.ts';
import { buildOpenCodeModelProbeSpec, runRemoteOpenCodeModelProbe } from '../packages/core/src/agents/impl/openCodeModelProbe.ts';
import { flyConfig } from '../packages/core/src/agents/runtime/fly/config.ts';
import { prepareLaunch } from '../packages/core/src/agents/runtime/fly/launch.ts';
import { AGENT, RUN } from '../packages/core/src/agents/runtime/fly/wrapper.ts';
import { prepareSpriteRun, validateSpriteRun } from '../packages/core/src/agents/runtime/sprites/spritesRun.ts';
import { closeConnection } from '../packages/core/src/db/connection.ts';
import { closeConnection as closeBuiltConnection } from '@propr/core';
import type { AgentConfig } from '../packages/core/src/agents/types.ts';
import type { ExecutionResult } from '../packages/core/src/claude/docker/dockerExecutor.ts';

after(async () => { await Promise.all([closeConnection(), closeBuiltConnection()]); });

const agent: AgentConfig = {
    id: 'myopencode', alias: 'myopencode', type: 'opencode', enabled: true, runtime: 'sprites',
    dockerImage: 'propr/agent:test', configPath: '~/.config/opencode', supportedModels: [],
    envVars: {
        OPENAI_API_KEY: 'synthetic-provider-only-key',
        GH_TOKEN: 'synthetic-github-private-key',
        PROPR_FLY_API_TOKEN: 'synthetic-runtime-private-key',
        BASH_ENV: '/synthetic/untrusted-shell',
        XDG_DATA_HOME: '/synthetic/wrong-store',
    },
};
const storeroo = async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'propr-model-probe-'));
    const config = path.join(dir, 'config'), data = path.join(dir, 'data');
    await Promise.all([fs.mkdir(config), fs.mkdir(data)]);
    await fs.writeFile(path.join(data, 'auth.json'), JSON.stringify({ openai: { type: 'oauth', access: 'synthetic-configured-login-token' } }));
    return { dir, config, data };
};
const result = (data: Partial<ExecutionResult> = {}): ExecutionResult => ({
    stdout: 'openai/gpt-5.5\nopenrouter/vendor/model\nopenai/gpt-5.5\nlog with unexpected token\nhttps://internal.invalid/secret\n',
    stderr: 'raw probe diagnostics',
    exitCode: 0,
    messageTimestamps: new Map(),
    timedOut: false,
    ...data,
});

test('both real remote launch assemblers stage the canonical store without repository access or credential return', async t => {
    const stores = await storeroo();
    t.after(() => fs.rm(stores.dir, { recursive: true, force: true }));
    const spec = buildOpenCodeModelProbeSpec(agent, stores);
    assert.deepEqual(spec.workspace, { mode: 'none', hostPath: '', containerPath: '/home/node/workspace', readOnly: true });
    assert.equal(spec.network.mode, 'none');
    assert.equal(spec.mcpGrant, undefined);
    assert.ok(spec.mounts.every(mount => mount.type === 'bind' && mount.credentialStore && mount.readOnly));
    const environment = Object.fromEntries(spec.env.map(item => [item.name, item.value]));
    for (const name of ['GH_TOKEN', 'PROPR_FLY_API_TOKEN', 'BASH_ENV']) assert.equal(environment[name], undefined);
    assert.equal(environment.OPENAI_API_KEY, 'synthetic-provider-only-key');
    assert.equal(environment.XDG_DATA_HOME, '/tmp/propr-opencode-models-data');
    assert.match(spec.args[2], /exec opencode models --standalone/);

    const launch = { spec, options: { timeout: 55_000 }, token: 'synthetic-sprite-control-token', inputPath: '/opt/propr/inbox/probe.json' };
    const validated = validateSpriteRun(launch);
    assert.ok(validated.credentials.every(store => store.readOnly));
    let spriteInput!: { transport: string[]; files: Array<[string, string, boolean]>; agent: { outputs: string[] } };
    const sprite: Partial<Sprite> = { filesystem: () => ({
        writeFile: async (_path: string, input: string) => { spriteInput = JSON.parse(input); },
    }) as ReturnType<Sprite['filesystem']> };
    const preparedSprite = prepareSpriteRun(launch, validated);
    await preparedSprite.upload(sprite as Sprite);
    assert.deepEqual(spriteInput.transport.slice(0, 2), ['/usr/bin/unshare', '--net']);
    assert.deepEqual(spriteInput.agent.outputs, []);
    assert.deepEqual(spriteInput.files.map(file => file[0]), ['1/auth.json']);
    // No export or credential update on completion.
    await preparedSprite.commit({} as Sprite);

    const { launch: machine, credentialPath, credentialRecovery, commit } = prepareLaunch(spec, { timeout: 55_000 }, flyConfig({
        PROPR_FLY_APP: 'synthetic-agents', PROPR_FLY_API_TOKEN: 'synthetic-fly-control-token',
        PROPR_FLY_IMAGE: 'registry.fly.io/synthetic@sha256:test',
    }));
    assert.equal(credentialPath, undefined);
    assert.deepEqual(credentialRecovery(), []);
    const input = JSON.parse(Buffer.from(machine.config.files.find(file => file.guest_path === RUN + '/input')!.raw_value, 'base64').toString());
    assert.deepEqual(input.command.slice(0, 2), ['/usr/bin/unshare', '--net']);
    assert.ok(machine.config.files.some(file => file.guest_path === '/home/node/.local/share/opencode-source/auth.json'));
    assert.equal(machine.config.auto_destroy, true);
    await commit({} as Parameters<typeof commit>[0], 'synthetic-probe');
    assert.match(await fs.readFile(path.join(stores.data, 'auth.json'), 'utf8'), /synthetic-configured-login-token/);
});

const exec = promisify(execFile);

async function runAssembledGuestProbe(stores: Awaited<ReturnType<typeof storeroo>>) {
    const { launch, credentialRecovery } = prepareLaunch(buildOpenCodeModelProbeSpec(agent, stores), {}, flyConfig({
        PROPR_FLY_APP: 'synthetic-agents', PROPR_FLY_API_TOKEN: 'synthetic-fly-control-token',
        PROPR_FLY_IMAGE: 'registry.fly.io/synthetic@sha256:test',
    }));
    assert.deepEqual(credentialRecovery(), []);
    const guest = path.join(stores.dir, 'guest');
    const mount = (value: string) => value.replaceAll('/home/node/', `${guest}/`);
    for (const file of launch.config.files.filter(file => file.guest_path.startsWith('/home/node/'))) {
        const local = mount(file.guest_path);
        await fs.mkdir(path.dirname(local), { recursive: true });
        await fs.writeFile(local, Buffer.from(file.raw_value, 'base64'), { mode: 0o400 });
    }
    const bin = path.join(stores.dir, 'bin');
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, 'opencode'), `#!/bin/bash
set -eu
if [ "$1" = --version ]; then echo 'opencode v2.fixture'; exit 0; fi
[ "$*" = 'models --standalone' ]
for file in auth.json account.json; do
  if [ -f "opencode/$file" ]; then cat "opencode/$file"; else echo 'null'; fi
done
`, { mode: 0o700 });
    const raw = launch.config.files.find(file => file.guest_path === AGENT)!.raw_value;
    const { argv, env } = JSON.parse(Buffer.from(raw, 'base64').toString()) as { argv: string[]; env: NodeJS.ProcessEnv };
    // Materialize the real broker files and run the real guest shell. Remap
    // only its fixed guest paths into the fixture; the fake CLI never dials out.
    assert.equal(argv[0], '/home/node/opencode-entrypoint.sh');
    const result = await exec(argv[1], argv.slice(2).map(mount), { env: {
        PATH: `${bin}:/usr/bin:/bin`, OPENCODE_CONFIG_DIR: mount(env.OPENCODE_CONFIG_DIR!),
        XDG_DATA_HOME: path.join(stores.dir, 'disposable-data'),
    } });
    return result.stdout.trim().split('\n').map(line => JSON.parse(line)?.fixture);
}

for (const [layout, separate, nested, expected] of [
    ['separate only', ['separate-auth', 'separate-account'], [], ['separate-auth', 'separate-account']],
    ['nested only', [], ['nested-auth', 'nested-account'], ['nested-auth', 'nested-account']],
    ['both, with one missing file', ['separate-auth'], ['nested-auth', 'nested-account'], ['separate-auth', 'nested-account']],
] as const) {
    test(`the assembled OpenCode guest reads the saved ${layout} login`, async t => {
        const stores = await storeroo();
        t.after(() => fs.rm(stores.dir, { recursive: true, force: true }));
        await fs.unlink(path.join(stores.data, 'auth.json'));
        const fallback = path.join(stores.config, 'xdg-data/opencode');
        await fs.mkdir(fallback, { recursive: true });
        for (const [dir, values] of [[stores.data, separate], [fallback, nested]] as const) {
            for (const [i, value] of values.entries()) {
                await fs.writeFile(path.join(dir, i === 0 ? 'auth.json' : 'account.json'), `${JSON.stringify({ fixture: value })}\n`);
            }
        }
        assert.deepEqual(await runAssembledGuestProbe(stores), expected);
    });
}

test('only parsed model identifiers are returned and timeout/nonzero native errors do not fall back', async t => {
    const stores = await storeroo();
    t.after(() => fs.rm(stores.dir, { recursive: true, force: true }));
    let invocations = 0;
    for (const runtime of ['sprites', 'fly-machines']) {
        const models = await runRemoteOpenCodeModelProbe({ ...agent, runtime }, stores, {
            run: async (config, spec, options) => {
                invocations++;
                assert.equal(config?.runtime, runtime);
                assert.equal(spec.workspace.mode, 'none');
                assert.equal(options.timeout, 55_000);
                assert.ok(options.signal);
                return result();
            },
        });
        assert.deepEqual(models, ['opencode-openai/gpt-5.5', 'opencode-openrouter/vendor/model']);
    }
    assert.equal(invocations, 2);
    await assert.rejects(runRemoteOpenCodeModelProbe(agent, stores, {
        run: async () => result({ timedOut: true }),
    }), /timed out/);
    await assert.rejects(runRemoteOpenCodeModelProbe(agent, stores, {
        run: async () => result({ exitCode: 1, stderr: 'synthetic-native-secret' }),
    }), (error: Error) => !error.message.includes('synthetic-native-secret') && error.message.includes('could not list'));
});

test('refuses a credential database rather than returning a catalog from a stale auth file', async t => {
    const stores = await storeroo();
    t.after(() => fs.rm(stores.dir, { recursive: true, force: true }));
    const nested = path.join(stores.config, 'xdg-data/opencode');
    await fs.mkdir(nested, { recursive: true });
    for (const dir of [stores.data, nested]) {
        const db = path.join(dir, 'opencode.db');
        await fs.writeFile(db, 'synthetic database placeholder');
        await assert.rejects(runRemoteOpenCodeModelProbe(agent, stores, {
            run: async () => assert.fail('database-backed credentials were not supported by the remote broker'),
        }), /Remote discovery supports file-based OpenCode logins only/);
        await fs.unlink(db);
    }
});

test('remote discovery shares the invocation, times out the caller and holds admission through cleanup', async () => {
    const abort = new AbortController();
    const completion = Promise.withResolvers<string[]>();
    let starts = 0;
    const discover = createOpenCodeModelDiscovery({
        localModels: async () => assert.fail('Docker-less probe attempted local launch'),
        dockerAvailable: () => false,
        resolveRuntime: async () => 'sprites',
        resolveStores: () => ({ config: '/synthetic/config' }),
        deadline: () => abort.signal,
        runRemote: (_config, _stores, opts) => {
            starts++;
            assert.equal(opts?.signal, abort.signal);
            return completion.promise;
        },
    });
    const first = discover(agent);
    const second = discover(agent);
    const rejected = Promise.all([assert.rejects(first, /timed out/), assert.rejects(second, /timed out/)]);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(starts, 1);
    abort.abort();
    await rejected;
    await assert.rejects(discover({ ...agent, id: 'different' }), /Another remote OpenCode model check/);
    assert.equal(starts, 1);
    completion.resolve([]);
});
