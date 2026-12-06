import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

/**
 * A plan's Ultrafix validation mode (issue #4050) is a plan execution setting:
 * it becomes the `validate=` key of the automatic `/ultrafix` posted on each of
 * the plan's pull requests, so their loops start with that mode.
 */
const comments: Array<{ route: string; body: Record<string, unknown> }> = [];
let contextConfig: Record<string, unknown> = {};
let planIssue: Record<string, unknown> = {};
const processCommentEvent = mock.fn(async () => undefined);

const draftQuery = { where: () => draftQuery, select: () => draftQuery, first: async () => ({ context_config: JSON.stringify(contextConfig) }) };

await mock.module('@propr/core', {
    namedExports: {
        getEpicExecutionQueue: mock.fn(async () => null),
        getBotUsername: () => 'propr-dev[bot]',
        getFollowupKeywords: () => [],
        findIssueSubmission: mock.fn(async () => undefined),
        findPlanIssueByRepoAndNumber: mock.fn(async () => planIssue),
        gateAutoMergeArming: mock.fn(async () => ({ arm: false, reason: 'skip' })),
        generateCompletionComment: mock.fn(async () => 'Completed.'),
        getAuthenticatedOctokit: mock.fn(async () => ({
            request: async (route: string, body: Record<string, unknown>) => {
                comments.push({ route, body });
                return { data: { id: 7, user: { login: 'propr-dev[bot]' } } };
            },
        })),
        linkPRToPlanIssue: mock.fn(async () => undefined),
        processCommentEvent,
        db: mock.fn(() => draftQuery),
        getPrimaryProcessingLabels: mock.fn(() => ['AI']),
        safeUpdateLabels: mock.fn(async () => ({ success: true, removed: [], added: [], errors: [] })),
        updatePlanIssueStatus: mock.fn(async () => true),
        PlanIssueStatus: { MERGED: 'merged' },
        getPlanIssuesByDraft: mock.fn(async () => []),
    },
});
await mock.module('../src/github/autoMergeOperations.js', { namedExports: { enableAutoMerge: mock.fn(async () => ({ success: true })) } });
await mock.module('../src/jobs/issueJob/config.js', { namedExports: { redisClient: {} } });

const { handleCreatedPlanIssuePR } = await import('../src/jobs/issueJobPostProcessingHelpers.js');
const { buildCommandMeta, parseSlashCommand } = await import('../packages/core/src/webhook/slashCommandParser.js');

const logger = { debug: mock.fn(), info: mock.fn(), warn: mock.fn(), error: mock.fn() } as never;
const issueRef = { repoOwner: 'owner', repoName: 'repo', number: 42 } as never;

async function openPlanPullRequest(): Promise<string | undefined> {
    comments.length = 0;
    await handleCreatedPlanIssuePR({ issueRef, currentIssueData: { data: { labels: [{ name: 'AI' }] } }, prNumber: 77, correlatedLogger: logger });
    return comments.find(comment => String(comment.body.body).startsWith('/ultrafix'))?.body.body as string | undefined;
}

test('a plan with a validation mode starts its pull request loops with that mode', async () => {
    planIssue = { draft_id: 'd1', issue_number: 42, run_ultrafix: null, ultrafix_goal: null, ultrafix_max_cycles: null };
    contextConfig = { runUltrafix: true, ultrafixGoal: 8, ultrafixMaxCycles: 4, ultrafixValidation: 'static' };

    const body = await openPlanPullRequest();

    assert.match(body ?? '', /^\/ultrafix goal=8 max=4 validate=static\n/);
    const meta = buildCommandMeta(parseSlashCommand(body!)!) as { mode: string; validation?: string };
    assert.equal(meta.mode, 'ultrafix');
    assert.equal(meta.validation, 'static');
});

test('the plan mode applies to an issue with its own Ultrafix override too', async () => {
    planIssue = { draft_id: 'd1', issue_number: 42, run_ultrafix: 1, ultrafix_goal: 9, ultrafix_max_cycles: 2 };
    contextConfig = { runUltrafix: false, ultrafixValidation: 'off' };

    assert.match(await openPlanPullRequest() ?? '', /^\/ultrafix goal=9 max=2 validate=off\n/);
});

test('a plan without the setting leaves the instance value in effect', async () => {
    planIssue = { draft_id: 'd1', issue_number: 42, run_ultrafix: null, ultrafix_goal: null, ultrafix_max_cycles: null };
    contextConfig = { runUltrafix: true, ultrafixValidation: 'sometimes' };

    const body = await openPlanPullRequest();

    assert.match(body ?? '', /^\/ultrafix\n/);
    assert.doesNotMatch(body ?? '', /validate=/);
});
