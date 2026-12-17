import { test, describe, after } from 'node:test';
import assert from 'node:assert';
import { closeConnection } from '@propr/core';

// Import the helpers directly (no external dependencies needed)
import {
    buildConflictResolutionPrompt,
    buildMergeConflictCommitMessage,
    buildMergeConflictComment,
    getAgentFailureDetail,
    mergeConflictJobToCommentJob,
} from '../src/jobs/mergeConflictHelpers.js';

after(async () => {
    await closeConnection();
});

describe('getAgentFailureDetail', () => {
    test('classifies known failures without returning raw error text', () => {
        const detail = getAgentFailureDetail({ error: 'request timed out while reading /repo/private.ts' });

        assert.strictEqual(detail, 'Agent execution timed out.');
        assert.ok(!detail.includes('/repo/private.ts'));
    });

    test('does not expose explicit errors, raw agent logs, or output', () => {
        const secret = 'repository source and secret token ghp_not-a-real-token';
        const detail = getAgentFailureDetail({ error: secret, logs: secret, rawOutput: secret });

        assert.strictEqual(detail, 'Agent execution failed; detailed output is available in restricted logs.');
        assert.ok(!detail.includes(secret));
    });
});

describe('buildConflictResolutionPrompt', () => {
    test('includes all conflicted files in the prompt', () => {
        const prompt = buildConflictResolutionPrompt({
            pullRequestNumber: 42,
            baseBranch: 'main',
            headBranch: 'feature-branch',
            conflictedFiles: ['src/index.ts', 'src/utils.ts'],
            worktreeInfo: { worktreePath: '/tmp/worktree/test', branchName: 'feature-branch' },
            repoOwner: 'test-owner',
            repoName: 'test-repo',
        });

        assert.ok(prompt.includes('#42'));
        assert.ok(prompt.includes('`main`'));
        assert.ok(prompt.includes('`feature-branch`'));
        assert.ok(prompt.includes('`src/index.ts`'));
        assert.ok(prompt.includes('`src/utils.ts`'));
        assert.ok(prompt.includes('/home/node/workspace'));
        assert.ok(!prompt.includes('/tmp/worktree/test'));
        assert.ok(prompt.includes('test-owner/test-repo'));
        assert.ok(prompt.includes('DO NOT commit'));
        assert.ok(prompt.includes('Do not inspect or repair .git permissions'));
        assert.ok(prompt.includes('do not mention that changes are uncommitted'));
        assert.ok(prompt.includes('conflict markers'));
    });

    for (const [scenario, conflictedFiles] of [
        ['known conflicts', ['src/index.ts']],
        ['a clean merge', []],
    ] as const) {
        test(`requires actionable lint and type verification after ${scenario}`, () => {
            const prompt = buildConflictResolutionPrompt({
                pullRequestNumber: 42,
                baseBranch: 'main',
                headBranch: 'feature',
                conflictedFiles: [...conflictedFiles],
                worktreeInfo: { worktreePath: '/tmp/worktree/test', branchName: 'feature' },
                repoOwner: 'test-owner',
                repoName: 'test-repo',
            });

            assert.equal(prompt.includes('**Known Conflicted Files:**'), conflictedFiles.length > 0);
            assert.match(prompt, /^3\. Run the repository's lint and type checks on the merged code, even when there were no conflict markers\./m);
            assert.match(prompt, /scripts, Makefile, or contributing docs/);
            assert.match(prompt, /Limit checks to changed files or affected projects only when this still catches cross-file errors/);
            assert.match(prompt, /Fix only errors introduced by the merge or by combining the two branches/);
            assert.match(prompt, /Rerun the affected checks after fixing those errors/);
            assert.match(prompt, /Do not fix pre-existing problems/);
            assert.match(prompt, /without installing or fetching dependencies, accessing the network, or using credentials/);
            assert.match(prompt, /Any pre-existing problems and any check that could not run, with the reason/);
            assert.match(prompt, /Keep edits limited to conflict resolution and fixes needed for merge-introduced lint or type errors/);
            assert.doesNotMatch(prompt, /simply confirm the merge is clean/);
        });
    }

    test('instructs agent to preserve PR intent', () => {
        const prompt = buildConflictResolutionPrompt({
            pullRequestNumber: 10,
            baseBranch: 'develop',
            headBranch: 'fix-bug',
            conflictedFiles: ['file.ts'],
            worktreeInfo: { worktreePath: '/tmp/wt', branchName: 'fix-bug' },
            repoOwner: 'owner',
            repoName: 'repo',
        });

        assert.ok(prompt.includes('intent of the PR'));
        assert.ok(prompt.includes("PR's intent"));
        assert.ok(prompt.includes('conflict markers'));
    });
});

describe('buildMergeConflictCommitMessage', () => {
    test('clean merge message', () => {
        const msg = buildMergeConflictCommitMessage({
            baseBranch: 'main',
            headBranch: 'feature',
            pullRequestNumber: 5,
            wasCleanMerge: true,
        });

        assert.ok(msg.startsWith('merge: merge main into feature'));
        assert.ok(msg.includes('clean merge'));
        assert.ok(msg.includes('#5'));
        assert.ok(!msg.includes('Model:'));
    });

    test('conflict resolution message includes files and model', () => {
        const msg = buildMergeConflictCommitMessage({
            baseBranch: 'main',
            headBranch: 'feature',
            pullRequestNumber: 5,
            conflictedFiles: ['a.ts', 'b.ts'],
            model: 'claude-opus-5-5',
            wasCleanMerge: false,
        });

        assert.ok(msg.startsWith('merge: resolve conflicts'));
        assert.ok(msg.includes('- a.ts'));
        assert.ok(msg.includes('- b.ts'));
        assert.ok(msg.includes('#5'));
        assert.ok(msg.includes('Model: Claude Opus 5.5'));
        assert.ok(!msg.includes('claude-opus-5-5'));
    });
});

describe('buildMergeConflictComment', () => {
    test('clean merge comment', () => {
        const comment = buildMergeConflictComment({
            wasCleanMerge: true,
            commitHash: 'abc1234567890',
            baseBranch: 'main',
            headBranch: 'feature',
        });

        assert.ok(comment.includes('🔀'));
        assert.ok(comment.includes('Auto-merged'));
        assert.ok(comment.includes('`main`'));
        assert.ok(comment.includes('`feature`'));
        assert.ok(comment.includes('abc1234'));
        assert.ok(comment.includes('clean merge'));
        assert.ok(comment.includes('verified by an AI agent'));
        assert.ok(comment.includes('System-triggered'));
    });

    test('conflict resolution comment includes files and model', () => {
        const comment = buildMergeConflictComment({
            wasCleanMerge: false,
            commitHash: 'def456789',
            baseBranch: 'main',
            headBranch: 'feature',
            conflictedFiles: ['src/app.ts', 'src/config.ts'],
            model: 'claude-opus-5-5',
            executionTimeMs: 125000,
            taskUrl: 'https://gitfix.dev/tasks/test-123',
            resolutionSummary: 'Kept both compatible changes.\nNo commits created.',
        });

        assert.ok(comment.includes('Resolved merge conflicts'));
        assert.ok(comment.includes('def4567'));
        assert.ok(comment.includes('`src/app.ts`'));
        assert.ok(comment.includes('`src/config.ts`'));
        assert.ok(comment.includes('* **Model:** Claude Opus 5.5'));
        assert.ok(!comment.includes('claude-opus-5-5'));
        assert.ok(comment.includes('2m 5s'));
        assert.ok(comment.includes('https://gitfix.dev/tasks/test-123'));
        assert.ok(comment.includes('Kept both compatible changes.'));
        assert.doesNotMatch(comment, /No commits created/i);
        assert.ok(comment.includes('System-triggered'));
    });

    test('conflict resolution comment without optional fields', () => {
        const comment = buildMergeConflictComment({
            wasCleanMerge: false,
            commitHash: 'aaa111',
            baseBranch: 'main',
            headBranch: 'fix',
        });

        assert.ok(comment.includes('Resolved merge conflicts'));
        assert.ok(!comment.includes('Resolved Conflicts'));  // no file list section
        assert.ok(comment.includes('System-triggered'));
    });
});

describe('mergeConflictJobToCommentJob', () => {
    test('converts merge conflict job data to comment job data', () => {
        const result = mergeConflictJobToCommentJob({
            userId: '123456',
            pullRequestNumber: 42,
            repoOwner: 'test-owner',
            repoName: 'test-repo',
            headBranch: 'feature',
            baseBranch: 'main',
            headSha: 'abc123',
            baseSha: 'def456',
            triggerSource: 'push',
            correlationId: 'corr-1',
        });

        assert.strictEqual(result.userId, '123456');
        assert.strictEqual(result.pullRequestNumber, 42);
        assert.strictEqual(result.repoOwner, 'test-owner');
        assert.strictEqual(result.repoName, 'test-repo');
        assert.strictEqual(result.branchName, 'feature');
        assert.strictEqual(result.correlationId, 'corr-1');
        assert.strictEqual(result.systemAction, 'auto_resolve_merge_conflicts');
        assert.deepStrictEqual(result.autoResolveContext, {
            baseBranch: 'main',
            headBranch: 'feature',
            headSha: 'abc123',
            baseSha: 'def456',
            triggerSource: 'push',
        });
    });
});
