import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';

const events: string[] = [];
const queued: Array<{ name: string; data: any }> = [];
const cleanupOptions: any[] = [];
const noOp = () => undefined;
let waitingJobs: Array<{ name: string; data: any }> = [];
let delayedJobs: Array<{ id?: string; name: string; data: any }> = [];
// Run timestamps of delayed jobs by id, served as BullMQ delayed-set scores.
let delayedRunAt: Record<string, number> = {};

const core = await import('@propr/core');
await mock.module('@propr/core', {
    namedExports: {
        ...core,
        issueQueue: {
            add: async (name: string, data: any) => { events.push('queued'); queued.push({ name, data }); },
            getWaiting: async () => waitingJobs,
            getDelayed: async () => delayedJobs,
            keys: { delayed: 'bull:issues:delayed' },
            getBackend: () => ({ client: Promise.resolve({ zscore: async (_key: string, id: string) => id in delayedRunAt ? String(delayedRunAt[id] * 0x1000) : null }) }),
        },
        cleanupWorktree: async (_repo: string, _path: string, _branch: string, options: unknown) => { cleanupOptions.push(options); await new Promise(resolve => setTimeout(resolve, 5)); events.push('worktree-removed'); },
    },
});
await mock.module('../src/jobs/prProcessingLock.js', {
    namedExports: { releasePRProcessingLock: async () => { events.push('lock-released'); return true; } },
});
await mock.module('../src/jobs/followupCiSuspension.js', {
    namedExports: { releaseFollowupCiSuspensionsForTask: async () => { events.push('ci-released'); return []; } },
});
await mock.module('../src/jobs/prCommentUsageLimitRecovery.js', { namedExports: { schedulePRCommentUsageLimitRetry: noOp } });
await mock.module('../src/jobs/prContributionDiscussion.js', { namedExports: { loadOriginalContributionDiscussion: noOp } });

const { cleanupJob } = await import('../src/jobs/prCommentJobUtils.js');
after(async () => { await core.closeConnection?.(); });

test('failed follow-ups retain their work before releasing the PR lock', async () => {
    events.length = 0;
    cleanupOptions.length = 0;
    await cleanupJob({
        success: false, skipPendingCommentFollowup: true,
        stateManager: {} as never, lockKey: 'lock:pr:acme:web:42', lockToken: 'token', taskId: 'failed-task',
        localRepoPath: '/repo', worktreeInfo: { worktreePath: '/worktrees/pr-42', branchName: 'feature' } as never,
        repoOwner: 'acme', repoName: 'web', pullRequestNumber: 42, jobBranchName: 'feature', jobLlm: null,
        correlatedLogger: { debug: noOp, info: noOp, warn: noOp, error: noOp } as never, redisClient: {} as never,
    });
    assert.deepEqual(cleanupOptions, [{ deleteBranch: false, success: false, retentionStrategy: 'keep_on_failure' }]);
    assert.deepEqual(events, ['ci-released', 'worktree-removed', 'lock-released']);
});

for (const success of [true, false]) test(`a worktree a reviewer read is removed despite the retention strategy (success: ${success})`, async () => {
    events.length = 0;
    cleanupOptions.length = 0;
    await cleanupJob({
        success, skipPendingCommentFollowup: true, disposableWorktree: true,
        stateManager: {} as never, lockKey: 'lock:pr:acme:web:42', lockToken: 'token', taskId: 'review-task',
        localRepoPath: '/repo', worktreeInfo: { worktreePath: '/worktrees/pr-42-review-context', branchName: 'feature' } as never,
        repoOwner: 'acme', repoName: 'web', pullRequestNumber: 42, jobBranchName: 'feature', jobLlm: null,
        correlatedLogger: { debug: noOp, info: noOp, warn: noOp, error: noOp } as never, redisClient: {} as never,
    });
    // Neither keep_on_failure nor an ambient always_keep retains it.
    assert.deepEqual(cleanupOptions, [{ deleteBranch: false, success: true, retentionStrategy: 'always_delete' }]);
    assert.deepEqual(events, ['ci-released', 'worktree-removed', 'lock-released']);
});

for (const deferred of [false, true]) test(`the PR lock is held until the worktree holding the PR branch is removed (capacity deferred: ${deferred})`, async () => {
    events.length = 0;
    const log = { debug: noOp, info: noOp, warn: noOp, error: noOp };
    await cleanupJob({
        skipPendingCommentFollowup: deferred,
        releaseLock: async () => { events.push('heartbeat-stopped', 'lock-released'); return true; },
        stateManager: { getTaskState: async () => null } as never, lockKey: 'lock:pr:acme:web:42', lockToken: 'token', taskId: 'task-1',
        localRepoPath: '/repo', worktreeInfo: { worktreePath: '/worktrees/pr-42', branchName: 'feature' } as never,
        repoOwner: 'acme', repoName: 'web', pullRequestNumber: 42, jobBranchName: 'feature', jobLlm: null,
        correlatedLogger: log as never, redisClient: { llen: async () => { assert.equal(deferred, false, 'a delayed job must own the retry without enqueueing pending comments'); return 0; } } as never,
    });
    // The next job for this PR can only start once the branch is free again.
    assert.deepEqual(events, ['ci-released', 'worktree-removed', 'heartbeat-stopped', 'lock-released']);
});

for (const reason of ['cancelled_by_user', 'cancelled_pr_closed', undefined]) {
    test(`cleanup preserves independent pending comments after cancellation: ${reason}`, async () => {
        events.length = 0;
        queued.length = 0;
        const pending = [JSON.stringify({ id: 202, body: 'Please add the regression too.', author: 'reviewer' })];
        let current: any = { state: 'processing' };
        await cleanupJob({
            stateManager: { getTaskState: async () => { events.push('state-read'); return current; } } as never,
            lockKey: 'lock:pr:acme:web:42', lockToken: 'token', taskId: 'task-1',
            localRepoPath: '/repo', worktreeInfo: { worktreePath: '/worktrees/pr-42', branchName: 'feature' } as never,
            repoOwner: 'acme', repoName: 'web', pullRequestNumber: 42, jobBranchName: 'feature', jobLlm: null,
            correlatedLogger: { debug: noOp, info: noOp, warn: noOp, error: noOp } as never,
            redisClient: { llen: async () => {
                events.push('pending-read');
                // Simulate cancellation arriving while Redis is awaited.
                current = { state: 'cancelled', terminalReason: reason };
                return pending.length;
            } } as never,
        });
        assert.deepEqual(events.slice(0, 5), ['ci-released', 'worktree-removed', 'lock-released', 'pending-read', 'state-read']);
        assert.equal(queued.length, reason === 'cancelled_pr_closed' ? 0 : 1);
        assert.equal(pending.length, 1, 'cleanup leaves the durable list for the follow-up to claim');
        if (queued.length) {
            assert.equal(queued[0].name, 'processPullRequestComment');
            assert.deepEqual(queued[0].data.comments, [], 'the cancelled request is not replayed');
            assert.equal(queued[0].data.pullRequestNumber, 42);
        }
    });
}

// #3686: intake queues a drain job for a comment it stores behind a running
// job, so cleanup must not queue a second one that would only find the list empty.
for (const { queuedState, staged } of [
    { queuedState: 'waiting', staged: false }, { queuedState: 'delayed', staged: false },
    { queuedState: 'waiting', staged: true }, { queuedState: 'delayed', staged: true },
]) {
    test(`cleanup ${staged ? 'queues a separate reader behind a staged CI job' : 'relies on the ordinary reader'} already ${queuedState}`, async () => {
        queued.length = 0;
        const pickup = {
            id: 'drain-42', name: 'processPullRequestComment',
            data: {
                pullRequestNumber: 42, repoOwner: 'acme', repoName: 'web', comments: [],
                ...(staged && { automaticCiCooldown: {
                    role: 'fallback', fallbackJobId: 'drain-42', primaryJobId: 'primary', generation: 'gen',
                    route: { branchName: 'feature', llm: 'fixture' }, expectedHeadSha: 'a'.repeat(40),
                } }),
            },
        };
        waitingJobs = queuedState === 'waiting' ? [pickup] : [];
        delayedJobs = queuedState === 'delayed' ? [pickup] : [];
        delayedRunAt = { 'drain-42': Date.now() + 3000 };
        try {
            await cleanupJob({
                stateManager: { getTaskState: async () => ({ state: 'completed' }) } as never,
                lockKey: 'lock:pr:acme:web:42', lockToken: 'token', taskId: 'task-1',
                localRepoPath: undefined, worktreeInfo: undefined,
                repoOwner: 'acme', repoName: 'web', pullRequestNumber: 42, jobBranchName: 'feature', jobLlm: null,
                correlatedLogger: { debug: noOp, info: noOp, warn: noOp, error: noOp } as never,
                redisClient: { llen: async () => 1, pttl: async () => 3_600_000 } as never,
            });
        } finally {
            waitingJobs = [];
            delayedJobs = [];
            delayedRunAt = {};
        }
        assert.equal(queued.length, staged ? 1 : 0);
        if (staged) {
            assert.deepEqual(queued[0].data.comments, []);
            assert.equal(queued[0].data.automaticCiCooldown, undefined);
        }
    });
}

test('a queued job for another pull request does not stop cleanup from queuing the follow-up', async () => {
    queued.length = 0;
    delayedJobs = [{ name: 'processPullRequestComment', data: { pullRequestNumber: 43, repoOwner: 'acme', repoName: 'web' } }];
    try {
        await cleanupJob({
            stateManager: { getTaskState: async () => ({ state: 'completed' }) } as never,
            lockKey: 'lock:pr:acme:web:42', lockToken: 'token', taskId: 'task-1',
            localRepoPath: undefined, worktreeInfo: undefined,
            repoOwner: 'acme', repoName: 'web', pullRequestNumber: 42, jobBranchName: 'feature', jobLlm: null,
            correlatedLogger: { debug: noOp, info: noOp, warn: noOp, error: noOp } as never,
            redisClient: { llen: async () => 1 } as never,
        });
    } finally {
        delayedJobs = [];
    }
    assert.equal(queued.length, 1);
});

// A delayed PR job counts as the pickup only when it runs while the pending
// list is retained. A usage-limit retry scheduled an hour or more out carries
// only the comments its attempt claimed; a comment stored behind the attempt
// after the retry was queued would expire before the retry runs.
for (const { label, runsInMs, listTtlMs } of [
    { label: 'a usage-limit retry an hour past the list expiry', runsInMs: 65 * 60_000, listTtlMs: 3_600_000 },
    { label: 'a delayed job that runs after a list stored earlier expires', runsInMs: 5 * 60_000, listTtlMs: 2 * 60_000 },
    { label: 'a delayed job whose run time cannot be read', runsInMs: undefined, listTtlMs: 3_600_000 },
]) {
    test(`cleanup still queues the follow-up behind ${label}`, async () => {
        queued.length = 0;
        const retryId = 'pr-comments-batch-acme-web-42-claude-opus-5-5-feature-ratelimit-retry';
        delayedJobs = [{ id: retryId, name: 'processPullRequestComment', data: { pullRequestNumber: 42, repoOwner: 'acme', repoName: 'web', comments: [{ id: 1 }] } }];
        delayedRunAt = runsInMs === undefined ? {} : { [retryId]: Date.now() + runsInMs };
        try {
            await cleanupJob({
                stateManager: { getTaskState: async () => ({ state: 'completed' }) } as never,
                lockKey: 'lock:pr:acme:web:42', lockToken: 'token', taskId: 'task-1',
                localRepoPath: undefined, worktreeInfo: undefined,
                repoOwner: 'acme', repoName: 'web', pullRequestNumber: 42, jobBranchName: 'feature', jobLlm: null,
                correlatedLogger: { debug: noOp, info: noOp, warn: noOp, error: noOp } as never,
                redisClient: { llen: async () => 1, pttl: async () => listTtlMs } as never,
            });
        } finally {
            delayedJobs = [];
            delayedRunAt = {};
        }
        assert.equal(queued.length, 1);
        assert.equal(queued[0].name, 'processPullRequestComment');
        assert.deepEqual(queued[0].data.comments, []);
    });
}
