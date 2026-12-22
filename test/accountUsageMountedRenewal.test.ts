import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Request, Response as ExpressResponse } from 'express';
import knex from 'knex';
import type { AgentConfig } from '../packages/core/src/agents/types.js';
import { up } from './helpers/accountUsageSnapshots.js';

const reader = process.argv[2] === '--mounted-reader';
const root = reader ? process.argv[3] : await mkdtemp(path.join(tmpdir(), 'propr-quota-mounted-'));
const database = path.join(root, 'test.sqlite');
const file = path.join(root, '.credentials.json');
const tokenCalls = path.join(root, 'token-calls');
const unexpectedCommands = path.join(root, 'unexpected-commands');
const settings = { mode: 'bundled' as const, enabled: true, url: '' };
const agent: AgentConfig = { id: 'mounted-claude', alias: 'claude', type: 'claude', runtime: 'docker', enabled: true,
    configPath: root, supportedModels: [], dockerImage: 'fixture/image' };
const db = knex({ client: 'better-sqlite3', connection: { filename: database }, useNullAsDefault: true });
if (!reader) {
    await up(db);
    await (await import('../packages/core/src/db/migrations/20251217000000_add_system_configs.js')).up(db);
    await (await import('../packages/core/src/db/migrations/20261017230000_create_agent_tank_usage_history.js')).up(db);
    await (await import('../packages/core/src/db/migrations/20261211021000_scope_account_usage_history.js')).up(db);
    await db('system_configs').insert({ key: 'agents', value: JSON.stringify([agent]) });
}

const publish = () => ({ publishUsageUpdate: async () => true });
const paths = await import('../packages/core/src/config/agentConfigPaths.js');
await mock.module('../packages/core/src/db/connection.js', { namedExports: { db } });
await mock.module('../packages/core/src/config/configManager.js', { namedExports: {
    loadAgentTankSettings: async () => settings,
    loadAgents: async () => JSON.parse((await db('system_configs').where({ key: 'agents' }).first('value')).value),
    resolveConfigPath: paths.resolveConfigPath, resolveCodexConfigPath: paths.resolveCodexConfigPath,
} });
await mock.module('../packages/core/src/utils/eventPublisher.js', { namedExports: { getEventPublisher: publish } });
await mock.module('../packages/core/src/agents/AgentRegistry.js', { namedExports: {
    AgentRegistry: { getInstance: () => ({ ensureInitialized: async () => {}, getAllAgents: () => [{ config: agent }] }) },
} });

const transport = await import('../packages/core/src/services/agentTankBundledTransport.js');
transport.setBundledTransportDependencies({ dockerAvailable: () => true, runtimeOf: async () => 'docker' });
const mounts = await import('../packages/core/src/services/agentTankBundledMounts.js');
await mock.module('../packages/core/src/services/agentTankBundledMounts.js', { namedExports: {
    ...mounts, backendSharesHostFilesystem: () => false,
    credentialProbePathHasIdentity: async (target: string) => target.startsWith(root + '/'),
} });

type Phase = 'prepare' | 'install' | 'legacy';
type Helper = { phase: Phase; status: string };
let probes = 0;
const helpers: Helper[] = [];
const helperFailures: unknown[] = [];
let afterHelper = async (_helper: Helper): Promise<number | void> => {};
let beforeHelper = async (_phase: Phase, _timeout?: number): Promise<boolean | number> => true;
await mock.module('../packages/core/src/claude/docker/dockerExecutor.js', { namedExports: {
    executeDockerCommand: async (_command: string, args: string[], options?: { stdinData?: string; timeout?: number }) => {
        if (reader) {
            await appendFile(unexpectedCommands, 'reader command\n');
            assert.fail('a concurrent reader cannot start its own Docker command');
        }
        try {
            const result = { exitCode: 0, stdout: '', stderr: '', messageTimestamps: new Map() };
            const name = args[args.indexOf('--name') + 1];
            if (!name?.startsWith('propr-agent-tank-refresh-')) {
                probes++;
                return { ...result, stdout: JSON.stringify({ claude: { name: 'claude', usage: { session: { percent: 13 } },
                    lastUpdated: new Date().toISOString() } }) };
            }
            const target = args[args.indexOf('--mount') + 1]?.match(/(?:^|,)target=([^,]+)/)?.[1];
            const generated = args.at(-1);
            assert.ok(target && generated?.includes(target + '/.credentials.json'), 'execute actual generated helper in fixture mount');
            const proof = JSON.parse(options?.stdinData ?? '{}');
            const phase: Phase = proof.phase ?? 'legacy';
            assert.equal(proof.kind, 'file');
            assert.match(proof.digest, /^[0-9a-f]{64}$/);
            assert.doesNotMatch(args.join(' '), /fixture-mounted-(old|renewed)|[0-9a-f]{64}/);
            if (phase === 'install') {
                assert.equal(args[args.indexOf('--network') + 1], 'none', 'install helper must not be able to contact the provider');
            }
            const admitted = await beforeHelper(phase, options?.timeout);
            if (admitted !== true) return { ...result, exitCode: admitted === false ? 1 : admitted };
            const stub = `globalThis.fetch = async () => {
                require('node:fs').appendFileSync(${JSON.stringify(tokenCalls)}, 'exchange\\n');
                return Response.json({ access_token: "fixture-mounted-renewed-access",
                    refresh_token: "fixture-mounted-renewed-refresh", expires_in: 3600 });
            };\n`;
            const program = generated!.replaceAll(target + '/', root + '/');
            const stdout = execFileSync(process.execPath, ['-e', stub + program], {
                input: options?.stdinData ?? '', encoding: 'utf8', timeout: 5000,
            });
            assert.doesNotMatch(stdout, /fixture-mounted-(old|renewed)/);
            const helper: Helper = { phase, status: JSON.parse(stdout).status };
            helpers.push(helper);
            const overriddenExit = await afterHelper(helper);
            return { ...result, exitCode: overriddenExit ?? 0, stdout };
        } catch (error) {
            helperFailures.push(error);
            throw error;
        }
    },
} });
// The outer API process must never contact Anthropic itself on this runtime.
globalThis.fetch = async () => assert.fail('quota test attempted an unmocked provider request');

const { resetClaudeOAuthRefreshState } = await import('../packages/core/src/services/agentTankClaudeOAuthRefresh.js');
const { noteUsageCredentialChange, usageCredentialIdentity } = await import('../packages/core/src/services/accountUsageCredentialIdentity.js');
const { captureClaudeUsageRenewal } = await import('../packages/core/src/services/accountUsageClaudeRenewal.js');
const { admitBundledProbeSources } = await import('../packages/core/src/services/agentTankClaudeProbeGate.js');
const { collectBundledAgents } = await import('../packages/core/src/services/agentTankBundledSources.js');
const { readAccountUsageForAlias } = await import('../packages/core/src/services/accountUsageSources.js');
const { AccountUsageLedger, ACCOUNT_USAGE_FRESH_MS } = await import('../packages/core/src/services/accountUsageLedger.js');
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
type View = { scopeRevision?: string; agents: { claude: { windows: Array<{ used_percent: number }> } } };
const percentage = (view: View) => view.agents.claude.windows[0]?.used_percent;
const readView = () => request<View>(routes.getAgentTankUsage);
const readCredential = async (target = file) => JSON.parse(await readFile(target, 'utf8')).claudeAiOauth.refreshToken;

if (reader) {
    const view = await readView();
    const alias = await readAccountUsageForAlias(agent.alias, { refresh: false });
    process.stdout.write(JSON.stringify({ scope: view.scopeRevision, percent: percentage(view), alias: alias?.sample?.windows[0].used_percent }) + '\n');
    // Match the request boundary: wait for a mistakenly started background probe before exiting, so it cannot hide from the reader assertion.
    await new Promise(resolve => setImmediate(resolve));
    await db.destroy();
} else {
    const inAnotherProcess = (): { scope?: string; percent: number; alias: number } => {
        const output = execFileSync(process.execPath, ['--import', 'tsx', '--experimental-test-module-mocks',
            fileURLToPath(import.meta.url), '--mounted-reader', root], {
            encoding: 'utf8', timeout: 5000, env: { ...process.env, LOG_LEVEL: 'error' },
        });
        return JSON.parse(output.trim().split('\n').at(-1)!);
    };

    after(async () => {
        transport.setBundledTransportDependencies();
        await db.destroy();
        await rm(root, { force: true, recursive: true });
    });
    async function resetFixture() {
        afterHelper = async () => {};
        beforeHelper = async () => true;
        resetClaudeOAuthRefreshState();
        helpers.length = 0;
        helperFailures.length = 0;
        probes = 0;
        await db('account_usage_snapshots').del();
        await db('system_configs').whereLike('key', '%:claude-renewal').del();
        await rm(tokenCalls, { force: true });
        await rm(unexpectedCommands, { force: true });
        for (const name of await readdir(root)) {
            if (/^\.credentials\.json\..*\.(rotation|tmp)$/.test(name)) await rm(path.join(root, name));
        }
        await writeFile(file, JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() - 1500,
            accessToken: 'fixture-mounted-old-access', refreshToken: 'fixture-mounted-old-refresh' } }), { mode: 0o600 });
        await noteUsageCredentialChange(agent);
        const before = await readAccountUsageForAlias(agent.alias, { refresh: false });
        assert.ok(before);
        await new AccountUsageLedger(db).refresh(before.account, async () => ({
            measuredAt: Date.now() - 3000,
            windows: [{ type: 'session', label: 'Session', used_percent: 80, model: null, resets_in_seconds: null }],
        }), { force: true });
        return before;
    }
    const refresh = () => request<{ success: boolean }>(routes.postAgentTankRefresh);
    function failOnFixtureException() {
        if (helperFailures.length) throw helperFailures[0];
    }

    test('two-phase mounted renewal keeps one account and one measurement through concurrent sidebar reads', { timeout: 15_000 }, async () => {
        const before = await resetFixture();
        try {
            // Capture the original account and let the next reader run with a deliberately stale snapshot.
            const initial = inAnotherProcess();
            assert.ok(initial.scope);
            assert.equal(initial.percent, 80);
            let phaseCount = 0;
            afterHelper = async ({ phase, status }) => {
                if (phase === 'prepare' && status === 'fresh') return;
                if (++phaseCount === 1) {
                    assert.equal(await readCredential(), 'fixture-mounted-old-refresh', 'prepare cannot replace the canonical login');
                    assert.equal(phase, 'prepare');
                    assert.equal(status, 'staged');
                    const checkpoints = (await readdir(root)).filter(name => /^\.credentials\.json\..*\.rotation$/.test(name));
                    assert.equal(checkpoints.length, 1);
                    const checkpoint = path.join(root, checkpoints[0]);
                    assert.equal(await readCredential(checkpoint), 'fixture-mounted-renewed-refresh');
                    assert.equal((await stat(checkpoint)).mode & 0o777, 0o600);
                    await db('account_usage_snapshots').where({ scope: before.account.scope })
                        .update({ measured_at: Date.now() - ACCOUNT_USAGE_FRESH_MS - 1000 });
                } else {
                    assert.equal(phase, 'install');
                    assert.equal(status, 'refreshed');
                    assert.equal(await readCredential(), 'fixture-mounted-renewed-refresh');
                    const reservations = await db('system_configs').whereLike('key', '%:claude-renewal').select<{ value: string }[]>('value');
                    assert.ok(reservations.some(row => JSON.parse(row.value).transition), 'a durable transition must already cover the new bytes');
                }
                assert.equal(probes, 0, 'quota measurement occurs only after mounted renewal is settled');
                assert.deepEqual(inAnotherProcess(), initial);
            };
            const refreshed = await refresh();
            failOnFixtureException();
            assert.deepEqual(refreshed, { success: true });
            assert.equal(await readFile(tokenCalls, 'utf8'), 'exchange\n');
            assert.equal(probes, 1);
            await assert.rejects(readFile(unexpectedCommands), { code: 'ENOENT' });
            assert.deepEqual(helpers.map(helper => helper.phase), ['prepare', 'install', 'prepare'],
                'the quota retry rechecks the fresh mounted token without requesting it again');
            const final = inAnotherProcess();
            assert.deepEqual(final, { scope: initial.scope, percent: 13, alias: 13 });
            assert.equal((await readdir(root)).some(name => /^\.credentials\.json\..*\.rotation$/.test(name)), false);
        } finally {
            afterHelper = async () => {};
            beforeHelper = async () => true;
        }
    });

    test('the next eligible Refresh recovers an interrupted install without another exchange', { timeout: 15_000 }, async () => {
        const previous = await resetFixture();
        const initial = inAnotherProcess();
        let failedLaunches = 0;
        beforeHelper = async phase => {
            if (phase !== 'install') return true;
            failedLaunches++;
            return 125;
        };
        assert.equal((await refresh()).success, false);
        failOnFixtureException();
        assert.equal(failedLaunches, 2, 'a repeatedly unavailable installer gets one retry, not a loop');
        assert.equal(await readCredential(), 'fixture-mounted-old-refresh');
        assert.equal(probes, 0);
        assert.equal(await readFile(tokenCalls, 'utf8'), 'exchange\n');
        assert.ok((await readdir(root)).some(name => /^\.credentials\.json\..*\.rotation$/.test(name)));
        // Advance the persisted retry deadline without sleeping or resetting a live claim.
        const existing = await db('account_usage_snapshots').where({ scope: previous.account.scope }).first();
        assert.equal(existing.lease_owner, null);
        assert.ok(existing.retry_after > Date.now());
        assert.equal((await refresh()).success, false, 'a click during persisted backoff still waits');
        assert.equal(await readFile(tokenCalls, 'utf8'), 'exchange\n');
        await db('account_usage_snapshots').where({ scope: previous.account.scope }).update({ retry_after: 0 });
        beforeHelper = async () => true;
        const recovered = await refresh();
        failOnFixtureException();
        assert.equal(recovered.success, true, JSON.stringify({ recovered, helpers }));
        assert.equal(await readFile(tokenCalls, 'utf8'), 'exchange\n');
        assert.equal(probes, 1);
        assert.deepEqual(helpers.map(helper => helper.status), ['staged', 'recoverable', 'refreshed', 'fresh']);
        assert.deepEqual(inAnotherProcess(), { scope: initial.scope, percent: 13, alias: 13 });
    });

    async function runPinnedRefresh(refreshTimeoutMs = 30_000) {
        const { claudeFile, proof } = await usageCredentialIdentity(agent, root);
        assert.ok(claudeFile && proof?.kind === 'file');
        return captureClaudeUsageRenewal(claudeFile, async () => admitBundledProbeSources(
            await collectBundledAgents([agent]), 'fixture/image', { refreshTimeoutMs, proof, operator: true, ledgerManaged: true },
        ));
    }
    const assertRotationInstalledOnce = async () => {
        failOnFixtureException();
        assert.ok(await readCredential() === 'fixture-mounted-renewed-refresh', 'installed replacement did not reach the canonical file');
        assert.equal(await readFile(tokenCalls, 'utf8'), 'exchange\n');
        assert.equal(probes, 0, 'auth recovery must not measure usage against the old proof');
        assert.equal((await readdir(root)).some(name => /^\.credentials\.json\..*\.rotation$/.test(name)), false);
    };

    test('a rejected SQLite continuity write does not strand renewed mounted authentication', { timeout: 15_000 }, async () => {
        const original = await resetFixture();
        await db.raw(`CREATE TRIGGER reject_mounted_renewal BEFORE INSERT ON system_configs
            WHEN NEW.key LIKE '%:claude-renewal' BEGIN SELECT RAISE(ABORT, 'fixture continuity unavailable'); END`);
        try {
            const { result, capture } = await runPinnedRefresh();
            await assertRotationInstalledOnce();
            assert.deepEqual(result.probeable, []);
            assert.equal(capture.advanced, true);
            assert.equal(capture.receipt, undefined, 'an auth-only recovery does not inherit quota history');
            const current = await readAccountUsageForAlias(agent.alias, { refresh: false });
            assert.notEqual(current?.account.scope, original.account.scope);
            assert.equal(current?.sample, undefined);
            assert.equal(await db('system_configs').whereLike('key', '%:claude-renewal').first(), undefined);
        } finally {
            await db.raw('DROP TRIGGER reject_mounted_renewal');
        }
    });

    test('waiting on a pooled SQLite connection cannot block auth or write late quota history', { timeout: 12_000 }, async () => {
        const original = await resetFixture();
        let held: unknown;
        afterHelper = async ({ phase, status }) => {
            if (phase === 'prepare' && status === 'staged') held = await db.client.acquireConnection();
        };
        try {
            const { capture } = await runPinnedRefresh();
            await assertRotationInstalledOnce();
            assert.ok(held, 'SQLite pool connection remains unavailable through installation');
            assert.equal(capture.advanced, true);
            assert.equal(capture.receipt, undefined);
        } finally {
            if (held) await db.client.releaseConnection(held);
        }
        // This read joins the released connection after the queued write had
        // the opportunity to acquire it. The abandoned bind must stay absent.
        assert.equal(await db('system_configs').whereLike('key', '%:claude-renewal').first(), undefined);
        const current = await readAccountUsageForAlias(agent.alias, { refresh: false });
        assert.notEqual(current?.account.scope, original.account.scope);
        assert.equal(current?.sample, undefined);
    });

    test('mounted installation has a recovery budget after preparation uses its deadline', { timeout: 15_000 }, async () => {
        await resetFixture();
        const seen: Array<{ phase: Phase; timeout?: number }> = [];
        beforeHelper = async (phase, timeout) => { seen.push({ phase, timeout }); return true; };
        const { capture } = await runPinnedRefresh(1);
        await assertRotationInstalledOnce();
        assert.ok(capture.receipt);
        assert.equal(seen[0]?.timeout, 1, 'fixture intentionally overruns the prepare budget');
        assert.ok((seen.find(row => row.phase === 'install')?.timeout ?? 0) > 1, 'install must have its own budget');
    });

    test('one failed install launch retries the same mounted replacement without a second exchange', { timeout: 15_000 }, async () => {
        await resetFixture();
        let installAttempts = 0;
        beforeHelper = async phase => phase === 'install' && ++installAttempts === 1 ? 125 : true;
        const { capture } = await runPinnedRefresh();
        await assertRotationInstalledOnce();
        assert.equal(installAttempts, 2);
        assert.ok(capture.receipt, 'the successful retry is still the exact staged transition');
    });

    test('a started installer that exits 137 without an outcome gets one network-free retry', { timeout: 15_000 }, async () => {
        await resetFixture();
        let installAttempts = 0;
        beforeHelper = async phase => phase === 'install' && ++installAttempts === 1 ? 137 : true;
        const { capture } = await runPinnedRefresh();
        await assertRotationInstalledOnce();
        assert.equal(installAttempts, 2);
        assert.ok(capture.receipt);
    });

    test('a lost outcome after installation cannot rewrite the installed login or authorize old quota', { timeout: 15_000 }, async () => {
        await resetFixture();
        let installAttempts = 0;
        beforeHelper = async phase => { if (phase === 'install') installAttempts++; return true; };
        afterHelper = async helper => {
            if (helper.phase === 'install' && helper.status === 'refreshed') return 1;
        };
        const { result, capture } = await runPinnedRefresh();
        await assertRotationInstalledOnce();
        assert.equal(installAttempts, 2);
        assert.deepEqual(helpers.filter(helper => helper.phase === 'install').map(helper => helper.status),
            ['refreshed', 'identity_unverified']);
        assert.equal(result.claudeAuth?.kind, 'unverified');
        assert.equal(capture.receipt, undefined);
    });

    test('mounted install never overwrites a different login that arrives after prepare', { timeout: 15_000 }, async () => {
        await resetFixture();
        const original = inAnotherProcess();
        const switched = JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() + 3600000,
            accessToken: 'fixture-unrelated-access', refreshToken: 'fixture-unrelated-refresh' } });
        beforeHelper = async phase => {
            if (phase === 'install') {
                assert.equal(await readCredential(), 'fixture-mounted-old-refresh');
                await writeFile(file, switched, { mode: 0o600 });
                await noteUsageCredentialChange(agent);
            }
            return true;
        };
        assert.equal((await refresh()).success, false);
        failOnFixtureException();
        assert.equal(await readFile(file, 'utf8'), switched);
        assert.equal(await readFile(tokenCalls, 'utf8'), 'exchange\n');
        assert.deepEqual(helpers.filter(helper => helper.phase === 'install').map(helper => helper.status), ['identity_unverified'],
            'a typed identity rejection is definitive, not a transport retry');
        const visible = await readView();
        assert.notEqual(visible.scopeRevision, original.scope);
        assert.notEqual(percentage(visible), original.percent);
    });
}
