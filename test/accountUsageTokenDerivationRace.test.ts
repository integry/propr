import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import knex from 'knex';
import { up } from './helpers/accountUsageSnapshots.js';
import type { AgentConfig } from '../packages/core/src/agents/types.js';

const root = await mkdtemp(path.join(tmpdir(), 'propr-token-derivation-'));
after(() => rm(root, { force: true, recursive: true }));
const base: AgentConfig = { id: 'alice', alias: 'claude', type: 'claude', enabled: true, configPath: root, supportedModels: [] };
const explicit = (value: string): AgentConfig => ({ ...base, envVars: { CLAUDE_CODE_OAUTH_TOKEN: value } });
let revision = 'original';
const settings = { mode: 'bundled' as const, enabled: true, url: '' };
let installed = explicit('fixture-A');
await mock.module('../packages/core/src/config/configManager.js', { namedExports: {
    loadAgents: async () => [installed], loadAgentTankSettings: async () => settings,
} });
await mock.module('../packages/core/src/config/configStore.js', { namedExports: {
    getConfigStrict: async () => revision, saveConfig: async (_key: string, value: string) => { revision = value; return true; },
} });
await mock.module('../packages/core/src/utils/eventPublisher.js', { namedExports: {
    getEventPublisher: () => ({ publishUsageUpdate: async () => true }),
} });
const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await up(db);
await (await import('../packages/core/src/db/migrations/20261017230000_create_agent_tank_usage_history.js')).up(db);
await (await import('../packages/core/src/db/migrations/20261211021000_scope_account_usage_history.js')).up(db);
after(() => db.destroy());
await mock.module('../packages/core/src/db/connection.js', { namedExports: { db } });
await mock.module('../packages/core/src/services/agentTankBundledRunner.js', { namedExports: {
    probeBundledUsageAccount: async () => ({ name: 'claude', lastUpdated: new Date().toISOString(), usage: {},
        windows: [{ type: 'weekly', label: 'Weekly', used_percent: 67, model: null }] }),
} });
let gate: ((token: string) => Promise<string>) | undefined;
await mock.module('../packages/core/src/services/accountUsageTokenDigest.js', { namedExports: {
    accountUsageTokenDigest: async (token: string) => gate ? gate(token) : `fixture-digest:${token}`,
} });
const { setBundledTransportDependencies } = await import('../packages/core/src/services/agentTankBundledTransport.js');
setBundledTransportDependencies({ dockerAvailable: () => true });
after(() => setBundledTransportDependencies());
const { noteUsageCredentialChange, usageCredentialIdentity } = await import('../packages/core/src/services/accountUsageCredentialIdentity.js');
function pauseNext(after = 0) {
    let release!: () => void, signal!: () => void;
    const entered = new Promise<void>(resolve => { signal = resolve; });
    gate = async token => {
        if (after-- > 0) return `fixture-digest:${token}`;
        gate = undefined; signal();
        await new Promise<void>(resolve => { release = resolve; });
        return `fixture-digest:${token}`;
    };
    return { entered, finish: () => release() };
}

test('a completed operator switch while a token derivation is outstanding withholds the old proof', async () => {
    const pause = pauseNext();
    const pending = usageCredentialIdentity(installed, root);
    await pause.entered;
    await noteUsageCredentialChange(installed);
    pause.finish();
    await assert.rejects(pending, /not verified/);
});

test('an out-of-band pasted settings change during derivation withholds the old proof', async () => {
    const paste = (value: string) => writeFile(path.join(root, 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: value } }));
    await paste('fixture-first');
    const pause = pauseNext();
    const pending = usageCredentialIdentity(base, root);
    await pause.entered;
    await paste('fixture-next');
    pause.finish();
    await assert.rejects(pending, /not verified/);
    assert.equal((await usageCredentialIdentity(base, root)).proof?.digest, 'fixture-digest:fixture-next');
});


test('a configured token switch during the final sidebar identity check cannot release cached former-account usage', async () => {
    const { readAccountUsageForAlias, readAccountUsageForDisplay } = await import('../packages/core/src/services/accountUsageSources.js');
    const old = await readAccountUsageForAlias(installed.alias);
    assert.equal(old?.sample?.windows[0].used_percent, 67, 'seeded via a synthetic account probe');
    const pause = pauseNext(1); // Let the first scan read the cached sample; hold the final scope check.
    const pending = readAccountUsageForDisplay(settings, false, true);
    await pause.entered;
    installed = explicit('fixture-B');
    pause.finish();
    const row = (await pending)?.claude;
    assert.equal(row?.accountState, 'unknown');
    assert.deepEqual(row.windows, []);
    assert.equal(row.lastUpdated, undefined);
});
