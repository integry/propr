import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert';
import { claudeModelRetirement, claudeRetainedModelForLabel, currentClaudeModel, isClaudeModelRetired } from '../packages/shared/src/claudeCompatibility.ts';
import { OPENCODE_RETIRED_MODEL_ALIASES, OPENCODE_RETIRED_MODEL_ROUTES, currentOpenCodeModel, retiredOpenCodeModelLabel } from '../packages/shared/src/openCodeCompatibility.ts';
import { PI_RETIRED_MODEL_ALIASES, PI_RETIRED_MODEL_ROUTES, currentPiModel } from '../packages/shared/src/piCompatibility.ts';
import { AGENT_DEFAULTS, AGENT_MODELS, ALL_MODELS, ANTIGRAVITY_MODELS, ANTIGRAVITY_RETAINED_MODELS, CLAUDE_MODELS, CODEX_MODELS, MODEL_INFO_MAP, OPENCODE_MODELS, PI_MODELS, VIBE_MODELS } from '../packages/shared/src/modelDefinitions.ts';
import { ANTIGRAVITY_COMPATIBILITY_ALIASES, ANTIGRAVITY_COMPATIBILITY_ROUTES, agentSupportsSavedModel, currentAntigravityModel, getModelInfoWithAntigravityCompatibility } from '../packages/shared/src/antigravityCompatibility.ts';
import { getReasoningLevelsForAgentType } from '../packages/shared/src/reasoningLevels.ts';
import { buildAgentModelLlmLabel } from '../packages/shared/src/labelUtils.ts';
import { AGENT_DEFAULT_VERSIONS } from '../packages/core/src/agents/version/types.ts';

test('selectable model IDs and GitHub labels belong to exactly one agent catalog', () => {
    const ids = new Set<string>();
    const labels = new Set<string>();
    for (const [agent, models] of Object.entries(AGENT_MODELS)) {
        for (const { id, githubLabel } of models) {
            assert.ok(!ids.has(id), `Duplicate model ID in ${agent}: ${id}`);
            assert.ok(!labels.has(githubLabel), `Duplicate GitHub label in ${agent}: ${githubLabel}`);
            ids.add(id);
            labels.add(githubLabel);
        }
    }
});

test('Mistral Medium uses the OpenRouter pricing model ID', () => {
    assert.strictEqual(
        MODEL_INFO_MAP['mistral-medium-3.5']?.openRouterId,
        'mistralai/mistral-medium-3-5'
    );
});

test('Vibe catalog matches the current hosted model set', () => {
    assert.deepStrictEqual(VIBE_MODELS.map(model => model.id), ['mistral-medium-3.5', 'zai-glm-5-4', 'zai-glm-5-3']);
    assert.strictEqual(MODEL_INFO_MAP['devstral-small'], undefined);
});

test('GPT-5.6 Codex models are in the catalog with labels and OpenRouter IDs', () => {
    const expectedModels = [
        ['gpt-5.6-sol', 'llm-codex-gpt56-sol'],
        ['gpt-5.6-terra', 'llm-codex-gpt56-terra'],
        ['gpt-5.6-luna', 'llm-codex-gpt56-luna'],
    ] as const;

    for (const [modelId, githubLabel] of expectedModels) {
        assert.strictEqual(MODEL_INFO_MAP[modelId]?.openRouterId, `openai/${modelId}`);
        assert.strictEqual(MODEL_INFO_MAP[modelId]?.githubLabel, githubLabel);
        assert.strictEqual(MODEL_INFO_MAP[modelId]?.minAgentVersion, '0.144.0');
        assert.strictEqual(MODEL_INFO_MAP[modelId]?.contextWindow, '1.05M');
        assert.strictEqual(MODEL_INFO_MAP[modelId]?.maxTokens, 1050000);
    }
});

test('current GPT-6 Codex models are in the catalog with runtime requirements', () => {
    const expectedModels = [
        // GPT-6.3 Astra is bundled from Codex 0.177.0, its minimal_client_version
        ['gpt-6.3-astra', 'llm-codex-astra', '0.177.0'],
        // GPT-6.2 Astra and Sol are bundled from Codex 0.170.0 but also run on
        // 0.169.0 for signed-in accounts (verified 2026-11-17)
        ['gpt-6.2-astra', 'llm-codex-gpt62-astra', '0.169.0'],
        ['gpt-6.2-sol', 'llm-codex-gpt62-sol', '0.169.0'],
        ['gpt-6-astra', 'llm-codex-gpt6-astra', '0.153.1'],
        ['gpt-6.1-sol', 'llm-codex-gpt61-sol', '0.153.0'],
        // GPT-6.1 Terra first ships in the models.json bundled with Codex 0.165.0
        ['gpt-6.1-terra', 'llm-codex-gpt61-terra', '0.165.0'],
        ['gpt-6-sol', 'llm-codex-gpt6-sol', '0.155.0'],
        ['gpt-6-luna', 'llm-codex-gpt6-luna', '0.155.0'],
    ] as const;

    for (const [modelId, githubLabel, minAgentVersion] of expectedModels) {
        assert.ok(CODEX_MODELS.some(model => model.id === modelId));
        assert.strictEqual(MODEL_INFO_MAP[modelId]?.openRouterId, `openai/${modelId}`);
        assert.strictEqual(MODEL_INFO_MAP[modelId]?.githubLabel, githubLabel);
        assert.strictEqual(MODEL_INFO_MAP[modelId]?.minAgentVersion, minAgentVersion);
        assert.strictEqual(MODEL_INFO_MAP[modelId]?.contextWindow, '1.05M');
        assert.strictEqual(MODEL_INFO_MAP[modelId]?.maxTokens, 1050000);
    }
});

test('Claude Opus 5.6 leads the Claude catalog as the default Claude model', () => {
    assert.strictEqual(CLAUDE_MODELS[0]?.id, 'claude-opus-5-6');
    assert.strictEqual(AGENT_DEFAULTS.claude.defaultModels[0], 'claude-opus-5-6');
    assert.strictEqual(MODEL_INFO_MAP['claude-opus-5-6']?.githubLabel, 'llm-claude-opus56');
    assert.strictEqual(MODEL_INFO_MAP['claude-opus-5-6']?.shortAlias, 'opus56');
    assert.strictEqual(MODEL_INFO_MAP['claude-opus-5-6']?.openRouterId, 'anthropic/claude-opus-5.6');
    assert.strictEqual(MODEL_INFO_MAP['claude-opus-5-6']?.contextWindow, '1M');
    assert.strictEqual(MODEL_INFO_MAP['claude-opus-5-6']?.maxTokens, 1000000);
    // Claude Code 2.1.354 (first to list 5.6) is not on npm `stable` yet, so the
    // 5.6 models record the pinned CLI instead of a newer, non-stable release.
    assert.strictEqual(MODEL_INFO_MAP['claude-opus-5-6']?.minAgentVersion, AGENT_DEFAULTS.claude.defaultCliVersion);
    assert.strictEqual(MODEL_INFO_MAP['claude-sonnet-5-6']?.minAgentVersion, AGENT_DEFAULTS.claude.defaultCliVersion);
});

test('Claude Opus 5.5 stays selectable as a legacy model', () => {
    const ids = CLAUDE_MODELS.map(model => model.id);
    assert.ok(ids.indexOf('claude-opus-5-5') > ids.indexOf('claude-haiku-5-5'), 'folded after the current tier');
    assert.strictEqual(MODEL_INFO_MAP['claude-opus-5-5']?.githubLabel, 'llm-claude-opus55');
    assert.strictEqual(MODEL_INFO_MAP['claude-opus-5-5']?.shortAlias, 'opus55');
    assert.strictEqual(MODEL_INFO_MAP['claude-opus-5-5']?.openRouterId, 'anthropic/claude-opus-5.5');
    assert.strictEqual(MODEL_INFO_MAP['claude-opus-5-5']?.contextWindow, '1M');
    assert.strictEqual(MODEL_INFO_MAP['claude-opus-5-5']?.maxTokens, 1000000);
    // Opus 5.5 shipped in Claude Code 2.1.280, so the pinned CLI must support it
    assert.strictEqual(MODEL_INFO_MAP['claude-opus-5-5']?.minAgentVersion, '2.1.280');
    assert.strictEqual(AGENT_DEFAULTS.claude.defaultCliVersion, '2.1.352');
    assert.strictEqual(AGENT_DEFAULTS.claude.defaultCliVersion, AGENT_DEFAULT_VERSIONS.claude);
});

test('Claude Fable 5.2 is the current canonical Fable model', () => {
    assert.ok(CLAUDE_MODELS.some(model => model.id === 'claude-fable-5-2'));
    assert.strictEqual(MODEL_INFO_MAP['claude-fable-5-2']?.githubLabel, 'llm-claude-fable52');
    assert.strictEqual(MODEL_INFO_MAP['claude-fable-5-2']?.shortAlias, 'fable52');
    assert.strictEqual(MODEL_INFO_MAP['claude-fable-5-2']?.openRouterId, 'anthropic/claude-fable-5.2');
    assert.strictEqual(MODEL_INFO_MAP['claude-fable-5-2']?.contextWindow, '1M');
    assert.strictEqual(MODEL_INFO_MAP['claude-fable-5-2']?.maxTokens, 1000000);
    // Fable 5.2 needs Claude Code 2.1.321, so the pinned CLI must be at least that
    assert.strictEqual(MODEL_INFO_MAP['claude-fable-5-2']?.minAgentVersion, '2.1.321');
    // It sits in the current tier, ahead of the legacy Fable 5.1
    const ids = CLAUDE_MODELS.map(model => model.id);
    assert.ok(ids.indexOf('claude-fable-5-2') < ids.indexOf('claude-haiku-5-5'));
    assert.ok(ids.indexOf('claude-fable-5-1') > ids.indexOf('claude-haiku-5-5'));
    assert.ok(ids.indexOf('claude-fable-5-1') < ids.indexOf('claude-fable-5'));
});

test('retired Claude Sonnet 4.5 leaves the catalog and runs on Sonnet 5.5', () => {
    const sonnet45 = 'claude-sonnet-4-5-20250929';
    assert.ok(!CLAUDE_MODELS.some(model => model.id === sonnet45), 'not offered for new selections');
    assert.ok(!ALL_MODELS.some(model => model.id === sonnet45));
    // Saved IDs and labels still resolve to its catalog entry and to its successor
    assert.strictEqual(MODEL_INFO_MAP[sonnet45]?.githubLabel, 'llm-claude-sonnet45');
    assert.strictEqual(MODEL_INFO_MAP[sonnet45]?.name, 'Claude Sonnet 4.5');
    assert.strictEqual(claudeRetainedModelForLabel('llm-claude-sonnet45'), sonnet45);
    assert.strictEqual(claudeRetainedModelForLabel('claude-sonnet45'), sonnet45);
    assert.strictEqual(claudeRetainedModelForLabel('llm-claude-sonnet55'), undefined);
    assert.deepStrictEqual(claudeModelRetirement(sonnet45), { id: sonnet45, retiresOn: '2026-11-30', successor: 'claude-sonnet-5-5' });
    assert.ok(CLAUDE_MODELS.some(model => model.id === claudeModelRetirement(sonnet45)!.successor));

    const before = new Date('2026-11-29T23:59:59Z');
    const on = new Date('2026-11-30T00:00:00Z');
    assert.strictEqual(isClaudeModelRetired(sonnet45, before), false);
    assert.strictEqual(currentClaudeModel(sonnet45, before), sonnet45);
    assert.strictEqual(isClaudeModelRetired(sonnet45, on), true);
    assert.strictEqual(currentClaudeModel(sonnet45, on), 'claude-sonnet-5-5');
    // Undated, agent-prefixed and mixed-case forms name the same snapshot
    assert.strictEqual(currentClaudeModel('claude-sonnet-4-5', on), 'claude-sonnet-5-5');
    assert.strictEqual(currentClaudeModel('claude:Claude-Sonnet-4-5-20250929', on), 'claude-sonnet-5-5');

    // Haiku 4.5 and Fable 5.1 are still active
    for (const active of ['claude-haiku-4-5-20251001', 'claude-fable-5-1', 'claude-sonnet-5-5']) {
        assert.strictEqual(claudeModelRetirement(active), undefined, active);
        assert.strictEqual(currentClaudeModel(active, new Date('2030-01-01T00:00:00Z')), active);
    }
});

test('Claude Opus 4.5 stays selectable until 2027-01-22, then runs on Opus 5.5', () => {
    const opus45 = 'claude-opus-4-5-20251101';
    assert.ok(CLAUDE_MODELS.some(model => model.id === opus45), 'kept in the catalog before retirement');
    assert.deepStrictEqual(claudeModelRetirement(opus45), { id: opus45, retiresOn: '2027-01-22', successor: 'claude-opus-5-5' });
    assert.ok(CLAUDE_MODELS.some(model => model.id === 'claude-opus-5-5'));
    const before = new Date('2027-01-21T23:59:59Z');
    const on = new Date('2027-01-22T00:00:00Z');
    assert.strictEqual(currentClaudeModel(opus45, before), opus45);
    assert.strictEqual(currentClaudeModel(opus45, on), 'claude-opus-5-5');
    assert.strictEqual(currentClaudeModel('claude-opus-4-5', on), 'claude-opus-5-5');
    assert.strictEqual(currentClaudeModel('claude:Claude-Opus-4-5-20251101', on), 'claude-opus-5-5');
});

test('Claude Sonnet 5.6 is the current canonical Sonnet model', () => {
    assert.ok(CLAUDE_MODELS.some(model => model.id === 'claude-sonnet-5-6'));
    assert.strictEqual(MODEL_INFO_MAP['claude-sonnet-5-6']?.githubLabel, 'llm-claude-sonnet56');
    assert.strictEqual(MODEL_INFO_MAP['claude-sonnet-5-6']?.shortAlias, 'sonnet56');
    assert.strictEqual(MODEL_INFO_MAP['claude-sonnet-5-6']?.openRouterId, 'anthropic/claude-sonnet-5.6');
    assert.strictEqual(MODEL_INFO_MAP['claude-sonnet-5-6']?.contextWindow, '1M');
    assert.strictEqual(MODEL_INFO_MAP['claude-sonnet-5-6']?.maxTokens, 1000000);
});

test('Claude Sonnet 5.5 stays selectable as a legacy model', () => {
    const ids = CLAUDE_MODELS.map(model => model.id);
    assert.ok(ids.indexOf('claude-sonnet-5-5') > ids.indexOf('claude-haiku-5-5'), 'folded after the current tier');
    assert.strictEqual(MODEL_INFO_MAP['claude-sonnet-5-5']?.githubLabel, 'llm-claude-sonnet55');
    assert.strictEqual(MODEL_INFO_MAP['claude-sonnet-5-5']?.shortAlias, 'sonnet55');
    assert.strictEqual(MODEL_INFO_MAP['claude-sonnet-5-5']?.openRouterId, 'anthropic/claude-sonnet-5.5');
    assert.strictEqual(MODEL_INFO_MAP['claude-sonnet-5-5']?.contextWindow, '1M');
    assert.strictEqual(MODEL_INFO_MAP['claude-sonnet-5-5']?.maxTokens, 1000000);
    assert.strictEqual(MODEL_INFO_MAP['claude-sonnet-5-5']?.minAgentVersion, '2.1.284');
});

test('Claude Haiku 5.5 is the current canonical Haiku model', () => {
    assert.ok(CLAUDE_MODELS.some(model => model.id === 'claude-haiku-5-5'));
    assert.strictEqual(MODEL_INFO_MAP['claude-haiku-5-5']?.githubLabel, 'llm-claude-haiku55');
    assert.strictEqual(MODEL_INFO_MAP['claude-haiku-5-5']?.shortAlias, 'haiku55');
    assert.strictEqual(MODEL_INFO_MAP['claude-haiku-5-5']?.openRouterId, 'anthropic/claude-haiku-5.5');
    assert.strictEqual(MODEL_INFO_MAP['claude-haiku-5-5']?.contextWindow, '1M');
    assert.strictEqual(MODEL_INFO_MAP['claude-haiku-5-5']?.maxTokens, 1000000);
    // Haiku 5.5 shipped in Claude Code 2.1.293, so the pinned CLI must support it
    assert.strictEqual(MODEL_INFO_MAP['claude-haiku-5-5']?.minAgentVersion, '2.1.293');
    // Haiku 4.5 keeps an explicit, versioned alias and label
    assert.strictEqual(MODEL_INFO_MAP['claude-haiku-4-5-20251001']?.shortAlias, 'haiku45');
    assert.strictEqual(MODEL_INFO_MAP['claude-haiku-4-5-20251001']?.githubLabel, 'llm-claude-haiku45');
});

test('only the canonical Claude models own the bare tier aliases', () => {
    for (const tier of ['fable', 'opus', 'sonnet', 'haiku']) {
        assert.ok(!CLAUDE_MODELS.some(model => model.shortAlias === tier), `${tier} short alias`);
        assert.ok(!CLAUDE_MODELS.some(model => model.githubLabel === `llm-claude-${tier}`), `llm-claude-${tier} label`);
    }
    assert.strictEqual(MODEL_INFO_MAP['claude-fable-5']?.shortAlias, 'fable5');
    assert.strictEqual(MODEL_INFO_MAP['claude-fable-5']?.githubLabel, 'llm-claude-fable5');
});

test('legacy Claude Fable 5.1, Opus 5, and Sonnet 5 remain supported Claude Code models', () => {
    assert.ok(CLAUDE_MODELS.some(model => model.id === 'claude-fable-5-1'));
    assert.strictEqual(MODEL_INFO_MAP['claude-fable-5-1']?.githubLabel, 'llm-claude-fable51');
    assert.strictEqual(MODEL_INFO_MAP['claude-fable-5-1']?.minAgentVersion, '2.1.257');
    assert.ok(CLAUDE_MODELS.some(model => model.id === 'claude-opus-5'));
    assert.strictEqual(MODEL_INFO_MAP['claude-opus-5']?.githubLabel, 'llm-claude-opus5');
    assert.strictEqual(MODEL_INFO_MAP['claude-opus-5']?.minAgentVersion, '2.1.219');
    assert.strictEqual(MODEL_INFO_MAP['claude-sonnet-5']?.githubLabel, 'llm-claude-sonnet5');
});

test('OpenCode catalog matches the current built-in free model set', () => {
    assert.deepStrictEqual(OPENCODE_MODELS.map(model => model.id), [
        'opencode-big-pickle',
        'opencode-deepseek-v4.1-flash-free',
        'opencode-flint-v1.1-free',
        'opencode-hy4-flash-free',
        'opencode-iceman-free',
        'opencode-mimo-v2.6-flash-free',
        'opencode-nemotron-3.5-lightning-free',
        'opencode-nemotron-3.5-super-vl-free',
    ]);
    assert.strictEqual(AGENT_DEFAULTS.opencode.defaultModels[0], 'opencode-big-pickle');
});

test('retired OpenCode free models route to a current catalog model', () => {
    const current = new Set(OPENCODE_MODELS.map(model => model.id));
    for (const [retired, successor] of Object.entries(OPENCODE_RETIRED_MODEL_ROUTES)) {
        assert.ok(!current.has(retired), `${retired} must not stay selectable`);
        assert.ok(current.has(successor), `${retired} must route to a current model, not ${successor}`);
    }
    for (const [alias, successor] of Object.entries(OPENCODE_RETIRED_MODEL_ALIASES)) {
        assert.ok(current.has(successor), alias);
        assert.ok(!OPENCODE_MODELS.some(model => `opencode-${model.shortAlias}` === alias), `${alias} must not shadow a current label`);
    }
    assert.strictEqual(currentOpenCodeModel('opencode-ling-3.0-flash-fin-free'), 'opencode-deepseek-v4.1-flash-free');
    assert.strictEqual(currentOpenCodeModel('opencode/mimo-v2.5-free'), 'opencode-mimo-v2.6-flash-free');
    assert.strictEqual(currentOpenCodeModel('opencode:opencode-nemotron-3-ultra-free'), 'opencode-nemotron-3.5-super-vl-free');
    assert.strictEqual(currentOpenCodeModel('opencode-muse-spark-1.3-contributor-free'), 'opencode-big-pickle');
    assert.strictEqual(currentOpenCodeModel('opencode-big-pickle'), 'opencode-big-pickle');
    assert.strictEqual(currentOpenCodeModel('opencode-openai/gpt-5.5'), 'opencode-openai/gpt-5.5');
    const agent = { type: 'opencode', supportedModels: ['opencode-deepseek-v4.1-flash-free'] };
    assert.ok(agentSupportsSavedModel(agent, 'opencode-ling-3.0-flash-fin-free'));
    assert.ok(!agentSupportsSavedModel(agent, 'opencode-mimo-v2.5-free'));
    assert.ok(!agentSupportsSavedModel({ type: 'claude', supportedModels: agent.supportedModels }, 'opencode-ling-3.0-flash-fin-free'));
});

test('GLM 5.3 Flash Free, no longer served by OpenCode Zen, routes to DeepSeek V4.1 Flash Free', () => {
    assert.ok(!MODEL_INFO_MAP['opencode-glm-5.3-flash-free'], 'the retired model must not stay in the catalog');
    assert.strictEqual(MODEL_INFO_MAP['opencode-deepseek-v4.1-flash-free']?.githubLabel, 'llm-opencode-deepseek-v41-flash-free');
    for (const id of ['opencode-glm-5.3-flash-free', 'opencode/glm-5.3-flash-free', 'opencode:opencode-glm-5.3-flash-free']) {
        assert.strictEqual(currentOpenCodeModel(id), 'opencode-deepseek-v4.1-flash-free', id);
    }
    assert.strictEqual(OPENCODE_RETIRED_MODEL_ALIASES['opencode-glm53-flash-free'], 'opencode-deepseek-v4.1-flash-free');
    assert.deepStrictEqual(retiredOpenCodeModelLabel('opencode-glm-5.3-flash-free'), {
        id: 'opencode-glm-5.3-flash-free', githubLabel: 'llm-opencode-glm53-flash-free',
    });
});

test('Beam Free and LongCat 2.5 Free, deprecated in the OpenCode feed, route to Big Pickle', () => {
    for (const [id, label] of [['opencode-beam-free', 'llm-opencode-beam-free'], ['opencode-longcat-2.5-free', 'llm-opencode-longcat25-free']] as const) {
        assert.ok(!MODEL_INFO_MAP[id], `${id} must not stay in the catalog`);
        assert.strictEqual(currentOpenCodeModel(id), 'opencode-big-pickle');
        assert.strictEqual(OPENCODE_RETIRED_MODEL_ALIASES[label.replace(/^llm-/, '')], 'opencode-big-pickle');
        assert.deepStrictEqual(retiredOpenCodeModelLabel(id), { id, githubLabel: label });
    }
});

test('Flint 40B Free, replaced on OpenCode Zen, routes to Flint 1.1 Free', () => {
    assert.ok(!MODEL_INFO_MAP['opencode-flint-40b-free'], 'the retired model must not stay in the catalog');
    const flint = MODEL_INFO_MAP['opencode-flint-v1.1-free'];
    assert.strictEqual(flint?.name, 'Flint 1.1 Free');
    assert.strictEqual(flint?.githubLabel, 'llm-opencode-flint11-free');
    assert.strictEqual(flint?.openRouterId, 'recursive/flint-v1.1:free');
    for (const id of ['opencode-flint-40b-free', 'opencode/flint-40b-free', 'opencode:opencode-flint-40b-free']) {
        assert.strictEqual(currentOpenCodeModel(id), 'opencode-flint-v1.1-free', id);
    }
    assert.strictEqual(OPENCODE_RETIRED_MODEL_ALIASES['opencode-flint-40b-free'], 'opencode-flint-v1.1-free');
    assert.deepStrictEqual(retiredOpenCodeModelLabel('opencode-flint-40b-free'), {
        id: 'opencode-flint-40b-free', githubLabel: 'llm-opencode-flint-40b-free',
    });
    assert.ok(agentSupportsSavedModel({ type: 'opencode', supportedModels: ['opencode-flint-v1.1-free'] }, 'opencode-flint-40b-free'));
});

test('Pi Devstral 2, retired by Mistral, is replaced by Mistral Medium 3.5 through OpenRouter', () => {
    const medium = 'pi-openrouter/mistralai/mistral-medium-3-5';
    const devstral = 'pi-openrouter/mistralai/devstral-2512';
    assert.ok(!PI_MODELS.some(model => model.id === devstral), 'Devstral 2 must not stay selectable');
    assert.ok(!MODEL_INFO_MAP[devstral]);
    assert.strictEqual(MODEL_INFO_MAP[medium]?.openRouterId, 'mistralai/mistral-medium-3-5');
    assert.strictEqual(MODEL_INFO_MAP[medium]?.githubLabel, 'llm-pi-mistral-medium35');
    assert.strictEqual(MODEL_INFO_MAP[medium]?.maxTokens, 262144);
    assert.strictEqual(currentPiModel(devstral), medium);
    assert.strictEqual(currentPiModel(`${devstral}:high`), `${medium}:high`);
    assert.strictEqual(currentPiModel(`pi:${devstral}`), `pi:${medium}`);
    assert.strictEqual(currentPiModel('pi-OpenRouter/mistralai/devstral-2512'), medium);
    assert.strictEqual(currentPiModel(medium), medium);
    assert.strictEqual(currentPiModel('pi-anthropic/claude-sonnet-5-5'), 'pi-anthropic/claude-sonnet-5-5');
    assert.strictEqual(PI_RETIRED_MODEL_ALIASES['pi-devstral2'], medium);
    const current = new Set(PI_MODELS.map(model => model.id));
    for (const [retired, successor] of Object.entries(PI_RETIRED_MODEL_ROUTES)) {
        assert.ok(!current.has(retired), retired);
        assert.ok(current.has(successor), successor);
    }
    for (const alias of Object.keys(PI_RETIRED_MODEL_ALIASES)) {
        assert.ok(!PI_MODELS.some(model => `pi-${model.shortAlias}` === alias), `${alias} must not shadow a current label`);
    }
    const agent = { type: 'pi', supportedModels: [medium] };
    assert.ok(agentSupportsSavedModel(agent, devstral));
    assert.ok(!agentSupportsSavedModel({ type: 'opencode', supportedModels: [medium] }, devstral));
});

test('GPT-6.3 Astra is the preferred Codex default', () => {
    assert.strictEqual(CODEX_MODELS[0]?.id, 'gpt-6.3-astra');
    assert.strictEqual(AGENT_DEFAULTS.codex.defaultModels[0], 'gpt-6.3-astra');
    assert.strictEqual(MODEL_INFO_MAP['gpt-6.3-astra']?.githubLabel, 'llm-codex-astra');
    assert.strictEqual(MODEL_INFO_MAP['gpt-6.3-astra']?.shortAlias, 'astra');
    assert.strictEqual(MODEL_INFO_MAP['gpt-6.3-astra']?.openRouterId, 'openai/gpt-6.3-astra');
    assert.strictEqual(MODEL_INFO_MAP['gpt-6.3-astra']?.minAgentVersion, '0.177.0');
    assert.strictEqual(AGENT_DEFAULTS.codex.defaultCliVersion, '0.179.0');
});

test('GPT-6.2 Astra stays selectable as a legacy Codex model under its versioned alias and label', () => {
    const ids = CODEX_MODELS.map(model => model.id);
    assert.ok(ids.includes('gpt-6.2-astra'));
    assert.ok(ids.indexOf('gpt-6.2-astra') > ids.indexOf('gpt-6-luna'));
    assert.strictEqual(MODEL_INFO_MAP['gpt-6.2-astra']?.shortAlias, 'gpt62-astra');
    assert.strictEqual(MODEL_INFO_MAP['gpt-6.2-astra']?.githubLabel, 'llm-codex-gpt62-astra');
    assert.ok(AGENT_DEFAULTS.codex.defaultModels.includes('gpt-6.2-astra'));
});

test('Pi GPT-6.3 Astra takes the llm-pi-astra label; Pi GPT-6.2 Astra stays as a legacy preset', () => {
    const astra63 = MODEL_INFO_MAP['pi-openai-codex/gpt-6.3-astra'];
    const astra62 = MODEL_INFO_MAP['pi-openai-codex/gpt-6.2-astra'];
    assert.strictEqual(astra63?.githubLabel, 'llm-pi-astra');
    assert.strictEqual(astra63?.shortAlias, 'astra');
    assert.strictEqual(astra63?.openRouterId, 'openai/gpt-6.3-astra');
    assert.strictEqual(astra62?.githubLabel, 'llm-pi-gpt62-astra');
    assert.strictEqual(astra62?.shortAlias, 'gpt62-astra');
    const ids = PI_MODELS.map(model => model.id);
    assert.ok(ids.indexOf('pi-openai-codex/gpt-6.2-astra') > ids.indexOf('pi-openai-codex/gpt-6.3-astra'));
    assert.strictEqual(PI_MODELS.filter(model => model.githubLabel === 'llm-pi-astra').length, 1);
});

test('Pi Claude Opus/Sonnet 5.6 lead the Pi catalog; Pi Opus/Sonnet 5.5 stay as legacy presets', () => {
    const expected = [
        ['pi-anthropic/claude-opus-5-6', 'opus56', 'llm-pi-opus56', 'anthropic/claude-opus-5.6', 'Claude Opus 5.6'],
        ['pi-anthropic/claude-sonnet-5-6', 'sonnet56', 'llm-pi-sonnet56', 'anthropic/claude-sonnet-5.6', 'Claude Sonnet 5.6'],
    ] as const;
    for (const [id, shortAlias, githubLabel, openRouterId, shortName] of expected) {
        const info = MODEL_INFO_MAP[id];
        assert.strictEqual(info?.shortAlias, shortAlias);
        assert.strictEqual(info?.githubLabel, githubLabel);
        assert.strictEqual(info?.openRouterId, openRouterId);
        assert.strictEqual(info?.shortName, shortName);
        assert.strictEqual(info?.contextWindow, '1M');
        assert.strictEqual(info?.minAgentVersion, '1.11.0');
    }
    const ids = PI_MODELS.map(model => model.id);
    assert.deepStrictEqual(ids.slice(0, 2), ['pi-anthropic/claude-opus-5-6', 'pi-anthropic/claude-sonnet-5-6']);
    for (const [legacy, alias, label] of [
        ['pi-anthropic/claude-opus-5-5', 'opus55', 'llm-pi-opus55'],
        ['pi-anthropic/claude-sonnet-5-5', 'sonnet55', 'llm-pi-sonnet55'],
    ] as const) {
        assert.ok(AGENT_DEFAULTS.pi.defaultModels.includes(legacy), `${legacy} stays selectable`);
        assert.ok(!AGENT_DEFAULTS.codex.defaultModels.includes(legacy), `${legacy} is not a Codex model`);
        assert.ok(ids.indexOf(legacy) > ids.indexOf('pi-openrouter/mistralai/mistral-medium-3-5'), `${legacy} is in the legacy section`);
        assert.strictEqual(MODEL_INFO_MAP[legacy]?.shortAlias, alias);
        assert.strictEqual(MODEL_INFO_MAP[legacy]?.githubLabel, label);
    }
});

test('Pi CLI defaults agree and support every catalog model', () => {
    assert.strictEqual(AGENT_DEFAULTS.pi.defaultCliVersion, '1.11.0');
    assert.strictEqual(AGENT_DEFAULTS.pi.defaultCliVersion, AGENT_DEFAULT_VERSIONS.pi);
    for (const { id, minAgentVersion } of PI_MODELS) {
        if (!minAgentVersion) continue;
        assert.ok(
            AGENT_DEFAULT_VERSIONS.pi.localeCompare(minAgentVersion, undefined, { numeric: true }) >= 0,
            `Pi default ${AGENT_DEFAULT_VERSIONS.pi} must be >= ${minAgentVersion} for ${id}`
        );
    }
});

test('GPT-6.2 Sol supersedes GPT-6.1 Sol; GPT-6 Astra and GPT-6.1 Sol stay as legacy entries', () => {
    const ids = CODEX_MODELS.map(model => model.id);
    assert.strictEqual(ids[1], 'gpt-6.2-sol');
    assert.strictEqual(MODEL_INFO_MAP['gpt-6.2-sol']?.shortAlias, 'gpt62-sol');
    assert.strictEqual(MODEL_INFO_MAP['gpt-6-astra']?.shortAlias, 'gpt6-astra');
    assert.strictEqual(MODEL_INFO_MAP['gpt-6-astra']?.githubLabel, 'llm-codex-gpt6-astra');
    assert.strictEqual(MODEL_INFO_MAP['gpt-6.1-sol']?.shortAlias, 'gpt61-sol');
    assert.ok(ids.indexOf('gpt-6-astra') > ids.indexOf('gpt-6-luna'));
    assert.ok(ids.indexOf('gpt-6.1-sol') > ids.indexOf('gpt-6-luna'));
    assert.strictEqual(CODEX_MODELS.filter(model => model.shortAlias === 'astra').length, 1);
    assert.ok(!ids.some(id => id.startsWith('gpt-6.2') && id.endsWith('-pro')));
});

test('Claude Code CLI default supports every catalog model', () => {
    for (const { id, minAgentVersion } of CLAUDE_MODELS) {
        if (!minAgentVersion) continue;
        assert.ok(
            AGENT_DEFAULT_VERSIONS.claude.localeCompare(minAgentVersion, undefined, { numeric: true }) >= 0,
            `Claude Code default ${AGENT_DEFAULT_VERSIONS.claude} must be >= ${minAgentVersion} for ${id}`
        );
    }
});

test('Codex CLI defaults agree and support every catalog model', () => {
    assert.strictEqual(AGENT_DEFAULTS.codex.defaultCliVersion, '0.179.0');
    assert.strictEqual(AGENT_DEFAULTS.codex.defaultCliVersion, AGENT_DEFAULT_VERSIONS.codex);
    for (const { id, minAgentVersion } of CODEX_MODELS) {
        if (!minAgentVersion) continue;
        assert.ok(
            AGENT_DEFAULT_VERSIONS.codex.localeCompare(minAgentVersion, undefined, { numeric: true }) >= 0,
            `Codex CLI default ${AGENT_DEFAULT_VERSIONS.codex} must be >= ${minAgentVersion} for ${id}`
        );
    }
});

test('discontinued Gemini 3.8 Flash is retained for reports but no longer offered or the default', () => {
    const modelId = 'antigravity-gemini-3.8-flash';
    const hydrogen = 'antigravity-gemini-4-hydrogen';
    for (const models of [ANTIGRAVITY_MODELS, AGENT_MODELS.antigravity, ALL_MODELS]) {
        assert.ok(!models.some(candidate => candidate.id === modelId));
    }
    assert.ok(!AGENT_DEFAULTS.antigravity.defaultModels.includes(modelId));
    assert.strictEqual(AGENT_DEFAULTS.antigravity.defaultModels[0], hydrogen);
    assert.strictEqual(MODEL_INFO_MAP[modelId], undefined);
    const retained = ANTIGRAVITY_RETAINED_MODELS.find(candidate => candidate.id === modelId);
    assert.strictEqual(retained?.shortName, 'Gemini 3.8 Flash');
    assert.strictEqual(retained?.githubLabel, 'llm-antigravity-flash38');
    assert.strictEqual(retained?.shortAlias, 'flash38');
    assert.strictEqual(currentAntigravityModel(modelId), hydrogen);
    assert.strictEqual(currentAntigravityModel('antigravity-flash38'), hydrogen);
    assert.strictEqual(ANTIGRAVITY_COMPATIBILITY_ALIASES['antigravity-flash38'], modelId);
    for (const effort of ['low', 'medium', 'high'] as const) {
        assert.deepStrictEqual(ANTIGRAVITY_COMPATIBILITY_ROUTES[`${modelId}-${effort}`], { model: hydrogen, effort });
        assert.strictEqual(ANTIGRAVITY_COMPATIBILITY_ALIASES[`antigravity-flash38-${effort}`], `${modelId}-${effort}`);
    }
    assert.strictEqual(getModelInfoWithAntigravityCompatibility(modelId)?.id, hydrogen);
    assert.strictEqual(AGENT_DEFAULTS.antigravity.defaultCliVersion, AGENT_DEFAULT_VERSIONS.antigravity);
});

test('retired Argon is hidden from the catalog but saved routes use Hydrogen', () => {
    const argon = 'antigravity-gemini-4-argon';
    const hydrogen = 'antigravity-gemini-4-hydrogen';
    assert.ok(!ANTIGRAVITY_MODELS.some(candidate => candidate.id === argon));
    assert.ok(!AGENT_DEFAULTS.antigravity.defaultModels.includes(argon));
    assert.strictEqual(MODEL_INFO_MAP[argon], undefined);
    assert.strictEqual(currentAntigravityModel(argon), hydrogen);
    assert.strictEqual(currentAntigravityModel('antigravity-pro'), hydrogen);
    assert.strictEqual(ANTIGRAVITY_COMPATIBILITY_ALIASES['antigravity-argon'], argon);
    assert.deepStrictEqual(ANTIGRAVITY_COMPATIBILITY_ROUTES[`${argon}-high`], { model: hydrogen, effort: 'high' });
    assert.strictEqual(getModelInfoWithAntigravityCompatibility(argon)?.id, hydrogen);
});

test('Gemini 4 Hydrogen is a new Antigravity model with 1M limits and XHigh effort', () => {
    const modelId = 'antigravity-gemini-4-hydrogen';
    const model = MODEL_INFO_MAP[modelId];
    assert.ok(ANTIGRAVITY_MODELS.some(candidate => candidate.id === modelId));
    assert.ok(AGENT_DEFAULTS.antigravity.defaultModels.includes(modelId));
    assert.strictEqual(model?.name, 'Antigravity Gemini 4 Hydrogen');
    assert.strictEqual(model?.shortName, 'Gemini 4 Hydrogen');
    assert.strictEqual(model?.githubLabel, 'llm-antigravity-hydrogen');
    assert.strictEqual(model?.shortAlias, 'hydrogen');
    assert.strictEqual(model?.openRouterId, 'google/gemini-4-hydrogen');
    // agy 1.5.8 is the first pinned CLI that lists gemini-4-hydrogen-*.
    assert.strictEqual(model?.minAgentVersion, '1.5.8');
    assert.strictEqual(model?.contextWindow, '1M');
    assert.strictEqual(model?.maxTokens, 1_000_000);
    assert.deepStrictEqual(getReasoningLevelsForAgentType('antigravity', modelId), ['low', 'medium', 'high', 'xhigh']);
    assert.deepStrictEqual(getReasoningLevelsForAgentType('antigravity', `antigravity:${modelId}`), ['low', 'medium', 'high', 'xhigh']);
    // Hydrogen supersedes nothing: the other Antigravity models keep their levels.
    for (const other of ANTIGRAVITY_MODELS.filter(candidate => candidate.id !== modelId && !candidate.id.includes('gpt-oss') && !candidate.id.includes('gemini-4-neon') && candidate.id !== 'antigravity-gemini-helium')) {
        assert.deepStrictEqual(getReasoningLevelsForAgentType('antigravity', other.id), ['low', 'medium', 'high'], other.id);
    }
    // Labels and aliases stay unique across the whole catalog.
    assert.strictEqual(ALL_MODELS.filter(candidate => candidate.githubLabel === model?.githubLabel).length, 1);
    assert.strictEqual(ALL_MODELS.filter(candidate => candidate.shortAlias === model?.shortAlias).length, 1);
});

test('Antigravity compatibility routes give Hydrogen, Neon and Helium, and only those, an XHigh route', () => {
    const hydrogen = 'antigravity-gemini-4-hydrogen';
    for (const effort of ['low', 'medium', 'high', 'xhigh'] as const) {
        assert.deepStrictEqual(ANTIGRAVITY_COMPATIBILITY_ROUTES[`${hydrogen}-${effort}`], { model: hydrogen, effort });
        assert.strictEqual(ANTIGRAVITY_COMPATIBILITY_ALIASES[`antigravity-hydrogen-${effort}`], `${hydrogen}-${effort}`);
        assert.strictEqual(getModelInfoWithAntigravityCompatibility(`${hydrogen}-${effort}`), MODEL_INFO_MAP[hydrogen]);
    }
    assert.strictEqual(currentAntigravityModel(`${hydrogen}-xhigh`), `${hydrogen}-xhigh`);
    assert.strictEqual(currentAntigravityModel(hydrogen), hydrogen);
    const neon = 'antigravity-gemini-4-neon';
    assert.deepStrictEqual(ANTIGRAVITY_COMPATIBILITY_ROUTES[`${neon}-xhigh`], { model: neon, effort: 'xhigh' });
    const helium = 'antigravity-gemini-helium';
    assert.deepStrictEqual(ANTIGRAVITY_COMPATIBILITY_ROUTES[`${helium}-xhigh`], { model: helium, effort: 'xhigh' });
    const withXHigh = [hydrogen, neon, helium];
    for (const model of ANTIGRAVITY_MODELS.filter(candidate => !withXHigh.includes(candidate.id))) {
        assert.strictEqual(ANTIGRAVITY_COMPATIBILITY_ROUTES[`${model.id}-xhigh`], undefined, model.id);
    }
    // Only retired Gemini models are routed to Hydrogen, and none gains an XHigh alias.
    assert.ok(!Object.entries(ANTIGRAVITY_COMPATIBILITY_ROUTES).some(([id, route]) =>
        route.model === hydrogen && !/^(?:antigravity-gemini-4-(?:hydrogen|argon)|antigravity-gemini-3\.[678]-flash|antigravity-gemini-3\.1-pro)(?:-|$)/.test(id)));
    for (const retired of ['antigravity-gemini-4-argon', 'antigravity-gemini-3.8-flash']) {
        assert.strictEqual(ANTIGRAVITY_COMPATIBILITY_ROUTES[`${retired}-xhigh`], undefined);
    }
});

test('Gemini 4 Neon is a new Antigravity model with 1M limits and XHigh effort', () => {
    const modelId = 'antigravity-gemini-4-neon';
    const model = MODEL_INFO_MAP[modelId];
    assert.ok(ANTIGRAVITY_MODELS.some(candidate => candidate.id === modelId));
    assert.ok(AGENT_DEFAULTS.antigravity.defaultModels.includes(modelId));
    assert.strictEqual(model?.name, 'Antigravity Gemini 4 Neon');
    assert.strictEqual(model?.shortName, 'Gemini 4 Neon');
    assert.strictEqual(model?.githubLabel, 'llm-antigravity-neon');
    assert.strictEqual(model?.shortAlias, 'neon');
    assert.strictEqual(model?.openRouterId, 'google/gemini-4-neon');
    // agy 1.5.12 is the first pinned CLI whose binary knows gemini-4-neon-*.
    assert.strictEqual(model?.minAgentVersion, '1.5.12');
    assert.strictEqual(model?.contextWindow, '1M');
    assert.strictEqual(model?.maxTokens, 1_000_000);
    assert.deepStrictEqual(getReasoningLevelsForAgentType('antigravity', modelId), ['low', 'medium', 'high', 'xhigh']);
    assert.deepStrictEqual(getReasoningLevelsForAgentType('antigravity', `antigravity:${modelId}`), ['low', 'medium', 'high', 'xhigh']);
    for (const effort of ['low', 'medium', 'high', 'xhigh'] as const) {
        assert.deepStrictEqual(ANTIGRAVITY_COMPATIBILITY_ROUTES[`${modelId}-${effort}`], { model: modelId, effort });
        assert.strictEqual(ANTIGRAVITY_COMPATIBILITY_ALIASES[`antigravity-neon-${effort}`], `${modelId}-${effort}`);
        assert.strictEqual(getModelInfoWithAntigravityCompatibility(`${modelId}-${effort}`), model);
    }
    // A new model: no saved selection of another model is routed to Neon.
    assert.ok(!Object.entries(ANTIGRAVITY_COMPATIBILITY_ROUTES).some(([id, route]) =>
        route.model === modelId && !id.startsWith(`${modelId}-`)));
    assert.strictEqual(ALL_MODELS.filter(candidate => candidate.githubLabel === model?.githubLabel).length, 1);
    assert.strictEqual(ALL_MODELS.filter(candidate => candidate.shortAlias === model?.shortAlias).length, 1);
});

test('Gemini 4 Carbon is a new Antigravity model with 1M limits and low to high effort', () => {
    const modelId = 'antigravity-gemini-4-carbon';
    const model = MODEL_INFO_MAP[modelId];
    assert.ok(ANTIGRAVITY_MODELS.some(candidate => candidate.id === modelId));
    assert.ok(AGENT_DEFAULTS.antigravity.defaultModels.includes(modelId));
    assert.strictEqual(model?.name, 'Antigravity Gemini 4 Carbon');
    assert.strictEqual(model?.shortName, 'Gemini 4 Carbon');
    assert.strictEqual(model?.githubLabel, 'llm-antigravity-carbon');
    assert.strictEqual(model?.shortAlias, 'carbon');
    assert.strictEqual(model?.openRouterId, 'google/gemini-4-carbon');
    // agy 1.5.8 is the first pinned CLI whose binary knows gemini-4-carbon-*.
    assert.strictEqual(model?.minAgentVersion, '1.5.8');
    assert.strictEqual(model?.contextWindow, '1M');
    assert.strictEqual(model?.maxTokens, 1_000_000);
    assert.deepStrictEqual(getReasoningLevelsForAgentType('antigravity', modelId), ['low', 'medium', 'high']);
    for (const effort of ['low', 'medium', 'high'] as const) {
        assert.deepStrictEqual(ANTIGRAVITY_COMPATIBILITY_ROUTES[`${modelId}-${effort}`], { model: modelId, effort });
        assert.strictEqual(ANTIGRAVITY_COMPATIBILITY_ALIASES[`antigravity-carbon-${effort}`], `${modelId}-${effort}`);
        assert.strictEqual(getModelInfoWithAntigravityCompatibility(`${modelId}-${effort}`), model);
    }
    assert.strictEqual(ANTIGRAVITY_COMPATIBILITY_ROUTES[`${modelId}-xhigh`], undefined);
    // A new model: no saved selection of another model is routed to Carbon.
    assert.ok(!Object.entries(ANTIGRAVITY_COMPATIBILITY_ROUTES).some(([id, route]) =>
        route.model === modelId && !id.startsWith(`${modelId}-`)));
    assert.strictEqual(ALL_MODELS.filter(candidate => candidate.githubLabel === model?.githubLabel).length, 1);
    assert.strictEqual(ALL_MODELS.filter(candidate => candidate.shortAlias === model?.shortAlias).length, 1);
});

test('Gemini Helium uses the documented Antigravity limits and four efforts', () => {
    const modelId = 'antigravity-gemini-helium';
    const model = MODEL_INFO_MAP[modelId];
    assert.ok(ANTIGRAVITY_MODELS.some(candidate => candidate.id === modelId));
    assert.ok(AGENT_DEFAULTS.antigravity.defaultModels.includes(modelId));
    // Helium is new; Gemini 4 Hydrogen stays the Antigravity default.
    assert.strictEqual(AGENT_DEFAULTS.antigravity.defaultModels[0], 'antigravity-gemini-4-hydrogen');
    assert.strictEqual(model?.name, 'Antigravity Gemini Helium');
    assert.strictEqual(model?.shortName, 'Gemini Helium');
    assert.strictEqual(model?.githubLabel, 'llm-antigravity-helium');
    assert.strictEqual(model?.shortAlias, 'helium');
    assert.strictEqual(model?.openRouterId, 'google/gemini-helium');
    // Antigravity CLI 1.6.1 is the version supported by this integration.
    assert.strictEqual(model?.minAgentVersion, '1.6.1');
    assert.strictEqual(model?.contextWindow, '512K');
    assert.strictEqual(model?.maxTokens, 512_000);
    assert.strictEqual(model?.cliEffort, true);
    assert.deepStrictEqual(getReasoningLevelsForAgentType('antigravity', modelId), ['low', 'medium', 'high', 'xhigh']);
    for (const effort of ['low', 'medium', 'high', 'xhigh'] as const) {
        assert.deepStrictEqual(ANTIGRAVITY_COMPATIBILITY_ROUTES[`${modelId}-${effort}`], { model: modelId, effort });
        assert.strictEqual(ANTIGRAVITY_COMPATIBILITY_ALIASES[`antigravity-helium-${effort}`], `${modelId}-${effort}`);
        assert.strictEqual(getModelInfoWithAntigravityCompatibility(`${modelId}-${effort}`), model);
    }
    assert.strictEqual(ANTIGRAVITY_COMPATIBILITY_ROUTES[`${modelId}-max`], undefined);
    // A new model: no saved selection of another model is routed to Helium.
    assert.ok(!Object.entries(ANTIGRAVITY_COMPATIBILITY_ROUTES).some(([id, route]) =>
        route.model === modelId && !id.startsWith(`${modelId}-`)));
    assert.strictEqual(ALL_MODELS.filter(candidate => candidate.githubLabel === model?.githubLabel).length, 1);
    assert.strictEqual(ALL_MODELS.filter(candidate => candidate.shortAlias === model?.shortAlias).length, 1);
});

test('long model labels use the configured agent alias', () => {
    const codexModel = MODEL_INFO_MAP['gpt-5.6-sol'];
    assert.ok(codexModel);
    assert.strictEqual(
        buildAgentModelLlmLabel('codex', 'codex2', codexModel),
        'llm-codex2-gpt56-sol'
    );

    assert.strictEqual(
        buildAgentModelLlmLabel('opencode', 'opencode2', {
            id: 'opencode-openai/gpt-5.5',
            githubLabel: 'llm-opencode~opencode-openai/gpt-5.5',
        }),
        'llm-opencode2~opencode-openai/gpt-5.5'
    );

    const longAliasLabel = buildAgentModelLlmLabel(
        'codex',
        'codex-account-with-an-alias-that-exceeds-githubs-label-limit',
        codexModel
    );
    assert.ok(longAliasLabel.length <= 50);
    assert.match(longAliasLabel, /^llm-codex-account.*~/);
});


test('Vibe GLM models share defaults, names, labels, limits, and runtime version', () => {
    for (const [minor, alias] of [['4', 'glm'], ['3', 'glm53']]) {
        const id = `zai-glm-5-${minor}`;
        assert.ok(AGENT_DEFAULTS.vibe.defaultModels.includes(id));
        assert.strictEqual(MODEL_INFO_MAP[id].name, `GLM 5.${minor}`);
        assert.strictEqual(MODEL_INFO_MAP[id].shortAlias, alias);
        assert.strictEqual(MODEL_INFO_MAP[id].githubLabel, `llm-vibe-${alias}`);
        assert.strictEqual(MODEL_INFO_MAP[id].maxTokens, 1000000);
        assert.strictEqual(MODEL_INFO_MAP[id].minAgentVersion, '2.25.8');
    }
    assert.strictEqual(AGENT_DEFAULTS.vibe.defaultModels[0], 'mistral-medium-3.5');
    assert.strictEqual(AGENT_DEFAULTS.vibe.defaultCliVersion, '3.2.7');
    assert.strictEqual(AGENT_DEFAULT_VERSIONS.vibe, '3.2.7');
});

test('Antigravity offers one model entry with separate supported reasoning choices', () => {
    for (const family of ['opus', 'sonnet']) {
        const model = MODEL_INFO_MAP[`antigravity-claude-${family}-5.5`];
        assert.ok(model);
        assert.strictEqual(model.shortAlias, `${family}55`);
        assert.strictEqual(model.githubLabel, `llm-antigravity-${family}55`);
        assert.strictEqual(model.openRouterId, `anthropic/claude-${family}-5.5`);
        assert.ok(AGENT_DEFAULTS.antigravity.defaultModels.includes(model.id));
        assert.deepStrictEqual(getReasoningLevelsForAgentType('antigravity', model.id), ['low', 'medium', 'high']);
    }
    const expected = [
        ['antigravity-gemini-4-hydrogen', 'hydrogen'],
        ['antigravity-gemini-4-neon', 'neon'],
        ['antigravity-gemini-4-carbon', 'carbon'],
        ['antigravity-gemini-helium', 'helium'],
        ['antigravity-claude-sonnet-5.5', 'sonnet55'],
        ['antigravity-claude-opus-5.5', 'opus55'],
        ['antigravity-gpt-oss-120b', 'gpt-oss-120b'],
    ];
    assert.deepStrictEqual(ANTIGRAVITY_MODELS.map(model => [model.id, model.shortAlias]), expected);
    assert.deepStrictEqual(AGENT_DEFAULTS.antigravity.defaultModels, expected.map(([id]) => id));
    for (const model of ANTIGRAVITY_MODELS) {
        assert.equal(model.githubLabel, `llm-antigravity-${model.shortAlias}`);
    }
    assert.ok(!ANTIGRAVITY_MODELS.some(model => model.id.includes('4.6-thinking')));
    assert.ok(!ANTIGRAVITY_MODELS.some(model => /-(low|medium|high)$/.test(model.id)));
    for (const [modelId, levels] of [
        ['antigravity-gpt-oss-120b', ['medium']],
    ] as const) {
        assert.ok(ANTIGRAVITY_MODELS.some(model => model.id === modelId));
        assert.deepStrictEqual(getReasoningLevelsForAgentType('antigravity', modelId), levels);
    }
    // Antigravity CLI 1.4.0 retired Gemini 3.1 Pro.
    assert.ok(!ANTIGRAVITY_MODELS.some(model => model.id === 'antigravity-gemini-3.1-pro'));
});


test('retired Gemini 3.6/3.7/3.8 Flash stay out of the catalog and route to Gemini 4 Hydrogen', () => {
    const hydrogen = MODEL_INFO_MAP['antigravity-gemini-4-hydrogen'];
    for (const version of ['3.6', '3.7', '3.8']) {
        const base = `antigravity-gemini-${version}-flash`;
        for (const models of [ANTIGRAVITY_MODELS, AGENT_MODELS.antigravity, ALL_MODELS]) {
            assert.ok(!models.some(model => model.id === base));
        }
        assert.ok(!AGENT_DEFAULTS.antigravity.defaultModels.includes(base));
        assert.equal(MODEL_INFO_MAP[base], undefined);
        assert.equal(getModelInfoWithAntigravityCompatibility(base), hydrogen);
        for (const effort of ['low', 'medium', 'high']) {
            assert.equal(getModelInfoWithAntigravityCompatibility(`${base}-${effort}`), hydrogen);
        }
    }
    assert.equal(getModelInfoWithAntigravityCompatibility('antigravity-gemini-3.5-flash'), undefined);
});

test('documented Antigravity model labels agree with the selectable catalog', () => {
    const text = readFileSync(new URL('../docs/docs/features/agents-and-models.md', import.meta.url), 'utf8');
    const section = text.split('## Antigravity Models')[1].split('## OpenCode Models')[0];
    const labels = [...section.matchAll(/^\|[^|]+\| `(llm-antigravity-[^`]+)` \|/gm)].map(match => match[1]);
    assert.deepStrictEqual(labels, ANTIGRAVITY_MODELS.map(model => model.githubLabel));
    for (const name of ['daemon', 'worker-runtime']) {
        const examples = readFileSync(new URL(`../docs/docs/architecture/${name}.md`, import.meta.url), 'utf8');
        for (const match of examples.matchAll(/llm-antigravity-[a-z0-9.-]+/g)) {
            assert.ok(ANTIGRAVITY_MODELS.some(model => model.githubLabel === match[0]), `${name}: ${match[0]}`);
        }
    }
});
