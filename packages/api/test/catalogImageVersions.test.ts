import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { closeConnection, type Agent, type AgentConfig } from '@propr/core';
import { bundledModelCatalog } from '@propr/shared';
import { localCatalogSample, localCatalogVersion, newlyIncompatibleModel } from '../routes/catalogImageVersions.js';
after(closeConnection);
test('minimum CLI uses the actual local execution image, never a saved pin, remote or multi-runner route', async () => {
  const agent: AgentConfig = { id: 'c', alias: 'codex-alt', type: 'codex', enabled: true, supportedModels: [], dockerImage: 'propr/agent:bundle-test-catalog', configPath: '/tmp/config', cliVersionResolved: '9.0.0', runtime: 'docker' };
  const registry = { getAgentByAlias: () => ({ config: agent }) as Agent, refresh: async () => { }, setDefaultAgentAlias: () => { } };
  const looked: string[] = []; const inspect = async (image: string) => { looked.push(image); return '0.100.0'; };
  assert.equal(await localCatalogVersion(agent, registry, inspect), '0.100.0');
  assert.equal(await localCatalogVersion({ ...agent, runtime: ['docker', 'remote-test'] }, registry, inspect), undefined);
  assert.equal(await localCatalogVersion({ ...agent, runtime: 'remote-test' }, registry, inspect), undefined);
  assert.equal(await localCatalogVersion({ ...agent, id: 'different-account' }, registry, inspect), undefined);
  assert.deepEqual(looked, [agent.dockerImage]);
  const m = bundledModelCatalog().agents.codex[0], selected = { ...agent, supportedModels: [m.id] };
  const deps = { getModel: () => m, versionFor: async () => '0.100.0' };
  assert.match((await newlyIncompatibleModel([selected], [agent], registry, deps))!, /requires codex CLI/);
  assert.equal(await newlyIncompatibleModel([selected], [selected], registry, deps), undefined);
  const promoted = { ...selected, defaultModel: m.id };
  assert.match((await newlyIncompatibleModel([promoted], [selected], registry, deps))!, /requires codex CLI/);
  assert.equal(await newlyIncompatibleModel([promoted], [promoted], registry, deps), undefined);
  assert.equal(await newlyIncompatibleModel([selected], [agent], registry, { ...deps, versionFor: async () => undefined }), undefined);
  assert.equal(await newlyIncompatibleModel([selected], [agent], registry, { ...deps, versionFor: async () => m.minAgentVersion }), undefined);
});

test('an operator image label remains available to the catalog but cannot prove a 1M review budget', async () => {
  for (const [dockerImage, expected] of [['propr/agent:latest', undefined], ['propr/runtime-agent:1234567890abcdef', '2.1.357']]) {
    const config = { enabled: true, id: 'claude', alias: 'claude', type: 'claude', runtime: 'docker', dockerImage } as AgentConfig;
    const registry = { getAgentByAlias: () => ({ config }) as Agent } as Parameters<typeof localCatalogSample>[1];
    const sample = await localCatalogSample(config, registry, async () => '2.1.357');
    assert.equal(sample?.localCatalogVersion, '2.1.357');
    assert.equal(sample?.reviewCliVersion, expected);
  }
});
