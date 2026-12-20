import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { parse } from 'yaml';
import { renderDockerRunArgs } from '../packages/core/src/agents/runtime/dockerRunArgs.js';
import { grokArgs, parseGrokOutput } from '../packages/core/src/agents/impl/utils/grokOutput.js';
import { applyPastedCredential, describePastedCredentials } from '../packages/core/src/agents/credentials/pastedCredentials.js';
import { providerCredentialManifest } from '../packages/core/src/agents/credentials/providerManifests.js';
import { AGENT_LOGIN_DESCRIPTORS, buildAgentLoginCommand } from '@propr/shared';

// Native Grok 2.0.21 output also exercised by the provider transport fixture.
const STARTUP_VERIFICATION_ERROR = '{"type":"error","message":"Not signed in. To authenticate without a browser, set XAI_API_KEY"}';
// Native Grok 2.0.25 output for a missing or rejected key and for a transport failure: stdout, then stderr.
const STARTUP_VERIFICATION_ERROR_2_0_25 = '{"type":"error","message":"Not signed in. To authenticate without a browser, run:\\n  grok login --device-code\\n\\n'
    + 'Alternatively, set the XAI_API_KEY environment variable or run `grok login` on a machine with a browser."}';
const STARTUP_VERIFICATION_STDERR_2_0_25 = 'Error: Not signed in. To authenticate without a browser, run:\n  grok login --device-code\n\n'
    + 'Alternatively, set the XAI_API_KEY environment variable or run `grok login` on a machine with a browser.\n';
const VERIFICATION_GUIDANCE = 'Grok could not verify credentials. Check the connected account or API key, and make sure ProPR can reach xAI.';

test('both Compose workers can write refreshed Grok credentials back', () => {
    const { services } = parse(readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8'));
    for (const name of ['worker', 'indexing-worker']) {
        assert.ok(services[name].volumes.includes('${HOME:?HOME must be set}/.grok:${HOME:?HOME must be set}/.grok:rw'));
    }
});

test('Grok selects the model and reads the prompt from stdin', () => {
    assert.deepEqual(grokArgs('work:grok-4.6'), [
        'grok', '--output-format', 'streaming-json', '--permission-mode', 'bypassPermissions', '-m', 'grok-4.6', '-p',
    ]);
    assert.deepEqual(buildAgentLoginCommand(AGENT_LOGIN_DESCRIPTORS.grok), ['grok', 'login', '--device-auth']);
});

test('Grok assembles text chunks and requires a successful end event', () => {
    const stream = [
        { type: 'info', data: 42 }, { type: 'thought', data: 'thinking' }, { type: 'text', data: 'Task ' }, { type: 'text', data: 'done.' },
        { type: 'end', stopReason: 'end_turn', sessionId: 'session' },
    ].map(event => JSON.stringify(event)).join('\n');
    assert.equal(parseGrokOutput(stream).summary, 'Task done.');
    assert.equal(parseGrokOutput(stream).sessionId, 'session');
    assert.equal(parseGrokOutput(stream).error, undefined);
    for (const input of ['', 'null', 'bad\n' + stream, '{"type":"end","stopReason":"cancelled"}',
        '{"type":"error","message":"failed"}\n' + stream]) assert.ok(parseGrokOutput(input).error);
});

test('Grok parses only native error envelopes and never forwards provider-supplied diagnostic text', () => {
    const privateText = 'https://example.invalid/session?code=fake-secret';
    const frame = (type: string, fields: object) => JSON.stringify({ type, ...fields });
    const parsedError = (fields: object) => parseGrokOutput(frame('error', fields));
    for (const [fields, failure, expected] of [
        [{ code: 'UNAUTHENTICATED', message: privateText }, 'auth', 'Grok authentication failed. Check this agent’s sign-in or API key, then retry.'],
        [{ error: { status: 429, message: privateText } }, 'quota', 'Grok usage limit reached. Check the account usage before retrying.'],
        [{ code: 'model_not_found', message: privateText }, 'model', 'Grok rejected the selected model. Choose a model available to this account and CLI.'],
        [{ code: 'configuration_error', message: privateText }, 'config', 'Grok CLI rejected a launch option or configuration. Check the agent configuration and CLI version.'],
    ] as const) {
        const parsed = parsedError(fields);
        assert.equal(parsed.failure, failure);
        assert.equal(parsed.error, expected);
    }
    for (const native of [STARTUP_VERIFICATION_ERROR, STARTUP_VERIFICATION_ERROR_2_0_25]) {
        assert.equal(parseGrokOutput(native).failure, 'verification');
        assert.equal(parseGrokOutput(native).error, VERIFICATION_GUIDANCE);
    }
    const hint2025 = JSON.parse(STARTUP_VERIFICATION_ERROR_2_0_25).message as string;
    for (const message of [privateText, 'Currently signed in', 'Already signed in', 'Not signed in', 'Sign in at ' + privateText,
        JSON.parse(STARTUP_VERIFICATION_ERROR).message + ': ' + privateText,
        hint2025 + '\n' + privateText, hint2025.split('\n')[0] + '\n' + privateText,
        'Authentication failed: token=fake-secret', 'Authentication failed\nhttps://example.invalid/']) {
        const parsed = parsedError({ message });
        assert.equal(parsed.failure, undefined);
        assert.equal(parsed.error, 'Grok reported an error');
    }
    assert.equal(parseGrokOutput(frame('text', { data: 'Authentication failed', code: '401' })).failure, undefined);
    assert.equal(parseGrokOutput(frame('end', { stopReason: privateText })).error, 'Grok stopped before completing the turn');
});

test('Grok pasted subscriptions require an xAI account key and user ID', () => {
    const manifest = providerCredentialManifest('grok', 'config');
    assert.deepEqual(manifest?.entries.map(entry => entry.path), ['auth.json', 'config.toml']);
    assert.equal(manifest?.entries[0].refresh, true);
    const value = { 'https://auth.x.ai::account': { key: 'example-abcd', user_id: 'test-user' } };
    const stored = applyPastedCredential('grok-auth-json', JSON.stringify(value), undefined);
    assert.deepEqual(JSON.parse(stored.toString()), value);
    assert.deepEqual(describePastedCredentials('grok', () => stored), [{ kind: 'grok-auth-json', set: true, last4: 'abcd' }]);
    const unified = { 'cursor::session': { key: 'unified-wxyz', auth_mode: 'oidc' } };
    const storedUnified = applyPastedCredential('grok-auth-json', JSON.stringify(unified), undefined);
    assert.deepEqual(JSON.parse(storedUnified.toString()), unified);
    assert.deepEqual(describePastedCredentials('grok', () => storedUnified), [{ kind: 'grok-auth-json', set: true, last4: 'wxyz' }]);
    for (const invalid of ['[]', '{}', 'bad', '{"https://auth.x.ai::account":{"key":"example"}}']) {
        assert.throws(() => applyPastedCredential('grok-auth-json', invalid, undefined));
    }
});

test('Grok analysis forwards the deadline and treats nonzero exits and timeouts as failures', async t => {
    const previousDemoMode = process.env.PROPR_DEMO_MODE;
    process.env.PROPR_DEMO_MODE = 'true';
    t.after(() => {
        if (previousDemoMode === undefined) delete process.env.PROPR_DEMO_MODE;
        else process.env.PROPR_DEMO_MODE = previousDemoMode;
    });
    const { PassThrough } = await import('node:stream');
    const { GrokAgent } = await import('../packages/core/src/agents/impl/GrokAgent.js');
    const { DockerRuntime } = await import('../packages/core/src/agents/runtime/dockerRuntime.js');
    type DockerStart = InstanceType<typeof DockerRuntime>['start'];
    const { closeConnection } = await import('../packages/core/src/db/connection.js');
    t.after(closeConnection);
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const configPath = mkdtempSync(join(tmpdir(), 'grok-account-'));
    writeFileSync(join(configPath, 'auth.json'), '{}');
    t.after(() => rmSync(configPath, { recursive: true, force: true }));
    const runRoot = mkdtempSync(join(tmpdir(), 'grok-runs-'));
    t.after(() => rmSync(runRoot, { recursive: true, force: true }));
    for (const name of ['PROPR_AGENT_CREDENTIAL_RUN_DIR', 'PROPR_AGENT_CREDENTIAL_BROKER', 'PROPR_MANAGED_LOGS']) {
        const previous = process.env[name];
        t.after(() => {
            if (previous === undefined) delete process.env[name];
            else process.env[name] = previous;
        });
        delete process.env[name];
    }
    process.env.PROPR_AGENT_CREDENTIAL_RUN_DIR = runRoot;
    writeFileSync(join(configPath, 'sessions.db'), 'personal');
    writeFileSync(join(configPath, 'config.toml'), '');
    const prompt = 'x'.repeat(128 * 1024 + 1);
    let subscription = false;
    let stdout = '{"type":"text","data":"OK"}\n{"type":"end","stopReason":"end_turn"}';
    let exitCode = 0;
    let stderr = '';
    let timedOut = false;
    t.mock.method(DockerRuntime.prototype, 'start', (spec: Parameters<DockerStart>[0], options: Parameters<DockerStart>[1] = {}) => {
        assert.equal(spec.stdin, true);
        assert.ok(options.stdinData?.startsWith(prompt));
        assert.ok(renderDockerRunArgs(spec).every(arg => Buffer.byteLength(arg) < 128 * 1024));
        assert.equal(options.timeout, 12345);
        assert.equal(spec.workspace.mode, 'none');
        assert.equal(spec.entrypoint, '/opt/propr/grok-entrypoint.sh');
        const mount = spec.mounts.find(m => m.target === '/home/node/.grok');
        assert.ok(mount?.type === 'bind' && mount.credentialStore?.perRun);
        assert.notEqual(mount.source, configPath);
        assert.ok(spec.env.some(entry => entry.name === 'PROPR_GROK_STAGED_CREDENTIALS' && entry.value === '1'));
        assert.ok(renderDockerRunArgs(spec).includes(`${mount.source}:/home/node/.grok:rw`));
        assert.deepEqual(readdirSync(mount.source).sort(), subscription ? ['auth.json', 'config.toml'] : ['config.toml']);
        assert.equal(spec.env.some(entry => entry.name === 'XAI_API_KEY'), !subscription);
        assert.equal(options.extraEnvVars?.XAI_API_KEY, subscription ? undefined : 'test-key');
        return { spec, stdout: new PassThrough(), stderr: new PassThrough(),
            wait: async () => ({ stdout, stderr, exitCode, timedOut, messageTimestamps: new Map() }),
            stop: async () => {}, inspect: async () => ({ name: spec.name, liveness: 'stopped' }), isAlive: async () => false };
    });
    const agent = new GrokAgent({ id: 'work', alias: 'work', type: 'grok', enabled: true, runtime: 'docker',
        configPath, envVars: { XAI_API_KEY: 'test-key' }, dockerImage: 'test', supportedModels: ['grok-4.7'] });
    const analyze = () => agent.analyze(prompt, { timeoutMs: 12345, skipUsageTracking: true, suppressLlmLog: true });
    assert.equal((await analyze()).response, 'OK');
    subscription = true;
    writeFileSync(join(configPath, 'auth.json'), JSON.stringify({ 'https://auth.x.ai::account': { key: 'test', user_id: 'user' } }));
    process.env.PROPR_AGENT_CREDENTIAL_BROKER = 'per-run';
    assert.equal((await analyze()).response, 'OK');
    stdout = '{"type":"text","data":"partial"}\n{"type":"text","data":42}\n{"type":"end","stopReason":"end_turn"}';
    const malformed = await analyze();
    assert.equal(malformed.success, false);
    assert.match(malformed.error ?? '', /Malformed Grok text chunk/);
    exitCode = 7;
    assert.equal((await analyze()).error, 'Grok exited with status 7');

    stdout = STARTUP_VERIFICATION_ERROR_2_0_25;
    exitCode = 1;
    assert.equal((await analyze()).error, VERIFICATION_GUIDANCE);
    stdout = '';
    stderr = STARTUP_VERIFICATION_STDERR_2_0_25;
    assert.equal((await analyze()).error, VERIFICATION_GUIDANCE);
    stderr = '';

    stdout = STARTUP_VERIFICATION_ERROR;
    exitCode = 1;
    const unverified = await analyze();
    assert.equal(unverified.error, VERIFICATION_GUIDANCE);
    const { createAgentHealthCheck } = await import('../packages/api/services/agentHealthCheck.js');
    const check = createAgentHealthCheck({ loadAgents: async () => [agent.config], createAgent: () => ({ analyze }) });
    const health = await check(agent.config.id);
    assert.equal(health?.error, VERIFICATION_GUIDANCE);
    assert.equal(health?.errorCode, 'unknown'); // Do not turn a connectivity failure into a forced login.

    const privateText = 'https://example.invalid/session?code=fake-secret';
    stdout = JSON.stringify({ type: 'error', code: '401', message: privateText });
    stderr = 'Usage limit reached'; // Authoritative native error takes precedence.
    assert.equal((await analyze()).error, 'Grok authentication failed. Check this agent’s sign-in or API key, then retry.');

    stdout = JSON.stringify({ type: 'text', data: 'Not signed in' }); // Generated text isn't a diagnostic.
    for (const [diagnostic, expected] of [
        ['Error: 401 Unauthorized.', 'Grok authentication failed. Check this agent’s sign-in or API key, then retry.'],
        ['429 Too Many Requests', 'Grok usage limit reached. Check the account usage before retrying.'],
        ['Error: unknown model "grok-4.7"', 'Grok rejected the selected model. Choose a model available to this account and CLI.'],
        ["error: unexpected argument '--permission-mode' found", 'Grok CLI rejected a launch option or configuration. Check the agent configuration and CLI version.'],
    ]) {
        stderr = 'CLI startup\n' + diagnostic;
        assert.equal((await analyze()).error, expected);
    }

    stdout = JSON.stringify({ type: 'error', message: privateText });
    for (const diagnostic of ['Currently signed in', 'Not signed in.', 'Authentication failed: ' + privateText, 'Unknown transport failure: fake-secret',
        'x'.repeat(8192) + 'Authentication failed']) {
        stderr = diagnostic;
        assert.equal((await analyze()).error, 'Grok exited with status 1');
    }
    exitCode = 0;
    assert.equal((await analyze()).error, 'Grok reported an error');
    stderr = 'Not signed in';
    timedOut = true;
    exitCode = 7;
    assert.equal((await analyze()).error, 'Grok execution stopped (timeout)');
});
