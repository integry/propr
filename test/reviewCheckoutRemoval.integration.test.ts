/**
 * A reviewer's disposable checkout is actually removed from disk, through the
 * real cleanupWorktree, even when the instance turns automatic worktree removal
 * off with WORKTREE_RETENTION_STRATEGY=always_keep: after the review, and when
 * the prepared branch fails the reviewed-head check. A context scout checkout a
 * reviewer reused is likewise removed by the job's cleanup.
 */
import { test, beforeEach, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import path from 'node:path';
import os from 'node:os';
import knex from 'knex';
import { simpleGit, type SimpleGit } from 'simple-git';
import { up as createAuthority } from '../packages/core/src/db/migrations/20261225000000_create_worktree_attempt_pins.js';

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'propr-review-checkout-removal-')));
process.env.GIT_CLONES_BASE_PATH = path.join(root, 'clones');
process.env.GIT_WORKTREES_BASE_PATH = path.join(root, 'worktrees');
process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
process.env.PUSH_RESCUE_WORKTREE_RECORD_DIR = path.join(root, 'salvage-records');
process.env.WORKTREE_RETENTION_STRATEGY = 'always_keep';
const bin = path.join(root, 'bin');
await fs.ensureDir(bin);
// No running containers mount the checkout.
await fs.writeFile(path.join(bin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const handoffDb = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await handoffDb.transaction(createAuthority);
await handoffDb.schema.createTable('pr_followup_handoffs', table => {
    table.string('worktree_path'); table.string('status'); table.string('phase');
    table.string('agent_runtime'); table.string('container_id');
});
// Worktree liveness reads the agent runtime selection to decide whether Docker mounts matter.
await handoffDb.schema.createTable('system_configs', table => { table.string('key'); table.text('value'); });
// ...and which runtime potentially live tasks launched on.
await handoffDb.schema.createTable('tasks', table => { table.string('task_id'); table.string('repository'); });
await handoffDb.schema.createTable('task_history', table => {
    table.increments('history_id'); table.string('task_id'); table.string('state'); table.text('metadata');
});
await mock.module('../packages/core/src/db/connection.js', { namedExports: { db: handoffDb } });

const { cleanupWorktree } = await import('../packages/core/src/git/worktreeOperations.js');
const { createHooklessGit } = await import('../packages/core/src/git/hooklessGit.js');

let repo: string;
let git: SimpleGit;
let head: string;
let serial = 0;

await mock.module('@propr/core', {
    namedExports: {
        cleanupWorktree,
        createHooklessGit,
        ensureGitRepository: async () => undefined,
        pushBranch: async () => { throw new Error('not used'); },
        getRepoUrl: () => 'https://github.invalid/owner/repo.git',
        ensureRepoCloned: async () => repo,
        createWorktreeFromExistingBranch: async (localRepoPath: string, branchName: string, options: { worktreeDirName: string }) => {
            const worktreePath = path.join(root, 'worktrees', 'owner', path.basename(localRepoPath), options.worktreeDirName);
            await fs.ensureDir(path.dirname(worktreePath));
            await simpleGit(localRepoPath).raw(['worktree', 'add', worktreePath, branchName]);
            return { worktreePath, branchName };
        },
    },
});

const { createReviewRepositoryWorkspaceAcquirer } = await import('../src/jobs/reviewRepositoryWorkspace.js');
const { createPullRequestHeadWorktree, DISPOSABLE_CHECKOUT_CLEANUP } = await import('../src/jobs/prGitOperations.js');

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const target = { repoOwner: 'owner', repoName: 'repo', branchName: 'feature', isFork: false };

beforeEach(async () => {
    repo = path.join(root, 'clones', 'owner', `repo-${++serial}`);
    await fs.ensureDir(repo);
    git = simpleGit(repo);
    await git.init(['--initial-branch=main']);
    await git.addConfig('user.name', 'Test User');
    await git.addConfig('user.email', 'test@example.com');
    await fs.writeFile(path.join(repo, 'tracked'), 'initial');
    await git.add('.').commit('initial');
    await git.raw(['branch', 'feature']);
    head = (await git.revparse(['feature'])).trim();
});
after(async () => { await handoffDb.destroy(); await fs.remove(root); });

const registered = async (worktreePath: string) => (await git.raw(['worktree', 'list', '--porcelain'])).includes(worktreePath);

function acquire(headSha: string) {
    return createReviewRepositoryWorkspaceAcquirer({
        state: { localRepoPath: undefined, worktreeInfo: undefined },
        resolveTarget: () => target, githubToken: 'token', headSha, pullRequestNumber: 7, correlatedLogger: logger as never,
    })();
}

test('the ambient strategy keeps an ordinary finished checkout', async () => {
    // Control: without the disposable override, always_keep retains it.
    const worktreePath = path.join(root, 'worktrees', 'owner', path.basename(repo), 'control');
    await fs.ensureDir(path.dirname(worktreePath));
    await git.raw(['worktree', 'add', worktreePath, 'feature']);
    await cleanupWorktree(repo, worktreePath, 'feature', { success: true });
    assert.equal(await fs.pathExists(worktreePath), true);
    assert.equal((await simpleGit(worktreePath).raw(['branch', '--show-current'])).trim(), '');
    await git.raw(['worktree', 'remove', '--force', worktreePath]);
});

test('a reviewer checkout is removed on release despite always_keep', async () => {
    const workspace = await acquire(head);
    assert.equal(await fs.pathExists(workspace.path), true);
    await workspace.release();
    assert.equal(await fs.pathExists(workspace.path), false);
    assert.equal(await registered(workspace.path), false);
    assert.equal((await git.revparse(['refs/heads/feature'])).trim(), head, 'the branch is kept');
});

test('a reviewer checkout pinned behind its branch is removed on release despite always_keep', async () => {
    await git.raw(['checkout', 'feature']);
    await fs.writeFile(path.join(repo, 'tracked'), 'moved on');
    await git.add('.').commit('moved on');
    await git.raw(['checkout', 'main']);
    const workspace = await acquire(head);
    assert.equal((await simpleGit(workspace.path).revparse(['HEAD'])).trim(), head);
    await workspace.release();
    assert.equal(await fs.pathExists(workspace.path), false);
});

test('a disposable checkout that fails the reviewed-head check is removed despite always_keep', async () => {
    const worktreeDirName = 'pr-7-review-repository-missing-head';
    await assert.rejects(createPullRequestHeadWorktree({
        target, authToken: 'token', worktreeDirName, requiredHeadSha: 'f'.repeat(40), removeOnFailure: true,
    }), /does not contain the pull request head/);
    const worktreePath = path.join(root, 'worktrees', 'owner', path.basename(repo), worktreeDirName);
    assert.equal(await fs.pathExists(worktreePath), false);
    assert.equal(await registered(worktreePath), false);
});

test('a scout checkout a reviewer reused is removed by the job cleanup despite always_keep', async () => {
    // The scout's checkout follows the ordinary retention strategy on its own.
    const scout = await createPullRequestHeadWorktree({ target, authToken: 'token', worktreeDirName: 'pr-7-review-context', requiredHeadSha: head });
    await simpleGit(scout.worktreeInfo.worktreePath).raw(['commit', '--allow-empty', '-m', 'moved on']);
    const state: { localRepoPath: string | undefined; worktreeInfo: typeof scout.worktreeInfo | undefined; disposableWorktree?: boolean } =
        { localRepoPath: scout.localRepoPath, worktreeInfo: scout.worktreeInfo };
    const workspace = await createReviewRepositoryWorkspaceAcquirer({
        state, resolveTarget: () => target, githubToken: 'token', headSha: head, pullRequestNumber: 7, correlatedLogger: logger as never,
    })();
    assert.equal(workspace.path, scout.worktreeInfo.worktreePath);
    assert.equal((await simpleGit(workspace.path).revparse(['HEAD'])).trim(), head, 'pinned to the reviewed head');
    await workspace.release();
    assert.equal(await fs.pathExists(workspace.path), true, 'the job still holds it until its cleanup');
    assert.equal(state.disposableWorktree, true);

    // cleanupJob's options for a worktree marked disposable.
    await cleanupWorktree(state.localRepoPath!, state.worktreeInfo!.worktreePath, state.worktreeInfo!.branchName, { ...DISPOSABLE_CHECKOUT_CLEANUP });
    assert.equal(await fs.pathExists(workspace.path), false);
    assert.equal(await registered(workspace.path), false);
});
