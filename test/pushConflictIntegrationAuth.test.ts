import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import knex from 'knex';
import * as hooklessGit from '../packages/core/src/git/hooklessGit.js';
import type { ConflictResolutionOptions } from '../packages/core/src/git/conflictResolution.js';

// Importing @propr/core opens its database connection; an in-memory one keeps the process from hanging.
const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await mock.module('../packages/core/src/db/connection.js', {
    namedExports: {
        db, closeConnection: async () => undefined, runMigrations: async () => undefined,
        configureSqliteConnection: () => undefined, configurePooledSqliteConnection: () => undefined, createKnexConfigForMigrations: () => ({}),
    },
});
after(async () => { await db.destroy(); });

// S16: the integration merge fetches the moved branch with the installation
// token, like the merge-conflict job, instead of relying on the worktree's
// remote URL.
await mock.module('../packages/core/src/git/hooklessGit.js', {
    namedExports: { ...hooklessGit, createHooklessGit: () => ({ revparse: async () => 'before' }) },
});
const resolutions: Array<ConflictResolutionOptions<unknown>> = [];
await mock.module('../packages/core/src/git/conflictResolution.js', {
    namedExports: {
        findConflictMarkers: async () => [],
        performConflictResolution: async (options: ConflictResolutionOptions<unknown>) => {
            resolutions.push(options);
            const conflictedFiles = options.worktreePath === '/wt/conflicts' ? ['README.md'] : [];
            const context = { worktreePath: options.worktreePath, previousHeadSha: 'before', baseCommit: 'base', conflictedFiles };
            await options.onMerged?.(context);
            if (conflictedFiles.length > 0) await options.resolveConflicts(context);
            return { status: conflictedFiles.length ? 'resolved' : 'clean', headSha: 'merged', ...context };
        },
    },
});
const resolverOptions: Array<Record<string, unknown>> = [];
await mock.module('../src/jobs/mergeConflictAgentRunner.js', {
    namedExports: {
        defaultMergeAgentIsDot: async () => false,
        createAgentConflictResolver: async (options: Record<string, unknown>) => {
            resolverOptions.push(options);
            return { dot: false, prepareConflicts: () => {}, resolvedModel: 'm', resolveConflicts: async () => ({ success: true }) };
        },
    },
});
const { integrateRemoteAndPush } = await import('../src/jobs/pushConflictIntegration.js');

for (const withConflicts of [false, true]) {
    test(`the ${withConflicts ? 'conflicted' : 'clean'} integration merge fetches the moved PR branch with the installation token`, async () => {
        let tokens = 0;
        const path = withConflicts ? '/wt/conflicts' : '/wt/clean';
        const capturesBefore = resolverOptions.length;
        const resolutionsBefore = resolutions.length;
        const result = await integrateRemoteAndPush({
            publication: { target: { branchName: 'feature', isFork: false }, push: async () => ({ commitHash: 'merged' }) } as never,
            worktreeInfo: { worktreePath: path } as never, pullRequestNumber: 7, repoOwner: 'acme', repoName: 'widgets',
            getGithubToken: async () => { tokens += 1; return 'installation-token'; },
            stateManager: {} as never, taskId: 'task-1', correlationId: 'corr', redisClient: {} as never,
            correlatedLogger: { info() {}, warn() {}, error() {}, debug() {} } as never,
        }, path);
        assert.deepEqual(result, { commitHash: 'merged' });
        assert.equal(resolutions.length, resolutionsBefore + 1);
        assert.deepEqual(resolutions[resolutionsBefore].merge, { authToken: 'installation-token' });
        assert.equal(resolutions[resolutionsBefore].expectedHeadSha, 'before');
        assert.equal(resolutions[resolutionsBefore].baseBranch, 'feature');
        assert.equal(tokens, 1, 'one installation token serves the fetch and any resolver');
        if (withConflicts) {
            assert.equal(resolverOptions.length, capturesBefore + 1);
            assert.equal(resolverOptions[capturesBefore].githubToken, 'installation-token');
            assert.equal(resolverOptions[capturesBefore].baseBranch, 'origin/feature');
            assert.equal(resolverOptions[capturesBefore].expectedTargetBaseSha, undefined, 'the remote PR head is not the PR target');
        } else {
            assert.equal(resolverOptions.length, capturesBefore, 'a clean remote integration needs no resolver');
        }
    });
}
