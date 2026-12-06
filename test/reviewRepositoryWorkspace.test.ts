/**
 * The reviewer's read-only checkout: prepared with the context scout's
 * pull-request-head helper, detached at the reviewed head, removed on release,
 * and the scout's checkout reused (removed by the job's cleanup, marked
 * disposable so a retention strategy cannot keep it) when the job has one.
 */
import { describe, test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const gitCalls: Array<{ cwd: string; args: string[] }> = [];
let currentHead = 'abc123';
let checkoutFails = false;
const cleanupCalls: Array<{ localRepoPath: string; worktreePath: string; branchName: string; options: Record<string, unknown> }> = [];
const createCalls: Array<Record<string, unknown>> = [];

await mock.module('@propr/core', {
    namedExports: {
        createHooklessGit: (cwd: string) => ({
            raw: async (args: string[]) => {
                gitCalls.push({ cwd, args });
                if (args[0] === 'rev-parse') return `${currentHead}\n`;
                if (args[0] === 'checkout' && checkoutFails) throw new Error('checkout failed');
                return '';
            },
        }),
        cleanupWorktree: async (localRepoPath: string, worktreePath: string, branchName: string, options: Record<string, unknown>) => {
            cleanupCalls.push({ localRepoPath, worktreePath, branchName, options });
        },
        ensureGitRepository: async () => undefined,
    },
});
await mock.module('../src/jobs/prGitOperations.js', {
    namedExports: {
        DISPOSABLE_CHECKOUT_CLEANUP: Object.freeze({ deleteBranch: false, success: true, retentionStrategy: 'always_delete' }),
        createPullRequestHeadWorktree: async (options: Record<string, unknown>) => {
            createCalls.push(options);
            return { localRepoPath: '/tmp/git-processor/clones/acme/repo', worktreeInfo: { worktreePath: `/tmp/git-processor/worktrees/acme/repo/${options.worktreeDirName}`, branchName: 'feature' } };
        },
    },
});

const { createReviewRepositoryWorkspaceAcquirer, reviewRepositoryAccessContext } = await import('../src/jobs/reviewRepositoryWorkspace.js');

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const target = { repoOwner: 'fork-owner', repoName: 'repo', branchName: 'feature', isFork: true };
let resolveCalls = 0;
const resolveTarget = () => { resolveCalls += 1; return target; };

function acquirer(state: { localRepoPath: string | undefined; worktreeInfo: { worktreePath: string; branchName: string } | undefined; disposableWorktree?: boolean }) {
    return createReviewRepositoryWorkspaceAcquirer({
        state: state as never, resolveTarget, githubToken: 'token', headSha: 'ABC123', pullRequestNumber: 7, correlatedLogger: logger as never,
    });
}

describe('review repository workspace', () => {
    beforeEach(() => {
        gitCalls.length = 0; cleanupCalls.length = 0; createCalls.length = 0;
        currentHead = 'abc123'; checkoutFails = false; resolveCalls = 0;
    });

    test('creates a checkout of the reviewed head with the scout helper and removes it on release', async () => {
        const workspace = await acquirer({ localRepoPath: undefined, worktreeInfo: undefined })();

        assert.equal(createCalls.length, 1);
        assert.equal(createCalls[0].target, target, 'the repository that owns the head (a fork PR\'s fork)');
        assert.equal(createCalls[0].requiredHeadSha, 'ABC123');
        assert.equal(createCalls[0].removeOnFailure, true, 'a failed head check removes the checkout whatever the retention strategy');
        assert.match(String(createCalls[0].worktreeDirName), /^pr-7-review-repository-/);
        assert.ok(workspace.path.endsWith(String(createCalls[0].worktreeDirName)));
        assert.ok(!gitCalls.some(call => call.args[0] === 'checkout'), 'already at the reviewed head');

        await workspace.release();
        await workspace.release();
        assert.equal(cleanupCalls.length, 1, 'removed exactly once');
        assert.equal(cleanupCalls[0].worktreePath, workspace.path);
        assert.equal(cleanupCalls[0].options.success, true, 'never kept by a keep-on-failure retention strategy');
        assert.equal(cleanupCalls[0].options.deleteBranch, false);
        assert.equal(cleanupCalls[0].options.retentionStrategy, 'always_delete', 'never kept by an always_keep retention strategy');
    });

    test('detaches at the reviewed head when the branch has moved past it', async () => {
        currentHead = 'def456';
        const workspace = await acquirer({ localRepoPath: undefined, worktreeInfo: undefined })();
        assert.deepEqual(gitCalls.find(call => call.args[0] === 'checkout')?.args, ['checkout', '--detach', 'ABC123']);
        await workspace.release();
    });

    test('removes a checkout it could not pin to the reviewed head', async () => {
        currentHead = 'def456';
        checkoutFails = true;
        await assert.rejects(acquirer({ localRepoPath: undefined, worktreeInfo: undefined })(), /checkout failed/);
        assert.equal(cleanupCalls.length, 1);
    });

    test('reuses the scout\'s checkout of the same branch and marks it disposable for the job\'s cleanup', async () => {
        const scout = { worktreePath: '/tmp/git-processor/worktrees/acme/repo/pr-7-review-context', branchName: 'feature' };
        const state: Parameters<typeof acquirer>[0] = { localRepoPath: '/tmp/git-processor/clones/acme/repo', worktreeInfo: scout };
        const workspace = await acquirer(state)();

        assert.equal(workspace.path, scout.worktreePath);
        assert.equal(createCalls.length, 0, 'git checks a branch out only once');
        assert.equal(resolveCalls, 0, 'no checkout target is needed to reuse the scout checkout');
        assert.equal(state.disposableWorktree, true, 'the job\'s cleanup removes it whatever the retention strategy');
        await workspace.release();
        assert.equal(cleanupCalls.length, 0, 'removed by the job\'s cleanup, not while the job may still hold it');
    });

    test('marks a reused scout checkout disposable even when pinning it to the reviewed head fails', async () => {
        currentHead = 'def456';
        checkoutFails = true;
        const state: Parameters<typeof acquirer>[0] = {
            localRepoPath: '/tmp/git-processor/clones/acme/repo',
            worktreeInfo: { worktreePath: '/tmp/git-processor/worktrees/acme/repo/pr-7-review-context', branchName: 'feature' },
        };
        await assert.rejects(acquirer(state)(), /checkout failed/);
        assert.equal(state.disposableWorktree, true);
    });

    test('a scout checkout no reviewer reused keeps the job\'s ordinary cleanup', () => {
        const state: Parameters<typeof acquirer>[0] = {
            localRepoPath: '/tmp/git-processor/clones/acme/repo',
            worktreeInfo: { worktreePath: '/tmp/git-processor/worktrees/acme/repo/pr-7-review-context', branchName: 'feature' },
        };
        acquirer(state);
        assert.equal(state.disposableWorktree, undefined, 'only acquisition marks it');
    });

    test('prepares no acquirer with access off or without a reviewed head', () => {
        const base = { state: { localRepoPath: undefined, worktreeInfo: undefined }, resolveTarget, githubToken: 'token', pullRequestNumber: 7, correlatedLogger: logger as never };
        assert.deepEqual(reviewRepositoryAccessContext('off', { ...base, headSha: 'abc123' }), { reviewRepositoryAccess: 'off' });
        assert.deepEqual(reviewRepositoryAccessContext('always', { ...base, headSha: undefined }), { reviewRepositoryAccess: 'always' });
        const partial = reviewRepositoryAccessContext('partial', { ...base, headSha: 'abc123' });
        assert.equal(partial.reviewRepositoryAccess, 'partial');
        assert.equal(typeof partial.acquireRepositoryWorkspace, 'function');
        assert.equal(createCalls.length, 0, 'nothing is checked out until a reviewer needs it');
        assert.equal(resolveCalls, 0, 'the checkout target is resolved only when a reviewer acquires a checkout');
    });

    test('an unavailable head repository fails acquisition, not review context construction', async () => {
        const unavailable = () => { throw new Error('Cannot process pull request: the head repository is unavailable or has been deleted'); };
        const base = { state: { localRepoPath: undefined, worktreeInfo: undefined }, resolveTarget: unavailable, githubToken: 'token', pullRequestNumber: 7, correlatedLogger: logger as never };

        assert.deepEqual(reviewRepositoryAccessContext('off', { ...base, headSha: 'abc123' }), { reviewRepositoryAccess: 'off' });
        const always = reviewRepositoryAccessContext('always', { ...base, headSha: 'abc123' });
        assert.equal(typeof always.acquireRepositoryWorkspace, 'function');
        // The reviewer catches this rejection and reviews the diff without repository access.
        await assert.rejects(always.acquireRepositoryWorkspace!(), /head repository is unavailable/);
        assert.equal(createCalls.length, 0);
        assert.equal(cleanupCalls.length, 0);
    });
});
