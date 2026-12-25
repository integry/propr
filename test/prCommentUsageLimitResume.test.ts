import assert from 'node:assert/strict';
import { after, beforeEach, describe, mock, test, type TestContext } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setPersistedConfig } from './fixtures/persistedConfig.js';
import type { RecordExecutionHandoffParams } from '../src/jobs/prCommentHandoffIntegration.js';

/**
 * Issue #3247: a follow-up whose agent hit a provider usage limit leaves its
 * starting comment (`<id>✓` plus `phase=started`) on the pull request and hands
 * the claim to a delayed retry. That retry must run the request once rather
 * than read the starting comment as completion.
 *
 * These tests run the real processor (processPullRequestCommentJob) with its
 * real validation, starting comment, usage-limit error handling, durable retry
 * scheduling and cleanup, against the real WorkerStateManager and a migrated
 * SQLite database. GitHub, Redis, the BullMQ queue, the worktree and the agent
 * run itself are in memory; the agent's commit and push are replaced by the
 * real completion comment edited into the starting comment.
 */

const root = await mkdtemp(path.join(tmpdir(), 'pr-comment-usage-limit-resume-'));
process.env.DATA_DIR = root;
process.env.DB_FILENAME = path.join(root, 'core.sqlite');
process.env.NODE_ENV = 'test';
delete process.env.CONFIG_REPO;

const BOT = 'propr-dev[bot]';
const REQUEST_ID = 6256068930;

const redisValues = new Map<string, string>();
let beforeLeaseFencedCas: (() => void) | undefined;
let afterLeaseFencedCas: (() => void) | undefined;
function FakeRedis() {
    return {
        on: () => {},
        get: async (key: string) => redisValues.get(key) ?? null,
        setex: async (key: string, _ttl: number, value: string) => { redisValues.set(key, value); return 'OK'; },
        set: async (key: string, value: string, ...args: unknown[]) => {
            if (args.includes('NX') && redisValues.has(key)) return null;
            redisValues.set(key, value);
            return 'OK';
        },
        eval: async (script: string, keys: number, key: string, ...args: string[]) => {
            if (keys === 2) {
                // Synthetic Redis atomic check: the exact script must test both
                // the task snapshot and the current PR lease before setex.
                assert.match(script, /redis.call\('get', KEYS\[2\]\) ~= ARGV\[4\]/);
                assert.match(script, /redis.call\('get', KEYS\[1\]\) ~= ARGV\[1\]/);
                const [leaseKey, expected, , next, leaseToken] = args;
                beforeLeaseFencedCas?.();
                if (redisValues.get(leaseKey) !== leaseToken || redisValues.get(key) !== expected) return 0;
                redisValues.set(key, next);
                afterLeaseFencedCas?.();
                return 1;
            }
            const [expected, , next] = args;
            if (redisValues.get(key) !== expected) return 0;
            redisValues.set(key, next);
            return 1;
        },
        llen: async () => 0,
        lrange: async () => [],
        rpush: async () => 1,
        keys: async () => [],
        del: async (key: string) => { redisValues.delete(key); return 1; },
        quit: async () => 'OK',
        disconnect: () => {},
    };
}
await mock.module('ioredis', { namedExports: { Redis: FakeRedis } });

/** A BullMQ job as the processor and the retry scheduler see it. */
class QueueJob {
    attemptsMade = 0;
    queueQualifiedName = 'bull:test-issues';
    token: string | undefined = 'worker-lock';
    opts = { attempts: 1 };
    constructor(public id: string, public name: string, public data: Record<string, unknown>, public state = 'waiting', public delay = 0) {}
    async getState() { return this.state; }
    async updateData(data: Record<string, unknown>) { this.data = data; }
    async moveToDelayed(when: number, token: string) { this.state = 'delayed'; this.delay = when; assert.equal(token, this.token); }
    async remove() { queued.delete(this.id); }
}
const queued = new Map<string, QueueJob>();
const fakeQueue = {
    add: async (name: string, data: Record<string, unknown>, opts: { jobId: string; delay?: number }) => {
        // BullMQ returns the existing job for a duplicate ID.
        const existing = queued.get(opts.jobId);
        if (existing) return existing;
        const job = new QueueJob(opts.jobId, name, structuredClone(data), 'delayed', opts.delay ?? 0);
        queued.set(job.id, job);
        return job;
    },
    getJob: async (id: string) => queued.get(id),
    getJobs: async () => [],
};
const queueRedis = FakeRedis();
await mock.module('../packages/core/src/queue/taskQueue.js', { namedExports: {
    getIssueQueueRedis: async () => queueRedis,
    GITHUB_ISSUE_QUEUE_NAME: 'test-issues', COMMENT_BATCH_DELAY_MS: 3000, INDEXING_QUEUE_NAME: 'test-indexing',
    getIssueQueue: async () => fakeQueue, getIndexingQueue: async () => fakeQueue,
    issueQueue: fakeQueue, indexingQueue: fakeQueue,
    createWorker: async () => { throw new Error('not used'); }, shutdownQueue: async () => {},
} });
const publisher = { publishActivity: async () => true, publishTaskUpdate: async () => true, publishDraftUpdate: async () => true };
await mock.module('../packages/core/src/utils/eventPublisher.js', {
    namedExports: { getEventPublisher: () => publisher, closeEventPublisher: async () => {}, publishNotificationUpdateThroughRedis: () => {}, EventPublisher: class {} },
});

const { db, runMigrations, closeConnection } = await import('../packages/core/src/db/connection.js');
const { WorkerStateManager, TaskStates } = await import('../packages/core/src/utils/workerStateManager.js');
await runMigrations();
const stateManager = new WorkerStateManager({ keyPrefix: 'test:pr-comment-usage-limit-resume:' });

interface GitHubComment { id: number; body: string; user: { login: string; type?: string }; created_at: string; updated_at: string }

/** The pull request and its issue comments as GitHub reports them. */
const github = {
    comments: [] as GitHubComment[],
    nextId: 7_000_000_000,
    pr: { state: 'open', merged: false, labels: [{ name: 'AI' }] as Array<{ name: string }> },
    writes: [] as Array<{ method: 'POST' | 'PATCH'; id: number; body: string }>,
};
function addComment(id: number, login: string, body: string): GitHubComment {
    const at = new Date(Date.UTC(2026, 9, 18, 22, 0, 0) + github.comments.length * 1000).toISOString();
    const comment = { id, body, user: { login, type: login.endsWith('[bot]') ? 'Bot' : 'User' }, created_at: at, updated_at: at };
    github.comments.push(comment);
    return comment;
}
const octokit = {
    auth: async () => ({ token: 'fixture-token' }),
    request: async (endpoint: string, params: Record<string, unknown>) => {
        if (endpoint === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') {
            return { data: {
                number: 42, title: 'Keep create dialog', body: 'Original objective', user: { login: 'integry' },
                state: github.pr.state, merged: github.pr.merged, labels: github.pr.labels,
                base: { ref: 'main' }, head: { ref: 'feature', sha: '4b79523', repo: { full_name: 'acme/web' } },
            } };
        }
        if (endpoint === 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments') {
            return { data: params.page === 1 ? structuredClone(github.comments) : [], headers: {} };
        }
        if (endpoint === 'GET /repos/{owner}/{repo}/pulls/{pull_number}/comments') return { data: [], headers: {} };
        if (endpoint === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments') {
            const comment = addComment(github.nextId++, BOT, String(params.body));
            github.writes.push({ method: 'POST', id: comment.id, body: comment.body });
            return { data: { id: comment.id, html_url: `https://github.com/acme/web/pull/42#issuecomment-${comment.id}`, user: { login: BOT } } };
        }
        if (endpoint === 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}') {
            const comment = github.comments.find(entry => entry.id === params.comment_id);
            if (!comment) throw Object.assign(new Error('Not Found'), { status: 404 });
            comment.body = String(params.body);
            github.writes.push({ method: 'PATCH', id: comment.id, body: comment.body });
            return { data: { id: comment.id, html_url: `https://github.com/acme/web/pull/42#issuecomment-${comment.id}` } };
        }
        throw new Error(`Unexpected GitHub request ${endpoint}`);
    },
};

/** Set when the retry's PR intent was withdrawn (production: taskIntent.preventWithdrawnJob). */
let withdrawn = false;
const core = await import('../packages/core/src/index.ts');
await setPersistedConfig(db, 'primary_processing_labels', ['AI']);
// Require a trigger keyword so plain comments still need a processing label.
await setPersistedConfig(db, 'followup_keywords', ['@propr']);
await core.loadSettingsFromConfig();
await mock.module('@propr/core', { namedExports: {
    ...core,
    getStateManager: () => stateManager,
    getAuthenticatedOctokit: async () => octokit,
    preventWithdrawnJob: async () => withdrawn ? 'cancelled_pr_closed' : null,
    inspectTaskContainerLivenessForTask: async () => ({ liveness: 'not_found', container: null }),
    inspectLegacyDockerContainerLivenessForTask: async () => 'not_found',
    ensureGitRepository: async () => {},
    createLogFiles: async () => {},
    recordLLMMetrics: async () => {},
    loadRepositoryVisualPreviewSettings: async () => ({ enabled: false, types: [] }),
} });

const noOp = async () => {};
/** Each agent launch, and what it does: hit the provider usage limit or succeed. */
let agentOutcomes: Array<'usage_limit' | 'succeed'> = [];
let agentRuns: Array<{ taskId: string; prompt: string }> = [];
const LEGACY_RESET_TIMESTAMP = Math.floor(Date.UTC(2026, 9, 18, 23, 5, 0) / 1000);
let resetTimestamp = LEGACY_RESET_TIMESTAMP;
let handoffEvents: string[] = [];
let bindDurableHandoff = false;
let lostWriterCleanup: boolean[] = [];
const { recordFollowupHandoff, loadFollowupHandoff } = await import('../src/jobs/followupHandoffStore.js');
const worktree = { worktreePath: root, branchName: 'feature' };
const modules: Record<string, Record<string, unknown>> = {
    runCostCap: {
        withRunCostCap: async (_target: unknown, operation: (guard: unknown) => Promise<unknown>) => operation({ setWorkflowCap: async () => undefined }),
        applyWorkflowCostCap: async (workflow: unknown) => workflow,
        pullRequestRunCostCapTarget: () => ({}),
    },
    repositoryWorkflow: {
        prepareRepositoryWorkflow: async () => undefined,
        resolveAttemptRepositoryWorkflow: async () => ({ workflow: undefined, admitted: async () => undefined }),
        withRepositoryWorkflowAdmission: async (_options: unknown, execute: () => Promise<unknown>) => execute(),
        reconcileRepositoryWorkflowAdmission: async (workflow: unknown) => workflow,
        deferRepositoryWorkflowJob: async (_job: unknown, execute: () => Promise<unknown>) => execute(),
    },
    prPendingComments: {
        pickUpPendingCommentsWithClaim: async (comments: unknown[]) => ({ commentsToProcess: comments, pickedUpComments: [] }),
        applyPendingCommentCommandContext: () => {}, restorePendingComments: noOp,
    },
    prProcessingLock: {
        acquirePRProcessingLock: async () => true, persistPRProcessingLockToken: async () => 'lease-token',
        acquireCurrentPRProcessingLock: async (_redis: unknown, { lockKey }: { lockKey: string }) => lockKey,
        releasePRProcessingLock: async () => true, startPRProcessingLockHeartbeat: () => noOp,
    },
    prContinuation: { findPRContinuation: async () => null, continuationStatus: () => '' },
    prContinuationReview: { stopOriginalPRReviewCycle: async () => null },
    prPublicationRecovery: { recoverPendingPublication: async () => undefined },
    prPublication: {
        PullRequestPublication: class {
            continuation = undefined;
            pendingCompletion = undefined;
            status = '';
            target = { owner: 'acme', repo: 'web', branch: 'feature' };
            private verifyHead?: () => Promise<void>;
            pinAutomaticCiHead(_head: string, verify: () => Promise<void>) { this.verifyHead = verify; }
            async assertAutomaticCiHead() { await this.verifyHead?.(); }
            async prepare() { return { localRepoPath: root, worktreeInfo: worktree }; }
            async finishCompletion() {}
        },
    },
    prCommentHandoffIntegration: {
        recordExecutionHandoff: async (params: RecordExecutionHandoffParams) => {
            if (!bindDurableHandoff) return;
            const row = await recordFollowupHandoff({ ref: params.ref, taskId: params.taskId, sourceTaskIds: [], correlationId: params.correlationId,
                target: { repoOwner: 'acme', repoName: 'web', branchName: 'feature', isFork: false }, worktreePath: root, localRepoPath: root,
                claimedComments: params.state.unprocessedComments, jobData: params.job.data, llm: params.llm,
                lockKey: params.lockKey, lockToken: params.lockToken, startingCommentId: params.state.startingWorkComment?.data.id });
            assert.ok(row);
            params.state.followupHandoff = row;
        },
        gatePredecessorHandoff: async () => undefined,
        checkpointExecutionHandoffUsageLimitRetry: async (_state: unknown, stage: string) => { handoffEvents.push(stage); },
        settleExecutionHandoffAfterError: async ({ cancelledState, ownership }: import('../src/jobs/prCommentHandoffIntegration.js').HandoffErrorSettlementParams) => {
            if (ownership) {
                const current = await loadFollowupHandoff({}, ownership.expected);
                assert.equal(current?.incarnation, ownership.expected.incarnation);
                assert.equal(current?.lock_token, ownership.expected.lock_token);
                await ownership.assertCurrent();
            }
            handoffEvents.push(`settle:${cancelledState?.state}`);
        },
        retireExecutionHandoffAfterCleanup: async () => { handoffEvents.push('retire'); }, markExecutionHandoffCleanupPending: noOp,
        markExecutionHandoffContainer: noOp, markExecutionHandoffAgentExited: noOp,
        // No real worktree to remove; record the actual writer ownership flag.
        writerOwnedWorktree: (state: { followupHandoffOwnershipLost?: boolean }) => { lostWriterCleanup.push(Boolean(state.followupHandoffOwnershipLost)); return undefined; },
    },
    followupCiSuspension: { suspendObsoleteValidationForImplementation: noOp, releaseFollowupCiSuspensionsForTask: noOp },
    ultrafixJobHelpers: { handleUltrafixContinuation: noOp, markSelectedUltrafixFindings: noOp, restorePendingCommentsIfUltrafixJobSuperseded: async () => false },
    prContributionDiscussion: { loadOriginalContributionDiscussion: async () => '' },
    prCommentJobHelpers: {
        fetchLinkedIssueContext: async () => ({ context: '', linkedIssueNumber: null, linkedIssueLabels: [] }),
        updateTaskTitleForPR: noOp,
    },
    issueJobHelpers: { localizeContentImages: async (body: string) => body },
    prCommentAgentUtils: {
        generateSummaryTitle: async () => 'Keep create dialog',
        resolvePRCommentModelName: async () => 'Claude Opus 5.5',
        resolvePRCommentRuntime: async () => ({ kind: 'docker' }),
        resolveAndExecuteAgent: async ({ taskId, prompt }: { taskId: string; prompt: string }) => {
            agentRuns.push({ taskId, prompt });
            const outcome = agentOutcomes.shift();
            if (outcome === 'usage_limit') throw new core.UsageLimitError('Claude usage limit reached', resetTimestamp);
            if (outcome !== 'succeed') throw new Error('an unexpected agent launch');
            return {
                agentType: 'claude',
                claudeResult: {
                    success: true, sessionId: 'session-1', conversationId: 'conversation-1', executionTime: 1,
                    model: 'claude-opus-5-5', summary: 'Kept the create dialog open.', modifiedFiles: ['src/dialog.ts'],
                },
            };
        },
    },
};
// The publication of a successful run: the real completion comment, edited into the starting comment.
const { buildCompletionComment } = await import('../src/jobs/prCompletionComment.js');
modules.prCommentPostExecution = {
    handlePostExecution: async ({ state }: { state: { unprocessedComments: never[]; authorsText: string; claudeResult: never; startingWorkComment: { data: { id: number } } } }) => {
        const body = await buildCompletionComment({ commitHash: 'c0ffee1234567' }, state.unprocessedComments, {
            changesSummary: 'Kept the create dialog open.', commitMessage: 'feat(ai): keep create dialog', llm: 'claude-opus-5-5', authorsText: state.authorsText,
        }, state.claudeResult);
        await octokit.request('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', { owner: 'acme', repo: 'web', comment_id: state.startingWorkComment.data.id, body });
        return { commitHash: 'c0ffee1234567', partial: false };
    },
};
for (const [name, namedExports] of Object.entries(modules)) {
    const real = await import(`../src/jobs/${name}.js`);
    await mock.module(`../src/jobs/${name}.js`, { namedExports: { ...real, ...namedExports } });
}

const { processPullRequestCommentJob } = await import('../src/jobs/processPullRequestCommentJob.js');
const { filterUnprocessedComments } = await import('../src/jobs/prCommentJobHelpers.js');
const { buildStartingWorkCommentBody } = await import('../src/jobs/prCommentJobUtils.js');

after(async () => {
    await stateManager.close();
    await closeConnection();
    await rm(root, { recursive: true, force: true });
});

const ORIGINAL_JOB_ID = `pr-comments-batch-acme-web-42-${REQUEST_ID}-2026-10-18T22-41-43Z-4a44e32517ed`;
const request = { id: REQUEST_ID, body: 'Please keep the create dialog open after saving.', author: 'integry', type: 'issue' as const };

function originalJob(): QueueJob {
    return new QueueJob(ORIGINAL_JOB_ID, 'processPullRequestComment', {
        repoOwner: 'acme', repoName: 'web', pullRequestNumber: 42, commandMode: 'default',
        correlationId: 'correlation-original', llm: 'claude-opus-5-5', branchName: 'feature',
        comments: [{ ...request }],
    }, 'active');
}

async function run(job: QueueJob) {
    job.state = 'active';
    const result = await processPullRequestCommentJob(job as never);
    job.state = 'completed';
    return result;
}

const startedMarker = `<!-- propr:work-evidence phase=started trigger-comment-ids=${REQUEST_ID} -->`;
const completedMarker = `<!-- propr:work-evidence phase=completed trigger-comment-ids=${REQUEST_ID} -->`;
const botComments = () => github.comments.filter(comment => comment.user.login === BOT);
const completions = () => botComments().filter(comment => comment.body.includes(completedMarker));

/** The original attempt: starting receipt, provider usage limit, durable retry. */
async function hitUsageLimit(): Promise<QueueJob> {
    agentOutcomes = ['usage_limit'];
    const result = await run(originalJob());
    assert.deepEqual(result, { status: 'requeued', reason: 'usage_limit' });
    assert.equal(queued.size, 1, 'one delayed retry owns the request');
    return [...queued.values()][0];
}

beforeEach(async () => {
    await db('task_history').delete();
    await db('tasks').delete();
    await db('pr_followup_handoffs').delete();
    redisValues.clear();
    queued.clear();
    agentOutcomes = [];
    agentRuns = [];
    resetTimestamp = LEGACY_RESET_TIMESTAMP;
    handoffEvents = [];
    bindDurableHandoff = false;
    lostWriterCleanup = [];
    beforeLeaseFencedCas = undefined;
    afterLeaseFencedCas = undefined;
    withdrawn = false;
    github.comments = [];
    github.writes = [];
    github.pr = { state: 'open', merged: false, labels: [{ name: 'AI' }] };
    addComment(REQUEST_ID, 'integry', request.body);
});

describe('a follow-up interrupted by a provider usage limit (#3247)', () => {
    test('the scheduled retry runs the request exactly once, and repeated delivery after completion is skipped', async () => {
        const retry = await hitUsageLimit();

        // The original attempt left the starting receipt as it was posted.
        const [starting, delay] = botComments();
        assert.ok(starting.body.includes(`${REQUEST_ID}✓`));
        assert.ok(starting.body.trimEnd().endsWith(startedMarker), 'the starting receipt is still only started');
        assert.match(delay.body, /Processing Delayed/);
        assert.ok(delay.body.includes(`Job ID: ${retry.id} `), 'the delay comment names the retry that owns the request');
        assert.equal(completions().length, 0);

        // The retry keeps the original request, its identity and its spend budget.
        assert.deepEqual(retry.data.comments, [request]);
        assert.equal(retry.data.correlationId, 'correlation-original');
        assert.deepEqual(retry.data.costBudgetTaskIds, [ORIGINAL_JOB_ID]);
        assert.equal(retry.data.prProcessingLockToken, undefined, 'it does not inherit the original lease');
        const original = (await stateManager.getTaskState(ORIGINAL_JOB_ID))!;
        assert.notEqual(original.state, TaskStates.COMPLETED, 'the interrupted attempt is not recorded as completed');

        // The retry is not suppressed by the starting receipt and completes the request once.
        agentOutcomes = ['succeed'];
        const resumed = await run(retry);
        assert.equal(resumed.status, 'complete');
        assert.deepEqual(agentRuns.map(entry => entry.taskId), [ORIGINAL_JOB_ID, retry.id], 'one launch per attempt');
        assert.ok(agentRuns[1].prompt.includes(request.body), 'the retry executes the original request');
        assert.equal(completions().length, 1, 'exactly one completion receipt');
        assert.equal((await stateManager.getTaskState(retry.id))?.state, TaskStates.CLAUDE_EXECUTION,
            'the retry ran under its own task; the worker finalizer records its completion');

        // Delivering the same retry, or the original request, again is skipped:
        // the completion receipt ends the request.
        const writes = github.writes.length;
        agentOutcomes = ['succeed'];
        assert.deepEqual(await run(retry), { status: 'skipped', reason: 'already_processed', pullRequestNumber: 42 });
        const redelivery = originalJob();
        redelivery.id = `${ORIGINAL_JOB_ID}-redelivery`;
        assert.deepEqual(await run(redelivery), { status: 'skipped', reason: 'already_processed', pullRequestNumber: 42 });
        assert.equal(agentRuns.length, 2, 'no further launch');
        assert.equal(github.writes.length, writes, 'no further comment');
        assert.equal(completions().length, 1);
        assert.equal(queued.size, 1, 'no further dispatch');
    });

    test('a retry whose request has meanwhile completed or failed is skipped without a launch', async () => {
        for (const phase of ['completed', 'failed'] as const) {
            const retry = await hitUsageLimit();
            addComment(github.nextId++, BOT, `Comment ID: ${REQUEST_ID}✓\n<!-- propr:work-evidence phase=${phase} trigger-comment-ids=${REQUEST_ID} -->`);
            const launches = agentRuns.length;
            assert.deepEqual(await run(retry), { status: 'skipped', reason: 'already_processed', pullRequestNumber: 42 }, phase);
            assert.equal(agentRuns.length, launches, `${phase}: no launch`);
            queued.clear();
            await db('task_history').delete();
            await db('tasks').delete();
            redisValues.clear();
            github.comments = github.comments.filter(comment => comment.id === REQUEST_ID);
        }
    });

    test('a retry keeps the closed-PR, missing-label, deleted-comment and withdrawn-intent guards', async () => {
        const cases: Array<[string, () => void, Record<string, unknown>]> = [
            ['merged', () => { github.pr.state = 'closed'; github.pr.merged = true; }, { status: 'skipped', reason: 'pull_request_merged', pullRequestNumber: 42 }],
            ['closed', () => { github.pr.state = 'closed'; }, { status: 'cancelled', reason: 'cancelled_pr_closed', pullRequestNumber: 42 }],
            ['label', () => { github.pr.labels = []; }, { status: 'skipped', reason: 'missing_required_label', pullRequestNumber: 42 }],
            ['deleted', () => { github.comments = github.comments.filter(comment => comment.id !== REQUEST_ID); }, { status: 'skipped', reason: 'all_comments_deleted', pullRequestNumber: 42 }],
            ['withdrawn', () => { withdrawn = true; }, { status: 'cancelled', reason: 'cancelled_pr_closed' }],
        ];
        for (const [name, change, expected] of cases) {
            github.comments = github.comments.filter(comment => comment.id === REQUEST_ID);
            if (!github.comments.length) addComment(REQUEST_ID, 'integry', request.body);
            github.pr = { state: 'open', merged: false, labels: [{ name: 'AI' }] };
            withdrawn = false;
            queued.clear();
            // Each case retries the same source attempt, so its retry task ID recurs.
            await db('task_history').delete();
            await db('tasks').delete();
            redisValues.clear();
            const retry = await hitUsageLimit();
            const launches = agentRuns.length;
            change();
            agentOutcomes = ['succeed'];
            assert.deepEqual(await run(retry), expected, name);
            assert.equal(agentRuns.length, launches, `${name}: no launch`);
            assert.equal(completions().length, 0, `${name}: no completion`);
        }
    });
});

describe('request receipts in filterUnprocessedComments', () => {
    const log = { debug() {}, info() {}, warn() {}, error() {} } as never;
    const pending = (id = REQUEST_ID) => [{ id, body: 'Fix it', author: 'integry', type: 'issue' as const }];
    const bot = (body: string, login = BOT) => ({ id: 1, user: { login }, body, created_at: '2026-10-18T22:41:50Z' });
    const remaining = (bodies: Array<ReturnType<typeof bot>>, id = REQUEST_ID) =>
        filterUnprocessedComments(pending(id), bodies, BOT, { pullRequestNumber: 42, correlatedLogger: log }).map(comment => comment.id);
    const startingBody = buildStartingWorkCommentBody('@integry', pending(), 'https://propr.example/tasks/t1');

    test('the production starting receipt alone leaves the request unprocessed', () => {
        assert.ok(startingBody.includes(`${REQUEST_ID}✓`) && startingBody.includes(startedMarker));
        assert.deepEqual(remaining([bot(startingBody)]), [REQUEST_ID]);
        // The publication destination line the processor appends keeps it a starting receipt.
        assert.deepEqual(remaining([bot(`${startingBody}\n\nPublishing to continuation PR #43.`)]), [REQUEST_ID]);
        assert.deepEqual(remaining([bot(startingBody.replace(/\n/g, '\r\n'))]), [REQUEST_ID]);
    });

    test('a batch starting receipt leaves each of its requests unprocessed', () => {
        const batch = [...pending(111), ...pending(222)];
        const body = buildStartingWorkCommentBody('@integry', batch, 'https://propr.example/tasks/t1');
        assert.deepEqual(filterUnprocessedComments(batch, [bot(body)], BOT, { pullRequestNumber: 42, correlatedLogger: log }).map(c => c.id), [111, 222]);
    });

    test('completed, partial and failed receipts end the request', () => {
        assert.deepEqual(remaining([bot(startingBody), bot(`✅ Applied\n\n_Processing comment ID: ${REQUEST_ID}✓_\n${completedMarker}\n<!-- propr:accepted-request comment-id=${REQUEST_ID} body-sha256=${'a'.repeat(64)} -->`)]), []);
        assert.deepEqual(remaining([bot(`⚠️ **Applied partial follow-up changes**\n\n_Processing comment ID: ${REQUEST_ID}✓_\n${completedMarker}`)]), []);
        assert.deepEqual(remaining([bot(`❌ Failed\n\n---\nComment ID: ${REQUEST_ID}✓\nPlease check the logs for more details.\n<!-- propr:work-evidence phase=failed trigger-comment-ids=${REQUEST_ID} -->`)]), []);
        // A batch completion that names the request among others.
        assert.deepEqual(remaining([bot(`_Processing comment IDs: 5✓, ${REQUEST_ID}✓_\n<!-- propr:work-evidence phase=completed trigger-comment-ids=5,${REQUEST_ID} -->`)]), []);
    });

    test('legacy receipts without work-evidence markers keep consuming through their checkmark', () => {
        assert.deepEqual(remaining([bot(`✅ **Applied the requested follow-up changes**\n\n---\n_Processing comment ID: ${REQUEST_ID}✓_`)]), []);
        assert.deepEqual(remaining([bot(`- Comment 1 by @integry (ID: ${REQUEST_ID}✓)`)]), []);
        // A starting comment from before the markers existed cannot be told apart and still counts.
        assert.deepEqual(remaining([bot(`🔄 **Starting work on follow-up changes**\n\n---\n_Processing comment ID: ${REQUEST_ID}✓_`)]), []);
    });

    test('a started marker that is not the receipt footer does not reopen a completion', () => {
        // An agent summary quoting a started marker inside a legacy completion.
        const quoted = `✅ Applied\n\n## Summary\n\nThe footer is now:\n\n${startedMarker}\n\n---\n_Processing comment ID: ${REQUEST_ID}✓_`;
        assert.deepEqual(remaining([bot(quoted)]), []);
        // A started marker inline rather than on its own line.
        assert.deepEqual(remaining([bot(`_Processing comment ID: ${REQUEST_ID}✓_ ${startedMarker}`)]), []);
        // A started marker for another request.
        assert.deepEqual(remaining([bot(`_Processing comment ID: ${REQUEST_ID}✓_\n<!-- propr:work-evidence phase=started trigger-comment-ids=99 -->`)]), []);
    });

    test('untrusted and lookalike receipts are not evidence', () => {
        const completed = `_Processing comment ID: ${REQUEST_ID}✓_\n${completedMarker}`;
        assert.deepEqual(remaining([bot(completed, 'integry')]), [REQUEST_ID], 'a person cannot complete a request');
        assert.deepEqual(remaining([bot(completed, 'propr-dev')]), [REQUEST_ID], 'nor an account resembling the bot');
        // A receipt for a longer ID that ends in this one.
        assert.deepEqual(remaining([bot('_Processing comment ID: 112345✓_\n<!-- propr:work-evidence phase=completed trigger-comment-ids=112345 -->')], 12345), [12345]);
        // A marker without the receipt's checkmark (the interrupted-without-changes notice returns the request).
        assert.deepEqual(remaining([bot(`Returned comment ID: ${REQUEST_ID}\n\n<!-- propr:work-evidence phase=failed trigger-comment-ids=${REQUEST_ID} -->`)]), [REQUEST_ID]);
    });
});

test('worker pickup: withdrawn bot work makes no writes; a shared batch runs only the separate human request', async () => {
    const ciId = REQUEST_ID + 100;
    const full = core.buildCiFailureFollowupComment({ owner: 'acme', repo: 'web', prNumber: 42, evidence: { kind: 'status', state: 'failure', sha: 'a'.repeat(40), source: 'status:lint', name: 'lint', url: '', fallbackExcerpt: 'UNIQUE_WITHDRAWN_CI' } }, undefined);
    const ci = { id: ciId, body: core.stripCiFailureFollowupMarker(full), author: BOT, type: 'issue' };
    addComment(ciId, BOT, full);
    const only = originalJob();
    only.id = 'only-withdrawn-ci';
    only.data.comments = [ci];
    assert.deepEqual(await run(only), { status: 'skipped', reason: 'missing_required_label', pullRequestNumber: 42 });
    assert.equal(github.writes.length, 0); assert.equal(agentRuns.length, 0);
    const mixed = originalJob();
    mixed.data.comments = [ci, request];
    agentOutcomes = ['succeed'];
    assert.equal((await run(mixed)).status, 'complete'); assert.equal(agentRuns.length, 1);
    assert.ok(agentRuns[0].prompt.includes(request.body));
    assert.ok(!agentRuns[0].prompt.includes('UNIQUE_WITHDRAWN_CI'));
    assert.ok(github.writes.every(w => !w.body.includes(ciId + '✓')));
});

describe('automatic CI retry collector ownership', () => {
    const expectedHead = 'a'.repeat(40);
    const scope = { owner: 'acme', repo: 'web', prNumber: 42 };
    const route = { branchName: 'feature', llm: 'claude-opus-5-5' };

    function report(id: number) {
        const body = core.buildCiFailureFollowupComment({ ...scope, evidence: { kind: 'status', state: 'failure',
            sha: expectedHead, source: 'status:lint', name: 'lint', url: '', fallbackExcerpt: 'test failure' } }, undefined);
        const live = { ...addComment(id, BOT, body), user: { id: 9, login: BOT, type: 'Bot' },
            issue_url: 'https://api.github.com/repos/acme/web/issues/42' };
        const automaticCiReport = core.classifyAutomaticCiReport(scope, live, {
            eventType: 'issue_comment', hasExplicitCommand: false, hasExplicitModel: false,
        }, new Set([BOT]));
        assert.ok(automaticCiReport);
        return { live, queued: { id, author: BOT, type: 'issue', body, automaticCiReport } };
    }

    async function sealedFixture(t: TestContext, role: 'primary' | 'fallback') {
        bindDurableHandoff = true;
        const job = Object.assign(originalJob(), { timestamp: Date.now() });
        const primaryJobId = job.id;
        const fallbackJobId = 'fixture-fallback';
        if (role === 'fallback') job.id = fallbackJobId;
        job.opts.attempts = 3;
        job.data.automaticCiCooldown = { role, generation: 'fixture', primaryJobId, fallbackJobId, expectedHeadSha: expectedHead, route };
        const reports = [report(101), report(102)];
        job.data.comments = role === 'primary' ? [reports[0].queued] : [];
        await setPersistedConfig(db, 'pr_label', 'AI');
        t.after(async () => { await setPersistedConfig(db, 'pr_label', 'propr'); });
        redisValues.set('lock:pr:acme:web:42', 'lease-token');
        let settled = false;
        let closed = false;
        let closedExpiresAt = job.timestamp + core.MAX_AUTOMATIC_CI_COOLDOWN_MS + core.AUTOMATIC_CI_WAKE_SLACK_MS;
        const markClosed = (expiresAt = closedExpiresAt) => { closed = true; closedExpiresAt = expiresAt; };
        t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'claim', async () => ({ status: settled ? 'terminal' : closed ? 'closed' : 'sealed', executionJobId: job.id }));
        t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'readHandoff', async () => {
            if (settled) return { status: 'terminal' };
            if (closed) return { status: 'closed', expiresAt: closedExpiresAt };
            return { status: 'sealed', comments: reports.slice(role === 'primary' ? 1 : 0).map(({ queued }) => ({
                id: queued.id, revision: queued.automaticCiReport.updatedAt, payload: JSON.stringify({ evidence: queued.automaticCiReport, headSha: expectedHead }),
            })) };
        });
        const settle = t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'settleHandoff', async () => {
            handoffEvents.push('settle-spool');
            settled = true;
            return { status: 'terminal' } as const;
        });
        const originalRequest = octokit.request;
        t.mock.method(octokit, 'request', async (endpoint: string, params: Record<string, unknown>) => {
            if (endpoint === 'GET /repos/{owner}/{repo}/issues/comments/{comment_id}') return { data: reports.find(entry => entry.live.id === params.comment_id)!.live };
            if (endpoint !== 'GET /repos/{owner}/{repo}/pulls/{pull_number}') return originalRequest(endpoint, params);
            return { data: { id: 8, number: 42, state: 'open', title: 'CI fixture', body: 'Synthetic PR', user: { login: 'integry' }, labels: github.pr.labels,
                base: { ref: 'main', sha: 'b'.repeat(40), repo: { id: 5, full_name: 'acme/web' } },
                head: { ref: 'feature', sha: expectedHead, repo: { id: 5, full_name: 'acme/web' } } } };
        });
        return { job, settle, markClosed };
    }

    for (const role of ['primary', 'fallback'] as const) {
        test(`sealed ${role}: second quota reset beyond the original collector horizon is terminal`, async t => {
            const { job, settle, markClosed } = await sealedFixture(t, role);
            const { DelayedError } = await import('bullmq');
            const horizon = Date.now() + core.MAX_AUTOMATIC_CI_COOLDOWN_MS;
            const defer = t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'deferExecution', async (...[, lease, when]: Parameters<InstanceType<typeof core.AutomaticCiCooldownSpool>['deferExecution']>) => {
                assert.equal(lease.jobId, job.id);
                if (when > horizon) { markClosed(); return { status: 'closed' }; }
                return { status: 'deferred' };
            });
            agentOutcomes = ['usage_limit', 'usage_limit'];
            resetTimestamp = Math.floor(Date.now() / 1000) + 60;
            await assert.rejects(run(job), DelayedError);
            assert.equal(job.state, 'delayed');
            assert.equal(job.attemptsMade, 0);
            assert.equal(settle.mock.callCount(), 0);
            assert.deepEqual(handoffEvents, ['scheduling', 'scheduled', 'settle:processing', 'retire']);
            assert.equal(github.writes.filter(write => write.method === 'PATCH').length, 0);
            assert.equal(queued.size, 0, 'same-ID delay has no successor');
            assert.equal(agentRuns.length, 1);

            resetTimestamp = Math.ceil(horizon / 1000) + 60;
            handoffEvents = [];
            const result = await run(job);
            assert.deepEqual(result, { status: 'failed', reason: 'automatic_ci_retry_expired', pullRequestNumber: 42 });
            assert.equal(defer.mock.callCount(), 2);
            assert.equal(settle.mock.callCount(), 1);
            assert.deepEqual(handoffEvents, ['settle-spool', 'settle:failed', 'retire']);
            const { finalizeCompletedPRCommentTask } = await import('../src/jobs/prCommentTaskFinalizer.js');
            assert.equal((await finalizeCompletedPRCommentTask(job.id, result, stateManager)).outcome, 'already_terminal');
            const terminal = await stateManager.getTaskState(job.id);
            assert.equal(terminal?.state, TaskStates.FAILED);
            assert.match(terminal?.lastError?.message ?? '', /original collector window; no additional run was scheduled/);
            const failures = terminal?.history.filter(entry => entry.state === TaskStates.FAILED) ?? [];
            assert.equal(failures.length, 1);
            assert.equal(failures[0].metadata?.automaticRetry, undefined, 'terminal failure is not retry authority');
            const diagnostics = github.writes.filter(write => write.method === 'PATCH');
            assert.equal(diagnostics.length, 1);
            assert.match(diagnostics[0].body, /original collector window; no additional run was scheduled/);
            assert.ok(diagnostics[0].body.includes(`phase=failed trigger-comment-ids=${role === 'primary' ? '102,101' : '101,102'} -->`));
            assert.equal(queued.size, 0);
            assert.equal(agentRuns.length, 2);
            assert.equal(completions().length, 0);
            assert.equal(job.state, 'completed', 'the failed task is a normal terminal queue result, not a thrown retry');

            const writes = github.writes.length;
            // Even if BullMQ redelivers after an acknowledgement/cleanup failure,
            // the expired task cannot enter automatic failure retry authorization.
            job.attemptsMade = 1;
            assert.equal((await run(job)).status, 'skipped');
            assert.equal((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
            assert.equal(agentRuns.length, 2);
            assert.equal(github.writes.length, writes);
            assert.equal(queued.size, 0);
        });
    }

    test('sealed collector infrastructure failure is not a terminal cooldown refusal', async t => {
        const { job, settle } = await sealedFixture(t, 'primary');
        const failure = new Error('fixture: collector storage unavailable');
        t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'deferExecution', async () => { throw failure; });
        agentOutcomes = ['usage_limit'];
        await assert.rejects(run(job), failure);
        assert.equal(agentRuns.length, 1);
        assert.equal(settle.mock.callCount(), 0);
        assert.deepEqual(handoffEvents, ['retire']);
        assert.notEqual((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
        assert.equal(github.writes.filter(write => write.method === 'PATCH').length, 0);
        assert.equal(queued.size, 0);
    });

    test('Stop while the sealed collector refuses the cooldown wins over expiry', async t => {
        const { job, settle } = await sealedFixture(t, 'primary');
        t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'deferExecution', async () => {
            await stateManager.markTaskCancelled(job.id, 'system', { reason: 'Fixture Stop', terminalReason: 'cancelled_by_user' });
            return { status: 'closed' };
        });
        agentOutcomes = ['usage_limit'];
        assert.deepEqual(await run(job), { status: 'cancelled', reason: 'cancelled_by_user' });
        assert.equal((await stateManager.getTaskState(job.id))?.state, TaskStates.CANCELLED);
        assert.equal(settle.mock.callCount(), 1);
        assert.deepEqual(handoffEvents, ['settle-spool', 'settle:cancelled', 'retire']);
        assert.equal(github.writes.filter(write => write.method === 'PATCH').length, 1);
        assert.match(github.writes.find(write => write.method === 'PATCH')!.body, /Execution Cancelled/);
        assert.equal(queued.size, 0);
    });

    test('Stop that wins the terminal task CAS cannot be replaced by an expiry notice', async t => {
        const { job, settle } = await sealedFixture(t, 'primary');
        t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'deferExecution', async () => ({ status: 'closed' }));
        const update = stateManager.updateTaskStateIfCurrent.bind(stateManager);
        t.mock.method(stateManager, 'updateTaskStateIfCurrent', async (...args: Parameters<typeof update>) => {
            if (args[0] === job.id && args[2] === TaskStates.FAILED) {
                await stateManager.markTaskCancelled(job.id, 'system', { reason: 'Fixture Stop', terminalReason: 'cancelled_by_user' });
            }
            return update(...args);
        });
        agentOutcomes = ['usage_limit'];
        assert.deepEqual(await run(job), { status: 'cancelled', reason: 'cancelled_by_user' });
        assert.equal((await stateManager.getTaskState(job.id))?.state, TaskStates.CANCELLED);
        assert.equal(settle.mock.callCount(), 1);
        assert.deepEqual(handoffEvents, ['settle-spool', 'settle:cancelled', 'retire']);
        assert.equal(github.writes.filter(write => write.method === 'PATCH').length, 1);
        assert.match(github.writes.find(write => write.method === 'PATCH')!.body, /Execution Cancelled/);
        assert.equal(queued.size, 0);
    });

    async function assertRelinquished(result: Awaited<ReturnType<typeof run>>, job: QueueJob, deliveredDiagnostics = 0) {
        assert.deepEqual(result, { status: 'skipped', reason: 'followup_handoff_ownership_lost' });
        const { finalizeCompletedPRCommentTask } = await import('../src/jobs/prCommentTaskFinalizer.js');
        const before = await stateManager.getTaskState(job.id);
        assert.equal((await finalizeCompletedPRCommentTask(job.id, result, stateManager)).outcome, 'owned_by_followup_handoff');
        assert.deepEqual(await stateManager.getTaskState(job.id), before);
        assert.equal(lostWriterCleanup.at(-1), true);
        assert.equal(github.writes.filter(write => write.method === 'PATCH').length, deliveredDiagnostics);
        assert.equal(queued.size, 0);
        assert.ok(!handoffEvents.some(event => event.startsWith('settle:')));
    }

    test('lease lost during the asynchronous error-handler task read cannot write FAILED or a diagnostic', async t => {
        const { job, settle } = await sealedFixture(t, 'primary');
        let closed = false;
        t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'deferExecution', async () => { closed = true; return { status: 'closed' }; });
        const read = stateManager.getTaskState.bind(stateManager);
        t.mock.method(stateManager, 'getTaskState', async (id: string) => {
            const current = await read(id);
            if (closed) redisValues.delete('lock:pr:acme:web:42');
            return current;
        });
        agentOutcomes = ['usage_limit'];
        await assertRelinquished(await run(job), job);
        assert.notEqual((await read(job.id))?.state, TaskStates.FAILED);
        assert.equal(settle.mock.callCount(), 0);
    });

    test('the Redis terminal CAS itself rejects a PR lease lost after the last ownership read', async t => {
        const { job, settle } = await sealedFixture(t, 'primary');
        t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'deferExecution', async () => ({ status: 'closed' }));
        beforeLeaseFencedCas = () => { redisValues.delete('lock:pr:acme:web:42'); };
        agentOutcomes = ['usage_limit'];
        await assertRelinquished(await run(job), job);
        assert.notEqual((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
        assert.equal(settle.mock.callCount(), 0);
    });

    test('a same-task successor handoff changed during the error-handler task read owns subsequent settlement', async t => {
        const { job, settle } = await sealedFixture(t, 'primary');
        let closed = false;
        t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'deferExecution', async () => { closed = true; return { status: 'closed' }; });
        const read = stateManager.getTaskState.bind(stateManager);
        t.mock.method(stateManager, 'getTaskState', async (id: string) => {
            const current = await read(id);
            if (closed) {
                closed = false;
                await db('pr_followup_handoffs').where({ task_id: job.id }).update({ incarnation: 'fixture-successor', lock_token: 'fixture-successor-token' });
            }
            return current;
        });
        agentOutcomes = ['usage_limit'];
        await assertRelinquished(await run(job), job);
        assert.notEqual((await read(job.id))?.state, TaskStates.FAILED);
        assert.equal(settle.mock.callCount(), 0);
        const successor = await loadFollowupHandoff({}, { repository: 'acme/web', pull_request: 42 });
        assert.equal(successor?.incarnation, 'fixture-successor');
        assert.equal(successor?.status, 'active');
        assert.equal(successor?.status_reason, null);
    });

    test('a legitimately recorded terminal CAS does not authorize a diagnostic after subsequent PR lease loss', async t => {
        const { job, settle } = await sealedFixture(t, 'primary');
        t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'deferExecution', async () => ({ status: 'closed' }));
        const update = stateManager.updateTaskStateIfCurrent.bind(stateManager);
        t.mock.method(stateManager, 'updateTaskStateIfCurrent', async (...args: Parameters<typeof update>) => {
            const updated = await update(...args);
            if (args[0] === job.id && args[2] === TaskStates.FAILED && updated) redisValues.delete('lock:pr:acme:web:42');
            return updated;
        });
        agentOutcomes = ['usage_limit'];
        await assertRelinquished(await run(job), job);
        assert.equal((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
        assert.equal(settle.mock.callCount(), 0);
    });

    test('ownership lost during diagnostic delivery cannot settle the collector or the handoff afterward', async t => {
        const { job, settle } = await sealedFixture(t, 'primary');
        t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'deferExecution', async () => ({ status: 'closed' }));
        const request = octokit.request;
        t.mock.method(octokit, 'request', async (...args: Parameters<typeof request>) => {
            const response = await request(...args);
            if (args[0] === 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}') redisValues.delete('lock:pr:acme:web:42');
            return response;
        });
        agentOutcomes = ['usage_limit'];
        await assertRelinquished(await run(job), job, 1);
        assert.equal((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
        assert.equal(settle.mock.callCount(), 0);
    });

    test('a competing FAILED state that wins after the error-handler read keeps its own diagnostic', async t => {
        const { job, settle, markClosed } = await sealedFixture(t, 'primary');
        let closed = false;
        t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'deferExecution', async () => { closed = true; markClosed(); return { status: 'closed' }; });
        const read = stateManager.getTaskState.bind(stateManager);
        t.mock.method(stateManager, 'getTaskState', async (id: string) => {
            const previous = await read(id);
            if (closed) {
                closed = false;
                await stateManager.updateTaskState(job.id, TaskStates.FAILED, { reason: 'Fixture independent terminal result', error: { message: 'Fixture previous diagnostic' } });
            }
            return previous;
        });
        agentOutcomes = ['usage_limit'];
        assert.deepEqual(await run(job), { status: 'failed', reason: 'automatic_ci_retry_expired', pullRequestNumber: 42 });
        const terminal = await read(job.id);
        assert.equal(terminal?.state, TaskStates.FAILED);
        assert.equal(terminal?.lastError?.message, 'Fixture previous diagnostic');
        assert.equal(terminal?.history.filter(entry => entry.state === TaskStates.FAILED).length, 1);
        assert.equal(github.writes.filter(write => write.method === 'PATCH').length, 0, 'expiry did not author the existing failure');
        assert.equal(settle.mock.callCount(), 1);
        assert.deepEqual(handoffEvents, ['settle-spool', 'settle:failed', 'retire']);
        assert.equal(agentRuns.length, 1);
        assert.equal(queued.size, 0);
    });

    test('a competing FAILED state that invalidates the exact terminal CAS cannot authorize another diagnostic', async t => {
        const { job, settle, markClosed } = await sealedFixture(t, 'primary');
        t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'deferExecution', async () => { markClosed(); return { status: 'closed' }; });
        const update = stateManager.updateTaskStateIfCurrent.bind(stateManager);
        let raced = false;
        t.mock.method(stateManager, 'updateTaskStateIfCurrent', async (...args: Parameters<typeof update>) => {
            if (!raced && args[0] === job.id && args[2] === TaskStates.FAILED) {
                raced = true;
                await stateManager.updateTaskState(job.id, TaskStates.FAILED, { reason: 'Fixture independent terminal result', error: { message: 'Fixture previous diagnostic' } });
            }
            return update(...args);
        });
        agentOutcomes = ['usage_limit'];
        assert.deepEqual(await run(job), { status: 'failed', reason: 'automatic_ci_retry_expired', pullRequestNumber: 42 });
        assert.equal(raced, true);
        const terminal = await stateManager.getTaskState(job.id);
        assert.equal(terminal?.state, TaskStates.FAILED);
        assert.equal(terminal?.lastError?.message, 'Fixture previous diagnostic');
        assert.equal(terminal?.history.filter(entry => entry.state === TaskStates.FAILED).length, 1);
        assert.equal(github.writes.filter(write => write.method === 'PATCH').length, 0);
        assert.equal(settle.mock.callCount(), 1);
        assert.deepEqual(handoffEvents, ['settle-spool', 'settle:failed', 'retire']);
        assert.equal(agentRuns.length, 1);
        assert.equal(queued.size, 0);
    });

    test('a lost processing lease after a closed refusal cannot publish a terminal diagnostic', async t => {
        const { job, settle } = await sealedFixture(t, 'primary');
        t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'deferExecution', async () => {
            redisValues.delete('lock:pr:acme:web:42');
            return { status: 'closed' };
        });
        agentOutcomes = ['usage_limit'];
        await assertRelinquished(await run(job), job);
        assert.equal(agentRuns.length, 1);
        assert.notEqual((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
        assert.equal(settle.mock.callCount(), 0);
        assert.equal(github.writes.filter(write => write.method === 'PATCH').length, 0);
        assert.equal(queued.size, 0);
    });

    for (const role of ['primary', 'fallback'] as const) {
        test(`sealed ${role}: crash or uncertain Redis CAS before FAILED cannot revive a durable closed collector`, async t => {
            const { job, settle, markClosed } = await sealedFixture(t, role);
            t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'deferExecution', async () => { markClosed(); return { status: 'closed' }; });
            beforeLeaseFencedCas = () => { throw new Error('fixture: terminal CAS unavailable'); };
            agentOutcomes = ['usage_limit'];
            const { DelayedError } = await import('bullmq');
            await assert.rejects(run(job), DelayedError);
            assert.equal(job.state, 'delayed');
            assert.equal(job.attemptsMade, 0);
            assert.notEqual((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
            assert.equal(settle.mock.callCount(), 0);
            assert.equal(agentRuns.length, 1);
            assert.equal(lostWriterCleanup.at(-1), false);
            assert.equal(github.writes.filter(write => write.method === 'PATCH').length, 0);
            assert.equal(queued.size, 0);
            beforeLeaseFencedCas = undefined;
            // Lost delivery acknowledgement: the same job redelivers, but an
            // unbound prior handoff is not ours to overwrite. No new run or
            // terminal mutation while recovery owns that incarnation.
            job.attemptsMade = 1;
            await assertRelinquished(await run(job), job);
            assert.equal(agentRuns.length, 1);
            assert.notEqual((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
            // The predecessor recovery has now settled its own record. The
            // same exact sealed delivery may diagnose the durable refusal,
            // without rebuilding a prompt or starting a replacement agent.
            await db('pr_followup_handoffs').where({ task_id: job.id }).delete();
            handoffEvents = [];
            assert.deepEqual(await run(job), { status: 'failed', reason: 'automatic_ci_retry_expired', pullRequestNumber: 42 });
            assert.equal((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
            assert.equal(agentRuns.length, 1);
            assert.equal(settle.mock.callCount(), 1);
            assert.equal(queued.size, 0);
            assert.equal(github.writes.filter(write => write.method === 'PATCH').length, 0);
        });
    }

    test('a lost CLOSED Lua reply is still an infrastructure error, but its durable marker prevents model re-entry', async t => {
        const { job, settle, markClosed } = await sealedFixture(t, 'primary');
        const failure = new Error('fixture: closed collector acknowledgement lost');
        t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'deferExecution', async () => { markClosed(); throw failure; });
        agentOutcomes = ['usage_limit'];
        await assert.rejects(run(job), failure);
        assert.notEqual((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
        assert.equal(settle.mock.callCount(), 0);
        assert.equal(github.writes.filter(write => write.method === 'PATCH').length, 0);
        job.attemptsMade = 1;
        await assertRelinquished(await run(job), job);
        assert.equal(agentRuns.length, 1);
        assert.equal(settle.mock.callCount(), 0);
    });

    test('a closed redelivery with no retained handoff retries a transient diagnostic CAS and never launches an agent', async t => {
        const { job, settle, markClosed } = await sealedFixture(t, 'primary');
        markClosed();
        beforeLeaseFencedCas = () => { throw new Error('fixture: terminal CAS temporarily unavailable'); };
        const { DelayedError } = await import('bullmq');
        await assert.rejects(run(job), DelayedError);
        assert.equal(job.state, 'delayed');
        assert.equal(job.attemptsMade, 0);
        assert.notEqual((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
        assert.equal(settle.mock.callCount(), 0);
        assert.equal(agentRuns.length, 0);
        assert.equal(github.writes.length, 0);
        assert.equal(queued.size, 0);
        beforeLeaseFencedCas = undefined;
        assert.deepEqual(await run(job), { status: 'failed', reason: 'automatic_ci_retry_expired', pullRequestNumber: 42 });
        assert.equal((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
        assert.equal(settle.mock.callCount(), 1);
        assert.equal(agentRuns.length, 0);
        assert.equal(github.writes.length, 0);
        assert.equal(queued.size, 0);
    });

    test('a definitively rejected closed diagnostic move retries once under the original active queue lock', async t => {
        const { job, settle, markClosed } = await sealedFixture(t, 'primary');
        markClosed();
        beforeLeaseFencedCas = () => { throw new Error('fixture: terminal CAS temporarily unavailable'); };
        const token = job.token!;
        const key = `${job.queueQualifiedName}:${job.id}:lock`;
        redisValues.set(key, token);
        const originalMove = job.moveToDelayed.bind(job);
        let moves = 0;
        const move = t.mock.method(job, 'moveToDelayed', async (when: number, lock: string) => {
            assert.equal(lock, token);
            assert.equal(redisValues.get(key), token);
            assert.equal(job.state, 'active');
            if (++moves === 1) throw new Error('fixture: delay rejected before acceptance');
            await originalMove(when, lock);
            redisValues.delete(key);
        });
        const { DelayedError } = await import('bullmq');
        await assert.rejects(run(job), DelayedError);
        assert.equal(move.mock.callCount(), 2);
        assert.equal(job.state, 'delayed');
        assert.equal(job.attemptsMade, 0);
        assert.notEqual((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
        assert.equal(settle.mock.callCount(), 0);
        assert.equal(agentRuns.length, 0);
        assert.equal(github.writes.length, 0);
        assert.equal(queued.size, 0);
        beforeLeaseFencedCas = undefined;
        assert.deepEqual(await run(job), { status: 'failed', reason: 'automatic_ci_retry_expired', pullRequestNumber: 42 });
        const terminal = await stateManager.getTaskState(job.id);
        assert.equal(terminal?.state, TaskStates.FAILED);
        assert.equal(terminal?.history.filter(entry => entry.state === TaskStates.FAILED).length, 1);
        assert.equal(settle.mock.callCount(), 1);
        assert.equal(move.mock.callCount(), 2);
        assert.equal(agentRuns.length, 0);
        assert.equal(github.writes.length, 0);
        assert.equal(queued.size, 0);
    });

    test('a closed diagnostic move accepted before its lost acknowledgement is not repeated', async t => {
        const { job, settle, markClosed } = await sealedFixture(t, 'primary');
        markClosed();
        beforeLeaseFencedCas = () => { throw new Error('fixture: terminal CAS temporarily unavailable'); };
        const key = `${job.queueQualifiedName}:${job.id}:lock`;
        redisValues.set(key, job.token!);
        const originalMove = job.moveToDelayed.bind(job);
        const move = t.mock.method(job, 'moveToDelayed', async (when: number, lock: string) => {
            await originalMove(when, lock);
            redisValues.delete(key);
            throw new Error('fixture: accepted delay acknowledgement lost');
        });
        // Do not simulate completion after the move already removed the
        // delivery lock. The real queue's completion CAS cannot own it.
        await assertRelinquished(await processPullRequestCommentJob(job as never), job);
        assert.equal(job.state, 'delayed');
        assert.equal(redisValues.has(key), false);
        assert.equal(move.mock.callCount(), 1);
        assert.equal(settle.mock.callCount(), 0);
        assert.equal(agentRuns.length, 0);
        assert.equal(github.writes.length, 0);
        assert.equal(queued.size, 0);
        beforeLeaseFencedCas = undefined;
        assert.deepEqual(await run(job), { status: 'failed', reason: 'automatic_ci_retry_expired', pullRequestNumber: 42 });
        assert.equal((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
        assert.equal(move.mock.callCount(), 1);
        assert.equal(settle.mock.callCount(), 1);
        assert.equal(agentRuns.length, 0);
    });

    for (const proof of ['missing-lock', 'changed-lock', 'unreadable-lock', 'inactive-state', 'unknown-state', 'changed-job-token', 'lost-pr-lease', 'expired-marker', 'terminal-task', 'second-rejected'] as const) {
        test(`a closed diagnostic move with ${proof} cannot extend or transfer the delivery`, async t => {
            const { job, settle, markClosed } = await sealedFixture(t, 'primary');
            markClosed();
            beforeLeaseFencedCas = () => { throw new Error('fixture: terminal CAS temporarily unavailable'); };
            const token = job.token!;
            const key = `${job.queueQualifiedName}:${job.id}:lock`;
            redisValues.set(key, token);
            const readQueueLock = queueRedis.get.bind(queueRedis);
            let moves = 0;
            const move = t.mock.method(job, 'moveToDelayed', async (_when: number, lock: string) => {
                assert.equal(lock, token);
                if (++moves === 1) {
                    switch (proof) {
                        case 'missing-lock': redisValues.delete(key); break;
                        case 'changed-lock': redisValues.set(key, 'fixture-other-delivery'); break;
                        case 'changed-job-token': job.token = 'fixture-other-delivery'; break;
                        case 'unreadable-lock': t.mock.method(queueRedis, 'get', async (name: string) => {
                            if (name === key) throw new Error('fixture: queue lock unavailable');
                            return readQueueLock(name);
                        }); break;
                        case 'inactive-state': job.state = 'delayed'; break;
                        case 'unknown-state': t.mock.method(job, 'getState', async () => 'unknown'); break;
                        case 'lost-pr-lease': t.mock.method(queueRedis, 'get', async (name: string) => {
                            if (name === key) redisValues.delete('lock:pr:acme:web:42');
                            return readQueueLock(name);
                        }); break;
                        case 'expired-marker': markClosed(Date.now() + 30_000); break;
                        case 'terminal-task': await stateManager.markTaskCancelled(job.id, 'system', { reason: 'Fixture Stop', terminalReason: 'cancelled_by_user' }); break;
                        case 'second-rejected': break;
                    }
                }
                throw new Error('fixture: delay acknowledgement unavailable');
            });
            await assertRelinquished(await run(job), job);
            assert.equal(move.mock.callCount(), proof === 'second-rejected' ? 2 : 1);
            assert.equal((await stateManager.getTaskState(job.id))?.state === TaskStates.CANCELLED, proof === 'terminal-task');
            assert.notEqual((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
            assert.equal(settle.mock.callCount(), 0);
            assert.equal(agentRuns.length, 0);
            assert.equal(github.writes.length, 0);
            assert.equal(queued.size, 0);
        });
    }

    test('a Stop during closed diagnostic retry proof cannot be scheduled over', async t => {
        const { job, settle, markClosed } = await sealedFixture(t, 'primary');
        const expiresAt = Date.now() + 120_000;
        markClosed(expiresAt);
        beforeLeaseFencedCas = () => { throw new Error('fixture: terminal CAS temporarily unavailable'); };
        t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'readHandoff', async () => {
            await stateManager.markTaskCancelled(job.id, 'system', { reason: 'Fixture Stop', terminalReason: 'cancelled_by_user' });
            return { status: 'closed', expiresAt } as const;
        });
        await assertRelinquished(await run(job), job);
        assert.equal((await stateManager.getTaskState(job.id))?.state, TaskStates.CANCELLED);
        assert.equal(job.state, 'completed', 'the stopped delivery was not delayed');
        assert.equal(settle.mock.callCount(), 0);
        assert.equal(agentRuns.length, 0);
        assert.equal(github.writes.length, 0);
        assert.equal(queued.size, 0);
    });

    test('diagnostic reconciliation uses the same queue identity and stops at the actual durable collector deadline', async t => {
        const { job, settle, markClosed } = await sealedFixture(t, 'primary');
        let now = Date.now();
        const expiresAt = now + 125_000;
        markClosed(expiresAt);
        t.mock.method(Date, 'now', () => now);
        beforeLeaseFencedCas = () => { throw new Error('fixture: terminal CAS temporarily unavailable'); };
        const { DelayedError } = await import('bullmq');
        for (let attempt = 0; attempt < 2; attempt++) {
            await assert.rejects(run(job), DelayedError);
            assert.equal(job.state, 'delayed');
            assert.equal(job.delay, now + 60_000);
            assert.ok(job.delay < expiresAt);
            assert.equal(job.attemptsMade, 0);
            assert.equal(agentRuns.length, 0);
            assert.equal(queued.size, 0);
            now += 60_000;
        }
        await assertRelinquished(await run(job), job);
        assert.notEqual((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
        assert.equal(settle.mock.callCount(), 0);
        assert.equal(agentRuns.length, 0);
        assert.equal(github.writes.length, 0);
        assert.equal(queued.size, 0);
    });

    test('a terminal Redis CAS whose acknowledgement is lost cannot relaunch on durable closed redelivery', async t => {
        const { job, settle, markClosed } = await sealedFixture(t, 'primary');
        t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'deferExecution', async () => { markClosed(); return { status: 'closed' }; });
        afterLeaseFencedCas = () => { throw new Error('fixture: terminal CAS acknowledgement lost'); };
        agentOutcomes = ['usage_limit'];
        await assertRelinquished(await run(job), job);
        const terminal = await stateManager.getTaskState(job.id);
        assert.equal(terminal?.state, TaskStates.FAILED);
        assert.equal(terminal?.history.filter(entry => entry.state === TaskStates.FAILED).length, 1);
        assert.equal(settle.mock.callCount(), 0);
        afterLeaseFencedCas = undefined;
        job.attemptsMade = 1;
        assert.equal((await run(job)).status, 'skipped');
        assert.deepEqual(await stateManager.getTaskState(job.id), terminal);
        assert.equal(agentRuns.length, 1);
        assert.equal(github.writes.filter(write => write.method === 'PATCH').length, 0);
        assert.equal(queued.size, 0);
    });

    test('unconfirmed spool settlement cannot relaunch a task already terminally diagnosed', async t => {
        const { job, settle } = await sealedFixture(t, 'primary');
        t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'deferExecution', async () => ({ status: 'closed' }));
        settle.mock.mockImplementation(async () => ({ status: 'missing' } as const));
        agentOutcomes = ['usage_limit'];
        await assertRelinquished(await run(job), job, 1);
        assert.equal((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
        assert.equal(github.writes.filter(write => write.method === 'PATCH').length, 1);
        assert.equal(queued.size, 0);
        job.attemptsMade = 1;
        assert.equal((await run(job)).status, 'skipped');
        assert.equal((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
        assert.equal(agentRuns.length, 1);
        assert.equal(github.writes.filter(write => write.method === 'PATCH').length, 1);
        assert.equal(queued.size, 0);
    });

    for (const scenario of ['obsolete', 'unverified', 'expired', 'moves-after-verification'] as const) {
        test(`missing collector: ${scenario}`, async t => {
            const job = Object.assign(originalJob(), { timestamp: scenario === 'expired' ? 1 : Date.now() });
            job.data.automaticCiCooldown = { role: 'primary', generation: 'fixture', primaryJobId: job.id,
                fallbackJobId: 'fixture-fallback', expectedHeadSha: expectedHead, route };
            const reports = [report(101), report(102)];
            job.data.comments = reports.map(entry => entry.queued);
            redisValues.set('lock:pr:acme:web:42', 'lease-token');
            const claim = t.mock.method(core.AutomaticCiCooldownSpool.prototype, 'claim', async () => ({ status: 'missing' }));
            const request = octokit.request;
            let evidenceReads = 0, validationReads = 0;
            t.mock.method(octokit, 'request', async (endpoint: string, params: Record<string, unknown>) => {
                if (endpoint === 'GET /repos/{owner}/{repo}/issues/comments/{comment_id}') {
                    return { data: reports.find(entry => entry.live.id === params.comment_id)!.live };
                }
                if (endpoint !== 'GET /repos/{owner}/{repo}/pulls/{pull_number}') return request(endpoint, params);
                if (params.mediaType) validationReads++;
                else evidenceReads++;
                if (scenario === 'unverified') throw new Error('fixture: GitHub unavailable');
                const sha = scenario === 'moves-after-verification' && !params.mediaType ? expectedHead : 'c'.repeat(40);
                return { data: { id: 8, number: 42, state: 'open', labels: github.pr.labels,
                    base: { ref: 'main', sha: 'b'.repeat(40), repo: { id: 5, full_name: 'acme/web' } },
                    head: { ref: 'feature', sha, repo: { id: 5 } } } };
            });

            if (scenario === 'unverified') {
                const { DelayedError } = await import('bullmq');
                await assert.rejects(run(job), DelayedError);
                assert.equal(job.state, 'delayed');
                assert.notEqual((await stateManager.getTaskState(job.id))?.state, TaskStates.FAILED);
            } else {
                const result = await run(job);
                const expired = scenario === 'expired';
                // Current inputs advance to the ordinary validation guard pinned to their original head.
                const reason = { expired: 'automatic_ci_receipts_unavailable', obsolete: 'automatic_ci_reports_obsolete',
                    'moves-after-verification': 'all_comments_deleted' }[scenario];
                assert.deepEqual(result, { status: expired ? 'failed' : 'skipped', pullRequestNumber: 42, reason });
                const { finalizeCompletedPRCommentTask } = await import('../src/jobs/prCommentTaskFinalizer.js');
                await finalizeCompletedPRCommentTask(job.id, result, stateManager);
                const task = await stateManager.getTaskState(job.id);
                assert.equal(task?.state, expired ? TaskStates.FAILED : TaskStates.COMPLETED);
                assert.equal(task?.history.some(entry => entry.state === TaskStates.FAILED), expired);
            }
            assert.equal(claim.mock.callCount(), 1);
            assert.equal(evidenceReads, { expired: 0, obsolete: 1, unverified: 1, 'moves-after-verification': 3 }[scenario]);
            assert.equal(validationReads, scenario === 'moves-after-verification' ? 1 : 0);
            assert.equal(queued.size, 0);
            assert.equal(agentRuns.length, 0);
            assert.equal(github.writes.length, 0);
        });
    }
});
