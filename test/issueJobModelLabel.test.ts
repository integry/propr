import { after, test } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const { DOT_MODEL_ID } = await import('@propr/shared');
const { closeConnection, AgentRegistry, logger } = await import('@propr/core');
const { getPullRequestModelLabel } = await import('../src/jobs/issueJobHelpers.js');

after(async () => {
    await closeConnection();
});

test('PR model labels retain the selected agent alias', () => {
    assert.strictEqual(
        getPullRequestModelLabel(
            { agentAlias: 'codex2', modelLabel: 'llm-codex-gpt56-sol' },
            'gpt-5.6-sol'
        ),
        'llm-codex2-gpt56-sol'
    );
});

test('PR model labels preserve dynamic labels for uncatalogued models', () => {
    const dynamicLabel = 'llm-opencode2~opencode-openai/gpt-5.5';
    assert.strictEqual(
        getPullRequestModelLabel(
            { agentAlias: 'opencode2', modelLabel: dynamicLabel },
            'opencode-openai/gpt-5.5'
        ),
        dynamicLabel
    );
});

test('a Dot issue using a colliding alias emits an exact follow-up label without stealing Codex’s trigger', async t => {
    const registry = AgentRegistry.getInstance();
    const dot = { config: { type: 'dot', alias: 'codex', enabled: true, supportedModels: [DOT_MODEL_ID] } };
    const codex = { config: { type: 'codex', alias: 'real-codex', enabled: true, supportedModels: ['gpt-6.3-astra'] } };
    t.mock.method(registry, 'ensureInitialized', async () => {});
    t.mock.method(registry, 'getAllAgents', () => [codex, dot]);

    const { extractModelLabelToken } = await import('../src/jobs/prModelLabelUtils.js');
    const { resolvePRCommentAdmissionAgent } = await import('../src/jobs/prCommentAgentUtils.js');
    const issueTarget = await resolvePRCommentAdmissionAgent('dot-astra', logger, []);
    assert.deepEqual(issueTarget, { agentAlias: 'codex', model: DOT_MODEL_ID });
    const label = getPullRequestModelLabel({ agentAlias: issueTarget.agentAlias, modelLabel: 'llm-dot-astra' }, issueTarget.model);
    assert.equal(label, `llm-codex~${DOT_MODEL_ID}`);
    const followup = extractModelLabelToken([{ name: label! }]);
    assert.deepEqual(await resolvePRCommentAdmissionAgent(followup, logger, []), issueTarget);
    assert.deepEqual(await resolvePRCommentAdmissionAgent('codex-astra', logger, []), {
        agentAlias: 'real-codex', model: 'gpt-6.3-astra',
    });
});

test('a legacy Dot alias prefix does not take over a different account’s exact alias', async t => {
    const registry = AgentRegistry.getInstance();
    const dot = { config: { type: 'dot', alias: 'team-dot', enabled: true, supportedModels: [DOT_MODEL_ID] } };
    const exact = { config: { type: 'claude', alias: 'team-dot-astra', enabled: true,
        supportedModels: ['claude-opus-5-5'], defaultModel: 'claude-opus-5-5' } };
    const { extractModelLabelToken } = await import('../src/jobs/prModelLabelUtils.js');
    const { resolvePRCommentAdmissionAgent } = await import('../src/jobs/prCommentAgentUtils.js');
    let liveAgents = [dot, exact];
    t.mock.method(registry, 'ensureInitialized', async () => {});
    t.mock.method(registry, 'getAllAgents', () => liveAgents);
    t.mock.method(registry, 'getAllConfigs', async () => [dot.config, exact.config]);

    const target = await resolvePRCommentAdmissionAgent('team-dot', logger, []);
    const label = getPullRequestModelLabel({ agentAlias: target.agentAlias }, target.model);
    assert.equal(label, `llm-team-dot~${DOT_MODEL_ID}`);
    const followup = extractModelLabelToken([{ name: label! }]);
    assert.deepEqual(await resolvePRCommentAdmissionAgent(followup, logger, []), target);
    assert.deepEqual(await resolvePRCommentAdmissionAgent('team-dot-astra', logger, []), {
        agentAlias: 'team-dot-astra', model: 'claude-opus-5-5',
    });

    liveAgents = [dot];
    await assert.rejects(resolvePRCommentAdmissionAgent('team-dot-astra', logger, []), /model label.*enabled agent/);
    assert.deepEqual(await resolvePRCommentAdmissionAgent(followup, logger, []), target);
});
