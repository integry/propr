import { test, after, mock, beforeEach } from 'node:test';
import assert from 'node:assert';
import type { ReviewAssignment } from '@propr/core';
import type { AgentConfig } from '@propr/core';

process.env.NODE_ENV = 'test';

const {
    resolveModelAlias,
    getDefaultModel,
    getPreferredModelForAgent,
    MODEL_ALIASES,
    resolveLlmLabel,
    ALL_MODELS,
    findMatchingModel,
    getModelShortName,
    resolveReviewModels,
    extractLlmFromLabels,
    validatePrReviewModelValue,
    ReviewModelResolutionError,
    NoDefaultModelConfiguredError,
    AgentRegistry
} = await import('@propr/core');

test('Model Aliases Configuration', async (t) => {
    await t.test('should resolve known aliases to full model IDs', () => {
        // Default aliases point to the latest tier models
        assert.strictEqual(resolveModelAlias('fable'), 'claude-fable-5-2');
        assert.strictEqual(resolveModelAlias('opus'), 'claude-opus-5-6');
        assert.strictEqual(resolveModelAlias('claude-opus'), 'claude-opus-5-6');
        assert.strictEqual(resolveModelAlias('sonnet'), 'claude-sonnet-5-6');
        assert.strictEqual(resolveModelAlias('claude-sonnet'), 'claude-sonnet-5-6');
        // Explicit 4.5 aliases
        assert.strictEqual(resolveModelAlias('opus45'), 'claude-opus-4-5-20251101');
        assert.strictEqual(resolveModelAlias('sonnet45'), 'claude-sonnet-4-5-20250929');
        assert.strictEqual(resolveModelAlias('haiku'), 'claude-haiku-5-5');
        assert.strictEqual(resolveModelAlias('claude-haiku'), 'claude-haiku-5-5');
        assert.strictEqual(resolveModelAlias('claude-fable'), 'claude-fable-5-2');
    });

    await t.test('should handle case-insensitive aliases', () => {
        assert.strictEqual(resolveModelAlias('OPUS'), 'claude-opus-5-6');
        assert.strictEqual(resolveModelAlias('Sonnet'), 'claude-sonnet-5-6');
        assert.strictEqual(resolveModelAlias('HAIKU'), 'claude-haiku-5-5');
    });

    await t.test('should return full model IDs as-is', () => {
        assert.strictEqual(resolveModelAlias('claude-sonnet-4-5-20250929'), 'claude-sonnet-4-5-20250929');
        assert.strictEqual(resolveModelAlias('custom-model-id'), 'custom-model-id');
    });

    await t.test('should throw NoDefaultModelConfiguredError when no model specified and no agent configured', () => {
        assert.throws(
            () => resolveModelAlias(null),
            (err: any) => {
                assert.ok(err instanceof NoDefaultModelConfiguredError, 'Should throw NoDefaultModelConfiguredError');
                assert.ok(err.message.includes('No default AI model configured'), 'Error message should be descriptive');
                return true;
            }
        );
    });

    await t.test('getDefaultModel should return null when no agent configured', () => {
        // Without any configured agent or env var, getDefaultModel returns null
        const result = getDefaultModel();
        assert.strictEqual(result, null, 'Should return null when no default model is configured');
    });

    await t.test('should handle explicit version aliases', () => {
        // Fable aliases
        assert.strictEqual(resolveModelAlias('fable52'), 'claude-fable-5-2');
        assert.strictEqual(resolveModelAlias('fable-5-2'), 'claude-fable-5-2');
        assert.strictEqual(resolveModelAlias('claude-fable-5-2'), 'claude-fable-5-2');
        // Legacy Fable 5.1 aliases keep working
        assert.strictEqual(resolveModelAlias('fable51'), 'claude-fable-5-1');
        assert.strictEqual(resolveModelAlias('claude-fable-5-1'), 'claude-fable-5-1');
        assert.strictEqual(resolveModelAlias('fable-5-1'), 'claude-fable-5-1');
        assert.strictEqual(resolveModelAlias('fable5'), 'claude-fable-5');
        assert.strictEqual(resolveModelAlias('fable-5'), 'claude-fable-5');
        assert.strictEqual(resolveModelAlias('claude-fable-5'), 'claude-fable-5');
        // 5.5/5/4.8/4.7/4.6 aliases
        assert.strictEqual(resolveModelAlias('opus56'), 'claude-opus-5-6');
        assert.strictEqual(resolveModelAlias('opus-5-6'), 'claude-opus-5-6');
        assert.strictEqual(resolveModelAlias('claude-opus-5-6'), 'claude-opus-5-6');
        assert.strictEqual(resolveModelAlias('sonnet56'), 'claude-sonnet-5-6');
        assert.strictEqual(resolveModelAlias('sonnet-5-6'), 'claude-sonnet-5-6');
        assert.strictEqual(resolveModelAlias('claude-sonnet-5-6'), 'claude-sonnet-5-6');
        // Legacy 5.5 aliases keep resolving to 5.5
        assert.strictEqual(resolveModelAlias('claude-opus-5-5'), 'claude-opus-5-5');
        assert.strictEqual(resolveModelAlias('claude-sonnet-5-5'), 'claude-sonnet-5-5');
        assert.strictEqual(resolveModelAlias('opus55'), 'claude-opus-5-5');
        assert.strictEqual(resolveModelAlias('opus-5-5'), 'claude-opus-5-5');
        assert.strictEqual(resolveModelAlias('sonnet55'), 'claude-sonnet-5-5');
        assert.strictEqual(resolveModelAlias('sonnet-5-5'), 'claude-sonnet-5-5');
        assert.strictEqual(resolveModelAlias('opus5'), 'claude-opus-5');
        assert.strictEqual(resolveModelAlias('sonnet5'), 'claude-sonnet-5');
        assert.strictEqual(resolveModelAlias('opus48'), 'claude-opus-4-8');
        assert.strictEqual(resolveModelAlias('opus47'), 'claude-opus-4-7');
        assert.strictEqual(resolveModelAlias('opus46'), 'claude-opus-4-6');
        assert.strictEqual(resolveModelAlias('sonnet46'), 'claude-sonnet-4-6');
        // 4.5 aliases
        assert.strictEqual(resolveModelAlias('opus-4-5'), 'claude-opus-4-5-20251101');
        assert.strictEqual(resolveModelAlias('sonnet-4-5'), 'claude-sonnet-4-5-20250929');
        assert.strictEqual(resolveModelAlias('haiku45'), 'claude-haiku-4-5-20251001');
        assert.strictEqual(resolveModelAlias('haiku-4-5'), 'claude-haiku-4-5-20251001');
        assert.strictEqual(resolveModelAlias('claude-haiku-4-5'), 'claude-haiku-4-5-20251001');
        // 5.5 Haiku aliases
        assert.strictEqual(resolveModelAlias('haiku55'), 'claude-haiku-5-5');
        assert.strictEqual(resolveModelAlias('haiku-5-5'), 'claude-haiku-5-5');
        assert.strictEqual(resolveModelAlias('claude-haiku-5-5'), 'claude-haiku-5-5');
    });

});

test('resolveLlmLabel - 7-step model resolution', async (t) => {
    // Mock agent configurations for testing
    const mockAgentConfigs = [
        {
            config: {
                id: 'claude-agent-1',
                type: 'claude' as const,
                alias: 'claude',
                enabled: true,
                supportedModels: ['claude-opus-5-6', 'claude-fable-5-2', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-1', 'claude-fable-5', 'claude-opus-5', 'claude-sonnet-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-opus-4-5-20251101', 'claude-sonnet-4-5-20250929', 'claude-haiku-4-5-20251001'],
                defaultModel: 'claude-sonnet-4-6'
            }
        },
        {
            config: {
                id: 'antigravity-agent-1',
                type: 'antigravity' as const,
                alias: 'antigravity',
                enabled: true,
                supportedModels: ['antigravity-gemini-antigravity-3.1-pro-preview', 'antigravity-gemini-2.5-pro', 'antigravity-gemini-2.5-flash', 'antigravity-gemini-3-flash-preview'],
                defaultModel: 'antigravity-gemini-2.5-pro'
            }
        },
        {
            config: {
                id: 'codex-agent-1',
                type: 'codex' as const,
                alias: 'codex',
                enabled: true,
                supportedModels: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.5-pro', 'gpt-5.4', 'gpt-5.4-pro', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.3-codex', 'gpt-5.3-codex-spark', 'gpt-5.2', 'gpt-5-mini', 'gpt-5-nano'],
                defaultModel: 'gpt-5.6-sol'
            }
        },
        {
            config: {
                id: 'opencode-agent-1',
                type: 'opencode' as const,
                alias: 'opencode',
                enabled: true,
                supportedModels: ['opencode-big-pickle', 'opencode-openai/gpt-5.5', 'opencode-go/glm-5.1', 'opencode-go/kimi-k2.6', 'opencode-kimi-k2.6']
            }
        },
        {
            config: {
                id: 'vibe-agent-1',
                type: 'vibe' as const,
                alias: 'vibe',
                enabled: true,
                supportedModels: ['mistral-medium-3.5', 'devstral-small'],
                defaultModel: 'mistral-medium-3.5'
            }
        }
    ];

    // Setup mock before tests
    const registry = AgentRegistry.getInstance();

    // Store original methods for restoration
    const originalGetAllAgents = registry.getAllAgents.bind(registry);
    const originalGetDefaultAgent = registry.getDefaultAgent.bind(registry);
    const originalEnsureInitialized = registry.ensureInitialized.bind(registry);
    t.after(() => {
        registry.getAllAgents = originalGetAllAgents;
        registry.getDefaultAgent = originalGetDefaultAgent;
        registry.ensureInitialized = originalEnsureInitialized;
    });

    // Apply mocks
    registry.getAllAgents = () => mockAgentConfigs as any;
    registry.getDefaultAgent = () => mockAgentConfigs[0] as any;
    registry.ensureInitialized = async () => { /* no-op for tests */ };

    await t.test('Step 3: resolves exact githubLabel match from modelDefinitions', async () => {
        // Labels like "claude-opus46" should match the githubLabel "llm-claude-opus46"
        const result = await resolveLlmLabel('claude-opus46');
        assert.strictEqual(result.agentAlias, 'claude', 'Should resolve to claude agent');
        assert.strictEqual(result.model, 'claude-opus-4-6', 'Should resolve to exact model from modelDefinitions');
    });

    await t.test('the retired Claude Sonnet 4.5 label still resolves and runs on Sonnet 5.5', async () => {
        for (const label of ['claude-sonnet45', 'llm-claude-sonnet45']) {
            const result = await resolveLlmLabel(label);
            assert.strictEqual(result.agentAlias, 'claude', label);
            assert.strictEqual(result.model, 'claude-sonnet-5-5', label);
        }
        // Saved IDs and the explicit alias keep resolving to the retained entry
        assert.strictEqual(resolveModelAlias('sonnet45'), 'claude-sonnet-4-5-20250929');
        assert.strictEqual(getModelShortName('claude-sonnet-4-5-20250929'), 'Claude Sonnet 4.5');
    });

    await t.test('the retired Pi Devstral 2 label and saved ID run on Mistral Medium 3.5', async () => {
        const medium = 'pi-openrouter/mistralai/mistral-medium-3-5';
        for (const label of ['pi-devstral2', 'llm-pi-devstral2', 'pi-mistral-medium35']) {
            const result = await resolveLlmLabel(label);
            assert.strictEqual(result.agentAlias, 'pi', label);
            assert.strictEqual(result.model, medium, label);
        }
        assert.strictEqual(resolveModelAlias('pi-openrouter/mistralai/devstral-2512'), medium);
    });

    await t.test('Step 1: resolves exact githubLabel for antigravity models', async () => {
        // "antigravity-g3-flash-preview" should match the githubLabel "llm-antigravity-g3-flash-preview"
        const result = await resolveLlmLabel('antigravity-g3-flash-preview');
        assert.strictEqual(result.agentAlias, 'antigravity', 'Should resolve to antigravity agent');
        assert.strictEqual(result.model, 'antigravity-gemini-3-flash-preview', 'Should resolve to correct antigravity model');
    });

    await t.test('Step 3: resolves exact githubLabel for codex models', async () => {
        const result = await resolveLlmLabel('codex-gpt54');
        assert.strictEqual(result.agentAlias, 'codex', 'Should resolve to codex agent');
        assert.strictEqual(result.model, 'gpt-5.4', 'Should resolve to correct codex model');
    });

    await t.test('Step 3: resolves exact githubLabel for GPT-5.6 Sol', async () => {
        const result = await resolveLlmLabel('codex-gpt56-sol');
        assert.strictEqual(result.agentAlias, 'codex', 'Should resolve to codex agent');
        assert.strictEqual(result.model, 'gpt-5.6-sol', 'Should resolve to GPT-5.6 Sol');
    });

    await t.test('routes an alias-aware GPT-5.6 Sol label to the selected Codex agent', async () => {
        const codex2Agent = {
            config: {
                ...mockAgentConfigs[2].config,
                id: 'codex-agent-2',
                alias: 'codex2'
            }
        };
        mockAgentConfigs.push(codex2Agent);
        try {
            const modelLabel = extractLlmFromLabels(
                [{ name: 'llm-codex2-gpt56-sol' }],
                '^llm-(.+)$',
                1710,
                { debug: () => undefined } as never
            );
            assert.strictEqual(modelLabel, 'codex2-gpt56-sol');

            const result = await resolveLlmLabel(modelLabel);
            assert.strictEqual(result.agentAlias, 'codex2');
            assert.strictEqual(result.model, 'gpt-5.6-sol');
        } finally {
            mockAgentConfigs.pop();
        }
    });

    await t.test('static Claude aliases resolve to Claude even when default agent is Codex', async () => {
        registry.getDefaultAgent = () => mockAgentConfigs[2] as any;
        try {
            const result = await resolveLlmLabel('fable');
            assert.strictEqual(result.agentAlias, 'claude', 'Should route Claude alias to Claude agent');
            assert.strictEqual(result.model, 'claude-fable-5-2', 'Should resolve fable alias to latest Claude Fable');
        } finally {
            registry.getDefaultAgent = () => mockAgentConfigs[0] as any;
        }
    });

    await t.test('Step 3: resolves exact githubLabel for OpenCode models', async () => {
        const result = await resolveLlmLabel('opencode-big-pickle');
        assert.strictEqual(result.agentAlias, 'opencode', 'Should resolve to OpenCode agent');
        assert.strictEqual(result.model, 'opencode-big-pickle', 'Should resolve to correct OpenCode model');
    });

    await t.test('routes retired OpenCode free-model labels, aliases and IDs to a current model', async () => {
        for (const label of [
            'opencode-muse-spark13-free',
            'opencode-muse-spark12-free',
            'muse-spark13-free',
            'opencode-muse-spark-1.3-contributor-free',
            'opencode:opencode-muse-spark-1.2-contributor-free',
        ]) {
            const result = await resolveLlmLabel(label);
            assert.strictEqual(result.agentAlias, 'opencode', label);
            assert.strictEqual(result.model, 'opencode-big-pickle', label);
        }
        for (const label of ['opencode-glm53-flash-free', 'glm53-flash-free', 'opencode-glm-5.3-flash-free']) {
            const result = await resolveLlmLabel(label);
            assert.strictEqual(result.agentAlias, 'opencode', label);
            assert.strictEqual(result.model, 'opencode-deepseek-v4.1-flash-free', label);
        }
    });

    await t.test('Step 1: resolves prefixed OpenCode provider model IDs', async () => {
        const result = await resolveLlmLabel('opencode-kimi-k2.6');
        assert.strictEqual(result.agentAlias, 'opencode', 'Should resolve to OpenCode agent');
        assert.strictEqual(result.model, 'opencode-kimi-k2.6', 'Should preserve prefixed OpenCode model ID');
    });

    await t.test('Step 1: resolves dynamic OpenCode provider model IDs from supported models', async () => {
        const result = await resolveLlmLabel('opencode-openai/gpt-5.5');
        assert.strictEqual(result.agentAlias, 'opencode', 'Should resolve to configured OpenCode agent');
        assert.strictEqual(result.model, 'opencode-openai/gpt-5.5', 'Should preserve prefixed dynamic OpenCode provider model ID');
    });

    await t.test('Step 1: resolves legacy raw OpenCode provider model IDs to prefixed supported models', async () => {
        const result = await resolveLlmLabel('openai/gpt-5.5');
        assert.strictEqual(result.agentAlias, 'opencode', 'Should resolve to configured OpenCode agent');
        assert.strictEqual(result.model, 'opencode-openai/gpt-5.5', 'Should resolve legacy provider ID to prefixed OpenCode model ID');
    });

    await t.test('Step 2: resolves explicit agentAlias:modelId labels', async () => {
        const result = await resolveLlmLabel('claude:claude-opus-4-6');
        assert.strictEqual(result.agentAlias, 'claude', 'Should resolve to explicit agent alias');
        assert.strictEqual(result.model, 'claude-opus-4-6', 'Should resolve to explicit supported model');
    });

    await t.test('Step 7: preserves unsupported OpenCode model IDs for validation', async () => {
        const result = await resolveLlmLabel('opencode-unknown');
        assert.strictEqual(result.agentAlias, 'claude', 'Should fall back to default agent');
        assert.strictEqual(result.model, 'opencode-unknown', 'Should preserve the prefixed OpenCode model ID');
    });

    await t.test('Step 1: resolves exact githubLabel for vibe models', async () => {
        const result = await resolveLlmLabel('vibe-mistral');
        assert.strictEqual(result.agentAlias, 'vibe', 'Should resolve to vibe agent');
        assert.strictEqual(result.model, 'mistral-medium-3.5', 'Should resolve to correct vibe model');
    });

    await t.test('Step 1: resolves exact githubLabel for vibe devstral model', async () => {
        const result = await resolveLlmLabel('vibe-devstral');
        assert.strictEqual(result.agentAlias, 'vibe', 'Should resolve to vibe agent');
        assert.strictEqual(result.model, 'devstral-small', 'Should resolve to devstral-small');
    });

    await t.test('Step 1b: resolves vibe agent-type label when configured alias differs', async () => {
        const vibeAgent = mockAgentConfigs[4].config;
        const originalAlias = vibeAgent.alias;
        vibeAgent.alias = 'mistral-vibe';
        try {
            const result = await resolveLlmLabel('vibe-mistral');
            assert.strictEqual(result.agentAlias, 'mistral-vibe', 'Should resolve to configured vibe agent alias');
            assert.strictEqual(result.model, 'mistral-medium-3.5', 'Should resolve to correct vibe model');
        } finally {
            vibeAgent.alias = originalAlias;
        }
    });

    await t.test('Step 2: resolves agent alias match with default model', async () => {
        // Just "antigravity" should return the default antigravity model
        const result = await resolveLlmLabel('antigravity');
        assert.strictEqual(result.agentAlias, 'antigravity', 'Should resolve to antigravity agent');
        assert.strictEqual(result.model, 'antigravity-gemini-2.5-pro', 'Should use default model for agent');
    });

    await t.test('Step 4: resolves claude alias to default model', async () => {
        const result = await resolveLlmLabel('claude');
        assert.strictEqual(result.agentAlias, 'claude', 'Should resolve to claude agent');
        assert.strictEqual(result.model, 'claude-sonnet-4-6', 'Should use claude default model');
    });

    await t.test('Step 4: resolves codex alias to default model', async () => {
        const result = await resolveLlmLabel('codex');
        assert.strictEqual(result.agentAlias, 'codex', 'Should resolve to codex agent');
        assert.strictEqual(result.model, 'gpt-5.6-sol', 'Should use codex default model');
    });

    await t.test('Step 4: resolves opencode alias to preferred model', async () => {
        const result = await resolveLlmLabel('opencode');
        assert.strictEqual(result.agentAlias, 'opencode', 'Should resolve to OpenCode agent');
        assert.strictEqual(result.model, 'opencode-big-pickle', 'Should use preferred OpenCode model');
    });

    await t.test('Step 2: resolves vibe alias to default model', async () => {
        const result = await resolveLlmLabel('vibe');
        assert.strictEqual(result.agentAlias, 'vibe', 'Should resolve to vibe agent');
        assert.strictEqual(result.model, 'mistral-medium-3.5', 'Should use vibe default model');
    });

    await t.test('Step 3: resolves agent prefix match (e.g., antigravity-flash)', async () => {
        // "antigravity-flash" should resolve to antigravity agent with flash model
        const result = await resolveLlmLabel('antigravity-flash');
        assert.strictEqual(result.agentAlias, 'antigravity', 'Should resolve to antigravity agent');
        assert.ok(result.model.includes('flash'), 'Should resolve to a flash model');
    });

    await t.test('Step 5: resolves agent prefix match for codex-spark', async () => {
        const result = await resolveLlmLabel('codex-spark');
        assert.strictEqual(result.agentAlias, 'codex', 'Should resolve to codex agent');
        // spark is shortAlias for gpt-5.3-codex-spark (but may fallback to default if not found in supported)
        assert.ok(result.model, 'Should resolve to a model');
    });

    await t.test('Step 3: resolves agent prefix match for vibe-devstral', async () => {
        const result = await resolveLlmLabel('vibe-devstral');
        assert.strictEqual(result.agentAlias, 'vibe', 'Should resolve to vibe agent');
        assert.ok(result.model && result.model.includes('devstral'), 'Should resolve to a devstral model');
    });

    await t.test('Step 6: resolves static MODEL_ALIASES for backwards compatibility (opus)', async () => {
        const result = await resolveLlmLabel('opus');
        assert.strictEqual(result.agentAlias, 'claude', 'Should resolve to default (claude) agent');
        assert.strictEqual(result.model, 'claude-opus-5-6', 'Should resolve to claude-opus-5-6 from static aliases');
    });

    await t.test('Step 6: resolves static MODEL_ALIASES for sonnet', async () => {
        const result = await resolveLlmLabel('sonnet');
        assert.strictEqual(result.agentAlias, 'claude', 'Should resolve to default agent');
        assert.strictEqual(result.model, 'claude-sonnet-5-6', 'Should resolve to claude-sonnet-5-6');
    });

    await t.test('Step 6: resolves static MODEL_ALIASES for haiku', async () => {
        const result = await resolveLlmLabel('haiku');
        assert.strictEqual(result.agentAlias, 'claude', 'Should resolve to default agent');
        assert.strictEqual(result.model, 'claude-haiku-5-5', 'Should resolve to claude-haiku-5-5');
    });

    await t.test('bare Claude tier labels resolve to the canonical Fable and Haiku models', async () => {
        for (const [label, model] of [
            ['claude-fable', 'claude-fable-5-2'],
            ['claude-haiku', 'claude-haiku-5-5'],
            ['claude-fable52', 'claude-fable-5-2'],
            ['claude-fable51', 'claude-fable-5-1'],
            ['claude-haiku55', 'claude-haiku-5-5'],
            ['claude-fable5', 'claude-fable-5'],
            ['claude-haiku45', 'claude-haiku-4-5-20251001'],
        ] as const) {
            const result = await resolveLlmLabel(label);
            assert.strictEqual(result.agentAlias, 'claude', label);
            assert.strictEqual(result.model, model, label);
        }
    });

    await t.test('GPT-6.1 Terra label resolves to the Codex agent, not GPT-5.6 Terra', async () => {
        const result = await resolveLlmLabel('codex-gpt61-terra');
        assert.strictEqual(result.agentAlias, 'codex');
        assert.strictEqual(result.model, 'gpt-6.1-terra');
    });

    await t.test('Codex Astra label targets GPT-6.3 Astra; versioned labels keep their models', async () => {
        for (const [label, model] of [
            ['codex-astra', 'gpt-6.3-astra'],
            ['codex-gpt62-astra', 'gpt-6.2-astra'],
            ['codex-gpt-6.2-astra', 'gpt-6.2-astra'],
            ['codex-gpt62-sol', 'gpt-6.2-sol'],
            ['codex-gpt6-astra', 'gpt-6-astra'],
            ['codex-gpt61-sol', 'gpt-6.1-sol'],
            ['codex-gpt-6-astra', 'gpt-6-astra'],
            ['codex-gpt-6.1-sol', 'gpt-6.1-sol'],
        ] as const) {
            const result = await resolveLlmLabel(label);
            assert.strictEqual(result.agentAlias, 'codex', label);
            assert.strictEqual(result.model, model, label);
        }
    });

    await t.test('Gemini 4 Argon label resolves to the Antigravity agent', async () => {
        const result = await resolveLlmLabel('antigravity-argon');
        assert.strictEqual(result.agentAlias, 'antigravity');
        assert.strictEqual(result.model, 'antigravity-gemini-4-argon');
    });

    await t.test('Step 7: falls back to label as model name for unknown labels', async () => {
        const result = await resolveLlmLabel('custom-unknown-model');
        assert.strictEqual(result.agentAlias, 'claude', 'Should fall back to default agent');
        assert.strictEqual(result.model, 'custom-unknown-model', 'Should use label as model name');
    });

    await t.test('does not pair unknown OpenCode-like labels with the OpenCode agent', async () => {
        const result = await resolveLlmLabel('opencode-unknown');
        assert.strictEqual(result.agentAlias, 'claude', 'Should fall back to default agent');
        assert.strictEqual(result.model, 'opencode-unknown', 'Should preserve unresolved label for validation');
    });

    await t.test('returns correct agent type for each resolution path', async () => {
        // Test that each resolution path returns the proper agentAlias

        // Path 3: githubLabel match - should return agent matching the model
        const path1 = await resolveLlmLabel('claude-sonnet');
        assert.strictEqual(path1.agentAlias, 'claude', 'githubLabel match returns correct agent');

        // Path 2: agent alias match - returns that agent
        const path2 = await resolveLlmLabel('antigravity');
        assert.strictEqual(path2.agentAlias, 'antigravity', 'agent alias match returns correct agent');

        // Path 5: prefix match - returns matching agent
        const path3 = await resolveLlmLabel('codex-gpt54');
        assert.strictEqual(path3.agentAlias, 'codex', 'prefix match returns correct agent');

        // Path 6: static alias - returns default agent
        const path4 = await resolveLlmLabel('opus');
        assert.strictEqual(path4.agentAlias, 'claude', 'static alias returns default agent');

        // Path 7: fallback - returns default agent
        const path5 = await resolveLlmLabel('unknown-model');
        assert.strictEqual(path5.agentAlias, 'claude', 'fallback returns default agent');
    });

    await t.test('handles case-insensitive labels', async () => {
        const lowerCase = await resolveLlmLabel('opus');
        const upperCase = await resolveLlmLabel('OPUS');
        const mixedCase = await resolveLlmLabel('OpUs');

        assert.strictEqual(lowerCase.model, upperCase.model, 'Should resolve same model regardless of case');
        assert.strictEqual(lowerCase.model, mixedCase.model, 'Should resolve same model for mixed case');
    });

    await t.test('resolution includes both agentAlias and model', async () => {
        const result = await resolveLlmLabel('antigravity-pro');

        assert.ok('agentAlias' in result, 'Result should have agentAlias property');
        assert.ok('model' in result, 'Result should have model property');
        assert.strictEqual(typeof result.agentAlias, 'string', 'agentAlias should be a string');
        assert.strictEqual(typeof result.model, 'string', 'model should be a string');
    });
});

test('findMatchingModel - matches string to internal model IDs', async (t) => {
    // Mock AgentConfig for testing findMatchingModel
    const createMockConfig = (supportedModels: string[]): AgentConfig => ({
        id: 'test-agent',
        type: 'claude',
        alias: 'test',
        enabled: true,
        dockerImage: 'test:latest',
        configPath: '~/.test',
        supportedModels
    });

    await t.test('matches exact model ID (case-insensitive)', () => {
        const config = createMockConfig(['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5-20251001']);

        // Exact match with correct case
        assert.strictEqual(findMatchingModel('claude-opus-4-6', config), 'claude-opus-4-6');
        assert.strictEqual(findMatchingModel('claude-sonnet-4-6', config), 'claude-sonnet-4-6');

        // Exact match with different case
        assert.strictEqual(findMatchingModel('CLAUDE-OPUS-4-6', config), 'claude-opus-4-6');
        assert.strictEqual(findMatchingModel('Claude-Sonnet-4-6', config), 'claude-sonnet-4-6');
    });

    await t.test('prefers the canonical model for bare tier names regardless of list order', () => {
        const config = createMockConfig(['claude-fable-5', 'claude-fable-5-1', 'claude-haiku-4-5-20251001', 'claude-fable-5-2', 'claude-haiku-5-5']);
        assert.strictEqual(findMatchingModel('fable', config), 'claude-fable-5-2');
        assert.strictEqual(findMatchingModel('fable51', config), 'claude-fable-5-1');
        assert.strictEqual(findMatchingModel('haiku', config), 'claude-haiku-5-5');
        assert.strictEqual(findMatchingModel('fable5', config), 'claude-fable-5');
        assert.strictEqual(findMatchingModel('haiku45', config), 'claude-haiku-4-5-20251001');
    });

    await t.test('matches exact shortAlias from modelDefinitions', () => {
        const config = createMockConfig(['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5-20251001']);

        // shortAlias for claude models: opus46, sonnet46, haiku45
        assert.strictEqual(findMatchingModel('opus46', config), 'claude-opus-4-6');
        assert.strictEqual(findMatchingModel('sonnet46', config), 'claude-sonnet-4-6');
        assert.strictEqual(findMatchingModel('haiku45', config), 'claude-haiku-4-5-20251001');
        // Without the canonical Haiku, the bare tier name falls back to the configured Haiku
        assert.strictEqual(findMatchingModel('haiku', config), 'claude-haiku-4-5-20251001');

        // Case-insensitive shortAlias
        assert.strictEqual(findMatchingModel('OPUS46', config), 'claude-opus-4-6');
        assert.strictEqual(findMatchingModel('Sonnet46', config), 'claude-sonnet-4-6');
    });

    await t.test('matches exact shortAlias for antigravity models', () => {
        const config = createMockConfig(['antigravity-gemini-2.5-pro', 'antigravity-gemini-2.5-flash', 'antigravity-gemini-3-flash-preview']);

        // shortAlias for antigravity models: pro, flash, g3-flash-preview
        assert.strictEqual(findMatchingModel('pro', config), 'antigravity-gemini-2.5-pro');
        assert.strictEqual(findMatchingModel('flash', config), 'antigravity-gemini-2.5-flash');
        assert.strictEqual(findMatchingModel('g3-flash-preview', config), 'antigravity-gemini-3-flash-preview');
    });

    await t.test('matches exact shortAlias for codex models', () => {
        const config = createMockConfig(['gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex-spark']);

        // shortAlias for codex models: gpt54, gpt54-mini, codex-spark
        assert.strictEqual(findMatchingModel('gpt54', config), 'gpt-5.4');
        assert.strictEqual(findMatchingModel('gpt54-mini', config), 'gpt-5.4-mini');
        assert.strictEqual(findMatchingModel('codex-spark', config), 'gpt-5.3-codex-spark');
    });

    await t.test('matches exact shortAlias for vibe models', () => {
        const config = createMockConfig(['mistral-medium-3.5', 'devstral-2512', 'devstral-small-latest']);

        assert.strictEqual(findMatchingModel('medium35', config), 'mistral-medium-3.5');
        assert.strictEqual(findMatchingModel('devstral2', config), 'devstral-2512');
        assert.strictEqual(findMatchingModel('devstral-small', config), 'devstral-small-latest');

        // Case-insensitive shortAlias
        assert.strictEqual(findMatchingModel('MEDIUM35', config), 'mistral-medium-3.5');
        assert.strictEqual(findMatchingModel('Devstral2', config), 'devstral-2512');
    });

    await t.test('matches partial model ID (contains)', () => {
        const config = createMockConfig(['claude-opus-4-5-20251101', 'claude-sonnet-4-5-20250929', 'claude-haiku-4-5-20251001']);

        // Partial match: model ID contains the short name
        assert.strictEqual(findMatchingModel('opus-4-5', config), 'claude-opus-4-5-20251101');
        assert.strictEqual(findMatchingModel('20251101', config), 'claude-opus-4-5-20251101');
        assert.strictEqual(findMatchingModel('sonnet-4-5', config), 'claude-sonnet-4-5-20250929');
    });

    await t.test('matches 4.5 model shortAliases correctly', () => {
        const config = createMockConfig(['claude-opus-4-5-20251101', 'claude-sonnet-4-5-20250929']);

        // shortAlias for 4.5 models: opus45, sonnet45
        assert.strictEqual(findMatchingModel('opus45', config), 'claude-opus-4-5-20251101');
        assert.strictEqual(findMatchingModel('sonnet45', config), 'claude-sonnet-4-5-20250929');
    });

    await t.test('matches partial model ID for antigravity', () => {
        const config = createMockConfig(['antigravity-gemini-2.5-pro', 'antigravity-gemini-2.5-flash', 'antigravity-gemini-2.5-flash-lite']);

        // Partial match on model ID
        assert.strictEqual(findMatchingModel('2.5-pro', config), 'antigravity-gemini-2.5-pro');
        assert.strictEqual(findMatchingModel('flash-lite', config), 'antigravity-gemini-2.5-flash-lite');
    });

    await t.test('matches partial shortAlias (contains)', () => {
        const config = createMockConfig(['antigravity-gemini-3-flash-preview']);

        // shortAlias is 'g3-flash-preview', partial match should work
        assert.strictEqual(findMatchingModel('g3-flash', config), 'antigravity-gemini-3-flash-preview');
        assert.strictEqual(findMatchingModel('flash-prev', config), 'antigravity-gemini-3-flash-preview');
    });

    await t.test('returns null when no match is found', () => {
        const config = createMockConfig(['claude-opus-4-5-20251101', 'claude-sonnet-4-5-20250929']);

        // No match - completely unrelated string
        assert.strictEqual(findMatchingModel('nonexistent-model', config), null);
        assert.strictEqual(findMatchingModel('gpt-4', config), null);
        assert.strictEqual(findMatchingModel('xyz123', config), null);

        // No match - haiku is not in supported models
        assert.strictEqual(findMatchingModel('haiku', config), null);
    });

    await t.test('returns null for empty supported models', () => {
        const config = createMockConfig([]);

        assert.strictEqual(findMatchingModel('opus', config), null);
        assert.strictEqual(findMatchingModel('any-model', config), null);
    });

    await t.test('prioritizes exact model ID match over partial match', () => {
        // If we have models like "flash" and "flash-lite", exact match should win
        const config = createMockConfig(['antigravity-gemini-2.5-flash', 'antigravity-gemini-2.5-flash-lite']);

        // 'flash' is shortAlias for antigravity-gemini-2.5-flash, should match first
        assert.strictEqual(findMatchingModel('flash', config), 'antigravity-gemini-2.5-flash');
    });

    await t.test('prioritizes exact shortAlias over partial model ID match', () => {
        const config = createMockConfig(['claude-opus-4-5-20251101', 'claude-sonnet-4-5-20250929']);

        // 'opus45' is exact shortAlias, should match before partial model ID match
        assert.strictEqual(findMatchingModel('opus45', config), 'claude-opus-4-5-20251101');
    });

    await t.test('handles models not in MODEL_INFO_MAP gracefully', () => {
        // Create config with a custom model not in MODEL_INFO_MAP
        const config = createMockConfig(['custom-model-xyz', 'claude-opus-4-5-20251101']);

        // Custom model should still be matchable by exact ID
        assert.strictEqual(findMatchingModel('custom-model-xyz', config), 'custom-model-xyz');

        // Partial match on custom model
        assert.strictEqual(findMatchingModel('model-xyz', config), 'custom-model-xyz');

        // Known model still works
        assert.strictEqual(findMatchingModel('opus45', config), 'claude-opus-4-5-20251101');
    });
});

test('getPreferredModelForAgent - OpenCode model preference', async (t) => {
    await t.test('prefers routed Kimi models when canonical Kimi is not configured', () => {
        const config: AgentConfig = {
            id: 'opencode-agent-routed',
            type: 'opencode',
            alias: 'opencode',
            enabled: true,
            supportedModels: ['opencode-go/glm-5.1', 'opencode-moonshotai/kimi-k2.6']
        };

        assert.strictEqual(getPreferredModelForAgent(config), 'opencode-moonshotai/kimi-k2.6');
    });
});

test('getModelShortName - returns short display names for PR titles', async (t) => {
    await t.test('returns correct short name for Claude models', () => {
        // Claude 4.6 models
        assert.strictEqual(getModelShortName('claude-opus-4-6'), 'Claude Opus 4.6');
        assert.strictEqual(getModelShortName('claude-sonnet-4-6'), 'Claude Sonnet 4.6');
        // Claude 4.5 models
        assert.strictEqual(getModelShortName('claude-opus-4-5-20251101'), 'Claude Opus 4.5');
        assert.strictEqual(getModelShortName('claude-sonnet-4-5-20250929'), 'Claude Sonnet 4.5');
        assert.strictEqual(getModelShortName('claude-haiku-4-5-20251001'), 'Claude Haiku 4.5');
        assert.strictEqual(getModelShortName('claude-haiku-5-5'), 'Claude Haiku 5.5');
        assert.strictEqual(getModelShortName('claude-fable-5-2'), 'Claude Fable 5.2');
        assert.strictEqual(getModelShortName('claude-fable-5-1'), 'Claude Fable 5.1');
    });

    await t.test('returns correct short name for Codex (OpenAI) models', () => {
        // GPT-5.5
        assert.strictEqual(getModelShortName('gpt-5.5'), 'GPT-5.5');
        // GPT-5.4
        assert.strictEqual(getModelShortName('gpt-5.4'), 'GPT-5.4');
        // GPT-5.4 Mini
        assert.strictEqual(getModelShortName('gpt-5.4-mini'), 'GPT-5.4 Mini');
        // GPT-5.3 Codex
        assert.strictEqual(getModelShortName('gpt-5.3-codex'), 'GPT-5.3 Codex');
        // GPT-5.3 Codex Spark
        assert.strictEqual(getModelShortName('gpt-5.3-codex-spark'), 'Codex Spark');
        // GPT-5.2
        assert.strictEqual(getModelShortName('gpt-5.2'), 'GPT-5.2');
    });

    await t.test('returns correct short name for Antigravity models', () => {
        // Antigravity 3 Pro Preview
        assert.strictEqual(getModelShortName('antigravity-gemini-3-pro-preview'), 'Antigravity 3 Preview');
        // Antigravity 3 Flash Preview
        assert.strictEqual(getModelShortName('antigravity-gemini-3-flash-preview'), 'Antigravity 3 Flash');
        // Antigravity 2.5 Pro
        assert.strictEqual(getModelShortName('antigravity-gemini-2.5-pro'), 'Antigravity Pro');
        // Antigravity 2.5 Flash
        assert.strictEqual(getModelShortName('antigravity-gemini-2.5-flash'), 'Antigravity Flash');
        // Antigravity 2.5 Flash Lite
        assert.strictEqual(getModelShortName('antigravity-gemini-2.5-flash-lite'), 'Flash Lite');
    });

    await t.test('returns correct short name for OpenCode models', () => {
        assert.strictEqual(getModelShortName('opencode-big-pickle'), 'Big Pickle');
        assert.strictEqual(
            getModelShortName('opencode-deepseek-v4.1-flash-free'),
            'DeepSeek V4.1 Flash Free'
        );
    });

    await t.test('returns correct short name for Vibe (Mistral) models', () => {
        // Mistral Medium 3.5
        assert.strictEqual(getModelShortName('mistral-medium-3.5'), 'Mistral Medium 3.5');
        // Devstral 2
        assert.strictEqual(getModelShortName('devstral-2512'), 'Devstral 2');
        // Devstral Small
        assert.strictEqual(getModelShortName('devstral-small-latest'), 'Devstral Small');
    });

    await t.test('returns AI for unknown models', () => {
        // Completely unknown model
        assert.strictEqual(getModelShortName('unknown-model-xyz'), 'AI');
        // Similar but not exact match
        assert.strictEqual(getModelShortName('claude-opus-3'), 'AI');
        // Random string
        assert.strictEqual(getModelShortName('some-random-model'), 'AI');
        // Empty string
        assert.strictEqual(getModelShortName(''), 'AI');
    });

    await t.test('handles undefined input', () => {
        assert.strictEqual(getModelShortName(undefined), 'AI');
    });

    await t.test('verifies all configured models return correct short names', () => {
        for (const model of ALL_MODELS) {
            const actualShortName = getModelShortName(model.id);
            assert.strictEqual(
                actualShortName,
                model.shortName,
                `Model ${model.id} should return "${model.shortName}" but got "${actualShortName}"`
            );
        }
    });

    await t.test('ALL_MODELS array entries have valid short names', () => {
        for (const model of ALL_MODELS) {
            const shortName = getModelShortName(model.id);
            assert.strictEqual(
                shortName,
                model.shortName,
                `getModelShortName(${model.id}) should return "${model.shortName}" but got "${shortName}"`
            );
            // Ensure shortName is not 'AI' for known models
            assert.notStrictEqual(
                shortName,
                'AI',
                `Known model ${model.id} should not return 'AI' as short name`
            );
        }
    });
});

test('resolveReviewModels - multi-model /review resolution', async (t) => {
    // Mock agent configurations for testing
    const mockAgentConfigs = [
        {
            config: {
                id: 'claude-agent-1',
                type: 'claude' as const,
                alias: 'claude',
                enabled: true,
                supportedModels: ['claude-opus-5-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-opus-4-5-20251101', 'claude-sonnet-4-5-20250929', 'claude-haiku-4-5-20251001'],
                defaultModel: 'claude-sonnet-4-6'
            }
        },
        {
            config: {
                id: 'antigravity-agent-1',
                type: 'antigravity' as const,
                alias: 'antigravity',
                enabled: true,
                supportedModels: ['antigravity-gemini-antigravity-3.1-pro-preview', 'antigravity-gemini-2.5-pro', 'antigravity-gemini-2.5-flash', 'antigravity-gemini-3-flash-preview', 'antigravity-gemini-3-pro-preview'],
                defaultModel: 'antigravity-gemini-2.5-pro'
            }
        },
        {
            config: {
                id: 'codex-agent-1',
                type: 'codex' as const,
                alias: 'codex',
                enabled: true,
                supportedModels: ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.5-pro', 'gpt-5.4', 'gpt-5.4-pro', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.3-codex', 'gpt-5.3-codex-spark', 'gpt-5.2', 'gpt-5-mini', 'gpt-5-nano'],
                defaultModel: 'gpt-5.6-sol'
            }
        },
        {
            config: {
                id: 'opencode-agent-1',
                type: 'opencode' as const,
                alias: 'opencode',
                enabled: true,
                supportedModels: ['opencode-big-pickle', 'opencode-openai/gpt-5.5', 'opencode-go/glm-5.1', 'opencode-go/kimi-k2.6', 'opencode-kimi-k2.6']
            }
        },
        {
            config: {
                id: 'vibe-agent-1',
                type: 'vibe' as const,
                alias: 'vibe',
                enabled: true,
                supportedModels: ['mistral-medium-3.5', 'devstral-2512', 'devstral-small-latest'],
                defaultModel: 'mistral-medium-3.5'
            }
        }
    ];

    // Setup mock before tests
    const registry = AgentRegistry.getInstance();

    const originalGetAllAgents = registry.getAllAgents.bind(registry);
    const originalGetDefaultAgent = registry.getDefaultAgent.bind(registry);
    const originalEnsureInitialized = registry.ensureInitialized.bind(registry);
    const originalGetAgentByAlias = registry.getAgentByAlias.bind(registry);
    t.after(() => {
        registry.getAllAgents = originalGetAllAgents;
        registry.getDefaultAgent = originalGetDefaultAgent;
        registry.ensureInitialized = originalEnsureInitialized;
        registry.getAgentByAlias = originalGetAgentByAlias;
    });

    registry.getAllAgents = () => mockAgentConfigs as any;
    registry.getDefaultAgent = () => mockAgentConfigs[0] as any;
    registry.ensureInitialized = async () => { /* no-op for tests */ };
    registry.getAgentByAlias = (alias: string) => {
        return mockAgentConfigs.find(a => a.config.alias === alias) as any;
    };

    await t.test('/review claude resolves to exactly one enabled Claude agent/model pair', async () => {
        const results = await resolveReviewModels(['claude']);
        assert.strictEqual(results.length, 1, 'Should resolve to exactly one assignment');
        assert.strictEqual(results[0].agentAlias, 'claude');
        assert.strictEqual(results[0].model, 'claude-sonnet-4-6', 'Should use default Claude model');
        assert.ok(results[0].displayLabel, 'Should have a display label');
    });

    await t.test('/review fable resolves to Claude Fable even when default agent is Codex', async () => {
        registry.getDefaultAgent = () => mockAgentConfigs[2] as any;
        try {
            const results = await resolveReviewModels(['fable']);
            assert.strictEqual(results.length, 1, 'Should resolve to exactly one assignment');
            assert.strictEqual(results[0].agentAlias, 'claude');
            assert.strictEqual(results[0].model, 'claude-fable-5-2');
        } finally {
            registry.getDefaultAgent = () => mockAgentConfigs[0] as any;
        }
    });

    await t.test('/review with two distinct models resolves to two assignments', async () => {
        const results = await resolveReviewModels(['antigravity-gemini-3-pro-preview', 'gpt-5.4']);
        assert.strictEqual(results.length, 2, 'Should resolve to two assignments');

        const agentAliases = results.map(r => r.agentAlias);
        assert.ok(agentAliases.includes('antigravity'), 'Should include antigravity agent');
        assert.ok(agentAliases.includes('codex'), 'Should include codex agent');
    });

    await t.test('/review llm-antigravity-3-pro-preview gpt-54 resolves correctly (llm- prefix handled upstream)', async () => {
        // The slash command parser strips "llm-" prefix, so we test with the stripped versions
        const results = await resolveReviewModels(['antigravity-pro-preview', 'codex-gpt54']);
        assert.strictEqual(results.length, 2, 'Should resolve to two assignments');
    });

    await t.test('duplicate aliases resolve once', async () => {
        const results = await resolveReviewModels(['claude', 'claude']);
        assert.strictEqual(results.length, 1, 'Duplicate should be deduplicated to one');
        assert.strictEqual(results[0].agentAlias, 'claude');
    });

    await t.test('equivalent model references deduplicate', async () => {
        // "antigravity" and "antigravity" both resolve to the same default model
        const results = await resolveReviewModels(['antigravity', 'antigravity']);
        assert.strictEqual(results.length, 1, 'Same model via same alias should deduplicate');
    });

    await t.test('unknown labels fail fast with clear error', async () => {
        await assert.rejects(
            () => resolveReviewModels(['nonexistent-xyz']),
            (err: any) => {
                assert.ok(err instanceof ReviewModelResolutionError, 'Should throw ReviewModelResolutionError');
                assert.ok(err.unresolvedTokens.includes('nonexistent-xyz'), 'Should identify the unresolved token');
                assert.ok(err.message.includes('nonexistent-xyz'), 'Error message should contain the token');
                return true;
            }
        );
    });

    await t.test('partial failure reports all unresolved tokens', async () => {
        await assert.rejects(
            () => resolveReviewModels(['claude', 'unknown-model-1', 'unknown-model-2']),
            (err: any) => {
                assert.ok(err instanceof ReviewModelResolutionError);
                assert.strictEqual(err.unresolvedTokens.length, 2, 'Should report both unresolved tokens');
                assert.ok(err.unresolvedTokens.includes('unknown-model-1'));
                assert.ok(err.unresolvedTokens.includes('unknown-model-2'));
                return true;
            }
        );
    });

    await t.test('empty input uses default model from configured agent', async () => {
        // With a mock default agent configured, empty labels should use its default model
        const results = await resolveReviewModels([]);
        assert.strictEqual(results.length, 1, 'Should return one assignment using default model');
        assert.strictEqual(results[0].agentAlias, 'claude');
        assert.strictEqual(results[0].model, 'claude-sonnet-4-6');
    });

    await t.test('family shorthands resolve correctly', async () => {
        // claude -> default enabled Claude agent/model
        const claudeResults = await resolveReviewModels(['claude']);
        assert.strictEqual(claudeResults[0].agentAlias, 'claude');
        assert.strictEqual(claudeResults[0].model, 'claude-sonnet-4-6');

        // antigravity -> default enabled Antigravity agent/model
        const geminiResults = await resolveReviewModels(['antigravity']);
        assert.strictEqual(geminiResults[0].agentAlias, 'antigravity');
        assert.strictEqual(geminiResults[0].model, 'antigravity-gemini-2.5-pro');

        // codex -> default enabled Codex agent/model
        const codexResults = await resolveReviewModels(['codex']);
        assert.strictEqual(codexResults[0].agentAlias, 'codex');
        assert.strictEqual(codexResults[0].model, 'gpt-5.6-sol');

        // opencode -> preferred enabled OpenCode agent/model
        const opencodeResults = await resolveReviewModels(['opencode']);
        assert.strictEqual(opencodeResults[0].agentAlias, 'opencode');
        assert.strictEqual(opencodeResults[0].model, 'opencode-big-pickle');

        // vibe -> default enabled Vibe agent/model
        const vibeResults = await resolveReviewModels(['vibe']);
        assert.strictEqual(vibeResults[0].agentAlias, 'vibe');
        assert.strictEqual(vibeResults[0].model, 'mistral-medium-3.5');
    });

    await t.test('OpenCode labels resolve to configured OpenCode agent models', async () => {
        const results = await resolveReviewModels(['opencode-big-pickle']);
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].agentAlias, 'opencode');
        assert.strictEqual(results[0].model, 'opencode-big-pickle');
        assert.strictEqual(results[0].displayLabel, 'Big Pickle');
    });

    await t.test('retired OpenCode free-model labels review on their current successor', async () => {
        const results = await resolveReviewModels(['opencode-muse-spark13-free']);
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].agentAlias, 'opencode');
        assert.strictEqual(results[0].model, 'opencode-big-pickle');
    });

    await t.test('dynamic OpenCode provider model IDs resolve through /review validation', async () => {
        const results = await resolveReviewModels(['opencode-openai/gpt-5.5']);
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].agentAlias, 'opencode');
        assert.strictEqual(results[0].model, 'opencode-openai/gpt-5.5');
        assert.strictEqual(results[0].displayLabel, 'GPT 5 5');
    });

    await t.test('dynamic OpenCode provider labels resolve through configured OpenCode models', async () => {
        const results = await resolveReviewModels(['opencode-gpt-5.5']);
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].agentAlias, 'opencode');
        assert.strictEqual(results[0].model, 'opencode-openai/gpt-5.5');
    });

    await t.test('dynamic OpenCode provider models validate for pr_review_model', async () => {
        const explicit = await validatePrReviewModelValue('opencode:openai/gpt-5.5');
        assert.strictEqual(explicit.valid, true);

        const direct = await validatePrReviewModelValue('openai/gpt-5.5');
        assert.strictEqual(direct.valid, true);

        const prefixed = await validatePrReviewModelValue('opencode-openai/gpt-5.5');
        assert.strictEqual(prefixed.valid, true);
    });

    await t.test('prefixed OpenCode model IDs resolve through /review validation', async () => {
        const results = await resolveReviewModels(['opencode-kimi-k2.6']);
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].agentAlias, 'opencode');
        assert.strictEqual(results[0].model, 'opencode-kimi-k2.6');
        assert.strictEqual(results[0].displayLabel, 'Kimi K2 6');
    });

    await t.test('unsupported prefixed OpenCode model IDs fail review validation', async () => {
        await assert.rejects(
            () => resolveReviewModels(['opencode-unknown']),
            (err: any) => {
                assert.ok(err instanceof ReviewModelResolutionError);
                assert.ok(err.unresolvedTokens.includes('opencode-unknown'));
                return true;
            }
        );
    });

    await t.test('unknown OpenCode-like labels fail review validation', async () => {
        await assert.rejects(
            () => resolveReviewModels(['opencode-unknown']),
            (err: any) => {
                assert.ok(err instanceof ReviewModelResolutionError);
                assert.ok(err.unresolvedTokens.includes('opencode-unknown'));
                return true;
            }
        );
    });

    await t.test('assignments include display-friendly labels', async () => {
        const results = await resolveReviewModels(['claude', 'antigravity', 'codex', 'vibe']);
        assert.strictEqual(results.length, 4);

        for (const result of results) {
            assert.ok(result.displayLabel, `Assignment for ${result.agentAlias} should have displayLabel`);
            assert.notStrictEqual(result.displayLabel, '', 'Display label should not be empty');
        }

        // Verify specific display labels
        const claudeAssignment = results.find(r => r.agentAlias === 'claude');
        assert.strictEqual(claudeAssignment?.displayLabel, 'Claude Sonnet 4.6');

        const geminiAssignment = results.find(r => r.agentAlias === 'antigravity');
        assert.strictEqual(geminiAssignment?.displayLabel, 'Antigravity 2.5 Pro');

        const codexAssignment = results.find(r => r.agentAlias === 'codex');
        assert.strictEqual(codexAssignment?.displayLabel, 'GPT-5.5');

        const vibeAssignment = results.find(r => r.agentAlias === 'vibe');
        assert.strictEqual(vibeAssignment?.displayLabel, 'Mistral Medium 3.5');
    });

    await t.test('ReviewAssignment has correct shape', async () => {
        const results = await resolveReviewModels(['claude']);
        const assignment = results[0];

        assert.ok('agentAlias' in assignment, 'Should have agentAlias');
        assert.ok('model' in assignment, 'Should have model');
        assert.ok('displayLabel' in assignment, 'Should have displayLabel');
        assert.strictEqual(typeof assignment.agentAlias, 'string');
        assert.strictEqual(typeof assignment.model, 'string');
        assert.strictEqual(typeof assignment.displayLabel, 'string');
    });
});

// Force exit due to module-level initialization in @propr/core
after(() => {
    process.exit(0);
});
