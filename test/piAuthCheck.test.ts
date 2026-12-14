import { piFixture } from './helpers/unprivilegedFixture.js';
import { after, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Redis from 'ioredis-mock';
import { PiAgent } from '../packages/core/src/agents/impl/PiAgent.js';
import { interpretPiAuthCheckResult, parsePiAuthCheckResult, spritePoolKey } from '@propr/shared';
import { buildPiAuthCheckDockerArgs, buildPiAuthCheckRunSpec, parsePiAuthCheckOutput, runPiAuthCheck, withPiAuthStoreRefusal } from '../packages/core/src/agents/impl/utils/piAuthCheck.js';
import { registerAgentRuntime } from '../packages/core/src/agents/runtime/registry.js';
import { SpritesRuntime } from '../packages/core/src/agents/runtime/spritesRuntime.js';
import type { AgentRunHandle } from '../packages/core/src/agents/runtime/types.js';
import type { AgentConfig } from '../packages/core/src/agents/types.js';
import { closeConnection } from '../packages/core/src/db/connection.js';
import { FakeSpriteOrganization } from './helpers/fakeSprites.js';

after(async () => {
    await closeConnection();
});

function piConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
    return {
        id: 'pi-test', type: 'pi', alias: 'pi-test', enabled: true, dockerImage: 'propr/agent:latest',
        configPath: '/nonexistent/pi/agent', supportedModels: ['pi-anthropic/claude-sonnet-5-5'], defaultModel: 'pi-anthropic/claude-sonnet-5-5',
        ...overrides,
    };
}

describe('parsePiAuthCheckOutput', () => {
    // Recorded from Pi 1.6.1 `pi auth check --provider <p> --json --no-refresh`.
    test('reads ready, not_ready and invalid results', () => {
        assert.deepEqual(parsePiAuthCheckOutput('{"status":"ready","provider":"anthropic","authType":"oauth"}\n', 0, 'anthropic'),
            { status: 'ready', provider: 'anthropic', authType: 'oauth' });
        assert.deepEqual(parsePiAuthCheckOutput('{"status":"ready","provider":"openrouter","authType":"api_key"}\n', 0, 'openrouter'),
            { status: 'ready', provider: 'openrouter', authType: 'api_key' });

        const notReady = parsePiAuthCheckOutput('{"status":"not_ready","provider":"anthropic","reason":"credentials_not_configured"}\n', 1, 'anthropic');
        assert.equal(notReady.status, 'not_ready');
        assert.equal(notReady.reason, 'credentials_not_configured');
        assert.match(notReady.message ?? '', /pi auth login anthropic/);

        const invalid = parsePiAuthCheckOutput('{"status":"invalid","provider":"anthropic","reason":"invalid_state"}\n', 2, 'anthropic');
        assert.equal(invalid.status, 'invalid');
        assert.match(invalid.message ?? '', /invalid \(invalid_state\)/);

        const unknown = parsePiAuthCheckOutput('{"status":"not_ready","provider":"nosuch","reason":"provider_not_found"}\n', 1, 'nosuch');
        assert.match(unknown.message ?? '', /does not know the provider "nosuch"/);
    });

    test('skips entrypoint noise and never trusts an exit code without the JSON result line', () => {
        const noisy = 'Pi CLI version: 1.6.1\n{"status":"ready","provider":"google","authType":"api_key"}\n';
        assert.equal(parsePiAuthCheckOutput(noisy, 0, 'google').status, 'ready');
        assert.throws(() => parsePiAuthCheckOutput('ready\n', 0, 'google'), /exit code 0 without a result/);
        assert.throws(() => parsePiAuthCheckOutput('', 1, 'google'), /exit code 1 without a result/);
        assert.throws(() => parsePiAuthCheckOutput('', 2, 'google'), /exit code 2 without a result/);
        assert.throws(() => parsePiAuthCheckOutput('', 125, 'google'), /exit code 125/);
        assert.throws(() => parsePiAuthCheckOutput('', null, 'google'), /without a result/);
    });

    test('ignores provider-supplied strings that are not plain codes', () => {
        const result = parsePiAuthCheckOutput('{"status":"invalid","provider":"anthropic","reason":"<script>"}', 2, 'anthropic');
        assert.equal(result.reason, undefined);
    });

    test('the health check reads colour-decorated output through the contract the CLI uses', () => {
        // A TTY-style run: colour codes around the result line and the refusal marker.
        const stdout = 'Pi CLI version: 1.6.1\n\x1b[32m{"status":"not_ready","provider":"anthropic","reason":"credentials_not_configured"}\x1b[0m\n';
        const stderr = '\x1b[33mWarning: not importing Pi auth.json\x1b[0m\n\x1b[2mPROPR_PI_AUTH_STORE_REFUSED=invalid\x1b[0m\n';
        assert.deepEqual(parsePiAuthCheckResult(stdout), { status: 'not_ready', provider: 'anthropic', reason: 'credentials_not_configured' });
        const result = withPiAuthStoreRefusal(parsePiAuthCheckOutput(stdout, 1, 'anthropic'), stderr);
        assert.equal(result.status, 'invalid');
        assert.equal(result.reason, 'auth_store_invalid');
        assert.match(result.message ?? '', /is not a valid JSON object/);
        // The shared interpretation both entry points use: refusal only when nothing else made the provider ready.
        assert.deepEqual(interpretPiAuthCheckResult({ status: 'not_ready', provider: 'anthropic' }, stderr), { status: 'invalid', provider: 'anthropic', reason: 'auth_store_invalid', refusal: 'invalid' });
        assert.deepEqual(interpretPiAuthCheckResult({ status: 'ready', provider: 'anthropic' }, stderr), { status: 'ready', provider: 'anthropic' });
        assert.deepEqual(interpretPiAuthCheckResult({ status: 'not_ready', reason: 'provider_not_found' }, stderr), { status: 'not_ready', reason: 'provider_not_found' });
        assert.deepEqual(interpretPiAuthCheckResult({ status: 'not_ready', provider: 'anthropic' }, 'no marker\n'), { status: 'not_ready', provider: 'anthropic' });
    });
});

describe('buildPiAuthCheckDockerArgs', () => {
    test('runs pi auth check without refreshing, with no network, keys through the client env and a read-only mount', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-auth-check-'));
        try {
            const invocation = buildPiAuthCheckDockerArgs({
                config: piConfig({ envVars: { OPENROUTER_API_KEY: 'sk-or-secret', PI_CODING_AGENT_DIR: '/elsewhere' } }),
                configPath: dir, provider: 'openrouter',
            });
            assert.deepEqual(invocation.args.slice(-7), ['pi', 'auth', 'check', '--provider', 'openrouter', '--json', '--no-refresh']);
            assert.ok(invocation.args.includes(`${dir}:/root/propr-pi-source:ro`));
            assert.equal(invocation.args[invocation.args.indexOf('--network') + 1], 'none');
            assert.ok(invocation.args.includes('--pull=never'));
            assert.ok(invocation.args.includes('PROPR_AGENT_TYPE=pi'));
            assert.deepEqual(invocation.secretEnv, { OPENROUTER_API_KEY: 'sk-or-secret' }, 'reserved Pi variables are not forwarded');
            assert.ok(invocation.args.includes('OPENROUTER_API_KEY'));
            assert.ok(!invocation.args.join(' ').includes('sk-or-secret'), 'secrets never reach argv');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('does not mount a missing host dir and refuses unsafe providers', () => {
        const invocation = buildPiAuthCheckDockerArgs({ config: piConfig(), configPath: '/nonexistent/pi/agent', provider: 'anthropic' });
        assert.ok(!invocation.args.includes('-v'));
        assert.throws(() => buildPiAuthCheckDockerArgs({ config: piConfig(), provider: '--json' }), /Invalid Pi provider/);
    });
});

test('Pi status health checks credentials for the default model or the first supported model', async () => {
    const anthropic = 'pi-anthropic/claude-sonnet-5-5';
    const openrouter = 'pi-openrouter/mistralai/mistral-medium-3-5';
    for (const defaultModel of [openrouter, undefined]) {
        const agent = new PiAgent(piConfig({ runtime: 'docker', supportedModels: [anthropic, openrouter], defaultModel }));
        const credentials = mock.method(agent, 'checkCredentials', async (model: string) => model === openrouter
            ? { status: 'ready', provider: 'openrouter' }
            : { status: 'not_ready', provider: 'anthropic' });
        assert.equal(await agent.healthCheck(), defaultModel === openrouter);
        assert.deepEqual(credentials.mock.calls.map(call => call.arguments), [[defaultModel ?? anthropic]]);
    }
});

test('Pi status checks leave both Sprite slots free and can supersede a single queued explicit check', { timeout: 15_000 }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-sprite-auth-check-'));
    const config = piConfig({ runtime: 'sprites', configPath: dir });
    const model = config.defaultModel!;
    const agent = new PiAgent(config);
    const auth = path.join(dir, 'auth.json');
    const redis = new Redis();
    const provider = new FakeSpriteOrganization();
    const bothCreated = Promise.withResolvers<void>();
    provider.setup = sprite => {
        sprite.hold = true;
        sprite.output = '{"status":"ready","provider":"anthropic","authType":"oauth"}\n';
        if (provider.created.length === 1) bothCreated.resolve();
    };
    const runtime = new SpritesRuntime(provider, { PROPR_SPRITES_TOKEN: 'fake-org-token', PROPR_SPRITES_MAX: '2', DATA_DIR: dir }, redis, async () => []);
    registerAgentRuntime('sprites', () => runtime);
    const handles: AgentRunHandle<unknown>[] = [];
    t.after(async () => {
        await Promise.allSettled(handles.map(handle => handle.stop()));
        await Promise.allSettled(handles.map(handle => handle.release!()));
        await runtime.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const waiting = Promise.withResolvers<void>();
    const start = runtime.start.bind(runtime);
    const started = t.mock.method(runtime, 'start', (...args: Parameters<typeof start>) => {
        const handle = start(...args);
        handle.stderr?.on('data', chunk => {
            if (String(chunk).includes('Waiting for a Sprite')) waiting.resolve();
        });
        return handle;
    });
    await runtime.initialize();
    assert.deepEqual(await Promise.all(Array.from({ length: 4 }, () => agent.healthCheck())), [false, false, false, false]);
    assert.equal(started.mock.callCount(), 0);
    assert.equal(provider.created.length, 0);

    // Fill both slots as independent runs under the same worker.
    for (const id of [1, 2]) {
        const { spec } = buildPiAuthCheckRunSpec({ config, provider: 'anthropic', taskId: String(id) });
        handles.push(runtime.start(spec));
    }
    const runnersKey = spritePoolKey() + ':runners';
    const startedPhases = async () => Object.values(await redis.hgetall(runnersKey));
    await bothCreated.promise;
    await Promise.all(provider.created.map(sprite => sprite.launched.promise));
    const leases = provider.created.map(sprite => spritePoolKey() + ':lease:' + sprite.name);
    const owners = await Promise.all(leases.map(lease => redis.get(lease)));
    assert.ok(owners[0]);
    assert.equal(owners[0], owners[1], 'each checkout has its own lease key under the same worker');
    const first = agent.checkCredentials(model);
    const repeated = new PiAgent(config).checkCredentials(model);
    await waiting.promise;
    assert.equal(started.mock.callCount(), 3);
    assert.deepEqual(await startedPhases(), ['inUse', 'inUse']);
    assert.deepEqual(await redis.keys(spritePoolKey() + ':lease:*').then(keys => keys.sort()), leases.sort());

    fs.writeFileSync(auth, JSON.stringify({ anthropic: { type: 'oauth', access: 'a', refresh: 'r' } }));
    assert.equal(await agent.healthCheck(), true);
    for (const result of await Promise.all([first, repeated])) {
        assert.equal(result.status, 'ready');
        assert.equal(result.checkedProvider, undefined);
    }
    assert.equal(provider.created.length, 2);
    await Promise.all(handles.map(handle => handle.stop()));
    await Promise.all(handles.map(handle => handle.release!()));
    assert.deepEqual(await startedPhases(), ['idle', 'idle']);
});

describe('PiAgent.checkCredentials', () => {
    test('combines the CLI verdict for the default provider with credentials stored for other providers', async t => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-auth-check-providers-'));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        const model = 'pi-anthropic/claude-opus-5-5';
        const agent = new PiAgent(piConfig({
            runtime: 'docker', configPath: dir, defaultModel: model,
            supportedModels: [model, 'pi-openai-codex/gpt-6.2-astra'],
        }));
        const authPath = path.join(dir, 'auth.json');
        const codex = { type: 'oauth', access: 'a', refresh: 'r', expires: Date.now() + 60_000, accountId: 'test-account' };
        fs.writeFileSync(authPath, JSON.stringify({ 'openai-codex': codex }));
        const missing = await agent.checkCredentials(model, async () => ({
            stdout: '{"status":"not_ready","provider":"anthropic","reason":"credentials_not_configured"}', stderr: '', exitCode: 1,
        }));
        assert.equal(missing.reason, 'different_provider_configured');
        assert.equal(missing.checkedProvider, 'anthropic');
        assert.deepEqual(missing.providerStatuses, { anthropic: 'not_ready', 'openai-codex': 'ready' });

        fs.writeFileSync(authPath, JSON.stringify({ anthropic: { type: 'api_key', key: 'test-key' }, 'openai-codex': codex }));
        const invalid = await agent.checkCredentials(model, async () => ({
            stdout: '{"status":"invalid","provider":"anthropic","reason":"invalid_state"}', stderr: '', exitCode: 2,
        }));
        assert.equal(invalid.status, 'invalid');
        assert.equal(invalid.checkedProvider, 'anthropic');
        assert.deepEqual(invalid.providerStatuses, { anthropic: 'invalid', 'openai-codex': 'ready' });
    });

    test('checks the model provider and reports runner failures as errors', async () => {
        const agent = new PiAgent(piConfig());
        let seen: string[] = [];
        const result = await agent.checkCredentials('pi-openrouter/mistralai/mistral-medium-3-5', async args => {
            seen = args;
            return { stdout: '{"status":"not_ready","provider":"openrouter","reason":"credentials_not_configured"}\n', stderr: '', exitCode: 1 };
        });
        assert.equal(result.status, 'not_ready');
        assert.equal(seen[seen.indexOf('--provider') + 1], 'openrouter');

        await assert.rejects(
            runPiAuthCheck({ args: [], secretEnv: {}, configEnv: {} }, 'anthropic', { run: async () => ({ stdout: '', stderr: 'docker: Error response from daemon', exitCode: 125 }) }),
            /could not run \(exit code 125\): docker: Error response/,
        );
        // An entrypoint failure under `set -e` exits 1 like "no credentials": without the result line it is a runtime error.
        await assert.rejects(
            runPiAuthCheck({ args: [], secretEnv: {}, configEnv: {} }, 'anthropic', { run: async () => ({ stdout: 'Pi CLI version: 1.6.1\n', stderr: 'Could not create a private disposable Pi home at /tmp/propr-pi-home', exitCode: 1 }) }),
            /could not run \(exit code 1\): Could not create a private disposable Pi home/,
        );
        await assert.rejects(
            runPiAuthCheck({ args: [], secretEnv: {}, configEnv: {} }, 'anthropic', { run: async () => ({ stdout: '', stderr: '', exitCode: 2 }) }),
            /could not run \(exit code 2\): no output/,
        );
    });
});

describe('pi auth check through the entrypoint import', () => {
    // The real entrypoint and credential helper with a stand-in pi that, like
    // Pi, is ready for the provider when its disposable store holds a login or
    // the provider's API key is set, and not_ready otherwise.
    const fakePi = `#!/bin/sh
if [ "$1" = "--version" ]; then echo 1.6.1; exit 0; fi
if [ -n "\${OPENROUTER_API_KEY:-}" ]; then echo '{"status":"ready","provider":"openrouter","authType":"api_key"}'; exit 0; fi
if [ -f "$PI_CODING_AGENT_DIR/auth.json" ]; then echo '{"status":"ready","provider":"openrouter","authType":"oauth"}'; exit 0; fi
echo '{"status":"not_ready","provider":"openrouter","reason":"credentials_not_configured"}'
exit 1
`;

    async function check(store: string | Buffer | null, env: Record<string, string> = {}) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-auth-check-import-'));
        try {
            const source = path.join(dir, 'source');
            const bin = path.join(dir, 'bin');
            fs.mkdirSync(source);
            fs.mkdirSync(bin);
            fs.mkdirSync(path.join(dir, 'home'));
            if (store !== null) fs.writeFileSync(path.join(source, 'auth.json'), store, { mode: 0o600 });
            fs.writeFileSync(path.join(bin, 'pi'), fakePi, { mode: 0o755 });
            const pi = piFixture(dir);
            const run = async (args: string[]) => {
                const result = spawnSync(...pi.command(...args.slice(args.indexOf('pi'))), {
                    encoding: 'utf8',
                    env: {
                        PATH: `${bin}:${process.env.PATH}`, HOME: path.join(dir, 'home'), PYTHONDONTWRITEBYTECODE: '1',
                        PROPR_PI_SOURCE_DIR: source, PROPR_PI_RUNTIME_HOME: path.join(dir, 'runtime'),
                        PROPR_PI_CREDENTIALS_HELPER: pi.credentials, ...env,
                    },
                });
                return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status };
            };
            const invocation = buildPiAuthCheckDockerArgs({ config: piConfig(), provider: 'openrouter' });
            return await runPiAuthCheck(invocation, 'openrouter', { run });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }

    test('a malformed or oversized store is reported as invalid with the reason, not as not configured', async () => {
        const malformed = await check('{"openrouter": {"type": "oauth",');
        assert.equal(malformed.status, 'invalid');
        assert.equal(malformed.reason, 'auth_store_invalid');
        assert.match(malformed.message ?? '', /auth\.json is not a valid JSON object, so ProPR did not import it/);
        assert.match(malformed.message ?? '', /pi auth login openrouter/);

        const oversized = await check(JSON.stringify({ openrouter: { type: 'oauth', access: 'a', refresh: 'r', expires: 1, pad: 'x'.repeat(1024 * 1024) } }));
        assert.equal(oversized.status, 'invalid');
        assert.equal(oversized.reason, 'auth_store_oversized');
        assert.match(oversized.message ?? '', /larger than 1 MiB/);
    });

    test('a missing store stays not_ready, and an API key still makes a refused store\'s provider ready', async () => {
        const missing = await check(null);
        assert.equal(missing.status, 'not_ready');
        assert.equal(missing.reason, 'credentials_not_configured');

        const keyed = await check('not json', { OPENROUTER_API_KEY: 'sk-or-test' });
        assert.equal(keyed.status, 'ready');
        assert.equal(keyed.reason, undefined);

        const valid = await check(JSON.stringify({ openrouter: { type: 'oauth', access: 'a', refresh: 'r', expires: 1 } }));
        assert.equal(valid.status, 'ready');
    });
});
