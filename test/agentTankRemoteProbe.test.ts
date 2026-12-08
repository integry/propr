/**
 * Bundled Agent Tank without a Docker daemon (a Fly-launched instance, #4113).
 *
 * The probe must run on the agent runtime the agents use - a Sprite or a Fly
 * Machine started through the login path - with only the credential files
 * Agent Tank reads copied in from the managed store, and must return parsed
 * statuses exactly like the Docker probe. It must never call Docker, never
 * take a slot a queued run needs, and refresh Claude tokens in-process.
 */

import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { AgentConfig } from '../packages/core/src/agents/types.js';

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
    getBundledStatusForAlias, getBundledStatusesForDelta, refreshBundledStatuses,
} = await import('../packages/core/src/services/agentTankBundledRunner.js');
const { setBundledTransportDependencies, NO_DOCKER_DAEMON_REASON } = await import('../packages/core/src/services/agentTankBundledTransport.js');
const { REMOTE_AGENT_TANK_DIR, prepareRemoteAgentTankFiles } = await import('../packages/core/src/services/agentTankRemoteProbe.js');
const { buildBundledAgentTankConfig } = await import('../packages/core/src/services/agentTankBundledConfig.js');
const { resetClaudeOAuthRefreshState } = await import('../packages/core/src/services/agentTankClaudeOAuthRefresh.js');
const { setIdleShutdownPendingForTests } = await import('../packages/core/src/idle/idleShutdownListener.js');
const { registerAgentRuntime } = await import('../packages/core/src/agents/runtime/registry.js');
const { startSpriteLogin } = await import('../packages/core/src/agents/runtime/sprites/spritesLogin.js');
const { startFlyLogin } = await import('../packages/core/src/agents/runtime/fly/flyLogin.js');
const { REMOTE_FILE_READ_SCRIPT, REMOTE_FILE_WRITE_SCRIPT, RemoteLoginCapacityError } = await import('../packages/core/src/agents/runtime/remoteLogin.js');
type MachinesApi = import('../packages/core/src/agents/runtime/fly/api.js').MachinesApi;
type MachineLaunch = import('../packages/core/src/agents/runtime/fly/api.js').MachineLaunch;
type FlyConfig = import('../packages/core/src/agents/runtime/fly/config.js').FlyConfig;

const CONFIG_FILE = `${REMOTE_AGENT_TANK_DIR}/config.json`;
const OUTPUT_FILE = `${REMOTE_AGENT_TANK_DIR}/status.json`;
const b64 = (value: string | Buffer) => Buffer.from(value).toString('base64');

// ---- the managed credential store on the instance volume ------------------

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-remote-tank-'));
const claudeHome = path.join(root, 'claude');
const codexHome = path.join(root, 'codex');
fs.mkdirSync(claudeHome);
fs.mkdirSync(codexHome);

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

/** What Agent Tank prints for the providers in a config, so the output follows what was copied in. */
function agentTankOutput(config: { agents: Array<{ provider: string; id: string }> }): string {
    const usage: Record<string, object> = { claude: { session: { percent: 42 } }, codex: { fiveHour: { percentUsed: 3 } } };
    return 'Agent Tank 0.10.0\n' + JSON.stringify(Object.fromEntries(config.agents.map(entry => [entry.id, { name: entry.id, usage: usage[entry.provider] ?? {} }])));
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

beforeEach(() => {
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
    configuredAgents = [
        agent({ alias: 'claude', type: 'claude', configPath: claudeHome }),
        agent({ alias: 'codex', type: 'codex', configPath: codexHome }),
    ];
    // The default configuration: no remote probe interval.
    delete process.env.AGENT_TANK_REMOTE_MIN_INTERVAL_MS;
});

afterEach(() => {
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
    });
    // Agent Tank itself, as the agent user, its JSON written to a file instead of the terminal.
    const spawned = stub.calls.spawned[0];
    assert.deepEqual(spawned.slice(0, 5), ['-n', '/usr/local/bin/su-exec', 'node', 'env', '-i']);
    assert.ok(spawned.join(' ').includes('agent-tank --once --json --config'));
    // Provenance survives the remote path: an alias read answers for the inspected account.
    assert.deepEqual(getBundledStatusForAlias('codex'), { name: 'codex', usage: { fiveHour: { percentUsed: 3 } }, error: null });
});

test('the remote config never enables Agent Tank\'s Claude API mode and matches the Docker probe\'s config', () => {
    // Claude is read through its CLI's /usage like on the Docker path, never the OAuth usage API.
    const sources = [
        { provider: 'claude', agentType: 'claude' as const, alias: 'claude', hostPath: claudeHome },
        { provider: 'codex', agentType: 'codex' as const, alias: 'codex', hostPath: codexHome },
    ];
    for (const selection of [sources, sources.slice(0, 1)]) {
        const { files } = prepareRemoteAgentTankFiles(selection);
        const config = files.find(file => file.path === CONFIG_FILE);
        assert.ok(config, 'a config is written');
        const parsed = JSON.parse(config.content.toString('utf8')) as Record<string, unknown>;
        assert.equal('claudeApi' in parsed, false);
        assert.doesNotMatch(config.content.toString('utf8'), /claudeApi/);
        assert.equal(config.content.toString('utf8'), buildBundledAgentTankConfig(selection.map((source, index) => ({
            provider: source.provider, alias: source.alias, configPath: `${REMOTE_AGENT_TANK_DIR}/${index}`,
        }))));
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
    assert.match(relay, /agent-tank --once --json --config/);
    assert.deepEqual(calls.destroyed, ['m-probe'], 'the probe Machine is destroyed');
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
