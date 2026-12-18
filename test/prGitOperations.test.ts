import assert from 'node:assert/strict';
import { beforeEach, describe, mock, test } from 'node:test';

const calls: Array<{ operation: string; arguments: unknown[] }> = [];

let checkoutHead = 'expected-head';
let mergeBaseResult: (commit: string) => string = commit => commit;

await mock.module('@propr/core', {
    namedExports: {
        createHooklessGit: () => ({
            revparse: async () => checkoutHead,
            raw: async (args: string[]) => (args[0] === 'merge-base' ? mergeBaseResult(args[1]) : ''),
        }),
        cleanupWorktree: mock.fn(async (...args: unknown[]) => {
            calls.push({ operation: 'cleanupWorktree', arguments: args });
        }),
        getRepoUrl: mock.fn((repository: { repoOwner: string; repoName: string }) => {
            calls.push({ operation: 'getRepoUrl', arguments: [repository] });
            return `https://github.com/${repository.repoOwner}/${repository.repoName}.git`;
        }),
        ensureRepoCloned: mock.fn(async (options: Record<string, unknown>) => {
            calls.push({ operation: 'ensureRepoCloned', arguments: [options] });
            return '/tmp/git-processor/clones/contributor/propr';
        }),
        createWorktreeFromExistingBranch: mock.fn(async (...args: unknown[]) => {
            calls.push({ operation: 'createWorktreeFromExistingBranch', arguments: args });
            return { worktreePath: '/tmp/git-processor/worktrees/contributor/propr/followup', branchName: 'feature/fork' };
        }),
        pushBranch: mock.fn(async (...args: unknown[]) => {
            calls.push({ operation: 'pushBranch', arguments: args });
            return { rebased: false };
        }),
    },
});

const { createPullRequestHeadWorktree, pushPullRequestHeadBranch } = await import('../src/jobs/prGitOperations.ts');

const forkTarget = {
    branchName: 'feature/fork',
    repoOwner: 'contributor',
    repoName: 'propr',
    isFork: true,
};

describe('fork PR git operations', () => {
    beforeEach(() => {
        calls.length = 0;
        mergeBaseResult = commit => commit;
        checkoutHead = 'expected-head';
    });

    test('accepts a prepared branch that contains the live PR head', async () => {
        const result = await createPullRequestHeadWorktree({
            target: forkTarget,
            authToken: 'installation-token',
            worktreeDirName: 'pr-42-followup',
            requiredHeadSha: 'abc123',
        });

        assert.equal(result.worktreeInfo.branchName, 'feature/fork');
        assert.ok(!calls.some(call => call.operation === 'cleanupWorktree'));
    });

    test('discards a same-named branch that does not contain the live PR head', async () => {
        // A branch of the same name in another repository has unrelated history.
        mergeBaseResult = () => 'unrelated-sha';

        await assert.rejects(
            createPullRequestHeadWorktree({
                target: forkTarget,
                authToken: 'installation-token',
                worktreeDirName: 'pr-42-followup',
                requiredHeadSha: 'abc123',
            }),
            /does not contain the pull request head abc123/,
        );

        assert.deepEqual(calls.find(call => call.operation === 'cleanupWorktree')?.arguments[3], { success: false });
    });

    test('removes a disposable checkout whose branch no longer contains the live PR head', async () => {
        // e.g. the branch was force-pushed after the reviewed head was captured.
        mergeBaseResult = () => 'unrelated-sha';

        await assert.rejects(
            createPullRequestHeadWorktree({
                target: forkTarget,
                authToken: 'installation-token',
                worktreeDirName: 'pr-42-review-repository',
                requiredHeadSha: 'abc123',
                removeOnFailure: true,
            }),
            /does not contain the pull request head abc123/,
        );

        // `success: true` is never retained by keep_on_failure / keep_for_hours.
        assert.deepEqual(calls.find(call => call.operation === 'cleanupWorktree')?.arguments[3], { deleteBranch: false, success: true, retentionStrategy: 'always_delete' });
    });

    test('a CI-pinned checkout accepts only an exact head and discards a later checkout', async () => {
        const options = { target: forkTarget, authToken: 'fixture', worktreeDirName: 'pr-42', exactAutomaticCiHead: 'expected-head' };
        await createPullRequestHeadWorktree(options);
        assert.equal(calls.some(({ operation }) => operation === 'cleanupWorktree'), false);
        checkoutHead = 'descendant';
        await assert.rejects(createPullRequestHeadWorktree(options), { name: 'Error', message: /superseded/ });
        assert.deepEqual(calls.find(({ operation }) => operation === 'cleanupWorktree')?.arguments[3], {
            deleteBranch: false, success: true, retentionStrategy: 'always_delete',
        });
    });

    test('clones and creates the worktree from the PR head repository', async () => {
        const result = await createPullRequestHeadWorktree({
            target: forkTarget,
            authToken: 'installation-token',
            worktreeDirName: 'pr-42-followup',
        });

        assert.equal(result.localRepoPath, '/tmp/git-processor/clones/contributor/propr');
        assert.deepEqual(calls, [
            { operation: 'getRepoUrl', arguments: [{ repoOwner: 'contributor', repoName: 'propr' }] },
            { operation: 'ensureRepoCloned', arguments: [{
                repoUrl: 'https://github.com/contributor/propr.git',
                owner: 'contributor',
                repoName: 'propr',
                authToken: 'installation-token',
            }] },
            { operation: 'createWorktreeFromExistingBranch', arguments: [
                '/tmp/git-processor/clones/contributor/propr',
                'feature/fork',
                { worktreeDirName: 'pr-42-followup', owner: 'contributor', repoName: 'propr' },
            ] },
        ]);
    });

    test('pushes follow-up commits back to the PR head repository and branch', async () => {
        await pushPullRequestHeadBranch({
            worktreePath: '/tmp/git-processor/worktrees/contributor/propr/followup',
            target: forkTarget,
            authToken: 'installation-token',
        });

        assert.deepEqual(calls, [
            { operation: 'getRepoUrl', arguments: [{ repoOwner: 'contributor', repoName: 'propr' }] },
            { operation: 'pushBranch', arguments: [
                '/tmp/git-processor/worktrees/contributor/propr/followup',
                'feature/fork',
                {
                    repoUrl: 'https://github.com/contributor/propr.git',
                    authToken: 'installation-token',
                    rebaseOnNonFastForward: true,
                },
            ] },
        ]);
    });
});
