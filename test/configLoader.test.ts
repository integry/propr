import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const root = await mkdtemp(join(tmpdir(), 'propr-config-loader-'));
process.env.DB_FILENAME = join(root, 'propr.sqlite');
process.env.DATA_DIR = root;

const core = await import('@propr/core');
const { warnAboutRemovedEnvironmentSettings, logger } = core;
before(() => core.runMigrations());
after(async () => {
    await core.closeConnection();
    await rm(root, { recursive: true, force: true });
});

test('intake uses the persisted enabled repositories and ignores the old env list', async t => {
    process.env.GITHUB_REPOS_TO_MONITOR = 'owner/legacy';
    t.after(() => { delete process.env.GITHUB_REPOS_TO_MONITOR; });

    await core.loadReposFromConfig();
    assert.deepEqual(core.getRepos(), []);
    assert.deepEqual(await core.loadMonitoredReposRaw(), []);

    await core.saveMonitoredRepos([
        { id: 'enabled', name: 'owner/enabled', enabled: true },
        { id: 'disabled', name: 'owner/disabled', enabled: false },
    ]);
    await core.reloadConfigs();
    assert.deepEqual(core.getRepos(), await core.loadMonitoredRepos());
    assert.deepEqual(core.getRepos(), ['owner/enabled']);

    await core.saveMonitoredRepos([]);
    await core.reloadConfigs();
    assert.deepEqual(core.getRepos(), []);
});

test('the legacy allowlist bootstraps once and a saved empty list stays open', async t => {
    process.env.GITHUB_USER_WHITELIST = 'alice, renovate[bot]';
    t.after(() => { delete process.env.GITHUB_USER_WHITELIST; });
    await core.bootstrapEnvironmentSettings();
    await core.loadSettingsFromConfig();
    assert.deepEqual(core.getUserWhitelist(), ['alice', 'renovate[bot]']);
    assert.equal(core.isGithubUserWhitelisted('ALICE'), true);
    assert.equal(core.filterCommentByAuthor('someone-else').shouldFilter, true);

    await core.saveSettings({ github_user_whitelist: [] });
    process.env.GITHUB_USER_WHITELIST = 'legacy-user';
    await core.bootstrapEnvironmentSettings();
    await core.reloadConfigs();
    assert.deepEqual(core.getUserWhitelist(), []);
    assert.equal(core.isGithubUserWhitelisted('someone-else'), true);
});

test('workflow labels and follow-up keywords reload from persisted configuration', async t => {
    process.env.AI_PRIMARY_TAG = 'Ignored';
    t.after(() => { delete process.env.AI_PRIMARY_TAG; });
    await core.saveAiPrimaryTag('Work');
    await core.saveFollowupKeywords(['!work']);
    await core.reloadConfigs();
    assert.equal(core.getAiPrimaryTag(), 'Work');
    assert.deepEqual(core.getPrimaryProcessingLabels(), ['Work']);
    assert.equal(core.checkCommentTrigger('please check').isTriggered, false);
    assert.equal(core.checkCommentTrigger('!work:claude').extractedLlm, 'claude');
});

test('retired environment settings warn without including their value', t => {
    const warning = t.mock.method(logger, 'warn', () => undefined);
    warnAboutRemovedEnvironmentSettings({ GITHUB_REPOS_TO_MONITOR: 'owner/private', AI_PRIMARY_TAG: '' });
    assert.deepEqual(warning.mock.calls.map(call => call.arguments[0]), [
        { variable: 'GITHUB_REPOS_TO_MONITOR' }, { variable: 'AI_PRIMARY_TAG' },
    ]);
});

test('an explicit issue label with no configured agent fails before the fallback runs', async () => {
    await assert.rejects(core.resolveLlmLabel('claude', { requireConfiguredAgent: true }), {
        name: 'UnknownAgentAliasError',
        message: 'No agent with alias `claude` is configured; add one in Settings → Agents (or `create_agent_configuration`).',
    });
});

test('legacy environment defaults become persisted settings and respect later resets', async t => {
    process.env.AGENT_NETWORK_MODE = 'restricted';
    process.env.AGENT_NETWORK_ALLOW = 'example.com';
    process.env.AGENT_STALL_TIMEOUT_MS = '0';
    process.env.AGENT_TANK_MODE = 'external';
    process.env.AGENT_TANK_URL = 'http://127.0.0.1:5432';
    process.env.ULTRAFIX_CI_WAIT_TIMEOUT_MS = '20000';
    process.env.MAX_PROVIDER_REPLACEMENTS = '0';
    t.after(() => {
        for (const key of ['AGENT_NETWORK_MODE', 'AGENT_NETWORK_ALLOW', 'AGENT_STALL_TIMEOUT_MS', 'AGENT_TANK_MODE', 'AGENT_TANK_URL', 'ULTRAFIX_CI_WAIT_TIMEOUT_MS', 'MAX_PROVIDER_REPLACEMENTS']) delete process.env[key];
    });
    // Legacy null meant "use the environment", including for critical network settings.
    await core.saveAgentNetworkSetting('agent_network_mode', null);
    await core.bootstrapEnvironmentSettings();
    assert.equal((await core.loadInstanceNetworkPolicy()).mode, 'restricted');
    assert.deepEqual((await core.loadInstanceNetworkPolicy()).allow, ['example.com']);
    assert.equal((await core.loadAgentWatchdogSettings()).stallTimeoutMs, 0);
    assert.equal((await core.loadAgentTankSettings()).url, 'http://127.0.0.1:5432');
    assert.equal(await core.loadUltrafixCiWaitTimeoutMs(), 20000);
    assert.equal((await core.loadSettings()).max_provider_replacements, 0);

    await core.saveAgentNetworkSetting('agent_network_mode', null);
    await core.bootstrapEnvironmentSettings();
    assert.equal((await core.loadInstanceNetworkPolicy()).mode, 'open');
});

const tankKey = 'agent_tank';
const tankImportMarker = `environment_default_imported:${tankKey}`;
const tankEnvUrl = 'http://127.0.0.1:5432';
const tankSavedUrl = 'http://127.0.0.1:6789';

const tankImportCases = [
    {
        saved: { enabled: true }, imported: { enabled: true, url: tankEnvUrl }, mode: 'external', url: tankEnvUrl,
    },
    {
        saved: { enabled: false }, imported: { enabled: false, url: tankEnvUrl }, mode: 'disabled', url: tankEnvUrl,
    },
    {
        saved: { mode: 'external' }, imported: { mode: 'external', url: tankEnvUrl }, mode: 'external', url: tankEnvUrl,
    },
    {
        saved: { mode: 'external', url: '  ' }, imported: { mode: 'external', url: tankEnvUrl }, mode: 'external', url: tankEnvUrl,
    },
    {
        saved: {}, imported: { mode: 'bundled', enabled: true, url: tankEnvUrl }, mode: 'bundled', url: tankEnvUrl,
    },
    {
        saved: { url: tankSavedUrl }, imported: { url: tankSavedUrl, mode: 'bundled', enabled: true }, mode: 'bundled', url: tankSavedUrl,
    },
    {
        saved: { mode: 'disabled', enabled: true, url: tankSavedUrl },
        imported: { mode: 'disabled', enabled: true, url: tankSavedUrl }, mode: 'disabled', url: tankSavedUrl,
    },
];

test('Agent Tank bootstrap fills missing legacy fields and preserves saved settings', async t => {
    t.after(() => {
        delete process.env.AGENT_TANK_MODE;
        delete process.env.AGENT_TANK_URL;
    });
    for (const { saved, imported, mode, url } of tankImportCases) {
        await t.test(`imports defaults for ${JSON.stringify(saved)}`, async () => {
            process.env.AGENT_TANK_MODE = ' bundled ';
            process.env.AGENT_TANK_URL = ` ${tankEnvUrl} `;
            await core.db('system_configs').where({ key: tankImportMarker }).delete();
            await core.saveConfig(tankKey, saved);
            await core.bootstrapEnvironmentSettings();

            delete process.env.AGENT_TANK_MODE;
            delete process.env.AGENT_TANK_URL;
            assert.deepEqual(await core.getConfig(tankKey, null), imported);
            assert.deepEqual(await core.loadAgentTankSettings(), { mode, enabled: mode !== 'disabled', url });
        });
    }

    await core.saveConfig(tankKey, {});
    process.env.AGENT_TANK_MODE = 'external';
    process.env.AGENT_TANK_URL = tankSavedUrl;
    await core.bootstrapEnvironmentSettings();
    assert.deepEqual(await core.getConfig(tankKey, null), {});
});

test('Agent Tank bootstrap retries when writing a partial record fails', async t => {
    delete process.env.AGENT_TANK_MODE;
    process.env.AGENT_TANK_URL = tankEnvUrl;
    t.after(() => { delete process.env.AGENT_TANK_URL; });
    await core.db('system_configs').where({ key: tankImportMarker }).delete();
    await core.saveConfig(tankKey, {});

    await core.db.raw(`CREATE TRIGGER reject_tank_import BEFORE UPDATE ON system_configs
        WHEN NEW.key = 'agent_tank' BEGIN SELECT RAISE(ABORT, 'Agent Tank test write failed'); END`);
    try {
        await assert.rejects(core.bootstrapEnvironmentSettings(), /Agent Tank test write failed/);
        assert.equal(await core.getConfig(tankImportMarker, null), null);
        assert.deepEqual(await core.getConfig(tankKey, null), {});
    } finally {
        await core.db.raw('DROP TRIGGER reject_tank_import');
    }

    await core.bootstrapEnvironmentSettings();
    assert.equal(await core.getConfig(tankImportMarker, null), true);
    assert.deepEqual(await core.getConfig(tankKey, null), { url: tankEnvUrl });
});
