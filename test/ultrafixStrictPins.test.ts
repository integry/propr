import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { assertIndependentModels, resolveLoopPins, requirePhysicalPin, requirePinnedReviewRoute, validateStrictStep } from '../src/jobs/ultrafixPins.js';
import { buildUpdatedExecutionConfig } from '../packages/api/routes/plannerExecutionSettings.js';
import { resolveImplementationPrUltrafixTrigger } from '../src/jobs/implementationPrUltrafix.js';
import { resolveEpicPRUltrafixSettings } from '../packages/core/src/services/epicPRUltrafix.js';
import { ultrafixCommandLine } from '../packages/api/mcp/ultrafix.js';
import { buildUltrafixHistoryMeta } from '../src/jobs/ultrafixContinuationMeta.js';
import { ultrafixPinLabels } from '@propr/shared';
after(async () => { await (await import('@propr/core')).closeConnection(); });
const reviewer = { agentId: 'persistent', agentAlias: 'review', provider: 'codex', model: 'model-r' };
const fixer = { agentId: 'other', agentAlias: 'fix', provider: 'claude', model: 'model-f' };
test('physical pin requires the same enabled configured agent, model, and provider, not an alias or pool replacement', async () => {
    const config = { id: reviewer.agentId, alias: reviewer.agentAlias, type: reviewer.provider, enabled: true, supportedModels: [reviewer.model] };
    const agent = { config };
    const check = (found: unknown) => requirePhysicalPin(reviewer, { getAgentByAlias: () => found } as never);
    assert.equal(check(agent), agent);
    for (const changed of [null, { config: { ...config, id: 'replacement' } }, { config: { ...config, enabled: false } },
        { config: { ...config, type: 'other' } }, { config: { ...config, supportedModels: [] } }, { config, syntheticConfig: {} }]) {
        assert.throws(() => check(changed), /Pinned agent unavailable/);
    }
    await assert.rejects(validateStrictStep({}), /missing loop pins/);
    assert.throws(() => requirePinnedReviewRoute(reviewer, [{ status: 'routed', assignment: { physicalAgentAlias: 'replacement', physicalModel: reviewer.model } }]), /Pinned agent unavailable/);
    requirePinnedReviewRoute(reviewer, [{ status: 'routed', assignment: { physicalAgentAlias: reviewer.agentAlias, physicalModel: reviewer.model } }]);
});
test('independence compares physical model, not account, provider, or route spelling', () => {
    assertIndependentModels(reviewer, fixer);
    assert.throws(() => assertIndependentModels(reviewer, { ...fixer, model: reviewer.model }), /different/);
    assert.throws(() => assertIndependentModels({ ...reviewer, model: 'opencode-provider/model-1.6' }, { ...fixer, model: 'model-1-6' }), /different/);
});
test('strict startup compares the Pi execution model without changing either pinned thinking level', async t => {
    const { AgentRegistry } = await import('@propr/core');
    const astra = 'pi-openai-codex/gpt-6.3-astra';
    const older = 'pi-openai-codex/gpt-6.2-astra:high';
    const agents = [
        { config: { id: 'r', alias: 'read', type: 'codex', enabled: true, supportedModels: ['gpt-6.3-astra'] } },
        { config: { id: 'p', alias: 'work', type: 'pi', enabled: true, supportedModels: [astra + ':high', older] } },
        { config: { id: 'q', alias: 'other', type: 'pi', enabled: true, supportedModels: [astra + ':low'] } },
    ];
    t.mock.method(AgentRegistry, 'getInstance', () => ({
        ensureInitialized: async () => {}, getAllAgents: () => agents,
        getAllConfigs: async () => agents.map(agent => agent.config), getDefaultAgent: () => agents[0],
        getAgentByAlias: (alias: string) => agents.find(agent => agent.config.alias === alias),
    }));
    const log = { debug() {} } as never;
    for (const review of ['read:gpt-6.3-astra', 'other:' + astra + ':low']) {
        await assert.rejects(resolveLoopPins(review, 'work:' + astra + ':high', log), /requires different reviewer and fixer/);
    }
    const pins = await resolveLoopPins('other:' + astra + ':low', 'work:' + older, log);
    assert.equal(pins.reviewer.model, astra + ':low');
    assert.equal(pins.fixer.model, older);
    await validateStrictStep({ pins });
});

test('Pi independence follows retired presets but preserves non-thinking model suffixes', () => {
    const pi = (model: string) => ({ ...fixer, provider: 'pi', model });
    assert.throws(() => assertIndependentModels(pi('pi-openrouter/mistralai/devstral-2512:high'),
        { ...reviewer, provider: 'vibe', model: 'mistral-medium-3.5' }), /requires different reviewer and fixer/);
    const custom = 'pi-openrouter/qwen/qwen3-coder';
    assertIndependentModels(pi(custom + ':free'), pi(custom + ':high'));
    assert.throws(() => assertIndependentModels(pi(custom + ':free'), pi(custom + ':free:xhigh')), /requires different reviewer and fixer/);
});

test('plan settings reach both issue and epic commands, and pins are visible in history and status', () => {
    const roles = { reviewModel: 'review:model-r', fixModel: 'fix:model-f', independent: true };
    const stored = buildUpdatedExecutionConfig({}, { runUltrafix: true, ...roles });
    assert.throws(() => buildUpdatedExecutionConfig({}, { fixModel: 'fix /merge' }), /Invalid/);
    for (const settings of [resolveEpicPRUltrafixSettings(JSON.stringify(stored)), resolveImplementationPrUltrafixTrigger([], { ...stored, runUltrafix: true, goal: 8, maxCycles: 3 })!]) {
        assert.match(ultrafixCommandLine(8, 3, undefined, settings), / model=review:model-r fixModel=fix:model-f independent=true$/);
    }
    const pins = { reviewer, fixer };
    assert.deepEqual(buildUltrafixHistoryMeta({ mode: 'ultrafix', instructions: '', pins }, null).ultrafixPins, pins);
    assert.deepEqual(ultrafixPinLabels(pins), { reviewer: 'review:model-r', fixer: 'fix:model-f' });
    assert.equal(ultrafixPinLabels({ fixer }), undefined);
});

test('synthetic reviewer selects exactly one physical member at startup; later loss never selects its spare', async t => {
    const { AgentRegistry } = await import('@propr/core');
    const config = (id: string, type: string, model: string) => ({ id, alias: id, type, enabled: true, supportedModels: [model], defaultModel: model });
    const first = { config: config('first', 'codex', 'model-r') };
    const pool = { config: config('pool', 'codex', 'tier-one'), syntheticConfig: {} };
    const work = { config: config('work', 'claude', 'model-f') };
    const agents = [first, pool, work];
    let selections = 0;
    const registry = {
        ensureInitialized: async () => {}, getAllAgents: () => agents,
        getAllConfigs: async () => agents.map(agent => agent.config), getAgentByAlias: (alias: string) => agents.find(agent => agent.config.alias === alias),
        beginRoutingSession: () => ({ select: async () => { selections++; return { physicalAgentAlias: 'first', physicalModel: 'model-r' }; } }),
    };
    t.mock.method(AgentRegistry, 'getInstance', () => registry);
    const pins = await resolveLoopPins('pool:tier-one', 'work:model-f', { debug() {} } as never);
    assert.equal(pins.reviewer.agentId, 'first');
    assert.equal(pins.fixer.agentId, 'work');
    await validateStrictStep({ pins });
    first.config.enabled = false;
    await assert.rejects(validateStrictStep({ pins }), /Pinned agent unavailable: first:model-r/);
    assert.equal(selections, 1);
});

test('strict startup only accepts positive reviewer and fixer model matches', async t => {
    const { AgentRegistry, resolveLlmLabel } = await import('@propr/core');
    const agents = [
        { config: { id: 'r', alias: 'read', type: 'codex', enabled: true, defaultModel: 'model-r', supportedModels: ['model-r'] } },
        { config: { id: 'f', alias: 'work', type: 'claude', enabled: true, defaultModel: 'model-f', supportedModels: ['model-f', 'claude-opus-5-6'] } },
    ];
    t.mock.method(AgentRegistry, 'getInstance', () => ({
        ensureInitialized: async () => {}, getAllAgents: () => agents,
        getAllConfigs: async () => agents.map(agent => agent.config), getDefaultAgent: () => agents[0],
        getAgentByAlias: (alias: string) => agents.find(agent => agent.config.alias === alias),
    }));
    agents.push({ config: { id: 'm', alias: 'work-pro', type: 'claude', enabled: true, defaultModel: 'model-p', supportedModels: ['model-p'] } });
    const log = { debug() {} } as never;
    for (const suffix of ['unknown', 'mod', '']) {
        await assert.rejects(resolveLoopPins('read-' + suffix, 'work:model-f', log), /Pinned agent unavailable/);
        await assert.rejects(resolveLoopPins('read:model-r', 'work-' + suffix, log), /Pinned agent unavailable/);
    }
    await assert.rejects(resolveLoopPins('codex-mod', 'work:model-f', log), /Pinned agent unavailable/);
    await assert.rejects(resolveLoopPins('read:model-r', 'work:unknown', log), /Pinned agent unavailable/);
    const pins = await resolveLoopPins('read-model-r', 'work-opus', log);
    assert.equal(pins.reviewer.model, 'model-r');
    assert.equal(pins.fixer.model, 'claude-opus-5-6');
    assert.equal((await resolveLoopPins('read', 'work', log)).fixer.model, 'model-f');
    assert.equal((await resolveLoopPins('read', 'work-pro-model-p', log)).fixer.agentId, 'm');
    await assert.rejects(resolveLoopPins('read-opus', 'work:model-f', log), /Pinned agent unavailable/);
    // Keep legacy label selection outside strict loops unchanged.
    assert.equal((await resolveLlmLabel('read-unknown')).model, 'model-r');
});

test('strict explicit pins reject renamed accounts for either role without changing legacy label routing', async t => {
    const { AgentRegistry, resolveLlmLabel, validatePrReviewModelValue } = await import('@propr/core');
    const agents = [
        { config: { id: 'r', alias: 'read-backup', type: 'codex', enabled: true, supportedModels: ['model-r'] } },
        { config: { id: 'f', alias: 'work-backup', type: 'claude', enabled: true, supportedModels: ['model-f'] } },
    ];
    t.mock.method(AgentRegistry, 'getInstance', () => ({
        ensureInitialized: async () => {}, getAllAgents: () => agents,
        getAllConfigs: async () => agents.map(agent => agent.config), getDefaultAgent: () => agents[0],
        getAgentByAlias: (alias: string) => agents.find(agent => agent.config.alias === alias),
    }));
    const log = { debug() {} } as never;
    assert.equal((await validatePrReviewModelValue('read:model-r')).valid, false);
    await assert.rejects(resolveLoopPins('read:model-r', 'work-backup:model-f', log), /Pinned agent unavailable: read:model-r/);
    await assert.rejects(resolveLoopPins('read-backup:model-r', 'work:model-f', log), /Pinned agent unavailable: work:model-f/);
    await assert.rejects(resolveLoopPins('read-backup:', 'work-backup:model-f', log), /Pinned agent unavailable/);
    assert.equal((await resolveLlmLabel('read~model-r')).agentAlias, 'read-backup');
    assert.equal((await resolveLlmLabel('work:model-f')).agentAlias, 'work-backup');
});

test('strict account pins take precedence over a bare OpenCode route on another account', async t => {
    const { AgentRegistry } = await import('@propr/core');
    const agents = [
        { config: { id: 'a', alias: 'opencode-other', type: 'opencode', enabled: true, supportedModels: ['opencode-provider/model:free'] } },
        { config: { id: 'b', alias: 'opencode', type: 'opencode', enabled: true, supportedModels: ['opencode-provider/model:free'] } },
        { config: { id: 'f', alias: 'work', type: 'claude', enabled: true, supportedModels: ['model-f'] } },
    ];
    t.mock.method(AgentRegistry, 'getInstance', () => ({
        ensureInitialized: async () => {}, getAllAgents: () => agents,
        getAllConfigs: async () => agents.map(agent => agent.config), getDefaultAgent: () => agents[0],
        getAgentByAlias: (alias: string) => agents.find(agent => agent.config.alias === alias),
    }));
    const log = { debug() {} } as never;
    assert.equal((await resolveLoopPins('opencode:provider/model:free', 'work:model-f', log)).reviewer.agentId, 'b');
    assert.equal((await resolveLoopPins('provider/model:free', 'work:model-f', log)).reviewer.agentId, 'a');
    agents.splice(1, 1);
    await assert.rejects(resolveLoopPins('opencode:provider/model:free', 'work:model-f', log), /Pinned agent unavailable/);
});
