import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import type { SyntheticAgentConfig, SyntheticUsageLimits } from '@propr/shared';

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

test('unregistered direct agents cannot consume panel slots when their pool members are still enabled', async t => {
    configuredModels = ['herc:reviewer'];
    const lookup = registry.getAgentByAlias;
    t.mock.method(registry, 'getAgentByAlias', (alias: string) => alias === 'claude' ? undefined : lookup(alias));
    const assignments = await resolveReviewAssignments(undefined, null, logger as any, { ultrafixPanel: panel });
    assert.deepEqual(assignments.map(a => a.agentAlias), ['codex', 'antigravity']);
});

test('panel expansion respects member usage caps and unavailable snapshots before assigning slots', async t => {
    configuredModels = ['herc:reviewer'];
    const members = SYNTHETIC_AGENTS[0].models[0].members;
    t.after(() => { for (const member of members) delete member.usageLimits; });
    members[0].usageLimits = { sessionMaxPercent: 50 };
    members[1].usageLimits = { weeklyMaxPercent: 80 };
    t.mock.method(actualCore.AliasSpecificAgentTankSnapshotProvider.prototype, 'getReading',
        async (alias: string, limits?: SyntheticUsageLimits, wait?: string) => {
            assert.equal(wait, 'probe');
            assert.deepEqual(limits, members.find(member => member.directAgentAlias === alias)?.usageLimits);
            if (alias === 'antigravity') return { state: 'unknown', snapshot: null };
            return { state: 'fresh', snapshot: { directAgentAlias: alias, capturedAt: new Date(), sessionPercent: 95, weeklyPercent: 79 } };
        });
    const assignments = await resolveReviewAssignments(undefined, null, logger as any, { ultrafixPanel: panel });
    assert.deepEqual(assignments.map(a => a.agentAlias), ['codex', 'antigravity']);
    members[1].usageLimits = { weeklyMaxPercent: 79 };
    members[2].usageLimits = { sessionMaxPercent: 75 };
    await assert.rejects(resolveReviewAssignments(['claude:claude-opus-5-5'], null, logger as any, { ultrafixPanel: panel }),
        /no eligible reviewers/i, 'a completely capped panel must not fall through to a direct model');
});

test('panel selection rejects a below-cap reading for a sibling account', async t => {
    configuredModels = ['herc:reviewer'];
    const member = SYNTHETIC_AGENTS[0].models[0].members[0];
    member.usageLimits = { sessionMaxPercent: 50 };
    t.after(() => { delete member.usageLimits; });
    t.mock.method(actualCore.AliasSpecificAgentTankSnapshotProvider.prototype, 'getReading', async () => ({
        state: 'fresh', snapshot: { directAgentAlias: 'other-claude', capturedAt: new Date(), sessionPercent: 5 },
    }));
    const assignments = await resolveReviewAssignments(undefined, null, logger as any, { ultrafixPanel: panel });
    assert.deepEqual(assignments.map(a => a.agentAlias), ['codex', 'antigravity']);
});

after(async () => {
    await actualCore.closeConnection();
});
