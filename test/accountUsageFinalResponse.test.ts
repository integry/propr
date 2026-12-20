import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import knex from 'knex';
import { persistedUsageAgents, up } from './helpers/accountUsageSnapshots.js';
import type { AgentConfig } from '../packages/core/src/agents/types.js';

const root = await mkdtemp(path.join(tmpdir(), 'propr-final-quota-'));
const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
after(async () => { await db.destroy(); await rm(root, { force: true, recursive: true }); });
await up(db);
await (await import('../packages/core/src/db/migrations/20261017230000_create_agent_tank_usage_history.js')).up(db);
await (await import('../packages/core/src/db/migrations/20261211021000_scope_account_usage_history.js')).up(db);
await (await import('../packages/core/src/db/migrations/20251217000000_add_system_configs.js')).up(db);
const settings = { mode: 'bundled' as const, enabled: true, url: '' };
const agents: AgentConfig[] = ['alice', 'bob'].map(alias => ({ id: alias, alias, type: 'codex', enabled: true,
    configPath: path.join(root, alias), supportedModels: [] }));
for (const agent of agents) {
    await mkdir(agent.configPath);
    await writeFile(path.join(agent.configPath, 'auth.json'), JSON.stringify({ fixture: agent.alias }));
}
const persistAgents = await persistedUsageAgents(db, () => agents);
const loadAgents = async (): Promise<AgentConfig[]> => {
    await persistAgents();
    const row = await db('system_configs').where({ key: 'agents' }).first('value');
    // Production loadAgents({ fresh: true }) reads an independent parsed roster.
    return JSON.parse(row.value);
};
await mock.module('../packages/core/src/db/connection.js', { namedExports: { db } });
await mock.module('../packages/core/src/config/configManager.js', { namedExports: {
    loadAgentTankSettings: async () => settings, loadAgents,
} });
let orderedProbes = 0;
await mock.module('../packages/core/src/services/agentTankBundledRunner.js', { namedExports: {
    probeBundledUsageAccount: async (agent: AgentConfig) => {
        assert.equal(agent.alias, 'ordered');
        return { name: agent.alias, lastUpdated: new Date().toISOString(), usage: {}, windows: [{ type: 'weekly', label: 'Weekly',
            used_percent: ++orderedProbes * 10, model: null, resets_in_seconds: null }] };
    },
} });
await mock.module('../packages/core/src/utils/eventPublisher.js', { namedExports: {
    getEventPublisher: () => ({ publishUsageUpdate: async () => true }),
} });
const { readAccountUsageForAlias, readAccountUsageForDisplay } = await import('../packages/core/src/services/accountUsageSources.js');
const { AccountUsageLedger } = await import('../packages/core/src/services/accountUsageLedger.js');
const ledger = new AccountUsageLedger(db);
const { changedUsageResults, withheldUsageRow } = await import('../packages/core/src/services/accountUsageReadGuard.js');
const { usageSnapshotAccountScopes, accountUsageViewRevision } = await import('../packages/core/src/services/accountUsageIdentity.js');
let onObserve = async () => {};
await mock.module('@propr/core', { namedExports: {
    changedUsageResults, withheldUsageRow, usageSnapshotAccountScopes, accountUsageViewRevision,
    getAgentTankStatuses: () => readAccountUsageForDisplay(settings, false, true),
    loadAgentTankSettings: async () => settings, observeAgentTankUsageSnapshot: () => onObserve(),
    getBundledUsageView: () => { throw Error('unexpected fallback'); }, getBundledAgentTankProbeIssue: () => undefined,
} });
const { readAgentTankUsageResponse } = await import('../packages/api/services/agentTankUsageResponse.js');

test('sidebar response withholds only the alias switched during snapshot observation', async () => {
    for (const [alias, amount] of [['alice', 67], ['bob', 25]] as const) {
        const row = await readAccountUsageForAlias(alias, { refresh: false });
        assert.ok(row);
        await ledger.refresh(row.account, async () => ({ measuredAt: Date.now(), windows: [{
            type: 'weekly', label: 'Weekly', model: null, used_percent: amount, resets_in_seconds: null,
        }] }), { force: true });
    }
    const before = await readAgentTankUsageResponse({ observe: true });
    assert.equal(before.agents?.alice.windows?.[0].used_percent, 67);
    assert.ok(before.scopeRevision);
    onObserve = async () => { await writeFile(path.join(agents[0].configPath, 'auth.json'), '{"fixture":"new-alice"}'); };
    const afterSwitch = await readAgentTankUsageResponse({ observe: true });
    assert.equal(afterSwitch.agents?.alice.accountState, 'unknown');
    assert.deepEqual(afterSwitch.agents?.alice.windows, []);
    assert.equal(afterSwitch.measuredAt?.alice, undefined);
    assert.equal(afterSwitch.scopeRevision, undefined);
    assert.equal(afterSwitch.agents?.bob.windows?.[0].used_percent, 25);
    assert.equal(afterSwitch.agents?.bob.accountState, 'fresh');
});

test('history checks the file pin after preparing the final browser revision', async t => {
    const row = await readAccountUsageForAlias('alice', { refresh: false });
    assert.ok(row);
    await ledger.refresh(row.account, async () => ({ measuredAt: Date.now(), windows: [{
        type: 'weekly', label: 'Weekly', model: null, used_percent: 36, resets_in_seconds: null,
    }] }), { force: true });
    const { recordAgentTankUsageHistory } = await import('../packages/core/src/services/agentTankUsageHistory.js');
    assert.ok(await recordAgentTankUsageHistory(await readAccountUsageForDisplay(settings, false, true), { database: db }));
    const actual = await import('../packages/core/src/services/accountUsageIdentity.js');
    let duringRevision = async () => {};
    await t.mock.module('../packages/core/src/services/accountUsageIdentity.js', { namedExports: { ...actual,
        accountUsageViewRevision: async (scopes: ReadonlyMap<string, string>) => {
            const revision = await actual.accountUsageViewRevision(scopes);
            await duringRevision();
            return revision;
        },
    } });
    await t.mock.module('../packages/core/src/services/agentTankService.js', { namedExports: { getAllStatuses: async () => ({}) } });
    const { readAgentTankUsageHistory } = await import('../packages/core/src/services/agentTankHistoryService.js');
    const query = { since: Date.now() - 3_600_000, until: Date.now() + 1000, agents: ['alice'] };
    assert.equal((await readAgentTankUsageHistory(query)).agents[0].series[0].points[0].percent, 36);
    let read = 0;
    duringRevision = async () => {
        if (++read === 2) await writeFile(path.join(agents[0].configPath, 'auth.json'), '{"fixture":"changed-in-chart"}');
    };
    const afterSwitch = await readAgentTankUsageHistory(query);
    assert.equal(read, 2);
    assert.deepEqual(afterSwitch.agents, []);
    assert.equal(afterSwitch.scopeRevision, undefined);
});


test('ordered runtime snapshots keep verified quota and fence runner reordering or replacement', async () => {
    const agent: AgentConfig = { id: 'ordered', alias: 'ordered', type: 'codex', enabled: true,
        configPath: path.join(root, 'ordered'), supportedModels: [], runtime: ['docker', 'sprites'] };
    await mkdir(agent.configPath);
    await writeFile(path.join(agent.configPath, 'auth.json'), '{"fixture":"ordered-runtime-account"}');
    const previousObserver = onObserve;
    const render = () => readAgentTankUsageResponse({ observe: true });
    agents.push(agent);
    try {
        onObserve = async () => {
            // Independent JSON deserialization: each request and final guard has its own array.
            const row = await db('system_configs').where({ key: 'agents' }).first('value');
            const stored = JSON.parse(row.value).find((item: AgentConfig) => item.id === agent.id);
            assert.notEqual(stored.runtime, agent.runtime);
            assert.deepEqual(stored.runtime, agent.runtime);
        };
        let current = await readAccountUsageForAlias(agent.alias);
        assert.equal(current?.state, 'fresh');
        assert.equal(current?.sample?.windows[0].used_percent, 10);
        assert.equal(orderedProbes, 1);
        const first = await render();
        assert.equal(first.agents?.ordered.identityUnverified, undefined);
        assert.equal(first.agents?.ordered.windows?.[0].used_percent, 10);
        assert.ok(first.measuredAt?.ordered);
        assert.ok(first.scopeRevision);
        assert.equal(orderedProbes, 1, 'a cache read does not need another provider probe');

        for (const [index, runtime] of [['sprites', 'docker'], ['sprites', 'fly-machines']].entries()) {
            const previousScope = current?.account.scope;
            onObserve = async () => { agent.runtime = runtime; await loadAgents(); };
            const changed = await render();
            assert.equal(changed.agents?.ordered.accountState, 'unknown');
            assert.deepEqual(changed.agents?.ordered.windows, []);
            assert.equal(changed.measuredAt?.ordered, undefined);
            assert.equal(changed.scopeRevision, undefined);

            onObserve = async () => {};
            const withoutRefresh = await readAccountUsageForAlias(agent.alias, { refresh: false });
            assert.notEqual(withoutRefresh?.account.scope, previousScope);
            assert.equal(withoutRefresh?.sample, undefined);
            assert.equal(orderedProbes, index + 1);
            current = await readAccountUsageForAlias(agent.alias);
            assert.equal(current?.state, 'fresh');
            assert.equal(current?.sample?.windows[0].used_percent, (index + 2) * 10);
            assert.equal(orderedProbes, index + 2);
        }
    } finally {
        agents.pop();
        onObserve = previousObserver;
    }
});
