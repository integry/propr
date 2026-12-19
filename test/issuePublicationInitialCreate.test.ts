import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { GitHubRateLimitError } from '../packages/core/src/auth/githubRateLimit.js';
import type { IssuePublicationCheckpoint } from '@propr/core';

const original = await import('@propr/core');
after(() => original.closeConnection());
await mock.module('@propr/core', { namedExports: {
    ...original, GitHubRateLimitError,
    generateCompletionCommentParts: async () => ({ stats: {}, article: '', trailer: '', digest: '', summary: '' }),
    describePullRequest: async () => ({ title: 'Prepared', body: 'Prepared body' }),
    initialPullRequestStatusBlock: async () => null,
    initialPullRequestTitle: async (_repository: string, title: string) => title,
    commitChanges: async () => ({ ...checkpoint.commit, filesChanged: ['fixture.txt'] }),
    prepareVisualPreviewEvidence: async () => ({ evidence: { assets: [], toolSuggestions: [] } }),
    cleanupPreparedVisualPreviewEvidence: async () => undefined,
    safeUpdateLabels: async () => ({ success: true, added: [], removed: [], errors: [] }),
    generateCompletionComment: async () => '',
} });
await mock.module('../src/jobs/issueJob/config.js', { namedExports: { redisClient: {} } });
await mock.module('timers/promises', { namedExports: { ...await import('timers/promises'), setTimeout: async () => undefined } });
const push = await import('../src/jobs/issueJobPush.js');
await mock.module('../src/jobs/issueJobPush.js', { namedExports: { ...push, pushImplementationBranch: async () => undefined } });
const commitMessage = await import('../src/jobs/agentCommitMessage.js');
await mock.module('../src/jobs/agentCommitMessage.js', { namedExports: { ...commitMessage, pendingChangePaths: async () => [] } });
const { createPullRequest } = await import('../src/jobs/issueJobHelpers.js');
const { performPostProcessing } = await import('../src/jobs/issueJobPostProcessing.js');

const marker = '<!-- propr-issue-publication:abc123 -->';
const checkpoint: IssuePublicationCheckpoint = {
    taskId: 'exact-task', repository: 'owner/repo', issueNumber: 17,
    triggeringLabel: 'AI', prLabel: 'propr', branch: '17/propr-fix', baseBranch: 'main',
    commit: { commitHash: 'a'.repeat(40), commitMessage: 'fix: complete work' },
    outcome: { success: true, summary: 'Completed implementation' },
    request: { body: `Prepared body\n\n${marker}`, title: 'Prepared', marker }, retryAt: 0,
};
const pull = {
    number: 41, state: 'open', title: 'Prepared', body: checkpoint.request.body, html_url: 'https://github.com/owner/repo/pull/41', labels: ['propr'],
    head: { ref: checkpoint.branch, sha: checkpoint.commit.commitHash, repo: { full_name: 'owner/repo' } },
    base: { ref: 'main', repo: { full_name: 'owner/repo' } },
};
const logger = { debug() {}, info() {}, warn() {}, error() {} } as never;

function initialCreate(found: typeof pull | Error) {
    const actions: string[] = [];
    const publish = () => createPullRequest({
        request: async (route: string) => {
            actions.push(route);
            if (route.startsWith('POST /repos/{owner}/{repo}/pulls')) throw new Error('unknown outcome: response dropped');
            assert.equal(route, 'GET /repos/{owner}/{repo}/pulls', 'unrelated PRs may not be relabeled or retargeted');
            if (found instanceof Error) throw found;
            return { data: [found] };
        },
    } as never, { repoOwner: 'owner', repoName: 'repo', number: 17 },
    { worktreePath: '/tmp/not-a-real-checkout', branchName: checkpoint.branch } as never, {
        commitResult: checkpoint.commit, claudeResult: null, modelName: '', PR_LABEL: 'propr',
        repoValidation: { isValid: true, repoData: { defaultBranch: 'main' } } as never,
        correlatedLogger: logger, issueTitle: 'Fix', preparePublication: async () => checkpoint,
    });
    return { publish, actions };
}

test('the first create attempt reads back an exact PR only after an ambiguous response', async () => {
    const f = initialCreate(pull);
    assert.equal((await f.publish()).pr?.number, 41);
    assert.equal(f.actions.length, 2);
});

test('the first create attempt neither adopts nor retargets a different same-head PR', async () => {
    const f = initialCreate({ ...pull, body: 'No matching receipt', base: { ...pull.base, ref: 'other' } });
    await assert.rejects(f.publish(), /duplicate/);
    assert.equal(f.actions.length, 2);
});

test('typed GitHub cooldown during exact readback propagates instead of being replaced by the ambiguous POST error', async () => {
    const cooldown = new GitHubRateLimitError(Date.now() + 10_000);
    const f = initialCreate(cooldown);
    await assert.rejects(f.publish(), error => error === cooldown);
    assert.equal(f.actions.length, 2);
});


function postProcessInitialCreate(postError: Error, readError?: Error) {
    const actions: string[] = [];
    const retained: IssuePublicationCheckpoint[] = [];
    const publish = () => performPostProcessing({
        octokit: { request: async (route: string, args: Record<string, unknown>) => {
            actions.push(route);
            switch (route) {
                case 'POST /repos/{owner}/{repo}/pulls':
                    assert.equal(retained.length, 1, 'the request is checkpointed before sending');
                    assert.equal(retained[0].request.body, args.body);
                    throw postError;
                case 'GET /repos/{owner}/{repo}/pulls':
                    if (readError) throw readError;
                    return { data: [] };
                case 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments':
                    return { data: {} }; // Existing terminal failure report, never a real request.
                default: assert.fail(`unexpected synthetic request: ${route}`);
            }
        } } as never,
        issueRef: { repoOwner: 'owner', repoName: 'repo', number: 17 },
        worktreeInfo: { worktreePath: '/tmp/not-a-real-checkout', branchName: checkpoint.branch } as never,
        currentIssueData: { data: { title: 'Prepared', labels: [{ name: 'AI' }] } },
        claudeResult: { success: true, executionTime: 10, output: null, logs: '', modifiedFiles: [], commitMessage: null, summary: 'Finished.' },
        modelName: '', PR_LABEL: 'propr', AI_PROCESSING_TAG: 'AI-processing', AI_DONE_TAG: 'AI-done',
        repoValidation: { isValid: true, repoData: { defaultBranch: 'main' } } as never,
        repoUrl: 'https://fixture.invalid/repo', githubToken: { token: 'fixture' },
        correlatedLogger: logger, jobId: 'original-job', taskId: checkpoint.taskId,
        visualPreviewSettings: { enabled: false, types: [] } as never,
        retainIssuePublication: async saved => { retained.push(saved); },
    });
    return { publish, actions, retained };
}

test('an unbound first 502 defers exact finished publication without a same-turn create retry', async () => {
    const f = postProcessInitialCreate(Object.assign(new Error('Bad Gateway'), { status: 502 }));
    const result = await f.publish();
    assert.equal(result.postProcessingResult, null);
    assert.equal(f.retained[0].unboundCreateRecovery, 'initial_unbound', 'even a crash before the catch must recover with a fenced receipt');
    assert.deepEqual(result.issuePublication, { ...f.retained[0], retryAt: result.issuePublication?.retryAt, unboundCreateRecovery: 'retry_once' });
    assert.ok((result.issuePublication?.retryAt ?? 0) >= Date.now() + 55_000);
    assert.equal(result.commitResult?.commitHash, checkpoint.commit.commitHash);
    assert.deepEqual(f.actions, ['POST /repos/{owner}/{repo}/pulls', 'GET /repos/{owner}/{repo}/pulls']);
});


test('a coded transport failure with an inconclusive transient read also retains the original checkpoint', async () => {
    const f = postProcessInitialCreate(
        new TypeError('fetch failed', { cause: Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }) }),
        Object.assign(new Error('temporary read failure'), { status: 503 }),
    );
    const result = await f.publish();
    assert.equal(result.postProcessingResult, null);
    assert.deepEqual(result.issuePublication?.request, f.retained[0].request);
    assert.equal(result.issuePublication?.unboundCreateRecovery, 'retry_once');
    assert.deepEqual(f.actions, ['POST /repos/{owner}/{repo}/pulls', 'GET /repos/{owner}/{repo}/pulls']);
});

test('a definitive first 422 remains terminal even if exact read-back hits a cooldown', async () => {
    const f = postProcessInitialCreate(Object.assign(new Error('Validation failed'), { status: 422 }),
        new GitHubRateLimitError(Date.now() + 120_000));
    const result = await f.publish();
    assert.equal(result.issuePublication, undefined);
    assert.equal(result.postProcessingResult?.failedStep, 'pull_request');
    assert.equal(result.postProcessingResult?.noUncheckedPrRecovery, true);
    assert.equal(result.postProcessingResult?.error, 'Validation failed');
    assert.equal(f.actions.filter(route => route === 'POST /repos/{owner}/{repo}/pulls').length, 1);
});
