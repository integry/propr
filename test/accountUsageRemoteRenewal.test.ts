import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import type { Request, Response as ExpressResponse } from 'express';
import knex, { type Knex } from 'knex';
import type { AgentConfig } from '../packages/core/src/agents/types.js';
import { persistedUsageAgents, up } from './helpers/accountUsageSnapshots.js';

const root = await mkdtemp(path.join(tmpdir(), 'propr-quota-remote-'));
const file = path.join(root, '.credentials.json');
const filename = path.join(root, 'test.sqlite');
const db = knex({ client: 'better-sqlite3', connection: { filename }, useNullAsDefault: true });
const settings = { mode: 'bundled' as const, enabled: true, url: '' };
const agent: AgentConfig = { id: 'test-remote', alias: 'claude', type: 'claude', enabled: true,
    configPath: root, runtime: 'fly-machines', supportedModels: [], dockerImage: 'fixture' };
await up(db);
await (await import('../packages/core/src/db/migrations/20251217000000_add_system_configs.js')).up(db);
await (await import('../packages/core/src/db/migrations/20261017230000_create_agent_tank_usage_history.js')).up(db);
await (await import('../packages/core/src/db/migrations/20261211021000_scope_account_usage_history.js')).up(db);
let afterPersist: () => Promise<void> = async () => {};
const publish = () => ({ publishUsageUpdate: async () => true });
await mock.module('../packages/core/src/db/connection.js', { namedExports: { db } });
await mock.module('../packages/core/src/config/configManager.js', { namedExports: {
    loadAgentTankSettings: async () => settings, loadAgents: await persistedUsageAgents(db, () => [agent]),
} });
await mock.module('../packages/core/src/utils/eventPublisher.js', { namedExports: { getEventPublisher: publish } });
await mock.module('../packages/core/src/idle/idleShutdownListener.js', { namedExports: { isIdleShutdownPending: () => false } });
await mock.module('../packages/core/src/services/agentTankClaudeLoginOutcome.js', { namedExports: {
    noteClaudeProbeRefresh: async (_agentId: string, _root: string, status: string) => {
        if (status === 'refreshed') await afterPersist();
    },
    stageClaudeProbeLogin: () => undefined, noteClaudeProbeMeasured: async () => {},
} });
let probes = 0;
await mock.module('../packages/core/src/services/agentTankRemoteProbe.js', { namedExports: {
    runRemoteAgentTankProbe: async () => {
        probes++;
        assert.equal(JSON.parse(await readFile(file, 'utf8')).claudeAiOauth.accessToken, 'fixture-renewed');
        return { status: 'ok', skipped: {}, aliases: { claude: 'claude' }, stdout: JSON.stringify({
            claude: { name: 'claude', usage: { session: { percent: 13 } }, lastUpdated: new Date().toISOString() },
        }) };
    },
} });
const transport = await import('../packages/core/src/services/agentTankBundledTransport.js');
const { noteUsageCredentialChange } = await import('../packages/core/src/services/accountUsageCredentialIdentity.js');
const { readAccountUsageForAlias } = await import('../packages/core/src/services/accountUsageSources.js');
const { AccountUsageLedger } = await import('../packages/core/src/services/accountUsageLedger.js');
(await import('../packages/core/src/services/credentialRecoveryIssues.js')).setCredentialRecoveryIssueStore(null);
const service = await import('../packages/core/src/services/agentTankService.js');
const shape = await import('../packages/core/src/services/agentTankTypes.js');
const guards = await import('../packages/core/src/services/accountUsageReadGuard.js');
const identity = await import('../packages/core/src/services/accountUsageIdentity.js');
await mock.module('@propr/core', { namedExports: {
    loadAgentTankSettings: async () => settings, getAgentTankStatuses: service.getAllStatuses,
    hasAgentTankStatuses: shape.hasAgentTankStatuses, hasUsableAgentTankStatuses: shape.hasUsableAgentTankStatuses,
    parseAgentTankStatusMap: shape.parseAgentTankStatusMap, getAgentTankProbeIssue: () => undefined,
    getBundledAgentTankProbeIssue: () => undefined, getBundledUsageView: async () => ({}), bundledAgentTankAvailability: async () => ({}),
    getEventPublisher: publish, observeAgentTankUsageSnapshot: async () => {},
    changedUsageResults: guards.changedUsageResults, withheldUsageRow: guards.withheldUsageRow,
    usageSnapshotAccountScopes: identity.usageSnapshotAccountScopes, accountUsageViewRevision: identity.accountUsageViewRevision,
} });
const routes = (await import('../packages/api/routes/configRoutesAgentTank.js')).createAgentTankRoutes();
async function request<T>(handler: (req: Request, res: ExpressResponse) => unknown): Promise<T> {
    let output: T | undefined;
    await handler({} as Request, { json: (body: T) => { output = body; }, status: (code: number) => assert.fail('HTTP ' + code) } as unknown as ExpressResponse);
    assert.ok(output);
    return output;
}
after(async () => { transport.setBundledTransportDependencies(); await db.destroy(); await rm(root, { recursive: true, force: true }); });

const local = await import('../packages/core/src/services/accountUsageCredentialIdentity.js');
async function continuityInSeparateProcess(): Promise<string> {
    const { claudeFile } = await local.usageCredentialIdentity(agent, agent.configPath);
    assert.ok(claudeFile);
    const { root, key, revision, login, digest } = claudeFile;
    return execFileSync(process.execPath, ['--import', 'tsx', '--experimental-test-module-mocks', '--input-type=module', '--eval', `
        import { mock } from 'node:test';
        import Database from 'better-sqlite3';
        const { filename, source } = JSON.parse(process.argv[1]);
        const db = new Database(filename, { readonly: true });
        await mock.module('./packages/core/src/config/configStore.ts', { namedExports: {
            getConfigStrict: async (key, fallback) => {
                const row = db.prepare('select value from system_configs where key = ?').get(key);
                return row ? JSON.parse(row.value) : fallback;
            },
        } });
        const { claudeUsageFile } = await import('./packages/core/src/services/accountUsageClaudeRenewal.ts');
        const result = await claudeUsageFile(source);
        db.close();
        process.stdout.write(result.canonical, () => process.exit(0));
    `, JSON.stringify({ filename, source: { root, key, revision, login, digest } })], {
        encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
    });
}

type View = { scopeRevision?: string; agents: { claude: { windows: Array<{ used_percent: number }> } } };
for (const [runtime, rotatesRefresh] of [['fly-machines', false], ['fly-machines', true], ['sprites', true]] as const) {
    test(`one Refresh and concurrent sidebar read during ${runtime} renewal (refresh token rotated: ${rotatesRefresh})`,
        { timeout: 15_000 }, async t => {
        agent.runtime = runtime;
        transport.setBundledTransportDependencies({ dockerAvailable: () => false, runtimeOf: async () => runtime,
            remoteBackend: () => ({ runtime, start: async () => { throw new Error('test must use the mocked remote probe'); } }),
        });
        await writeFile(file, JSON.stringify({ claudeAiOauth: {
            expiresAt: Date.now() - 1000, accessToken: 'fixture-expired', refreshToken: 'fixture-' + runtime + '-' + rotatesRefresh,
        } }));
        const token = t.mock.method(globalThis, 'fetch', async () => Response.json({
            access_token: 'fixture-renewed', expires_in: 3600, ...(rotatesRefresh && { refresh_token: 'fixture-rotated-' + runtime }),
        }));
        const before = await readAccountUsageForAlias(agent.alias, { refresh: false });
        assert.ok(before);
        await new AccountUsageLedger(db).refresh(before.account, async () => ({ measuredAt: Date.now() - 3000,
            windows: [{ type: 'session', label: 'Session', used_percent: 80, model: null, resets_in_seconds: null }],
        }), { force: true });
        const writes = t.mock.method(fs, 'writeFileSync');
        const count = probes;
        const beforeView = await request<View>(routes.getAgentTankUsage);
        assert.equal(beforeView.agents.claude.windows[0].used_percent, 80);
        assert.ok(beforeView.scopeRevision);
        const readerScope = rotatesRefresh ? await continuityInSeparateProcess() : undefined;
        const installed = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
        afterPersist = async () => { installed.resolve(); await finish.promise; };
        const pending = request<{ success: boolean }>(routes.postAgentTankRefresh);
        try {
            await installed.promise;
            if (rotatesRefresh) {
                const binding = await db('system_configs').where('key', 'like', 'agent_usage_login:%:claude-renewal').first('value');
                assert.ok(JSON.parse(binding!.value).transition, 'lineage must be durable before the refresh settles');
                assert.equal(await continuityInSeparateProcess(), readerScope, 'a process without any local receipt sees the same account');
            }
            const during = await request<View>(routes.getAgentTankUsage);
            assert.equal(during.scopeRevision, beforeView.scopeRevision, 'a verified renewal must not look like a different account');
            assert.equal(during.agents.claude.windows[0].used_percent, 80);
            assert.equal(probes, count, 'a concurrent read must not start a paid probe during the same renewal');
        } finally {
            finish.resolve();
            afterPersist = async () => {};
            await pending;
        }
        const result = await pending;
        const view = await request<View>(routes.getAgentTankUsage);
        assert.equal(view.scopeRevision, beforeView.scopeRevision);
        assert.equal(result.success, true);
        assert.equal(view.agents.claude.windows[0].used_percent, 13);
        assert.equal(token.mock.callCount(), 1);
        assert.equal(probes - count, 1, 'only start the paid remote probe after re-pinning');
        const reservations = writes.mock.calls.flatMap(({ arguments: [target, content, options] }) =>
            typeof target === 'string' && target.startsWith(path.join(root, '.credentials.json.')) && target.endsWith('.tmp')
            && content === '' && typeof options === 'object' && options?.flag === 'wx' && options.mode === 0o600 ? [target] : []);
        assert.equal(reservations.length, 2, 'checkpoint and publish must each start with an exclusive private temp');
        assert.equal(new Set(reservations).size, 2, 'never write a replacement through the vacated checkpoint path');
        assert.equal((await readdir(root)).some(name => /^\.credentials\.json\..*\.(rotation|tmp)$/.test(name)), false);
    });
}

test('signing in to a new account during renewal withholds old usage and never verifies the old Refresh', { timeout: 5000 }, async t => {
    agent.runtime = 'sprites';
    transport.setBundledTransportDependencies({ dockerAvailable: () => false, runtimeOf: async () => 'sprites',
        remoteBackend: () => ({ runtime: 'sprites', start: async () => { throw new Error('test must use the mocked remote probe'); } }),
    });
    await writeFile(file, JSON.stringify({ claudeAiOauth: {
        expiresAt: Date.now() - 1000, accessToken: 'fixture-expired', refreshToken: 'fixture-previous-login',
    } }));
    t.mock.method(globalThis, 'fetch', async () => Response.json({
        access_token: 'fixture-renewed', expires_in: 3600, refresh_token: 'fixture-verified-replacement',
    }));
    const current = await readAccountUsageForAlias(agent.alias, { refresh: false });
    assert.ok(current);
    await new AccountUsageLedger(db).refresh(current.account, async () => ({ measuredAt: Date.now() - 3000,
        windows: [{ type: 'session', label: 'Session', used_percent: 80, model: null, resets_in_seconds: null }],
    }), { force: true });
    const first = await request<View>(routes.getAgentTankUsage);
    const installed = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    afterPersist = async () => { installed.resolve(); await finish.promise; };
    const pending = request<{ success: boolean }>(routes.postAgentTankRefresh);
    try {
        await installed.promise;
        // A separate completed sign-in supersedes the trusted rotation.
        await writeFile(file, JSON.stringify({ claudeAiOauth: {
            expiresAt: Date.now() + 60_000, accessToken: 'fixture-renewed', refreshToken: 'fixture-other-login',
        } }));
        await noteUsageCredentialChange(agent);
        const switched = await request<View>(routes.getAgentTankUsage);
        assert.notEqual(switched.scopeRevision, first.scopeRevision);
        assert.equal(switched.agents.claude.windows.some(window => window.used_percent === 80), false);
    } finally {
        finish.resolve();
        afterPersist = async () => {};
        await pending;
    }
    assert.equal((await pending).success, false);
});

test('rotation is recoverable while the shared binding is saved and cannot overwrite a login during that wait',
    { timeout: 5000 }, async t => {
        agent.runtime = 'sprites';
        transport.setBundledTransportDependencies({ dockerAvailable: () => false, runtimeOf: async () => 'sprites',
            remoteBackend: () => ({ runtime: 'sprites', start: async () => { throw new Error('test must use the mocked remote probe'); } }),
        });
        const old = 'fixture-before-checkpoint', next = 'fixture-checkpointed';
        await writeFile(file, JSON.stringify({ claudeAiOauth: {
            expiresAt: Date.now() - 1000, accessToken: 'fixture-expired', refreshToken: old,
        } }));
        t.mock.method(globalThis, 'fetch', async () => Response.json({
            access_token: 'fixture-renewed', expires_in: 3600, refresh_token: next,
        }));
        const waiting = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
        const transaction = db.transaction.bind(db) as (callback: (client: Knex.Transaction) => unknown) => Promise<unknown>;
        let paused = false;
        t.mock.method(db, 'transaction', async (callback: (client: Knex.Transaction) => unknown) => {
            const result = await transaction(callback);
            if (!paused) { paused = true; waiting.resolve(); await finish.promise; }
            return result;
        });
        const pending = request<{ success: boolean }>(routes.postAgentTankRefresh);
        try {
            await waiting.promise;
            assert.equal(JSON.parse(await readFile(file, 'utf8')).claudeAiOauth.refreshToken, old);
            const rotations = (await readdir(root)).filter(name => /^\.credentials\.json\.[0-9a-f]{16}\.rotation$/.test(name));
            const matches = [];
            for (const name of rotations) {
                const checkpoint = path.join(root, name);
                if (JSON.parse(await readFile(checkpoint, 'utf8')).claudeAiOauth.refreshToken === next) matches.push(checkpoint);
            }
            assert.equal(matches.length, 1, 'a successful provider response must already be recoverable');
            assert.equal((await stat(matches[0])).mode & 0o777, 0o600);
            await writeFile(file, JSON.stringify({ claudeAiOauth: {
                expiresAt: Date.now() + 60_000, accessToken: 'fixture-other-access', refreshToken: 'fixture-other-during-checkpoint',
            } }));
            await noteUsageCredentialChange(agent);
        } finally {
            finish.resolve();
            await pending;
        }
        assert.equal((await pending).success, false);
        assert.equal(JSON.parse(await readFile(file, 'utf8')).claudeAiOauth.refreshToken, 'fixture-other-during-checkpoint');
    });
