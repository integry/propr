import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { closeConnection } from '../packages/core/src/db/connection.ts';
import { agentRunNetwork } from '../packages/core/src/agents/runtime/agentRunSpec.ts';
import type { AgentRunSpec } from '../packages/core/src/agents/runtime/types.ts';
import { FlyMachinesRuntime } from '../packages/core/src/agents/runtime/flyMachinesRuntime.ts';
import { SpritesRuntime } from '../packages/core/src/agents/runtime/spritesRuntime.ts';
import { prepareLaunch } from '../packages/core/src/agents/runtime/fly/launch.ts';
import { flyConfig } from '../packages/core/src/agents/runtime/fly/config.ts';
import type { MachineLaunch, MachinesApi } from '../packages/core/src/agents/runtime/fly/api.ts';
import { RUN } from '../packages/core/src/agents/runtime/fly/wrapper.ts';
import { buildPiRunSpec } from '../packages/core/src/agents/impl/utils/piDockerArgsBuilder.js';
import { buildPiAuthCheckRunSpec } from '../packages/core/src/agents/impl/utils/piAuthCheck.js';
import { buildPiModelDiscoveryRunSpec } from '../packages/core/src/agents/impl/utils/piModelDiscovery.js';
import { buildAntigravityRunSpec } from '../packages/core/src/agents/impl/utils/antigravityDockerArgsBuilder.js';
import { assembleVibeRunSpec } from '../packages/core/src/agents/impl/utils/vibeRunSpec.ts';
import { buildOpenCodeRunSpec } from '../packages/core/src/agents/impl/openCodeUtils.ts';
import { readVibeExportTokenUsage, VIBE_CONTAINER_RUNTIME_HOME } from '../packages/core/src/agents/impl/utils/vibeExportUsage.ts';
import { readSpritesCliPins } from '../packages/core/src/agents/runtime/sprites/spritesCliPins.ts';
import { spritesCliVersionRefusal, spritesProvidedCliVersion } from '../packages/core/src/agents/runtime/sprites/spritesCliVersions.ts';
import { agentRunNetworkPolicy, agentRunSpecNetworkPolicy } from '../packages/core/src/agents/runtime/agentRunNetworkPolicy.ts';
import { agentCommandModel, agentModelEgressHosts, baseEgressAllowlist } from '../packages/core/src/network/egressAllowlist.ts';
import { SCRATCH_WORKSPACE_SCRIPT, WORKSPACE_TRANSPORT_RESULT_DIR as RESULT, WORKSPACE_TRANSPORT_SCRIPT, WORKSPACE_TRANSPORT_TOKEN_ENV } from '../packages/core/src/git/workspaceTransportScript.ts';
import type { AgentConfig } from '../packages/core/src/agents/types.ts';
import { storeFileSecrets } from '../packages/core/src/agents/runtime/remoteRunSecrets.ts';
import { FakeSprites } from './helpers/fakeSprites.ts';

after(closeConnection);

const flyToken = 'FlyV1 synthetic-worker-credential';
const flyEnv = { PROPR_FLY_APP: 'agents', PROPR_FLY_API_TOKEN: flyToken, PROPR_FLY_IMAGE: 'registry.fly.io/agents@sha256:test' };
const spritesToken = 'test-org-secret';
const mistralKey = 'synthetic-mistral-key-0123456789';
const openRouterKey = 'sk-or-synthetic-0123456789abcdef';
const exported = JSON.stringify({ usage: { input_tokens: 1200, output_tokens: 300, cached_input_tokens: 200 } });
const cloneWorkspace = { hostPath: '/unused', containerPath: '/home/node/workspace', readOnly: false, mode: 'clone' as const,
    clone: { remote: 'unused', baseRef: 'base', baseCommit: '0123', branch: 'test', resultDir: RESULT, script: WORKSPACE_TRANSPORT_SCRIPT } };
const noPackages = async () => [];

function scratch(t: { after(fn: () => void): void }, prefix: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

/** The clone spec the workspace transport hands a remote runtime: no workspace or git binds. */
function asCloneSpec(spec: AgentRunSpec): AgentRunSpec {
    return { ...spec, workspace: cloneWorkspace, mounts: spec.mounts.filter(m => m.purpose !== 'workspace' && m.purpose !== 'git') };
}

function agentConfig(type: AgentConfig['type'], configPath: string): AgentConfig {
    return { type, id: type, enabled: true, alias: type, dockerImage: 'propr/agent', configPath, supportedModels: [] } as AgentConfig;
}

/** Vibe's task spec as VibeAgent builds it: the agent configuration's ~/.vibe, the prompt file, the runtime home and the key env file. */
function vibeSpec(t: { after(fn: () => void): void }, { keyInStore = false } = {}) {
    const root = scratch(t, 'remote-vibe-');
    const configPath = path.join(root, 'vibe-config');
    fs.mkdirSync(configPath);
    fs.writeFileSync(path.join(configPath, 'config.toml'), 'active_model = "devstral"\n');
    fs.writeFileSync(path.join(configPath, 'unrelated.log'), 'private');
    // Vibe's own API-key fallback: the key only in the store's .env, not in the run's env file.
    if (keyInStore) fs.writeFileSync(path.join(configPath, '.env'), `# Vibe\nexport MISTRAL_API_KEY="${mistralKey}"\n`);
    const prompt = path.join(root, 'prompt.txt');
    fs.writeFileSync(prompt, 'Fix the issue');
    const runtimeHome = path.join(root, 'runtime-home');
    fs.mkdirSync(runtimeHome);
    const envFile = path.join(root, 'agent.env');
    fs.writeFileSync(envFile, `${keyInStore ? '' : `MISTRAL_API_KEY=${mistralKey}\n`}GH_TOKEN=synthetic-github-token\n`);
    const spec = assembleVibeRunSpec({
        config: agentConfig('vibe', configPath), name: 'vibe-task', mode: 'execute', worktreePath: root, repositoryInspection: false, gitMountArgs: [],
        configMountArgs: ['-v', `${configPath}:/home/node/.vibe:ro`], promptMountArgs: ['-v', `${prompt}:/home/node/propr-prompt.txt:ro`],
        runtimeHomeMountArgs: ['-v', `${runtimeHome}:${VIBE_CONTAINER_RUNTIME_HOME}:rw`], envFilePath: envFile,
        envVars: ['-e', 'PROPR_AGENT_TYPE=vibe', '-e', `VIBE_RUNTIME_HOME=${VIBE_CONTAINER_RUNTIME_HOME}`],
        cliArgs: ['--output', 'streaming', '--prompt-file', '/home/node/propr-prompt.txt'],
    });
    return { spec: asCloneSpec(spec), runtimeHome, configPath };
}

/** OpenCode's task spec as OpenCodeAgent builds it: the agent configuration's config store and its data store of logins. */
function openCodeSpec(t: { after(fn: () => void): void }, model = 'openrouter/anthropic/claude-sonnet-4.5',
    configFile: [string, string] = ['opencode.json', '{"$schema":"https://opencode.ai/config.json"}']) {
    const root = scratch(t, 'remote-opencode-');
    const configPath = path.join(root, 'config');
    const dataPath = path.join(root, 'data');
    fs.mkdirSync(configPath);
    fs.mkdirSync(dataPath);
    fs.writeFileSync(path.join(configPath, configFile[0]), configFile[1]);
    fs.writeFileSync(path.join(dataPath, 'auth.json'), JSON.stringify({ openrouter: { type: 'api', key: openRouterKey } }));
    fs.writeFileSync(path.join(dataPath, 'storage.db'), 'private');
    const spec = buildOpenCodeRunSpec({ config: agentConfig('opencode', configPath), configPath, dataPath, worktreePath: root, githubToken: 'synthetic-github-token',
        gitMountArgs: [], issueNumber: 1, modelName: model, ensureConfigPath: () => {} });
    return { spec: asCloneSpec(spec), configPath, dataPath };
}

const launchFile = (launch: MachineLaunch, guestPath: string) => launch.config.files.find(file => file.guest_path === guestPath);
const decoded = (launch: MachineLaunch, guestPath: string) => Buffer.from(launchFile(launch, guestPath)!.raw_value, 'base64').toString();

test('Fly Machines and Sprites accept all six agents and refuse unknown types', () => {
    const fly = new FlyMachinesRuntime({} as MachinesApi, flyEnv, noPackages);
    const sprites = new SpritesRuntime(new FakeSprites(), { PROPR_SPRITES_TOKEN: spritesToken }, undefined, noPackages);
    const spec = (agentType: AgentRunSpec['profile']['agentType']) => ({ profile: { agentType, image: 'propr/agent' } }) as AgentRunSpec;
    for (const type of ['claude', 'codex', 'vibe', 'opencode', 'antigravity', 'pi'] as const) {
        assert.equal(fly.unsupportedAgentConfig(null, spec(type)), undefined, type);
        assert.equal(sprites.unsupportedAgentConfig({ type }, spec(type)), undefined, type);
    }
    assert.match(fly.unsupportedAgentConfig(null, spec('unknown' as AgentConfig['type']))!, /Fly Machines supports/);
    assert.match(sprites.unsupportedAgentConfig(null, spec('unknown' as AgentConfig['type']))!, /unsupported agent type/);
});

test('Sprites run the Dockerfile.agent pins of OpenCode and Vibe and refuse any other CLI version', () => {
    const dockerfile = fs.readFileSync('Dockerfile.agent', 'utf8');
    const pins = readSpritesCliPins();
    for (const name of ['OPENCODE_CLI_VERSION', 'VIBE_CLI_VERSION', 'VIBE_PYTHON_VERSION'] as const) {
        assert.match(dockerfile, new RegExp(`^ARG ${name}=${pins[name].replaceAll('.', '\\.')}$`, 'm'), name);
    }
    assert.match(dockerfile, new RegExp(`^FROM --platform=\\$\\{AGENT_PLATFORM\\} ghcr\\.io/astral-sh/uv:${pins.UV_VERSION.replaceAll('.', '\\.')}@sha256:[a-f0-9]{64} AS uv-pinned$`, 'm'));
    assert.equal(spritesProvidedCliVersion('opencode', pins), pins.OPENCODE_CLI_VERSION);
    assert.equal(spritesProvidedCliVersion('vibe', pins), pins.VIBE_CLI_VERSION);
    assert.equal(spritesCliVersionRefusal({ type: 'vibe' }, pins), undefined);
    assert.match(spritesCliVersionRefusal({ type: 'opencode', alias: 'oc', cliVersionType: 'specific', cliVersion: '0.0.1' }, pins)!,
        new RegExp(`runs only opencode CLI ${pins.OPENCODE_CLI_VERSION.replaceAll('.', '\\.')}`));
});

test('Sprite setup installs and verifies the pinned OpenCode and Vibe CLIs and their entrypoints before the clean checkpoint', () => {
    const setup = fs.readFileSync('scripts/sprites-agent-setup.sh', 'utf8');
    assert.match(setup, /pin_npm_cli "\$opencode_package" "\$OPENCODE_CLI_VERSION" opencode/);
    // The same OpenCode package as Dockerfile.agent, for the pin and for a series 1 version.
    const dockerfile = fs.readFileSync('Dockerfile.agent', 'utf8');
    const choice = (text: string) => text.match(/case "\$OPENCODE_CLI_VERSION" in 1\.\*\).*?esac/)![0];
    const pick = (text: string, variable: string, version: string) => spawnSync('bash', ['-c', `${choice(text)}; echo "$${variable}"`],
        { encoding: 'utf8', env: { ...process.env, OPENCODE_CLI_VERSION: version } }).stdout.trim();
    for (const version of [readSpritesCliPins().OPENCODE_CLI_VERSION, '1.14.0']) {
        assert.ok(pick(setup, 'opencode_package', version), version);
        assert.equal(pick(setup, 'opencode_package', version), pick(dockerfile, 'package', version), version);
    }
    assert.match(setup, /pin_uv "\$UV_VERSION"\npin_vibe "\$VIBE_CLI_VERSION" "\$VIBE_PYTHON_VERSION"/);
    assert.match(setup, /uv" tool install --force --python "\$python" "mistral-vibe==\$version"/);
    assert.match(setup, /installed_version su-exec node "\$bin_dir\/vibe" \| grep -qF "\$version"/);
    assert.match(setup, /opencode-entrypoint\.sh vibe-entrypoint\.sh pi-entrypoint\.sh; do/);
    assert.match(setup, /install -m 0755 "\$source_dir\/opencode-run\.sh" \/usr\/local\/bin\/opencode-run/);
    const listed = spawnSync('bash', ['-c', 'source scripts/sprites-agent-setup.sh; declare -F pin_uv pin_vibe'], { encoding: 'utf8' });
    assert.equal(listed.status, 0, listed.stderr);
});

test('Fly: a Vibe run gets its configured files, prompt and runtime home in the Machine, and its usage export back', async t => {
    const { spec, runtimeHome } = vibeSpec(t);
    const prepared = prepareLaunch(spec, {}, flyConfig(flyEnv));
    const { launch } = prepared;
    assert.equal(decoded(launch, '/home/node/.vibe/config.toml'), 'active_model = "devstral"\n');
    assert.ok(!launch.config.files.some(file => file.guest_path.endsWith('unrelated.log')), 'only the Vibe manifest files travel');
    assert.equal(decoded(launch, '/home/node/propr-prompt.txt'), 'Fix the issue');
    assert.equal(launchFile(launch, '/home/node/propr-prompt.txt')!.mode, 0o644);
    const input = JSON.parse(decoded(launch, RUN + '/input'));
    assert.ok(input.directories.includes(VIBE_CONTAINER_RUNTIME_HOME));
    assert.equal(input.credentialPath, undefined, 'Vibe refreshes nothing, so nothing is pending write-back');
    const agent = JSON.parse(decoded(launch, '/opt/propr/fly-agent.json'));
    assert.equal(agent.argv[0], '/home/node/vibe-entrypoint.sh');
    assert.equal(agent.env.MISTRAL_API_KEY, mistralKey);
    assert.ok(prepared.secrets.includes(mistralKey), 'the Mistral key is redacted from the output');

    const exports: string[] = [];
    const api = {
        async exec(_id: string, args: string[]) {
            assert.deepEqual(args.slice(0, 2), ['su-exec', 'node']);
            exports.push(args.at(-1)!);
            return { exit_code: 0, stdout: JSON.stringify([Date.now(), Buffer.from(exported).toString('base64')]) };
        },
    } as unknown as MachinesApi;
    await prepared.collectRuntimeFiles(api, 'machine');
    assert.deepEqual(exports, [VIBE_CONTAINER_RUNTIME_HOME + '/propr-export/export.json']);
    assert.deepEqual(readVibeExportTokenUsage(runtimeHome), { input_tokens: 1000, output_tokens: 300, cache_read_input_tokens: 200 });
});

test('Fly: an OpenCode run gets both configured stores, redacts the provider key and writes rotated logins back', async t => {
    const { spec, dataPath } = openCodeSpec(t);
    const prepared = prepareLaunch(spec, { stdinData: 'Fix the issue' }, flyConfig(flyEnv));
    const { launch } = prepared;
    assert.equal(decoded(launch, '/home/node/.config/opencode/opencode.json'), '{"$schema":"https://opencode.ai/config.json"}');
    assert.match(decoded(launch, '/home/node/.local/share/opencode-source/auth.json'), /openrouter/);
    assert.ok(!launch.config.files.some(file => file.guest_path.endsWith('storage.db')), 'only the OpenCode manifest files travel');
    const agent = JSON.parse(decoded(launch, '/opt/propr/fly-agent.json'));
    assert.equal(agent.argv[0], '/home/node/opencode-entrypoint.sh');
    assert.deepEqual(agent.argv.slice(1, 3), ['opencode-run', '--format']);
    assert.ok(prepared.secrets.includes(openRouterKey), 'the stored provider key is redacted from the output');
    const input = JSON.parse(decoded(launch, RUN + '/input'));
    assert.match(input.credentialPath, /\/home\/node\/\.local\/share\/opencode-source/);

    const rotated = JSON.stringify({ openrouter: { type: 'api', key: 'sk-or-rotated-0123456789abcdef' } });
    const exports: string[] = [];
    const api = {
        async exec(_id: string, args: string[]) {
            const file = args.at(-1)!;
            exports.push(file);
            if (file !== '/home/node/.local/share/opencode-source/auth.json') return { exit_code: 0, stdout: 'null' };
            return { exit_code: 0, stdout: JSON.stringify([Date.now() + 1000, Buffer.from(rotated).toString('base64')]) };
        },
    } as unknown as MachinesApi;
    await prepared.commit(api, 'machine');
    assert.ok(exports.includes('/home/node/.local/share/opencode-source/account.json'));
    assert.equal(fs.readFileSync(path.join(dataPath, 'auth.json'), 'utf8'), rotated);
});

/** A full Fly run of `spec` whose agent prints `key`: the captured output must carry only the redaction. */
async function assertFullFlyRunRedacts(spec: AgentRunSpec, key: string, { keyInEnv = false } = {}) {
    let launch: MachineLaunch | undefined;
    let started = false;
    const filesRead: string[] = [];
    const api: MachinesApi = {
        async create(value: MachineLaunch) { launch = value; return 'machine'; },
        async logs() { throw new Error('no live logs'); },
        async exec(_id: string, args: string[]) {
            if (args[0] === '/usr/bin/touch') { started = true; return { stdout: '', exit_code: 0 }; }
            if (args[0] === 'su-exec') return { stdout: 'null', exit_code: 0 };
            if (args[0] === '/bin/rm' || args[0] === '/bin/mv') return { stdout: '', exit_code: 0 };
            const [op, file, offset, length] = args.slice(3);
            if (op === 'probe') return { stdout: started ? 'exited 0\n0\n' : 'ready\n0', exit_code: 0 };
            const files: Record<string, Buffer> = {
                [RUN + '/stdout']: Buffer.from(`{"type":"text","part":{"text":"used ${key}"}}\n`), [RUN + '/stderr']: Buffer.alloc(0),
                [RUN + '/workspace/status']: Buffer.from('bundle test'), [RUN + '/workspace/result.bundle']: Buffer.from([1]),
            };
            filesRead.push(file);
            const data = files[file];
            if (op === 'size') return { stdout: String(data?.length), exit_code: data ? 0 : 44 };
            return { stdout: data!.subarray(+offset, +offset + +length).toString('base64'), exit_code: 0 };
        },
        async signal() {}, async destroy() {}, async gone() { return true; }, async find() { return undefined; },
    } as unknown as MachinesApi;
    const run = new FlyMachinesRuntime(api, flyEnv, noPackages).start(spec, { stdinData: 'Fix the issue' });
    const result = await run.wait();
    assert.equal(result.exitCode, 0);
    assert.ok(!result.stdout.includes(key));
    assert.match(result.stdout, /\[REDACTED\]/);
    if (!keyInEnv) assert.ok(!JSON.stringify(launch!.config.env ?? {}).includes(key), 'the key travels only as a credential file, not in the Machine env');
    if (spec.workspace.mode === 'none') {
        const input = JSON.parse(decoded(launch!, RUN + '/input'));
        assert.equal(input.command[2], SCRATCH_WORKSPACE_SCRIPT);
        assert.equal(input.command[4], spec.workdir);
        assert.ok(!(WORKSPACE_TRANSPORT_TOKEN_ENV in input.transportEnv));
        assert.ok(filesRead.every(file => !file.startsWith(RUN + '/workspace/')));
    }
    await run.release!();
}

test('store files that are not JSON are read as dotenv for the credential values to redact', () => {
    const dotenv = [
        '# Vibe', `export MISTRAL_API_KEY="${mistralKey}"`, "OTHER_TOKEN='synthetic-other-token-0123'",
        'api_key = synthetic-plain-key-0123 # comment', 'ACTIVE_MODEL=devstral-not-a-secret', '',
    ].join('\n');
    assert.deepEqual(storeFileSecrets(Buffer.from(dotenv)), [mistralKey, 'synthetic-other-token-0123', 'synthetic-plain-key-0123']);
    // JSON keeps its key-based reading; a refreshed non-JSON token file is still redacted whole.
    assert.deepEqual(storeFileSecrets('{"access_token":"synthetic-json-token","model":"m"}'), ['synthetic-json-token']);
    assert.deepEqual(storeFileSecrets('opaque-refresh-token-0123\n', true), ['opaque-refresh-token-0123']);
});

test('Fly: a Mistral key only in the store\'s .vibe/.env is redacted from the captured output', async t => {
    const { spec } = vibeSpec(t, { keyInStore: true });
    const prepared = prepareLaunch(spec, { stdinData: 'Fix the issue' }, flyConfig(flyEnv));
    assert.equal(JSON.parse(decoded(prepared.launch, '/opt/propr/fly-agent.json')).env.MISTRAL_API_KEY, mistralKey);
    assert.ok(prepared.secrets.includes(mistralKey));
    await assertFullFlyRunRedacts(spec, mistralKey, { keyInEnv: true });
});

test('Sprites: a Mistral key only in the store\'s .vibe/.env is redacted from the captured output', async t => {
    const { spec } = vibeSpec(t, { keyInStore: true });
    const client = new FakeSprites();
    client.setup = sprite => { sprite.output = `{"role":"assistant","content":"used ${mistralKey}"}\n`; };
    const runtime = new SpritesRuntime(client, { PROPR_SPRITES_TOKEN: spritesToken }, undefined, noPackages);
    t.after(() => runtime.close());
    const run = runtime.start(spec);
    const result = await run.wait();
    assert.equal(result.exitCode, 0);
    assert.equal(JSON.parse(client.created[0].launches[0]).agent.env.MISTRAL_API_KEY, mistralKey);
    assert.ok(!result.stdout.includes(mistralKey), result.stdout);
    assert.match(result.stdout, /\[REDACTED\]/);
    await run.release!();
});

test('Fly Machines and Sprites launch scratch runs without a clone command or token', async t => {
    const { spec } = openCodeSpec(t);
    spec.workspace = { hostPath: '/unused', containerPath: spec.workdir, readOnly: true, kind: 'scratch', mode: 'none' };
    spec.repoSetup = undefined;
    await assertFullFlyRunRedacts(spec, openRouterKey);

    const client = new FakeSprites();
    const runtime = new SpritesRuntime(client, { PROPR_SPRITES_TOKEN: spritesToken }, undefined, noPackages);
    t.after(() => runtime.close());
    const run = runtime.start(spec, { stdinData: 'Reply with OK' });
    assert.equal((await run.wait()).exitCode, 0);
    const upload = JSON.parse(client.created[0].launches[0]);
    assert.equal(upload.transport[2], SCRATCH_WORKSPACE_SCRIPT);
    assert.equal(upload.transport[4], spec.workdir);
    assert.ok(!(WORKSPACE_TRANSPORT_TOKEN_ENV in upload.transportEnv));
    assert.equal(upload.stdin, 'Reply with OK');
    assert.equal(upload.agent.argv[0], '/opt/propr/entrypoints/opencode-entrypoint.sh');
    assert.equal(await run.readFile?.(RESULT + '/status'), null);
    await run.release?.();
});

test('Fly: a full OpenCode run keeps the stored provider key out of the captured output', async t => {
    await assertFullFlyRunRedacts(openCodeSpec(t).spec, openRouterKey);
});

test('Fly: a provider key in a commented opencode.jsonc is redacted from the captured output', async t => {
    const jsoncKey = 'sk-synthetic-jsonc-0123456789abcdef';
    const jsonc = `// OpenCode config with comments and trailing commas
{
  "$schema": "https://opencode.ai/config.json", /* the schema URL keeps its // */
  "provider": {
    "openrouter": {
      "options": {
        "apiKey": "${jsoncKey}", // synthetic
      },
    },
  },
}
`;
    const { spec } = openCodeSpec(t, undefined, ['opencode.jsonc', jsonc]);
    assert.ok(prepareLaunch(spec, { stdinData: 'Fix the issue' }, flyConfig(flyEnv)).secrets.includes(jsoncKey));
    await assertFullFlyRunRedacts(spec, jsoncKey);
});

test('Sprites: Vibe and OpenCode runs upload every configured store, the prompt file and collect the usage export', async t => {
    const vibe = vibeSpec(t);
    const client = new FakeSprites();
    const reads: string[] = [];
    client.setup = sprite => {
        const execFile = sprite.execFile.bind(sprite);
        sprite.execFile = async (cmd, args, options) => {
            if (args.includes('read-file')) {
                reads.push(args.at(-1)!);
                return { exitCode: 0, stdout: JSON.stringify({ content: Buffer.from(exported).toString('base64'), mtimeMs: 1 }), stderr: '' };
            }
            return execFile(cmd, args, options);
        };
    };
    const runtime = new SpritesRuntime(client, { PROPR_SPRITES_TOKEN: spritesToken }, undefined, noPackages);
    t.after(() => runtime.close());
    const run = runtime.start(vibe.spec);
    assert.equal((await run.wait()).exitCode, 0);
    const input = JSON.parse(client.created[0].launches[0]);
    assert.deepEqual(input.agent.stores, ['/home/node/.vibe']);
    assert.deepEqual(input.files.map(([file]: [string]) => file), ['0/config.toml']);
    assert.deepEqual(input.prompts, [['/home/node/propr-prompt.txt', Buffer.from('Fix the issue').toString('base64')]]);
    assert.ok(input.agent.directories.includes(VIBE_CONTAINER_RUNTIME_HOME));
    assert.ok(input.agent.argv.includes('/opt/propr/entrypoints/vibe-entrypoint.sh'));
    assert.equal(input.agent.env.MISTRAL_API_KEY, mistralKey);
    assert.deepEqual(reads, ['/opt/propr/run/tmp/propr-vibe-home/propr-export/export.json']);
    assert.equal(readVibeExportTokenUsage(vibe.runtimeHome)?.output_tokens, 300);
    await run.release!();

    const openCode = openCodeSpec(t);
    const second = runtime.start(openCode.spec, { stdinData: 'Fix the issue' });
    assert.equal((await second.wait()).exitCode, 0);
    const upload = JSON.parse(client.created.at(-1)!.launches.at(-1)!);
    assert.deepEqual(upload.agent.stores, ['/home/node/.config/opencode', '/home/node/.local/share/opencode-source']);
    assert.deepEqual(upload.files.map(([file]: [string]) => file).sort(), ['0/opencode.json', '1/auth.json']);
    // Both stores' refreshable logins (the config store's xdg-data fallback and the data store) come back.
    assert.deepEqual(upload.agent.outputs, ['/home/node/.config/opencode/xdg-data/opencode/auth.json', '/home/node/.config/opencode/xdg-data/opencode/account.json',
        '/home/node/.local/share/opencode-source/auth.json', '/home/node/.local/share/opencode-source/account.json']);
    assert.ok(upload.agent.argv.includes('/opt/propr/entrypoints/opencode-entrypoint.sh'));
    await second.release!();
});

test('the Sprite launcher installs each store and prompt file and reads a run file as a non-root user', { skip: process.platform !== 'linux' }, t => {
    const dir = scratch(t, 'sprite-launcher-');
    const file = path.join(dir, 'export.json');
    fs.writeFileSync(file, exported);
    fs.symlinkSync(file, path.join(dir, 'link'));
    const read = (target: string) => spawnSync('python3', ['-I', '-c',
        'import runpy,sys,pathlib; runpy.run_path("scripts/sprites-launcher.py")["read_file"](pathlib.Path(sys.argv[1]))', target], { encoding: 'utf8' });
    if (process.getuid?.() === 0) return;
    assert.equal(JSON.parse(read(file).stdout).content, Buffer.from(exported).toString('base64'));
    assert.equal(read(path.join(dir, 'missing')).stdout.trim(), 'null');
    assert.notEqual(read(path.join(dir, 'link')).status, 0, 'a link is never followed');
    const prompt = spawnSync('python3', ['-I', '-c',
        'import runpy; runpy.run_path("scripts/sprites-launcher.py")["install_prompts"]([["/etc/propr-prompt", "eA=="]])'], { encoding: 'utf8' });
    assert.match(prompt.stderr, /Invalid prompt file path/);
});

test('restricted networking: Vibe reaches Mistral; OpenCode reaches the provider of its configured model', t => {
    assert.ok(baseEgressAllowlist('vibe').includes('api.mistral.ai'));
    assert.deepEqual(agentModelEgressHosts('opencode', 'groq/llama-3.3-70b'), ['api.groq.com']);
    assert.deepEqual(agentModelEgressHosts('opencode', 'mistral/devstral-medium'), ['api.mistral.ai']);
    assert.deepEqual(agentModelEgressHosts('opencode', 'unknown/model'), []);
    assert.deepEqual(agentModelEgressHosts('claude', 'groq/llama'), []);
    // Docker's proxy reads the model from the same docker run argv (memory flags are not a model).
    assert.equal(agentCommandModel(['run', '--memory', '6g', '-m', '6g', 'propr/agent', 'opencode-run', '--model', 'groq/llama']), 'groq/llama');
    assert.equal(agentCommandModel(['opencode-run', '--model=xai/grok-4']), 'xai/grok-4');
    assert.ok(baseEgressAllowlist('opencode', 'xai/grok-4').includes('api.x.ai'));
    const restriction = { source: 'instance_enforced', allow: [], instanceAllow: [] } as unknown as Parameters<typeof agentRunNetworkPolicy>[1];
    const { spec } = openCodeSpec(t, 'deepseek/deepseek-chat');
    const hosts = agentRunSpecNetworkPolicy(spec, restriction).allow.map(rule => rule.host);
    assert.ok(hosts.some(host => host === 'api.deepseek.com'));
    assert.ok(hosts.some(host => host === 'opencode.ai'));
    assert.ok(!agentRunNetworkPolicy('opencode', restriction).allow.some(rule => rule.host === 'api.deepseek.com'));
});

test('Sprite provisioning installs Pi at the image pin and checks each required help flag', t => {
    const setup = fs.readFileSync('scripts/sprites-agent-setup.sh', 'utf8');
    const dockerfile = fs.readFileSync('Dockerfile.agent', 'utf8');
    assert.match(setup, /pin_npm_cli @earendil-works\/pi-coding-agent "\$PI_CLI_VERSION" pi/);
    assert.match(setup, /verify_pi_cli "\$bin_dir\/pi" "\$PI_CLI_VERSION"/);
    assert.match(setup, /for helper in pi-credentials\.py oauth_refresh_policy\.py/);
    const flags = dockerfile.match(/for flag in (--mode --print --model --thinking [^;]+); do/)![1].split(' ');
    const pin = readSpritesCliPins().PI_CLI_VERSION;
    assert.equal(spritesProvidedCliVersion('pi'), pin);
    const cli = path.join(scratch(t, 'sprite-pi-verify-'), 'pi');
    const verify = (version: string, helpFlags: string[]) => {
        fs.writeFileSync(cli, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo '${version}'; else echo '${helpFlags.join(' ')}'; fi\n`, { mode: 0o755 });
        return spawnSync('bash', ['-c', 'source scripts/sprites-agent-setup.sh; verify_pi_cli "$1" "$2"', 'test', cli, pin], { encoding: 'utf8' });
    };
    assert.equal(verify(pin, flags).status, 0);
    assert.match(verify('0.0.0', flags).stderr, /not at the pinned version/);
    assert.match(verify(pin, flags.filter(flag => flag !== '--no-approve')).stderr, /does not list --no-approve/);
});

test('Pi tasks stage only the manifest on both remote runtimes and merge refreshed OAuth credentials', async t => {
    const configPath = scratch(t, 'remote-pi-');
    const authPath = path.join(configPath, 'auth.json');
    const config = agentConfig('pi', configPath);
    const seeded = { type: 'oauth', access: 'synthetic-access-token', refresh: 'synthetic-refresh-token', expires: Date.now() - 1000 };
    const refreshed = { ...seeded, access: 'synthetic-new-access-token', expires: Date.now() + 60_000 };
    const api = { type: 'api', key: 'synthetic-api-key' };
    const original = { openai: seeded, anthropic: api };
    const returned = JSON.stringify({ openai: refreshed, anthropic: { ...api, key: 'task-edited-key' }, unknown: api });
    fs.writeFileSync(authPath, JSON.stringify(original));
    fs.writeFileSync(path.join(configPath, 'models.json'), '{}');
    fs.writeFileSync(path.join(configPath, 'mcp.json'), 'excluded');
    const spec = asCloneSpec(buildPiRunSpec({ config, configPath, worktreePath: '/unused', gitMountArgs: [],
        modelName: 'pi-openai/gpt-5', issueNumber: 1 }, '').spec);
    const prepared = prepareLaunch(spec, { stdinData: 'Fix the issue' }, flyConfig(flyEnv));
    const source = '/home/node/.pi-source';
    assert.equal(decoded(prepared.launch, source + '/auth.json'), JSON.stringify(original));
    assert.equal(decoded(prepared.launch, source + '/models.json'), '{}');
    assert.equal(launchFile(prepared.launch, source + '/mcp.json'), undefined);
    assert.ok(prepared.secrets.includes(seeded.access));
    assert.deepEqual(JSON.parse(decoded(prepared.launch, '/opt/propr/fly-agent.json')).argv.slice(0, 3), ['/opt/propr/pi-entrypoint.sh', 'pi', '-p']);
    const machines = {
        async exec(_id: string, args: string[]) {
            assert.equal(args.at(-1), source + '/auth.json');
            return { exit_code: 0, stdout: JSON.stringify([Date.now(), Buffer.from(returned).toString('base64')]) };
        },
    } as unknown as MachinesApi;
    // Keep a concurrent login for another provider while applying the refreshed entry.
    const rotated = { ...api, key: 'new-operator-key' };
    fs.writeFileSync(authPath, JSON.stringify({ ...original, anthropic: rotated }));
    await prepared.commit(machines, 'machine');
    assert.deepEqual(JSON.parse(fs.readFileSync(authPath, 'utf8')), { openai: refreshed, anthropic: rotated });

    fs.writeFileSync(authPath, JSON.stringify(original));
    const client = new FakeSprites();
    client.setup = sprite => { sprite.credential = returned; };
    const runtime = new SpritesRuntime(client, { PROPR_SPRITES_TOKEN: spritesToken }, undefined, noPackages);
    t.after(() => runtime.close());
    const run = runtime.start(spec);
    assert.equal((await run.wait()).exitCode, 0);
    const launch = JSON.parse(client.created[0].launches[0]);
    assert.equal(launch.agent.env.PROPR_PI_SOURCE_DIR, source);
    assert.ok(launch.agent.argv.includes('/opt/propr/entrypoints/pi-entrypoint.sh'));
    assert.deepEqual(launch.agent.outputs, [source + '/auth.json']);
    await run.release!();
    assert.deepEqual(JSON.parse(fs.readFileSync(authPath, 'utf8')), { openai: refreshed, anthropic: api });
});

test('remote Pi probes are offline, have no checkout, and never write credentials back', async t => {
    const configPath = scratch(t, 'remote-pi-probe-');
    fs.writeFileSync(path.join(configPath, 'auth.json'), '{}');
    const config = agentConfig('pi', configPath);
    const probes = [buildPiAuthCheckRunSpec({ config, configPath, provider: 'anthropic' }), buildPiModelDiscoveryRunSpec({ config, configPath })];
    const client = new FakeSprites();
    const runtime = new SpritesRuntime(client, { PROPR_SPRITES_TOKEN: spritesToken }, undefined, noPackages);
    t.after(() => runtime.close());
    for (const { spec } of probes) {
        const fly = prepareLaunch(spec, {}, flyConfig(flyEnv));
        const input = JSON.parse(decoded(fly.launch, RUN + '/input'));
        assert.deepEqual(input.command.slice(0, 4), ['/usr/bin/unshare', '--net', '/usr/local/bin/su-exec', 'node']);
        assert.equal(fly.credentialPath, undefined);
        const run = runtime.start(spec);
        assert.equal((await run.wait()).exitCode, 0);
        const uploaded = JSON.parse(client.created.flatMap(sprite => sprite.launches).at(-1)!);
        assert.deepEqual(uploaded.transport.slice(0, 4), input.command.slice(0, 4));
        assert.deepEqual(uploaded.agent.outputs, []);
        await run.release!();
    }
});

test('Fly prepares an Antigravity task with its executable and credential source', t => {
    const configPath = scratch(t, 'remote-antigravity-');
    fs.mkdirSync(path.join(configPath, 'antigravity-cli'));
    fs.writeFileSync(path.join(configPath, 'antigravity-cli/antigravity-oauth-token'), '{"access_token":"synthetic-access-token"}');
    const spec = asCloneSpec(buildAntigravityRunSpec({ configPath, worktreePath: '/unused', dockerImage: 'propr/agent',
        issueNumber: 1, modelName: 'gemini', githubToken: 'synthetic-github-token', gitMountArgs: [], shellCommand: 'exec agy --print test' }));
    const { launch, credentialPath } = prepareLaunch(spec, {}, flyConfig(flyEnv));
    const agent = JSON.parse(decoded(launch, '/opt/propr/fly-agent.json'));
    assert.equal(agent.argv[0], '/home/node/antigravity-entrypoint.sh');
    assert.equal(agent.env.PROPR_ANTIGRAVITY_SOURCE_CONFIG, '/home/node/.gemini-source');
    assert.equal(credentialPath, agent.env.PROPR_ANTIGRAVITY_SOURCE_CONFIG);
    assert.ok(launchFile(launch, credentialPath + '/antigravity-cli/antigravity-oauth-token'));
});
