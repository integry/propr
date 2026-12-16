import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentRegistry } from '../packages/core/src/agents/AgentRegistry.js';
import { resolveLlmLabel, resolveReviewModels, ReviewModelResolutionError } from '../packages/core/src/config/modelLabelResolution.js';
import { findMatchingModel, getModelShortName, getAgentTypeFromModel } from '../packages/core/src/config/modelAliases.js';
import { buildAgentModelLlmLabel, AGENT_DEFAULTS, agentSupportsSavedModel } from '@propr/shared';
import { closeConnection } from '../packages/core/src/db/connection.js';
import type { AgentConfig } from '../packages/core/src/config/configManagerAgents.js';

after(closeConnection);

test('GLM labels and aliases resolve to the configured Vibe account', async (t) => {
    const config: AgentConfig = {
        id: 'vibe-account', alias: 'mistral-work', type: 'vibe', enabled: true,
        dockerImage: 'propr/agent:latest', configPath: '/srv/vibe',
        supportedModels: AGENT_DEFAULTS.vibe.defaultModels, defaultModel: 'mistral-medium-3.5',
    };
    const registry = AgentRegistry.getInstance();
    t.mock.method(registry, 'ensureInitialized', async () => {});
    t.mock.method(registry, 'getAllAgents', () => [{ config }]);
    for (const [minor, alias] of [['4', 'glm'], ['3', 'glm53'], ['3', 'glm52']]) {
        const id = `zai-glm-5-${minor}`;
        assert.equal(getAgentTypeFromModel(id), 'vibe');
        assert.equal(getModelShortName(id), `GLM 5.${minor}`);
        assert.equal(findMatchingModel(alias, config, true), id);
        for (const label of [alias, `vibe-${alias}`, `mistral-work-${alias}`]) {
            const selected = await resolveLlmLabel(label);
            assert.equal(selected.agentAlias, config.alias);
            assert.equal(selected.model, id);
        }
    }
    assert.equal(getModelShortName('zai-glm-5-2'), 'GLM 5.3');
    assert.ok(agentSupportsSavedModel(config, 'zai-glm-5-2'));
    assert.equal(findMatchingModel('glm52', { ...config, supportedModels: ['zai-glm-5-4'] }), null);
    for (const saved of ['zai-glm-5-2', 'mistral-work:zai-glm-5-2', 'mistral-work~zai-glm-5-2']) {
        assert.equal((await resolveLlmLabel(saved)).model, 'zai-glm-5-3');
    }
    assert.equal((await resolveLlmLabel('vibe-mistral')).model, 'mistral-medium-3.5');
});

test('account-prefixed Vibe reviews never substitute a different selected model', async (t) => {
    const config: AgentConfig = {
        id: 'vibe-account', alias: 'mistral-work', type: 'vibe', enabled: true,
        dockerImage: 'propr/agent:latest', configPath: '/srv/vibe',
        supportedModels: [], defaultModel: 'mistral-medium-3.5',
    };
    const registry = AgentRegistry.getInstance();
    t.mock.method(registry, 'ensureInitialized', async () => {});
    t.mock.method(registry, 'getAllAgents', () => [{ config }]);
    t.mock.method(registry, 'getAgentByAlias', (alias: string) => alias === config.alias ? { config } : undefined);
    for (const [suffix, minor, target] of [['glm52', '2', '3'], ['glm53', '3', '3'], ['glm', '4', '4']]) {
        const label = buildAgentModelLlmLabel('vibe', config.alias, {
            id: `zai-glm-5-${minor}`, githubLabel: `llm-vibe-${suffix}`,
        }).slice(4);
        const wanted = `zai-glm-5-${target}`;
        config.supportedModels = AGENT_DEFAULTS.vibe.defaultModels;
        const [assignment] = await resolveReviewModels([label]);
        assert.equal(assignment.agentAlias, config.alias);
        assert.equal(assignment.model, wanted);
        config.supportedModels = config.supportedModels.filter(id => id !== wanted);
        await assert.rejects(resolveReviewModels([label]), ReviewModelResolutionError, label);
        assert.equal(findMatchingModel(suffix, config), null);
        assert.equal((await resolveReviewModels([config.alias]))[0].model, config.defaultModel);
    }
});
