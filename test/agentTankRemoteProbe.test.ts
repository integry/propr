/**
 * Bundled Agent Tank without a Docker daemon (a Fly-launched instance, #4113).
 *
 * The probe must run on the agent runtime the agents use - a Sprite or a Fly
 * Machine started through the login path - with only the credential files
 * Agent Tank reads copied in from the managed store, and must return parsed
 * statuses exactly like the Docker probe. It must never call Docker, never
 * take a slot a queued run needs, and refresh Claude tokens in-process.
 */

import { after, afterEach, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { AgentConfig } from '../packages/core/src/agents/types.js';

// The connection can be initialized by transitive Core imports below. Own its
// SQLite file before loading any of them, including during focused test reruns.
assert.equal(process.env.NODE_ENV, 'test', 'Agent Tank needs the isolated test database');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-remote-tank-'));
const fixtureVariables = ['DATA_DIR', 'DB_FILENAME', 'PROPR_SPRITES_TOKEN', 'SPRITES_TOKEN'] as const;
const inherited = fixtureVariables.map(name => [name, process.env[name]] as const);
for (const name of fixtureVariables) delete process.env[name];
process.env.DATA_DIR = path.join(root, 'db');

await mock.module('../packages/core/src/utils/logger.js', {
    defaultExport: { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {} },
});

const dockerRuns: string[][] = [];
await mock.module('../packages/core/src/claude/docker/dockerExecutor.js', {
    namedExports: {
        executeDockerCommand: async (_command: string, args: string[]) => {
            dockerRuns.push(args);
            return { exitCode: 0, stdout: '{}', stderr: '', messageTimestamps: new Map() };
        },
    },
});

await mock.module('../packages/core/src/agents/AgentRegistry.js', {
    namedExports: {
        AgentRegistry: { getInstance: () => ({ ensureInitialized: async () => {}, getAllAgents: () => [{ config: { dockerImage: 'propr/agent:test' } }] }) },
    },
});

let configuredAgents: AgentConfig[] = [];
const realConfigPaths = await import('../packages/core/src/config/agentConfigPaths.js');
await mock.module('../packages/core/src/config/configManager.js', {
    namedExports: {
        loadAgentTankSettings: async () => ({ mode: 'bundled', enabled: true, url: '' }),
        loadAgents: async (): Promise<AgentConfig[]> => configuredAgents,
        resolveConfigPath: realConfigPaths.resolveConfigPath,
        resolveCodexConfigPath: realConfigPaths.resolveCodexConfigPath,
    },
});

const {
    bundledAgentTankAvailability, canRunBundledAgentTank, clearBundledAgentTankCache, getBundledAgentTankProbeIssue,
    getBundledStatusForAlias, getBundledStatusesForDelta, getBundledUsageView, readBundledStatusesWithoutWaiting, refreshBundledStatuses,
} = await import('../packages/core/src/services/agentTankBundledRunner.js');
const { getEventPublisher } = await import('../packages/core/src/utils/eventPublisher.js');
const { setLastKnownStore } = await import('../packages/core/src/services/agentTankBundledLastKnown.js');
const { normalizeAgentTankAgents } = await import('../packages/core/src/services/agentTankTypes.js');
const { setBundledTransportDependencies, NO_DOCKER_DAEMON_REASON } = await import('../packages/core/src/services/agentTankBundledTransport.js');
const { REMOTE_AGENT_TANK_DIR, prepareRemoteAgentTankFiles } = await import('../packages/core/src/services/agentTankRemoteProbe.js');
const {
    AGENT_TANK_AGY_ONBOARDING, AGENT_TANK_CLAUDE_PROFILE_KEYS, AGENT_TANK_PROVIDER_FILES, buildBundledAgentTankConfig,
} = await import('../packages/core/src/services/agentTankBundledConfig.js');
const runtimeScript = await import('../scripts/agent-tank-runtime.mjs');
const { resetClaudeOAuthRefreshState } = await import('../packages/core/src/services/agentTankClaudeOAuthRefresh.js');
const { setIdleShutdownPendingForTests } = await import('../packages/core/src/idle/idleShutdownListener.js');
const { registerAgentRuntime } = await import('../packages/core/src/agents/runtime/registry.js');
const { startSpriteLogin } = await import('../packages/core/src/agents/runtime/sprites/spritesLogin.js');
const { FLY_LOGIN_PREFIX, flyLoginRelayScript, startFlyLogin } = await import('../packages/core/src/agents/runtime/fly/flyLogin.js');
const { FLY_LOGIN_LEASE, resetFlyLoginLeftovers, setFlyLoginLeaseStore } = await import('../packages/core/src/agents/runtime/fly/flyLoginLeftovers.js');
const { FlyMachinesRuntime } = await import('../packages/core/src/agents/runtime/flyMachinesRuntime.js');
const { REMOTE_FILE_READ_SCRIPT, REMOTE_FILE_WRITE_SCRIPT, RemoteLoginCapacityError } = await import('../packages/core/src/agents/runtime/remoteLogin.js');
type MachinesApi = import('../packages/core/src/agents/runtime/fly/api.js').MachinesApi;
type MachineLaunch = import('../packages/core/src/agents/runtime/fly/api.js').MachineLaunch;
type FlyConfig = import('../packages/core/src/agents/runtime/fly/config.js').FlyConfig;

const CONFIG_FILE = `${REMOTE_AGENT_TANK_DIR}/config.json`;
const OUTPUT_FILE = `${REMOTE_AGENT_TANK_DIR}/status.json`;
const b64 = (value: string | Buffer) => Buffer.from(value).toString('base64');

// ---- the managed credential store on the instance volume ------------------

const claudeHome = path.join(root, 'claude');
const codexHome = path.join(root, 'codex');
const agyHome = path.join(root, 'agy');
fs.mkdirSync(claudeHome);
fs.mkdirSync(codexHome);
fs.mkdirSync(path.join(agyHome, 'antigravity-cli', 'cache'), { recursive: true });
fs.mkdirSync(path.join(agyHome, 'config'), { recursive: true });
/** What a managed (ProPR) Antigravity login leaves in the store: the token and nothing else. */
const agyLoginHome = path.join(root, 'agy-login');
fs.mkdirSync(path.join(agyLoginHome, 'antigravity-cli'), { recursive: true });
fs.writeFileSync(path.join(agyLoginHome, 'antigravity-cli', 'antigravity-oauth-token'), 'agy-managed-login-token');

const FRESH_ACCESS = 'sk-ant-oat01-fresh-access-token';

function writeClaudeCredentials(accessToken: string, expiresAt: number): void {
    fs.writeFileSync(path.join(claudeHome, '.credentials.json'), JSON.stringify({
        claudeAiOauth: { accessToken, refreshToken: 'sk-ant-ort01-refresh-token', expiresAt, scopes: ['user:inference'] },
    }));
}

function agent(overrides: Partial<AgentConfig>): AgentConfig {
    return { id: overrides.alias || 'agent', type: 'claude', alias: 'claude', enabled: true, dockerImage: 'propr/agent:test',
        configPath: claudeHome, supportedModels: [], ...overrides } as AgentConfig;
}

/** Provider -> the status Agent Tank answers instead of its usage (an error answer); reset before each test. */
const providerAnswers: Record<string, object> = {};

/** What Agent Tank prints for the providers in a config, so the output follows what was copied in. */
function agentTankOutput(config: { agents: Array<{ provider: string; id: string }> }): string {
    const usage: Record<string, object> = { claude: { session: { percent: 42 } }, codex: { fiveHour: { percentUsed: 3 } } };
    return 'Agent Tank 0.10.0\n' + JSON.stringify(Object.fromEntries(config.agents.map(entry =>
        [entry.id, { name: entry.id, usage: usage[entry.provider] ?? {}, ...providerAnswers[entry.provider] }])));
}

// ---- a stubbed Sprite: files written by the agent user, then Agent Tank ----

function spriteStub() {
    const files = new Map<string, Buffer>();
    const calls = { exec: [] as string[][], spawned: [] as string[][], acquired: [] as unknown[], discarded: 0 };
    const sprite = {
        name: 'propr-test-aux-1',
        async execFile(_file: string, args: string[]) {
            calls.exec.push(args);
            const script = args[args.indexOf('-c') + 1];
            if (script === REMOTE_FILE_WRITE_SCRIPT) {
                const [target, content] = args.slice(args.indexOf('-c') + 3);
                files.set(target, Buffer.from(content, 'base64'));
            }
            if (script === REMOTE_FILE_READ_SCRIPT) {
                const target = args[args.length - 1];
                return { stdout: files.has(target) ? `F:${b64(files.get(target)!)}` : 'M', stderr: '', exitCode: 0 };
            }
            return { stdout: '', stderr: '', exitCode: 0 };
        },
        spawn(_file: string, args: string[]) {
            calls.spawned.push(args);
            const command = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill() {} });
            setImmediate(() => {
                const config = JSON.parse(files.get(CONFIG_FILE)!.toString());
                files.set(OUTPUT_FILE, Buffer.from(agentTankOutput(config)));
                command.emit('exit', 0);
            });
            return command;
        },
    };
    const pool = {
        acquire: async (_signal: AbortSignal, _observer?: unknown, _servers?: unknown, options?: unknown) => {
            calls.acquired.push(options);
            return { sprite } as never;
        },
        discard: async () => { calls.discarded++; },
    };
    return { files, calls, pool };
}

// ---- a stubbed Fly Machines API: Machine files, relay polls, file reads -----

function machinesStub({ live = 0 } = {}) {
    const files = new Map<string, Buffer>();
    const calls = { created: [] as MachineLaunch[], destroyed: [] as string[] };
    const api: MachinesApi = {
        async create(launch) {
            calls.created.push(launch);
            for (const file of launch.config.files) files.set(file.guest_path, Buffer.from(file.raw_value, 'base64'));
            return 'm-probe';
        },
        async exec(_id, args) {
            const script = args[args.indexOf('-c') + 1] ?? '';
            if (script.includes('tail -c')) {
                // The relay ran Agent Tank to completion: its output exists, the exit status is 0.
                const config = JSON.parse(files.get(CONFIG_FILE)!.toString());
                files.set(OUTPUT_FILE, Buffer.from(agentTankOutput(config)));
                return { stdout: '0\n', exit_code: 0 };
            }
            if (script === REMOTE_FILE_READ_SCRIPT) {
                const target = args[args.length - 1];
                return { stdout: files.has(target) ? `F:${b64(files.get(target)!)}` : 'M', exit_code: 0 };
            }
            return { stdout: '', exit_code: 0 };
        },
        async signal() {},
        async destroy(id) { calls.destroyed.push(id); },
        async gone() { return true; },
        async find() { return undefined; },
        async list() { return Array.from({ length: live }, (_, index) => ({ id: `x${index}`, name: `propr-${index}`, state: 'started' })); },
    };
    return { api, files, calls };
}

const flyConfig = (overrides: Partial<FlyConfig> = {}): FlyConfig => ({
    token: 'fly-api-token-value', app: `agents-${Math.random().toString(36).slice(2)}`, image: 'registry.fly.io/agents:bundle', bootTimeout: 2000,
    credentialRetention: 1, maxMachines: undefined, region: undefined, guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 1024 }, ...overrides,
});

function useFly(api: MachinesApi, config: FlyConfig): void {
    setBundledTransportDependencies({
        dockerAvailable: () => false,
        runtimeOf: async () => 'fly-machines',
        remoteBackend: runtime => ({ runtime, start: request => startFlyLogin(api, config, request, { pollMs: 1 }) }),
    });
}

/** Sprites through the runtime registry, as on a Fly-launched instance: only the runtime's API is stubbed. */
function useSprites(stub: ReturnType<typeof spriteStub>): void {
    registerAgentRuntime('sprites', () => ({
        kind: 'sprites',
        capabilities: { supportsBindMounts: false, supportsRestrictedNetwork: true, supportsMcpPrivateNetwork: false, reattach: false },
        start: () => { throw new Error('agent runs are not part of this test'); },
        startLogin: (request: Parameters<typeof startSpriteLogin>[1]) => startSpriteLogin(stub.pool, request),
    }) as never);
    process.env.PROPR_SPRITES_TOKEN = 'sprites-token-value';
    setBundledTransportDependencies({ dockerAvailable: () => false, runtimeOf: async () => 'sprites' });
}

const { db, closeConnection } = await import('../packages/core/src/db/connection.js');
before(async () => {
    // The production Sprites transport checks sealed Settings first, even for
    // an env-only configuration. Use the same schema with this file's own DB.
    const { up: definitions } = await import('../packages/core/src/db/migrations/20261006000000_create_agent_definitions.js');
    const { up: identity } = await import('../packages/core/src/db/migrations/20261013210000_extension_profiles.js');
    const { up: credentials } = await import('../packages/core/src/db/migrations/20261114000000_plugin_installations.js');
    await definitions(db);
    await identity(db);
    await credentials(db);
});
after(async () => {
    try { await closeConnection(); }
    finally {
        fs.rmSync(root, { recursive: true, force: true });
        for (const [name, value] of inherited) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    }
});

beforeEach(() => {
    // Never the instance's Redis: a test that wants persistence installs its own store.
    setLastKnownStore(null);
    for (const provider of Object.keys(providerAnswers)) delete providerAnswers[provider];
    resetClaudeOAuthRefreshState();
    clearBundledAgentTankCache();
    dockerRuns.length = 0;
    writeClaudeCredentials(FRESH_ACCESS, Date.now() + 3_600_000);
    fs.writeFileSync(path.join(claudeHome, '.claude.json'), JSON.stringify({
        oauthAccount: { emailAddress: 'someone@example.test' }, userID: 'u-1', hasCompletedOnboarding: true,
        projects: { '/private/repo': { history: ['do not copy'] } },
    }));
    fs.writeFileSync(path.join(claudeHome, 'history.jsonl'), 'private session history\n');
    fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'codex-access-token-value' } }));
    fs.writeFileSync(path.join(codexHome, 'history.jsonl'), 'private codex history\n');
    fs.writeFileSync(path.join(agyHome, 'antigravity-cli', 'antigravity-oauth-token'), 'agy-oauth-token-value');
    fs.writeFileSync(path.join(agyHome, 'antigravity-cli', 'cache', 'onboarding.json'), JSON.stringify({ completed: true }));
    fs.writeFileSync(path.join(agyHome, 'antigravity-cli', 'conversation_summaries.db'), 'private agy conversations');
    fs.writeFileSync(path.join(agyHome, 'config', 'config.json'), JSON.stringify({ private: true }));
    configuredAgents = [
        agent({ alias: 'claude', type: 'claude', configPath: claudeHome }),
        agent({ alias: 'codex', type: 'codex', configPath: codexHome }),
    ];
    // The default configuration: no remote probe interval.
    delete process.env.AGENT_TANK_REMOTE_MIN_INTERVAL_MS;
});

afterEach(() => {
    setLastKnownStore(undefined);
    resetFlyLoginLeftovers();
    setBundledTransportDependencies();
    setIdleShutdownPendingForTests(false);
    clearBundledAgentTankCache();
    delete process.env.PROPR_SPRITES_TOKEN;
    delete process.env.AGENT_TANK_REMOTE_MIN_INTERVAL_MS;
    delete process.env.AGENT_TANK_BUNDLED_TIMEOUT_MS;
});

test('on Sprites the probe runs on the login Sprite with the credentials copied in and returns parsed statuses', async () => {
    const stub = spriteStub();
    useSprites(stub);

    const agents = await refreshBundledStatuses({ force: true });

    assert.deepEqual(agents, {
        claude: { name: 'claude', usage: { session: { percent: 42 } }, error: null },
        codex: { name: 'codex', usage: { fiveHour: { percentUsed: 3 } }, error: null },
    });
    assert.deepEqual(dockerRuns, [], 'no Docker call without a daemon');
    // The login Sprite, which the task pool never counts, and no queueing behind agent runs.
    assert.deepEqual(stub.calls.acquired, [{ maxQueueMs: 5000, login: true }]);
    assert.equal(stub.calls.discarded, 1, 'the probe Sprite is deleted');

    // Only Agent Tank's allowlist travels, as the agent user's private copies.
    assert.deepEqual([...stub.files.keys()].filter(file => file !== OUTPUT_FILE).sort(), [
        `${REMOTE_AGENT_TANK_DIR}/0/.claude.json`,
        `${REMOTE_AGENT_TANK_DIR}/0/.credentials.json`,
        `${REMOTE_AGENT_TANK_DIR}/1/auth.json`,
        CONFIG_FILE,
    ]);
    assert.match(stub.files.get(`${REMOTE_AGENT_TANK_DIR}/0/.credentials.json`)!.toString(), new RegExp(FRESH_ACCESS));
    assert.deepEqual(JSON.parse(stub.files.get(`${REMOTE_AGENT_TANK_DIR}/0/.claude.json`)!.toString()),
        { hasCompletedOnboarding: true, oauthAccount: { emailAddress: 'someone@example.test' }, userID: 'u-1' });
    const writes = stub.calls.exec.filter(args => args.includes(REMOTE_FILE_WRITE_SCRIPT));
    assert.ok(writes.every(args => args.slice(0, 4).join(' ') === '-n /usr/local/bin/su-exec node /bin/sh'), 'written by the agent user');
    assert.deepEqual(JSON.parse(stub.files.get(CONFIG_FILE)!.toString()), {
        agents: [
            { provider: 'claude', id: 'claude', configPath: `${REMOTE_AGENT_TANK_DIR}/0` },
            { provider: 'codex', id: 'codex', configPath: `${REMOTE_AGENT_TANK_DIR}/1` },
        ],
        dockerAccess: false,
        claudeApi: true,
    });
    // Agent Tank itself, as the agent user, its JSON written to a file instead of the terminal.
    const spawned = stub.calls.spawned[0];
    assert.deepEqual(spawned.slice(0, 5), ['-n', '/usr/local/bin/su-exec', 'node', 'env', '-i']);
    assert.ok(spawned.join(' ').includes('agent-tank --once --json --config'));
    // Provenance survives the remote path: an alias read answers for the inspected account.
    assert.deepEqual(getBundledStatusForAlias('codex'), { name: 'codex', usage: { fiveHour: { percentUsed: 3 } }, error: null });
});

test('the default Agent Tank transport uses a Settings-only Sprites credential', async () => {
    const stub = spriteStub();
    useSprites(stub);
    delete process.env.PROPR_SPRITES_TOKEN;
    const previousKey = process.env.PROPR_CREDENTIAL_ENCRYPTION_KEY;
    const actor = 'agent-tank-settings-fixture';
    process.env.PROPR_CREDENTIAL_ENCRYPTION_KEY = 'synthetic-agent-tank-fixture-key';
    try {
        const { instanceSpriteCredentials } = await import('../packages/core/src/agents/runtime/sprites/spriteCredentials.js');
        const store = await instanceSpriteCredentials();
        const before = await store.current();
        assert.equal(before.source, 'none');
        await store.save(before, { token: 'synthetic-agent-tank-sprites-token', organization: 'test-org', actor }, async () => {});
        assert.deepEqual(await bundledAgentTankAvailability(), { usable: true, agents: 2, transports: ['sprites'] });
        const measured = await refreshBundledStatuses({ force: true });
        assert.deepEqual(Object.keys(measured ?? {}).sort(), ['claude', 'codex']);
        assert.equal(stub.calls.acquired.length, 1);
    } finally {
        await db('plugin_secrets').where({ set_by: actor }).delete();
        if (previousKey === undefined) delete process.env.PROPR_CREDENTIAL_ENCRYPTION_KEY;
        else process.env.PROPR_CREDENTIAL_ENCRYPTION_KEY = previousKey;
    }
});

test('a remote Claude measurement clears the recorded failure of the login it copied, and an error row does not', async () => {
    const { claudeLoginFingerprint, memoryAgentAuthFailureStore, readAgentAuthFailure, recordClaudeLoginRejected, setAgentAuthFailureStore } =
        await import('../packages/core/src/agents/credentials/agentAuthFailures.js');
    setAgentAuthFailureStore(memoryAgentAuthFailureStore());
    try {
        useSprites(spriteStub());
        const login = claudeLoginFingerprint(fs.readFileSync(path.join(claudeHome, '.credentials.json')));
        // A run saw this login's refresh rejected; its access token is still current, so the pre-refresh does nothing.
        assert.equal(await recordClaudeLoginRejected('claude', claudeHome, { source: 'run', login }), true);

        providerAnswers.claude = { usage: {}, error: 'OAuth session expired' };
        await refreshBundledStatuses({ force: true });
        assert.ok(await readAgentAuthFailure('claude', login), 'an error row says nothing about the login');

        delete providerAnswers.claude;
        await refreshBundledStatuses({ force: true });
        assert.equal(await readAgentAuthFailure('claude', login), undefined);
    } finally {
        setAgentAuthFailureStore(undefined);
    }
});

test('a remote Claude measurement refused for an OAuth-expired login records the login it copied; other errors do not', async () => {
    const { claudeLoginFingerprint, memoryAgentAuthFailureStore, readAgentAuthFailure, setAgentAuthFailureStore } =
        await import('../packages/core/src/agents/credentials/agentAuthFailures.js');
    setAgentAuthFailureStore(memoryAgentAuthFailureStore());
    try {
        useSprites(spriteStub());
        const login = claudeLoginFingerprint(fs.readFileSync(path.join(claudeHome, '.credentials.json')))!;

        providerAnswers.claude = { usage: {}, error: 'API Error: 429 rate_limit_error' };
        await refreshBundledStatuses({ force: true });
        providerAnswers.claude = { usage: {}, error: 'API Error: Connection error. getaddrinfo ENOTFOUND api.anthropic.com' };
        await refreshBundledStatuses({ force: true });
        assert.equal(await readAgentAuthFailure('claude', login), undefined);

        // The access token is still current, so the pre-refresh passed; only the measurement is refused.
        providerAnswers.claude = { usage: {}, error: 'Failed to authenticate: OAuth session expired and could not be refreshed' };
        await refreshBundledStatuses({ force: true });
        assert.equal((await readAgentAuthFailure('claude', login))?.source, 'probe');
    } finally {
        delete providerAnswers.claude;
        setAgentAuthFailureStore(undefined);
    }
});

/** Every file under `dir`, relative to it, with its mode and content. */
function snapshotTree(dir: string): Record<string, { mode: number; content: string }> {
    const tree: Record<string, { mode: number; content: string }> = {};
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const file = path.join(entry.parentPath, entry.name);
        tree[path.relative(dir, file)] = { mode: fs.statSync(file).mode & 0o777, content: fs.readFileSync(file, 'utf8') };
    }
    return tree;
}

test('the remote probe prepares what scripts/agent-tank-runtime.mjs prepares on the Docker path: same claudeApi, files and modes', () => {
    // One allowlist for both paths.
    assert.deepEqual(AGENT_TANK_PROVIDER_FILES, runtimeScript.PROVIDER_FILES);
    assert.deepEqual(AGENT_TANK_CLAUDE_PROFILE_KEYS, runtimeScript.CLAUDE_PROFILE_KEYS);
    assert.deepEqual(AGENT_TANK_AGY_ONBOARDING, runtimeScript.AGY_ONBOARDING);

    const all = [
        { provider: 'claude', agentType: 'claude' as const, alias: 'claude', hostPath: claudeHome },
        { provider: 'codex', agentType: 'codex' as const, alias: 'codex', hostPath: codexHome },
        { provider: 'agy', agentType: 'antigravity' as const, alias: 'agy', hostPath: agyHome },
    ];
    const agyLogin = { provider: 'agy', agentType: 'antigravity' as const, alias: 'agy-login', hostPath: agyLoginHome };
    for (const sources of [all, all.slice(0, 1), all.slice(1), all.slice(2), [agyLogin], [all[0], agyLogin]]) {
        // The Docker path: the runner's config with the stores mounted, prepared by the image's runtime script.
        const dockerDir = fs.mkdtempSync(path.join(root, 'docker-'));
        const dockerConfigFile = path.join(dockerDir, 'config.json');
        fs.writeFileSync(dockerConfigFile, buildBundledAgentTankConfig(sources.map(source => ({
            provider: source.provider, alias: source.alias, configPath: source.hostPath,
        }))));
        runtimeScript.prepareAgentTankRuntime(dockerConfigFile);
        const dockerConfig = JSON.parse(fs.readFileSync(dockerConfigFile, 'utf8')) as {
            agents: Array<{ provider: string; configPath: string }>; claudeApi?: boolean;
        };

        const { files } = prepareRemoteAgentTankFiles(sources);
        const remoteConfig = JSON.parse(files.find(file => file.path === CONFIG_FILE)!.content.toString('utf8')) as typeof dockerConfig;

        assert.equal(remoteConfig.claudeApi, dockerConfig.claudeApi, `claudeApi for ${sources.map(s => s.provider)}`);
        assert.equal(remoteConfig.claudeApi, sources.some(source => source.provider === 'claude') ? true : undefined);
        const strip = (config: typeof dockerConfig) => ({ ...config, agents: config.agents.map(({ configPath: _path, ...entry }) => entry) });
        assert.deepEqual(strip(remoteConfig), strip(dockerConfig));

        dockerConfig.agents.forEach((dockerEntry, index) => {
            const remoteHome = remoteConfig.agents[index].configPath;
            const remoteTree = Object.fromEntries(files.filter(file => file.path.startsWith(remoteHome + '/')).map(file => [
                path.posix.relative(remoteHome, file.path),
                { mode: file.mode ?? 0o600, content: file.content.toString('utf8') },
            ]));
            assert.deepEqual(remoteTree, snapshotTree(dockerEntry.configPath), `${dockerEntry.provider} gets the same private copies`);
        });
        fs.rmSync(dockerDir, { recursive: true, force: true });
    }
});

test('on Fly Machines the probe runs in a Machine with the credentials as Machine files and returns parsed statuses', async () => {
    const { api, calls, files } = machinesStub();
    useFly(api, flyConfig());

    const agents = await refreshBundledStatuses({ force: true });

    assert.deepEqual(agents, {
        claude: { name: 'claude', usage: { session: { percent: 42 } }, error: null },
        codex: { name: 'codex', usage: { fiveHour: { percentUsed: 3 } }, error: null },
    });
    assert.deepEqual(dockerRuns, []);
    assert.equal(calls.created.length, 1);
    const [launch] = calls.created;
    assert.deepEqual(launch.config.files.map(file => file.guest_path).sort(), [
        `${REMOTE_AGENT_TANK_DIR}/0/.claude.json`,
        `${REMOTE_AGENT_TANK_DIR}/0/.credentials.json`,
        `${REMOTE_AGENT_TANK_DIR}/1/auth.json`,
        CONFIG_FILE,
    ]);
    assert.ok(launch.config.files.every(file => file.mode === 0o600));
    assert.match(files.get(`${REMOTE_AGENT_TANK_DIR}/1/auth.json`)!.toString(), /codex-access-token-value/);
    // Fly writes Machine files as root: the relay hands them to the agent user before Agent Tank starts.
    const relay = launch.config.processes[0].cmd[0];
    assert.match(relay, /chown node:node '\/home\/node\/\.propr-agent-tank' '\/home\/node\/\.propr-agent-tank\/0'/);
    assert.ok(relay.indexOf('chown node:node') < relay.indexOf('script -qfec'));
    // Fly does not reliably apply the file mode: the relay makes every copy 0600 and its directories 0700 itself.
    for (const file of launch.config.files) {
        const chmod = relay.indexOf(`chmod 600 '${file.guest_path}'`);
        assert.ok(chmod >= 0 && chmod < relay.indexOf('script -qfec'), `${file.guest_path} is made private before Agent Tank starts`);
    }
    assert.match(relay, /chmod 700 '\/home\/node\/\.propr-agent-tank' '\/home\/node\/\.propr-agent-tank\/0' '\/home\/node\/\.propr-agent-tank\/1'/);
    assert.match(relay, /agent-tank --once --json --config/);
    assert.deepEqual(calls.destroyed, ['m-probe'], 'the probe Machine is destroyed');
});

// ---- probe Machines an earlier control plane left behind -------------------

type ListedMachine = { id: string; name: string; state?: string; createdAt?: number; expiresAt?: number };

/** A Fly app holding `existing` Machines; a destroyed one leaves the inventory, a created one joins it. */
function inventoryStub(existing: ListedMachine[]) {
    const stub = machinesStub();
    const inventory = [...existing];
    const destroyed: string[] = [];
    stub.api.create = (create => async (launch: MachineLaunch) => {
        const id = await create(launch);
        inventory.push({ id, name: launch.name, state: 'started', createdAt: Date.now(), expiresAt: Number(launch.config.metadata.propr_expires_at) });
        return id;
    })(stub.api.create.bind(stub.api));
    stub.api.destroy = async id => {
        destroyed.push(id);
        inventory.splice(inventory.findIndex(machine => machine.id === id) >>> 0, 1);
    };
    stub.api.list = async prefix => inventory.filter(machine => machine.name.startsWith(prefix));
    return { ...stub, inventory, destroyed };
}

/** Leases in Redis: `live` names are renewed by a running process. */
function leaseStore(live: string[] = []) {
    const held = new Set<string>(live.map(name => `propr:fly-login-lease:${name}`));
    return {
        held,
        store: {
            hold: async (key: string) => { held.add(key); },
            release: async (key: string) => { held.delete(key); },
            held: async (keys: readonly string[]) => keys.map(key => held.has(key)),
        },
    };
}

test('a probe Machine an earlier control plane left is destroyed before the next probe, which then runs', async () => {
    // The deploy restarted the control plane 30s into a probe: its Machine still runs the relay's backstop.
    const leftover = { id: 'm-leftover', name: `${FLY_LOGIN_PREFIX}0f6c1d2e`, state: 'started',
        createdAt: Date.now() - 2 * FLY_LOGIN_LEASE.ttlMs, expiresAt: Date.now() + 10 * 60_000 };
    const fly = inventoryStub([leftover, { id: 'm-task', name: 'propr-task', state: 'started' }]);
    const config = flyConfig({ maxMachines: 3 });
    // Nothing renews its lease any more: the process that started it is gone.
    const leases = leaseStore();
    setFlyLoginLeaseStore(leases.store);
    useFly(fly.api, config);

    assert.ok(await refreshBundledStatuses({ force: true }), 'the probe runs instead of failing for capacity');
    assert.equal(getBundledAgentTankProbeIssue(), undefined);
    assert.deepEqual(fly.destroyed, ['m-leftover', 'm-probe'], 'the leftover goes first; the agent Machine is left alone');
    assert.equal(fly.calls.created.length, 1);
    // The new probe's own lease was released with its Machine.
    assert.deepEqual([...leases.held], []);
});

test('a leftover login Machine past its deadline is destroyed without Redis, also at startup; a live probe of another process is kept', async () => {
    setFlyLoginLeaseStore(null);
    const config = flyConfig({ maxMachines: 2 });
    const expired = { id: 'm-expired', name: `${FLY_LOGIN_PREFIX}expired`, state: 'started', createdAt: Date.now() - 20 * 60_000, expiresAt: Date.now() - 1 };
    // Launched before deadlines were recorded: it lives at most as long as an interactive login.
    const legacy = { id: 'm-legacy', name: `${FLY_LOGIN_PREFIX}legacy`, state: 'started', createdAt: Date.now() - 3 * 60 * 60_000 };
    const young = { id: 'm-young', name: `${FLY_LOGIN_PREFIX}young`, state: 'started', createdAt: Date.now() - 5_000, expiresAt: Date.now() + 10 * 60_000 };
    const fly = inventoryStub([expired, legacy, young]);
    const runtime = new FlyMachinesRuntime(fly.api, {
        PROPR_FLY_API_TOKEN: config.token, PROPR_FLY_APP: config.app, PROPR_FLY_IMAGE: config.image, PROPR_FLY_MACHINES_MAX: '2',
    });
    assert.equal(await runtime.reclaimLeftoverLogins(), 2);
    assert.deepEqual(fly.destroyed.sort(), ['m-expired', 'm-legacy']);
    assert.equal(await new FlyMachinesRuntime(fly.api, {}).reclaimLeftoverLogins(), 0, 'nothing to do without Fly Machines');

    // The young Machine may be a worker's probe in progress: with its lease held it is never taken.
    setFlyLoginLeaseStore(leaseStore([`${config.app}:${young.name}`]).store);
    useFly(fly.api, config);
    assert.equal(await refreshBundledStatuses({ force: true }), undefined);
    assert.deepEqual(fly.destroyed.sort(), ['m-expired', 'm-legacy']);
    assert.match(getBundledAgentTankProbeIssue() ?? '', /waits for free fly-machines capacity/);
});

test('the probe Machine\'s backstop follows the probe timeout, not an interactive login\'s 15 minutes', async () => {
    process.env.AGENT_TANK_REMOTE_TIMEOUT_MS = String(4 * 60_000);
    try {
        const fly = inventoryStub([]);
        const config = flyConfig();
        useFly(fly.api, config);
        const before = Date.now();
        assert.ok(await refreshBundledStatuses({ force: true }));
        const [launch] = fly.calls.created;
        const relay = launch.config.processes[0].cmd[0];
        assert.match(relay, /^timeout 240 script /m);
        assert.match(relay, /^sleep 60$/m);
        // The deadline the next process reclaims it by: boot, the backstop and a minute's slack.
        const expiresAt = Number(launch.config.metadata.propr_expires_at);
        assert.ok(expiresAt >= before + config.bootTimeout + (240 + 60 + 60) * 1000 && expiresAt <= Date.now() + config.bootTimeout + 360_000);
    } finally {
        delete process.env.AGENT_TANK_REMOTE_TIMEOUT_MS;
    }
    // An interactive login keeps its limits.
    const login = flyLoginRelayScript({ command: ['claude', 'auth', 'login'], directories: [] });
    assert.match(login, /^timeout 1200 script /m);
    assert.match(login, /^sleep 900$/m);
});

test('Antigravity starts remotely the way it does in the Docker probe: same files, auto-update off, the image environment', async () => {
    configuredAgents = [agent({ alias: 'agy', type: 'antigravity', configPath: agyHome })];
    const agyFiles = [
        `${REMOTE_AGENT_TANK_DIR}/0/antigravity-cli/antigravity-oauth-token`,
        `${REMOTE_AGENT_TANK_DIR}/0/antigravity-cli/cache/onboarding.json`,
    ];

    // Fly Machines.
    const fly = machinesStub();
    useFly(fly.api, flyConfig());
    assert.ok(await refreshBundledStatuses({ force: true }));
    const [launch] = fly.calls.created;
    assert.deepEqual(launch.config.files.map(file => file.guest_path).sort(), [...agyFiles, CONFIG_FILE].sort(),
        'only the token and onboarding state travel, not conversations or the CLI config');
    assert.equal(fly.files.get(agyFiles[0])!.toString(), 'agy-oauth-token-value');
    assert.deepEqual(JSON.parse(fly.files.get(CONFIG_FILE)!.toString()), {
        agents: [{ provider: 'agy', id: 'agy', configPath: `${REMOTE_AGENT_TANK_DIR}/0` }], dockerAccess: false,
    });
    const relay = launch.config.processes[0].cmd[0];
    // Without it Antigravity replaces its own binary during startup and Agent Tank reports
    // "Process exited during spawn before handlers were attached".
    assert.match(relay, /'AGY_CLI_DISABLE_AUTO_UPDATE=true'/);
    assert.match(relay, /'PROPR_AGENT_TYPE=agent-tank'/);
    assert.ok(relay.includes('HOME=/home/node'));
    for (const file of agyFiles) assert.ok(relay.includes(`chmod 600 '${file}'`));
    assert.match(relay, /chmod 700 [^\n]*'\/home\/node\/\.propr-agent-tank\/0\/antigravity-cli\/cache'/);

    // Sprites.
    clearBundledAgentTankCache();
    const sprite = spriteStub();
    useSprites(sprite);
    assert.ok(await refreshBundledStatuses({ force: true }));
    assert.deepEqual([...sprite.files.keys()].filter(file => file !== OUTPUT_FILE).sort(), [...agyFiles, CONFIG_FILE].sort());
    const writes = sprite.calls.exec.filter(args => args.includes(REMOTE_FILE_WRITE_SCRIPT));
    assert.ok(writes.every(args => args[args.length - 1] === '600'), 'written 0600');
    const spawned = sprite.calls.spawned[0].join(' ');
    assert.ok(spawned.includes('AGY_CLI_DISABLE_AUTO_UPDATE=true'));
    assert.ok(spawned.includes('PROPR_AGENT_TYPE=agent-tank'));
});

test('Antigravity from a managed login (token only) gets onboarding state, so agy opens its prompt instead of the first-run wizard', async () => {
    // Regression: a store filled by ProPR's login holds only the token. Without
    // onboarding.json, agy signs in and then shows its colour-scheme and Terms
    // of Service wizard, which Agent Tank's readiness check never gets past:
    // "Timeout waiting for process to become ready".
    configuredAgents = [agent({ alias: 'agy', type: 'antigravity', configPath: agyLoginHome })];
    const token = `${REMOTE_AGENT_TANK_DIR}/0/antigravity-cli/antigravity-oauth-token`;
    const onboarding = `${REMOTE_AGENT_TANK_DIR}/0/antigravity-cli/cache/onboarding.json`;

    const fly = machinesStub();
    useFly(fly.api, flyConfig());
    assert.ok(await refreshBundledStatuses({ force: true }));
    const [launch] = fly.calls.created;
    assert.deepEqual(launch.config.files.map(file => file.guest_path).sort(), [token, onboarding, CONFIG_FILE].sort());
    assert.equal(fly.files.get(token)!.toString(), 'agy-managed-login-token');
    assert.deepEqual(JSON.parse(fly.files.get(onboarding)!.toString()), { onboardingComplete: true });
    const relay = launch.config.processes[0].cmd[0];
    assert.ok(relay.indexOf(`chmod 600 '${onboarding}'`) >= 0 && relay.indexOf(`chmod 600 '${onboarding}'`) < relay.indexOf('script -qfec'));

    clearBundledAgentTankCache();
    const sprite = spriteStub();
    useSprites(sprite);
    assert.ok(await refreshBundledStatuses({ force: true }));
    assert.deepEqual(JSON.parse(sprite.files.get(onboarding)!.toString()), { onboardingComplete: true });

    // A store with its own onboarding state keeps it.
    const { files } = prepareRemoteAgentTankFiles([{ provider: 'agy', agentType: 'antigravity', alias: 'agy', hostPath: agyHome }]);
    assert.deepEqual(JSON.parse(files.find(file => file.path === onboarding)!.content.toString()), { completed: true });
    // No token, no Antigravity entry: the onboarding state alone is never sent.
    const empty = fs.mkdtempSync(path.join(root, 'agy-empty-'));
    assert.deepEqual(prepareRemoteAgentTankFiles([{ provider: 'agy', agentType: 'antigravity', alias: 'agy', hostPath: empty }]).files, []);
});

test('a Fly probe never takes the last free Machine: it is skipped and the reason is reported', async () => {
    const { api, calls } = machinesStub({ live: 2 });
    useFly(api, flyConfig({ maxMachines: 3 }));

    assert.equal(await refreshBundledStatuses({ force: true }), undefined);
    assert.equal(calls.created.length, 0, 'no Machine was started');
    assert.match(getBundledAgentTankProbeIssue() ?? '', /waits for free fly-machines capacity/);

    // With a Machine to spare the next request probes.
    const roomy = machinesStub({ live: 1 });
    useFly(roomy.api, flyConfig({ maxMachines: 3 }));
    assert.ok(await refreshBundledStatuses({ force: true }));
    assert.equal(roomy.calls.created.length, 1);
    assert.equal(getBundledAgentTankProbeIssue(), undefined);
});

test('by default remote probes keep the existing cache and cadence: each forced and post-call refresh probes again', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const stub = spriteStub();
    useSprites(stub);
    const { refreshAgent } = await import('../packages/core/src/services/agentTankService.js');

    const first = await refreshBundledStatuses();
    assert.ok(first);
    // Within the cache TTL: the snapshot, nothing started.
    assert.deepEqual(await refreshBundledStatuses(), first);
    assert.equal(stub.calls.acquired.length, 1);
    // A forced (per-call) refresh right after the first probe gets a new measurement.
    assert.ok(await refreshBundledStatuses({ force: true }));
    assert.equal(stub.calls.acquired.length, 2);
    // A post-call measurement is not held back either.
    await refreshAgent('claude', 1000, 'post-call');
    assert.equal(stub.calls.acquired.length, 3);
    // Past the cache TTL an ordinary refresh probes again, minutes after the last one.
    clock += 61_000;
    assert.ok(await refreshBundledStatuses());
    assert.equal(stub.calls.acquired.length, 4);
    assert.equal(getBundledAgentTankProbeIssue(), undefined);
});

test('an opted-in remote interval keeps the cache and runs at most once per interval unless an operator asks', async () => {
    process.env.AGENT_TANK_REMOTE_MIN_INTERVAL_MS = String(60 * 60_000);
    const stub = spriteStub();
    useSprites(stub);

    const first = await refreshBundledStatuses();
    assert.ok(first);
    // Within the cache TTL: the snapshot, nothing started.
    assert.deepEqual(await refreshBundledStatuses(), first);
    // A forced (per-call) refresh inside the interval starts nothing and reports no new measurement.
    assert.equal(await refreshBundledStatuses({ force: true }), undefined);
    assert.equal(stub.calls.acquired.length, 1);
    // The Settings refresh button is not held back.
    assert.ok(await refreshBundledStatuses({ force: true, operator: true }));
    assert.equal(stub.calls.acquired.length, 2);
});

/** Claude on Sprites, Codex on Fly Machines: each runtime is probed, and throttled, on its own. */
function useSpritesAndFly(stub: ReturnType<typeof spriteStub>, api: MachinesApi): void {
    const fly = flyConfig();
    setBundledTransportDependencies({
        dockerAvailable: () => false,
        runtimeOf: async agentConfig => agentConfig.type === 'codex' ? 'fly-machines' : 'sprites',
        remoteBackend: runtime => runtime === 'fly-machines'
            ? { runtime, start: request => startFlyLogin(api, fly, request, { pollMs: 1 }) }
            : { runtime, start: request => startSpriteLogin(stub.pool, request) },
    });
}

test('a runtime skipped inside its interval keeps its cached entry while another runtime replaces its own', async (t) => {
    process.env.AGENT_TANK_REMOTE_MIN_INTERVAL_MS = String(15 * 60_000);
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const stub = spriteStub();
    // Provisioning the first Sprite takes minutes, so the Fly probe starts later than the Sprite probe.
    const acquire = stub.pool.acquire;
    stub.pool.acquire = async (...args) => {
        if (stub.calls.acquired.length === 0) clock += 5 * 60_000;
        return acquire(...args);
    };
    const { api, calls } = machinesStub();
    useSpritesAndFly(stub, api);

    const codex = { name: 'codex', usage: { fiveHour: { percentUsed: 3 } }, error: null };
    const claude = { name: 'claude', usage: { session: { percent: 42 } }, error: null };
    assert.deepEqual(await refreshBundledStatuses(), { claude, codex });
    assert.equal(stub.calls.acquired.length, 1);
    assert.equal(calls.created.length, 1);
    const codexMeasuredAt = clock;

    // Past the Sprite interval, still inside the Fly one: only Sprites probes.
    clock += 15 * 60_000 - 4 * 60_000;
    const agents = await refreshBundledStatuses();
    assert.equal(stub.calls.acquired.length, 2, 'the Sprite probed again');
    assert.equal(calls.created.length, 1, 'the Fly probe was skipped');
    assert.deepEqual(agents, { claude, codex }, 'the skipped runtime keeps its snapshot');
    // Provenance survives, and the kept entry keeps its original measurement time.
    assert.deepEqual(getBundledStatusForAlias('codex', { maxAgeMs: clock - codexMeasuredAt }), codex);
    assert.equal(getBundledStatusForAlias('codex'), undefined, 'not fresh enough for a per-call delta');
    assert.deepEqual(getBundledStatusForAlias('claude'), claude);
    assert.deepEqual(getBundledStatusesForDelta(), { claude }, 'the kept entry does not pass for a new measurement');
});

test('each runtime\'s entries carry the time its own probe returned, not when a slower runtime finished', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const stub = spriteStub();
    const { api, calls } = machinesStub();
    // The Sprite probe returns Claude at once; provisioning the Fly Machine for Codex then takes minutes.
    const create = api.create.bind(api);
    api.create = async launch => { clock += 5 * 60_000; return create(launch); };
    useSpritesAndFly(stub, api);

    const codex = { name: 'codex', usage: { fiveHour: { percentUsed: 3 } }, error: null };
    const claude = { name: 'claude', usage: { session: { percent: 42 } }, error: null };
    const startedAt = clock;
    assert.deepEqual(await refreshBundledStatuses({ force: true }), { claude, codex });
    assert.equal(stub.calls.acquired.length, 1);
    assert.equal(calls.created.length, 1);

    // Claude was measured five minutes ago: too old for a per-call delta, whatever Fly did since.
    assert.equal(getBundledStatusForAlias('claude', { maxAgeMs: 60_000 }), undefined);
    assert.deepEqual(getBundledStatusForAlias('claude', { maxAgeMs: clock - startedAt }), claude);
    assert.deepEqual(getBundledStatusForAlias('codex', { maxAgeMs: 60_000 }), codex);
    assert.deepEqual(getBundledStatusesForDelta(), { codex }, 'the earlier measurement does not pass for a fresh one');
});

test('a runtime whose probe fails keeps its cached entry while another runtime replaces its own', async () => {
    const stub = spriteStub();
    const { api } = machinesStub();
    useSpritesAndFly(stub, api);
    const first = await refreshBundledStatuses({ force: true });
    assert.ok(first?.codex);

    api.create = async () => { throw new Error('Fly API unavailable'); };
    const agents = await refreshBundledStatuses({ force: true });
    assert.equal(stub.calls.acquired.length, 2);
    assert.deepEqual(agents, first, 'a failed Fly probe does not erase the Codex snapshot');
    assert.deepEqual(getBundledStatusForAlias('codex', { maxAgeMs: 60 * 60_000 }), first.codex);

    // A different account configured for the provider is never answered from the kept entry.
    configuredAgents = [configuredAgents[0], agent({ alias: 'codex-work', type: 'codex', configPath: codexHome })];
    assert.deepEqual(Object.keys(await refreshBundledStatuses({ force: true }) ?? {}), ['claude']);
    assert.equal(getBundledStatusForAlias('codex-work', { maxAgeMs: 60 * 60_000 }), undefined);
});

/** A Fly Machines backend whose capacity can run out: while `full`, every probe is skipped for capacity. */
function flyWithCapacity(api: MachinesApi) {
    const state = { full: false };
    const fly = flyConfig();
    const backend = (runtime: string) => ({ runtime, start: (request: Parameters<typeof startFlyLogin>[2]) => {
        if (state.full) throw new RemoteLoginCapacityError('All 3 Machines (PROPR_FLY_MACHINES_MAX) are in use.');
        return startFlyLogin(api, fly, request, { pollMs: 1 });
    } });
    return { state, backend };
}

test('while capacity stays exhausted an expired measurement is served only within the polling cadence', async (t) => {
    // One 15 min probe interval plus the default 10 min probe bound: 25 min.
    process.env.AGENT_TANK_REMOTE_MIN_INTERVAL_MS = String(15 * 60_000);
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const { api, calls } = machinesStub();
    const { state, backend } = flyWithCapacity(api);
    setBundledTransportDependencies({ dockerAvailable: () => false, runtimeOf: async () => 'fly-machines', remoteBackend: backend });

    const first = await refreshBundledStatuses();
    assert.ok(first?.claude && first.codex);
    state.full = true;

    clock += 20 * 60_000;
    assert.deepEqual(await refreshBundledStatuses(), first, 'inside the polling cadence the last measurement still stands');
    assert.match(getBundledAgentTankProbeIssue() ?? '', /waits for free fly-machines capacity/);

    for (const minutes of [6, 60, 30 * 24 * 60]) {
        clock += minutes * 60_000;
        assert.equal(await refreshBundledStatuses(), undefined, `an expired measurement is not served ${minutes} min later`);
        assert.match(getBundledAgentTankProbeIssue() ?? '', /waits for free fly-machines capacity/);
    }
    assert.equal(calls.created.length, 1, 'no Machine started after capacity ran out');
});

test('while a remote probe is still running an expired measurement is not served', async (t) => {
    process.env.AGENT_TANK_REMOTE_MIN_INTERVAL_MS = String(15 * 60_000);
    process.env.AGENT_TANK_BUNDLED_TIMEOUT_MS = '20';
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const stub = spriteStub();
    useSprites(stub);
    const first = await refreshBundledStatuses();
    assert.ok(first);

    // The next Sprite takes a long time to provision.
    let release!: () => void;
    const provisioned = new Promise<void>(resolve => { release = resolve; });
    const acquire = stub.pool.acquire;
    stub.pool.acquire = async (...args) => { await provisioned; return acquire(...args); };

    clock += 20 * 60_000;
    assert.deepEqual(await refreshBundledStatuses(), first, 'inside the polling cadence the last measurement still stands');
    clock += 6 * 60_000;
    assert.equal(await refreshBundledStatuses(), undefined, 'past it the expired measurement is not served');
    assert.equal(stub.calls.acquired.length, 1, 'still the one probe in flight');

    // The probe finishes: its measurement is served.
    delete process.env.AGENT_TANK_BUNDLED_TIMEOUT_MS;
    release();
    assert.deepEqual(await refreshBundledStatuses(), first);
    assert.equal(stub.calls.acquired.length, 2);
});

test('an account left unmeasured past the polling cadence is dropped, not carried forward', async (t) => {
    process.env.AGENT_TANK_REMOTE_MIN_INTERVAL_MS = String(15 * 60_000);
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const stub = spriteStub();
    const { api } = machinesStub();
    const { state, backend } = flyWithCapacity(api);
    setBundledTransportDependencies({
        dockerAvailable: () => false,
        runtimeOf: async agentConfig => agentConfig.type === 'codex' ? 'fly-machines' : 'sprites',
        remoteBackend: runtime => runtime === 'fly-machines' ? backend(runtime) : { runtime, start: request => startSpriteLogin(stub.pool, request) },
    });

    const codex = { name: 'codex', usage: { fiveHour: { percentUsed: 3 } }, error: null };
    const claude = { name: 'claude', usage: { session: { percent: 42 } }, error: null };
    assert.deepEqual(await refreshBundledStatuses(), { claude, codex });
    state.full = true;

    clock += 16 * 60_000;
    assert.deepEqual(await refreshBundledStatuses(), { claude, codex }, 'Codex is kept within the polling cadence');
    clock += 16 * 60_000;
    assert.deepEqual(await refreshBundledStatuses(), { claude }, 'Codex, unmeasured for 32 min, is dropped');
    assert.equal(stub.calls.acquired.length, 3, 'Claude was measured each time');
    assert.equal(getBundledStatusForAlias('codex', { maxAgeMs: Number.MAX_SAFE_INTEGER }), undefined);
});

/** What `/api/config/agent-tank/usage` builds its bundled answer from: a refresh, then the display view. */
async function usageView() {
    const current = await refreshBundledStatuses();
    return getBundledUsageView(current ? normalizeAgentTankAgents(current) : undefined);
}

test('the usage view keeps the last rows after a capacity skip beyond the polling window, marked stale with the issue', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const { api, calls } = machinesStub();
    const { state, backend } = flyWithCapacity(api);
    setBundledTransportDependencies({ dockerAvailable: () => false, runtimeOf: async () => 'fly-machines', remoteBackend: backend });

    const fresh = await usageView();
    const measuredAt = new Date(clock).toISOString();
    assert.deepEqual(fresh.stale, [], 'a current measurement is not stale');
    assert.deepEqual(fresh.measuredAt, { claude: measuredAt, codex: measuredAt });
    assert.equal(fresh.detail, undefined);
    state.full = true;

    // Default cadence: past one probe bound (10 min) the capacity read expires.
    for (const minutes of [11, 60, 12 * 60]) {
        clock += minutes * 60_000;
        assert.equal(await refreshBundledStatuses(), undefined, 'capacity reads still expire the measurement');
        const view = await usageView();
        assert.deepEqual(view.agents, fresh.agents, `the last rows stand ${minutes} min later`);
        assert.deepEqual(view.measuredAt, fresh.measuredAt, 'each row keeps when it was measured');
        assert.deepEqual(view.stale.sort(), ['claude', 'codex']);
        assert.match(view.detail ?? '', /waits for free fly-machines capacity/, 'the issue comes alongside the rows');
    }
    assert.equal(calls.created.length, 1, 'no Machine started after capacity ran out');

    // Past the display limit (a day) nothing is left to show, and the issue says why.
    clock += 13 * 60 * 60_000;
    const expired = await usageView();
    assert.deepEqual(expired.agents, {});
    assert.match(expired.detail ?? '', /waits for free fly-machines capacity/);

    // Capacity frees up: the next probe's rows are current again.
    state.full = false;
    const back = await usageView();
    assert.deepEqual(back.stale, []);
    assert.deepEqual(back.agents, fresh.agents);
});

test('the usage view shows the last rows right after a restart, before any probe succeeds', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const saved = new Map<string, string>();
    setLastKnownStore({
        load: async () => saved.get('last-known'),
        save: async value => { saved.set('last-known', value); },
    });
    const { api } = machinesStub();
    const { state, backend } = flyWithCapacity(api);
    setBundledTransportDependencies({ dockerAvailable: () => false, runtimeOf: async () => 'fly-machines', remoteBackend: backend });

    const before = await usageView();
    assert.deepEqual(Object.keys(before.agents).sort(), ['claude', 'codex']);
    assert.ok(saved.has('last-known'), 'the measurement is persisted');

    // A control-plane restart: every in-memory cache is gone, and the first probe yields to tasks.
    clearBundledAgentTankCache();
    state.full = true;
    clock += 10 * 60_000;
    const after = await usageView();
    assert.deepEqual(after.agents, before.agents, 'the rows come back from the persisted snapshot');
    assert.deepEqual(after.measuredAt, before.measuredAt);
    assert.deepEqual(after.stale.sort(), ['claude', 'codex']);
    assert.match(after.detail ?? '', /waits for free fly-machines capacity/);
    assert.equal(getBundledStatusForAlias('claude', { maxAgeMs: Number.MAX_SAFE_INTEGER }), undefined,
        'a persisted row is display only, never capacity');
});

test('the usage view never shows an account that is no longer configured', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const stub = spriteStub();
    useSprites(stub);
    assert.deepEqual(Object.keys((await usageView()).agents).sort(), ['claude', 'codex']);

    configuredAgents = [configuredAgents[0]];
    clock += 5 * 60_000;
    const view = await usageView();
    assert.deepEqual(Object.keys(view.agents), ['claude']);
    assert.deepEqual(view.stale, []);
});

test('after a restart a replaced account\'s row is not shown while every probe is refused for capacity', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const saved = new Map<string, string>();
    setLastKnownStore({ load: async () => saved.get('last-known'), save: async value => { saved.set('last-known', value); } });
    const { api } = machinesStub();
    const { state, backend } = flyWithCapacity(api);
    setBundledTransportDependencies({ dockerAvailable: () => false, runtimeOf: async () => 'fly-machines', remoteBackend: backend });
    const before = await usageView();
    assert.deepEqual(Object.keys(before.agents).sort(), ['claude', 'codex']);
    assert.equal(JSON.parse(saved.get('last-known')!).entries.codex.alias, 'codex');

    // Codex is now another account; the control plane restarts while no Machine is free.
    configuredAgents = [configuredAgents[0], agent({ alias: 'codex-new', type: 'codex', configPath: codexHome })];
    clearBundledAgentTankCache();
    state.full = true;
    clock += 5 * 60_000;
    assert.equal(await refreshBundledStatuses({ force: true, operator: true }), undefined, 'every probe is refused');
    const view = await getBundledUsageView(readBundledStatusesWithoutWaiting());
    assert.deepEqual(Object.keys(view.agents), ['claude'], 'the former Codex account is not shown as Codex');
    assert.deepEqual(view.stale, ['claude']);
    assert.equal(view.measuredAt.codex, undefined);
    assert.match(view.detail ?? '', /waits for free fly-machines capacity/);

    // Codex removed outright: likewise gone, without any probe having run.
    configuredAgents = [configuredAgents[0]];
    assert.deepEqual(Object.keys((await usageView()).agents), ['claude']);
});

test('a replaced account\'s cached entry is not shown as current while the next probe is refused', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const { api } = machinesStub();
    const { state, backend } = flyWithCapacity(api);
    setBundledTransportDependencies({ dockerAvailable: () => false, runtimeOf: async () => 'fly-machines', remoteBackend: backend });
    assert.deepEqual(Object.keys((await usageView()).agents).sort(), ['claude', 'codex']);

    // Within the polling cadence the capacity cache still holds the old Codex account's entry.
    configuredAgents = [configuredAgents[0], agent({ alias: 'codex-new', type: 'codex', configPath: codexHome })];
    state.full = true;
    clock += 61_000;
    const held = await refreshBundledStatuses();
    assert.ok(held?.codex, 'the cache still holds the previous account\'s entry');
    const view = await getBundledUsageView(normalizeAgentTankAgents(held!));
    assert.deepEqual(Object.keys(view.agents), ['claude']);
    assert.equal(getBundledStatusForAlias('codex-new'), undefined, 'capacity reads never answer for the new account either');
});

test('an account whose credentials are unreadable for now keeps its row, stale, while every probe is refused', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const saved = new Map<string, string>();
    setLastKnownStore({ load: async () => saved.get('last-known'), save: async value => { saved.set('last-known', value); } });
    const { api } = machinesStub();
    const { state, backend } = flyWithCapacity(api);
    setBundledTransportDependencies({ dockerAvailable: () => false, runtimeOf: async () => 'fly-machines', remoteBackend: backend });
    const before = await usageView();

    // Same Codex account, but its credential directory cannot be seen right now.
    const previous = process.env.PROPR_CONTAINERIZED;
    process.env.PROPR_CONTAINERIZED = '0';
    t.after(() => { if (previous === undefined) delete process.env.PROPR_CONTAINERIZED; else process.env.PROPR_CONTAINERIZED = previous; });
    configuredAgents = [configuredAgents[0], agent({ alias: 'codex', type: 'codex', configPath: path.join(root, 'codex-unmounted') })];
    clearBundledAgentTankCache();
    state.full = true;
    clock += 5 * 60_000;
    const view = await usageView();
    assert.deepEqual(view.agents.codex, before.agents.codex, 'the account is still configured: its last row stays');
    assert.deepEqual(view.stale.sort(), ['claude', 'codex']);
});

test('a provider error keeps that provider\'s last successful row and time, stale, with the error alongside', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const saved = new Map<string, string>();
    setLastKnownStore({ load: async () => saved.get('last-known'), save: async value => { saved.set('last-known', value); } });
    useSprites(spriteStub());

    const fresh = await usageView();
    const firstAt = new Date(clock).toISOString();
    assert.deepEqual(fresh.stale, []);

    // Agent Tank answers for Claude, but with an error and no usage; Codex is measured.
    providerAnswers.claude = { usage: {}, error: 'Timeout waiting for usage data' };
    clock += 2 * 60_000;
    const view = await usageView();
    assert.deepEqual(view.agents.claude, fresh.agents.claude, 'the last successful Claude numbers stay');
    assert.equal(view.measuredAt.claude, firstAt, 'with the time they were measured');
    assert.deepEqual(view.agents.codex, fresh.agents.codex);
    assert.equal(view.measuredAt.codex, new Date(clock).toISOString(), 'Codex is a new measurement');
    assert.deepEqual(view.stale, ['claude']);
    assert.match(view.detail ?? '', /claude usage: Timeout waiting for usage data/);
    assert.match(getBundledAgentTankProbeIssue() ?? '', /Timeout waiting for usage data/);
    const persisted = JSON.parse(saved.get('last-known')!).entries;
    assert.deepEqual(persisted.claude.status.usage, { session: { percent: 42 } }, 'the persisted row is not overwritten either');
    assert.equal(persisted.claude.measuredAt, Date.parse(firstAt));

    // Still within the cache TTL: the error stands until Claude is measured again.
    assert.deepEqual((await usageView()).stale, ['claude']);

    delete providerAnswers.claude;
    clock += 61_000;
    const recovered = await usageView();
    assert.deepEqual(recovered.stale, []);
    assert.equal(recovered.measuredAt.claude, new Date(clock).toISOString());
    assert.equal(recovered.detail, undefined);
    assert.equal(getBundledAgentTankProbeIssue(), undefined);
});

/** Claude on Sprites, Codex on Fly Machines whose capacity can run out. */
function useSpritesAndFlyWithCapacity(stub: ReturnType<typeof spriteStub>, api: MachinesApi) {
    const fly = flyWithCapacity(api);
    setBundledTransportDependencies({
        dockerAvailable: () => false,
        runtimeOf: async agentConfig => agentConfig.type === 'codex' ? 'fly-machines' : 'sprites',
        remoteBackend: runtime => runtime === 'fly-machines' ? fly.backend(runtime) : { runtime, start: request => startSpriteLogin(stub.pool, request) },
    });
    return fly.state;
}

test('a row a partial refresh left unmeasured is stale with its runtime\'s issue until that runtime measures it again', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const stub = spriteStub();
    const { api } = machinesStub();
    const state = useSpritesAndFlyWithCapacity(stub, api);

    const fresh = await usageView();
    const codexAt = fresh.measuredAt.codex;
    state.full = true;

    // Claude is measured again; Codex is still within the polling cadence, so the capacity cache holds it.
    clock += 61_000;
    assert.ok((await refreshBundledStatuses({ force: true }))?.codex, 'capacity reads still get the kept entry');
    const partial = await usageView();
    assert.deepEqual(partial.stale, ['codex'], 'a retained row is not presented as current');
    assert.equal(partial.measuredAt.codex, codexAt);
    assert.equal(partial.measuredAt.claude, new Date(clock).toISOString());
    assert.match(partial.detail ?? '', /waits for free fly-machines capacity/, 'the Fly issue survives the Claude success');
    assert.match(getBundledAgentTankProbeIssue() ?? '', /waits for free fly-machines capacity/);

    // Past the polling cadence the row is still stale, and still says why.
    clock += 20 * 60_000;
    const later = await usageView();
    assert.deepEqual(later.stale, ['codex']);
    assert.match(later.detail ?? '', /waits for free fly-machines capacity/);

    // A failed Fly probe replaces the reason; the row stays stale.
    state.full = false;
    const create = api.create.bind(api);
    api.create = async () => { throw new Error('Fly API unavailable'); };
    clock += 61_000;
    const failed = await usageView();
    assert.deepEqual(failed.stale, ['codex']);
    assert.match(failed.detail ?? '', /usage probe on fly-machines failed/);
    assert.deepEqual(failed.staleProbeOnly, ['codex']);
    assert.match(failed.staleDetails?.codex ?? '', /usage probe on fly-machines failed/);
    assert.equal(failed.staleDetails?.claude, undefined);

    // Codex is measured again: current, and the issue is gone.
    api.create = create;
    clock += 61_000;
    const recovered = await usageView();
    assert.deepEqual(recovered.stale, []);
    assert.equal(recovered.staleProbeOnly, undefined);
    assert.equal(recovered.detail, undefined);
    assert.equal(getBundledAgentTankProbeIssue(), undefined);
});

for (const outcome of ['skipped for capacity', 'failed'] as const) {
    test(`after a restart a refresh that measures one runtime keeps the persisted row of another that ${outcome}`, async (t) => {
        let clock = 1_000_000_000_000;
        t.mock.method(Date, 'now', () => clock);
        const saved = new Map<string, string>();
        setLastKnownStore({ load: async () => saved.get('last-known'), save: async value => { saved.set('last-known', value); } });
        const stub = spriteStub();
        const { api } = machinesStub();
        const state = useSpritesAndFlyWithCapacity(stub, api);
        const before = await usageView();
        assert.deepEqual(Object.keys(before.agents).sort(), ['claude', 'codex']);

        // A control-plane restart; the first refresh measures Claude, while the Fly probe cannot run.
        clearBundledAgentTankCache();
        if (outcome === 'failed') api.create = async () => { throw new Error('Fly API unavailable'); };
        else state.full = true;
        clock += 5 * 60_000;
        const after = await usageView();
        assert.deepEqual(after.agents.codex, before.agents.codex, 'the persisted Codex row comes back');
        assert.equal(after.measuredAt.codex, before.measuredAt.codex);
        assert.equal(after.measuredAt.claude, new Date(clock).toISOString());
        assert.deepEqual(after.stale, ['codex']);
        assert.match(after.detail ?? '', outcome === 'failed' ? /usage probe on fly-machines failed/ : /waits for free fly-machines capacity/);
        assert.deepEqual(Object.keys(JSON.parse(saved.get('last-known')!).entries).sort(), ['claude', 'codex'],
            'the saved snapshot still has Codex');

        // Restarted again with Codex no longer configured: the persisted row is filtered out.
        clearBundledAgentTankCache();
        configuredAgents = [configuredAgents[0]];
        clock += 61_000;
        assert.deepEqual(Object.keys((await usageView()).agents), ['claude']);
        assert.deepEqual(Object.keys(JSON.parse(saved.get('last-known')!).entries), ['claude']);
    });
}

test('a Claude row whose token pre-refresh fails stays, stale with its time and reason, while Codex is measured', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const saved = new Map<string, string>();
    setLastKnownStore({ load: async () => saved.get('last-known'), save: async value => { saved.set('last-known', value); } });
    const stub = spriteStub();
    useSprites(stub);

    const fresh = await usageView();
    const firstAt = new Date(clock).toISOString();
    assert.deepEqual(Object.keys(fresh.agents).sort(), ['claude', 'codex']);

    // The Claude token expired and the in-store refresh is rejected; Codex is still measured.
    writeClaudeCredentials('sk-ant-oat01-expired-access', clock - 60_000);
    t.mock.method(globalThis, 'fetch', async () => new Response('{"error":"server_error"}', { status: 500 }));
    clock += 61_000;
    const view = await usageView();
    assert.deepEqual(view.agents.claude, fresh.agents.claude, 'the last Claude numbers stay');
    assert.equal(view.measuredAt.claude, firstAt, 'with the time they were measured');
    assert.equal(view.measuredAt.codex, new Date(clock).toISOString());
    assert.deepEqual(view.stale, ['claude']);
    assert.match(view.detail ?? '', /Claude Code credentials could not be refreshed/);
    const persisted = JSON.parse(saved.get('last-known')!).entries;
    assert.deepEqual(Object.keys(persisted).sort(), ['claude', 'codex'], 'the saved snapshot keeps Claude');
    assert.equal(persisted.claude.measuredAt, Date.parse(firstAt));

    // The credentials work again: Claude is current and the reason is gone.
    writeClaudeCredentials(FRESH_ACCESS, clock + 3_600_000);
    clock += 61_000;
    const recovered = await usageView();
    assert.deepEqual(recovered.stale, []);
    assert.equal(recovered.detail, undefined);
});

const codexCredentialFaults: Array<[string, (file: string) => void, RegExp]> = [
    ['is missing', file => fs.rmSync(file), /credential file auth\.json of codex is missing or not a regular file/],
    ['is a symlink', file => {
        const target = path.join(root, 'codex-auth-elsewhere.json');
        fs.writeFileSync(target, JSON.stringify({ tokens: { access_token: 'elsewhere' } }));
        fs.rmSync(file);
        fs.symlinkSync(target, file);
    }, /credential file auth\.json of codex is missing or not a regular file/],
    ['is oversized', file => fs.writeFileSync(file, Buffer.alloc(1024 * 1024 + 1, 0x20)), /credential file auth\.json of codex is larger than 1 MiB/],
];

for (const [fault, breakFile, reason] of codexCredentialFaults) {
    test(`a Codex row whose credential file ${fault} while its directory stays keeps its last row, stale with the reason`, async (t) => {
        let clock = 1_000_000_000_000;
        t.mock.method(Date, 'now', () => clock);
        const saved = new Map<string, string>();
        setLastKnownStore({ load: async () => saved.get('last-known'), save: async value => { saved.set('last-known', value); } });
        const stub = spriteStub();
        useSprites(stub);
        const authFile = path.join(codexHome, 'auth.json');
        try {
            const fresh = await usageView();
            const firstAt = new Date(clock).toISOString();
            assert.deepEqual(Object.keys(fresh.agents).sort(), ['claude', 'codex']);

            // Preparation leaves Codex out of the probe; Claude is still measured.
            breakFile(authFile);
            assert.ok(fs.existsSync(codexHome), 'the Codex store directory is still there');
            clock += 61_000;
            const view = await usageView();
            assert.deepEqual(Object.keys(view.agents).sort(), ['claude', 'codex'], 'the Codex row stays');
            assert.deepEqual(view.agents.codex, fresh.agents.codex, 'with its last numbers');
            assert.equal(view.measuredAt.codex, firstAt, 'and the time they were measured');
            assert.equal(view.measuredAt.claude, new Date(clock).toISOString());
            assert.deepEqual(view.stale, ['codex']);
            assert.match(view.detail ?? '', reason);
            assert.match(getBundledAgentTankProbeIssue() ?? '', reason);
            const persisted = JSON.parse(saved.get('last-known')!).entries;
            assert.deepEqual(Object.keys(persisted).sort(), ['claude', 'codex'], 'the saved snapshot keeps Codex');
            assert.equal(persisted.codex.measuredAt, Date.parse(firstAt));

            // The credential file is back: Codex is current and the reason is gone.
            fs.rmSync(authFile, { force: true });
            fs.writeFileSync(authFile, JSON.stringify({ tokens: { access_token: 'codex-access-token-value' } }));
            clock += 61_000;
            const recovered = await usageView();
            assert.deepEqual(recovered.stale, []);
            assert.equal(recovered.detail, undefined);
        } finally {
            fs.rmSync(authFile, { force: true });
        }
    });
}

test('a first run whose only account fails its Claude pre-refresh settles empty with the reason, not as nothing configured', async (t) => {
    configuredAgents = [configuredAgents[0]];
    writeClaudeCredentials('sk-ant-oat01-expired-access', Date.now() - 60_000);
    t.mock.method(globalThis, 'fetch', async () => new Response('{"error":"server_error"}', { status: 500 }));
    const stub = spriteStub();
    useSprites(stub);

    assert.equal(readBundledStatusesWithoutWaiting(), undefined, 'nothing measured yet; the run starts in the background');
    await refreshBundledStatuses(); // joins the background run
    const cachedRead = readBundledStatusesWithoutWaiting();
    assert.deepEqual(cachedRead, {}, 'the settled run is an empty map within the TTL');
    assert.equal(stub.calls.acquired.length, 0, 'no probe started without usable credentials');
    const view = await getBundledUsageView(normalizeAgentTankAgents(cachedRead!));
    assert.deepEqual(view.agents, {});
    assert.match(view.detail ?? '', /Claude Code credentials could not be refreshed/,
        'the issue travels with the empty view, so the usage response reports it as never measured');
});

test('a Claude row whose runtime becomes unavailable stays, stale with the reason, while Codex is measured', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const stub = spriteStub();
    useSprites(stub);
    let claudeRuntime = 'sprites';
    setBundledTransportDependencies({
        dockerAvailable: () => false,
        runtimeOf: async agentConfig => agentConfig.type === 'claude' ? claudeRuntime : 'sprites',
    });

    const fresh = await usageView();
    const firstAt = new Date(clock).toISOString();
    claudeRuntime = 'docker';
    clock += 61_000;
    const view = await usageView();
    assert.deepEqual(view.agents.claude, fresh.agents.claude);
    assert.equal(view.measuredAt.claude, firstAt);
    assert.deepEqual(view.stale, ['claude']);
    assert.equal(view.detail, NO_DOCKER_DAEMON_REASON);
});

test('a display read after a partial refresh returns the fresh entry; only the unmeasured row is stale', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    t.mock.method(getEventPublisher(), 'publishUsageUpdate', async () => true);
    const stub = spriteStub();
    const { api } = machinesStub();
    const state = useSpritesAndFlyWithCapacity(stub, api);
    await usageView();
    state.full = true;

    // Past the cache TTL Claude is measured again, while Codex's runtime skips for capacity.
    clock += 61_000;
    assert.ok(await refreshBundledStatuses({ force: true }));
    clock += 1_000;
    const current = readBundledStatusesWithoutWaiting();
    assert.deepEqual(Object.keys(current ?? {}), ['claude'], 'the just-measured entry is current');
    const view = await getBundledUsageView(normalizeAgentTankAgents(current!));
    assert.deepEqual(view.stale, ['codex']);
    assert.equal(view.measuredAt.claude, new Date(clock - 1_000).toISOString());
    assert.match(view.detail ?? '', /waits for free fly-machines capacity/);
    // The expired Codex entry started a background refresh; let it settle.
    await refreshBundledStatuses();
});

/** A Sprite pool whose next provisioning waits until released. */
function holdNextSprite(stub: ReturnType<typeof spriteStub>): () => void {
    let release!: () => void;
    const provisioned = new Promise<void>(resolve => { release = resolve; });
    const acquire = stub.pool.acquire;
    stub.pool.acquire = async (...args) => { await provisioned; return acquire(...args); };
    return release;
}

test('a display read joining a probe someone else started announces it once when it lands', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    let announcements = 0;
    t.mock.method(getEventPublisher(), 'publishUsageUpdate', async () => { announcements += 1; return true; });
    const stub = spriteStub();
    useSprites(stub);
    assert.ok(await refreshBundledStatuses({ force: true }));

    clock += 61_000;
    const release = holdNextSprite(stub);
    const manual = refreshBundledStatuses({ force: true, operator: true });
    assert.equal(readBundledStatusesWithoutWaiting(), undefined, 'the expired entries are not current');
    assert.equal(readBundledStatusesWithoutWaiting(), undefined);
    release();
    assert.ok(await manual);
    for (let i = 0; i < 50 && announcements === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(announcements, 1, 'the joined probe is announced, once');
    assert.equal(stub.calls.acquired.length, 2, 'the reads started no probe of their own');
});

test('a bounded manual refresh that stops waiting announces the probe when it lands', async (t) => {
    process.env.AGENT_TANK_BUNDLED_TIMEOUT_MS = '20';
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    let announcements = 0;
    t.mock.method(getEventPublisher(), 'publishUsageUpdate', async () => { announcements += 1; return true; });
    const stub = spriteStub();
    useSprites(stub);
    assert.ok(await refreshBundledStatuses({ force: true }));

    clock += 61_000;
    const release = holdNextSprite(stub);
    assert.equal(await refreshBundledStatuses({ force: true, operator: true }), undefined, 'the bound expired');
    // A display read while that probe is still running joins it instead of starting another.
    assert.equal(readBundledStatusesWithoutWaiting(), undefined);
    assert.equal(announcements, 0);
    delete process.env.AGENT_TANK_BUNDLED_TIMEOUT_MS;
    release();
    for (let i = 0; i < 50 && announcements === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(announcements, 1, 'the result is pushed once the probe finishes');
    assert.equal(stub.calls.acquired.length, 2);
    assert.ok(readBundledStatusesWithoutWaiting()?.claude, 'the next read is current');
});

test('no remote probe starts while the instance drains for an idle stop', async () => {
    const stub = spriteStub();
    useSprites(stub);
    setIdleShutdownPendingForTests(true);

    assert.equal(await refreshBundledStatuses({ force: true }), undefined);
    assert.equal(stub.calls.acquired.length, 0);
});

test('no remote probe starts when an idle drain begins while a Claude token refresh is awaited', async (t) => {
    writeClaudeCredentials('sk-ant-oat01-expired-access', Date.now() - 60_000);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let refreshStarted!: () => void;
    const started = new Promise<void>(resolve => { refreshStarted = resolve; });
    t.mock.method(globalThis, 'fetch', async () => {
        refreshStarted();
        await held;
        return new Response(JSON.stringify({ access_token: 'sk-ant-oat01-rotated-access', refresh_token: 'sk-ant-ort01-rotated-refresh', expires_in: 3600 }),
            { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const stub = spriteStub();
    useSprites(stub);

    const refresh = refreshBundledStatuses({ force: true });
    await started;
    setIdleShutdownPendingForTests(true);
    release();

    assert.equal(await refresh, undefined);
    assert.equal(stub.calls.acquired.length, 0, 'the backend never started');
    // The rotated token is still persisted in the store for the next probe.
    const stored = JSON.parse(fs.readFileSync(path.join(claudeHome, '.credentials.json'), 'utf8'));
    assert.equal(stored.claudeAiOauth.accessToken, 'sk-ant-oat01-rotated-access');
});

test('an expired Claude token is refreshed in the store on the volume, without Docker, before it is copied', async (t) => {
    writeClaudeCredentials('sk-ant-oat01-expired-access', Date.now() - 60_000);
    const tokenRequests: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string | URL, init?: RequestInit) => {
        tokenRequests.push(String(url));
        assert.match(String(init?.body), /refresh_token/);
        return new Response(JSON.stringify({ access_token: 'sk-ant-oat01-rotated-access', refresh_token: 'sk-ant-ort01-rotated-refresh', expires_in: 3600 }),
            { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const stub = spriteStub();
    useSprites(stub);

    assert.ok(await refreshBundledStatuses({ force: true }));

    assert.equal(tokenRequests.length, 1);
    assert.deepEqual(dockerRuns, [], 'the refresh ran in-process, not in a container');
    const stored = JSON.parse(fs.readFileSync(path.join(claudeHome, '.credentials.json'), 'utf8'));
    assert.equal(stored.claudeAiOauth.accessToken, 'sk-ant-oat01-rotated-access');
    assert.equal(stored.claudeAiOauth.refreshToken, 'sk-ant-ort01-rotated-refresh');
    // The probe got the rotated token, so it has nothing to refresh (and lose) itself.
    assert.match(stub.files.get(`${REMOTE_AGENT_TANK_DIR}/0/.credentials.json`)!.toString(), /sk-ant-oat01-rotated-access/);
});

test('without a usable runtime detection does not offer bundled mode and says why', async () => {
    // Docker runtime selected, no daemon (a Fly app image has docker-cli only).
    setBundledTransportDependencies({ dockerAvailable: () => false, runtimeOf: async () => 'docker' });
    assert.equal(await canRunBundledAgentTank(), false);
    assert.deepEqual(await bundledAgentTankAvailability(), { usable: false, agents: 2, transports: [], reason: NO_DOCKER_DAEMON_REASON });
    assert.equal(await refreshBundledStatuses({ force: true }), undefined);
    assert.equal(getBundledAgentTankProbeIssue(), NO_DOCKER_DAEMON_REASON);
    assert.deepEqual(dockerRuns, [], 'no doomed docker run');

    // Sprites selected but not configured.
    setBundledTransportDependencies({ dockerAvailable: () => false, runtimeOf: async () => 'sprites' });
    const sprites = await bundledAgentTankAvailability();
    assert.equal(sprites.usable, false);
    assert.match(sprites.reason ?? '', /PROPR_SPRITES_TOKEN/);

    // Fly Machines configured: offered.
    setBundledTransportDependencies({ dockerAvailable: () => false, runtimeOf: async () => 'fly-machines',
        remoteBackend: runtime => ({ runtime, start: async () => { throw new Error('not started'); } }) });
    assert.deepEqual(await bundledAgentTankAvailability(), { usable: true, agents: 2, transports: ['fly-machines'] });
});

test('with a Docker daemon (Docker runtime, or a --legacy-docker Fly deploy) the Docker path is kept', async () => {
    setBundledTransportDependencies({ dockerAvailable: () => true, runtimeOf: async () => 'sprites',
        remoteBackend: () => { throw new Error('the remote path must not be used with Docker available'); } });
    assert.deepEqual(await bundledAgentTankAvailability(), { usable: true, agents: 2, transports: ['docker'] });
    await refreshBundledStatuses({ force: true });
    assert.equal(dockerRuns.filter(args => args.includes('/bin/sh')).length, 1, 'one docker run of the probe');
});

test('a deferred per-call probe reads as a timeout, so usage tracking stays quiet', async () => {
    process.env.AGENT_TANK_REMOTE_MIN_INTERVAL_MS = String(60 * 60_000);
    const stub = spriteStub();
    useSprites(stub);
    const { refreshAgent } = await import('../packages/core/src/services/agentTankService.js');
    assert.ok(await refreshBundledStatuses({ force: true }));
    await assert.rejects(refreshAgent('claude', 1000, 'post-call'), /Agent Tank refresh timed out: the bundled usage probe is deferred/);
    assert.equal(stub.calls.acquired.length, 1);
});
