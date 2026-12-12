import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { AGENT_DEFAULTS } from '@propr/shared';

const directory = mkdtempSync(path.join(tmpdir(), 'propr-model-selection-'));
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = directory;
process.env.DB_FILENAME = path.join(directory, 'propr.sqlite');
const { closeConnection, runMigrations } = await import('../packages/core/src/db/connection.js');
const { loadAgents, saveAgents } = await import('../packages/core/src/config/configManagerAgents.js');
const { AgentRegistry } = await import('../packages/core/src/agents/AgentRegistry.js');

after(async () => {
    await closeConnection();
    rmSync(directory, { recursive: true, force: true });
});

test('saved model removals survive a live registry refresh and a second load', async () => {
    await runMigrations();
    const registry = AgentRegistry.getInstance();
    const catalog = AGENT_DEFAULTS.codex.defaultModels;
    // Disabled means this config refresh does not need a Docker daemon.
    await saveAgents([{ id: 'my-account', alias: 'my-account', enabled: false, type: 'codex',
        dockerImage: 'propr/agent:latest', configPath: '/tmp/test-codex', supportedModels: [...catalog] }]);
    await registry.refresh();
    const [existing] = await loadAgents({ fresh: true });
    assert.deepEqual(existing.offeredCatalogModels, catalog);
    for (const selection of [catalog.slice(1), []]) {
        await saveAgents([{ ...existing, supportedModels: selection }]);
        await registry.refresh({ afterConfigWrite: true });
        await registry.refresh();
        const [saved] = await loadAgents({ fresh: true });
        assert.deepEqual(saved.supportedModels, selection);
        assert.equal(saved.defaultModel, selection[0]);
    }
});
