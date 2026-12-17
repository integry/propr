/**
 * Declined findings reach the reviewer through the review job (issue #4015)
 * for a manual `/review` and an Ultrafix review cycle alike: they are read
 * from ProPR's fix summary comments, not from the comment history Ultrafix
 * omits. Only GitHub, settings, routing, Ultrafix state and persistence are
 * stubbed; the review job, runner, collector and prompt builder are real.
 */
import assert from 'node:assert/strict';
import { createReviewTaskStateFixture } from './fixtures/reviewTaskState.js';
import { after, mock, test } from 'node:test';

process.env.PROPR_DEMO_MODE = 'true';
const core = await import('@propr/core');
const shared = await import('@propr/shared');
const realContextHelpers = await import('../src/jobs/reviewContextHelpers.js');
const realJobHelpers = await import('../src/jobs/prCommentJobHelpers.js');
const realJobUtils = await import('../src/jobs/prCommentJobUtils.js');
const realAgentUtils = await import('../src/jobs/prCommentAgentUtils.js');
const realNetworkEgress = await import('../src/jobs/networkEgress.js');
const realRepositoryWorkflow = await import('../src/jobs/repositoryWorkflow.js');
const realOrchestration = await import('../src/jobs/ultrafixOrchestrationService.js');
const realCiWaitNotice = await import('../src/jobs/ultrafixCiWaitNotice.js');
const { preparePRDiff, assemblePRDiff } = await import('../src/jobs/prDiffFormatting.js');
const { buildDeclinedFindingsSection } = await import('../src/jobs/reviewFindingDeclines.js');
const { buildDeclinedFindingMarkers } = await import('../src/shared/workEvidenceMarker.js');

const BOT = 'propr-dev[bot]';
const DECLINE = { findingId: 'F3', commentId: 500, reason: 'already_fixed' as const, explanation: 'Commit abc123 already scopes the key.' };
const FIX_SUMMARY = {
    id: 700, user: { login: BOT }, created_at: '2026-12-02T00:00:00Z',
    body: `✅ **Changes committed**\n\n${buildDeclinedFindingsSection([DECLINE])}---\n<!-- propr:work-evidence phase=completed trigger-comment-ids=600 -->\n${buildDeclinedFindingMarkers([DECLINE])}`,
};
// Issue #4040: a review raising F3 to F5, then a completed `/fix F3 F5` run.
const { renderPublicReview } = await import('../src/jobs/reviewOutputParser.js');
const ADDRESSED_REVIEW = {
    id: 510, user: { login: BOT }, created_at: '2026-12-03T00:00:00Z',
    body: renderPublicReview([
        '## Overall Evaluation', 'Evaluation.', '## Actionable Findings',
        ...[3, 4, 5].flatMap((id, index) => [
            `### F${index + 1}: Token leaks into logs ${id}`, '- **category:** security',
            `- **violatedRequirement:** Tokens must never be logged ${id}.`, `- **evidence:** \`src/log.ts:${id}\` — static trace.`,
            '- **introducedByPR:** true — the PR added logging.', '- **requiredForMerge:** true', `- **minimumCorrection:** Redact token ${id}.`,
        ]),
        '## Suggestions and Follow-ups', 'No suggestions.', '## Score', 'Score: 5/10',
    ].join('\n'), undefined, { firstFindingNumber: 3 })!,
};
const ADDRESSED_FIX_SUMMARY = {
    id: 720, user: { login: BOT }, created_at: '2026-12-04T00:00:00Z',
    body: '✅ **Applied the requested follow-up changes** in commit 1a2b3c4\n\n> Addressed findings F3, F5\n\n## Summary of Changes\n\nRedacted tokens.\n\n---\n<!-- propr:work-evidence phase=completed trigger-comment-ids=710 -->',
};
let allComments: unknown[] = [];

const prData = { data: {
    head: { sha: 'head', ref: 'feature', repo: { name: 'propr', owner: { login: 'integry' } } },
    body: 'Pull request body.', labels: [], user: { login: 'integry' }, title: 'Feature',
} };
const prompts: string[] = [];
const registry = {
    ensureInitialized: async () => undefined,
    getAgentByAlias: () => ({ config: { alias: 'codex', type: 'codex' } }),
    beginRoutingSession: () => ({
        select: async () => ({ physicalAgentAlias: 'codex', physicalModel: 'gpt-6-astra' }),
        analyze: async (prompt: string) => {
            prompts.push(prompt);
            return { response: '## Overall Evaluation\nok\n\nScore: 9/10', modelUsed: 'gpt-6-astra', executionTimeMs: 1, success: true };
        },
    }),
};
let commentId = 9000;
const octokit = {
    auth: async () => ({ token: 'token' }),
    request: async (route: string) => {
        if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') return prData;
        return { data: { id: ++commentId, html_url: 'https://github.test/comment', user: { login: BOT } } };
    },
    paginate: async () => { throw new Error('not available'); },
};

await mock.module('@propr/core', { namedExports: {
    ...core,
    AgentRegistry: { getInstance: () => registry },
    getAuthenticatedOctokit: async () => octokit,
    withRetry: async (fn: () => unknown) => fn(),
    resolveEpicReviewContext: async () => null,
} });
await mock.module('../src/jobs/reviewContextHelpers.js', { namedExports: {
    ...realContextHelpers,
    fetchReviewContext: async () => {
        const prepareDiff = () => {
            const prepared = preparePRDiff([{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n a\n+b' }], 4000000);
            return { preparedDiff: prepared, prDiff: assemblePRDiff(prepared, new Set(prepared.files.map(file => file.filename))).diff };
        };
        return {
            allComments, commentHistory: 'Comment history for manual reviews.\n',
            linkedIssueResult: { context: '', linkedIssueNumber: null, linkedIssueLabels: [], acceptanceCriteria: [] },
            ...prepareDiff(), prepareDiff,
            changedFilePaths: ['src/a.ts'], fileContents: '', checkSummary: '', hasCurrentCheckFailure: false,
        };
    },
} });
await mock.module('../src/jobs/reviewRuntimeSettings.js', { namedExports: {
    loadReviewRuntimeSettings: async () => ({
        reviewPromptOverride: '', reviewContextEnabled: false, reviewContextModel: '', fastAnalysisModel: '',
        configuredReviewMaxContextTokens: 0, reviewContextBudgetPercent: 100,
    }),
} });
await mock.module('../src/jobs/reviewModelResolution.js', { namedExports: {
    resolveReviewAssignments: async () => [{ agentAlias: 'codex', model: 'gpt-6-astra', label: 'Astra' }],
    buildReviewPanelOptions: () => undefined,
} });
await mock.module('../src/jobs/ultrafixOrchestrationService.js', { namedExports: { ...realOrchestration, loadState: async () => null } });
await mock.module('../src/jobs/ultrafixCiWaitNotice.js', { namedExports: {
    ...realCiWaitNotice,
    postReviewStartingComment: async () => ({ data: { id: ++commentId, html_url: 'https://github.test/comment', user: { login: BOT } } }),
} });
await mock.module('../src/jobs/ultrafixLoopContinuation.js', { namedExports: { continueUltrafixLoop: async () => ({ status: 'stopped' }) } });
await mock.module('../src/jobs/prCommentJobHelpers.js', { namedExports: { ...realJobHelpers, updateTaskTitleForPR: async () => undefined } });
await mock.module('../src/jobs/prCommentJobUtils.js', { namedExports: { ...realJobUtils, fetchOriginalContributionDiscussion: async () => '' } });
await mock.module('../src/jobs/prCommentAgentUtils.js', { namedExports: { ...realAgentUtils, generateSummaryTitle: async () => 'Review' } });
await mock.module('../src/jobs/networkEgress.js', { namedExports: {
    ...realNetworkEgress, runWithNetworkPolicy: async (_options: unknown, execute: () => Promise<unknown>) => execute(),
} });
await mock.module('../src/jobs/repositoryWorkflow.js', { namedExports: { ...realRepositoryWorkflow, prepareRepositoryWorkflow: async () => undefined } });
await mock.module('../src/jobs/reviewFindingNumberAllocator.js', { namedExports: {
    buildReviewCommentWithReservedRecordRanges: async () => ({ reviewCommentBody: 'review', findingCount: 0, suggestionCount: 0 }),
} });
await mock.module('../src/jobs/reviewResultMetrics.js', { namedExports: { recordReviewMetrics: async () => undefined } });
await mock.module('../src/jobs/reviewScorePersistence.js', { namedExports: { persistReviewScores: async () => undefined } });

const { executeReviewProcessing } = await import('../src/jobs/prCommentReviewJob.js');
after(core.closeConnection);

const store = new Map<string, string>();
const redisClient = {
    async get(key: string) { return store.get(key) ?? null; },
    async set(key: string, value: string) { store.set(key, value); return 'OK'; },
    async del(key: string) { store.delete(key); return 1; },
    async eval() { return null; },
};
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };

async function review(kind: 'manual' | 'ultrafix'): Promise<string> {
    prompts.length = 0;
    const result = await executeReviewProcessing({
        job: { id: 'job', data: { commandMode: 'review', ...(kind === 'ultrafix' && { ultrafixMeta: { workEpoch: 1 } }) } },
        context: { pullRequestNumber: 42, repoOwner: 'integry', repoName: 'propr', correlationId: 'correlation', correlatedLogger: logger },
        llm: null, taskId: `${kind}-review-task`, redisClient,
        stateManager: createReviewTaskStateFixture(`${kind}-review-task`),
        state: {},
        validatePRAndComments: async () => ({
            skip: false, prData, llm: null,
            unprocessedComments: [{ id: kind === 'manual' ? 800 : 0, body: '/review', author: kind === 'manual' ? 'integry' : 'propr-ultrafix', type: 'issue' }],
        }),
    } as never);
    assert.equal(result.status, 'complete');
    assert.equal(prompts.length, 1);
    return prompts[0];
}

for (const kind of ['manual', 'ultrafix'] as const) {
    test(`a ${kind} review includes the declined findings section only when the PR has declines`, async () => {
        allComments = [FIX_SUMMARY];
        const withDeclines = await review(kind);
        assert.ok(withDeclines.includes('**DECLINED FINDINGS'));
        assert.ok(withDeclines.includes('- **F3** — declined as `already_fixed` (review comment 500, which is no longer available; fix summary comment 700)'));
        assert.ok(withDeclines.includes(`Fix agent's explanation: ${DECLINE.explanation}`));
        assert.ok(withDeclines.includes(shared.DECLINED_FINDINGS_REVIEW_GUIDANCE));

        allComments = [];
        const withoutDeclines = await review(kind);
        assert.ok(!withoutDeclines.includes('**DECLINED FINDINGS'));
        assert.ok(!withoutDeclines.includes(shared.DECLINED_FINDINGS_REVIEW_GUIDANCE));
    });
}

for (const kind of ['manual', 'ultrafix'] as const) {
    test(`a ${kind} review lists the findings a completed fix run addressed since the previous review`, async () => {
        allComments = [ADDRESSED_REVIEW, ADDRESSED_FIX_SUMMARY];
        const withAddressed = await review(kind);
        assert.ok(withAddressed.includes('**FINDINGS ADDRESSED SINCE THE PREVIOUS REVIEW'));
        assert.ok(withAddressed.includes('- **F3: Token leaks into logs 3** — addressed in commit 1a2b3c4 (review comment 510; fix summary comment 720)'));
        assert.ok(withAddressed.includes('  - Required behavior: Tokens must never be logged 5.'));
        assert.ok(withAddressed.includes(shared.ADDRESSED_FINDINGS_REVIEW_GUIDANCE));

        // Only the review, no fix run since: the prompt has neither the section nor its guidance.
        allComments = [ADDRESSED_REVIEW];
        const withoutAddressed = await review(kind);
        assert.ok(!withoutAddressed.includes('FINDINGS ADDRESSED SINCE THE PREVIOUS REVIEW'));
        assert.ok(!withoutAddressed.includes(shared.ADDRESSED_FINDINGS_REVIEW_GUIDANCE));
    });
}
