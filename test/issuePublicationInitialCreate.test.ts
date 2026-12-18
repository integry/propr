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
} });
const { createPullRequest } = await import('../src/jobs/issueJobHelpers.js');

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
