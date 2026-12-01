import { test, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const { AgentRegistry, resolveLlmLabel, buildDynamicLlmLabel, closeConnection } = await import('@propr/core');

after(async () => {
  await closeConnection();
});

test('hashed dynamic labels round-trip through resolveLlmLabel', async () => {
  const registry = AgentRegistry.getInstance();

  const longModel = 'opencode-provider-with-an-extremely-long-name/model-with-an-extremely-long-name';
  const mockAgentConfigs = [
    { config: { id: 'claude-agent-1', type: 'claude' as const, alias: 'claude', enabled: true, supportedModels: ['claude-sonnet-4-6'], defaultModel: 'claude-sonnet-4-6' } },
    { config: { id: 'opencode-agent-1', type: 'opencode' as const, alias: 'opencode', enabled: true, supportedModels: ['opencode-big-pickle', 'opencode-openai/gpt-5.5', longModel] } }
  ];

  const originalGetAllAgents = registry.getAllAgents.bind(registry);
  const originalGetDefaultAgent = registry.getDefaultAgent.bind(registry);
  const originalEnsureInitialized = registry.ensureInitialized.bind(registry);
  const originalGetAgentByAlias = registry.getAgentByAlias.bind(registry);

  registry.getAllAgents = () => mockAgentConfigs as any;
  registry.getDefaultAgent = () => mockAgentConfigs[0] as any;
  registry.ensureInitialized = async () => {};
  registry.getAgentByAlias = (alias: string) => mockAgentConfigs.find(a => a.config.alias === alias) as any;

  try {
    const label = buildDynamicLlmLabel('opencode', longModel);
    assert.ok(label.length <= 50, `Label should fit in 50 chars, got ${label.length}`);
    assert.match(label, /^llm-opencode~/, 'Should start with llm-opencode~');

    // Strip llm- prefix as resolveLlmLabel expects
    const stripped = label.replace(/^llm-/, '');
    const result = await resolveLlmLabel(stripped);
    assert.strictEqual(result.agentAlias, 'opencode', 'Should resolve to opencode agent');
    assert.strictEqual(result.model, longModel, 'Should recover the original long model ID via hash');

    // Test with a long agent alias that exceeds the label budget
    const longAlias = 'my-custom-opencode-agent-with-a-very-long-name';
    const longAliasLabel = buildDynamicLlmLabel(longAlias, 'opencode-openai/gpt-5.5');
    assert.ok(longAliasLabel.length <= 50, `Long alias label should fit in 50 chars, got ${longAliasLabel.length}`);
    assert.match(longAliasLabel, /^llm-/, 'Should start with llm-');

    // Verify long alias labels resolve via prefix matching
    const longAliasAgentConfigs = [
      ...mockAgentConfigs,
      { config: { id: 'opencode-agent-2', type: 'opencode' as const, alias: longAlias, enabled: true, supportedModels: ['opencode-openai/gpt-5.5'] } }
    ];
    registry.getAllAgents = () => longAliasAgentConfigs as any;
    registry.getAgentByAlias = (alias: string) => longAliasAgentConfigs.find(a => a.config.alias === alias) as any;

    const longAliasStripped = longAliasLabel.replace(/^llm-/, '');
    const longAliasResult = await resolveLlmLabel(longAliasStripped);
    assert.strictEqual(longAliasResult.agentAlias, longAlias, 'Should resolve truncated alias to the full alias agent');
    assert.strictEqual(longAliasResult.model, 'opencode-openai/gpt-5.5', 'Should resolve to correct model for long alias');

    // Restore original configs for remaining tests
    registry.getAllAgents = () => mockAgentConfigs as any;
    registry.getAgentByAlias = (alias: string) => mockAgentConfigs.find(a => a.config.alias === alias) as any;

    // Short model with short alias should produce non-hashed label
    const shortLabel = buildDynamicLlmLabel('opencode', 'opencode-openai/gpt-5.5');
    assert.ok(shortLabel.length <= 50, `Short label should fit in 50 chars, got ${shortLabel.length}`);
    const shortStripped = shortLabel.replace(/^llm-/, '');
    const shortResult = await resolveLlmLabel(shortStripped);
    assert.strictEqual(shortResult.agentAlias, 'opencode', 'Short label should resolve to opencode agent');
    assert.strictEqual(shortResult.model, 'opencode-openai/gpt-5.5', 'Short label should resolve to correct model');
  } finally {
    registry.getAllAgents = originalGetAllAgents;
    registry.getDefaultAgent = originalGetDefaultAgent;
    registry.ensureInitialized = originalEnsureInitialized;
    registry.getAgentByAlias = originalGetAgentByAlias;
  }
});

test('ambiguous alias prefixes do not resolve to wrong agent', async () => {
  const registry = AgentRegistry.getInstance();

  const ambiguousAgentConfigs = [
    { config: { id: 'claude-agent-1', type: 'claude' as const, alias: 'claude', enabled: true, supportedModels: ['claude-sonnet-4-6'], defaultModel: 'claude-sonnet-4-6' } },
    { config: { id: 'opencode-prod', type: 'opencode' as const, alias: 'opencode-prod', enabled: true, supportedModels: ['opencode-openai/gpt-5.5'] } },
    { config: { id: 'opencode-preview', type: 'opencode' as const, alias: 'opencode-preview', enabled: true, supportedModels: ['opencode-openai/gpt-5.5'] } }
  ];

  const originalGetAllAgents = registry.getAllAgents.bind(registry);
  const originalGetDefaultAgent = registry.getDefaultAgent.bind(registry);
  const originalEnsureInitialized = registry.ensureInitialized.bind(registry);
  const originalGetAgentByAlias = registry.getAgentByAlias.bind(registry);

  registry.getAllAgents = () => ambiguousAgentConfigs as any;
  registry.getDefaultAgent = () => ambiguousAgentConfigs[0] as any;
  registry.ensureInitialized = async () => {};
  registry.getAgentByAlias = (alias: string) => ambiguousAgentConfigs.find(a => a.config.alias === alias) as any;

  try {
    // Build a label with truncated alias that matches both opencode-prod and opencode-preview
    const label = buildDynamicLlmLabel('opencode-prod', 'opencode-openai/gpt-5.5');
    const stripped = label.replace(/^llm-/, '');

    // When the exact alias is present, it should resolve correctly
    const result = await resolveLlmLabel(stripped);
    assert.strictEqual(result.agentAlias, 'opencode-prod');
    assert.strictEqual(result.model, 'opencode-openai/gpt-5.5');

    // A truncated prefix "opencode-p" that matches both should NOT resolve via prefix matching
    // (it should fall through to other resolution strategies instead)
    const ambiguousLabel = 'opencode-p~opencode-openai/gpt-5.5';
    const ambiguousResult = await resolveLlmLabel(ambiguousLabel);
    assert.notStrictEqual(ambiguousResult.agentAlias, 'opencode-prod');
    assert.notStrictEqual(ambiguousResult.agentAlias, 'opencode-preview');
  } finally {
    registry.getAllAgents = originalGetAllAgents;
    registry.getDefaultAgent = originalGetDefaultAgent;
    registry.ensureInitialized = originalEnsureInitialized;
    registry.getAgentByAlias = originalGetAgentByAlias;
  }
});

test('dynamic label builder clamps degenerate long aliases to GitHub limit', async () => {
  const label = buildDynamicLlmLabel(
    'agent-alias-that-consumes-the-entire-label-budget',
    '////model-name-that-starts-with-punctuation-and-then-keeps-going'
  );
  assert.ok(label.length <= 50, `Label should fit in 50 chars, got ${label.length}`);
});

test('discovered Pi model labels resolve to the Pi agent, hashed when over 50 characters', async () => {
  const registry = AgentRegistry.getInstance();
  const luna = 'pi-openai-codex/gpt-6-luna';
  const longOpenRouter = 'pi-openrouter/some-vendor/an-extremely-long-model-name-for-hashing-v2';
  const agents = [
    { config: { id: 'claude-agent-1', type: 'claude' as const, alias: 'claude', enabled: true, supportedModels: ['claude-sonnet-4-6'], defaultModel: 'claude-sonnet-4-6' } },
    { config: { id: 'pi-agent-1', type: 'pi' as const, alias: 'pi', enabled: true, supportedModels: ['pi-openai-codex/gpt-6.2-astra', luna, longOpenRouter], defaultModel: 'pi-openai-codex/gpt-6.2-astra' } },
  ];
  const original = {
    getAllAgents: registry.getAllAgents.bind(registry),
    getDefaultAgent: registry.getDefaultAgent.bind(registry),
    ensureInitialized: registry.ensureInitialized.bind(registry),
    getAgentByAlias: registry.getAgentByAlias.bind(registry),
  };
  registry.getAllAgents = () => agents as any;
  registry.getDefaultAgent = () => agents[0] as any;
  registry.ensureInitialized = async () => {};
  registry.getAgentByAlias = (alias: string) => agents.find(agent => agent.config.alias === alias) as any;
  try {
    const lunaLabel = buildDynamicLlmLabel('pi', luna);
    assert.equal(lunaLabel, 'llm-pi~pi-openai-codex/gpt-6-luna');
    assert.deepEqual(await resolveLlmLabel(lunaLabel.replace(/^llm-/, '')), { agentAlias: 'pi', model: luna });

    const longLabel = buildDynamicLlmLabel('pi', longOpenRouter);
    assert.ok(longLabel.length <= 50, `got ${longLabel.length}`);
    assert.notEqual(longLabel, `llm-pi~${longOpenRouter}`, 'the long label is hashed');
    const resolved = await resolveLlmLabel(longLabel.replace(/^llm-/, ''));
    assert.equal(resolved.agentAlias, 'pi');
    assert.equal(resolved.model, longOpenRouter);
  } finally {
    Object.assign(registry, original);
  }
});
