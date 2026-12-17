import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import { findRepositoryModelLabel, matchEnabledModel } from '../packages/api/mcp/pullRequestInventory.js';
import { resolveReviewAssignments } from '../src/jobs/reviewModelResolution.js';
import { routeReviewAssignments } from '../src/jobs/prReviewRunner.js';
import { SyntheticRoutingService } from '../packages/core/src/services/syntheticRoutingService.js';
import { AgentRegistry } from '../packages/core/src/agents/AgentRegistry.js';
import { resolveLlmLabel, resolveReviewModels, ReviewModelResolutionError } from '../packages/core/src/config/modelLabelResolution.js';
import { findMatchingModel, getModelShortName, getAgentTypeFromModel } from '../packages/core/src/config/modelAliases.js';
import { buildAgentModelLlmLabel, buildDynamicLlmLabel, AGENT_DEFAULTS, agentSupportsSavedModel, VIBE_MODELS } from '@propr/shared';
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
    const log = pino({ level: 'silent' });
    for (const [suffix, modelId, wanted] of [
        ['glm52', 'zai-glm-5-2', 'zai-glm-5-3'],
        ['glm53', 'zai-glm-5-3', 'zai-glm-5-3'],
        ['glm', 'zai-glm-5-4', 'zai-glm-5-4'],
        ['mistral', 'mistral-medium-3.5', 'mistral-medium-3.5'],
    ]) {
        const label = buildAgentModelLlmLabel('vibe', config.alias, {
            id: modelId, githubLabel: `llm-vibe-${suffix}`,
        }).slice(4);
        config.supportedModels = AGENT_DEFAULTS.vibe.defaultModels;
        const [assignment] = await resolveReviewModels([label]);
        const explicitLabels = [label, `vibe-${suffix}`, suffix, `${config.alias}:${modelId}`, `${config.alias}~${modelId}`];
        for (const explicit of explicitLabels) {
            assert.deepEqual(await resolveReviewAssignments([explicit], undefined, log), [
                { agentAlias: config.alias, model: wanted, label: explicit },
            ]);
        }
        assert.equal(assignment.agentAlias, config.alias);
        assert.equal(assignment.model, wanted);
        config.supportedModels = config.supportedModels.filter(id => id !== wanted);
        config.defaultModel = config.supportedModels.includes('mistral-medium-3.5') ? 'mistral-medium-3.5' : 'zai-glm-5-4';
        await assert.rejects(resolveReviewModels([label]), ReviewModelResolutionError, label);
        for (const explicit of explicitLabels) {
            await assert.rejects(resolveReviewAssignments([explicit], undefined, log), /None of the explicitly requested review models/, explicit);
        }
        assert.deepEqual(await resolveReviewAssignments([label, config.alias], undefined, log), [
            { agentAlias: config.alias, model: config.defaultModel, label: config.alias },
        ]);
        assert.equal(findMatchingModel(suffix, config), null);
        assert.equal((await resolveReviewModels([config.alias]))[0].model, config.defaultModel);
    }
});

test('persisted hashed GLM 5.2 labels pin the original Vibe account and its selected successor', async (t) => {
    const config: AgentConfig = {
        id: 'vibe-account', alias: 'mistral-research-and-editing-work-account-prod', type: 'vibe', enabled: true,
        dockerImage: 'propr/agent:latest', configPath: '/srv/vibe',
        supportedModels: ['zai-glm-5-3', 'zai-glm-5-4'], defaultModel: 'zai-glm-5-4',
    };
    const fallback = { config: { ...config, id: 'other', alias: 'other' } };
    const agents = [fallback, { config }];
    const registry = AgentRegistry.getInstance();
    t.mock.method(registry, 'ensureInitialized', async () => {});
    t.mock.method(registry, 'getAllAgents', () => agents.filter(a => a.config.enabled));
    t.mock.method(registry, 'getAllConfigs', async () => agents.map(a => a.config));
    t.mock.method(registry, 'getDefaultAgent', () => fallback);
    t.mock.method(registry, 'getAgentByAlias', (alias: string) => agents.find(agent => agent.config.alias === alias));
    const retired = { id: 'zai-glm-5-2', githubLabel: 'llm-vibe-glm52' };
    const label = buildAgentModelLlmLabel('vibe', config.alias, retired).slice(4);
    assert.equal(label, 'mistral-research-and-editing-work-ac~za-vtedgx');
    const log = pino({ level: 'silent' });
    const expected = { agentAlias: config.alias, model: 'zai-glm-5-3' };
    assert.deepEqual(await resolveLlmLabel(label), expected);
    assert.deepEqual(await resolveReviewAssignments([label], undefined, log), [{ ...expected, label }]);

    const reject = async (token: string) => {
        await assert.rejects(resolveLlmLabel(token), ReviewModelResolutionError);
        await assert.rejects(resolveReviewModels([token]), ReviewModelResolutionError);
        await assert.rejects(resolveReviewAssignments([token], undefined, log), /None of the explicitly requested review models/);
    };
    const short = { ...config, id: 'short', alias: label.split('~')[0] };
    assert.equal(buildAgentModelLlmLabel('vibe', short.alias, retired), `llm-${short.alias}-glm52`);
    agents.unshift({ config: short });
    for (const type of ['vibe', 'codex'] as const) {
        short.type = type;
        short.supportedModels = type === 'vibe' ? ['zai-glm-5-3'] : ['gpt-5.5'];
        for (const token of [label, label.toUpperCase()]) {
            assert.deepEqual(await resolveLlmLabel(token), expected);
            assert.deepEqual(await resolveReviewAssignments([token], undefined, log), [{ ...expected, label: token }]);
        }
    }
    await reject(label.replace('~za-', '~xx-'));
    config.enabled = false;
    await reject(label.toUpperCase());
    config.enabled = true;
    config.supportedModels = ['zai-glm-5-4'];
    await reject(label);
    config.supportedModels = ['zai-glm-5-3'];
    const staging = { ...config, id: 'staging', alias: config.alias.replace('prod', 'staging') };
    assert.equal(buildAgentModelLlmLabel('vibe', staging.alias, retired), `llm-${label}`);
    agents.push({ config: staging });
    await reject(label);
    staging.enabled = false;
    await reject(label);
    staging.enabled = true;
    staging.supportedModels = ['zai-glm-5-4'];
    await reject(label);
    agents.splice(2);
    await reject(label);
    await reject(label.toUpperCase());

    // The same model ID on another provider is not a Vibe migration.
    const other = { ...config, id: 'custom', type: 'opencode' as const, alias: 'custom-provider-with-a-long-account-name-for-testing', supportedModels: [retired.id] };
    agents.push({ config: other });
    const dynamic = buildAgentModelLlmLabel(other.type, other.alias, { ...retired, githubLabel: `llm-opencode~${retired.id}` }).slice(4);
    assert.match(dynamic, /~.+-vtedgx$/);
    assert.deepEqual(await resolveLlmLabel(dynamic), { agentAlias: other.alias, model: retired.id });

    const compatible = { ...other, id: 'foreign-collision', type: 'claude' as const, alias: staging.alias };
    assert.equal(buildDynamicLlmLabel(compatible.alias, retired.id), `llm-${label}`);
    agents.push({ config: compatible });
    const foreignChoice = { agentAlias: compatible.alias, model: retired.id };
    assert.deepEqual(await resolveReviewAssignments([label], undefined, log), [{ ...foreignChoice, label }]);
    agents.push({ config });
    await reject(label);
    compatible.enabled = false;
    await reject(label);
});

test('hashed catalog labels route to the account that generated them, not an exact short-alias neighbor', async (t) => {
    const owner: AgentConfig = {
        id: 'vibe-account', alias: 'mistral-research-and-editing-work-account-prod', type: 'vibe', enabled: true,
        dockerImage: 'propr/agent:latest', configPath: '/srv/vibe',
        supportedModels: AGENT_DEFAULTS.vibe.defaultModels, defaultModel: 'mistral-medium-3.5',
    };
    const catalog = VIBE_MODELS.filter(model => owner.supportedModels.includes(model.id));
    const labelFor = (account: AgentConfig, model: typeof catalog[number]) =>
        buildAgentModelLlmLabel(account.type, account.alias, model).slice(4);
    const short = { ...owner, id: 'short', alias: '' };
    const ambiguous = { ...owner, id: 'second', alias: owner.alias.replace('prod', 'staging'), enabled: false };
    const configs = [short, owner];
    const registry = AgentRegistry.getInstance();
    const available = () => configs.filter(config => config.enabled).map(config => ({ config }));
    t.mock.method(registry, 'ensureInitialized', async () => {});
    t.mock.method(registry, 'getAllAgents', available);
    t.mock.method(registry, 'getAllConfigs', async () => configs);
    t.mock.method(registry, 'getDefaultAgent', () => ({ config: short }));
    t.mock.method(registry, 'getAgentByAlias', (alias: string) => available().find(agent => agent.config.alias === alias));
    const router = new SyntheticRoutingService({
        getDirectAgent: alias => registry.getAgentByAlias(alias),
        loadSyntheticConfigs: async () => [],
        aliasCapacity: async () => true,
    });
    t.mock.method(registry, 'beginRoutingSession', (options: Parameters<AgentRegistry['beginRoutingSession']>[0]) => router.begin(options));
    const log = pino({ level: 'silent' });
    const check = async (label: string, agentAlias: string, model: string) => {
        assert.deepEqual(await resolveLlmLabel(label), { agentAlias, model });
        const worker = await resolveReviewAssignments([label], undefined, log);
        assert.deepEqual(worker, [{ agentAlias, model, label }]);
        const [physical] = await routeReviewAssignments(registry, worker, 1, log);
        if (physical.status !== 'routed') assert.fail(`Expected a routed assignment for ${label}`);
        assert.equal(physical.assignment.physicalAgentAlias, agentAlias);
        assert.equal(physical.assignment.physicalModel, model);
    };
    const reject = async (label: string) => {
        await assert.rejects(resolveLlmLabel(label), ReviewModelResolutionError);
        await assert.rejects(resolveReviewModels([label]), ReviewModelResolutionError);
        await assert.rejects(resolveReviewAssignments([label], undefined, log), /None of the explicitly requested review models/);
    };

    for (const model of catalog) {
        const label = labelFor(owner, model);
        assert.match(label, /~.+-[a-z0-9]+$/);
        short.alias = label.split('~')[0];
        assert.notEqual(label, labelFor(short, model));
        assert.equal(label, labelFor(ambiguous, model));
        await check(label, owner.alias, model.id);
        await check(label.toUpperCase(), owner.alias, model.id);
        await check(labelFor(short, model), short.alias, model.id);
        owner.enabled = false;
        await reject(label);
        owner.enabled = true;
        owner.supportedModels = owner.supportedModels.filter(id => id !== model.id);
        await reject(label);
        owner.supportedModels = AGENT_DEFAULTS.vibe.defaultModels;
        configs.push(ambiguous);
        await reject(label);
        ambiguous.enabled = true;
        await reject(label);
        ambiguous.enabled = false;
        configs.splice(1);
        await reject(label);
        const choice = { agentAlias: short.alias, model: model.id };
        assert.equal(await matchEnabledModel(`llm-${label}`, [choice]), null);
        const valid = `llm-${labelFor(short, model)}`;
        assert.equal(await findRepositoryModelLabel([`llm-${label}`, valid], choice), valid);
        configs.push(owner);
    }
});
