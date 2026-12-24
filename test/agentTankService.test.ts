import { after, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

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

import type { AgentTankMode } from '@propr/shared';
import type { AgentStatusResponse } from '../packages/core/src/services/agentTankTypes.js';

let mode: AgentTankMode = 'disabled';
await mock.module('../packages/core/src/config/configManager.js', {
    namedExports: {
        loadAgents: async () => [],
        loadAgentTankSettings: async () => ({
            mode,
            enabled: mode !== 'disabled',
            url: 'http://0.0.0.0:3456',
        }),
    },
});

let scheduledRefreshes = 0;
let refreshCalls: Array<{ force?: boolean; phase?: 'pre-call' | 'post-call' } | undefined> = [];
let onRefreshBundledStatuses: (() => void) | undefined;
let bundledSnapshot: Record<string, AgentStatusResponse> | undefined;
/**
 * Snapshots keyed by the alias whose credentials produced them - the runner only
 * inspects one account per provider, so this is what an alias-specific read is
 * allowed to see.
 */
let bundledSnapshotsByAlias: Record<string, AgentStatusResponse> = {};
await mock.module('../packages/core/src/services/agentTankBundledRunner.js', {
    namedExports: {
        getBundledStatusesForDelta: () => bundledSnapshot,
        getBundledStatusForAlias: (alias: string) => bundledSnapshotsByAlias[alias],
        refreshBundledStatuses: async (options?: { force?: boolean; phase?: 'pre-call' | 'post-call' }) => {
            refreshCalls.push(options);
            onRefreshBundledStatuses?.();
            return bundledSnapshot;
        },
        readBundledStatusesWithoutWaiting: () => bundledSnapshot,
        isBundledRefreshDeferred: () => false,
        scheduleBundledRefresh: () => { scheduledRefreshes += 1; },
    },
});

type UsageResult = Awaited<ReturnType<typeof import('../packages/core/src/services/accountUsageSources.js').readAccountUsageForAlias>>;
let ledgerRows: Record<string, UsageResult> = {};
let ledgerRead: Array<{ alias: string; refresh?: boolean; waitMs?: number }> = [];
await mock.module('../packages/core/src/services/accountUsageSources.js', {
    namedExports: {
        readAccountUsageForDisplay: async () => undefined,
        // Alias-only fixture data is useful to existing quota consumers but is not a verified native-account login.
        verifiedBundledUsageScope: () => undefined,
        verifiedBundledUsageIdentity: () => undefined,
        readAccountUsageForAlias: async (alias: string, options: { refresh?: boolean; waitMs?: number }) => {
            ledgerRead.push({ alias, ...options });
            return ledgerRows[alias];
        },
    },
});

function measure(alias: string, session: number, weekly: number, measuredAt = Date.now(), resetsAt?: number): UsageResult {
    const window = (type: string, used_percent: number, reset?: number) => ({
        type, label: type, model: null, used_percent, remaining_percent: null, resets_at: reset ? new Date(reset).toISOString() : null,
        resets_in_seconds: null,
    });
    return { account: { alias, provider: 'claude', scope: 'test-account' }, state: 'fresh',
        sample: { measuredAt, windows: [window('session', session, resetsAt), window('weekly', weekly)] } };
}

const {
    getAllStatuses,
    getStatus,
    getStatusForAlias,
    normalizeAgentTankAgents,
    normalizeAgentTankStatus,
    refreshAgent,
    toAgentTankAgent,
    toProprAgent,
} = await import('../packages/core/src/services/agentTankService.js');

const { AliasSpecificAgentTankSnapshotProvider } =
    await import('../packages/core/src/services/syntheticUsageSnapshotProvider.js');

const { closeConnection } = await import('../packages/core/src/db/connection.js');

const originalFetch = globalThis.fetch;
let fetchCalls: string[] = [];

beforeEach(() => {
    mode = 'disabled';
    scheduledRefreshes = 0;
    refreshCalls = [];
    onRefreshBundledStatuses = undefined;
    bundledSnapshot = undefined;
    bundledSnapshotsByAlias = {};
    ledgerRows = {};
    ledgerRead = [];
    fetchCalls = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
        fetchCalls.push(input.toString());
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
});

after(async () => {
    globalThis.fetch = originalFetch;
    await closeConnection();
});

test('maps ProPR antigravity alias to Agent Tank agy key', () => {
    assert.equal(toAgentTankAgent('antigravity'), 'agy');
});

test('maps Agent Tank agy key back to ProPR antigravity alias', () => {
    assert.equal(toProprAgent('agy'), 'antigravity');
});

test('leaves Agent Tank provider keys unchanged', () => {
    assert.equal(toAgentTankAgent('agy'), 'agy');
    assert.equal(toAgentTankAgent('claude'), 'claude');
    assert.equal(toAgentTankAgent('codex'), 'codex');
});

test('normalizes individual Agent Tank status responses to ProPR names', () => {
    assert.equal(normalizeAgentTankStatus({ name: 'agy', usage: {} }).name, 'antigravity');
});

test('normalizes Agent Tank usage maps to ProPR keys and names', () => {
    const normalized = normalizeAgentTankAgents({
        agy: { name: 'agy', usage: { models: [] } },
        claude: { name: 'claude', usage: {} },
    });

    assert.deepEqual(Object.keys(normalized).sort(), ['antigravity', 'claude']);
    assert.equal(normalized.antigravity.name, 'antigravity');
});

test('disabled mode contacts nothing at all', async () => {
    await refreshAgent('claude');
    await assert.rejects(() => getStatus('claude'), /disabled/);
    assert.equal(await getAllStatuses(), undefined);

    assert.deepEqual(fetchCalls, []);
    assert.equal(scheduledRefreshes, 0);
});

test('bundled mode never issues an HTTP request', async () => {
    mode = 'bundled';
    bundledSnapshot = { claude: { name: 'claude', usage: { session: { percent: 5 } } } };

    // refreshAgent only schedules: the hot path must not wait on a container.
    await refreshAgent('claude');
    assert.equal(scheduledRefreshes, 1);

    const status = await getStatus('claude');
    assert.equal(status.name, 'claude');

    const all = await getAllStatuses();
    assert.deepEqual(Object.keys(all ?? {}), ['claude']);
    assert.deepEqual(fetchCalls, []);
});

test('bundled mode with a cold cache throws so no usage delta is recorded', async () => {
    mode = 'bundled';
    bundledSnapshot = undefined;

    await assert.rejects(() => getStatus('claude'), /No fresh bundled Agent Tank snapshot/);
});

test('external mode still talks HTTP to the configured daemon', async () => {
    mode = 'external';

    await refreshAgent('antigravity');
    await getStatus('antigravity');
    await getAllStatuses();

    assert.deepEqual(fetchCalls, [
        'http://0.0.0.0:3456/refresh/agy',
        'http://0.0.0.0:3456/status/agy',
        'http://0.0.0.0:3456/status',
    ]);
    assert.equal(scheduledRefreshes, 0);
});

test('bundled mode answers an alias-specific read only for the inspected account', async () => {
    mode = 'bundled';
    // Two Claude accounts with `claude-secondary` configured first: provider
    // dedup means only that account was inspected, even though Agent Tank labels
    // the snapshot with the provider key `claude`.
    const status: AgentStatusResponse = {
        name: 'claude',
        usage: { session: { percent: 5 } },
        lastUpdated: new Date().toISOString(),
    };
    bundledSnapshot = { claude: status };
    bundledSnapshotsByAlias = { 'claude-secondary': status };

    // Alias `claude` is a different account, so it gets nothing rather than the
    // secondary account's capacity.
    await assert.rejects(() => getStatusForAlias('claude'), /No fresh bundled Agent Tank snapshot for alias claude/);
    // The verified answer is named after the account that produced it, not after
    // the provider key the bundled id is pinned to - alias consumers match the
    // name exactly.
    assert.equal((await getStatusForAlias('claude-secondary')).name, 'claude-secondary');
    // Renaming must copy, never edit the cached snapshot in place.
    assert.equal(status.name, 'claude');
    assert.deepEqual(fetchCalls, []);
});

test('alias-specific capacity is withheld when a row belongs to another account', async () => {
    mode = 'bundled';
    ledgerRows.claude = measure('claude-secondary', 5, 11);
    const reading = await new AliasSpecificAgentTankSnapshotProvider().getReading('claude');
    assert.equal(reading.state, 'wrong_account');
    assert.equal(reading.snapshot, null);
});

test('alias-specific capacity uses the canonical sample for the exact custom alias', async () => {
    mode = 'bundled';
    const measuredAt = Date.now() - 60_000;
    const resetAt = measuredAt + 600_000;
    ledgerRows['claude-secondary'] = measure('claude-secondary', 7, 13, measuredAt, resetAt);
    const provider = new AliasSpecificAgentTankSnapshotProvider();
    const snapshot = await provider.getSnapshot('claude-secondary');
    assert.equal(snapshot?.directAgentAlias, 'claude-secondary');
    assert.equal(snapshot?.capturedAt.getTime(), measuredAt);
    assert.equal(snapshot?.sessionPercent, 7);
    assert.equal(snapshot?.weeklyPercent, 13);
    assert.equal(snapshot?.tankIdentity, undefined);
    assert.equal(snapshot?.windows?.length, 2);
    assert.doesNotMatch(JSON.stringify(snapshot), /tankIdentity|windows/);
    assert.equal(snapshot?.sessionResetsAt?.getTime(), resetAt);
    assert.equal(await provider.getSnapshot('claude'), null);
});

test('an alias-specific read in external mode still asks the daemon by name', async () => {
    mode = 'external';

    await getStatusForAlias('antigravity');

    assert.deepEqual(fetchCalls, ['http://0.0.0.0:3456/status/agy']);
});

test('external per-call probes never fall back from an unconfigured account alias to a provider account', async () => {
    mode = 'external';
    await assert.rejects(getStatus('antigravity', undefined, 'antigravity-secondary'), /No configured Agent Tank source/);
    assert.deepEqual(fetchCalls, []);
});

test('synthetic admission requests a bounded cold-cache refresh, but cached-only consumers do not refresh', async () => {
    mode = 'bundled';
    const provider = new AliasSpecificAgentTankSnapshotProvider();
    assert.equal((await provider.getReading('claude')).state, 'unknown');
    assert.equal(ledgerRead.at(-1)?.refresh, true);
    assert.equal(ledgerRead.at(-1)?.waitMs, 2_000);
    ledgerRows.claude = measure('claude', 12, 34);
    const cachedOnly = new AliasSpecificAgentTankSnapshotProvider(undefined, 60 * 60_000, undefined, { refresh: false });
    assert.equal((await cachedOnly.getSnapshot('claude'))?.weeklyPercent, 34);
    assert.equal(ledgerRead.at(-1)?.refresh, false);
    assert.equal(ledgerRead.at(-1)?.waitMs, undefined);
    assert.deepEqual(fetchCalls, []);
});

test('bundled mode does not refresh again for an uninspected alias when a fresh snapshot already exists', async () => {
    mode = 'bundled';
    const status: AgentStatusResponse = {
        name: 'claude',
        usage: { session: { percent: 5 } },
        lastUpdated: new Date().toISOString(),
    };
    bundledSnapshot = { claude: status };
    bundledSnapshotsByAlias = { 'claude-secondary': status };

    await assert.rejects(() => getStatusForAlias('claude'), /No fresh bundled Agent Tank snapshot for alias claude/);
    assert.deepEqual(refreshCalls, []);
});

test('bundled mode still fails closed when an on-demand refresh yields no snapshot for the alias', async () => {
    mode = 'bundled';
    bundledSnapshot = undefined;
    bundledSnapshotsByAlias = {};

    await assert.rejects(() => getStatusForAlias('claude'), /No fresh bundled Agent Tank snapshot for alias claude/);
    assert.deepEqual(refreshCalls, [{ phase: 'pre-call' }]);
});
