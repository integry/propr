import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { ANTIGRAVITY_MODELS } from '@propr/shared';
import type { AgentConfig } from '../src/agents/types.js';
import { db } from '../src/db/connection.js';

// Native-host fixtures: provider `~/...` defaults expand against HOME rather
// than requiring a launcher host mapping, even when the suite runs in a container.
const previousContainerized = process.env.PROPR_CONTAINERIZED;
process.env.PROPR_CONTAINERIZED = '0';
after(() => {
    if (previousContainerized === undefined) delete process.env.PROPR_CONTAINERIZED;
    else process.env.PROPR_CONTAINERIZED = previousContainerized;
});

const configManager = await import('../src/config/configManagerReasoning.js');
const dockerExecutor = await import('../src/claude/docker/dockerExecutor.js');
let globalLoads = 0;
let launchedArgs: string[] = [];
let reportedModel = 'gemini-4-carbon-medium';
await mock.module('../src/config/configManagerReasoning.js', { namedExports: {
    ...configManager,
    loadModelReasoningLevel: async () => { globalLoads++; return 'high'; },
} });
await mock.module('../src/claude/docker/dockerExecutor.js', { namedExports: {
    ...dockerExecutor,
    executeDockerCommand: async (_command: string, args: string[]) => {
        launchedArgs = args;
        return {
            stdout: [
                JSON.stringify({ event: 'init', conversation_id: 'analysis', init: { model: reportedModel, cwd: '/tmp', tools: [] } }),
                JSON.stringify({ event: 'result', result: { conversation_id: 'analysis', status: 'SUCCESS', response: 'analysis' } }),
            ].join('\n'), stderr: '', exitCode: 0,
        };
    },
} });
const { AntigravityAgent } = await import('../src/agents/impl/AntigravityAgent.js');
after(async () => { mock.restoreAll(); await db.destroy(); });

const model = 'antigravity-gemini-4-carbon';
function agent(modelReasoningLevels?: AgentConfig['modelReasoningLevels']) {
    return new AntigravityAgent({ id: 'analysis', alias: 'antigravity', type: 'antigravity', enabled: true,
        configPath: '~/.gemini', dockerImage: 'propr/agent:latest', supportedModels: [model], modelReasoningLevels });
}

test('analysis ignores global and model reasoning unless inheritance is enabled', async () => {
    for (const overrides of [undefined, { [model]: 'high' } as const]) {
        for (const inherit of [undefined, false, true]) {
            globalLoads = 0;
            reportedModel = `gemini-4-carbon-${inherit ? 'high' : 'medium'}`;
            const result = await agent(overrides).analyze('test', { model, useConfiguredReasoningLevel: inherit, suppressLlmLog: true });
            assert.equal(result.success, true);
            assert.equal(globalLoads, inherit && !overrides ? 1 : 0);
        }
    }
});

test('analysis detects a reported effort mismatch and preserves explicit overrides when the model takes --effort', async () => {
    // Declare --effort support on the catalog entry for this test.
    const carbon = ANTIGRAVITY_MODELS.find(candidate => candidate.id === model)!;
    carbon.cliEffort = true;
    try {
        for (const inherit of [undefined, false, true]) {
            globalLoads = 0;
            reportedModel = 'gemini-4-carbon-low';
            const result = await agent({ [model]: 'low' }).analyze('test', {
                model, reasoningLevel: 'high', useConfiguredReasoningLevel: inherit, suppressLlmLog: true,
            });
            assert.equal(launchedArgs[launchedArgs.indexOf('--effort') + 1], 'high');
            assert.equal(result.success, false);
            assert.match(result.error!, /requested CLI model "gemini-4-carbon-high"/);
            assert.equal(globalLoads, 0);
        }
    } finally { delete carbon.cliEffort; }
});

test('analysis of a model without --effort support accepts the level agy picks', async () => {
    reportedModel = 'gemini-4-carbon-low';
    const result = await agent({ [model]: 'low' }).analyze('test', { model, reasoningLevel: 'high', suppressLlmLog: true });
    assert.equal(launchedArgs[launchedArgs.indexOf('--model') + 1], 'gemini-4-carbon');
    assert.equal(launchedArgs.includes('--effort'), false);
    assert.equal(result.success, true);
});

test('analysis launches configured custom models and requires their exact provider identity', async () => {
    const custom = 'antigravity-custom-preview-model';
    const customAgent = new AntigravityAgent({ id: 'custom', alias: 'custom', type: 'antigravity', enabled: true,
        configPath: '~/.gemini', dockerImage: 'propr/agent:latest', supportedModels: [custom], defaultModel: custom });
    for (const identity of ['custom-preview-model', 'another-custom-model']) {
        reportedModel = identity;
        const result = await customAgent.analyze('test', { model: custom, suppressLlmLog: true });
        assert.equal(launchedArgs[launchedArgs.indexOf('--model') + 1], 'custom-preview-model');
        assert.equal(result.success, identity === 'custom-preview-model');
    }
});


test('analysis runs retired Flash defaults on Gemini 4 Hydrogen without --effort', async () => {
    for (const version of ['3.6', '3.7', '3.8']) {
        for (const effort of ['low', 'medium', 'high']) {
            const saved = `antigravity-gemini-${version}-flash-${effort}`;
            const retained = new AntigravityAgent({ id: 'retained', alias: 'antigravity', type: 'antigravity', enabled: true,
                configPath: '~/.gemini', dockerImage: 'propr/agent:latest', supportedModels: [saved], defaultModel: saved });
            for (const identity of [`gemini-4-hydrogen-${effort}`, `Gemini 4 Hydrogen (${effort === 'low' ? 'High' : 'Low'})`, 'gemini-4-neon-medium']) {
                reportedModel = identity;
                const result = await retained.analyze('test', { model: saved, suppressLlmLog: true });
                assert.equal(launchedArgs[launchedArgs.indexOf('--model') + 1], 'gemini-4-hydrogen');
                assert.equal(launchedArgs.includes('--effort'), false);
                // agy picks Hydrogen's level itself; only a different model is a mismatch.
                assert.equal(result.success, !identity.startsWith('gemini-4-neon'));
            }
        }
    }
});

test('analysis honors configured defaultModel and falls back to Gemini 4 Hydrogen when omitted', async () => {
    const withDefault = new AntigravityAgent({ id: 'default-model', alias: 'antigravity', type: 'antigravity', enabled: true,
        configPath: '~/.gemini', dockerImage: 'propr/agent:latest', supportedModels: ['antigravity-gemini-4-neon'], defaultModel: 'antigravity-gemini-4-neon' });
    reportedModel = 'gemini-4-neon-medium';
    const defaultResult = await withDefault.analyze('test', { suppressLlmLog: true });
    assert.equal(defaultResult.success, true);
    assert.equal(launchedArgs[launchedArgs.indexOf('--model') + 1], 'gemini-4-neon');
    assert.equal(launchedArgs.includes('--effort'), false);

    const withoutDefault = new AntigravityAgent({ id: 'no-default', alias: 'antigravity', type: 'antigravity', enabled: true,
        configPath: '~/.gemini', dockerImage: 'propr/agent:latest', supportedModels: ['antigravity-gemini-4-hydrogen'] });
    reportedModel = 'gemini-4-hydrogen-medium';
    const fallbackResult = await withoutDefault.analyze('test', { suppressLlmLog: true });
    assert.equal(fallbackResult.success, true);
    assert.equal(launchedArgs[launchedArgs.indexOf('--model') + 1], 'gemini-4-hydrogen');
    assert.equal(launchedArgs.includes('--effort'), false);
});
