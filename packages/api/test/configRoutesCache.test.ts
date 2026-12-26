import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Request, Response } from 'express';
import type { AgentConfig } from '@propr/core';

process.env.NODE_ENV = 'test';
process.env.PROPR_DEMO_MODE = 'true';

const core = await import('@propr/core');
const { createConfigRoutes } = await import('../routes/configRoutes.js');
const { configRevision } = await import('../routes/configRevision.js');
const { loadAgentCliVersionStates } = await import('../routes/configRoutesAgentsCliVersions.js');
const { createAgentRoutes } = await import('../routes/agentRoutes.js');

before(async () => {
    await core.runMigrations();
    core.enableConfigReadCache();
});
after(() => core.closeConnection());

let beforeLockAcquired: (() => Promise<void>) | undefined;

const redisClient = {
    set: async () => {
        const callback = beforeLockAcquired;
        beforeLockAcquired = undefined;
        await callback?.();
        return 'OK';
    },
    eval: async () => 1,
    publish: async () => 1,
    lPush: async () => 1,
    lTrim: async () => 'OK',
} as never;
const routes = createConfigRoutes({ redisClient });

async function post(handler: (req: Request, res: Response) => Promise<void>, body: Record<string, unknown>) {
    const response = {
        statusCode: 200,
        headers: {} as Record<string, string>,
        body: {} as Record<string, unknown>,
        setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value; return this; },
        status(code: number) { this.statusCode = code; return this; },
        json(value: Record<string, unknown>) { this.body = value; },
    };
    await handler({ body } as Request, response as unknown as Response);
    return response;
}

// Simulate a commit by another API process whose notification has yet to reach this cache.
async function updateFromAnotherProcess(key: string, value: unknown): Promise<void> {
    await core.db('system_configs').where({ key }).update({ value: JSON.stringify(value) });
}

test('a transactional config write invalidates only its cached key after commit', async () => {
    const key = 'config_cache_commit_test';
    const unrelatedKey = 'config_cache_unrelated_test';
    await core.saveConfig(key, 'original');
    await core.saveConfig(unrelatedKey, 'cached');
    assert.equal(await core.getConfig(key, ''), 'original');
    assert.equal(await core.getConfig(unrelatedKey, ''), 'cached');
    await updateFromAnotherProcess(unrelatedKey, 'persisted');

    await core.db.transaction(async trx => {
        await core.saveConfig(key, 'committed', trx);
        assert.equal(await core.getConfig(key, ''), 'original');
    });

    assert.equal(await core.getConfig(key, ''), 'committed');
    assert.equal(await core.getConfig(unrelatedKey, ''), 'cached');
});

test('a config write in a released savepoint waits for the outer commit', async () => {
    const key = 'config_cache_savepoint_test';
    await core.saveConfig(key, 'original');
    assert.equal(await core.getConfig(key, ''), 'original');

    await core.db.transaction(async outer => {
        await outer.savepoint(async inner => {
            await core.saveConfig(key, 'committed', inner);
        });
        assert.equal(await core.getConfig(key, ''), 'original');
    });

    assert.equal(await core.getConfig(key, ''), 'committed');
});

test('rolling back a transactional config write leaves the cached key intact', async () => {
    const key = 'config_cache_rollback_test';
    await core.saveConfig(key, 'cached');
    assert.equal(await core.getConfig(key, ''), 'cached');
    await updateFromAnotherProcess(key, 'persisted');

    const trx = await core.db.transaction();
    try {
        await core.saveConfig(key, 'discarded', trx);
    } finally {
        await trx.rollback();
    }

    assert.equal(await core.getConfig(key, '', { fresh: true }), 'persisted');
    assert.equal(await core.getConfig(key, ''), 'cached');
});

test('repository writes check the persisted revision and preserve persisted options', async () => {
    const repo = { id: 'one', name: 'acme/one', enabled: true };
    const original = [{ ...repo, prTitleStatus: true }];
    const latest = [{ ...repo, prTitleStatus: false }];
    await core.saveMonitoredRepos(original);
    assert.deepEqual(await core.loadMonitoredReposRaw(), original);
    beforeLockAcquired = () => updateFromAnotherProcess('repos_to_monitor', latest);

    const change = { ...repo, alias: 'Renamed' };
    const stale = await post(routes.postRepos, { repos_to_monitor: [change], expectedRevision: configRevision(original) });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.body.code, 'STALE_REVISION');
    assert.deepEqual(await core.loadMonitoredReposStrict(), latest);
    assert.deepEqual(await core.loadMonitoredReposRaw(), original);

    const saved = await post(routes.postRepos, { repos_to_monitor: [change] });
    assert.equal(saved.statusCode, 200);
    const [persisted] = await core.loadMonitoredReposStrict();
    assert.equal(persisted.alias, 'Renamed');
    assert.equal(persisted.prTitleStatus, false);
});

test('repository writes return the persisted revision so the next save stays current', async () => {
    const first = { id: 'one', name: 'acme/one', enabled: true };
    await core.saveMonitoredRepos([first]);
    const saved = await post(routes.postRepos, {
        repos_to_monitor: [first, { id: 'two', name: 'acme/two', enabled: true, alias: '' }]
    });
    assert.equal(saved.statusCode, 200);
    const persisted = await core.loadMonitoredReposRaw({ fresh: true });
    const loaded = await post(routes.getRepos, {});
    assert.equal(loaded.headers['access-control-expose-headers'], 'X-ProPR-Config-Revision');
    assert.equal(saved.headers['access-control-expose-headers'], 'X-ProPR-Config-Revision');
    const revision = saved.headers['x-propr-config-revision'];
    assert.equal(loaded.headers['x-propr-config-revision'], revision);
    assert.equal(typeof revision, 'string');
    assert.equal(revision, configRevision(persisted));

    const next = await post(routes.postRepos, {
        repos_to_monitor: [...persisted, { id: 'three', name: 'acme/three', enabled: true }],
        expectedRevision: revision
    });
    assert.equal(next.statusCode, 200, JSON.stringify(next.body));
    const latest = await core.loadMonitoredReposRaw({ fresh: true });
    assert.deepEqual(latest.map(repo => repo.name), ['acme/one', 'acme/two', 'acme/three']);
    assert.equal(next.headers['x-propr-config-revision'], configRevision(latest));
});

test('settings writes check the normalized persisted whitelist under the lock and merge into the latest settings', async () => {
    const original = { github_user_whitelist: ['alice'], worker_concurrency: 2 };
    const latest = { github_user_whitelist: [' bob ', ''], worker_concurrency: 5 };
    await core.saveConfig('settings', original);
    assert.deepEqual(await core.loadSettings(), original);
    beforeLockAcquired = () => updateFromAnotherProcess('settings', latest);

    const settings = { github_user_whitelist: ['carol'] };
    const stale = await post(routes.postSettings, { settings, expectedRevision: configRevision(original.github_user_whitelist) });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.body.code, 'STALE_REVISION');
    assert.deepEqual(await core.loadSettings({ fresh: true }), latest);
    assert.deepEqual(await core.loadSettings(), original);

    const saved = await post(routes.postSettings, { settings, expectedRevision: configRevision(['bob']) });
    assert.equal(saved.statusCode, 200);
    assert.deepEqual(await core.loadSettings({ fresh: true }), { ...latest, ...settings });
});

test('settings side effects read committed general and specialized settings from the cache loaders', async () => {
    const original = { worker_concurrency: 2 };
    const updated = { worker_concurrency: 5 };
    await core.saveConfig('settings', original);
    await core.saveConfig('usage_tips_enabled', false);
    assert.deepEqual(await core.loadSettings(), original);
    assert.equal(await core.getConfig('usage_tips_enabled', true), false);

    let settingsDuringApply: Awaited<ReturnType<typeof core.loadSettings>> | undefined;
    let usageTipsDuringApply: boolean | undefined;
    const settingsRoutes = createConfigRoutes({
        redisClient,
        configStore: {
            handleSettingsSaveSideEffects: async () => {
                settingsDuringApply = await core.loadSettings();
                usageTipsDuringApply = await core.getConfig('usage_tips_enabled', false);
            },
        },
    });
    const saved = await post(settingsRoutes.postSettings, { settings: { ...updated, usage_tips_enabled: true } });
    assert.equal(saved.statusCode, 200, JSON.stringify(saved.body));
    assert.deepEqual(settingsDuringApply, updated);
    assert.equal(usageTipsDuringApply, true);
});

test('synthetic agent writes reject a stale revision even before cache invalidation', async t => {
    t.after(() => core.saveConfig('synthetic_agents', []));
    const latest = [{
        id: '3a692ad9-3d3f-4f4f-9f2f-2a56b6d355f9', alias: 'pool', enabled: false, defaultModel: 'balanced',
        models: [{ id: 'balanced', displayName: 'Balanced', enabled: true, strategy: 'round_robin', members: [{
            id: '12da1bdf-8ae4-46da-a2f4-4d4cb858efdc', directAgentAlias: 'codex', model: 'gpt-5.5', enabled: true, priority: 1,
        }] }],
    }];
    await core.saveConfig('synthetic_agents', []);
    assert.deepEqual(await core.loadSyntheticAgents(), []);
    await updateFromAnotherProcess('synthetic_agents', latest);
    const stored = await core.loadSyntheticAgents(core.db);
    assert.equal(stored.length, 1);

    const stale = await post(routes.postSyntheticAgents, { synthetic_agents: [], expectedRevision: configRevision([]) });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.body.code, 'STALE_REVISION');
    assert.deepEqual(await core.loadSyntheticAgents(core.db), stored);
});

test('an Agent Tank mode change preserves the current external URL', async () => {
    await core.saveAgentTankSettings({ mode: 'external', url: 'http://old:3456' });
    assert.equal((await core.loadAgentTankSettings()).url, 'http://old:3456');
    await updateFromAnotherProcess('agent_tank', { mode: 'external', url: 'http://current:3456' });
    const saved = await post(routes.postAgentTankSettings, { mode: 'bundled' });
    assert.equal(saved.statusCode, 200);
    assert.equal((await core.loadAgentTankSettings()).url, 'http://current:3456');
});

test('direct agent writes reject a stale revision', async () => {
    const latest = [{ id: 'new-agent', alias: 'codex', type: 'codex', enabled: false, dockerImage: '', configPath: '', supportedModels: [] }];
    await core.saveConfig('agents', []);
    assert.deepEqual(await core.loadAgents(), []);
    await updateFromAnotherProcess('agents', latest);

    const stale = await post(routes.postAgents, { agents: [], expectedRevision: configRevision([]) });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.body.code, 'STALE_REVISION');
    assert.deepEqual(await core.loadAgents({ fresh: true }), latest);
});

function piAgent(overrides: Partial<AgentConfig> = {}): AgentConfig {
    const agent: AgentConfig = {
        id: 'pi-1', alias: 'pi-old', type: 'pi', enabled: true, dockerImage: '', configPath: '~/.pi/agent',
        supportedModels: [], cliVersionType: 'default', cliVersionResolved: core.AGENT_DEFAULT_VERSIONS.pi,
        ...overrides,
    };
    agent.dockerImage = core.generateAgentBundleImageTag(core.getAgentCliVersionMatrix([agent]), core.computeContentHash());
    return agent;
}

test('saving an explicit Opus 5.5 default survives the next startup migration', async t => {
    const previous = 'claude-opus-5-5';
    const successor = 'claude-opus-5-6';
    const agent: AgentConfig = {
        id: 'claude-1', alias: 'claude', type: 'claude', enabled: false,
        dockerImage: 'propr/agent:latest', configPath: '~/.claude',
        supportedModels: [previous], defaultModel: previous, offeredCatalogModels: [previous],
    };
    await core.saveAgents([agent]);
    assert.equal(await core.migrateAgentConfigs(), true);
    const [offered] = await core.loadAgents({ fresh: true });
    assert.equal(offered.defaultModel, successor);
    assert.ok(offered.offeredCatalogModels?.includes(successor));
    t.mock.method(core.AgentRegistry.getInstance() as unknown as { ensureUnifiedAgentImage(): Promise<string> },
        'ensureUnifiedAgentImage', async () => offered.dockerImage);
    const saved = await post(routes.postAgents, { agents: [{ ...offered, defaultModel: previous }] });
    assert.equal(saved.statusCode, 200, JSON.stringify(saved.body));
    await core.migrateAgentConfigs();
    const [reloaded] = await core.loadAgents({ fresh: true });
    assert.equal(reloaded.defaultModel, previous);
    assert.ok(reloaded.supportedModels.includes(successor));
    assert.ok(reloaded.offeredCatalogModels?.includes(successor));
});

test('saving agents refreshes the live registry immediately with the read cache primed', async t => {
    const original = piAgent();
    const updated = { ...original, alias: 'pi-new' };
    const registry = core.AgentRegistry.getInstance();
    t.mock.method(registry as unknown as { ensureUnifiedAgentImage(): Promise<string> },
        'ensureUnifiedAgentImage', async () => original.dockerImage);
    await core.saveAgents([original]);
    await core.saveConfig('settings', { default_agent_alias: original.alias });
    await registry.refresh();
    assert.equal(registry.getAgentById(original.id)?.config.alias, original.alias);
    assert.deepEqual(await core.loadAgents(), [original]);
    assert.equal((await core.loadSettings()).default_agent_alias, original.alias);

    const saved = await post(routes.postAgents, { agents: [updated] });
    assert.equal(saved.statusCode, 200, JSON.stringify(saved.body));
    assert.equal(registry.getAgentById(original.id)?.config.alias, updated.alias);
    assert.equal(registry.getDefaultAgent()?.config.alias, updated.alias);
});

test('saving agents waits for a refresh that started before the commit, then reads the new config', async t => {
    const original = piAgent();
    const updated = { ...original, alias: 'pi-new' };
    const registry = core.AgentRegistry.getInstance();
    await core.saveAgents([original]);
    await core.saveConfig('settings', { default_agent_alias: original.alias });
    const oldConfigRead = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    t.mock.method(registry as unknown as { ensureUnifiedAgentImage(): Promise<string> },
        'ensureUnifiedAgentImage', async () => {
            oldConfigRead.resolve();
            await releaseRefresh.promise;
            return original.dockerImage;
        });
    const olderRefresh = registry.refresh();
    await oldConfigRead.promise;

    const saveRefreshRequested = Promise.withResolvers<void>();
    const refresh = registry.refresh.bind(registry);
    t.mock.method(registry, 'refresh', (options?: Parameters<typeof refresh>[0]) => {
        saveRefreshRequested.resolve();
        return refresh(options);
    });
    const saving = post(routes.postAgents, { agents: [updated] });
    try {
        await Promise.race([saveRefreshRequested.promise, saving]);
        assert.equal((await core.loadAgents({ fresh: true }))[0].alias, updated.alias);
    } finally {
        releaseRefresh.resolve();
        await olderRefresh;
    }

    const saved = await saving;
    assert.equal(saved.statusCode, 200, JSON.stringify(saved.body));
    assert.equal(registry.getDefaultAgent()?.config.alias, updated.alias);
});

test('rolling back an agent save refreshes the restored agents and settings', async t => {
    const original = piAgent();
    const updated = { ...original, alias: 'pi-new' };
    const registry = core.AgentRegistry.getInstance();
    t.mock.method(registry as unknown as { ensureUnifiedAgentImage(): Promise<string> },
        'ensureUnifiedAgentImage', async () => original.dockerImage);
    await core.saveAgents([original]);
    const originalSettings = { default_agent_alias: original.alias };
    await core.saveConfig('settings', originalSettings);

    const refresh = registry.refresh.bind(registry);
    const defaultsDuringRefresh: Array<string | null> = [];
    let agentAliasBeforeRollback: string | undefined;
    let defaultAliasBeforeRollback: string | undefined;
    t.mock.method(registry, 'refresh', async (options?: Parameters<typeof refresh>[0]) => {
        await refresh(options);
        defaultsDuringRefresh.push(registry.getDefaultAgentAlias());
        if (defaultsDuringRefresh.length === 1) {
            // A concurrent read can cache the first commit before the rollback commits.
            agentAliasBeforeRollback = (await core.loadAgents())[0]?.alias;
            defaultAliasBeforeRollback = (await core.loadSettings()).default_agent_alias;
            throw new Error('Simulated live apply failure');
        }
    });

    const saved = await post(routes.postAgents, { agents: [updated] });
    assert.equal(saved.statusCode, 500);
    assert.equal(saved.body.error, 'Failed to apply agent configuration to the live registry');
    assert.deepEqual(defaultsDuringRefresh, [updated.alias, original.alias]);
    assert.equal(agentAliasBeforeRollback, updated.alias);
    assert.equal(defaultAliasBeforeRollback, updated.alias);
    assert.equal(registry.getAgentById(original.id)?.config.alias, original.alias);
    assert.deepEqual(await core.loadAgents(), [original]);
    assert.deepEqual(await core.loadSettings(), originalSettings);
});

test('CLI version inspection initializes the registry from committed configuration before notification', async t => {
    const original = piAgent();
    const updated = piAgent({ cliVersionType: 'specific', cliVersion: '1.0.0', cliVersionResolved: '1.0.0' });
    await core.saveAgents([original]);
    assert.deepEqual(await core.loadAgents(), [original]);
    await updateFromAnotherProcess('agents', [updated]);
    const registry = core.AgentRegistry.getInstance();
    t.mock.method(registry, 'isInitialized', () => false);
    t.mock.method(registry as unknown as { ensureUnifiedAgentImage(): Promise<string> },
        'ensureUnifiedAgentImage', async () => updated.dockerImage);

    const states = await loadAgentCliVersionStates(registry, [updated], true);
    assert.equal(states[0]?.effectiveVersion, updated.cliVersionResolved);
});

test('chat fallback uses the committed enabled state when the registry has no agent', async t => {
    const original = piAgent();
    const disabled = piAgent({ enabled: false });
    await core.saveAgents([original]);
    await core.loadAgents();
    await updateFromAnotherProcess('agents', [disabled]);
    const registry = core.AgentRegistry.getInstance();
    t.mock.method(registry, 'ensureInitialized', async () => {});
    await registry.refresh();
    assert.equal((await core.loadAgents())[0].enabled, true);
    const createAgent = t.mock.method(registry, 'createAgentFromConfig', () => {
        throw new Error('A disabled agent must not be instantiated');
    });
    const { router } = createAgentRoutes();
    const chat = router.stack.find(layer => layer.route?.path === '/chat').route.stack[0].handle;

    const response = await post(chat, { queries: [{ agentId: original.id }], prompt: 'Hello' });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body.results, [{ agentId: original.id, model: 'default', error: 'Agent not found', durationMs: 0 }]);
    assert.equal(createAgent.mock.callCount(), 0);
});

test('summarization updates use current agent and prompt settings', async () => {
    const original = { enabled: true, agent_alias: 'codex', fallback_agent_alias: '', custom_prompt: 'old' };
    await core.saveSummarizationSettings(original);
    assert.deepEqual(await core.loadSummarizationSettings(), original);
    await updateFromAnotherProcess('summarization', { ...original, custom_prompt: 'current' });

    await core.saveConfig('agents', []);
    assert.deepEqual(await core.loadAgents(), []);
    await updateFromAnotherProcess('agents', [{ id: 'codex', alias: 'codex', type: 'codex', enabled: true }]);

    const saved = await post(routes.postSummarizationSettings, original);
    assert.equal(saved.statusCode, 200);
    assert.equal(saved.body.promptChanged, true);
    assert.equal(saved.body.reindexScheduled, true);
});

test('the core settings merge and agent migration bypass a stale cache', async () => {
    await core.saveConfig('settings', { worker_concurrency: 2 });
    assert.equal((await core.loadSettings()).worker_concurrency, 2);
    await updateFromAnotherProcess('settings', { worker_concurrency: 5 });
    await core.saveSettings({ github_user_whitelist: ['alice'] });
    assert.equal((await core.loadSettings()).worker_concurrency, 5);

    await core.saveConfig('agents', []);
    assert.deepEqual(await core.loadAgents(), []);
    await updateFromAnotherProcess('agents', [{ id: 'codex', alias: 'codex', type: 'codex', enabled: false, dockerImage: '', configPath: '', supportedModels: [] }]);
    assert.equal(await core.migrateAgentConfigs(), true);
    assert.ok((await core.loadAgents())[0].dockerImage);
});
