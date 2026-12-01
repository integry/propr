import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PI_AI_VERSION } from '@earendil-works/pi-ai';
import { clearDiscoveredModelInfo, getModelInfoWithAntigravityCompatibility, parsePiListModelsOutput, parsePiTokenCount } from '@propr/shared';
import { PiAgent } from '../packages/core/src/agents/impl/PiAgent.js';
import { checkStoredPiCredentials } from '../packages/core/src/agents/impl/utils/piAuthCheck.js';
import { buildPiDiscoveredModelInfo, buildPiModelDiscoveryDockerArgs, discoverStoredPiModels, registerPiDiscoveredModels, runPiModelDiscovery } from '../packages/core/src/agents/impl/utils/piModelDiscovery.js';
import { getModelHardLimit } from '../packages/core/src/config/modelLimits.js';
import { getModelName, getModelShortName } from '../packages/core/src/config/modelAliases.js';
import type { AgentConfig } from '../packages/core/src/agents/types.js';
import { closeConnection } from '../packages/core/src/db/connection.js';

after(async () => {
    await closeConnection();
});

const fixture = fs.readFileSync(path.join(process.cwd(), 'test/fixtures/pi/pi-1.6.1-list-models.txt'), 'utf8');

function piConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
    return {
        id: 'pi-test', type: 'pi', alias: 'pi-test', enabled: true, dockerImage: 'propr/agent:latest',
        configPath: '/nonexistent/pi/agent', supportedModels: ['pi-openai-codex/gpt-6.2-astra'], defaultModel: 'pi-openai-codex/gpt-6.2-astra',
        ...overrides,
    };
}

describe('parsePiListModelsOutput', () => {
    // `pi --list-models` table in the shape Pi 1.6.1 prints (columns padded and
    // joined by two spaces), with the models it listed for a ChatGPT login.
    test('reads every row of the fixture', () => {
        const models = parsePiListModelsOutput(fixture);
        assert.equal(models.length, 9);
        assert.deepEqual(models.find(model => model.model === 'gpt-6-luna'), {
            provider: 'openai-codex', model: 'gpt-6-luna', contextWindow: 272_000, maxOutput: 128_000, thinking: true, images: true,
        });
        assert.deepEqual(models.find(model => model.model === 'qwen/qwen3-coder:free'), {
            provider: 'openrouter', model: 'qwen/qwen3-coder:free', contextWindow: 262_100, maxOutput: 262_100, thinking: false, images: false,
        });
        assert.equal(models.find(model => model.model === 'gpt-6.2-astra')?.contextWindow, 1_100_000);
        assert.deepEqual([...new Set(models.map(model => model.provider))], ['openai-codex', 'openrouter']);
    });

    test('skips banners, messages, colour codes, malformed rows and duplicates', () => {
        const noisy = [
            'Pi CLI version: 1.6.1',
            '\x1b[1mprovider      model       context  max-out  thinking  images\x1b[0m',
            '\x1b[36mopenai-codex\x1b[0m  gpt-6-sol   272K     128K     yes       yes',
            'openai-codex  gpt-6-sol   272K     128K     yes       yes',
            'Some Provider  model  1K  1K  yes  yes',
            'openai  gpt-x  lots  128K  yes  yes',
            'openai  gpt-y  1K  1K  maybe  yes',
            'No models available. Set API keys in environment variables.',
            'openai  gpt-z  -  -  no  no',
            '',
        ].join('\r\n');
        assert.deepEqual(parsePiListModelsOutput(noisy), [
            { provider: 'openai', model: 'gpt-z', thinking: false, images: false },
            { provider: 'openai-codex', model: 'gpt-6-sol', contextWindow: 272_000, maxOutput: 128_000, thinking: true, images: true },
        ]);
        assert.deepEqual(parsePiListModelsOutput('No models available. Set API keys in environment variables.\n'), []);
        assert.deepEqual(parsePiListModelsOutput(''), []);
    });

    test('parses Pi token counts', () => {
        assert.equal(parsePiTokenCount('272K'), 272_000);
        assert.equal(parsePiTokenCount('1M'), 1_000_000);
        assert.equal(parsePiTokenCount('1.05M'), 1_050_000);
        assert.equal(parsePiTokenCount('8192'), 8192);
        assert.equal(parsePiTokenCount('-'), undefined);
        assert.equal(parsePiTokenCount('0'), undefined);
    });
});

describe('Pi model discovery on remote runtimes', () => {
    for (const runtime of ['sprites', 'fly-machines']) {
        test(`lists the pinned Pi catalogue from stored credentials on ${runtime}`, async () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-remote-discovery-'));
            try {
                const config = piConfig({ runtime, configPath: dir, supportedModels: [], defaultModel: undefined,
                    cliVersionResolved: PI_AI_VERSION, envVars: { GEMINI_API_KEY: 'test-key', FIREWORKS_API_KEY: 'test-fireworks' } });
                fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({
                    'openai-codex': { type: 'oauth', access: 'test-access', refresh: 'test-refresh' },
                }), { mode: 0o600 });

                const models = await new PiAgent(config).discoverModels();
                assert.deepEqual([...new Set(models.map(model => model.provider))], ['fireworks', 'google', 'openai-codex']);
                assert.ok(models.some(model => model.provider === 'openai-codex' && model.model === 'gpt-6.2-astra'));
                assert.ok(models.every(model => model.contextWindow && model.maxOutput));
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });
    }

    test('lists all keyed providers after a damaged store is refused', async t => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-remote-discovery-'));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        const authFile = path.join(dir, 'auth.json');
        fs.writeFileSync(authFile, '{', { mode: 0o600 });
        const config = piConfig({
            runtime: 'sprites', cliVersionResolved: PI_AI_VERSION, configPath: dir,
            envVars: { ANTHROPIC_API_KEY: 'test-anthropic', FIREWORKS_API_KEY: 'test-fireworks', GEMINI_API_KEY: 'test-gemini', OPENAI_API_KEY: ' ' },
        });

        const models = await new PiAgent(config).discoverModels();
        assert.deepEqual([...new Set(models.map(model => model.provider))], ['anthropic', 'fireworks', 'google']);
        assert.equal(checkStoredPiCredentials(config, 'pi-fireworks/example').status, 'ready');
        assert.equal(checkStoredPiCredentials(config, 'pi-google/gemini-4-argon').status, 'ready');
        const subscription = checkStoredPiCredentials(config, 'pi-openai-codex/gpt-6.2-astra');
        assert.equal(subscription.status, 'invalid');
        assert.equal(subscription.reason, 'auth_store_invalid');
        assert.deepEqual(subscription.providerStatuses, { 'openai-codex': 'invalid', anthropic: 'ready', fireworks: 'ready', google: 'ready' });
        assert.equal(fs.readFileSync(authFile, 'utf8'), '{');
    });

    test('reads the auth store after loading the pinned catalog', async t => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-remote-discovery-'));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        const authFile = path.join(dir, 'auth.json');
        fs.writeFileSync(authFile, JSON.stringify({
            'openai-codex': { type: 'oauth', access: 'test-access' },
        }), { mode: 0o600 });
        const config = piConfig({ runtime: 'fly-machines', configPath: dir, envVars: { GEMINI_API_KEY: 'test-gemini' } });

        const pending = new PiAgent(config).discoverModels();
        fs.writeFileSync(authFile, '{');

        assert.deepEqual([...new Set((await pending).map(model => model.provider))], ['google']);
    });

    test('ignores a provider key set only in the backend environment', async t => {
        const name = 'FIREWORKS_API_KEY';
        const previous = process.env[name];
        t.after(() => {
            if (previous === undefined) delete process.env[name];
            else process.env[name] = previous;
        });
        process.env[name] = 'test-backend-fireworks';
        const config = piConfig({ runtime: 'sprites', envVars: { GEMINI_API_KEY: 'test-gemini' } });

        assert.deepEqual([...new Set((await new PiAgent(config).discoverModels()).map(model => model.provider))], ['google']);
    });

    test('leaves discovery to Pi when forwarded credentials need the runtime', async () => {
        const config = piConfig({
            runtime: 'sprites', cliVersionResolved: PI_AI_VERSION,
            envVars: { GEMINI_API_KEY: 'test-gemini', AWS_BEARER_TOKEN_BEDROCK: 'test-bedrock' },
        });

        assert.equal(await discoverStoredPiModels(config, config.configPath), undefined);
    });
});

describe('buildPiModelDiscoveryDockerArgs', () => {
    test('lists models with no network, a read-only credential mount, no write-back and keys by name only', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-list-models-'));
        try {
            const invocation = buildPiModelDiscoveryDockerArgs({
                config: piConfig({ envVars: { OPENROUTER_API_KEY: 'sk-or-secret', PI_CODING_AGENT_DIR: '/elsewhere', PROPR_PI_LOGIN: '1' } }),
                configPath: dir,
            });
            const { args } = invocation;
            assert.deepEqual(args.slice(-2), ['pi', '--list-models']);
            assert.ok(args.includes(`${dir}:/root/propr-pi-source:ro`), 'the credential dir is mounted read-only');
            assert.deepEqual(args.filter((_, index) => args[index - 1] === '-v'), [`${dir}:/root/propr-pi-source:ro`], 'the only mount, and never writable');
            assert.equal(args[args.indexOf('--network') + 1], 'none');
            assert.ok(args.includes('PROPR_PI_NO_WRITE_BACK=1'), 'the entrypoint skips the OAuth write-back');
            assert.ok(args.includes('PI_OFFLINE=1'), 'Pi lists its bundled catalog without network');
            assert.ok(args.includes('PROPR_AGENT_TYPE=pi'));
            assert.ok(!args.some(arg => arg.startsWith('PROPR_PI_LOGIN')), 'never login mode, which writes into the mounted dir');
            // Root only for the entrypoint's import; pi-entrypoint.sh drops to node before running Pi.
            assert.equal(args[args.indexOf('--user') + 1], '0:0');
            assert.ok(args.includes('no-new-privileges'));
            assert.ok(args.includes('--pull=never'));
            assert.deepEqual(invocation.secretEnv, { OPENROUTER_API_KEY: 'sk-or-secret' }, 'reserved Pi variables are not forwarded');
            assert.equal(args[args.indexOf('OPENROUTER_API_KEY') - 1], '-e');
            assert.ok(!args.join(' ').includes('sk-or-secret'), 'secrets never reach argv');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
        assert.ok(!buildPiModelDiscoveryDockerArgs({ config: piConfig(), configPath: '/nonexistent/pi/agent' }).args.includes('-v'));
    });

    test('the entrypoint runs Pi as node and the write-back stays off for discovery', () => {
        const entrypoint = fs.readFileSync(path.join(process.cwd(), 'scripts/pi-entrypoint.sh'), 'utf8');
        assert.match(entrypoint, /su-exec node/);
        assert.match(entrypoint, /if \[ "\$\{PROPR_PI_NO_WRITE_BACK:-\}" = "1" \]; then\n\s+:\nelif \[ -n "\$pi_seeded_auth" \]; then/);
    });
});

describe('pi --list-models through the entrypoint', () => {
    // The real entrypoint and credential helper with a stand-in pi that prints
    // the fixture and, like an OAuth refresh would, rewrites its disposable store.
    const fakePi = `#!/bin/bash
if [ "$1" = "--version" ]; then echo 1.6.1; exit 0; fi
echo "offline=$PI_OFFLINE args=$*" >&2
python3 -c '
import json, os
path = os.path.join(os.environ["PI_CODING_AGENT_DIR"], "auth.json")
auth = json.load(open(path))
auth["openai-codex"] = {**auth["openai-codex"], "access": "access-2", "refresh": "refresh-2", "expires": 2}
json.dump(auth, open(path, "w"))
'
cat "$PROPR_TEST_FIXTURE"
`;

    test('lists the fixture models and never writes a refreshed token back to the host', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-list-models-entrypoint-'));
        try {
            const source = path.join(dir, 'source');
            const bin = path.join(dir, 'bin');
            for (const sub of [source, bin, path.join(dir, 'home')]) fs.mkdirSync(sub);
            const hostAuth = JSON.stringify({ 'openai-codex': { type: 'oauth', access: 'access-1', refresh: 'refresh-1', expires: 1 } }, null, 2);
            fs.writeFileSync(path.join(source, 'auth.json'), hostAuth, { mode: 0o600 });
            fs.writeFileSync(path.join(bin, 'pi'), fakePi, { mode: 0o755 });
            fs.writeFileSync(path.join(dir, 'fixture.txt'), fixture);
            let stderr = '';
            const run = async (args: string[], secretEnv: Record<string, string>) => {
                // The container environment: the `-e NAME=VALUE` pairs from argv and the secrets by name.
                const containerEnv = Object.fromEntries(args.flatMap((arg, index) => args[index - 1] === '-e' && arg.includes('=') ? [arg.split(/=(.*)/s).slice(0, 2)] : []));
                const result = spawnSync('bash', [path.join(process.cwd(), 'scripts/pi-entrypoint.sh'), ...args.slice(args.lastIndexOf('pi'))], {
                    encoding: 'utf8',
                    env: {
                        PATH: `${bin}:${process.env.PATH}`, HOME: path.join(dir, 'home'), PYTHONDONTWRITEBYTECODE: '1',
                        ...containerEnv, ...secretEnv,
                        PROPR_PI_SOURCE_DIR: source, PROPR_PI_RUNTIME_HOME: path.join(dir, 'runtime'),
                        PROPR_PI_CREDENTIALS_HELPER: path.join(process.cwd(), 'scripts/pi-credentials.py'),
                        PROPR_TEST_FIXTURE: path.join(dir, 'fixture.txt'),
                    },
                });
                stderr = result.stderr;
                return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status };
            };
            const agent = new PiAgent(piConfig({ envVars: { OPENROUTER_API_KEY: 'sk-or-test' } }));
            const models = await agent.discoverModels(run);
            assert.equal(models.length, 9);
            assert.match(stderr, /offline=1 args=--list-models/);
            assert.equal(fs.readFileSync(path.join(source, 'auth.json'), 'utf8'), hostAuth, 'the host login is untouched');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('a failed run is an error with redacted stderr, never an empty list', async () => {
        const invocation = buildPiModelDiscoveryDockerArgs({ config: piConfig({ envVars: { OPENROUTER_API_KEY: 'sk-or-very-secret-value' } }) });
        await assert.rejects(
            runPiModelDiscovery(invocation, { run: async () => ({ stdout: '', stderr: 'docker: Error response from daemon\nkey sk-or-very-secret-value rejected', exitCode: 125 }) }),
            (error: Error) => /could not run \(exit code 125\)/.test(error.message) && !error.message.includes('sk-or-very-secret-value'),
        );
        await assert.rejects(runPiModelDiscovery(invocation, { run: async () => ({ stdout: fixture, stderr: '', exitCode: 1 }) }), /exit code 1/);
    });
});

describe('discovered model details', () => {
    test('readable names, the dynamic label and Pi limits fill catalog gaps only', () => {
        clearDiscoveredModelInfo();
        try {
            const [luna, astra] = ['gpt-6-luna', 'gpt-6.2-astra'].map(model => parsePiListModelsOutput(fixture).find(entry => entry.model === model)!);
            const names = { shortName: getModelShortName, name: getModelName };
            const lunaInfo = buildPiDiscoveredModelInfo(luna, names);
            assert.equal(lunaInfo.id, 'pi-openai-codex/gpt-6-luna');
            assert.equal(lunaInfo.shortName, 'GPT 6 Luna');
            assert.equal(lunaInfo.githubLabel, 'llm-pi~pi-openai-codex/gpt-6-luna');
            assert.equal(lunaInfo.contextWindow, '272K');

            const before = getModelHardLimit('pi-openai-codex/gpt-6-luna');
            registerPiDiscoveredModels([lunaInfo, buildPiDiscoveredModelInfo(astra, names)], id => id === 'pi-openai-codex/gpt-6.2-astra');
            assert.equal(getModelInfoWithAntigravityCompatibility('pi-openai-codex/gpt-6-luna')?.maxTokens, 272_000);
            assert.equal(getModelHardLimit('pi-openai-codex/gpt-6-luna'), Math.floor(272_000 * 0.98));
            assert.notEqual(before, getModelHardLimit('pi-openai-codex/gpt-6-luna'));
            // The catalog entry keeps its own context window.
            assert.equal(getModelInfoWithAntigravityCompatibility('pi-openai-codex/gpt-6.2-astra')?.contextWindow, '1.05M');
        } finally {
            clearDiscoveredModelInfo();
        }
    });
});
