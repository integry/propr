import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { AgentRegistry } from '../src/agents/AgentRegistry.js';
import { resolveLlmLabel, resolveReviewModels } from '../src/config/modelAliases.js';
import { db } from '../src/db/connection.js';

after(() => db.destroy());

function agent(type: 'grok' | 'opencode', alias: string = type, enabled = true) {
    const model = type === 'grok' ? 'grok-4.7' : 'opencode-grok-4.7';
    return { config: { type, alias, enabled, supportedModels: [model] } };
}

function configure(t: TestContext, ...agents: ReturnType<typeof agent>[]) {
    const registry = AgentRegistry.getInstance();
    t.mock.method(registry, 'ensureInitialized', async () => {});
    t.mock.method(registry, 'getAllAgents', () => agents);
    t.mock.method(registry, 'getAgentByAlias', (alias: string) => agents.find(a => a.config.alias === alias));
}

const native = { agentAlias: 'grok', model: 'grok-4.7' };
const openCode = { agentAlias: 'opencode', model: 'opencode-grok-4.7' };

test('review and label resolution prefer an exact Grok ID over an earlier OpenCode fallback', async t => {
    configure(t, agent('opencode'), agent('grok'));
    assert.deepEqual(await resolveLlmLabel('grok-4.7'), native);
    const assignments = await resolveReviewModels(['grok-4.7']);
    assert.deepEqual(assignments.map(({ agentAlias, model }) => ({ agentAlias, model })), [native]);
});

test('explicit OpenCode labels select OpenCode even with Grok first', async t => {
    configure(t, agent('grok'), agent('opencode'));
    for (const label of ['opencode-grok-4.7', 'opencode:grok-4.7']) {
        assert.deepEqual(await resolveLlmLabel(label), openCode);
    }
});

test('enabled exact match wins over earlier disabled exact match', async t => {
    configure(t, agent('grok', 'disabled', false), agent('grok'));
    assert.deepEqual(await resolveLlmLabel('grok-4.7'), native);
});

test('disabled exact match wins over enabled OpenCode fallback', async t => {
    configure(t, agent('opencode'), agent('grok', 'grok', false));
    assert.deepEqual(await resolveLlmLabel('grok-4.7'), native);
});

test('OpenCode fallback prefers an enabled agent when no exact match exists', async t => {
    configure(t, agent('opencode', 'disabled', false), agent('opencode'));
    assert.deepEqual(await resolveLlmLabel('grok-4.7'), openCode);
});

test('OpenCode fallback still resolves with only a disabled agent', async t => {
    configure(t, agent('opencode', 'opencode', false));
    assert.deepEqual(await resolveLlmLabel('grok-4.7'), openCode);
});
