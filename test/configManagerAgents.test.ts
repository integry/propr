import { after, before, describe, test } from 'node:test';
import assert from 'node:assert';
import { antigravityModelIdsMatch, toAntigravityCliModelId } from '../packages/core/src/agents/impl/antigravityModelIds.js';
import { getOpenRouterId } from '../packages/core/src/config/modelAliases.js';
import fs from 'node:fs';
import { buildAgentConfig } from '../propr-ui/src/pages/SettingsPage/agentCredentialSetupUtils.js';
import { AGENT_DEFAULTS, getManagedAgentConfigPath } from '@propr/shared';
import type { AgentConfig } from '../packages/core/src/config/configManagerAgents.js';
import { AGENT_DEFAULT_VERSIONS } from '../packages/core/src/agents/version/types.js';

process.env.NODE_ENV = 'test';

let migrateAgentConfig: typeof import('../packages/core/src/config/configManagerAgents.js').migrateAgentConfig;
let resolveConfigPath: typeof import('../packages/core/src/config/configManagerAgents.js').resolveConfigPath;
let resolveCodexConfigPath: typeof import('../packages/core/src/config/configManagerAgents.js').resolveCodexConfigPath;
let closeConnection: typeof import('../packages/core/src/db/connection.js').closeConnection;

before(async () => {
    ({ migrateAgentConfig, resolveCodexConfigPath, resolveConfigPath } = await import('../packages/core/src/config/configManagerAgents.js'));
    ({ closeConnection } = await import('../packages/core/src/db/connection.js'));
});

after(async () => {
    await closeConnection();
});

function createAgent(overrides: Partial<AgentConfig>): AgentConfig {
    return {
        id: 'agent-1',
        type: 'claude',
        alias: 'agent',
        enabled: true,
        dockerImage: 'propr/agent:latest',
        configPath: '/tmp/agent',
        supportedModels: [],
        // Migration fixtures below simulate an earlier catalog, before these defaults were offered.
        offeredCatalogModels: [],
        ...overrides
    };
}

describe('agent config migration', () => {
    test('baselines saved selections without enabling unchecked catalog models', () => {
        for (const type of ['claude', 'codex', 'antigravity', 'vibe'] as const) {
            const catalog = AGENT_DEFAULTS[type].defaultModels;
            const agent = createAgent({ type, supportedModels: [catalog[1]], offeredCatalogModels: undefined });
            migrateAgentConfig(agent);
            assert.deepEqual(agent.supportedModels, [catalog[1]]);
            assert.deepEqual(agent.offeredCatalogModels, catalog);
            assert.equal(migrateAgentConfig(agent), false);

            // Simulate the release of a genuinely new catalog member.
            agent.offeredCatalogModels = catalog.filter(id => id !== catalog[0]);
            migrateAgentConfig(agent);
            assert.deepEqual(agent.supportedModels, [catalog[0], catalog[1]]);
            agent.supportedModels = [];
            migrateAgentConfig(agent);
            assert.deepEqual(agent.supportedModels, []);
            assert.equal(agent.defaultModel, undefined);
            assert.equal(migrateAgentConfig(agent), false);
        }
    });
    test('uses the mounted Codex host mapping instead of the backend HOME for the portable default', () => {
        const environment = {
            HOME: '/root',
            PROPR_CONTAINERIZED: '1',
            CODEX_CONFIG_PATH: '/home/desktop-user/.codex'
        };
        assert.strictEqual(resolveConfigPath('~/.codex', environment), '/home/desktop-user/.codex');
        assert.strictEqual(resolveCodexConfigPath('~/.codex', environment), '/home/desktop-user/.codex');
    });

    test('uses HOST_CODEX_DIR when the normalized backend mapping is not present', () => {
        assert.strictEqual(
            resolveCodexConfigPath('~/.codex', {
                HOME: '/root',
                PROPR_CONTAINERIZED: '1',
                HOST_CODEX_DIR: '/home/desktop-user/.codex'
            }),
            '/home/desktop-user/.codex'
        );
    });

    test('preserves an explicit custom Codex config path despite a provider-wide mapping', () => {
        assert.strictEqual(
            resolveCodexConfigPath('/srv/custom-codex', {
                HOME: '/root',
                PROPR_CONTAINERIZED: '1',
                CODEX_CONFIG_PATH: '/home/desktop-user/.codex'
            }),
            '/srv/custom-codex'
        );
    });

    test('rejects an ambiguous custom tilde path instead of using the backend account', () => {
        assert.throws(
            () => resolveCodexConfigPath('~/.codex-other', {
                HOME: '/root',
                PROPR_CONTAINERIZED: '1',
                CODEX_CONFIG_PATH: '/home/desktop-user/.codex'
            }),
            /Custom Codex credential paths must be absolute/
        );
    });

    test('preserves a managed Codex path despite a provider-wide mapping', () => {
        assert.strictEqual(
            resolveCodexConfigPath(getManagedAgentConfigPath('codex-1', 'codex'), {
                HOME: '/root',
                PROPR_CONTAINERIZED: '1',
                CODEX_CONFIG_PATH: '/home/desktop-user/.codex',
                PROPR_MANAGED_CREDENTIALS_DIR: '/srv/propr-managed'
            }),
            '/srv/propr-managed/codex-1/.codex'
        );
    });

    test('fails clearly when a containerized portable Codex config has no host mapping', () => {
        assert.throws(
            () => resolveCodexConfigPath('~/.codex', { HOME: '/root', PROPR_CONTAINERIZED: '1' }),
            /has no host mapping.*HOST_CODEX_DIR/
        );
    });

    test('detects a Docker container without requiring PROPR_CONTAINERIZED', (t) => {
        const keys = ['HOME', 'PROPR_CONTAINERIZED', 'CODEX_CONFIG_PATH', 'HOST_CODEX_DIR'] as const;
        const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
        t.mock.method(fs, 'existsSync', value => value === '/.dockerenv');
        try {
            process.env.HOME = '/root';
            delete process.env.PROPR_CONTAINERIZED;
            delete process.env.CODEX_CONFIG_PATH;
            delete process.env.HOST_CODEX_DIR;

            assert.throws(
                () => resolveCodexConfigPath('~/.codex'),
                /has no host mapping.*HOST_CODEX_DIR/
            );
        } finally {
            for (const key of keys) {
                const value = previous[key];
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }
    });

    test('resolves portable managed credentials through the deployment root', () => {
        const previous = process.env.PROPR_MANAGED_CREDENTIALS_DIR;
        try {
            process.env.PROPR_MANAGED_CREDENTIALS_DIR = '/srv/propr-managed';
            assert.strictEqual(
                resolveConfigPath(getManagedAgentConfigPath('codex-1', 'codex')),
                '/srv/propr-managed/codex-1/.codex'
            );
        } finally {
            if (previous === undefined) delete process.env.PROPR_MANAGED_CREDENTIALS_DIR;
            else process.env.PROPR_MANAGED_CREDENTIALS_DIR = previous;
        }
    });

    test('adds Claude CLI defaults when CLI version fields are missing', () => {
        const agent = createAgent({
            type: 'claude',
            dockerImage: 'claude-code-processor:latest',
            supportedModels: ['claude-haiku-4-5-20251001']
        });

        const migrated = migrateAgentConfig(agent);

        assert.strictEqual(migrated, true);
        assert.strictEqual(agent.cliVersionType, 'default');
        assert.strictEqual(agent.cliVersionResolved, AGENT_DEFAULT_VERSIONS.claude);
        assert.strictEqual(agent.dockerImage, 'propr/agent:latest');
        assert.ok(agent.supportedModels.includes('claude-opus-5-6'));
        assert.ok(agent.supportedModels.includes('claude-sonnet-5-6'));
        assert.ok(agent.supportedModels.includes('claude-opus-5-5'));
        assert.ok(agent.supportedModels.includes('claude-opus-5'));
        assert.ok(agent.supportedModels.includes('claude-sonnet-5-5'));
        assert.ok(agent.supportedModels.includes('claude-sonnet-5'));
        assert.ok(agent.supportedModels.includes('claude-fable-5-2'));
        assert.ok(agent.supportedModels.includes('claude-fable-5-1'));
        // Retired; no longer added to new or migrated agents.
        assert.ok(!agent.supportedModels.includes('claude-sonnet-4-5-20250929'));
        assert.ok(agent.supportedModels.includes('claude-opus-4-6'));
        assert.ok(agent.supportedModels.includes('claude-sonnet-4-6'));
    });

    test('defers 5.6 offers across restarts until an explicit CLI pin is compatible', () => {
        const previous = 'claude-opus-5-5', opus = 'claude-opus-5-6', sonnet = 'claude-sonnet-5-6';
        const prior = AGENT_DEFAULTS.claude.defaultModels.filter(id => id !== opus && id !== sonnet);
        for (const pin of [
            { cliVersionType: 'specific' as const, cliVersion: '2.1.352', cliVersionResolved: '2.1.352' },
            { cliVersionType: 'specific' as const, cliVersion: '2.1.352', cliVersionResolved: '2.1.357' },
            { cliVersionType: 'tag' as const, cliVersion: 'custom-channel', cliVersionResolved: undefined },
        ]) {
            const saved = createAgent({ ...pin, supportedModels: [previous], defaultModel: previous, offeredCatalogModels: [...prior] });
            for (let reload = 0; reload < 2; reload++) {
                migrateAgentConfig(saved);
                assert.deepEqual(saved.supportedModels, [previous]);
                assert.equal(saved.defaultModel, previous);
                assert.deepEqual(saved.offeredCatalogModels, prior);
                assert.equal(saved.cliVersionResolved, pin.cliVersionResolved);
            }
            const upgraded = buildAgentConfig({ ...saved, cliVersionType: 'specific', cliVersion: '2.1.357', cliVersionResolved: '2.1.357' });
            const reloaded: AgentConfig = JSON.parse(JSON.stringify(upgraded));
            migrateAgentConfig(reloaded);
            assert.equal(reloaded.defaultModel, opus);
            assert.ok(reloaded.supportedModels.includes(sonnet));
            assert.ok(reloaded.offeredCatalogModels?.includes(opus));
            assert.equal(migrateAgentConfig(reloaded), false);
            reloaded.defaultModel = previous;
            assert.equal(migrateAgentConfig(reloaded), false);
            assert.equal(reloaded.defaultModel, previous);
        }
    });

    test('moves Claude agents defaulting to Opus 5 onto Opus 5.6', () => {
        const agent = createAgent({
            type: 'claude',
            supportedModels: ['claude-opus-5', 'claude-sonnet-5'],
            defaultModel: 'claude-opus-5'
        });

        assert.strictEqual(migrateAgentConfig(agent), true);
        assert.ok(agent.supportedModels.includes('claude-opus-5-6'));
        assert.strictEqual(agent.defaultModel, 'claude-opus-5-6');
    });

    test('moves Claude agents defaulting to the previous default Opus 5.5 onto Opus 5.6', () => {
        const agent = createAgent({
            type: 'claude',
            supportedModels: ['claude-opus-5-5', 'claude-sonnet-5-5'],
            defaultModel: 'claude-opus-5-5'
        });

        assert.strictEqual(migrateAgentConfig(agent), true);
        assert.ok(agent.supportedModels.includes('claude-opus-5-6'));
        assert.ok(agent.supportedModels.includes('claude-opus-5-5'), 'Opus 5.5 stays selectable');
        assert.strictEqual(agent.defaultModel, 'claude-opus-5-6');
    });

    test('keeps an explicit Claude Opus 5.5 default after the one-time 5.6 offer', () => {
        const previous = 'claude-opus-5-5';
        const successor = 'claude-opus-5-6';
        const agent = createAgent({ type: 'claude', supportedModels: [previous], defaultModel: previous,
            offeredCatalogModels: [previous] });

        assert.equal(migrateAgentConfig(agent), true);
        assert.equal(agent.defaultModel, successor);
        assert.ok(agent.offeredCatalogModels?.includes(successor));
        // Exercise the Settings save payload and a fresh load, not only the migrated object.
        const saved = buildAgentConfig({ ...agent, defaultModel: previous });
        const reloaded: AgentConfig = JSON.parse(JSON.stringify(saved));
        assert.equal(migrateAgentConfig(reloaded), false);
        assert.equal(reloaded.defaultModel, previous);
        assert.ok(reloaded.supportedModels.includes(successor));

        const restricted = buildAgentConfig({ ...reloaded, supportedModels: [previous] });
        assert.equal(migrateAgentConfig(restricted), false);
        assert.deepEqual(restricted.supportedModels, [previous]);
        assert.equal(restricted.defaultModel, previous);
    });

    test('preserves a Claude default chosen without catalog history', () => {
        const previous = 'claude-opus-5-5';
        for (const supportedModels of [[previous], [previous, 'claude-opus-5-6']]) {
            const agent = createAgent({ type: 'claude', supportedModels, defaultModel: previous,
                offeredCatalogModels: undefined });
            migrateAgentConfig(agent);
            assert.equal(agent.defaultModel, previous);
            assert.deepEqual(agent.supportedModels, supportedModels);
            assert.equal(migrateAgentConfig(agent), false);
        }
    });

    test('keeps a deliberate legacy Sonnet 5.5 Claude default model', () => {
        const agent = createAgent({
            type: 'claude',
            supportedModels: ['claude-sonnet-5-5'],
            defaultModel: 'claude-sonnet-5-5'
        });

        migrateAgentConfig(agent);

        assert.ok(agent.supportedModels.includes('claude-sonnet-5-6'));
        assert.strictEqual(agent.defaultModel, 'claude-sonnet-5-5');
    });

    test('keeps a deliberate non-Opus Claude default model', () => {
        const agent = createAgent({
            type: 'claude',
            supportedModels: ['claude-fable-5-1', 'claude-opus-5'],
            defaultModel: 'claude-fable-5-1'
        });

        migrateAgentConfig(agent);

        assert.ok(agent.supportedModels.includes('claude-opus-5-6'));
        assert.ok(agent.supportedModels.includes('claude-fable-5-2'));
        // A saved legacy Fable 5.1 default is not moved to Fable 5.2
        assert.strictEqual(agent.defaultModel, 'claude-fable-5-1');
    });

    test('normalizes legacy agent images while updating Codex defaults', () => {
        const gemini = createAgent({
            id: 'gemini-1',
            type: 'gemini',
            dockerImage: 'propr-gemini:latest',
            supportedModels: ['gemini-2.5-pro']
        });
        const codex = createAgent({
            id: 'codex-1',
            type: 'codex',
            dockerImage: 'codex-code-processor:latest',
            supportedModels: ['gpt-5.4']
        });

        assert.strictEqual(migrateAgentConfig(gemini), true);
        assert.strictEqual(migrateAgentConfig(codex), true);
        assert.strictEqual(gemini.dockerImage, 'propr-gemini:latest');
        assert.strictEqual(codex.dockerImage, 'propr/agent:latest');
        assert.ok(codex.supportedModels.includes('gpt-5.6-sol'));
        assert.ok(codex.supportedModels.includes('gpt-5.6-terra'));
        assert.ok(codex.supportedModels.includes('gpt-5.6-luna'));
        assert.ok(codex.supportedModels.includes('gpt-5.5'));
        assert.ok(codex.supportedModels.includes('gpt-6.3-astra'));
        assert.ok(codex.supportedModels.includes('gpt-6.2-astra'));
        assert.ok(codex.supportedModels.includes('gpt-6.2-sol'));
        assert.ok(codex.supportedModels.includes('gpt-6-astra'));
        assert.ok(codex.supportedModels.includes('gpt-6.1-sol'));
        assert.ok(codex.supportedModels.includes('gpt-6.1-terra'));
        assert.ok(codex.supportedModels.includes('gpt-6-sol'));
        assert.ok(codex.supportedModels.includes('gpt-6-luna'));
        assert.strictEqual(codex.defaultModel, 'gpt-6.3-astra');
    });

    test('normalizes custom images during default CLI migration', () => {
        const agent = createAgent({
            type: 'codex',
            dockerImage: 'local/codex-custom:latest',
            supportedModels: ['gpt-5.5'],
            defaultModel: 'gpt-5.5'
        });

        assert.strictEqual(migrateAgentConfig(agent), true);
        assert.strictEqual(agent.cliVersionType, 'default');
        assert.strictEqual(agent.dockerImage, 'propr/agent:latest');
        assert.strictEqual(agent.defaultModel, 'gpt-6.3-astra');
        assert.strictEqual(agent.cliVersionResolved, AGENT_DEFAULT_VERSIONS.codex);
    });

    test('updates Codex agents defaulting to GPT-5.5 and stale default CLI versions', () => {
        const agent = createAgent({
            type: 'codex',
            supportedModels: ['gpt-5.5'],
            defaultModel: 'gpt-5.5',
            cliVersionType: 'default',
            cliVersionResolved: '0.143.0'
        });

        assert.strictEqual(migrateAgentConfig(agent), true);
        assert.ok(agent.supportedModels.includes('gpt-5.6-sol'));
        assert.ok(agent.supportedModels.includes('gpt-5.6-terra'));
        assert.ok(agent.supportedModels.includes('gpt-5.6-luna'));
        assert.ok(agent.supportedModels.includes('gpt-6.3-astra'));
        assert.ok(agent.supportedModels.includes('gpt-6.2-astra'));
        assert.ok(agent.supportedModels.includes('gpt-6.2-sol'));
        assert.ok(agent.supportedModels.includes('gpt-6-astra'));
        assert.ok(agent.supportedModels.includes('gpt-6.1-sol'));
        assert.ok(agent.supportedModels.includes('gpt-6.1-terra'));
        assert.ok(agent.supportedModels.includes('gpt-6-sol'));
        assert.ok(agent.supportedModels.includes('gpt-6-luna'));
        assert.strictEqual(agent.defaultModel, 'gpt-6.3-astra');
        assert.strictEqual(agent.cliVersionResolved, AGENT_DEFAULT_VERSIONS.codex);
    });

    test('keeps Codex agents that explicitly default to GPT-6.2 Astra, GPT-6 Astra or GPT-6.1 Sol', () => {
        for (const savedDefault of ['gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.1-sol']) {
            const agent = createAgent({
                type: 'codex',
                supportedModels: ['gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.1-sol'],
                defaultModel: savedDefault,
                cliVersionType: 'default',
                cliVersionResolved: AGENT_DEFAULT_VERSIONS.codex
            });

            migrateAgentConfig(agent);
            assert.strictEqual(agent.defaultModel, savedDefault);
            assert.ok(agent.supportedModels.includes('gpt-6.3-astra'));
            assert.ok(agent.supportedModels.includes('gpt-6.2-astra'));
            assert.ok(agent.supportedModels.includes('gpt-6.2-sol'));
            assert.ok(agent.supportedModels.includes(savedDefault));
        }
    });

    test('fills in a missing Docker image instead of crashing', () => {
        const agent = createAgent({
            type: 'claude',
            dockerImage: undefined as unknown as string,
            supportedModels: ['claude-sonnet-4-6'],
            defaultModel: 'claude-sonnet-4-6'
        });

        assert.strictEqual(migrateAgentConfig(agent), true);
        assert.strictEqual(agent.dockerImage, 'propr/agent:latest');
    });

    test('does not renormalize managed bundle image tags', () => {
        const agent = createAgent({
            type: 'opencode',
            dockerImage: 'propr/agent:bundle-abc123-def456',
            supportedModels: [...AGENT_DEFAULTS.opencode.defaultModels],
            defaultModel: AGENT_DEFAULTS.opencode.defaultModels[0],
            cliVersionType: 'default',
            cliVersionResolved: AGENT_DEFAULT_VERSIONS.opencode
        });

        assert.strictEqual(migrateAgentConfig(agent), false);
        assert.strictEqual(agent.dockerImage, 'propr/agent:bundle-abc123-def456');
    });

    test('advances stale default CLI versions for every agent type', () => {
        const agent = createAgent({
            type: 'opencode',
            supportedModels: ['opencode-deepseek-v4-flash-free'],
            defaultModel: 'opencode-deepseek-v4-flash-free',
            cliVersionType: 'default',
            cliVersion: 'latest',
            cliVersionResolved: '1.17.10'
        });

        assert.strictEqual(migrateAgentConfig(agent), true);
        assert.strictEqual(agent.cliVersionResolved, AGENT_DEFAULT_VERSIONS.opencode);
        assert.strictEqual(agent.cliVersion, undefined);
    });

    test('replaces retired OpenCode defaults while preserving authenticated provider models', () => {
        const agent = createAgent({
            type: 'opencode',
            supportedModels: ['opencode-minimax-m3-free', 'opencode-openai/gpt-5.5'],
            defaultModel: 'opencode-minimax-m3-free',
            cliVersionType: 'default',
            cliVersionResolved: AGENT_DEFAULT_VERSIONS.opencode
        });

        assert.strictEqual(migrateAgentConfig(agent), true);
        assert.ok(!agent.supportedModels.includes('opencode-minimax-m3-free'));
        assert.ok(agent.supportedModels.includes('opencode-big-pickle'));
        assert.ok(agent.supportedModels.includes('opencode-deepseek-v4.1-flash-free'));
        assert.ok(agent.supportedModels.includes('opencode-nemotron-3.5-super-vl-free'));
        assert.ok(!agent.supportedModels.includes('opencode-deepseek-v4-flash-free'));
        assert.ok(agent.supportedModels.includes('opencode-openai/gpt-5.5'));
        assert.strictEqual(agent.defaultModel, 'opencode-big-pickle');
    });

    test('removes free models OpenCode 1.19.5 no longer serves and routes a retired default to its successor', () => {
        const retired = [
            'opencode-ling-3.0-flash-fin-free',
            'opencode-mimo-v2.5-free',
            'opencode-muse-spark-1.2-contributor-free',
            'opencode-muse-spark-1.3-contributor-free',
            'opencode-nemotron-3-ultra-free',
        ];
        const agent = createAgent({
            type: 'opencode',
            supportedModels: ['opencode-big-pickle', ...retired, 'opencode-openai/gpt-5.5'],
            defaultModel: 'opencode-ling-3.0-flash-fin-free',
            cliVersionType: 'default',
            cliVersionResolved: '1.18.31'
        });

        assert.strictEqual(migrateAgentConfig(agent), true);
        for (const model of retired) assert.ok(!agent.supportedModels.includes(model), model);
        for (const model of AGENT_DEFAULTS.opencode.defaultModels) assert.ok(agent.supportedModels.includes(model), model);
        assert.ok(agent.supportedModels.includes('opencode-openai/gpt-5.5'));
        assert.strictEqual(agent.defaultModel, 'opencode-deepseek-v4.1-flash-free');
        assert.strictEqual(agent.cliVersionResolved, AGENT_DEFAULT_VERSIONS.opencode);
        assert.strictEqual(migrateAgentConfig(agent), false);
    });

    test('removes GLM 5.3 Flash Free, which OpenCode Zen no longer serves, and routes a saved default to DeepSeek V4.1 Flash Free', () => {
        const agent = createAgent({
            type: 'opencode',
            supportedModels: ['opencode-big-pickle', 'opencode-glm-5.3-flash-free', 'opencode-openai/gpt-5.5'],
            defaultModel: 'opencode-glm-5.3-flash-free',
            cliVersionType: 'default',
            cliVersionResolved: AGENT_DEFAULT_VERSIONS.opencode
        });

        assert.strictEqual(migrateAgentConfig(agent), true);
        assert.ok(!agent.supportedModels.includes('opencode-glm-5.3-flash-free'));
        assert.ok(agent.supportedModels.includes('opencode-deepseek-v4.1-flash-free'));
        assert.ok(agent.supportedModels.includes('opencode-openai/gpt-5.5'));
        assert.strictEqual(agent.defaultModel, 'opencode-deepseek-v4.1-flash-free');
        assert.strictEqual(migrateAgentConfig(agent), false);
    });

    test('adds current Antigravity base models and preserves the selected default', () => {
        const existingDefault = 'antigravity-claude-opus-5.5';
        const agent = createAgent({
            type: 'antigravity',
            supportedModels: [existingDefault],
            defaultModel: existingDefault,
            cliVersionType: 'default',
            cliVersionResolved: '1.1.11'
        });

        assert.strictEqual(migrateAgentConfig(agent), true);
        assert.ok(agent.supportedModels.includes('antigravity-gemini-4-hydrogen'));
        assert.ok(!agent.supportedModels.includes('antigravity-gemini-3.8-flash'));
        assert.strictEqual(agent.defaultModel, existingDefault);
        assert.strictEqual(agent.cliVersionResolved, AGENT_DEFAULT_VERSIONS.antigravity);
    });

    test('removes retired Vibe models and repairs a stale default', () => {
        const agent = createAgent({
            type: 'vibe',
            supportedModels: ['devstral-small'],
            defaultModel: 'devstral-small',
            cliVersionType: 'default',
            cliVersionResolved: AGENT_DEFAULT_VERSIONS.vibe
        });

        assert.strictEqual(migrateAgentConfig(agent), true);
        assert.deepStrictEqual(agent.supportedModels, AGENT_DEFAULTS.vibe.defaultModels);
        assert.strictEqual(agent.defaultModel, 'mistral-medium-3.5');
    });
});


test('Vibe migration preserves configured models, credentials, defaults and explicit CLI pins', () => {
    for (const defaultModel of ['mistral-medium-3.5', 'local', 'my-private-model', 'zai-glm-5-3']) {
        const agent = createAgent({ type: 'vibe', supportedModels: [defaultModel], defaultModel,
            configPath: '/srv/vibe-account', envVars: { MISTRAL_API_KEY: 'test-key' },
            cliVersionType: 'specific', cliVersion: '2.25.4', cliVersionResolved: '2.25.4' });
        assert.strictEqual(migrateAgentConfig(agent), true);
        assert.ok(agent.supportedModels.includes('zai-glm-5-3'));
        assert.ok(agent.supportedModels.includes(defaultModel));
        assert.strictEqual(agent.defaultModel, defaultModel);
        assert.strictEqual(agent.configPath, '/srv/vibe-account');
        assert.strictEqual(agent.envVars?.MISTRAL_API_KEY, 'test-key');
        assert.strictEqual(agent.cliVersionResolved, '2.25.4');
        assert.strictEqual(migrateAgentConfig(agent), false);
    }
});


test('Vibe upgrades GLM 5.2 once, preserving its default and custom label', () => {
    const agent = createAgent({
        type: 'vibe', supportedModels: ['zai-glm-5-2', 'zai-glm-5-3'], defaultModel: 'zai-glm-5-2',
        offeredCatalogModels: ['mistral-medium-3.5', 'zai-glm-5-3', 'zai-glm-5-2'],
        modelCustomLabels: { 'zai-glm-5-2': 'work-glm' }
    });
    assert.equal(migrateAgentConfig(agent), true);
    assert.deepEqual(agent.supportedModels, ['zai-glm-5-4', 'zai-glm-5-3']);
    assert.equal(agent.defaultModel, 'zai-glm-5-3');
    assert.deepEqual(agent.modelCustomLabels, { 'zai-glm-5-3': 'work-glm' });
    assert.equal(migrateAgentConfig(agent), false);
});

test('retiring the only selected Vibe model does not re-enable a deselected successor', () => {
    const offered = ['devstral-small', ...AGENT_DEFAULTS.vibe.defaultModels];
    const agent = createAgent({
        type: 'vibe',
        supportedModels: ['devstral-small'],
        defaultModel: 'devstral-small',
        offeredCatalogModels: offered,
        cliVersionType: 'default',
        cliVersionResolved: AGENT_DEFAULT_VERSIONS.vibe
    });

    assert.equal(migrateAgentConfig(agent), true);
    assert.deepEqual(agent.supportedModels, []);
    assert.equal(agent.defaultModel, undefined);
    assert.deepEqual(agent.offeredCatalogModels, offered);
    assert.equal(migrateAgentConfig(agent), false);
});

test('retired Vibe defaults migrate to Medium even when it was already enabled', () => {
    for (const retired of ['devstral-small', 'devstral-small-latest', 'devstral-2', 'devstral-2512']) {
        const agent = createAgent({ type: 'vibe',
            supportedModels: ['mistral-medium-3.5', retired], defaultModel: retired,
            cliVersionType: 'default', cliVersionResolved: '2.25.4' });
        assert.equal(migrateAgentConfig(agent), true);
        assert.equal(agent.defaultModel, 'mistral-medium-3.5');
        assert.equal(agent.cliVersionResolved, '3.2.10');
        assert.ok(!agent.supportedModels.includes(retired));
        assert.ok(agent.supportedModels.includes('zai-glm-5-3'));
        assert.equal(migrateAgentConfig(agent), false);
    }
});


test('Pi model selection stays empty until setup is complete', () => {
    const agent = createAgent({ type: 'pi', supportedModels: [], defaultModel: undefined });
    migrateAgentConfig(agent);
    assert.deepEqual(agent.supportedModels, []);
    assert.equal(agent.defaultModel, undefined);
    assert.equal(migrateAgentConfig(agent), false);
});

test('Pi agents move from the retired Devstral 2 preset to Mistral Medium 3.5', () => {
    const devstral = 'pi-openrouter/mistralai/devstral-2512';
    const medium = 'pi-openrouter/mistralai/mistral-medium-3-5';
    const agent = createAgent({ type: 'pi', supportedModels: [devstral, `${devstral}:high`, 'pi-anthropic/claude-sonnet-5-5'],
        defaultModel: devstral, modelCustomLabels: { [devstral]: 'mistral-coder' }, modelReasoningLevels: { [devstral]: 'high' } });
    assert.equal(migrateAgentConfig(agent), true);
    assert.deepEqual(agent.supportedModels, [medium, `${medium}:high`, 'pi-anthropic/claude-sonnet-5-5']);
    assert.equal(agent.defaultModel, medium);
    assert.deepEqual(agent.modelCustomLabels, { [medium]: 'mistral-coder' });
    assert.deepEqual(agent.modelReasoningLevels, { [medium]: 'high' });
    assert.equal(migrateAgentConfig(agent), false);

    const both = createAgent({ type: 'pi', supportedModels: [medium, devstral], defaultModel: medium,
        modelCustomLabels: { [medium]: 'medium', [devstral]: 'devstral' } });
    assert.equal(migrateAgentConfig(both), true);
    assert.deepEqual(both.supportedModels, [medium]);
    assert.deepEqual(both.modelCustomLabels, { [medium]: 'medium', [devstral]: 'devstral' });
});

test('Pi agents that use GPT-6.2 Astra are offered GPT-6.3 Astra once and keep 6.2', () => {
    const astra62 = 'pi-openai-codex/gpt-6.2-astra';
    const astra63 = 'pi-openai-codex/gpt-6.3-astra';
    const sonnet = 'pi-anthropic/claude-sonnet-5-5';
    const agent = createAgent({ type: 'pi', supportedModels: [sonnet, astra62], defaultModel: astra62,
        modelCustomLabels: { [astra62]: 'my-astra' }, modelReasoningLevels: { [astra62]: 'high' } });
    assert.equal(migrateAgentConfig(agent), true);
    assert.deepEqual(agent.supportedModels, [sonnet, astra63, astra62]);
    assert.equal(agent.defaultModel, astra62);
    assert.deepEqual(agent.modelCustomLabels, { [astra62]: 'my-astra' });
    assert.deepEqual(agent.modelReasoningLevels, { [astra62]: 'high' });
    assert.equal(migrateAgentConfig(agent), false);

    // Removing the offered model sticks.
    agent.supportedModels = [sonnet, astra62];
    assert.equal(migrateAgentConfig(agent), false);
    assert.deepEqual(agent.supportedModels, [sonnet, astra62]);

    const without = createAgent({ type: 'pi', supportedModels: [sonnet], defaultModel: sonnet });
    migrateAgentConfig(without);
    assert.deepEqual(without.supportedModels, [sonnet]);
});

test('Antigravity migration preserves colliding custom labels and default effort', () => {
    const low = 'antigravity-gemini-4-carbon-low';
    const high = 'antigravity-gemini-4-carbon-high';
    const base = 'antigravity-gemini-4-carbon';
    const agent = createAgent({ type: 'antigravity', supportedModels: [low, high], defaultModel: high,
        modelCustomLabels: { [low]: 'quick-work', [high]: 'deep-review' } });
    assert.equal(migrateAgentConfig(agent), true);
    assert.equal(agent.defaultModel, base);
    assert.equal(agent.modelReasoningLevels?.[base], 'high');
    assert.deepEqual(agent.modelCustomLabels, { [low]: 'quick-work', [high]: 'deep-review' });
    assert.ok(!agent.supportedModels.includes(low));
    assert.ok(!agent.supportedModels.includes(high));
    assert.equal(migrateAgentConfig(agent), false);
    const saved = buildAgentConfig({ ...agent, alias: 'edited-agent' });
    assert.deepEqual(saved.modelCustomLabels, { [low]: 'quick-work', [high]: 'deep-review' });
    assert.equal(migrateAgentConfig(saved), false);
    const removed = buildAgentConfig({ ...saved, supportedModels: ['antigravity-gemini-4-argon'] });
    assert.equal(removed.modelCustomLabels, undefined);
});

test('Antigravity migration retains retired Claude custom routes and existing base overrides', () => {
    for (const family of ['opus', 'sonnet']) {
        const old = `antigravity-claude-${family}-4.6-thinking`;
        const base = `antigravity-claude-${family}-5.5`;
        const agent = createAgent({ type: 'antigravity', supportedModels: [old], defaultModel: old,
            modelCustomLabels: { [old]: 'existing-route' }, modelReasoningLevels: { [base]: 'low' } });
        migrateAgentConfig(agent);
        assert.equal(agent.defaultModel, base);
        assert.equal(agent.modelCustomLabels?.[old], 'existing-route');
        assert.equal(agent.modelReasoningLevels?.[base], 'low');
        assert.equal(migrateAgentConfig(agent), false);
    }
});

test('Antigravity migration reroutes saved Gemini 3.1 Pro and Argon selections', () => {
    const hydrogen = 'antigravity-gemini-4-hydrogen';
    for (const old of ['antigravity-gemini-3.1-pro', 'antigravity-gemini-4-argon', 'antigravity-pro']) {
        const agent = createAgent({ type: 'antigravity', supportedModels: [old, hydrogen], defaultModel: old,
            modelReasoningLevels: { [old]: 'high' }, modelCustomLabels: { [old]: 'legacy-label' } });
        assert.equal(migrateAgentConfig(agent), true);
        assert.equal(agent.defaultModel, hydrogen);
        assert.ok(!agent.supportedModels.includes(old));
        assert.equal(agent.supportedModels.filter(model => model === hydrogen).length, 1);
        assert.deepEqual(agent.modelReasoningLevels, { [hydrogen]: 'high' });
        assert.equal(agent.modelCustomLabels?.[old], 'legacy-label');
        assert.equal(migrateAgentConfig(agent), false);
    }
});

test('Antigravity migration rewrites legacy credential paths only', () => {
    for (const [configPath, expected] of [
        ['~/.antigravity', '~/.gemini'],
        ['/home/user/.antigravity', '/home/user/.gemini'],
        ['/home/user/.antigravity/', '/home/user/.gemini'],
        ['/srv/custom-antigravity', '/srv/custom-antigravity'],
        [getManagedAgentConfigPath('agent-1', 'antigravity'), getManagedAgentConfigPath('agent-1', 'antigravity')],
    ]) {
        const agent = createAgent({ type: 'antigravity', configPath });
        migrateAgentConfig(agent);
        assert.equal(agent.configPath, expected);
        assert.equal(migrateAgentConfig(agent), false);
    }
});


test('Antigravity migration moves retired Gemini 3.6/3.7/3.8 Flash selections to Gemini 4 Hydrogen', () => {
    const hydrogen = 'antigravity-gemini-4-hydrogen';
    for (const version of ['3.6', '3.7', '3.8']) {
        for (const effort of ['low', 'medium', 'high'] as const) {
            const base = `antigravity-gemini-${version}-flash`;
            const saved = `${base}-${effort}`;
            const agent = createAgent({ type: 'antigravity', supportedModels: [saved, base], defaultModel: saved,
                modelCustomLabels: { [saved]: 'retained-flash' } });
            assert.equal(migrateAgentConfig(agent), true);
            assert.equal(agent.defaultModel, hydrogen);
            assert.ok(!agent.supportedModels.some(model => model.startsWith(base)));
            assert.equal(agent.supportedModels.filter(model => model === hydrogen).length, 1);
            assert.equal(agent.modelReasoningLevels?.[hydrogen], effort);
            assert.equal(agent.modelReasoningLevels?.[saved], undefined);
            // The custom label stays a durable route to Hydrogen at the saved effort.
            assert.equal(agent.modelCustomLabels?.[saved], 'retained-flash');
            assert.equal(toAntigravityCliModelId(saved), `gemini-4-hydrogen-${effort}`);
            assert.equal(getOpenRouterId(saved), 'google/gemini-4-hydrogen');
            assert.equal(toAntigravityCliModelId(agent.defaultModel!, agent.modelReasoningLevels?.[hydrogen]), `gemini-4-hydrogen-${effort}`);
            // Runs that reported the old identity still match the selection.
            assert.equal(antigravityModelIdsMatch(saved, `Gemini ${version} Flash (${effort[0].toUpperCase()}${effort.slice(1)})`), true);
            assert.equal(migrateAgentConfig(agent), false);
        }
        const base = `antigravity-gemini-${version}-flash`;
        // A saved base override carries over, and an existing Hydrogen override wins.
        const withOverride = createAgent({ type: 'antigravity', supportedModels: [base], defaultModel: base,
            modelReasoningLevels: { [base]: 'high' } });
        migrateAgentConfig(withOverride);
        assert.equal(withOverride.defaultModel, hydrogen);
        assert.deepEqual(withOverride.modelReasoningLevels, { [hydrogen]: 'high' });
        const both = createAgent({ type: 'antigravity', supportedModels: [base, hydrogen], defaultModel: hydrogen,
            modelReasoningLevels: { [base]: 'high', [hydrogen]: 'low' } });
        migrateAgentConfig(both);
        assert.deepEqual(both.modelReasoningLevels, { [hydrogen]: 'low' });
        assert.equal(both.supportedModels.filter(model => model === hydrogen).length, 1);
    }
});

test('Antigravity migration moves an agent defaulting to discontinued Gemini 3.8 Flash onto Hydrogen', () => {
    // The config a fresh instance saved while Gemini 3.8 Flash was the catalog default.
    const flash = 'antigravity-gemini-3.8-flash';
    const hydrogen = 'antigravity-gemini-4-hydrogen';
    const agent = createAgent({ type: 'antigravity', supportedModels: [flash, ...AGENT_DEFAULTS.antigravity.defaultModels],
        defaultModel: flash, cliVersionType: 'default', cliVersionResolved: AGENT_DEFAULT_VERSIONS.antigravity });
    assert.equal(migrateAgentConfig(agent), true);
    assert.equal(agent.defaultModel, hydrogen);
    assert.deepEqual(agent.supportedModels, AGENT_DEFAULTS.antigravity.defaultModels);
    assert.equal(toAntigravityCliModelId(agent.defaultModel), 'gemini-4-hydrogen-medium');
    assert.equal(migrateAgentConfig(agent), false);
});
