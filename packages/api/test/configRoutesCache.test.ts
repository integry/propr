import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Request, Response } from 'express';

process.env.NODE_ENV = 'test';
process.env.PROPR_DEMO_MODE = 'true';

const core = await import('@propr/core');
const { createConfigRoutes } = await import('../routes/configRoutes.js');
const { configRevision } = await import('../routes/configRevision.js');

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
        body: {} as Record<string, unknown>,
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

test('synthetic agent writes reject a stale revision even before cache invalidation', async () => {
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
