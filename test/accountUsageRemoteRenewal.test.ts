import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import type { Request, Response as ExpressResponse } from 'express';
import knex from 'knex';
import type { AgentConfig } from '../packages/core/src/agents/types.js';
import { persistedUsageAgents, up } from './helpers/accountUsageSnapshots.js';

const root = await mkdtemp(path.join(tmpdir(), 'propr-quota-remote-'));
const file = path.join(root, '.credentials.json');
const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
const settings = { mode: 'bundled' as const, enabled: true, url: '' };
const agent: AgentConfig = { id: 'test-remote', alias: 'claude', type: 'claude', enabled: true,
    configPath: root, runtime: 'fly-machines', supportedModels: [], dockerImage: 'fixture' };
await up(db);
await (await import('../packages/core/src/db/migrations/20251217000000_add_system_configs.js')).up(db);
await (await import('../packages/core/src/db/migrations/20261017230000_create_agent_tank_usage_history.js')).up(db);
await (await import('../packages/core/src/db/migrations/20261211021000_scope_account_usage_history.js')).up(db);
const publish = () => ({ publishUsageUpdate: async () => true });
await mock.module('../packages/core/src/db/connection.js', { namedExports: { db } });
await mock.module('../packages/core/src/config/configManager.js', { namedExports: {
    loadAgentTankSettings: async () => settings, loadAgents: await persistedUsageAgents(db, () => [agent]),
} });
await mock.module('../packages/core/src/utils/eventPublisher.js', { namedExports: { getEventPublisher: publish } });
await mock.module('../packages/core/src/idle/idleShutdownListener.js', { namedExports: { isIdleShutdownPending: () => false } });
await mock.module('../packages/core/src/services/agentTankClaudeLoginOutcome.js', { namedExports: {
    noteClaudeProbeRefresh: async () => {}, stageClaudeProbeLogin: () => undefined, noteClaudeProbeMeasured: async () => {},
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

for (const runtime of ['fly-machines', 'sprites'] as const) {
    test(`one operator Refresh after managed Claude renewal on ${runtime} returns the new quota`, async t => {
        agent.runtime = runtime;
        transport.setBundledTransportDependencies({ dockerAvailable: () => false, runtimeOf: async () => runtime,
            remoteBackend: () => ({ runtime, start: async () => { throw new Error('test must use the mocked remote probe'); } }),
        });
        await writeFile(file, JSON.stringify({ claudeAiOauth: {
            expiresAt: Date.now() - 1000, accessToken: 'fixture-expired', refreshToken: 'fixture-' + runtime,
        } }));
        const token = t.mock.method(globalThis, 'fetch', async () => Response.json({
            access_token: 'fixture-renewed', expires_in: 3600, ...(runtime === 'sprites' && { refresh_token: 'fixture-rotated' }),
        }));
        const before = await readAccountUsageForAlias(agent.alias, { refresh: false });
        assert.ok(before);
        await new AccountUsageLedger(db).refresh(before.account, async () => ({ measuredAt: Date.now() - 3000,
            windows: [{ type: 'session', label: 'Session', used_percent: 80, model: null, resets_in_seconds: null }],
        }), { force: true });
        const count = probes;
        const result = await request<{ success: boolean }>(routes.postAgentTankRefresh);
        const view = await request<{ agents: { claude: { windows: Array<{ used_percent: number }> } } }>(routes.getAgentTankUsage);
        assert.equal(result.success, true);
        assert.equal(view.agents.claude.windows[0].used_percent, 13);
        assert.equal(token.mock.callCount(), 1);
        assert.equal(probes - count, 1, 'only start the paid remote probe after re-pinning');
    });
}
