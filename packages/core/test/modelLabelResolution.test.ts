import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { DOT_MODEL_ID, buildAgentModelLlmLabel } from '@propr/shared';
import { AgentRegistry } from '../src/agents/AgentRegistry.js';
import { getAgentTypeFromModel, resolveLlmLabel, resolveReviewModels, ReviewModelResolutionError } from '../src/config/modelAliases.js';
import { db } from '../src/db/connection.js';

after(() => db.destroy());

function agent(type: 'grok' | 'opencode', alias: string = type, enabled = true) {
    const model = type === 'grok' ? 'grok-4.7' : 'opencode-grok-4.7';
    return { config: { type, alias, enabled, supportedModels: [model] } };
}

type Candidate = { config: { type: string; alias: string; enabled: boolean; supportedModels: string[] } };
function configure(t: TestContext, ...agents: Candidate[]) {
    const registry = AgentRegistry.getInstance();
    t.mock.method(registry, 'ensureInitialized', async () => {});
    t.mock.method(registry, 'getAllAgents', () => agents);
    t.mock.method(registry, 'getAgentByAlias', (alias: string) => agents.find(a => a.config.alias === alias));
    t.mock.method(registry, 'getAllConfigs', async () => agents.map(a => a.config));
    t.mock.method(registry, 'getDefaultAgent', () => agents.find(a => a.config.enabled));
    return registry;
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

const claude = { config: { type: 'claude', alias: 'claude', enabled: true, supportedModels: ['claude-opus-5-5'] } };
const dot = (alias: string, enabled = true, supportedModels = [DOT_MODEL_ID]) =>
    ({ config: { type: 'dot', alias, enabled, supportedModels } });

test('built-in Dot labels choose an enabled account that actually selected the canonical model', async t => {
    const collidingAccount = { config: { ...claude.config, alias: 'dot', supportedModels: [DOT_MODEL_ID] } };
    configure(t, claude, collidingAccount, dot('disabled', false), dot('deselected', true, []), dot('worker-east'));
    for (const label of ['dot-astra', DOT_MODEL_ID, 'worker-east', 'worker-east-astra', 'worker-east:astra', 'worker-east~' + DOT_MODEL_ID]) {
        assert.deepEqual(await resolveLlmLabel(label), { agentAlias: 'worker-east', model: DOT_MODEL_ID });
    }
    assert.equal(getAgentTypeFromModel(DOT_MODEL_ID), 'dot');
    assert.equal((await resolveReviewModels(['dot-astra']))[0].agentAlias, 'worker-east');
    assert.equal((await resolveLlmLabel('opus55')).agentAlias, 'claude');
    await assert.rejects(resolveLlmLabel(`claude:${DOT_MODEL_ID}`, { requireModelMatch: true }), ReviewModelResolutionError);
});

test('missing, disabled, deselected and unrecognized Dot routes do not fall back', async t => {
    const disabled = dot('worker-west', false).config;
    const registry = configure(t, claude, dot('worker-east', true, []));
    t.mock.method(registry, 'getAllConfigs', async () => [disabled]);
    for (const label of ['dot-astra', DOT_MODEL_ID, 'dot-nonexistent', 'dot:astra', 'worker-east-astra',
        'worker-west-astra', 'worker-west:astra', 'worker-west~' + DOT_MODEL_ID]) {
        await assert.rejects(resolveLlmLabel(label), ReviewModelResolutionError, label);
    }
    assert.equal((await resolveLlmLabel('opus55')).agentAlias, 'claude');
});

test('a generated long Dot model label survives account-alias truncation', async t => {
    const alias = 'coding-team-external-dot-worker-for-frontend-and-api';
    configure(t, claude, dot(alias));
    const label = buildAgentModelLlmLabel('dot', alias, { id: DOT_MODEL_ID, githubLabel: 'llm-dot-astra' });
    assert.ok(label.includes('~'));
    assert.deepEqual(await resolveLlmLabel(label.slice(4)), { agentAlias: alias, model: DOT_MODEL_ID });
});

test('a configured Dot alias does not take over another provider’s catalog trigger', async t => {
    const codex = { config: { type: 'codex', alias: 'my-codex', enabled: true, supportedModels: ['gpt-6.3-astra'] } };
    configure(t, codex, dot('codex'));
    assert.deepEqual(await resolveLlmLabel('codex-astra'), { agentAlias: 'my-codex', model: 'gpt-6.3-astra' });
    assert.deepEqual(await resolveLlmLabel('dot-astra'), { agentAlias: 'codex', model: DOT_MODEL_ID });
});

test('an exact persisted Dot alias still owns its label when not present in the runtime registry', async t => {
    const work = { config: { ...claude.config, alias: 'work' } };
    const external = dot('work-dot');
    for (const enabled of [false, true]) {
        const registry = configure(t, work);
        t.mock.method(registry, 'getAllConfigs', async () => [work.config, { ...external.config, enabled }]);
        await assert.rejects(resolveLlmLabel('work-dot'), ReviewModelResolutionError);
        await assert.rejects(resolveReviewModels(['work-dot']), ReviewModelResolutionError);
        assert.deepEqual(await resolveLlmLabel('work-opus55'), { agentAlias: 'work', model: 'claude-opus-5-5' });
        t.mock.restoreAll();
    }
    configure(t, work, external);
    assert.deepEqual(await resolveLlmLabel('work-dot'), { agentAlias: 'work-dot', model: DOT_MODEL_ID });
});

test('two long aliases with the same truncated Dot pin do not change ownership when one is disabled', async t => {
    const alias = 'coding-team-shared-prefix-for-external-workers-branch-';
    const current = dot(alias + 'one');
    const unavailable = dot(alias + 'two', false);
    const registry = configure(t, claude, current);
    t.mock.method(registry, 'getAllConfigs', async () => [current.config, unavailable.config]);
    const github = (name: string) => buildAgentModelLlmLabel('dot', name, { id: DOT_MODEL_ID, githubLabel: 'llm-dot-astra' });
    const first = github(current.config.alias);
    assert.equal(first, github(unavailable.config.alias), 'fixture must generate an ambiguous pin');
    await assert.rejects(resolveLlmLabel(first.slice(4)), ReviewModelResolutionError);
});

test('the legacy Dot prefix fallback cannot displace an exact non-Dot account alias', async t => {
    const local = { config: { ...claude.config, alias: 'dot-tools', defaultModel: 'claude-opus-5-5' } };
    configure(t, local, dot('team-dot'));
    assert.deepEqual(await resolveLlmLabel('dot-tools'), { agentAlias: 'dot-tools', model: 'claude-opus-5-5' });
});
