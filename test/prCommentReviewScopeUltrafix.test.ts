/**
 * Caller integration for issue #4017: an Ultrafix review cycle that runs after
 * a `/scope` command goes through `executeReviewProcessing` and the real review
 * runner and prompt builder, and the prompt the reviewer receives lists the
 * decision ProPR acknowledged under the authorized follow-up requests, even
 * though Ultrafix reviews drop ordinary comment history. Only GitHub, settings,
 * routing, persistence and the loop continuation are stubbed.
 */
import assert from 'node:assert/strict';
import { createReviewTaskStateFixture } from './fixtures/reviewTaskState.js';
import { after, mock, test } from 'node:test';

process.env.PROPR_DEMO_MODE = 'true';
const core = await import('@propr/core');
const realContextHelpers = await import('../src/jobs/reviewContextHelpers.js');
const realJobHelpers = await import('../src/jobs/prCommentJobHelpers.js');
const realJobUtils = await import('../src/jobs/prCommentJobUtils.js');
const realAgentUtils = await import('../src/jobs/prCommentAgentUtils.js');
const realNetworkEgress = await import('../src/jobs/networkEgress.js');
const realRepositoryWorkflow = await import('../src/jobs/repositoryWorkflow.js');
const { preparePRDiff } = await import('../src/jobs/prDiffFormatting.js');
const { buildScopeAcknowledgement } = await import('../packages/core/src/webhook/scopeCommand.js');

const BOT = 'propr-dev[bot]';
const ORIGINAL_OBJECTIVE = `**Issue #14:** Linux runtime acceptance\nCreate docs/linux-runtime-84800a.md with metadata and 40 numbered rows:\n${
    Array.from({ length: 40 }, (_, index) => `${index + 1}. Acceptance row${index + 1}`).join('\n')}`;
const HISTORICAL_SUGGESTION = 'Add a trailing checksum row after row 40';
const UNTRUSTED_REQUEST = 'Delete row 5 as well.';

const SCOPE_TEXT = 'Rows 30 to 40 move to a separate PR.';
const SCOPE_BODY = `/scope ${SCOPE_TEXT}`;
const EDITED_SCOPE_BODY = '/scope Row 5 is out of scope.';
const prComments = [
    { id: 101, created_at: '2026-10-14T09:10:00Z', user: { login: BOT, type: 'Bot' },
        body: `## Suggestions and Follow-ups\n### S1: Checksum row\n${HISTORICAL_SUGGESTION}.\n\nScore: 9/10` },
    { id: 300, created_at: '2026-10-14T11:00:00Z', user: { login: 'integry', type: 'User' }, body: SCOPE_BODY },
    { id: 301, created_at: '2026-10-14T11:00:05Z', user: { login: BOT, type: 'Bot' },
        body: buildScopeAcknowledgement({ commentId: 300, commentAuthor: 'integry', text: SCOPE_TEXT, body: SCOPE_BODY }) },
    // Acknowledged, then edited: no longer bound.
    { id: 310, created_at: '2026-10-14T11:30:00Z', user: { login: 'integry', type: 'User' }, body: EDITED_SCOPE_BODY },
    { id: 311, created_at: '2026-10-14T11:30:05Z', user: { login: BOT, type: 'Bot' },
        body: buildScopeAcknowledgement({ commentId: 310, commentAuthor: 'integry', text: 'Rows 1 to 10 are out of scope.', body: '/scope Rows 1 to 10 are out of scope.' }) },
    { id: 400, created_at: '2026-10-14T12:00:00Z', user: { login: 'drive-by', type: 'User' }, body: UNTRUSTED_REQUEST },
];
const prData = { data: {
    head: { sha: '76350a7aa', ref: 'feature', repo: { name: 'propr-desktop-acceptance-20260909', owner: { login: 'propr-ultrafix' } } },
    body: 'Closes #14', labels: [], user: { login: 'integry' }, title: 'Linux runtime acceptance',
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
const postedComments: string[] = [];
const octokit = {
    auth: async () => ({ token: 'token' }),
    request: async (_route: string, params?: { body?: string }) => {
        if (typeof params?.body === 'string') postedComments.push(params.body);
        return { data: { id: ++commentId, html_url: 'https://github.test/comment', user: { login: BOT } } };
    },
};

await mock.module('@propr/core', { namedExports: {
    ...core,
    AgentRegistry: { getInstance: () => registry },
    getAuthenticatedOctokit: async () => octokit,
    withRetry: async (fn: () => unknown) => fn(),
} });
await mock.module('../src/jobs/reviewContextHelpers.js', { namedExports: {
    ...realContextHelpers,
    fetchReviewContext: async () => {
        const preparedDiff = preparePRDiff([{ filename: 'docs/linux-runtime-84800a.md', status: 'modified', additions: 2, deletions: 1,
            patch: '@@ -20 +20,2 @@\n-20. Acceptance row20\n+20. Follow-up acceptance row20\n+Mobile follow-up accepted:390x844.' }], 4000000);
        return {
            allComments: prComments,
            commentHistory: realJobHelpers.buildCommentHistory(prComments, prData, 'correlation'),
            linkedIssueResult: { context: ORIGINAL_OBJECTIVE, linkedIssueNumber: 14, linkedIssueLabels: [] },
            prDiff: preparedDiff.files[0].section, preparedDiff,
            changedFilePaths: ['docs/linux-runtime-84800a.md'], fileContents: '', checkSummary: '', hasCurrentCheckFailure: false,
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

await mock.module('../src/jobs/ultrafixCiWaitNotice.js', { namedExports: {
    postReviewStartingComment: async (options: { body: string }) => octokit.request('POST', { body: options.body }),
} });
const continuations: unknown[] = [];
await mock.module('../src/jobs/ultrafixLoopContinuation.js', { namedExports: {
    continueUltrafixLoop: async (options: unknown) => { continuations.push(options); return { continued: true, nextAction: 'fix', cycleCount: 2 }; },
} });

const { executeReviewProcessing } = await import('../src/jobs/prCommentReviewJob.js');
after(core.closeConnection);

test('an Ultrafix review cycle after /scope judges the PR with the acknowledged decision as an authorized follow-up', async () => {
    const logger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };
    const result = await executeReviewProcessing({
        job: { id: 'job', data: { commandMode: 'review', ultrafixMeta: { goal: 8, maxCycles: 5, pauseSeconds: 0, cycleNumber: 2, workEpoch: 1 } } },
        context: { pullRequestNumber: 15, repoOwner: 'propr-ultrafix', repoName: 'propr-desktop-acceptance-20260909',
            correlationId: 'correlation', correlatedLogger: logger },
        llm: null, taskId: 'ultrafix-review-task',
        redisClient: { get: async () => null, set: async () => 'OK', setex: async () => 'OK', del: async () => 1, eval: async () => null },
        stateManager: createReviewTaskStateFixture('ultrafix-review-task'),
        state: {},
        validatePRAndComments: async () => ({
            skip: false, prData, llm: null,
            unprocessedComments: [{ id: 0, body: '/review', author: 'propr-ultrafix', type: 'issue' }],
        }),
    } as never);

    assert.equal(result.status, 'complete');
    assert.equal(prompts.length, 1);
    const [prompt] = prompts;
    const followupStart = prompt.indexOf('**AUTHORIZED FOLLOW-UP REQUESTS');
    assert.ok(followupStart > prompt.indexOf('**ORIGINAL PR OBJECTIVE'));
    const followups = prompt.slice(followupStart, prompt.indexOf('**Review Request:**'));
    assert.ok(followups.includes(`**Scope decision** (comment 300, 2026-10-14T11:00:00Z, requested by @integry)\n${SCOPE_TEXT}`));
    assert.ok(followups.includes('An entry headed **Scope decision** is a decision the owner recorded with `/scope`'));
    // The decision edited after its acknowledgement is not bound, in either version.
    assert.ok(!prompt.includes('Row 5 is out of scope.'));
    assert.ok(!followups.includes('Rows 1 to 10'));
    assert.ok(!followups.includes(UNTRUSTED_REQUEST));
    assert.ok(!prompt.includes(HISTORICAL_SUGGESTION));
    assert.equal(continuations.length, 1, 'the Ultrafix loop continues after the review');
    assert.equal((continuations[0] as { reviewedHead: string }).reviewedHead, prData.data.head.sha);
});

test('automatic initial review passes the actually fetched head through admission before any reviewer or starting comment', async () => {
    const logger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };
    for (const denyAt of [1, 2]) {
        const seen: string[] = [];
        const before = { prompts: prompts.length, posted: postedComments.length, continuations: continuations.length };
        await assert.rejects(executeReviewProcessing({
            job: { id: 'initial-job', data: { commandMode: 'review', ultrafixMeta: { goal: 8, maxCycles: 5, pauseSeconds: 0, workEpoch: 1, autoOpenReceiptId: 'initial-job' } } },
            context: { pullRequestNumber: 15, repoOwner: 'propr-ultrafix', repoName: 'propr-desktop-acceptance-20260909', correlationId: 'initial', correlatedLogger: logger },
            llm: null, taskId: 'initial-auto-review', redisClient: { get: async () => null, set: async () => 'OK', del: async () => 1, eval: async () => null },
            stateManager: createReviewTaskStateFixture('initial-auto-review'), state: {},
            confirmInitialAutoOpen: async (actualHead: string) => { seen.push(actualHead); return seen.length < denyAt; },
            validatePRAndComments: async () => ({ skip: false, prData, llm: null, unprocessedComments: [{ id: 0, body: '/review', author: 'propr-ultrafix', type: 'issue' }] }),
        } as never), /Automatic Ultrafix startup no longer authorized/);
        assert.deepEqual(seen, Array.from({ length: denyAt }, () => prData.data.head.sha));
        assert.deepEqual({ prompts: prompts.length, posted: postedComments.length, continuations: continuations.length }, before);
    }
});
