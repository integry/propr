import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import type { SyntheticAgentConfig } from '@propr/shared';

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

const SYNTHETIC_AGENTS: SyntheticAgentConfig[] = [{
    id: 'syn-herc',
    alias: 'herc',
    enabled: true,
    defaultModel: 'reviewer',
    models: [{
        id: 'reviewer',
        displayName: 'Reviewer Pool',
        enabled: true,
        strategy: 'usage_based',
        members: [
            { id: 'm1', directAgentAlias: 'claude', model: 'claude-opus-5-5', enabled: true, priority: 100 },
            { id: 'm2', directAgentAlias: 'codex', model: 'gpt-6.2-astra', enabled: true, priority: 90 },
            { id: 'm3', directAgentAlias: 'antigravity', model: 'antigravity-gemini-4-neon', enabled: true, priority: 80 },
        ],
    }],
}] as SyntheticAgentConfig[];

const AGENT_TYPES: Record<string, string> = { claude: 'claude', codex: 'codex', antigravity: 'antigravity' };
const registry = {
    ensureInitialized: async () => {},
    getAgentByAlias: (alias: string) => AGENT_TYPES[alias]
        ? { config: { alias, type: AGENT_TYPES[alias], enabled: true } }
        : undefined,
};

let configuredModels: string[] = [];

const actualCore = await import('@propr/core');
await mock.module('@propr/core', {
    namedExports: {
        ...actualCore,
        AgentRegistry: { getInstance: () => registry },
        loadSyntheticAgents: async () => SYNTHETIC_AGENTS,
        loadUltrafixReviewPanelSettings: async () => ({ panelSize: 2, models: configuredModels, excludeAuthor: false }),
        loadPrReviewModel: async () => 'herc:reviewer',
        resolveLlmLabel: async (label: string) => {
            const [agentAlias, model] = label.split(':');
            if (!model || !AGENT_TYPES[agentAlias]) throw new Error(`no label ${label}`);
            return { agentAlias, model };
        },
    },
});

const { resolveReviewAssignments } = await import('../src/jobs/reviewModelResolution.ts');

const panel = { repoOwner: 'acme', repoName: 'shop', pullRequestNumber: 7, loadHeadCommitMessage: async () => null };

test('a configured reviewer list beats a Synthetic pool passed as the review model', async () => {
    configuredModels = ['codex:gpt-6.2-astra', 'antigravity:antigravity-gemini-4-neon'];
    const assignments = await resolveReviewAssignments(['herc:reviewer'], null, logger as any, { ultrafixPanel: panel });
    assert.deepEqual(assignments.map(a => a.model).sort(), ['antigravity-gemini-4-neon', 'gpt-6.2-astra']);
});

test('a configured reviewer list beats a pr_review_model pool when no review model is passed', async () => {
    configuredModels = ['codex:gpt-6.2-astra', 'antigravity:antigravity-gemini-4-neon'];
    const assignments = await resolveReviewAssignments(undefined, null, logger as any, { ultrafixPanel: panel });
    assert.deepEqual(assignments.map(a => a.model).sort(), ['antigravity-gemini-4-neon', 'gpt-6.2-astra']);
});

test('an empty reviewer list falls back to expanding the requested Synthetic pool', async () => {
    configuredModels = [];
    const assignments = await resolveReviewAssignments(['herc:reviewer'], null, logger as any, { ultrafixPanel: panel });
    assert.deepEqual(assignments.map(a => a.model), ['claude-opus-5-5', 'gpt-6.2-astra']);
});

after(async () => {
    await actualCore.closeConnection();
});
