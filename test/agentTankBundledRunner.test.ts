/**
 * Bundled Agent Tank runner.
 *
 * The expensive failure this guards is container churn: `executeWithUsageTracking`
 * probes usage around every LLM call, so without TTL caching and in-flight
 * coalescing a burst of calls would each start their own container.
 */

import { after, afterEach, beforeEach, mock, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getManagedAgentConfigPath } from '@propr/shared';
import type { AgentConfig } from '../packages/core/src/agents/types.js';
import type { ExecutionResult } from '../packages/core/src/claude/docker/dockerExecutor.js';

await mock.module('../packages/core/src/utils/logger.js', {
    defaultExport: {
        trace: () => {},
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        fatal: () => {},
    },
});

let dockerRuns: string[][] = [];
/** The stdin each run was handed, in run order. */
let dockerStdin: Array<string | undefined> = [];
let dockerExtraEnv: Array<Record<string, string> | undefined> = [];
let dockerResult: ExecutionResult = {
    exitCode: 0,
    stdout: '{}',
    stderr: '',
    messageTimestamps: new Map(),
};
/** Held open so concurrent callers overlap and coalescing is actually exercised. */
let dockerGate: Promise<void> | undefined;
/** Consumed one run at a time; `dockerResult` answers every run after it. */
let dockerResultQueue: ExecutionResult[] = [];

const CONTAINER_CONFIG_FILE = '/tmp/propr-agent-tank/config.json';
const CONFIG_ENV_PREFIX = 'PROPR_AGENT_TANK_CONFIG=';

/** The `--mount` specs of a run, in order. */
function bindMounts(args: string[]): string[] {
    return args.filter((_arg, index) => args[index - 1] === '--mount');
}

/**
 * The spec the runner must produce for a credential directory: `--mount`
 * (not `-v`) so the daemon refuses a source that is missing on the host
 * instead of creating an empty directory in its place.
 */
function mountSpec(hostPath: string, containerPath: string): string {
    return `type=bind,source=${hostPath},target=${containerPath},readonly`;
}

/** The writable mount only the host credential refresh container gets. */
function writableMountSpec(hostPath: string): string {
    return `type=bind,source=${hostPath},target=/home/node/.claude`;
}

function hostRefreshResult(status: string): ExecutionResult {
    return { exitCode: 0, stdout: `${JSON.stringify({ status, mtimeMs: 1 })}\n`, stderr: '', messageTimestamps: new Map() };
}

/** The container command (everything after the image). */
function containerCommand(args: string[]): string[] {
    return args.slice(args.indexOf('propr/agent:test') + 1);
}

function configEnvValue(args: string[]): string {
    const entry = args.find(arg => arg.startsWith(CONFIG_ENV_PREFIX));
    assert.ok(entry, 'the run carries no generated Agent Tank config');
    return entry.slice(CONFIG_ENV_PREFIX.length);
}

await mock.module('../packages/core/src/claude/docker/dockerExecutor.js', {
    namedExports: {
        executeDockerCommand: async (_command: string, args: string[], options?: { stdinData?: string; extraEnvVars?: Record<string, string> }): Promise<ExecutionResult> => {
            dockerRuns.push(args);
            dockerStdin.push(options?.stdinData);
            dockerExtraEnv.push(options?.extraEnvVars);
            if (dockerGate) await dockerGate;
            return dockerResultQueue.shift() ?? dockerResult;
        },
    },
});

// Two host credential directories that actually exist, because the runner
// deliberately skips any agent whose credentials are not readable.
const credentialRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-tank-test-'));
process.env.DB_FILENAME = path.join(credentialRoot, 'usage.sqlite');
const { db } = await import('../packages/core/src/db/connection.js');
const { persistedUsageAgents, up } = await import('./helpers/accountUsageSnapshots.js');
await up(db);
await (await import('../packages/core/src/db/migrations/20251217000000_add_system_configs.js')).up(db);
await (await import('../packages/core/src/db/migrations/20261017230000_create_agent_tank_usage_history.js')).up(db);
await (await import('../packages/core/src/db/migrations/20261211021000_scope_account_usage_history.js')).up(db);
const claudeHome = path.join(credentialRoot, 'claude');
const codexHome = path.join(credentialRoot, 'codex');
// A second Claude account, for the case where two aliases share one provider.
const secondaryClaudeHome = path.join(credentialRoot, 'claude-secondary');
fs.mkdirSync(claudeHome);
fs.mkdirSync(codexHome);
fs.mkdirSync(secondaryClaudeHome);

let configuredAgents: AgentConfig[] = [];
let registryInitialized = false;

const loadUsageAgents = await persistedUsageAgents(db, () => configuredAgents);
const realConfigPaths = await import('../packages/core/src/config/agentConfigPaths.js');

await mock.module('../packages/core/src/config/configManager.js', {
    namedExports: {
        loadAgentTankSettings: async () => ({ mode: 'bundled', enabled: true, url: '' }),
        loadAgents: loadUsageAgents,
        // The real, pure resolvers: the usage/health launch must bind the same
        // host store as login and task execution.
        resolveConfigPath: realConfigPaths.resolveConfigPath,
        resolveCodexConfigPath: realConfigPaths.resolveCodexConfigPath,
    },
});

await mock.module('../packages/core/src/agents/AgentRegistry.js', {
    namedExports: {
        AgentRegistry: {
            getInstance: () => ({
                ensureInitialized: async () => { registryInitialized = true; },
                getAllAgents: () => registryInitialized
                    ? [{ config: { dockerImage: '' } }, { config: { dockerImage: 'propr/agent:test' } }]
                    : [],
            }),
        },
    },
});

const {
    buildBundledAgentTankConfig,
    canRunBundledAgentTank,
    clearBundledAgentTankCache,
    getBundledStatusForAlias,
    getBundledStatusesForDelta,
    getBundledUsageView,
    missingBindSources,
    parseBundledAgentTankOutput,
    refreshBundledStatuses,
} = await import('../packages/core/src/services/agentTankBundledRunner.js');
const { resetClaudeOAuthRefreshState } = await import('../packages/core/src/services/agentTankClaudeOAuthRefresh.js');
const { setLastKnownStore } = await import('../packages/core/src/services/agentTankBundledLastKnown.js');
const { normalizeAgentTankAgents } = await import('../packages/core/src/services/agentTankTypes.js');
// Never the instance's Redis: the last-known rows live in this process only.
setLastKnownStore(null);

function agent(overrides: Partial<AgentConfig>): AgentConfig {
    return {
        id: overrides.alias || 'agent',
        type: 'claude',
        alias: 'claude',
        enabled: true,
        dockerImage: 'propr/agent:test',
        configPath: claudeHome,
        supportedModels: [],
        ...overrides,
    } as AgentConfig;
}

const SAMPLE_OUTPUT = JSON.stringify({
    claude: { name: 'claude', usage: { session: { percent: 42 } }, lastUpdated: '2026-09-26T00:00:00.000Z' },
    codex: { name: 'codex', usage: { fiveHour: { percentUsed: 3 } } },
});

beforeEach(async () => {
    await db('account_usage_snapshots').del();
    for (const [dir, login] of [[claudeHome, 'primary'], [secondaryClaudeHome, 'secondary']]) {
        fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-' + login } }));
    }
    fs.writeFileSync(path.join(codexHome, 'auth.json'), '{"fixture":"codex"}');
    fs.mkdirSync(path.join(claudeHome, 'antigravity-cli'), { recursive: true });
    fs.writeFileSync(path.join(claudeHome, 'antigravity-cli', 'antigravity-oauth-token'), 'fixture-anti-gravity');

    resetClaudeOAuthRefreshState();
    dockerRuns = [];
    dockerStdin = [];
    dockerExtraEnv = [];
    dockerGate = undefined;
    dockerResultQueue = [];
    dockerResult = { exitCode: 0, stdout: SAMPLE_OUTPUT, stderr: '', messageTimestamps: new Map() };
    configuredAgents = [
        agent({ alias: 'claude', type: 'claude', configPath: claudeHome }),
        agent({ alias: 'codex', type: 'codex', configPath: codexHome }),
    ];
    clearBundledAgentTankCache();
    delete process.env.AGENT_TANK_BUNDLED_CACHE_TTL_MS;
    // The test process may itself be a container, so pin the namespace question
    // instead of letting `/.dockerenv` decide it.
    process.env.PROPR_CONTAINERIZED = '0';
    // The Docker path: a daemon is reachable (the executor itself is mocked).
    process.env.DOCKER_HOST = 'unix:///var/run/docker.sock';
});

afterEach(() => {
    clearBundledAgentTankCache();
    delete process.env.PROPR_CONTAINERIZED;
    delete process.env.DOCKER_HOST;
    delete process.env.AGENT_TANK_BUNDLED_TIMEOUT_MS;
});

test('ten concurrent refreshes coalesce onto exactly one container run', async () => {
    // Hold the fake docker call open so all ten requests are genuinely in flight.
    let unblock: () => void = () => {};
    dockerGate = new Promise<void>(resolve => { unblock = resolve; });

    const pending = Array.from({ length: 10 }, () => refreshBundledStatuses());
    unblock();
    const results = await Promise.all(pending);

    assert.equal(dockerRuns.length, 1);
    for (const result of results) {
        assert.ok(result?.claude.usage.session);
    }
});

test('a second refresh inside the TTL spawns no container at all', async () => {
    await refreshBundledStatuses();
    assert.equal(dockerRuns.length, 1);

    await refreshBundledStatuses();
    assert.equal(dockerRuns.length, 1);
});

test('forcing a refresh bypasses the cache', async () => {
    await refreshBundledStatuses();
    await refreshBundledStatuses({ force: true });

    assert.equal(dockerRuns.length, 2);
});

test('a failed run returns undefined and leaves the previous snapshot intact', async () => {
    const good = await refreshBundledStatuses();
    assert.ok(good?.claude);

    dockerResult = { exitCode: 1, stdout: '', stderr: 'boom', messageTimestamps: new Map() };
    const failed = await refreshBundledStatuses({ force: true });
    assert.equal(failed, undefined);

    // The good snapshot must survive: a transient container failure should not
    // blank out usable data.
    const cached = await refreshBundledStatuses();
    assert.ok(cached?.claude);
});

test('credential directories are mounted read-only at the initialized agent runtime paths', async () => {
    registryInitialized = false;
    await refreshBundledStatuses();
    assert.equal(registryInitialized, true);

    const args = dockerRuns[0];
    assert.ok(args.includes(mountSpec(claudeHome, '/home/node/.claude')));
    assert.ok(args.includes(mountSpec(codexHome, '/home/node/.codex')));
    assert.ok(args.includes('propr/agent:test'));
    const command = containerCommand(args);
    assert.match(command[1], /exec node \/home\/node\/agent-tank-runtime.mjs "\$1" --run/);
    assert.deepEqual(command.slice(-2), ['propr-agent-tank', CONTAINER_CONFIG_FILE]);
});

test('Grok mounts the configured subscription store for bundled usage', async () => {
    configuredAgents = [agent({ alias: 'work', type: 'grok', configPath: secondaryClaudeHome })];
    await refreshBundledStatuses();
    assert.ok(dockerRuns[0].includes(mountSpec(secondaryClaudeHome, '/home/node/.grok')));
});

test('mixed bundled usage probes Grok independently and keeps both quota windows scoped to its login', async t => {
    const { getAllStatuses } = await import('../packages/core/src/services/agentTankService.js');
    const { readAgentTankUsageHistory } = await import('../packages/core/src/services/agentTankHistoryService.js');
    const { setCredentialRecoveryIssueStore } = await import('../packages/core/src/services/credentialRecoveryIssues.js');
    setCredentialRecoveryIssueStore(null);
    t.after(() => setCredentialRecoveryIssueStore(undefined));
    const grokHome = fs.mkdtempSync(path.join(credentialRoot, 'grok-'));
    fs.writeFileSync(path.join(grokHome, 'auth.json'), '{"fixture":"grok"}');
    const grok = agent({ alias: 'grok-work', type: 'grok', configPath: grokHome });
    configuredAgents = [agent({ alias: 'codex-work', type: 'codex', configPath: codexHome }), grok];
    const lastUpdated = new Date().toISOString();
    dockerResult.stdout = JSON.stringify({
        codex: { name: 'codex', lastUpdated, usage: { weekly: { percentUsed: 7 } } },
        grok: { name: 'grok', lastUpdated, usage: { weekly: { percentUsed: 11 }, monthly: { percentUsed: 55 } } },
    });

    const displayed = await getAllStatuses({ refresh: true });
    assert.deepEqual(Object.keys(displayed ?? {}).sort(), ['codex-work', 'grok-work']);
    assert.equal(displayed?.['codex-work'].windows?.[0].used_percent, 7);
    const status = displayed?.['grok-work'];
    assert.equal(status?.accountProvider, 'grok');
    assert.equal(status?.accountState, 'fresh');
    assert.deepEqual(status?.windows?.map(w => [w.type, w.used_percent]), [['weekly', 11], ['monthly', 55]]);
    assert.deepEqual(dockerRuns.map(bindMounts).sort(), [
        [mountSpec(codexHome, '/home/node/.codex')], [mountSpec(grokHome, '/home/node/.grok')],
    ]);
    const query = { agents: [grok.alias], since: 0, until: Date.now() };
    const history = await readAgentTankUsageHistory(query);
    assert.deepEqual(history.agents.map(row => row.agent), ['grok-work']);
    assert.deepEqual(history.agents[0].series.map(s => [s.key, s.points[0].percent]), [['monthly', 55], ['weekly', 11]]);

    grok.configPath = path.join(credentialRoot, 'replacement');
    assert.deepEqual((await readAgentTankUsageHistory(query)).agents, [], 'changing stores invalidates the old history');
    assert.equal(dockerRuns.length, 2, 'history never probes a new login');
});

test('unsupported providers are left out rather than failing the whole run', async () => {
    configuredAgents = [
        agent({ alias: 'pi', type: 'pi', configPath: claudeHome }),
        agent({ alias: 'vibe', type: 'vibe', configPath: codexHome }),
    ];
    clearBundledAgentTankCache();

    const result = await refreshBundledStatuses();

    // Nothing to inspect means no container, and an empty (not failed) result.
    assert.deepEqual(result, {});
    assert.equal(dockerRuns.length, 0);
});

test('opencode mounts sibling .local/share/opencode at /home/node/.local/share/opencode', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tank-opencode-'));
    try {
        const openCodeConfig = path.join(root, 'opencode-home/.config/opencode');
        const openCodeData = path.join(root, 'opencode-home/.local/share/opencode');
        fs.mkdirSync(openCodeConfig, { recursive: true });
        fs.mkdirSync(openCodeData, { recursive: true });

        configuredAgents = [agent({ alias: 'opencode', type: 'opencode', configPath: `${openCodeConfig}///` })];
        clearBundledAgentTankCache();
        dockerResult = {
            exitCode: 0,
            stdout: '{"opencode":{"name":"opencode","usage":{"fiveHour":{"percentUsed":10},"weekly":{"percentUsed":20},"monthly":{"percentUsed":55}}}}',
            stderr: '',
            messageTimestamps: new Map(),
        };

        const result = await refreshBundledStatuses();

        assert.equal((result?.opencode?.usage?.monthly as { percentUsed: number })?.percentUsed, 55);
        const args = dockerRuns[0];
        assert.ok(args.includes(mountSpec(openCodeData, '/home/node/.local/share/opencode')));
        const configEnv = args.find(arg => arg.startsWith('PROPR_AGENT_TANK_CONFIG='));
        assert.ok(configEnv);
        const config = JSON.parse(configEnv.slice('PROPR_AGENT_TANK_CONFIG='.length));
        assert.deepEqual(config.agents, [
            { provider: 'opencode', id: 'opencode', configPath: '/home/node/.local/share/opencode' },
        ]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('managed OpenCode probes infer their own data store even with a host override', async () => {
    const managedRoot = path.join(credentialRoot, 'managed');
    const managedData = path.join(managedRoot, 'go-account/.local/share/opencode');
    fs.mkdirSync(managedData, { recursive: true });
    const previousRoot = process.env.PROPR_MANAGED_CREDENTIALS_DIR;
    const previousData = process.env.HOST_OPENCODE_DATA_DIR;
    process.env.PROPR_MANAGED_CREDENTIALS_DIR = managedRoot;
    process.env.HOST_OPENCODE_DATA_DIR = path.join(credentialRoot, 'personal');
    try {
        configuredAgents = [agent({
            alias: 'go-account', type: 'opencode', configPath: getManagedAgentConfigPath('go-account', 'opencode'),
        })];
        await refreshBundledStatuses();
        assert.deepEqual(bindMounts(dockerRuns[0]), [mountSpec(managedData, '/home/node/.local/share/opencode')]);
    } finally {
        if (previousRoot === undefined) delete process.env.PROPR_MANAGED_CREDENTIALS_DIR;
        else process.env.PROPR_MANAGED_CREDENTIALS_DIR = previousRoot;
        if (previousData === undefined) delete process.env.HOST_OPENCODE_DATA_DIR;
        else process.env.HOST_OPENCODE_DATA_DIR = previousData;
    }
});

test('opencode uses HOST_OPENCODE_DATA_DIR when configured for an unmanaged agent', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tank-opencode-host-'));
    const customData = path.join(root, 'custom-opencode-data');
    fs.mkdirSync(customData, { recursive: true });
    const previous = process.env.HOST_OPENCODE_DATA_DIR;
    process.env.HOST_OPENCODE_DATA_DIR = customData;

    try {
        configuredAgents = [agent({ alias: 'opencode', type: 'opencode', configPath: '/home/node/.config/opencode' })];
        clearBundledAgentTankCache();
        dockerResult = {
            exitCode: 0,
            stdout: '{"opencode":{"name":"opencode","usage":{"monthly":{"percentUsed":42}}}}',
            stderr: '',
            messageTimestamps: new Map(),
        };

        const result = await refreshBundledStatuses();

        assert.equal((result?.opencode?.usage?.monthly as { percentUsed: number })?.percentUsed, 42);
        assert.ok(dockerRuns[0].includes(mountSpec(customData, '/home/node/.local/share/opencode')));
    } finally {
        if (previous === undefined) delete process.env.HOST_OPENCODE_DATA_DIR;
        else process.env.HOST_OPENCODE_DATA_DIR = previous;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('OpenCode usage refuses ambiguous config-only or invalid host stores', () => {
    const { resolveAgentTankCredentialPath } = realConfigPaths;
    assert.equal(resolveAgentTankCredentialPath('opencode', '/custom/config', {}), undefined);
    for (const invalid of ['/', 'relative/data', '/tmp/../']) {
        assert.throws(() => resolveAgentTankCredentialPath('opencode', '/home/user/.config/opencode',
            { HOST_OPENCODE_DATA_DIR: invalid }), /HOST_OPENCODE_DATA_DIR/);
    }
});

test('mixed OpenCode usage keeps all three cycles scoped to each mounted data store', async t => {
    const { getAllStatuses } = await import('../packages/core/src/services/agentTankService.js');
    const { readAgentTankUsageHistory } = await import('../packages/core/src/services/agentTankHistoryService.js');
    const { readAccountUsageForAlias } = await import('../packages/core/src/services/accountUsageSources.js');
    const { localUsageCredentialRoot } = await import('../packages/core/src/services/accountUsageIdentity.js');
    const { setCredentialRecoveryIssueStore } = await import('../packages/core/src/services/credentialRecoveryIssues.js');
    const hostData = path.join(credentialRoot, 'host-data');
    const managedRoot = path.join(credentialRoot, 'managed-accounts');
    const managedData = path.join(managedRoot, 'work/.local/share/opencode');
    for (const dir of [hostData, managedData]) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'auth.json'), '{"fixture":"opencode"}');
    }
    const previousRoot = process.env.PROPR_MANAGED_CREDENTIALS_DIR;
    const previousData = process.env.HOST_OPENCODE_DATA_DIR;
    process.env.PROPR_MANAGED_CREDENTIALS_DIR = managedRoot;
    process.env.HOST_OPENCODE_DATA_DIR = hostData;
    setCredentialRecoveryIssueStore(null);
    t.after(() => {
        if (previousRoot === undefined) delete process.env.PROPR_MANAGED_CREDENTIALS_DIR;
        else process.env.PROPR_MANAGED_CREDENTIALS_DIR = previousRoot;
        if (previousData === undefined) delete process.env.HOST_OPENCODE_DATA_DIR;
        else process.env.HOST_OPENCODE_DATA_DIR = previousData;
        setCredentialRecoveryIssueStore(undefined);
    });
    configuredAgents = [
        agent({ alias: 'codex', type: 'codex', configPath: codexHome }),
        agent({ alias: 'personal', type: 'opencode', configPath: '~/.config/opencode' }),
        agent({ alias: 'work', type: 'opencode', configPath: getManagedAgentConfigPath('work', 'opencode') }),
    ];
    const lastUpdated = new Date().toISOString();
    dockerResult.stdout = JSON.stringify({
        codex: { name: 'codex', lastUpdated, usage: { weekly: { percentUsed: 7 } } },
        opencode: { name: 'opencode', lastUpdated, usage: {
            fiveHour: { percentUsed: 3 }, weekly: { percentUsed: 11 }, monthly: { percentUsed: 55 },
        } },
    });

    const refreshed = await getAllStatuses({ refresh: true });
    const cached = await getAllStatuses();
    for (const statuses of [refreshed, cached]) {
        assert.ok(statuses);
        assert.deepEqual(Object.keys(statuses).sort(), ['codex', 'personal', 'work']);
        assert.equal(statuses.codex.windows?.[0].used_percent, 7);
        assert.notEqual(statuses.personal.accountScope, statuses.work.accountScope);
        for (const [alias, data] of [['personal', hostData], ['work', managedData]]) {
            const status = statuses[alias];
            assert.equal(status.accountProvider, 'opencode');
            assert.equal(status.accountState, 'fresh');
            assert.equal(localUsageCredentialRoot(status), data);
            assert.equal(JSON.stringify(status).includes(data), false);
            assert.deepEqual(status.windows?.map(w => [w.type, w.used_percent]), [['five_hour', 3], ['weekly', 11], ['monthly', 55]]);
        }
    }
    assert.deepEqual(dockerRuns.map(bindMounts).sort(), [
        [mountSpec(codexHome, '/home/node/.codex')],
        [mountSpec(hostData, '/home/node/.local/share/opencode')],
        [mountSpec(managedData, '/home/node/.local/share/opencode')],
    ]);
    const query = { agents: ['personal', 'work'], since: 0, until: Date.now() };
    const history = await readAgentTankUsageHistory(query);
    assert.deepEqual(history.agents.map(row => row.agent), ['personal', 'work']);
    for (const row of history.agents) {
        assert.deepEqual(row.series.map(s => [s.key, s.points.map(p => p.percent)]), [
            ['fiveHour', [3]], ['monthly', [55]], ['weekly', [11]],
        ]);
    }

    process.env.HOST_OPENCODE_DATA_DIR = path.join(credentialRoot, 'replacement');
    assert.equal((await readAccountUsageForAlias('personal', { refresh: false }))?.state, 'unknown');
    assert.equal((await readAccountUsageForAlias('work', { refresh: false }))?.state, 'fresh');
    assert.deepEqual((await readAgentTankUsageHistory(query)).agents.map(row => row.agent), ['work']);
    assert.equal(dockerRuns.length, 3, 'cache and history reads never probe a replacement login');
});

test('the generated config uses the upstream provider/configPath schema', () => {
    const config = JSON.parse(buildBundledAgentTankConfig([
        { provider: 'claude', alias: 'claude', configPath: '/home/node/.claude' },
        { provider: 'agy', alias: 'antigravity', configPath: '/home/node/.gemini' },
    ]));

    assert.deepEqual(config.agents, [
        { provider: 'claude', id: 'claude', configPath: '/home/node/.claude' },
        { provider: 'agy', id: 'agy', configPath: '/home/node/.gemini' },
    ]);
    assert.equal(config.dockerAccess, false);
});

test('output parsing accepts a bare status map, an agents envelope, and leading banner text', () => {
    const bare = parseBundledAgentTankOutput('{"claude":{"name":"claude","usage":{"session":{"percent":7}}}}');
    assert.equal((bare.claude.usage.session as { percent: number }).percent, 7);

    const enveloped = parseBundledAgentTankOutput('{"agents":{"agy":{"name":"agy","usage":{}}}}');
    assert.equal(enveloped.agy.name, 'agy');

    const withBanner = parseBundledAgentTankOutput('Agent Tank starting…\n{"codex":{"name":"codex","usage":{}}}');
    assert.equal(withBanner.codex.name, 'codex');
});

test('output parsing degrades to an empty map instead of throwing', () => {
    assert.deepEqual(parseBundledAgentTankOutput(''), {});
    assert.deepEqual(parseBundledAgentTankOutput('no json here'), {});
    assert.deepEqual(parseBundledAgentTankOutput('{ not json'), {});
});

test('the generated config is never bind-mounted from the backend filesystem', async () => {
    await refreshBundledStatuses();

    // The host daemon resolves every `-v` source on the host, so a pathname that
    // only exists inside the backend container would silently become an empty
    // directory in the agent container. Only credential directories - which went
    // through the deployment's host mapping - may be bind sources here.
    const mounts = bindMounts(dockerRuns[0]);
    assert.deepEqual(mounts, [
        mountSpec(claudeHome, '/home/node/.claude'),
        mountSpec(codexHome, '/home/node/.codex'),
    ]);
    assert.equal(mounts.some(mount => mount.includes(CONTAINER_CONFIG_FILE)), false);
});

test('the run carries the generated config and the container writes it itself', async () => {
    await refreshBundledStatuses();

    const args = dockerRuns[0];
    const command = containerCommand(args);
    assert.equal(args[args.indexOf('--user') + 1], '0:0');
    assert.equal(args[args.indexOf('--entrypoint') + 1], '/bin/sh');
    assert.equal(command[0], '-c');

    // Actually run the bootstrap the way the container would: it must reproduce
    // the generated config byte for byte at the container config path, with no
    // host-visible file involved anywhere.
    const target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'propr-tank-bootstrap-')), 'nested', 'config.json');
    const expected = configEnvValue(args);
    // `agent-tank` only exists in the agent image, so the final exec is swapped
    // for a no-op; everything before it is the part under test.
    assert.ok(command[1].includes('exec node /home/node/agent-tank-runtime.mjs "$1" --run'));
    const bootstrap = command[1].replace('exec node /home/node/agent-tank-runtime.mjs', 'exec true');
    execFileSync('sh', ['-c', bootstrap, command[2], target], {
        env: { ...process.env, PROPR_AGENT_TANK_CONFIG: expected },
    });
    assert.equal(fs.readFileSync(target, 'utf8'), expected);

    const config = JSON.parse(expected) as { agents: { provider: string; configPath: string }[] };
    assert.deepEqual(config.agents.map(entry => entry.provider), ['claude', 'codex']);
    assert.deepEqual(config.agents.map(entry => entry.configPath), ['/home/node/.claude', '/home/node/.codex']);
    // The runner wrote nothing outside the container: this is the test's own
    // scratch directory, not something the refresh left behind.
    fs.rmSync(path.dirname(path.dirname(target)), { recursive: true, force: true });
});

test('cache-only capacity reads reuse a snapshot without starting a container', async () => {
    await refreshBundledStatuses();
    assert.equal(dockerRuns.length, 1);

    // Cache-only reads inside the freshness window see the same snapshot
    // twice. The wrapper also rejects unchanged provider snapshots (covered by
    // usageTrackingBundledDelta) - and neither read may start a container.
    const preCall = getBundledStatusesForDelta();
    const postCall = getBundledStatusesForDelta();

    assert.ok(preCall);
    assert.equal(postCall, preCall);
    assert.equal((preCall.claude.usage.session as { percent: number }).percent, 42);
    assert.equal(dockerRuns.length, 1);

    // A refresh that lands between two calls is what makes a real delta
    // measurable, so the reader must hand out the newer snapshot afterwards.
    dockerResult = {
        exitCode: 0,
        stdout: JSON.stringify({ claude: { name: 'claude', usage: { session: { percent: 58 } } } }),
        stderr: '',
        messageTimestamps: new Map(),
    };
    await refreshBundledStatuses({ force: true });

    const refreshed = getBundledStatusesForDelta();
    assert.equal((refreshed?.claude.usage.session as { percent: number }).percent, 58);
});

test('an alias-specific read only answers for the account whose credentials were inspected', async () => {
    // Two Claude accounts, the secondary one first. Provider dedup keeps only
    // `claude-secondary`'s credentials, but Agent Tank labels the result with the
    // provider key `claude` - so without provenance the snapshot would be handed
    // out as the capacity of alias `claude`, which is a different account.
    configuredAgents = [
        agent({ alias: 'claude-secondary', type: 'claude', configPath: secondaryClaudeHome }),
        agent({ alias: 'claude', type: 'claude', configPath: claudeHome }),
    ];
    clearBundledAgentTankCache();

    await refreshBundledStatuses();

    // Only the first enabled Claude account was mounted, so it is the only
    // account the snapshot can describe.
    assert.ok(dockerRuns[0].includes(mountSpec(secondaryClaudeHome, '/home/node/.claude')));
    assert.equal(dockerRuns[0].includes(mountSpec(claudeHome, '/home/node/.claude')), false);

    assert.equal(getBundledStatusForAlias('claude'), undefined);
    assert.equal(getBundledStatusForAlias('claude-secondary')?.name, 'claude');
});

test('an alias-specific read follows the order the aliases are configured in', async () => {
    // Same two accounts, opposite order: now the snapshot really is alias
    // `claude`'s, and the secondary alias is the one that must get nothing.
    configuredAgents = [
        agent({ alias: 'claude', type: 'claude', configPath: claudeHome }),
        agent({ alias: 'claude-secondary', type: 'claude', configPath: secondaryClaudeHome }),
    ];
    clearBundledAgentTankCache();

    await refreshBundledStatuses();

    assert.equal(getBundledStatusForAlias('claude')?.name, 'claude');
    assert.equal(getBundledStatusForAlias('claude-secondary'), undefined);
});

test('an alias-specific read reports nothing once the snapshot is too stale to trust', async () => {
    await refreshBundledStatuses();
    assert.ok(getBundledStatusForAlias('claude'));

    // Past the delta freshness window the snapshot is no longer evidence about
    // the account's current capacity.
    assert.equal(getBundledStatusForAlias('claude', { maxAgeMs: -1 }), undefined);
});

test('an alias-specific read reports nothing when no run has succeeded', () => {
    clearBundledAgentTankCache();

    assert.equal(getBundledStatusForAlias('claude'), undefined);
});

test('a credential directory the backend cannot see is still handed to the Docker daemon', async () => {
    // The backend runs in its own container and drives the host daemon, so a
    // credential directory that went through the deployment's host mapping does
    // not have to exist in *this* filesystem. Skipping it here would leave a
    // correctly configured install with no Agent Tank container at all.
    process.env.PROPR_CONTAINERIZED = '1';
    const hostOnlyClaude = '/host-only/propr-agent-tank/.claude';
    assert.equal(fs.existsSync(hostOnlyClaude), false);
    configuredAgents = [agent({ alias: 'claude', type: 'claude', configPath: hostOnlyClaude })];
    clearBundledAgentTankCache();

    dockerResultQueue = [hostRefreshResult('fresh')];

    const result = await refreshBundledStatuses();

    // The credentials are checked on the host first, then probed read-only.
    assert.equal(dockerRuns.length, 2);
    assert.deepEqual(bindMounts(dockerRuns[0]), [writableMountSpec(hostOnlyClaude)]);
    assert.deepEqual(bindMounts(dockerRuns[1]), [mountSpec(hostOnlyClaude, '/home/node/.claude')]);
    assert.ok(result?.claude);
});

test('a containerized Claude default is mounted from its launcher mapping, never the backend HOME', async () => {
    const previous = { HOME: process.env.HOME, CLAUDE_CONFIG_PATH: process.env.CLAUDE_CONFIG_PATH, HOST_CLAUDE_DIR: process.env.HOST_CLAUDE_DIR };
    try {
        process.env.PROPR_CONTAINERIZED = '1';
        process.env.HOME = '/root';
        process.env.CLAUDE_CONFIG_PATH = '/home/desktop-user/.claude';
        delete process.env.HOST_CLAUDE_DIR;
        configuredAgents = [agent({ alias: 'claude', type: 'claude', configPath: '~/.claude' })];
        dockerResultQueue = [hostRefreshResult('fresh')];
        await refreshBundledStatuses({ force: true });
        assert.deepEqual(bindMounts(dockerRuns[0]), [writableMountSpec('/home/desktop-user/.claude')]);
        assert.deepEqual(bindMounts(dockerRuns[1]), [mountSpec('/home/desktop-user/.claude', '/home/node/.claude')]);

        // Without a mapping the agent is left out rather than bound to /root/.claude.
        delete process.env.CLAUDE_CONFIG_PATH;
        configuredAgents = [
            agent({ alias: 'claude', type: 'claude', configPath: '~/.claude' }),
            agent({ alias: 'codex', type: 'codex', configPath: codexHome }),
        ];
        clearBundledAgentTankCache();
        dockerRuns = [];
        await refreshBundledStatuses({ force: true });
        assert.deepEqual(bindMounts(dockerRuns[0]), [mountSpec(codexHome, '/home/node/.codex')]);
    } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
});

test('bundled detection offers the feature for credentials only the Docker host can see', async () => {
    process.env.PROPR_CONTAINERIZED = '1';
    configuredAgents = [agent({ alias: 'codex', type: 'codex', configPath: '/host-only/propr-agent-tank/.codex' })];

    assert.equal(await canRunBundledAgentTank(), true);
});

test('a credential directory absent from a host-sharing backend is still skipped', async () => {
    // The opposite over-correction: when this process *is* the daemon's
    // filesystem, a missing directory really is missing and mounting it would
    // hand Agent Tank an empty credential home.
    process.env.PROPR_CONTAINERIZED = '0';
    configuredAgents = [
        agent({ alias: 'claude', type: 'claude', configPath: path.join(credentialRoot, 'nope') }),
        agent({ alias: 'codex', type: 'codex', configPath: codexHome }),
    ];
    clearBundledAgentTankCache();

    await refreshBundledStatuses();

    assert.deepEqual(bindMounts(dockerRuns[0]), [mountSpec(codexHome, '/home/node/.codex')]);
    assert.equal(await canRunBundledAgentTank(), true);
});

test('a bind source the daemon rejects drops that agent instead of the whole run', async () => {
    process.env.PROPR_CONTAINERIZED = '1';
    const hostOnlyClaude = '/host-only/propr-agent-tank/.claude';
    configuredAgents = [
        agent({ alias: 'claude', type: 'claude', configPath: hostOnlyClaude }),
        agent({ alias: 'codex', type: 'codex', configPath: codexHome }),
    ];
    clearBundledAgentTankCache();
    // Only the daemon can answer "does this exist on the host?", and it answers
    // by refusing to start the container. The other account's usage must not go
    // down with it.
    dockerResultQueue = [{
        exitCode: 125,
        stdout: '',
        stderr: 'docker: Error response from daemon: invalid mount config for type "bind": '
            + `bind source path does not exist: ${hostOnlyClaude}.`,
        messageTimestamps: new Map(),
    }];

    const result = await refreshBundledStatuses();

    assert.equal(dockerRuns.length, 2);
    assert.deepEqual(bindMounts(dockerRuns[1]), [mountSpec(codexHome, '/home/node/.codex')]);
    assert.ok(result?.codex);
});

/** Expired Claude credentials on disk plus a stubbed token endpoint. */
function expireClaudeCredentials(
    t: TestContext,
    respond: () => Response | Promise<Response>,
): { tokenRequests: () => number; credentialsPath: string } {
    const credentialsPath = path.join(claudeHome, '.credentials.json');
    fs.writeFileSync(credentialsPath, JSON.stringify({
        claudeAiOauth: { accessToken: 'expired', refreshToken: 'refresh-1', expiresAt: Date.now() - 1_000 },
    }));
    resetClaudeOAuthRefreshState();
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => respond());
    t.after(() => {
        fs.rmSync(credentialsPath, { force: true });
        resetClaudeOAuthRefreshState();
    });
    return { tokenRequests: () => fetchMock.mock.callCount(), credentialsPath };
}

for (const [failure, respond] of [
    ['a 429', () => new Response('{}', { status: 429 })],
    ['a response without an access token', () => new Response('{}', { status: 200 })],
    ['a network error', () => Promise.reject(new Error('offline'))],
] as const) {
    test(`Claude stays out of every probe while its refresh fails and cools down after ${failure}`, async (t) => {
        const { tokenRequests } = expireClaudeCredentials(t, respond);

        for (let poll = 0; poll < 3; poll++) await refreshBundledStatuses({ force: true });

        assert.equal(tokenRequests(), 1);
        assert.equal(dockerRuns.length, 3);
        for (const run of dockerRuns) {
            assert.deepEqual(bindMounts(run), [mountSpec(codexHome, '/home/node/.codex')]);
            const config = JSON.parse(configEnvValue(run)) as { agents: Array<{ provider: string }> };
            assert.deepEqual(config.agents.map(entry => entry.provider), ['codex']);
        }
        assert.equal(getBundledStatusForAlias('claude'), undefined);
    });
}

/** What Agent Tank prints when only Codex was handed to it. */
const CODEX_ONLY_OUTPUT = JSON.stringify({ codex: JSON.parse(SAMPLE_OUTPUT).codex });

/** The Usage view after a forced refresh, as `/usage` builds it. */
async function usageViewAfterRefresh() {
    const current = await refreshBundledStatuses({ force: true });
    return getBundledUsageView(current ? normalizeAgentTankAgents(current) : undefined);
}

test('a Claude row withheld for a failed token refresh keeps its last measurement, stale with the reason', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const first = await usageViewAfterRefresh();
    const firstAt = first.measuredAt.claude;
    assert.deepEqual(first.stale, []);

    expireClaudeCredentials(t, () => new Response('{}', { status: 429 }));
    dockerResult = { ...dockerResult, stdout: CODEX_ONLY_OUTPUT };
    clock += 61_000;
    const view = await usageViewAfterRefresh();
    assert.deepEqual(view.agents.claude, first.agents.claude, 'the last Claude numbers stay');
    assert.equal(view.measuredAt.claude, firstAt);
    assert.equal(view.measuredAt.codex, new Date(clock).toISOString());
    assert.deepEqual(view.stale, ['claude']);
    assert.match(view.detail ?? '', /Claude Code credentials could not be refreshed/);
});

test('an account whose bind source the daemon rejects keeps its last measurement, stale with the reason', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    process.env.PROPR_CONTAINERIZED = '1';
    const hostOnlyClaude = '/host-only/propr-agent-tank/.claude';
    configuredAgents = [
        agent({ alias: 'claude', type: 'claude', configPath: hostOnlyClaude }),
        agent({ alias: 'codex', type: 'codex', configPath: codexHome }),
    ];
    dockerResultQueue = [hostRefreshResult('fresh')];
    const first = await usageViewAfterRefresh();
    assert.deepEqual(first.stale, []);

    clock += 61_000;
    dockerResultQueue = [hostRefreshResult('fresh'), {
        exitCode: 125, stdout: '', messageTimestamps: new Map(),
        stderr: `docker: Error response from daemon: invalid mount config for type "bind": bind source path does not exist: ${hostOnlyClaude}.`,
    }];
    dockerResult = { ...dockerResult, stdout: CODEX_ONLY_OUTPUT };
    const view = await usageViewAfterRefresh();
    assert.deepEqual(view.agents.claude, first.agents.claude);
    assert.equal(view.measuredAt.claude, first.measuredAt.claude);
    assert.deepEqual(view.stale, ['claude']);
    assert.match(view.detail ?? '', /credential directory of claude is missing on the Docker host/);
});

/** A store standing in for Redis, so a test can read what was persisted. */
function memoryLastKnownStore(t: TestContext): { persisted: () => Record<string, { alias: string; measuredAt: number }> } {
    let saved: string | null = null;
    setLastKnownStore({ load: async () => saved, save: async value => { saved = value; } });
    t.after(() => setLastKnownStore(null));
    return { persisted: () => (saved ? JSON.parse(saved).entries : {}) };
}

test('an enabled account whose credential directory is missing keeps its last row, stale in the view and the store', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const { persisted } = memoryLastKnownStore(t);
    const movableCodex = path.join(credentialRoot, 'codex-unreadable');
    fs.mkdirSync(movableCodex, { recursive: true });
    t.after(() => fs.rmSync(movableCodex, { recursive: true, force: true }));
    configuredAgents = [
        agent({ alias: 'claude', type: 'claude', configPath: claudeHome }),
        agent({ alias: 'codex', type: 'codex', configPath: movableCodex }),
    ];
    const first = await usageViewAfterRefresh();
    assert.deepEqual(first.stale, []);
    const codexAt = first.measuredAt.codex;

    // Codex's directory goes away for a while; Claude is still measurable.
    fs.rmSync(movableCodex, { recursive: true, force: true });
    clock += 61_000;
    dockerResult = { ...dockerResult, stdout: JSON.stringify({ claude: JSON.parse(SAMPLE_OUTPUT).claude }) };
    const view = await usageViewAfterRefresh();

    assert.deepEqual(bindMounts(dockerRuns.at(-1)!), [mountSpec(claudeHome, '/home/node/.claude')]);
    assert.deepEqual(view.agents.codex, first.agents.codex, 'the last Codex numbers stay');
    assert.equal(view.measuredAt.codex, codexAt);
    assert.equal(view.measuredAt.claude, new Date(clock).toISOString());
    assert.deepEqual(view.stale, ['codex']);
    assert.match(view.detail ?? '', /credential directory of codex is not readable/);
    const stored = persisted();
    assert.equal(stored.codex?.alias, 'codex', 'the persisted snapshot keeps the Codex row');
    assert.equal(stored.codex?.measuredAt, Date.parse(codexAt));
    assert.equal(stored.claude?.measuredAt, clock);

    // Disabling the account, unlike an unreadable directory, removes the row.
    configuredAgents = [configuredAgents[0], { ...configuredAgents[1], enabled: false }];
    clock += 61_000;
    const disabled = await usageViewAfterRefresh();
    assert.equal(disabled.agents.codex, undefined);
    assert.equal(persisted().codex, undefined);
});

test('when every credential directory is missing, each enabled account keeps its last row, stale', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const { persisted } = memoryLastKnownStore(t);
    const movableRoot = fs.mkdtempSync(path.join(credentialRoot, 'unreadable-'));
    const movableClaude = path.join(movableRoot, 'claude');
    const movableCodex = path.join(movableRoot, 'codex');
    fs.mkdirSync(movableClaude);
    fs.mkdirSync(movableCodex);
    t.after(() => fs.rmSync(movableRoot, { recursive: true, force: true }));
    configuredAgents = [
        agent({ alias: 'claude', type: 'claude', configPath: movableClaude }),
        agent({ alias: 'codex', type: 'codex', configPath: movableCodex }),
    ];
    const first = await usageViewAfterRefresh();
    assert.deepEqual(first.stale, []);

    fs.rmSync(movableClaude, { recursive: true, force: true });
    fs.rmSync(movableCodex, { recursive: true, force: true });
    clock += 61_000;
    const runsBefore = dockerRuns.length;
    const view = await usageViewAfterRefresh();

    assert.equal(dockerRuns.length, runsBefore, 'nothing to mount: no container starts');
    assert.deepEqual(view.agents, first.agents, 'both last measurements stay');
    assert.deepEqual(view.measuredAt, first.measuredAt);
    assert.deepEqual([...view.stale].sort(), ['claude', 'codex']);
    assert.match(view.detail ?? '', /credential directory of claude is not readable/);
    assert.match(view.detail ?? '', /credential directory of codex is not readable/);
    assert.deepEqual(Object.keys(persisted()).sort(), ['claude', 'codex']);
});

test('no container starts when the cooling-down Claude account is the only source', async (t) => {
    configuredAgents = [agent({ alias: 'claude', type: 'claude', configPath: claudeHome })];
    const { tokenRequests } = expireClaudeCredentials(t, () => new Response('{}', { status: 429 }));

    for (let poll = 0; poll < 3; poll++) {
        assert.deepEqual(await refreshBundledStatuses({ force: true }), {});
    }

    assert.equal(tokenRequests(), 1);
    assert.equal(dockerRuns.length, 0);
});

test('Claude is probed again after a successful refresh or a re-login during the cooldown', async (t) => {
    let succeed = false;
    const { tokenRequests, credentialsPath } = expireClaudeCredentials(t, () => succeed
        ? new Response(JSON.stringify({ access_token: 'new', refresh_token: 'refresh-2', expires_in: 28800 }))
        : new Response('{}', { status: 429 }));
    const expectBoth = (run: string[]) => assert.deepEqual(bindMounts(run), [
        mountSpec(claudeHome, '/home/node/.claude'),
        mountSpec(codexHome, '/home/node/.codex'),
    ]);

    await refreshBundledStatuses({ force: true });
    fs.writeFileSync(credentialsPath, JSON.stringify({
        claudeAiOauth: { accessToken: 'relogin', refreshToken: 'refresh-1', expiresAt: Date.now() + 3_600_000 },
    }));
    await refreshBundledStatuses({ force: true });
    expectBoth(dockerRuns[1]);
    assert.equal(tokenRequests(), 1);

    succeed = true;
    fs.writeFileSync(credentialsPath, JSON.stringify({
        claudeAiOauth: { accessToken: 'expired', refreshToken: 'refresh-1', expiresAt: Date.now() - 1_000 },
    }));
    await refreshBundledStatuses({ force: true });
    expectBoth(dockerRuns[2]);
    assert.equal(tokenRequests(), 2);
});

test('a Docker Claude measurement clears the recorded failure of the login it mounted, and an error row does not', async (t) => {
    const { claudeLoginFingerprint, memoryAgentAuthFailureStore, readAgentAuthFailure, recordClaudeLoginRejected, setAgentAuthFailureStore } =
        await import('../packages/core/src/agents/credentials/agentAuthFailures.js');
    setAgentAuthFailureStore(memoryAgentAuthFailureStore());
    const credentialsPath = path.join(claudeHome, '.credentials.json');
    // A login whose refresh token was rejected while its access token is still current.
    fs.writeFileSync(credentialsPath, JSON.stringify({
        claudeAiOauth: { accessToken: 'still-current', refreshToken: 'rejected-refresh', expiresAt: Date.now() + 3_600_000 },
    }));
    t.after(() => { fs.rmSync(credentialsPath, { force: true }); setAgentAuthFailureStore(undefined); });
    const login = claudeLoginFingerprint(fs.readFileSync(credentialsPath));
    assert.equal(await recordClaudeLoginRejected('claude', claudeHome, { source: 'run', login }), true);

    dockerResult = { ...dockerResult, stdout: JSON.stringify({ claude: { name: 'claude', usage: {}, error: 'OAuth session expired' } }) };
    await refreshBundledStatuses({ force: true });
    assert.equal(dockerRuns.length, 1, 'no refresh container: the access token is current');
    assert.ok(await readAgentAuthFailure('claude', login), 'an error row says nothing about the login');

    dockerResult = { ...dockerResult, stdout: SAMPLE_OUTPUT };
    await refreshBundledStatuses({ force: true });
    assert.equal(await readAgentAuthFailure('claude', login), undefined);
});

const HOST_ONLY_CLAUDE = '/host-only/propr-agent-tank/.claude';

function configureHostOnlyClaude(): void {
    process.env.PROPR_CONTAINERIZED = '1';
    configuredAgents = [
        agent({ alias: 'claude', type: 'claude', configPath: HOST_ONLY_CLAUDE }),
        agent({ alias: 'codex', type: 'codex', configPath: codexHome }),
    ];
}

for (const [label, result] of [
    ['fails', hostRefreshResult('failed')],
    ['is cooling down', hostRefreshResult('cooldown')],
    ['cannot write', hostRefreshResult('unwritable')],
    ['cannot read', hostRefreshResult('inaccessible')],
    ['reports an unknown status', hostRefreshResult('surprise')],
    ['prints nothing', { exitCode: 0, stdout: '', stderr: '', messageTimestamps: new Map() }],
    ['exits non-zero', { ...hostRefreshResult('fresh'), exitCode: 1 }],
    ['cannot start', { exitCode: 125, stdout: '', stderr: 'no such image', messageTimestamps: new Map() }],
] as Array<[string, ExecutionResult]>) {
    test(`host-only Claude is withheld and Codex retained when the host refresh ${label}`, async () => {
        configureHostOnlyClaude();
        dockerResultQueue = [result];

        const statuses = await refreshBundledStatuses();

        assert.equal(dockerRuns.length, 2);
        assert.deepEqual(bindMounts(dockerRuns[0]), [writableMountSpec(HOST_ONLY_CLAUDE)]);
        assert.deepEqual(bindMounts(dockerRuns[1]), [mountSpec(codexHome, '/home/node/.codex')]);
        assert.ok(statuses?.codex);
        assert.equal(getBundledStatusForAlias('claude'), undefined);
    });
}

test('host-only Claude is probed read-only once the host refresh has persisted new tokens', async () => {
    configureHostOnlyClaude();
    dockerResultQueue = [hostRefreshResult('refreshed')];

    await refreshBundledStatuses();

    assert.deepEqual(bindMounts(dockerRuns[1]), [
        mountSpec(HOST_ONLY_CLAUDE, '/home/node/.claude'),
        mountSpec(codexHome, '/home/node/.codex'),
    ]);
    assert.equal(dockerRuns[0][dockerRuns[0].indexOf('--entrypoint') + 1], 'node');
});

test('a daemon-side pasted token admits Claude without sending a secret or staging an unrelated file login', async () => {
    configureHostOnlyClaude();
    dockerResultQueue = [hostRefreshResult('pasted')];
    const statuses = await refreshBundledStatuses();
    assert.ok(statuses?.claude);
    assert.ok(dockerRuns[1].includes('PROPR_AGENT_TANK_REQUIRE_PASTED_TOKEN=1'));
    assert.equal(dockerExtraEnv[1]?.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.ok(bindMounts(dockerRuns[1]).includes(mountSpec(HOST_ONLY_CLAUDE, '/home/node/.claude')));
});

test('a failed host refresh hands its cooldown to the next one', async () => {
    configureHostOnlyClaude();
    dockerResultQueue = [hostRefreshResult('failed')];
    await refreshBundledStatuses({ force: true });
    dockerResultQueue = [hostRefreshResult('cooldown')];
    await refreshBundledStatuses({ force: true });

    assert.match(dockerRuns[0].at(-1)!, /"priorFailure":null/);
    assert.match(dockerRuns[2].at(-1)!, /"priorFailure":\{"mtimeMs":1,"retryAt":\d+\}/);
});

test('the host refresh carries no credential material on its command line or stdin', async () => {
    configureHostOnlyClaude();
    dockerResultQueue = [hostRefreshResult('refreshed')];
    await refreshBundledStatuses({ force: true });

    const hostRun = dockerRuns.findIndex(args => bindMounts(args).includes(writableMountSpec(HOST_ONLY_CLAUDE)));
    assert.ok(hostRun >= 0);
    assert.equal(dockerRuns[hostRun].includes('-i'), false);
    assert.equal(dockerStdin[hostRun], undefined);
});

test('a containerized backend judges Claude by the daemon store, not a same-path local file', async (t) => {
    // The path exists in both namespaces but names two different directories:
    // fresh credentials here, expired ones in the directory the daemon mounts.
    process.env.PROPR_CONTAINERIZED = '1';
    const credentialsPath = path.join(claudeHome, '.credentials.json');
    fs.writeFileSync(credentialsPath, JSON.stringify({
        claudeAiOauth: { accessToken: 'local', refreshToken: 'refresh-1', expiresAt: Date.now() + 3_600_000 },
    }));
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 429 }));
    t.after(() => fs.rmSync(credentialsPath, { force: true }));
    dockerResultQueue = [hostRefreshResult('failed')];

    const statuses = await refreshBundledStatuses();

    assert.equal(fetchMock.mock.callCount(), 0, 'the backend-local copy must not be refreshed or trusted');
    assert.equal(dockerRuns.length, 2);
    assert.deepEqual(bindMounts(dockerRuns[0]), [writableMountSpec(claudeHome)]);
    assert.deepEqual(bindMounts(dockerRuns[1]), [mountSpec(codexHome, '/home/node/.codex')]);
    assert.ok(statuses?.codex);
    assert.equal(getBundledStatusForAlias('claude'), undefined);

    // Once the daemon-mounted store reports fresh credentials, Claude is probed.
    dockerResultQueue = [hostRefreshResult('fresh')];
    await refreshBundledStatuses({ force: true });
    assert.deepEqual(bindMounts(dockerRuns[2]), [writableMountSpec(claudeHome)]);
    assert.deepEqual(bindMounts(dockerRuns[3]), [
        mountSpec(claudeHome, '/home/node/.claude'),
        mountSpec(codexHome, '/home/node/.codex'),
    ]);
});

test('credentials the backend can read but not replace are refreshed on the host', async (t) => {
    const { tokenRequests } = expireClaudeCredentials(t, () => new Response('{}', { status: 429 }));
    const write = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
        if (String(args[0]).endsWith('.tmp')) throw Object.assign(new Error('read-only'), { code: 'EROFS' });
        return write(...args);
    });
    dockerResultQueue = [hostRefreshResult('refreshed')];

    await refreshBundledStatuses();

    assert.equal(tokenRequests(), 0);
    assert.deepEqual(bindMounts(dockerRuns[0]), [writableMountSpec(claudeHome)]);
    assert.equal(bindMounts(dockerRuns[1]).length, 2);
});

test('the daemon error naming a missing bind source is parsed back to the path', () => {
    assert.deepEqual(
        missingBindSources('docker: Error response from daemon: invalid mount config for type "bind": '
            + 'bind source path does not exist: /host/only/.claude.'),
        ['/host/only/.claude'],
    );
    assert.deepEqual(missingBindSources('some other docker failure'), []);
});

for (const executingAlias of ['claude-primary', 'claude-secondary']) {
    test(`per-call tracking uses cached credential provenance for ${executingAlias}`, async () => {
        const { executeWithUsageTracking } = await import('../packages/core/src/agents/impl/utils/usageTrackingWrapper.js');
        configuredAgents = [
            agent({ alias: 'claude-primary', configPath: claudeHome }),
            agent({ alias: 'claude-secondary', configPath: secondaryClaudeHome }),
        ];
        const { readAccountUsageForAlias } = await import('../packages/core/src/services/accountUsageSources.js');
        dockerResult.stdout = JSON.stringify({ claude: { name: 'claude', lastUpdated: new Date().toISOString(), usage: { session: { percent: 42 } } } });
        await readAccountUsageForAlias(executingAlias);
        const { result, usageMetrics } = await executeWithUsageTracking('claude', async () => {
            // The pre-call read is asynchronous; use a model call that outlives that read.
            await new Promise(resolve => setTimeout(resolve, 100));
            dockerResult = { ...dockerResult, stdout: JSON.stringify({
                claude: { name: 'claude', usage: { session: { percent: 58 } }, lastUpdated: new Date().toISOString() },
            }) };
            return 'output';
        }, { alias: executingAlias });
        assert.equal(result, 'output');
        assert.equal(dockerRuns.length, 2);
        for (const run of dockerRuns) assert.deepEqual(bindMounts(run), [
            mountSpec(executingAlias === 'claude-primary' ? claudeHome : secondaryClaudeHome, '/home/node/.claude'),
        ], 'both probes mount only the executing account');
        assert.deepEqual(usageMetrics?.records, [{ agent: 'claude', metricKey: 'Session', metricValue: 16 }]);
    });
}

for (const provider of ['claude', 'codex', 'antigravity'] as const) {
    for (const baseline of ['cold', 'fresh', 'stale'] as const) {
        test(`${provider} records a 91s call with a ${baseline} worker cache`, async (t) => {
            const { executeWithUsageTracking } = await import('../packages/core/src/agents/impl/utils/usageTrackingWrapper.js');
            t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
            const key = provider === 'antigravity' ? 'agy' : provider;
            const alias = `${provider}-primary`;
            configuredAgents = [agent({ type: provider, alias, configPath: provider === 'codex' ? codexHome : claudeHome })];
            const output = (percent: number) => JSON.stringify({
                [key]: { name: key, usage: { session: { percent } }, lastUpdated: new Date().toISOString() },
            });
            dockerResult.stdout = output(42);
            const { readAccountUsageForAlias } = await import('../packages/core/src/services/accountUsageSources.js');
            if (baseline !== 'cold') await readAccountUsageForAlias(alias);
            if (baseline === 'stale') {
                t.mock.timers.tick(91_000);
                dockerResult.stdout = output(42);
            }
            const { result, usageMetrics } = await executeWithUsageTracking(provider, async () => {
                // A cold worker must produce the baseline itself. Poll cache-only through the shared
                // account contract; reading from this task never starts or re-times a refresh.
                let ready = false;
                for (let attempt = 0; attempt < 100; attempt++) {
                    if ((await readAccountUsageForAlias(alias, { refresh: false, freshMs: 90_000 }))?.state === 'fresh') { ready = true; break; }
                    await new Promise(resolve => setTimeout(resolve, 5));
                }
                assert.ok(ready, 'the wrapper populated the shared account baseline');
                await new Promise(resolve => setTimeout(resolve, 50));
                t.mock.timers.tick(91_000);
                assert.equal((await readAccountUsageForAlias(alias, { refresh: false, freshMs: 90_000 }))?.state, 'stale');
                dockerResult.stdout = output(58);
                return 'output';
            }, { alias });
            assert.equal(result, 'output');
            assert.deepEqual(usageMetrics?.records, [{ agent: provider, metricKey: 'Session', metricValue: 16 }]);
            assert.equal(usageMetrics?.postCall.lastUpdated, new Date().toISOString());
            assert.equal(dockerRuns.length, baseline === 'stale' ? 3 : 2);
        });
    }
}

function quotaOutput(percent: number) {
    return { ...dockerResult, stdout: JSON.stringify({ claude: { name: 'claude', usage: { session: { percent } }, lastUpdated: new Date().toISOString() } }) };
}

test('post-call capture waits past an older in-flight refresh and runs again', async () => {
    const { executeWithUsageTracking } = await import('../packages/core/src/agents/impl/utils/usageTrackingWrapper.js');
    const { readAccountUsageForAlias } = await import('../packages/core/src/services/accountUsageSources.js');
    dockerResult = quotaOutput(42);
    await readAccountUsageForAlias('claude');
    let release = () => {};
    const { usageMetrics } = await executeWithUsageTracking('claude', async () => {
        await new Promise(resolve => setTimeout(resolve, 50));
        dockerGate = new Promise<void>(resolve => { release = resolve; });
        dockerResultQueue = [quotaOutput(45), quotaOutput(58)];
        await readAccountUsageForAlias('claude', { force: true, waitMs: 0 });
        setTimeout(release, 25);
        return 'output';
    });
    assert.equal(dockerRuns.length, 3);
    assert.deepEqual(usageMetrics?.records, [{ agent: 'claude', metricKey: 'Session', metricValue: 16 }]);
});

test('a failed post-call refresh cannot reuse a still-fresh baseline', async () => {
    const { executeWithUsageTracking } = await import('../packages/core/src/agents/impl/utils/usageTrackingWrapper.js');
    const { readAccountUsageForAlias } = await import('../packages/core/src/services/accountUsageSources.js');
    dockerResult = quotaOutput(42);
    await readAccountUsageForAlias('claude');
    const { result, usageMetrics } = await executeWithUsageTracking('claude', async () => {
        await new Promise(resolve => setTimeout(resolve, 50));
        dockerResult.exitCode = 1;
        return 'output';
    });
    assert.equal(result, 'output'); assert.equal(usageMetrics, null);
    const retained = await readAccountUsageForAlias('claude', { refresh: false });
    assert.equal(retained?.state, 'error');
    assert.equal(retained?.sample?.windows[0].used_percent, 42, 'failed refresh retains the last measurement for display only');
});

test('the post-call budget includes an older run and starts no deferred run after timeout', async () => {
    const { executeWithUsageTracking } = await import('../packages/core/src/agents/impl/utils/usageTrackingWrapper.js');
    const { readAccountUsageForAlias } = await import('../packages/core/src/services/accountUsageSources.js');
    dockerResult = quotaOutput(42);
    await readAccountUsageForAlias('claude');
    let release = () => {};
    let olderRun: Promise<unknown> | undefined;
    const { result, usageMetrics } = await executeWithUsageTracking('claude', async () => {
        await new Promise(resolve => setTimeout(resolve, 50));
        dockerGate = new Promise<void>(resolve => { release = resolve; });
        olderRun = readAccountUsageForAlias('claude', { force: true });
        while (dockerRuns.length < 2) await new Promise(resolve => setTimeout(resolve, 2));
        return 'output';
    }, { timeoutMs: 10 });
    assert.equal(result, 'output'); assert.equal(usageMetrics, null);
    release(); await olderRun;
    assert.equal(dockerRuns.length, 2);
});

test('a Docker Claude measurement refused for an OAuth-expired login records the login it mounted; other errors do not', async (t) => {
    const { claudeLoginFingerprint, memoryAgentAuthFailureStore, readAgentAuthFailure, setAgentAuthFailureStore } =
        await import('../packages/core/src/agents/credentials/agentAuthFailures.js');
    setAgentAuthFailureStore(memoryAgentAuthFailureStore());
    // The access token is still current, so the pre-refresh passes without calling the token endpoint.
    const credentialsPath = path.join(claudeHome, '.credentials.json');
    fs.writeFileSync(credentialsPath, JSON.stringify({
        claudeAiOauth: { accessToken: 'current', refreshToken: 'revoked-refresh', expiresAt: Date.now() + 3_600_000 },
    }));
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 500 }));
    t.after(() => {
        fs.rmSync(credentialsPath, { force: true });
        setAgentAuthFailureStore(undefined);
    });
    const login = claudeLoginFingerprint(fs.readFileSync(credentialsPath))!;
    const probeAnswers = (error: string) => ({
        exitCode: 0, stderr: '', messageTimestamps: new Map(),
        stdout: JSON.stringify({ claude: { name: 'claude', usage: {}, error }, codex: { name: 'codex', usage: { fiveHour: { percentUsed: 3 } } } }),
    });

    dockerResult = probeAnswers('API Error: 429 rate_limit_error');
    await refreshBundledStatuses({ force: true });
    dockerResult = probeAnswers('API Error: Connection error. getaddrinfo ENOTFOUND api.anthropic.com');
    await refreshBundledStatuses({ force: true });
    assert.equal(await readAgentAuthFailure('claude', login), undefined);

    dockerResult = probeAnswers('Failed to authenticate: OAuth session expired and could not be refreshed');
    await refreshBundledStatuses({ force: true });
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.equal((await readAgentAuthFailure('claude', login))?.source, 'probe');
});

test('long-lived CLAUDE_CODE_OAUTH_TOKEN skips OAuth refresh and forwards via extraEnvVars', async () => {
    configuredAgents = [
        agent({
            alias: 'claude',
            type: 'claude',
            configPath: claudeHome,
            envVars: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-long-lived-test' },
        }),
    ];
    dockerResult = {
        exitCode: 0,
        stdout: JSON.stringify({ claude: { name: 'claude', usage: { session: { percent: 12 } }, error: null } }),
        stderr: '',
        messageTimestamps: new Map(),
    };
    const statuses = await refreshBundledStatuses({ force: true });
    assert.equal(statuses?.claude.usage.session && (statuses.claude.usage.session as { percent: number }).percent, 12);
    assert.equal(dockerRuns.length, 1);
    const args = dockerRuns[0];
    const flagIndex = args.indexOf('CLAUDE_CODE_OAUTH_TOKEN');
    assert.ok(flagIndex > 0 && args[flagIndex - 1] === '-e', 'token name is forwarded with -e without embedding secret in argv');
    assert.equal(args.some(arg => arg.includes('sk-ant-oat01-long-lived-test')), false);
    assert.equal(dockerExtraEnv[0]?.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-long-lived-test');
});

function quotaFailure(error: string) {
    return { ...dockerResult, stdout: JSON.stringify({ claude: { name: 'claude', usage: {}, error } }) };
}

test('two Claude accounts never spend or clear each other’s Retry-After', async () => {
    const { probeBundledUsageAccount } = await import('../packages/core/src/services/agentTankBundledRunner.js');
    const one = agent({ alias: 'one', configPath: claudeHome, envVars: { CLAUDE_CODE_OAUTH_TOKEN: 'test-one' } });
    const two = agent({ alias: 'two', configPath: secondaryClaudeHome, envVars: { CLAUDE_CODE_OAUTH_TOKEN: 'test-two' } });
    dockerResultQueue = [quotaFailure('HTTP 429, retry after 600s'), quotaOutput(42), quotaOutput(28), quotaOutput(31)];
    assert.match((await probeBundledUsageAccount(one))!.error!, /429/);
    assert.ok((await probeBundledUsageAccount(two))!.usage.session, 'sibling is probed normally');
    assert.ok((await probeBundledUsageAccount(two, true))!.usage.session);
    assert.match((await probeBundledUsageAccount(one))!.error!, /retrying in/);
    assert.equal(dockerRuns.length, 3, 'neither sibling success clears the first cooldown');
    assert.ok((await probeBundledUsageAccount({ ...one, configPath: secondaryClaudeHome }))!.usage.session,
        'a replacement credential store does not inherit the previous deadline');
    assert.equal(dockerRuns.length, 4);
    dockerResult = quotaOutput(71);
    assert.ok((await probeBundledUsageAccount(one, true))!.usage.session);
    assert.ok((await probeBundledUsageAccount(one))!.usage.session, 'a successful operator retry clears this cooldown');
    assert.equal(dockerRuns.length, 6);
});

test('a previous legacy Claude cooldown cannot impersonate the current credential-scoped ledger', async () => {
    const { readAccountUsageForAlias } = await import('../packages/core/src/services/accountUsageSources.js');
    const { probeBundledUsageAccount } = await import('../packages/core/src/services/agentTankBundledRunner.js');
    const one = agent({ alias: 'one', configPath: claudeHome, envVars: { CLAUDE_CODE_OAUTH_TOKEN: 'old-fixture-token' } });
    dockerResultQueue = [quotaFailure('HTTP 429, retry after 600s'), quotaOutput(42)];
    await probeBundledUsageAccount(one);
    configuredAgents = [{ ...one, envVars: { CLAUDE_CODE_OAUTH_TOKEN: 'current-fixture-token' } }];
    const resumed = await readAccountUsageForAlias('one', { force: true });
    assert.equal(resumed?.state, 'fresh');
    assert.equal(resumed?.sample?.windows[0].used_percent, 42);
    assert.equal(dockerRuns.length, 2);
    assert.equal(dockerRuns[1].some(arg => arg.includes('current-fixture-token')), false);
    assert.equal(dockerStdin[0], undefined);
    assert.match(dockerStdin[1] ?? '', /"kind":"configured"/);
    assert.equal(dockerStdin[1]?.includes('current-fixture-token'), false);
});

test('the production Docker probe reports a fixed identity mismatch without any quota or proof metadata', async () => {
    const { readAccountUsageForAlias } = await import('../packages/core/src/services/accountUsageSources.js');
    const alias = 'work-codex';
    configuredAgents = [agent({ alias, type: 'codex', configPath: codexHome })];
    dockerResult = { ...dockerResult, exitCode: 78, stdout: '', stderr: 'PROPR_AGENT_TANK_IDENTITY_UNVERIFIED' };
    const reading = await readAccountUsageForAlias(alias, { force: true });
    assert.equal(reading?.identityUnverified, true);
    assert.equal(reading?.sample, undefined);
    assert.equal(dockerRuns.length, 1);
    assert.ok(dockerRuns[0].includes('--interactive'));
    assert.match(dockerStdin[0] ?? '', /"kind":"file","digest":"[0-9a-f]{64}"/);
    assert.equal(dockerRuns[0].some(arg => /[0-9a-f]{64}/.test(arg)), false);
});

test('a real same-login access-token refresh re-proves once and completes the original operator quota request', async t => {
    const { readAccountUsageForAlias } = await import('../packages/core/src/services/accountUsageSources.js');
    const { tokenRequests } = expireClaudeCredentials(t, () => new Response(JSON.stringify({
        access_token: 'fixture-rotated-access', refresh_token: 'refresh-1', expires_in: 3600,
    }), { status: 200 }));
    const current = agent({ alias: 'oauth-file', configPath: claudeHome });
    configuredAgents = [current];
    dockerResult = quotaOutput(18);
    const fresh = await readAccountUsageForAlias(current.alias, { force: true, operator: true });
    assert.equal(fresh?.operatorRefreshVerified, true);
    assert.equal(fresh?.sample?.windows[0].used_percent, 18);
    assert.equal(tokenRequests(), 1);
    assert.equal(dockerRuns.length, 1, 'only the newly pinned file can reach the quota probe');
});

test('provider rotation of both Claude tokens completes Refresh without splitting the chart', async t => {
    const { readAccountUsageForAlias, readAccountUsageForDisplay } = await import('../packages/core/src/services/accountUsageSources.js');
    const { readAgentTankUsageHistory } = await import('../packages/core/src/services/agentTankHistoryService.js');
    const alias = 'rotating-claude', current = agent({ alias, configPath: claudeHome });
    configuredAgents = [current];
    fs.writeFileSync(path.join(claudeHome, '.credentials.json'), JSON.stringify({
        claudeAiOauth: { accessToken: 'fixture-A', refreshToken: 'refresh-1', expiresAt: Date.now() + 3_600_000 },
    }));
    const history = async () => (await readAgentTankUsageHistory({
        since: Date.now() - 3_600_000, until: Date.now() + 1000, agents: [alias],
    })).agents[0]?.series[0]?.points.map(point => point.percent);
    const waitHistory = async (expected: number[]) => {
        for (let attempt = 0; attempt < 100; attempt++) {
            if (JSON.stringify(await history()) === JSON.stringify(expected)) return;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.deepEqual(await history(), expected);
    };
    dockerResult = quotaOutput(39);
    const previous = await readAccountUsageForAlias(alias, { force: true, operator: true });
    assert.equal(previous?.sample?.windows[0].used_percent, 39);
    await waitHistory([39]);
    const { tokenRequests } = expireClaudeCredentials(t, () => Response.json({
        access_token: 'fixture-B', refresh_token: 'refresh-2', expires_in: 3600,
    }));
    dockerResult = quotaOutput(18);
    const visible = await readAccountUsageForDisplay({ mode: 'bundled', enabled: true, url: '' }, true);
    assert.equal(visible?.[alias].operatorRefreshVerified, true);
    assert.equal(visible?.[alias].windows?.[0].used_percent, 18);
    await waitHistory([39, 18]);
    assert.equal(tokenRequests(), 1);
    assert.equal(dockerRuns.length, 2, 'one measurement per click, not per refresh token');
    assert.equal((await readAccountUsageForAlias(alias, { refresh: false }))?.account.scope, previous?.account.scope);

    const persisted = await db('system_configs').whereLike('key', '%:claude-renewal').first('key', 'value');
    assert.ok(persisted);
    await db('system_configs').where({ key: persisted.key }).update({
        value: JSON.stringify({ ...JSON.parse(persisted.value), canonical: 'not-a-fingerprint' }),
    });
    const isolated = await readAccountUsageForAlias(alias, { refresh: false });
    assert.notEqual(isolated?.account.scope, previous?.account.scope);
    assert.equal(isolated?.sample, undefined);
    await db('system_configs').where({ key: persisted.key }).update({ value: persisted.value });

    // Replacing a login outside the trusted refresh must not carry the old chart.
    fs.writeFileSync(path.join(claudeHome, '.credentials.json'), JSON.stringify({
        claudeAiOauth: { accessToken: 'fixture-C', refreshToken: 'unrelated', expiresAt: Date.now() + 3_600_000 },
    }));
    const changed = await readAccountUsageForAlias(alias, { refresh: false });
    assert.notEqual(changed?.account.scope, previous?.account.scope);
    assert.equal(changed?.sample, undefined);
    assert.equal(await history(), undefined);
});

test('scoped Claude status preserves a safe failure reason, last measurement and provider deadline', async () => {
    const { readAccountUsageForAlias, accountUsageStatus } = await import('../packages/core/src/services/accountUsageSources.js');
    const envVars = { CLAUDE_CODE_OAUTH_TOKEN: 'test-only' };
    configuredAgents = [agent({ alias: 'one', configPath: claudeHome, envVars }),
        agent({ alias: 'two', configPath: secondaryClaudeHome, envVars })];
    dockerResultQueue = [quotaOutput(42), quotaFailure('HTTP 429, retry after 600s, private-raw-detail'),
        quotaOutput(8), quotaOutput(66)];
    assert.equal((await readAccountUsageForAlias('one'))?.state, 'fresh');
    const limited = (await readAccountUsageForAlias('one', { force: true }))!;
    assert.equal(limited.state, 'error');
    assert.equal(limited.sample?.windows[0].used_percent, 42);
    assert.match(accountUsageStatus(limited).error!, /rate limited; retrying in \d+s/);
    assert.equal(JSON.stringify(await db('account_usage_snapshots')).includes('private-raw-detail'), false);
    clearBundledAgentTankCache();
    assert.equal((await readAccountUsageForAlias('two'))?.sample?.windows[0].used_percent, 8);
    assert.equal((await readAccountUsageForAlias('one', { force: true }))?.failure, 'rate_limit');
    assert.equal(dockerRuns.length, 3, 'ledger retains the deadline even after process-local cache reset');
    const operator = await readAccountUsageForAlias('one', { force: true, operator: true });
    assert.equal(operator?.sample?.windows[0].used_percent, 66);
    assert.equal(operator?.failure, undefined);
    assert.equal(dockerRuns.length, 4);
});

test('Claude HTTP 429 retry-after backs off non-operator probes while keeping other agents probing', async () => {
    configuredAgents = [
        agent({
            alias: 'claude',
            type: 'claude',
            configPath: claudeHome,
            envVars: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-long-lived-test' },
        }),
        agent({
            alias: 'codex',
            type: 'codex',
            configPath: codexHome,
        }),
    ];
    dockerResultQueue = [
        {
            exitCode: 0,
            stdout: JSON.stringify({
                claude: { name: 'claude', usage: {}, error: 'Claude usage API rate limited (HTTP 429, retry after 600s)' },
                codex: { name: 'codex', usage: { weekly: { percentUsed: 5 } }, error: null },
            }),
            stderr: '',
            messageTimestamps: new Map(),
        },
        {
            exitCode: 0,
            stdout: JSON.stringify({
                codex: { name: 'codex', usage: { weekly: { percentUsed: 6 } }, error: null },
            }),
            stderr: '',
            messageTimestamps: new Map(),
        },
        {
            exitCode: 0,
            stdout: JSON.stringify({
                claude: { name: 'claude', usage: { session: { percent: 9 } }, error: null },
                codex: { name: 'codex', usage: { weekly: { percentUsed: 7 } }, error: null },
            }),
            stderr: '',
            messageTimestamps: new Map(),
        },
    ];
    await refreshBundledStatuses({ force: true });
    assert.equal(dockerRuns.length, 1);
    const second = await refreshBundledStatuses({ force: true });
    assert.equal(dockerRuns.length, 2);
    const secondConfig = JSON.parse(configEnvValue(dockerRuns[1])) as { agents: Array<{ provider: string }> };
    assert.deepEqual(secondConfig.agents.map(entry => entry.provider), ['codex']);
    assert.match(second?.claude?.error ?? '', /rate-limited/i);
    const manual = await refreshBundledStatuses({ force: true, operator: true });
    assert.equal(dockerRuns.length, 3);
    const thirdConfig = JSON.parse(configEnvValue(dockerRuns[2])) as { agents: Array<{ provider: string }> };
    assert.deepEqual(thirdConfig.agents.map(entry => entry.provider), ['claude', 'codex']);
    assert.equal(manual?.claude.error, null);
});

test('a failed container is a shared probe problem, not a quota failure for every retained provider', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    const fresh = await usageViewAfterRefresh();

    clock += 61_000;
    dockerResult = { ...dockerResult, exitCode: 17, stdout: '' };
    const failed = await usageViewAfterRefresh();
    assert.deepEqual(failed.measuredAt, fresh.measuredAt);
    assert.deepEqual(failed.agents, fresh.agents);
    assert.deepEqual([...failed.stale].sort(), ['claude', 'codex']);
    assert.equal(failed.detail, 'The Agent Tank container exited with code 17.');
    assert.deepEqual(failed.staleDetails, { claude: failed.detail, codex: failed.detail });
    assert.deepEqual(failed.staleProbeOnly?.slice().sort(), ['claude', 'codex']);
});

test('a single provider error stays scoped to its staleDetails entry and never leaks onto siblings whose cache TTL expired', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    await usageViewAfterRefresh();

    clock += 61_000;
    dockerResult = {
        ...dockerResult,
        stdout: JSON.stringify({
            claude: { name: 'claude', usage: {}, error: 'Claude usage API rate limited (HTTP 429, retry after 900s)' },
            codex: JSON.parse(SAMPLE_OUTPUT).codex,
        }),
    };
    await refreshBundledStatuses({ force: true });

    // Once the capacity cache TTL expires, `current` is undefined and both rows are shown stale.
    // Claude keeps its own rate-limit reason in `staleDetails.claude`; Codex must not inherit it.
    const view = await getBundledUsageView(undefined);
    assert.deepEqual([...view.stale].sort(), ['claude', 'codex']);
    assert.match(view.staleDetails?.claude ?? '', /Claude usage API rate limited/);
    assert.equal(view.staleDetails?.codex, undefined);

    clock += 61_000;
    dockerResult = { ...dockerResult, exitCode: 17, stdout: '' };
    const failed = await usageViewAfterRefresh();
    assert.match(failed.staleDetails?.claude ?? '', /Claude usage API rate limited/);
    assert.equal(failed.staleDetails?.codex, 'The Agent Tank container exited with code 17.');
    assert.deepEqual(failed.staleProbeOnly, ['codex']);
});

test('a provider-level error does not shadow the in-flight probe reason for unrelated stale siblings', async (t) => {
    let clock = 1_000_000_000_000;
    t.mock.method(Date, 'now', () => clock);
    await usageViewAfterRefresh();

    clock += 61_000;
    dockerResult = {
        ...dockerResult,
        stdout: JSON.stringify({
            claude: { name: 'claude', usage: {}, error: 'Claude usage API rate limited (HTTP 429, retry after 900s)' },
            codex: JSON.parse(SAMPLE_OUTPUT).codex,
        }),
    };
    await refreshBundledStatuses({ force: true });

    // Start a new probe that stays in flight while the view is read with an expired cache.
    let release = () => {};
    dockerGate = new Promise<void>(resolve => { release = resolve; });
    const inFlightRefresh = refreshBundledStatuses({ force: true });
    try {
        const view = await getBundledUsageView(undefined);
        assert.match(view.staleDetails?.claude ?? '', /Claude usage API rate limited/);
        assert.match(view.staleDetails?.codex ?? '', /still running/i);
        assert.doesNotMatch(view.staleDetails?.codex ?? '', /claude|rate.?limit/i);
    } finally {
        release();
        await inFlightRefresh;
    }
});

after(async () => {
    const { closeConnection } = await import('../packages/core/src/db/connection.js');
    await closeConnection();
});
