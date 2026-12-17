/**
 * Ultrafix review cycles on an epic pull request (issue #4002) go through the
 * same review job as `/review`, so they carry the same epic integration
 * prompt: the plan replaces the epic PR body as the objective and the plan
 * and progress section and integration guidance are present. Only GitHub,
 * settings, routing, Ultrafix state and persistence are stubbed; the review
 * job, runner and prompt builder are real.
 */
import assert from 'node:assert/strict';
import { createReviewTaskStateFixture } from './fixtures/reviewTaskState.js';
import { after, mock, test } from 'node:test';
import type { EpicReviewContext } from '@propr/core';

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
const realReviewScope = await import('../src/jobs/ultrafixReviewScope.js');
const realCiWaitNotice = await import('../src/jobs/ultrafixCiWaitNotice.js');
const { preparePRDiff, assemblePRDiff } = await import('../src/jobs/prDiffFormatting.js');
const { evalUltrafixScript } = await import('./fixtures/ultrafixRedisDouble.js');
const { getUltrafixAutomaticWorkEpochKey } = await import('../src/jobs/ultrafixAutomaticWorkEpoch.js');

const BOT = 'propr-dev[bot]';
const EPIC_BRANCH = '100-epic-review-plan-abc';
const EPIC_PR_BODY = 'Epic pull request body that must not become the objective.';

let epicContext: EpicReviewContext = {
    repository: 'integry/propr', prNumber: 900, epicBranch: EPIC_BRANCH, headSha: 'epic-head',
    plan: { draftId: 'draft-1', name: 'Epic reviews' },
    issues: [
        { issueNumber: 100, title: 'Resolve the plan', body: 'Add the resolver.', dependsOn: [], prNumber: 200, progress: 'merged',
            review: { score: 9, goal: 8, goalReached: true, blockerCount: 0, source: 'ultrafix' } },
        { issueNumber: 101, title: 'Integration prompt', body: 'Render the epic section.', dependsOn: [100], prNumber: 201, progress: 'merged',
            review: { score: 7, goal: 8, goalReached: false, blockerCount: 2, source: 'review' } },
        { issueNumber: 102, title: 'Docs', body: 'Document it.', dependsOn: [101], prNumber: null, progress: 'pending', review: null },
    ],
    complete: false, previousReviewHeadSha: null, previousReviewMergedIssues: null,
};

const prData = { data: {
    head: { sha: 'epic-head', ref: EPIC_BRANCH, repo: { name: 'propr', owner: { login: 'integry' } } },
    body: EPIC_PR_BODY, labels: [], user: { login: 'integry' }, title: 'Epic: epic reviews',
} };

// The PR's first linked issue is #102, which the plan has not merged yet; its
// criteria are outside the epic objective (review finding F1).
const EXCLUDED_ISSUE_CRITERION = 'Document the epic review in the planning guide.';
const linkedIssueAcceptanceCriteria = [{ id: 'AC1', text: EXCLUDED_ISSUE_CRITERION }];
let epicResolves = true;
// The epic head GitHub reports for pull request #900 when the job re-reads it after the plan read.
let headReads: string[] = [];
let currentHead = 'epic-head';
const persistedScores: Array<{ headSha: string; epic: unknown }> = [];

const prompts: string[] = [];
const resolverCalls: Array<{ repository: string; pullRequest: unknown }> = [];
const retainedScopes: string[] = [];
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
// GitHub reads behind the epic seam lists (issue #4004); answered only when `seamReads` is on.
const SEAM_ROUTE = /\/pulls\/\{pull_number\}(\/files|\/commits)?$|\/commits\/\{ref\}$/;
const githubCalls: Array<{ route: string; params: Record<string, unknown> }> = [];
let seamReads = false;
function seamResponse(route: string, params: Record<string, unknown>): unknown {
    if (route.endsWith('/files')) return [{ filename: 'src/a.ts' }];
    if (route.endsWith('/pulls/{pull_number}/commits')) {
        return params.pull_number === 900
            ? [{ sha: 'squash-200', commit: { message: 'a' }, parents: [{}] }, { sha: 'squash-201', commit: { message: 'b' }, parents: [{}] },
                { sha: 'direct-commit-sha', commit: { message: 'Resolve conflict' }, parents: [{}] }]
            : [];
    }
    if (route.endsWith('/commits/{ref}')) return { files: [{ filename: 'src/a.ts' }] };
    return { merged: true, merge_commit_sha: `squash-${params.pull_number}`, head: { sha: `head-${params.pull_number}` } };
}
type DiffFile = Parameters<typeof preparePRDiff>[0][number];
const DEFAULT_DIFF_FILES: DiffFile[] = [{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n a\n+b' }];
let diffFiles: DiffFile[] = DEFAULT_DIFF_FILES;
let diffIoGuardMaxChars = 4000000;
const octokit = {
    auth: async () => ({ token: 'token' }),
    request: async (route: string, params: Record<string, unknown> = {}) => {
        githubCalls.push({ route, params });
        if (SEAM_ROUTE.test(route) && route.startsWith('GET ') && params.pull_number !== 900) {
            if (!seamReads) throw new Error('seam reads disabled');
            return { data: seamResponse(route, params) };
        }
        if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}' && params.pull_number === 900) {
            const sha = headReads.shift() ?? currentHead;
            currentHead = sha;
            return { data: { ...prData.data, head: { ...prData.data.head, sha } } };
        }
        return { data: { id: ++commentId, html_url: 'https://github.test/comment', user: { login: BOT } } };
    },
    paginate: async (route: string, params: Record<string, unknown> = {}) => {
        githubCalls.push({ route, params });
        if (!seamReads) throw new Error('seam reads disabled');
        return seamResponse(route, params);
    },
};

await mock.module('@propr/core', { namedExports: {
    ...core,
    AgentRegistry: { getInstance: () => registry },
    getAuthenticatedOctokit: async () => octokit,
    withRetry: async (fn: () => unknown) => fn(),
    resolveEpicReviewContext: async (repository: string, pullRequest: { headSha: string | null }) => {
        resolverCalls.push({ repository, pullRequest });
        return epicResolves ? { ...epicContext, headSha: pullRequest.headSha } : null;
    },
} });
await mock.module('../src/jobs/reviewContextHelpers.js', { namedExports: {
    ...realContextHelpers,
    fetchReviewContext: async () => {
        // Mirrors the real helper: the snapshot's patches can be re-selected under the I/O guard with priority files.
        const prepareDiff = (priorityFiles?: ReadonlySet<string>) => {
            const prepared = preparePRDiff(diffFiles, diffIoGuardMaxChars, priorityFiles);
            return { preparedDiff: prepared, prDiff: assemblePRDiff(prepared, new Set(prepared.files.map(file => file.filename))).diff };
        };
        const { preparedDiff, prDiff } = prepareDiff();
        return {
            allComments: [], commentHistory: '',
            linkedIssueResult: { context: '', linkedIssueNumber: 102, linkedIssueLabels: [], acceptanceCriteria: linkedIssueAcceptanceCriteria, acceptanceCriteriaOmittedIssues: [103] },
            prDiff, preparedDiff, prepareDiff,
            changedFilePaths: diffFiles.map(file => file.filename), fileContents: '', checkSummary: '', hasCurrentCheckFailure: false,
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
await mock.module('../src/jobs/ultrafixOrchestrationService.js', { namedExports: {
    ...realOrchestration,
    loadState: async () => null,
} });
await mock.module('../src/jobs/ultrafixReviewScope.js', { namedExports: {
    // The loop captures the first cycle's objective; record what it was offered
    // and retain it through the real helper.
    retainOriginalReviewScope: async (redis: never, params: { scope: string }) => {
        retainedScopes.push(params.scope);
        return realReviewScope.retainOriginalReviewScope(redis, params as never);
    },
} });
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
await mock.module('../src/jobs/reviewScorePersistence.js', { namedExports: {
    persistReviewScores: async (_results: unknown, params: { headSha: string; epic: unknown }) => {
        persistedScores.push({ headSha: params.headSha, epic: params.epic });
    },
} });

const { executeReviewProcessing } = await import('../src/jobs/prCommentReviewJob.js');
after(core.closeConnection);

function createRedisDouble() {
    const store = new Map<string, string>();
    return {
        store,
        async get(key: string) { return store.get(key) ?? null; },
        async set(key: string, value: string) { store.set(key, value); return 'OK'; },
        async del(key: string) { store.delete(key); return 1; },
        async eval(script: string, _keyCount: number, ...args: string[]) { return evalUltrafixScript(store, script, args); },
    };
}
let redisClient: ReturnType<typeof createRedisDouble> = createRedisDouble();

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };
function runUltrafixReview(headSha = 'epic-head') {
    const reviewedPrData = { data: { ...prData.data, head: { ...prData.data.head, sha: headSha } } };
    return executeReviewProcessing({
        job: { id: 'job', data: { commandMode: 'review', ultrafixMeta: { workEpoch: 1 } } },
        context: { pullRequestNumber: 900, repoOwner: 'integry', repoName: 'propr', correlationId: 'correlation', correlatedLogger: logger },
        llm: null, taskId: 'ultrafix-review-task', redisClient,
        stateManager: createReviewTaskStateFixture('ultrafix-review-task'),
        state: {},
        validatePRAndComments: async () => ({
            skip: false, prData: reviewedPrData, llm: null,
            unprocessedComments: [{ id: 800, body: '/review', author: 'propr-dev[bot]', type: 'issue' }],
        }),
    } as never);
}

test('an Ultrafix review cycle on an epic PR uses the epic integration prompt', async () => {
    const result = await runUltrafixReview();

    assert.equal(result.status, 'complete');
    assert.deepEqual(resolverCalls, [{ repository: 'integry/propr', pullRequest: { number: 900, headBranch: EPIC_BRANCH, headSha: 'epic-head' } }]);
    assert.equal(prompts.length, 1);
    const [prompt] = prompts;

    assert.ok(prompt.includes('**EPIC PLAN AND PROGRESS'));
    for (const issue of ['#100', '#101', '#102']) assert.ok(prompt.includes(`- ${issue} `), `plan issue ${issue} is listed`);
    assert.ok(prompt.includes('last review: 7/10, goal 8, 2 blockers'));
    assert.ok(prompt.includes(shared.EPIC_INTEGRATION_REVIEW_GUIDANCE));
    assert.ok(!prompt.includes('**Change size'));

    // #101 merged below its goal; this octokit double cannot list its comments, so it carries its score only.
    const carried = prompt.slice(prompt.indexOf('**UNRESOLVED FINDINGS FROM ISSUE REVIEWS'), prompt.indexOf('**PR Diff'));
    assert.ok(carried.includes('- Issue #101, pull request #201 (score 7/10, goal 8, 2 blockers): findings unavailable'));
    assert.ok(!carried.includes('#100') && !carried.includes('#102'), 'a resolved issue and a pending issue carry nothing');

    // The plan, not the epic PR body, is the objective the Ultrafix loop retains.
    assert.equal(retainedScopes.length, 1);
    assert.ok(retainedScopes[0].startsWith('**Epic plan:** Epic reviews'));
    assert.ok(!prompt.includes(EPIC_PR_BODY));
    const objective = prompt.slice(prompt.indexOf('**ORIGINAL PR OBJECTIVE'), prompt.indexOf('**EPIC PLAN AND PROGRESS'));
    assert.ok(objective.includes('**Issue #100:** Resolve the plan') && objective.includes('**Issue #101:** Integration prompt'));
    assert.ok(!objective.includes('**Issue #102:**'), 'an issue not yet merged is not part of the objective');

    // The excluded first linked issue's criteria are not merge criteria of the epic review.
    assert.ok(!prompt.includes('**ACCEPTANCE CRITERIA'), 'no linked-issue acceptance criteria section');
    assert.ok(!prompt.includes(EXCLUDED_ISSUE_CRITERION));
    assert.ok(!prompt.includes('were left out'), 'no note about criteria the total cap left out');
});

test('when the epic plan does not resolve, the linked issue acceptance criteria are kept', async () => {
    epicResolves = false;
    prompts.length = 0;
    try {
        const result = await runUltrafixReview();
        assert.equal(result.status, 'complete');
        assert.equal(prompts.length, 1);
        const [prompt] = prompts;
        assert.ok(!prompt.includes('**EPIC PLAN AND PROGRESS'));
        assert.ok(prompt.includes('**ACCEPTANCE CRITERIA'));
        assert.ok(prompt.includes(`AC1`) && prompt.includes(EXCLUDED_ISSUE_CRITERION));
    } finally {
        epicResolves = true;
    }
});

test('a fallback objective captured while the plan could not be read is replaced once the plan resolves', async () => {
    // A live loop at work epoch 1, so the real retention helper captures scope.
    redisClient = createRedisDouble();
    redisClient.store.set(getUltrafixAutomaticWorkEpochKey('integry', 'propr', 900), '1');
    await realOrchestration.saveState(redisClient as never,
        realOrchestration.createDefaultState({ owner: 'integry', repo: 'propr', pr: 900, workEpoch: 1 }));
    // The resolver swallows a database read failure as null, so the first cycle falls back.
    epicResolves = false;
    prompts.length = 0;
    try {
        assert.equal((await runUltrafixReview()).status, 'complete');
        assert.ok(prompts[0].includes(EPIC_PR_BODY), 'the fallback cycle reviews against the PR body');

        epicResolves = true;
        for (let cycle = 0; cycle < 2; cycle += 1) {
            assert.equal((await runUltrafixReview()).status, 'complete');
            const prompt = prompts[prompts.length - 1];
            assert.ok(prompt.includes('**EPIC PLAN AND PROGRESS'));
            const objective = prompt.slice(prompt.indexOf('**ORIGINAL PR OBJECTIVE'), prompt.indexOf('**EPIC PLAN AND PROGRESS'));
            assert.ok(objective.includes('**Epic plan:** Epic reviews'), 'the plan objective replaces the retained fallback');
            assert.ok(!prompt.includes(EPIC_PR_BODY), 'the retained fallback no longer reaches the reviewer');
        }
        const state = await realOrchestration.loadState(redisClient as never, 'integry', 'propr', 900);
        assert.ok(state?.originalScope?.startsWith('**Epic plan:** Epic reviews'));
        assert.equal(state?.originalScopeIsEpic, true);
    } finally {
        epicResolves = true;
        redisClient = createRedisDouble();
    }
});

test('a retained epic objective stays an epic review when a later cycle cannot resolve the plan', async () => {
    redisClient = createRedisDouble();
    redisClient.store.set(getUltrafixAutomaticWorkEpochKey('integry', 'propr', 900), '1');
    await realOrchestration.saveState(redisClient as never,
        realOrchestration.createDefaultState({ owner: 'integry', repo: 'propr', pr: 900, workEpoch: 1 }));
    prompts.length = 0;
    try {
        epicResolves = true;
        assert.equal((await runUltrafixReview()).status, 'complete');
        const resolvedPrompt = prompts[0];

        // The resolver swallows a database read failure as null on the next cycle.
        epicResolves = false;
        assert.equal((await runUltrafixReview()).status, 'complete');
        const prompt = prompts[1];

        const objective = prompt.slice(prompt.indexOf('**ORIGINAL PR OBJECTIVE'), prompt.indexOf('**EPIC PLAN AND PROGRESS'));
        assert.ok(objective.includes('**Epic plan:** Epic reviews'), 'the retained epic objective is kept');
        assert.ok(!prompt.includes(EPIC_PR_BODY));
        // The plan section, guidance and criteria exclusion stay consistent with that objective.
        assert.ok(prompt.includes('**EPIC PLAN AND PROGRESS'));
        assert.ok(prompt.includes('last review: 7/10, goal 8, 2 blockers'));
        assert.ok(prompt.includes(shared.EPIC_INTEGRATION_REVIEW_GUIDANCE));
        assert.ok(!prompt.includes('**Change size'));
        assert.ok(!prompt.includes('**ACCEPTANCE CRITERIA'));
        assert.ok(!prompt.includes(EXCLUDED_ISSUE_CRITERION), 'the excluded pending issue criteria are not restored');
        assert.equal(prompt, resolvedPrompt, 'the unresolved cycle reviews the same scope as the resolved one');
    } finally {
        epicResolves = true;
        redisClient = createRedisDouble();
    }
});

test('an epic review lists seam files and unreviewed commits; a non-epic review makes no seam reads', async () => {
    const seamCalls = () => githubCalls.filter(call => SEAM_ROUTE.test(call.route) && call.route.startsWith('GET ')
        && !(call.route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}' && call.params.pull_number === 900));
    prompts.length = 0;
    seamReads = true;
    try {
        githubCalls.length = 0;
        assert.equal((await runUltrafixReview()).status, 'complete');
        assert.ok(prompts[0].includes('**EPIC SEAMS'));
        assert.ok(prompts[0].includes('- src/a.ts — #100, #101'));
        assert.ok(prompts[0].includes('- direct-commi Resolve conflict — files: src/a.ts'));
        assert.ok(seamCalls().length > 0);

        epicResolves = false;
        githubCalls.length = 0;
        assert.equal((await runUltrafixReview()).status, 'complete');
        assert.deepEqual(seamCalls(), [], 'a non-epic review makes no additional GitHub calls');
    } finally {
        seamReads = false;
        epicResolves = true;
    }
});

test('a seam file that only fits the diff size guard ahead of ordinary files of its tier is kept in an epic review', async () => {
    const lines = (filename: string, count: number): DiffFile => ({
        filename, status: 'modified', additions: count, deletions: 0,
        patch: `@@ -1 +1,${count} @@\n${Array.from({ length: count }, (_, i) => `+line ${i} of ${filename}`).join('\n')}`,
    });
    // src/a.ts is the seam (both merged issue PRs and the direct commit touch it); the others are ordinary same-tier files.
    diffFiles = [lines('src/a.ts', 60), lines('src/small-b.ts', 5), lines('src/small-c.ts', 6)];
    const sections = new Map(preparePRDiff(diffFiles, 4000000).files.map(file => [file.filename, file.section.length]));
    // Either the seam or both small files fit the guard; not all three.
    diffIoGuardMaxChars = sections.get('src/a.ts')! + sections.get('src/small-b.ts')!;
    assert.ok(diffIoGuardMaxChars < sections.get('src/a.ts')! + sections.get('src/small-b.ts')! + sections.get('src/small-c.ts')!);
    assert.deepEqual(preparePRDiff(diffFiles, diffIoGuardMaxChars).ioGuardOmittedFiles, ['src/a.ts'],
        'without priority the guard drops the larger seam file');
    prompts.length = 0;
    seamReads = true;
    try {
        assert.equal((await runUltrafixReview()).status, 'complete');
        const [prompt] = prompts;
        assert.ok(prompt.includes('- src/a.ts — #100, #101'));
        const diff = prompt.slice(prompt.indexOf('**PR Diff'));
        assert.ok(diff.includes('+line 0 of src/a.ts'), 'the seam patch reaches the reviewer');
        assert.ok(diff.includes('+line 0 of src/small-b.ts'));
        assert.ok(!diff.includes('+line 0 of src/small-c.ts'));
        assert.ok(diff.includes('Exceeded the diff size safety guard (1):\n  - src/small-c.ts'), 'the ordinary file left out is named');
        // Display order is unchanged: the smaller kept file still comes first.
        assert.ok(diff.indexOf('## src/small-b.ts') < diff.indexOf('## src/a.ts'));
    } finally {
        seamReads = false;
        diffFiles = DEFAULT_DIFF_FILES;
        diffIoGuardMaxChars = 4000000;
    }
});

test('each resolved Ultrafix cycle reviews the objective of its own plan read, including issues merged since the first cycle', async () => {
    redisClient = createRedisDouble();
    redisClient.store.set(getUltrafixAutomaticWorkEpochKey('integry', 'propr', 900), '1');
    await realOrchestration.saveState(redisClient as never,
        realOrchestration.createDefaultState({ owner: 'integry', repo: 'propr', pr: 900, workEpoch: 1 }));
    const original = epicContext;
    prompts.length = 0;
    const objectiveOf = (prompt: string) => prompt.slice(prompt.indexOf('**ORIGINAL PR OBJECTIVE'), prompt.indexOf('**EPIC PLAN AND PROGRESS'));
    try {
        assert.equal((await runUltrafixReview()).status, 'complete');
        assert.ok(!objectiveOf(prompts[0]).includes('**Issue #102:**'), 'the pending issue is not yet an objective');

        // #102 merges before the next cycle: the objective names it with its summary, as the progress does.
        epicContext = { ...original, complete: true,
            issues: original.issues.map(issue => issue.issueNumber === 102 ? { ...issue, progress: 'merged' as const, prNumber: 202 } : issue) };
        assert.equal((await runUltrafixReview()).status, 'complete');
        const objective = objectiveOf(prompts[1]);
        assert.ok(objective.includes('**Issue #102:** Docs') && objective.includes('**Summary:** Document it.'));
        assert.ok(prompts[1].includes('- #102 Docs — state: merged'));

        // A later cycle whose plan cannot be read reuses that objective with that progress.
        epicResolves = false;
        assert.equal((await runUltrafixReview()).status, 'complete');
        assert.ok(objectiveOf(prompts[2]).includes('**Issue #102:** Docs'));
        assert.ok(prompts[2].includes('- #102 Docs — state: merged'));
    } finally {
        epicContext = original;
        epicResolves = true;
        redisClient = createRedisDouble();
    }
});

test('an epic review whose head moved during the plan read reads the diff and progress again before recording its verdict', async () => {
    prompts.length = 0;
    persistedScores.length = 0;
    resolverCalls.length = 0;
    currentHead = 'epic-head';
    // The head moves (an issue merged) after the first diff read and before the head check.
    headReads = ['epic-head-2', 'epic-head-2'];
    try {
        assert.equal((await runUltrafixReview()).status, 'complete');
        assert.deepEqual(resolverCalls.map(call => (call.pullRequest as { headSha: string }).headSha), ['epic-head', 'epic-head-2'],
            'the plan progress is read again for the new head');
        assert.equal(persistedScores.length, 1);
        assert.equal(persistedScores[0].headSha, 'epic-head-2', 'the verdict and merged set are recorded against the head the progress was read at');
    } finally {
        headReads = [];
        currentHead = 'epic-head';
    }
});

test('an epic review whose head keeps moving fails instead of recording a mismatched snapshot', async () => {
    persistedScores.length = 0;
    let moves = 0;
    headReads = Array.from({ length: 20 }, () => `moving-${++moves}`);
    try {
        await assert.rejects(runUltrafixReview(), { name: 'EpicReviewHeadMovedError' });
        assert.equal(persistedScores.length, 0);
    } finally {
        headReads = [];
        currentHead = 'epic-head';
    }
});

test('progress retained at one head is never reused for another: a fallback cycle at a new head defers its verdict', async () => {
    redisClient = createRedisDouble();
    redisClient.store.set(getUltrafixAutomaticWorkEpochKey('integry', 'propr', 900), '1');
    await realOrchestration.saveState(redisClient as never,
        realOrchestration.createDefaultState({ owner: 'integry', repo: 'propr', pr: 900, workEpoch: 1 }));
    const original = epicContext;
    prompts.length = 0;
    persistedScores.length = 0;
    try {
        // Head A: two of three issues merged, reviewed and retained with A's head.
        currentHead = 'head-a';
        assert.equal((await runUltrafixReview('head-a')).status, 'complete');
        assert.deepEqual(persistedScores.map(score => [score.headSha, (score.epic as { mergedIssues: number[] }).mergedIssues]), [['head-a', [100, 101]]]);
        const state = await realOrchestration.loadState(redisClient as never, 'integry', 'propr', 900);
        assert.equal(state?.originalScopeEpicReview?.reviewedHeadSha, 'head-a');

        // #102 merges at head B, and the next cycle's plan read fails: A's progress must not judge B.
        epicContext = { ...original, complete: true,
            issues: original.issues.map(issue => issue.issueNumber === 102 ? { ...issue, progress: 'merged' as const, prNumber: 202 } : issue) };
        epicResolves = false;
        currentHead = 'head-b';
        await assert.rejects(runUltrafixReview('head-b'), { name: 'EpicReviewProgressStaleError' });
        assert.equal(prompts.length, 1, 'no review ran against the stale scope');
        assert.equal(persistedScores.length, 1, 'no verdict or merged set was recorded for head B');

        // The same failure at the retained head reuses the retained scope.
        currentHead = 'head-a';
        assert.equal((await runUltrafixReview('head-a')).status, 'complete');
        assert.deepEqual(persistedScores.at(-1)?.headSha, 'head-a');

        // Once the plan reads again, head B is reviewed with its own progress.
        epicResolves = true;
        currentHead = 'head-b';
        assert.equal((await runUltrafixReview('head-b')).status, 'complete');
        assert.ok(!prompts.at(-1)!.includes('Partial epic review'), 'the completed epic is not reviewed as partial');
        assert.deepEqual(persistedScores.at(-1), { headSha: 'head-b', epic: { partial: false, mergedCount: 3, totalCount: 3, mergedIssues: [100, 101, 102] } });
    } finally {
        epicContext = original;
        epicResolves = true;
        currentHead = 'epic-head';
        redisClient = createRedisDouble();
    }
});
