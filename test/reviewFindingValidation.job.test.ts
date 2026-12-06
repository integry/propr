/**
 * The `/validate` job (issue #4049): it receives the selected finding's full
 * record, posts a "Finding validation" comment, records a `not_reproduced`
 * verdict as a decline, and never commits or pushes, even when the agent wrote
 * files. With no open merge blocker it replies and starts no run. GitHub, the
 * worktree, the agent and persistence are stubbed; selection, prompt, verdict
 * resolution, comment and decline recording are real.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

process.env.PROPR_DEMO_MODE = 'true';
const core = await import('@propr/core');
const realJobUtils = await import('../src/jobs/prCommentJobUtils.js');
const realJobHelpers = await import('../src/jobs/prCommentJobHelpers.js');
const realAgentUtils = await import('../src/jobs/prCommentAgentUtils.js');
const realGitOperations = await import('../src/jobs/prGitOperations.js');
const { renderPublicReview } = await import('../src/jobs/reviewOutputParser.js');
const { CLEAR_REVIEW_FINDING_RECORDS_SCRIPT, getDeclinedReviewFindingsKey } = await import('../src/jobs/reviewCommentGatherer.js');

const BOT = 'propr-dev[bot]';
const REVIEW_COMMENT_ID = 501;
function finding(number: number): string[] {
    return [
        `### F${number}: Preserve invariant ${number}`,
        `- **violatedRequirement:** Invariant ${number} holds`,
        `- **evidence:** src/worker.ts:${100 + number} — the change breaks it`,
        '- **introducedByPR:** true — the PR added the change',
        '- **requiredForMerge:** true',
        `- **minimumCorrection:** restore invariant ${number}`,
        '',
    ];
}
const REVIEW = ['## Overall Evaluation', 'Blockers.', '', '## Actionable Findings', ...finding(1), ...finding(2), '## Suggestions and Follow-ups', '### S1: Optional', 'Optional follow-up.', '', '## Score', 'Score: 5/10'].join('\n');
const REVIEW_COMMENT = {
    id: REVIEW_COMMENT_ID, user: { login: BOT, type: 'Bot' }, created_at: new Date().toISOString(),
    body: `${renderPublicReview(REVIEW, undefined, { firstFindingNumber: 3, firstSuggestionNumber: 1 })}\n<!-- propr:ai-review model="test" -->`,
};

let allComments: unknown[] = [];
let agentMessage = '';
let agentSucceeds = true;
const prompts: string[] = [];
const requests: Array<{ route: string; body?: string }> = [];
const forbidden: string[] = [];
let worktree = '';
let commentId = 9000;

const prData = { data: {
    head: { sha: 'headsha1234567', ref: 'feature', repo: { name: 'propr', owner: { login: 'integry' } } },
    body: 'Pull request body.', labels: [], user: { login: 'integry' }, title: 'Feature',
} };
const octokit = {
    auth: async () => ({ token: 'token' }),
    request: async (route: string, params: { body?: string }) => {
        requests.push({ route, body: params?.body });
        return { data: { id: ++commentId, html_url: `https://github.test/comment/${commentId}`, user: { login: BOT } } };
    },
};

await mock.module('@propr/core', { namedExports: {
    ...core,
    getAuthenticatedOctokit: async () => octokit,
    withRetry: async (fn: () => unknown) => fn(),
    ensureGitRepository: async () => undefined,
    recordLLMMetrics: async () => undefined,
    createLogFiles: async () => undefined,
    commitChanges: async () => { forbidden.push('commitChanges'); throw new Error('a validation run never commits'); },
    pushBranch: async () => { forbidden.push('pushBranch'); throw new Error('a validation run never pushes'); },
} });
await mock.module('../src/jobs/prCommentJobUtils.js', { namedExports: { ...realJobUtils, fetchAllComments: async () => allComments } });
await mock.module('../src/jobs/prCommentJobHelpers.js', { namedExports: { ...realJobHelpers, updateTaskTitleForPR: async () => undefined } });
await mock.module('../src/jobs/prCommentReviewJob.js', { namedExports: { prepareReviewRepositoryWorkflow: async () => undefined } });
await mock.module('../src/jobs/prGitOperations.js', { namedExports: {
    ...realGitOperations,
    createPullRequestHeadWorktree: async () => {
        worktree = mkdtempSync(path.join(tmpdir(), 'validate-'));
        return { localRepoPath: '/tmp/clone', worktreeInfo: { worktreePath: worktree, branchName: 'feature' } };
    },
    pushPullRequestHeadBranch: async () => { forbidden.push('pushPullRequestHeadBranch'); throw new Error('never'); },
} });
await mock.module('../src/jobs/prCommentAgentUtils.js', { namedExports: {
    ...realAgentUtils,
    resolvePRCommentAgent: async () => ({ agentAlias: 'claude', model: 'claude-opus-5-5' }),
    resolveAndExecuteAgent: async ({ prompt, worktreePath }: { prompt: string; worktreePath: string }) => {
        prompts.push(prompt);
        // The agent writes a throwaway test into the checkout.
        writeFileSync(path.join(worktreePath, 'repro.test.ts'), 'throwaway');
        const extracted = (await import('@propr/shared')).extractValidatedFindings(agentMessage);
        return { claudeResult: { success: agentSucceeds, error: agentSucceeds ? undefined : 'agent crashed', summary: extracted.prose, validatedFindings: extracted.reports }, agentType: 'claude' };
    },
} });

const { executeValidationProcessing } = await import('../src/jobs/prCommentValidateJob.js');
after(core.closeConnection);

const sets = new Map<string, Set<string>>();
const redisClient = {
    async smembers(key: string) { return [...(sets.get(key) ?? [])]; },
    async expire() { return 1; },
    async eval(script: string, _keyCount: number, _lockKey: string, key: string, _token: string, ...args: string[]) {
        const values = sets.get(key) ?? new Set<string>();
        if (script === CLEAR_REVIEW_FINDING_RECORDS_SCRIPT) args.forEach(member => values.delete(member));
        else args.slice(1).forEach(member => values.add(member));
        sets.set(key, values);
        return 1;
    },
};
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };
const updates: Array<{ state: string; data: any }> = [];

beforeEach(() => {
    agentSucceeds = true;
    prompts.length = 0; requests.length = 0; updates.length = 0; forbidden.length = 0; sets.clear();
});

async function validate(commandLine: string) {
    const state: any = {};
    const result = await executeValidationProcessing({
        job: { id: 'job', data: { commandMode: 'validate', commandMeta: { mode: 'validate', commandLine, instructions: '' } } },
        context: { pullRequestNumber: 42, repoOwner: 'integry', repoName: 'propr', correlationId: 'correlation', correlatedLogger: logger },
        llm: null, taskId: 'validate-task', redisClient, lockKey: 'lock', lockToken: 'token', state,
        stateManager: {
            updateTaskState: async (_taskId: string, stateName: string, data: unknown) => { updates.push({ state: stateName, data }); },
            updateHistoryMetadata: async () => undefined, getTaskState: async () => null,
        },
        validatePRAndComments: async () => ({
            skip: false, prData, llm: null,
            unprocessedComments: [{ id: 800, body: `/validate ${commandLine}`, author: 'integry', type: 'issue' }],
        }),
    } as never);
    return { result, state };
}

test('/validate F3 gives the run F3\'s full record and posts a Finding validation comment with its verdict', async () => {
    allComments = [REVIEW_COMMENT];
    agentMessage = 'PROPR_VALIDATED: F3 | confirmed | Ran `npm test`; the new case fails at src/worker.ts:103.';
    const { result } = await validate('F3');
    assert.equal(result.status, 'complete', String(requests[0]?.body));
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /### F3: Preserve invariant 1/);
    assert.match(prompts[0], /restore invariant 1/);
    assert.doesNotMatch(prompts[0], /### F4:/);
    const final = requests.at(-1)!;
    assert.equal(final.route, 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}');
    assert.match(final.body!, /Finding validation/);
    assert.match(final.body!, /- \*\*F3\*\* \(`confirmed`\): Ran `npm test`; the new case fails at src\/worker\.ts:103\./);
    assert.match(final.body!, /<!-- propr:validated-finding finding-id=F3 review-comment-id=501 verdict=confirmed -->$/);
    assert.equal(updates.at(-1)!.state, 'completed');
    assert.equal(sets.size, 0, 'a confirmed finding is not consumed or declined');
});

test('a validation run leaves the branch unchanged even when the agent wrote files', async () => {
    allComments = [REVIEW_COMMENT];
    agentMessage = 'PROPR_VALIDATED: F3 | not_testable | Structural.';
    const { state } = await validate('F3');
    assert.ok(existsSync(path.join(worktree, 'repro.test.ts')), 'the agent wrote into its workspace');
    assert.deepEqual(forbidden, [], 'no commit or push was attempted');
    assert.deepEqual(requests.map(request => request.route), [
        'POST /repos/{owner}/{repo}/issues/{issue_number}/comments',
        'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}',
    ], 'only the starting comment and its result reach GitHub');
    // The job's cleanup removes this worktree with everything in it.
    assert.equal(state.worktreeInfo.worktreePath, worktree);
    assert.equal(state.localRepoPath, '/tmp/clone');
});

test('a not_reproduced verdict is recorded as a not_reproduced decline', async () => {
    allComments = [REVIEW_COMMENT];
    agentMessage = 'PROPR_VALIDATED: F4 | not_reproduced | Ran the described steps 50 times; no failure.';
    await validate('');
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /### F3:[\s\S]*### F4:/);
    const body = requests.at(-1)!.body!;
    assert.match(body, /- \*\*F3\*\*: no verdict\. The finding stays open and unchanged\./);
    assert.match(body, /## Declined Findings\n\n- \*\*F4\*\* \(`not_reproduced`\): Ran the described steps 50 times; no failure\./);
    assert.match(body, /<!-- propr:declined-finding finding-id=F4 review-comment-id=501 reason=not_reproduced -->/);
    assert.deepEqual([...sets.get(getDeclinedReviewFindingsKey('integry', 'propr', 42))!], [`${REVIEW_COMMENT_ID}:F:F4`]);
});

test('a failed run records no verdict and leaves every finding open', async () => {
    allComments = [REVIEW_COMMENT];
    agentMessage = 'PROPR_VALIDATED: F4 | not_reproduced | Ran it.';
    agentSucceeds = false;
    await assert.rejects(validate('F4'), /agent crashed/);
    assert.equal(sets.size, 0, 'nothing was declined or consumed');
    assert.ok(requests.every(request => request.route !== 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}'),
        'the starting comment is left for the failure handler');
});

test('/validate with no open merge blockers replies that there is nothing to validate and starts no run', async () => {
    allComments = [];
    const { result } = await validate('');
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'no_open_merge_blockers');
    assert.equal(prompts.length, 0, 'no agent run was started');
    assert.equal(requests.length, 1);
    assert.match(requests[0].body!, /Nothing to validate/);
    assert.match(requests[0].body!, /<!-- propr:work-evidence phase=completed trigger-comment-ids=800 -->$/);
    assert.equal(updates.at(-1)!.state, 'completed');
});
