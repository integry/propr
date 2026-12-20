import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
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
const revisions = new Map<string, string>();
let readRevision: ((key: string) => void | Promise<void>) | undefined;
const settings = { mode: 'bundled' as const, enabled: true, url: '' };
let installed = explicit('fixture-A');
let companions: AgentConfig[] = [];
let countLoad: (() => void) | undefined;
await mock.module('../packages/core/src/services/accountUsageConfigSnapshot.js', { namedExports: {
    readUsageConfigSnapshot: async (keys: string[]) => {
        countLoad?.();
        return { agents: new Map([installed, ...companions].map(agent => [agent.id, agent])),
            revisions: new Map(keys.map(key => [key, revisions.get(key) ?? 'original'])) };
    },
} });
await mock.module('../packages/core/src/config/configManager.js', { namedExports: {
    loadAgents: async () => { countLoad?.(); return [installed, ...companions]; }, loadAgentTankSettings: async () => settings,
} });
await mock.module('../packages/core/src/config/configStore.js', { namedExports: {
    getConfigStrict: async (key: string) => { await readRevision?.(key); return revisions.get(key) ?? 'original'; },
    saveConfig: async (key: string, value: string) => { revisions.set(key, value); return true; },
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


for (const kind of ['pasted-file', 'explicit-revision', 'explicit-config'] as const) {
    test(`changing ${kind} during final verification cannot return old quota`, { timeout: 5000 }, async t => {
        const home = await mkdtemp(path.join(tmpdir(), 'propr-token-barrier-a-'));
        const siblingHome = await mkdtemp(path.join(tmpdir(), 'propr-token-barrier-b-'));
        const prior = installed;
        const aToken = `fixture-alpha-${kind}`;
        const bToken = `fixture-bravo-${kind}`;
        const paste = (value: string) => writeFile(path.join(home, 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: value } }));
        installed = { ...base, id: 'alpha', alias: 'alpha', configPath: home,
            ...(kind !== 'pasted-file' && { envVars: { CLAUDE_CODE_OAUTH_TOKEN: aToken } }) };
        companions = [{ ...explicit(bToken), id: 'bravo', alias: 'bravo', configPath: siblingHome }];
        const deferred = () => {
            let release!: () => void;
            const promise = new Promise<void>(resolve => { release = resolve; });
            return { promise, release };
        };
        const aValidated = deferred(), bStarted = deferred(), mayFinish = deferred();
        t.after(async () => {
            mayFinish.release(); gate = undefined; readRevision = undefined; countLoad = undefined;
            installed = prior; companions = [];
            await Promise.all([home, siblingHome].map(dir => rm(dir, { force: true, recursive: true })));
        });
        if (kind === 'pasted-file') await paste(aToken);
        const { readAccountUsageForAlias, readAccountUsageForDisplay } = await import('../packages/core/src/services/accountUsageSources.js');
        const { AccountUsageLedger } = await import('../packages/core/src/services/accountUsageLedger.js');
        const store = new AccountUsageLedger(db);
        const seed = async (alias: string, used: number) => {
            const row = await readAccountUsageForAlias(alias, { refresh: false });
            assert.ok(row);
            const result = await store.refresh(row.account, async () => ({ measuredAt: Date.now(), windows: [{ type: 'weekly',
                label: 'Weekly', used_percent: used, model: null, resets_in_seconds: null }] }), { force: true });
            assert.equal(result.sample?.windows[0].used_percent, used);
        };
        let aKey: string | undefined;
        readRevision = key => { aKey = key; };
        await seed('alpha', 67);
        readRevision = undefined;
        await seed('bravo', 25);
        let loads = 0;
        const derivations: string[] = [];
        let aDerived = false;
        countLoad = () => { loads++; };
        gate = async token => {
            derivations.push(token);
            // Every scan first loads aliases then confirms the configuration.
            if (loads === 3 && token === aToken) aDerived = true;
            if (kind !== 'explicit-config' && loads === 3 && token === bToken) { bStarted.release(); await mayFinish.promise; }
            return `fixture-digest:${token}`;
        };
        let afterDigest = 0;
        readRevision = async key => {
            if (!aDerived || key !== aKey) return;
            afterDigest++;
            if (kind === 'explicit-config' && afterDigest === 2) {
                // The second read is the shared verification barrier, not the
                // per-token check. Replacing agent config does not bump this revision.
                aValidated.release();
                await mayFinish.promise;
            } else if (kind !== 'explicit-config' && afterDigest === 1) aValidated.release();
        };
        const pending = readAccountUsageForDisplay(settings, false, true);
        if (kind === 'explicit-config') {
            await aValidated.promise;
            installed = { ...installed, envVars: { CLAUDE_CODE_OAUTH_TOKEN: `${aToken}-switched` } };
        } else {
            await Promise.all([aValidated.promise, bStarted.promise]);
            if (kind === 'pasted-file') await paste(`${aToken}-switched`);
            else await noteUsageCredentialChange(installed);
        }
        mayFinish.release();
        const rows = await pending;
        assert.equal(rows?.alpha.accountState, 'unknown');
        assert.equal(rows.alpha.lastUpdated, undefined);
        assert.deepEqual(rows.alpha.windows, []);
        assert.equal(rows.bravo.accountState, 'fresh');
        assert.equal(rows.bravo.windows?.[0].used_percent, 25);
        assert.deepEqual(derivations.sort(), [aToken, aToken, bToken, bToken], 'one derivation per alias per scan');
    });
}

for (const reader of ['cached display', 'ordinary display', 'single alias'] as const) {
    test(`a completed file change during the final roster read invalidates only that alias: ${reader}`, async t => {
        const first = await mkdtemp(path.join(tmpdir(), 'propr-final-scan-a-'));
        const second = await mkdtemp(path.join(tmpdir(), 'propr-final-scan-b-'));
        const previous = installed;
        const settingsFile = path.join(first, 'settings.json');
        const fixture = (name: string) => JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: name } });
        await writeFile(settingsFile, fixture('test-alpha-before'));
        installed = { ...base, id: 'alpha', alias: 'alpha', configPath: first };
        companions = [{ ...explicit('test-bravo'), id: 'bravo', alias: 'bravo', configPath: second }];
        t.after(async () => {
            countLoad = undefined; installed = previous; companions = [];
            await Promise.all([first, second].map(dir => rm(dir, { recursive: true, force: true })));
        });
        const { readAccountUsageForAlias, readAccountUsageForDisplay } = await import('../packages/core/src/services/accountUsageSources.js');
        const { AccountUsageLedger } = await import('../packages/core/src/services/accountUsageLedger.js');
        const ledger = new AccountUsageLedger(db);
        for (const [alias, amount] of [['alpha', 67], ['bravo', 25]] as const) {
            const row = await readAccountUsageForAlias(alias, { refresh: false });
            assert.ok(row);
            await ledger.refresh(row.account, async () => ({ measuredAt: Date.now(), windows: [{
                type: 'weekly', label: 'Weekly', model: null, used_percent: amount, resets_in_seconds: null,
            }] }), { force: true });
        }
        let loads = 0;
        countLoad = () => { if (++loads === 4) writeFileSync(settingsFile, fixture('test-alpha-after')); };
        if (reader === 'single alias') {
            const row = await readAccountUsageForAlias('alpha', { refresh: false });
            assert.equal(row?.state, 'unknown');
            assert.equal(row.sample, undefined);
        } else {
            const rows = await readAccountUsageForDisplay(settings, false, reader === 'cached display');
            assert.equal(rows?.alpha.accountState, 'unknown');
            assert.deepEqual(rows.alpha.windows, []);
            assert.equal(rows.bravo.accountState, 'fresh');
            assert.equal(rows.bravo.windows?.[0].used_percent, 25);
        }
        assert.equal(loads, 4, 'the switch occurred during the final roster read');
    });
}
