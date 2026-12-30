import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { SyntheticAgentConfig } from '@propr/shared';

let prReviewUsePanel = false;
let panelReadError = false;
let lastPanelRead: unknown;
let prReviewModel = 'herc:reviewer';
let panelSettings = {
    panelSize: 2,
    models: [] as string[],
    excludeAuthor: true,
};

const MOCK_SYNTHETIC_AGENTS: SyntheticAgentConfig[] = [
    {
        id: 'syn-herc',
        alias: 'herc',
        enabled: true,
        defaultModel: 'reviewer',
        models: [
            {
                id: 'reviewer',
                displayName: 'Reviewer Pool',
                enabled: true,
                strategy: 'usage_based',
                members: [
                    { id: 'm1', directAgentAlias: 'claude', model: 'claude-opus-5-5', enabled: true, priority: 100 },
                    { id: 'm2', directAgentAlias: 'codex', model: 'gpt-6.2-astra', enabled: true, priority: 90 },
                    { id: 'm3', directAgentAlias: 'antigravity', model: 'antigravity-gemini-4-neon', enabled: true, priority: 80 },
                ],
            },
        ],
    },
];

const AGENT_TYPES: Record<string, string> = {
    claude: 'claude',
    codex: 'codex',
    antigravity: 'antigravity',
};

const mockRegistry = {
    ensureInitialized: async () => {},
    getAgentByAlias: (alias: string) => (
        AGENT_TYPES[alias]
            ? { config: { alias, type: AGENT_TYPES[alias], enabled: true, supportedModels: [] } }
            : undefined
    ),
    getDefaultAgent: () => ({ config: { alias: 'claude', type: 'claude', enabled: true } }),
};

const actualCore = await import('@propr/core');
await mock.module('@propr/core', {
    namedExports: {
        ...actualCore,
        AgentRegistry: { getInstance: () => mockRegistry },
        loadPrReviewModel: async () => prReviewModel,
        loadPrReviewUsePanel: async () => prReviewUsePanel,
        loadSyntheticAgents: async () => MOCK_SYNTHETIC_AGENTS,
        loadUltrafixReviewPanelSettings: async (options: unknown) => {
            lastPanelRead = options;
            if (panelReadError) throw new Error('fixture settings read failed');
            return panelSettings;
        },
        resolveLlmLabel: async (label: string) => {
            if (label.includes(':')) {
                const [agentAlias, model] = label.split(':', 2);
                return { agentAlias, model };
            }
            if (label.startsWith('gpt-')) return { agentAlias: 'codex', model: label };
            if (label.startsWith('antigravity-')) return { agentAlias: 'antigravity', model: label };
            return { agentAlias: 'claude', model: label };
        },
    },
});

const { resolveReviewAssignments, buildReviewPanelOptions } = await import('../src/jobs/reviewModelResolution.js');
const { db } = actualCore;

after(async () => {
    await db.destroy();
});

const noopLogger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
} as unknown as Parameters<typeof resolveReviewAssignments>[2];

test('plain /review uses multi-agent panel when pr_review_use_panel is true', async () => {
    prReviewUsePanel = true;
    prReviewModel = 'herc:reviewer';
    panelSettings = { panelSize: 2, models: [], excludeAuthor: true };

    const assignments = await resolveReviewAssignments(undefined, undefined, noopLogger, {
        reviewPanel: {
            author: { agentAlias: 'claude', model: 'claude-opus-5-5', providerFamily: 'claude' },
        },
    });

    assert.deepEqual(
        assignments.map(a => `${a.agentAlias}:${a.model}`),
        ['codex:gpt-6.2-astra', 'antigravity:antigravity-gemini-4-neon'],
    );
});

test('plain /review uses explicit ultrafix_review_models pool when pr_review_use_panel is true', async () => {
    prReviewUsePanel = true;
    prReviewModel = 'claude:claude-opus-5-5';
    panelSettings = {
        panelSize: 2,
        models: ['claude:claude-opus-5-5', 'codex:gpt-6.2-astra', 'antigravity:antigravity-gemini-4-neon'],
        excludeAuthor: true,
    };

    const assignments = await resolveReviewAssignments(undefined, undefined, noopLogger, {
        reviewPanel: {
            author: { agentAlias: 'codex', model: 'gpt-6.2-astra', providerFamily: 'codex' },
        },
    });

    assert.deepEqual(
        assignments.map(a => `${a.agentAlias}:${a.model}`),
        ['claude:claude-opus-5-5', 'antigravity:antigravity-gemini-4-neon'],
    );
});

test('plain /review stays single-reviewer when pr_review_use_panel is false', async () => {
    prReviewUsePanel = false;
    prReviewModel = 'claude:claude-opus-5-5';
    panelSettings = { panelSize: 3, models: [], excludeAuthor: true };

    const assignments = await resolveReviewAssignments(undefined, undefined, noopLogger, {
        reviewPanel: {
            author: { agentAlias: 'claude', model: 'claude-opus-5-5', providerFamily: 'claude' },
        },
    });

    assert.deepEqual(assignments.map(a => `${a.agentAlias}:${a.model}`), ['claude:claude-opus-5-5']);
});

test('explicit multi-model /review keeps the exact requested models even when pr_review_use_panel is true', async () => {
    prReviewUsePanel = true;
    prReviewModel = 'herc:reviewer';
    panelSettings = { panelSize: 3, models: [], excludeAuthor: true };

    const assignments = await resolveReviewAssignments(
        ['claude-opus-5-5', 'gpt-6.2-astra'],
        undefined,
        noopLogger,
        {
            reviewPanel: {
                author: { agentAlias: 'claude', model: 'claude-opus-5-5', providerFamily: 'claude' },
            },
        },
    );

    assert.deepEqual(
        assignments.map(a => `${a.agentAlias}:${a.model}`),
        ['claude:claude-opus-5-5', 'codex:gpt-6.2-astra'],
    );
});

test('plain /review falls back to single-reviewer when panelSize is 1', async () => {
    prReviewUsePanel = true;
    prReviewModel = 'claude:claude-opus-5-5';
    panelSettings = { panelSize: 1, models: [], excludeAuthor: true };

    const assignments = await resolveReviewAssignments(undefined, undefined, noopLogger, {
        reviewPanel: {
            author: { agentAlias: 'claude', model: 'claude-opus-5-5', providerFamily: 'claude' },
        },
    });

    assert.deepEqual(assignments.map(a => `${a.agentAlias}:${a.model}`), ['claude:claude-opus-5-5']);
});

test('single explicit /review <model> keeps the requested model even when pr_review_use_panel is true', async () => {
    prReviewUsePanel = true;
    prReviewModel = 'herc:reviewer';
    panelSettings = {
        panelSize: 2,
        models: ['claude:claude-opus-5-5', 'codex:gpt-6.2-astra', 'antigravity:antigravity-gemini-4-neon'],
        excludeAuthor: true,
    };

    const assignments = await resolveReviewAssignments(['devstral-2'], undefined, noopLogger, { reviewPanel: {} });

    assert.deepEqual(assignments.map(a => `${a.agentAlias}:${a.model}`), ['claude:devstral-2']);
});

test('single explicit /review <synthetic pool> still expands into a panel when pr_review_use_panel is true', async () => {
    prReviewUsePanel = true;
    prReviewModel = 'claude:claude-opus-5-5';
    panelSettings = {
        panelSize: 2,
        models: ['claude:claude-opus-5-5', 'codex:gpt-6.2-astra'],
        excludeAuthor: true,
    };

    const assignments = await resolveReviewAssignments(['herc:reviewer'], undefined, noopLogger, {
        reviewPanel: {
            author: { agentAlias: 'claude', model: 'claude-opus-5-5', providerFamily: 'claude' },
        },
    });

    assert.deepEqual(
        assignments.map(a => `${a.agentAlias}:${a.model}`),
        ['codex:gpt-6.2-astra', 'antigravity:antigravity-gemini-4-neon'],
    );
});

test('plain /review excludes the author from the actual PR head trailer only when a panel is enabled', async () => {
    prReviewModel = 'herc:reviewer';
    panelSettings = { panelSize: 2, models: [], excludeAuthor: true };
    const reads: string[] = [];
    const octokit = {
        request: async (_route: string, params: { commit_sha: string }) => {
            reads.push(params.commit_sha);
            return { data: { message: 'feat: invoice sync\n\nProPR-Agent: claude/claude-opus-5-5' } };
        },
    } as unknown as Parameters<typeof buildReviewPanelOptions>[0]['octokit'];
    const options = buildReviewPanelOptions({
        octokit, repoOwner: 'acme', repoName: 'shop', pullRequestNumber: 7, headSha: 'head-7',
    });

    prReviewUsePanel = false;
    await resolveReviewAssignments(undefined, undefined, noopLogger, options);
    assert.deepEqual(reads, []);

    prReviewUsePanel = true;
    const assignments = await resolveReviewAssignments(undefined, undefined, noopLogger, options);
    assert.deepEqual(reads, ['head-7']);
    assert.deepEqual(assignments.map(a => a.model), ['gpt-6.2-astra', 'antigravity-gemini-4-neon']);
});

test('Ultrafix review metadata selects its own configured pool and preserves the per-loop override', async () => {
    prReviewUsePanel = false;
    panelSettings = {
        panelSize: 1,
        models: ['codex:gpt-6.2-astra', 'antigravity:antigravity-gemini-4-neon'],
        excludeAuthor: false,
    };
    const options = buildReviewPanelOptions({
        octokit: {} as Parameters<typeof buildReviewPanelOptions>[0]['octokit'],
        repoOwner: 'acme', repoName: 'shop', pullRequestNumber: 7, headSha: 'head-7',
        ultrafixMeta: { reviewPanelSize: 2 },
    });
    const assignments = await resolveReviewAssignments(['herc:reviewer'], undefined, noopLogger, options);
    assert.deepEqual(assignments.map(a => a.model), ['gpt-6.2-astra', 'antigravity-gemini-4-neon']);
});

test('Ultrafix preserves required panel cardinality after duplicate or unavailable members', async () => {
    panelSettings = { panelSize: 2, models: ['claude:claude-opus-5-5', 'CLAUDE:CLAUDE-OPUS-5-5'], excludeAuthor: false };
    const seen: number[] = [];
    const assignments = await resolveReviewAssignments(undefined, undefined, noopLogger, { ultrafixPanel: { onPanelSize: size => seen.push(size) } });
    assert.deepEqual(seen, [2]);
    assert.deepEqual(lastPanelRead, { fresh: true });
    assert.ok(assignments.length < 2);
});
test('Ultrafix settings read failure never silently falls back to one reviewer', async () => {
    panelReadError = true;
    try {
        await assert.rejects(resolveReviewAssignments(undefined, undefined, noopLogger, { ultrafixPanel: {} }), /fixture settings read failed/);
    } finally { panelReadError = false; }
});
test('strict reviewer pin overrides an inherited panel but refuses a conflicting explicit count', async () => {
    const pin = { agentId: 'claude-id', agentAlias: 'claude', provider: 'claude', model: 'claude-opus-5-5' };
    const pins = { reviewer: pin, fixer: pin };
    const seen: number[] = [];
    assert.deepEqual(await resolveReviewAssignments(undefined, undefined, noopLogger, { pins, ultrafixPanel: { onPanelSize: size => seen.push(size) } }),
        [{ agentAlias: pin.agentAlias, model: pin.model, label: pin.model, pin }]);
    assert.deepEqual(seen, [1]);
    await assert.rejects(resolveReviewAssignments(undefined, undefined, noopLogger, { pins, ultrafixPanel: { panelSizeOverride: 2 } }), /requires reviewers=1/);
});
