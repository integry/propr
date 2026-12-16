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
const validationModels: Array<string | null | undefined> = [];
const { PRCommentModelAdmissionError } = await import('../src/jobs/prCommentModelAdmissionError.js');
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
    resolvePRCommentAdmissionAgent: async (llm: string | null | undefined, _logger: unknown, requests: Array<{ id: number; author: string }>) => {
        if (llm === 'retired~za-example') throw new PRCommentModelAdmissionError(requests);
        return { agentAlias: 'claude', model: llm ?? 'claude-opus-5-5' };
    },
    resolveAndExecuteAgent: async ({ prompt, worktreePath, llm }: { prompt: string; worktreePath: string; llm: string | null | undefined }) => {
        prompts.push(prompt);
        validationModels.push(llm);
        // The agent writes a throwaway test into the checkout.
        writeFileSync(path.join(worktreePath, 'repro.test.ts'), 'throwaway');
        const extracted = (await import('@propr/shared')).extractValidatedFindings(agentMessage);
        return { claudeResult: { success: agentSucceeds, error: agentSucceeds ? undefined : 'agent crashed', summary: extracted.prose, validatedFindings: extracted.reports }, agentType: 'claude' };
    },
} });

const ultrafixContinuations: Array<{ action: string; params: any }> = [];
await mock.module('../src/jobs/ultrafixJobHelpers.js', { namedExports: {
    handleUltrafixContinuation: async (action: string, params: unknown) => { ultrafixContinuations.push({ action, params }); },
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
    prompts.length = 0;
    validationModels.length = 0; requests.length = 0; updates.length = 0; forbidden.length = 0; sets.clear();
});

async function validate(commandLine: string, liveLlm: string | null = null) {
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
            skip: false, prData, llm: liveLlm,
            unprocessedComments: [{ id: 800, body: `/validate ${commandLine}`, author: 'integry', type: 'issue' }],
        }),
    } as never);
    return { result, state };
}

test('validation uses the current model from PR validation, not the queued default', async () => {
    allComments = [REVIEW_COMMENT];
    agentMessage = 'PROPR_VALIDATED: F3 | confirmed | Synthetic review result.';
    assert.equal((await validate('F3', 'claude-sonnet-5-5')).result.status, 'complete');
    assert.deepEqual(validationModels, ['claude-sonnet-5-5']);
});

test('validation of a selected finding refuses a stale live model before posting or invoking an agent', async () => {
    allComments = [REVIEW_COMMENT];
    await assert.rejects(() => validate('F3', 'retired~za-example'), PRCommentModelAdmissionError);
    assert.deepEqual(validationModels, []);
    assert.deepEqual(requests, []);
    assert.equal(sets.size, 0, 'no finding was consumed');
});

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
    const { result } = await validate('', 'retired~za-example');
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'no_open_merge_blockers');
    assert.equal(prompts.length, 0, 'no agent run was started');
    assert.equal(requests.length, 1);
    assert.match(requests[0].body!, /Nothing to validate/);
    assert.match(requests[0].body!, /<!-- propr:work-evidence phase=completed trigger-comment-ids=800 -->$/);
    assert.equal(updates.at(-1)!.state, 'completed');
});

// --- Ultrafix validation step (issue #4050) ---

function findingWithEvidence(number: number, evidence: string): string[] {
    return finding(number).map(line => line.startsWith('- **evidence:**') ? `- **evidence:** ${evidence}` : line);
}
const MIXED_REVIEW = ['## Overall Evaluation', 'Blockers.', '', '## Actionable Findings',
    ...findingWithEvidence(1, 'src/worker.ts:101 static trace: the guard is skipped'),
    ...findingWithEvidence(2, 'src/worker.ts:102 executed: `npm test` fails with TypeError'),
    '## Suggestions and Follow-ups', '### S1: Optional', 'Optional follow-up.', '', '## Score', 'Score: 5/10'].join('\n');
const MIXED_REVIEW_COMMENT = {
    ...REVIEW_COMMENT,
    body: `${renderPublicReview(MIXED_REVIEW, undefined, { firstFindingNumber: 3, firstSuggestionNumber: 1 })}\n<!-- propr:ai-review model="test" -->`,
};

async function ultrafixValidate(validation: 'static' | 'on_stall', options: { cancelled?: boolean } = {}) {
    const state: any = {};
    const continued: Array<{ action: string; params: any }> = [];
    const result = await executeValidationProcessing({
        job: { id: 'job', data: {
            commandMode: 'validate',
            ultrafixMeta: { mode: 'ultrafix', instructions: '', workEpoch: 3, validation },
            // Set on the automatic step by the loop; read here through the real helpers.
        } },
        context: { pullRequestNumber: 42, repoOwner: 'integry', repoName: 'propr', correlationId: 'correlation', correlatedLogger: logger },
        llm: null, taskId: 'validate-task', redisClient, lockKey: 'lock', lockToken: 'token', state,
        stateManager: {
            updateTaskState: async (_taskId: string, stateName: string, data: unknown) => { updates.push({ state: stateName, data }); },
            updateHistoryMetadata: async () => undefined,
            getTaskState: async () => (options.cancelled ? { state: 'cancelled' } : null),
        },
        validatePRAndComments: async () => ({
            skip: false, prData, llm: null,
            unprocessedComments: [{ id: 0, body: '/validate\nTriggered automatically by the ultrafix loop.', author: 'propr-ultrafix', type: 'issue' }],
        }),
    } as never);
    return { result, state, continued: ultrafixContinuations.splice(0) };
}

test('Ultrafix static: the run receives exactly the selected findings without executed evidence, and the loop continues', async () => {
    allComments = [MIXED_REVIEW_COMMENT];
    agentMessage = 'PROPR_VALIDATED: F3 | not_reproduced | Ran node repro.js; the guard ran.';
    const { result, continued } = await ultrafixValidate('static');
    assert.equal(result.status, 'complete');
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /### F3: Preserve invariant 1/);
    assert.doesNotMatch(prompts[0], /### F4:/, 'an executed finding is not validated in static mode');
    assert.equal(continued.length, 1);
    assert.equal(continued[0].action, 'validate');
    assert.deepEqual(continued[0].params.validationResult, { remaining: 1, declined: 1 });
    assert.deepEqual(continued[0].params.declinedFindings.map((decline: { findingId: string }) => decline.findingId), ['F3']);
});

test('Ultrafix on_stall: the run receives every selected finding', async () => {
    allComments = [MIXED_REVIEW_COMMENT];
    agentMessage = 'PROPR_VALIDATED: F3 | confirmed | Ran it; fails.\nPROPR_VALIDATED: F4 | confirmed | Ran it; fails.';
    const { continued } = await ultrafixValidate('on_stall');
    assert.match(prompts[0], /### F3:[\s\S]*### F4:/);
    assert.deepEqual(continued[0].params.validationResult, { remaining: 2, declined: 0 });
});

test('Ultrafix static with only executed findings starts no run and the fix takes every selected finding', async () => {
    const executedOnly = ['## Overall Evaluation', 'Blockers.', '', '## Actionable Findings',
        ...findingWithEvidence(1, 'executed: `npm test` fails'), '## Suggestions and Follow-ups', '### S1: Optional', 'Optional.', '', '## Score', 'Score: 5/10'].join('\n');
    allComments = [{ ...REVIEW_COMMENT, body: `${renderPublicReview(executedOnly, undefined, { firstFindingNumber: 3, firstSuggestionNumber: 1 })}\n<!-- propr:ai-review model="test" -->` }];
    const { result, continued } = await ultrafixValidate('static');
    assert.equal(result.status, 'skipped');
    assert.equal(prompts.length, 0, 'no validation run started');
    assert.equal(requests.length, 0, 'no comment is posted for a skipped step');
    assert.deepEqual(continued[0].params.validationResult, { remaining: 1, declined: 0 });
});

test('a failed Ultrafix validation run fails its task and the loop continues with the fix on all selected findings', async () => {
    allComments = [MIXED_REVIEW_COMMENT];
    agentMessage = 'PROPR_VALIDATED: F3 | not_reproduced | Ran it.';
    agentSucceeds = false;
    const { result, continued } = await ultrafixValidate('static');
    assert.equal(result.status, 'failed');
    assert.equal(sets.size, 0, 'nothing was declined');
    assert.equal(updates.at(-1)!.state, 'failed');
    assert.match(requests.at(-1)!.body!, /Finding validation failed[\s\S]*continues with the fix on all selected findings/);
    assert.equal(continued.length, 1);
    assert.equal(continued[0].action, 'validate');
    assert.equal(continued[0].params.validationResult, undefined, 'no result: the loop records a failed validation');
});
