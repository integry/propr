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

// No authoring task row exists on this instance, so only the trailer can identify the author.
let taskLookups = 0;
const db = () => {
    taskLookups++;
    const builder: any = {
        select: () => builder, where: () => builder, whereNot: () => builder, whereNotNull: () => builder,
        orderBy: () => builder, limit: async () => [], first: async () => undefined,
    };
    return builder;
};

const actualCore = await import('@propr/core');
await mock.module('@propr/core', {
    namedExports: {
        ...actualCore,
        db,
        AgentRegistry: { getInstance: () => registry },
        loadSyntheticAgents: async () => SYNTHETIC_AGENTS,
        loadUltrafixReviewPanelSettings: async () => ({ panelSize: 2, models: [], excludeAuthor: true }),
        loadPrReviewModel: async () => 'herc:reviewer',
        resolveLlmLabel: async (label: string) => { throw new Error(`no label ${label}`); },
    },
});

const { resolveReviewAssignments } = await import('../src/jobs/reviewModelResolution.ts');
const { parseAuthorFromCommitMessage } = await import('../src/jobs/reviewPanelSelection.ts');

const panelTarget = { repoOwner: 'acme', repoName: 'shop', pullRequestNumber: 7 };

test('a ProPR-Agent trailer on the PR head commit excludes the authoring provider from the panel', async () => {
    let loads = 0;
    const assignments = await resolveReviewAssignments(undefined, null, logger as any, {
        ultrafixPanel: {
            ...panelTarget,
            loadHeadCommitMessage: async () => {
                loads++;
                return 'feat: add invoice sync\n\nProPR-Agent: claude/claude-opus-5-5';
            },
        },
    });
    assert.equal(loads, 1);
    assert.deepEqual(assignments.map(a => a.model).sort(), ['antigravity-gemini-4-neon', 'gpt-6.2-astra']);
});

test('an unknown ProPR-Agent trailer is no author, so the task lookup still runs', async () => {
    assert.equal(parseAuthorFromCommitMessage('fix: x\n\nProPR-Agent: unknown'), null);
    const before = taskLookups;
    const assignments = await resolveReviewAssignments(undefined, null, logger as any, {
        ultrafixPanel: { ...panelTarget, loadHeadCommitMessage: async () => 'fix: x\n\nProPR-Agent: unknown' },
    });
    assert.ok(taskLookups > before, 'falls through to the authoring task lookup');
    // No author is known anywhere, so the highest-priority distinct families are picked.
    assert.deepEqual(assignments.map(a => a.model), ['claude-opus-5-5', 'gpt-6.2-astra']);
});

test('a failed head commit read falls back to the remaining author sources', async () => {
    const assignments = await resolveReviewAssignments(undefined, null, logger as any, {
        ultrafixPanel: { ...panelTarget, loadHeadCommitMessage: async () => { throw new Error('GitHub 502'); } },
    });
    assert.equal(assignments.length, 2);
});

test('the head commit is not read when no panel is active', async () => {
    let loads = 0;
    await resolveReviewAssignments(['claude-opus-5-5'], null, logger as any, {
        ultrafixPanel: { ...panelTarget, panelSizeOverride: 1, loadHeadCommitMessage: async () => { loads++; return null; } },
    }).catch(() => []);
    assert.equal(loads, 0);
});

after(async () => {
    await actualCore.closeConnection();
});
