import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import type { SyntheticAgentConfig } from '@propr/shared';
import {
    parseUltrafixReviewPanelSize,
    isUltrafixReviewPanelSize,
} from '@propr/shared';
import { db, parseSlashCommand, buildCommandMeta } from '@propr/core';

after(async () => {
    await db.destroy();
});
import {
    expandSyntheticPoolCandidates,
    inferProviderFamily,
    parseAuthorFromCommitMessage,
    selectReviewPanelMembers,
    type ReviewPanelCandidate,
} from '../src/jobs/reviewPanelSelection.js';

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
                    { id: 'm4', directAgentAlias: 'claude', model: 'claude-sonnet-5-5', enabled: true, priority: 70 },
                    { id: 'm5', directAgentAlias: 'vibe', model: 'devstral-2', enabled: false, priority: 60 },
                ],
            },
        ],
    },
];

const MOCK_REGISTRY = {
    getAgentByAlias(alias: string) {
        const types: Record<string, string> = {
            claude: 'claude',
            codex: 'codex',
            antigravity: 'antigravity',
            vibe: 'vibe',
        };
        return types[alias]
            ? { config: { alias, type: types[alias], enabled: true } } as never
            : undefined;
    },
};

test('inferProviderFamily maps cross-provider and Antigravity-hosted models accurately', () => {
    assert.equal(inferProviderFamily('claude-opus-5-5', 'claude', 'claude'), 'claude');
    assert.equal(inferProviderFamily('antigravity-claude-opus-5.5', 'antigravity', 'antigravity'), 'claude');
    assert.equal(inferProviderFamily('antigravity-gemini-4-neon', 'antigravity', 'antigravity'), 'gemini');
    assert.equal(inferProviderFamily('gpt-6.2-astra', 'codex', 'codex'), 'openai');
    assert.equal(inferProviderFamily('devstral-2', 'vibe', 'vibe'), 'mistral');
});

test('parseAuthorFromCommitMessage extracts agent alias, model, and provider family from ProPR-Agent trailer', () => {
    const parsed = parseAuthorFromCommitMessage(
        'feat: add invoice sync\n\nProPR-Agent: claude/claude-opus-5-5\n',
    );
    assert.deepEqual(parsed, {
        agentAlias: 'claude',
        model: 'claude-opus-5-5',
        providerFamily: 'claude',
    });

    assert.equal(parseAuthorFromCommitMessage('chore: plain commit without trailer'), null);
});

test('pool matching ignores case, preserves model suffixes and distinguishes misses', () => {
    const pool = structuredClone(MOCK_SYNTHETIC_AGENTS);
    pool[0].models[0].id = 'reviewer:v2';
    const expected = expandSyntheticPoolCandidates('herc:reviewer', MOCK_SYNTHETIC_AGENTS, MOCK_REGISTRY);
    assert.deepEqual(expandSyntheticPoolCandidates('Herc:Reviewer:V2', pool, MOCK_REGISTRY), expected);
    assert.deepEqual(expandSyntheticPoolCandidates('Herc~Reviewer', MOCK_SYNTHETIC_AGENTS, MOCK_REGISTRY), expected);
    assert.equal(expandSyntheticPoolCandidates('herc:missing', pool, MOCK_REGISTRY), null);
});

test('expandSyntheticPoolCandidates expands enabled members sorted by priority and skips disabled members', () => {
    const expanded = expandSyntheticPoolCandidates('herc:reviewer', MOCK_SYNTHETIC_AGENTS, MOCK_REGISTRY);
    assert.ok(expanded);
    assert.deepEqual(
        expanded.map(c => ({ agentAlias: c.agentAlias, model: c.model, family: c.providerFamily })),
        [
            { agentAlias: 'claude', model: 'claude-opus-5-5', family: 'claude' },
            { agentAlias: 'codex', model: 'gpt-6.2-astra', family: 'openai' },
            { agentAlias: 'antigravity', model: 'antigravity-gemini-4-neon', family: 'gemini' },
            { agentAlias: 'claude', model: 'claude-sonnet-5-5', family: 'claude' },
        ],
    );

    // Also supports GitHub label tilde syntax (`herc~reviewer`).
    const expandedTilde = expandSyntheticPoolCandidates('herc~reviewer', MOCK_SYNTHETIC_AGENTS, MOCK_REGISTRY);
    assert.equal(expandedTilde?.length, 4);
    assert.equal(expandSyntheticPoolCandidates('claude:claude-opus-5-5', MOCK_SYNTHETIC_AGENTS, MOCK_REGISTRY), null);
});

test('selectReviewPanelMembers excludes PR author provider and selects distinct cross-provider reviewers', () => {
    const candidates = expandSyntheticPoolCandidates('herc:reviewer', MOCK_SYNTHETIC_AGENTS, MOCK_REGISTRY)!;

    // Claude authored the PR -> picks OpenAI + Gemini (excluding both Claude Opus and Claude Sonnet).
    const forClaudeAuthor = selectReviewPanelMembers({
        candidates,
        panelSize: 2,
        excludeAuthor: true,
        author: { agentAlias: 'claude', model: 'claude-opus-5-5', providerFamily: 'claude' },
    });
    assert.deepEqual(
        forClaudeAuthor.map(a => `${a.agentAlias}:${a.model}`),
        ['codex:gpt-6.2-astra', 'antigravity:antigravity-gemini-4-neon'],
    );

    // Codex/OpenAI authored the PR -> picks Claude + Gemini (distinct providers, not two Claude models).
    const forCodexAuthor = selectReviewPanelMembers({
        candidates,
        panelSize: 2,
        excludeAuthor: true,
        author: { agentAlias: 'codex', model: 'gpt-6.2-astra', providerFamily: 'openai' },
    });
    assert.deepEqual(
        forCodexAuthor.map(a => `${a.agentAlias}:${a.model}`),
        ['claude:claude-opus-5-5', 'antigravity:antigravity-gemini-4-neon'],
    );

    // Panel size 3 for Claude author -> fills 2 cross-provider + falls back to different Claude model (Sonnet), never Opus.
    const panelOf3 = selectReviewPanelMembers({
        candidates,
        panelSize: 3,
        excludeAuthor: true,
        author: { agentAlias: 'claude', model: 'claude-opus-5-5', providerFamily: 'claude' },
    });
    assert.deepEqual(
        panelOf3.map(a => `${a.agentAlias}:${a.model}`),
        ['codex:gpt-6.2-astra', 'antigravity:antigravity-gemini-4-neon', 'claude:claude-sonnet-5-5'],
    );
});

test('selectReviewPanelMembers falls back gracefully on single-model pools and honors excludeAuthor=false', () => {
    const single: ReviewPanelCandidate[] = [
        { agentAlias: 'claude', model: 'claude-opus-5-5', label: 'claude:claude-opus-5-5', providerFamily: 'claude' },
    ];
    const fallback = selectReviewPanelMembers({
        candidates: single,
        panelSize: 2,
        excludeAuthor: true,
        author: { agentAlias: 'claude', model: 'claude-opus-5-5', providerFamily: 'claude' },
    });
    assert.deepEqual(fallback.map(a => a.model), ['claude-opus-5-5']);

    const candidates = expandSyntheticPoolCandidates('herc:reviewer', MOCK_SYNTHETIC_AGENTS, MOCK_REGISTRY)!;
    const withoutExclusion = selectReviewPanelMembers({
        candidates,
        panelSize: 2,
        excludeAuthor: false,
        author: { agentAlias: 'claude', model: 'claude-opus-5-5', providerFamily: 'claude' },
    });
    assert.deepEqual(
        withoutExclusion.map(a => `${a.agentAlias}:${a.model}`),
        ['claude:claude-opus-5-5', 'codex:gpt-6.2-astra'],
    );
});

test('ultrafixReviewPanel size parsing and /ultrafix reviewers= command syntax', () => {
    assert.equal(parseUltrafixReviewPanelSize(2), 2);
    assert.equal(parseUltrafixReviewPanelSize('3'), 3);
    assert.equal(parseUltrafixReviewPanelSize(0), null);
    assert.equal(parseUltrafixReviewPanelSize(6), null);
    assert.equal(isUltrafixReviewPanelSize(5), true);

    const parsed = parseSlashCommand('/ultrafix goal=8 max=4 model=herc:reviewer reviewers=2');
    assert.ok(parsed);
    const meta = buildCommandMeta(parsed);
    assert.equal(meta.mode, 'ultrafix');
    assert.equal(meta.goal, 8);
    assert.equal(meta.maxCycles, 4);
    assert.equal(meta.reviewModel, 'herc:reviewer');
    assert.equal(meta.reviewPanelSize, 2);

    const invalid = parseSlashCommand('/ultrafix goal=8 reviewers=9');
    assert.ok(invalid);
    const invalidMeta = buildCommandMeta(invalid);
    assert.equal(invalidMeta.mode, 'ultrafix');
    assert.match(invalidMeta.error ?? '', /between 1 and 5/);
});
