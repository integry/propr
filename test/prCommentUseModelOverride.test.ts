import assert from 'node:assert/strict';
import { after, beforeEach, describe, mock, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setPersistedConfig } from './fixtures/persistedConfig.js';

/**
 * Issue #4147: `/use <model>` on a pull request labelled with another model ran
 * the follow-up on the label's model. The job re-read the model label and let
 * it beat the model the comment asked for.
 *
 * These tests run the real processor (processPullRequestCommentJob) with the
 * real pending-comment command context, validation and model selection,
 * against the real WorkerStateManager and a migrated SQLite database. GitHub,
 * Redis, the queue and the worktree are in memory. The agent launch is real
 * too: resolveAndExecuteAgent resolves the model label through the agent
 * registry (three configured agents: Claude, Codex and Antigravity) and calls
 * the chosen agent's executeTask, which is the only stubbed part. Each stub
 * records the model it received, so the tests observe which agent production
 * routing actually launched.
 */

const root = await mkdtemp(path.join(tmpdir(), 'pr-comment-use-model-'));
process.env.DATA_DIR = root;
process.env.DB_FILENAME = path.join(root, 'core.sqlite');
process.env.NODE_ENV = 'test';
delete process.env.CONFIG_REPO;

const BOT = 'propr-dev[bot]';

const redisValues = new Map<string, string>();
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
        eval: async (_script: string, _keys: number, key: string, expected: string, _ttl: string, next: string) => {
            if (redisValues.get(key) !== expected) return 0;
            redisValues.set(key, next);
            return 1;
        },
        // The PR's pending-comment list (pendingList below); other lists are empty.
        llen: async (key: string) => key.startsWith('pending-pr-comments:') ? pendingList.length : 0,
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
    token: string | undefined = 'worker-lock';
    opts = { attempts: 1 };
    constructor(public id: string, public name: string, public data: Record<string, unknown>, public state = 'waiting', public delay = 0) {}
    async getState() { return this.state; }
    async updateData(data: Record<string, unknown>) { this.data = data; }
    async moveToDelayed() { this.state = 'delayed'; }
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
await mock.module('../packages/core/src/queue/taskQueue.js', { namedExports: {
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
const stateManager = new WorkerStateManager({ keyPrefix: 'test:pr-comment-use-model:' });

interface GitHubComment { id: number; body: string; user: { login: string; type?: string }; created_at: string; updated_at: string }

/** The pull request and its issue comments as GitHub reports them. */
const github = {
    comments: [] as GitHubComment[],
    nextId: 7_000_000_000,
    pr: { state: 'open', merged: false, labels: [{ name: 'AI' }, { name: 'llm-claude-opus55' }] as Array<{ name: string }> },
    writes: [] as Array<{ method: 'POST' | 'PATCH'; id: number; body: string }>,
};
function addComment(id: number, login: string, body: string): GitHubComment {
    const at = new Date(Date.UTC(2026, 11, 8, 6, 54, 0) + github.comments.length * 1000).toISOString();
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

const core = await import('../packages/core/src/index.ts');
await setPersistedConfig(db, 'primary_processing_labels', ['AI']);
// Require a trigger keyword so plain comments still need a processing label.
await setPersistedConfig(db, 'followup_keywords', ['@propr']);
await core.loadSettingsFromConfig();
await mock.module('@propr/core', { namedExports: {
    ...core,
    getStateManager: () => stateManager,
    getAuthenticatedOctokit: async () => octokit,
    preventWithdrawnJob: async () => null,
    inspectTaskContainerLivenessForTask: async () => ({ liveness: 'not_found', container: null }),
    inspectLegacyDockerContainerLivenessForTask: async () => 'not_found',
    ensureGitRepository: async () => {},
    createLogFiles: async () => {},
    recordLLMMetrics: async () => {},
    loadRepositoryVisualPreviewSettings: async () => ({ enabled: false, types: [] }),
} });

const noOp = async () => {};
/** Each agent launch, recorded by the configured agent whose executeTask ran: its alias and the model it received. */
let launches: Array<{ agent: string; model: string; prompt: string }> = [];

/**
 * The configured agents. Only executeTask is stubbed; the registry lookup, the
 * label resolution (`llm-claude-opus55` → claude-opus-5-5, and so on) and the
 * choice of agent are production code.
 */
function configuredAgent(alias: string, type: string, model: string) {
    return {
        config: { alias, type, enabled: true, defaultModel: model, supportedModels: [model] },
        executeTask: async (options: { model: string; prompt: string }) => {
            launches.push({ agent: alias, model: options.model, prompt: options.prompt });
            return {
                success: true, sessionId: 'session-1', conversationId: 'conversation-1', executionTimeMs: 1,
                modelUsed: options.model, summary: 'Applied the follow-up.', modifiedFiles: ['src/app.ts'], conversationLog: [],
            };
        },
    };
}
const agents = [
    configuredAgent('claude', 'claude', 'claude-opus-5-5'),
    configuredAgent('codex', 'codex', 'gpt-6.2-astra'),
    configuredAgent('antigravity', 'antigravity', 'antigravity-gemini-3.8-flash'),
];
const registry = core.AgentRegistry.getInstance();
mock.method(registry, 'ensureInitialized', async () => undefined);
mock.method(registry, 'getAllAgents', () => agents);
mock.method(registry, 'getAgentByAlias', (alias: string) => agents.find(agent => agent.config.alias === alias));
mock.method(registry, 'getDefaultAgent', () => agents[0]);
/** The launches as agent and model, for assertions. */
const launched = () => launches.map(({ agent, model }) => ({ agent, model }));
const CLAUDE = { agent: 'claude', model: 'claude-opus-5-5' };
const ANTIGRAVITY = { agent: 'antigravity', model: 'antigravity-gemini-3.8-flash' };
const CODEX = { agent: 'codex', model: 'gpt-6.2-astra' };
/** The model each completion receipt reported under Implementation Details. */
let reportedModels: Array<string | null | undefined> = [];
/** The model the agent result carried into the completion receipt. */
let executedModels: Array<string | null | undefined> = [];
/** Comments waiting in the PR's pending list, claimed by the next run. */
let pendingList: Array<Record<string, unknown>> = [];
let restored: Array<Record<string, unknown>> = [];
/** The next hand-back to the pending list fails, as when Redis drops after the claim. */
let failRestore = false;
const worktree = { worktreePath: root, branchName: 'feature' };
const realPending = await import('../src/jobs/prPendingComments.js');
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
        // The real command context and model partition run; only the Redis list is in memory.
        pickUpPendingCommentsWithClaim: async (comments: Array<Record<string, unknown>>) => {
            const pickedUpComments = pendingList.map(comment => structuredClone(comment));
            pendingList = [];
            return { commentsToProcess: [...comments, ...pickedUpComments], pickedUpComments };
        },
        restorePendingComments: async (comments: Array<Record<string, unknown>>) => {
            if (failRestore) { failRestore = false; throw new Error('Redis connection lost'); }
            restored.push(...comments);
            pendingList.unshift(...comments);
        },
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
            async prepare() { return { localRepoPath: root, worktreeInfo: worktree }; }
            async finishCompletion() {}
        },
    },
    prCommentHandoffIntegration: {
        recordExecutionHandoff: noOp, gatePredecessorHandoff: async () => undefined,
        checkpointExecutionHandoffUsageLimitRetry: noOp, settleExecutionHandoffAfterError: noOp,
        retireExecutionHandoffAfterCleanup: noOp, markExecutionHandoffCleanupPending: noOp,
        markExecutionHandoffContainer: noOp, markExecutionHandoffAgentExited: noOp,
        writerOwnedWorktree: () => undefined,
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
        generateSummaryTitle: async () => 'Follow-up',
        // Model resolution, runtime resolution and resolveAndExecuteAgent stay real.
    },
    prCommentPostExecution: {
        handlePostExecution: async ({ llm, state }: { llm: string | null | undefined; state: { claudeResult: { model?: string } } }) => {
            reportedModels.push(llm);
            executedModels.push(state.claudeResult.model);
            return { commitHash: 'c0ffee1234567', partial: false };
        },
    },
};
for (const [name, namedExports] of Object.entries(modules)) {
    const real = name === 'prPendingComments' ? realPending : await import(`../src/jobs/${name}.js`);
    await mock.module(`../src/jobs/${name}.js`, { namedExports: { ...real, ...namedExports } });
}

const { processPullRequestCommentJob } = await import('../src/jobs/processPullRequestCommentJob.js');

after(async () => {
    await stateManager.close();
    await closeConnection();
    await rm(root, { recursive: true, force: true });
});

interface QueuedComment { id: number; body: string; author: string; type: 'issue'; createdAt: string; llmOverride?: string; commandMode?: 'use'; requestedModels?: string[] }

/** A comment on the PR, as the webhook stores it: `/use <model>` adds its model. */
function postComment(body: string, model?: string): QueuedComment {
    const posted = addComment(github.nextId++, 'integry', model ? `/use ${model}\n${body}` : body);
    return {
        id: posted.id, body, author: 'integry', type: 'issue', createdAt: posted.created_at,
        ...(model ? { commandMode: 'use' as const, requestedModels: [model], llmOverride: model } : {}),
    };
}

/** The job the webhook queues for `/use <model>` (enqueueNewCommentJob), or for a plain comment. */
function jobFor(comment: QueuedComment): QueueJob {
    const model = comment.llmOverride;
    return new QueueJob(`pr-comments-batch-acme-web-42-${comment.id}`, 'processPullRequestComment', {
        repoOwner: 'acme', repoName: 'web', pullRequestNumber: 42, correlationId: `correlation-${comment.id}`, branchName: 'feature',
        comments: [comment],
        ...(model ? {
            llm: model, llmOverride: model, commandMode: 'use', requestedModels: [model], commandInstructions: comment.body,
            commandMeta: { mode: 'use', models: [model], instructions: comment.body },
            commandCommentId: comment.id, commandCommentCreatedAt: comment.createdAt, commandCommentType: 'issue',
        } : { llm: 'claude-opus55', commandMode: 'default' }),
    }, 'active');
}

/** The comment IDs each run's starting receipt claimed. */
function startedRequests(): number[][] {
    return github.writes
        .filter(write => write.method === 'POST')
        .map(write => /phase=started trigger-comment-ids=([\d,]+)/.exec(write.body)?.[1])
        .filter((ids): ids is string => ids !== undefined)
        .map(ids => ids.split(',').map(Number));
}

async function run(job: QueueJob) {
    job.state = 'active';
    const result = await processPullRequestCommentJob(job as never);
    job.state = 'completed';
    return result;
}

beforeEach(async () => {
    await db('task_history').delete();
    await db('tasks').delete();
    redisValues.clear();
    queued.clear();
    launches = [];
    reportedModels = [];
    executedModels = [];
    pendingList = [];
    restored = [];
    failRestore = false;
    github.comments = [];
    github.writes = [];
    github.pr = { state: 'open', merged: false, labels: [{ name: 'AI' }, { name: 'llm-claude-opus55' }] };
});

describe('/use on a pull request labelled with another model (#4147)', () => {
    test('the follow-up launches on the /use model and its agent, and reports that model', async () => {
        const request = postComment('Make the header sticky.', 'antigravity-flash38');

        const result = await run(jobFor(request));

        assert.equal(result.status, 'complete');
        assert.deepEqual(launched(), [ANTIGRAVITY],
            'only the Antigravity agent runs, on the /use model; the llm-claude-opus55 label\'s Claude agent is not invoked');
        assert.ok(launches[0].prompt.includes('Make the header sticky.'));
        assert.deepEqual(reportedModels, ['antigravity-flash38'], 'Implementation Details report the /use model');
        assert.deepEqual(executedModels, ['antigravity-gemini-3.8-flash']);
        assert.deepEqual(github.pr.labels.map(label => label.name), ['AI', 'llm-claude-opus55'], '/use leaves the label alone');
    });

    test('a plain follow-up on the same pull request still runs on the label model', async () => {
        const request = postComment('Tighten the spacing.');

        assert.equal((await run(jobFor(request))).status, 'complete');

        assert.deepEqual(launched(), [CLAUDE]);
        assert.deepEqual(reportedModels, ['claude-opus55']);
        assert.deepEqual(executedModels, ['claude-opus-5-5']);
    });

    test('a /use comment batched behind a plain follow-up runs the batch on the /use model', async () => {
        const plain = postComment('Tighten the spacing.');
        const use = postComment('Make the header sticky.', 'antigravity-flash38');
        pendingList = [use as never];

        assert.equal((await run(jobFor(plain))).status, 'complete');

        assert.deepEqual(launched(), [ANTIGRAVITY]);
        assert.deepEqual(startedRequests(), [[plain.id, use.id]]);
        assert.deepEqual(restored, []);
    });

    test('a batch mixing /use models runs each model separately instead of on the label model', async () => {
        const first = postComment('Make the header sticky.', 'antigravity-flash38');
        const plain = postComment('Also keep it under 64px.');
        const second = postComment('Add a test for the header.', 'codex-astra');
        pendingList = [plain, second] as never;

        assert.equal((await run(jobFor(first))).status, 'complete');

        assert.deepEqual(launched(), [ANTIGRAVITY]);
        assert.deepEqual(startedRequests(), [[first.id, plain.id]], 'a plain comment joins the run; the other model\'s request does not');
        assert.deepEqual(restored.map(comment => comment.id), [second.id], 'the other model\'s request goes back to the pending list');

        // The pending-comment follow-up the cleanup queues runs it on its own model.
        const drain = [...queued.values()].find(job => job.name === 'processPullRequestComment');
        assert.ok(drain, 'the cleanup queues a follow-up for the deferred request');
        assert.equal((await run(drain)).status, 'complete');

        assert.deepEqual(launched(), [ANTIGRAVITY, CODEX]);
        assert.deepEqual(startedRequests(), [[first.id, plain.id], [second.id]]);
        assert.deepEqual(reportedModels, ['antigravity-flash38', 'codex-astra']);
        assert.deepEqual(executedModels, ['antigravity-gemini-3.8-flash', 'gpt-6.2-astra']);
    });

    test('a deleted /use comment batched with a plain follow-up no longer chooses the model', async () => {
        const plain = postComment('Tighten the spacing.');
        const use = postComment('Make the header sticky.', 'antigravity-flash38');
        pendingList = [use as never];
        // The /use comment is deleted while its pending entry still waits.
        github.comments = github.comments.filter(comment => comment.id !== use.id);

        assert.equal((await run(jobFor(plain))).status, 'complete');

        assert.deepEqual(launched(), [CLAUDE],
            'the surviving plain follow-up runs on the label model');
        assert.deepEqual(startedRequests(), [[plain.id]]);
        assert.deepEqual(reportedModels, ['claude-opus55']);
    });

    test('a deleted /use comment that queued the job leaves a surviving plain follow-up on the label model', async () => {
        const use = postComment('Make the header sticky.', 'antigravity-flash38');
        const plain = postComment('Tighten the spacing.');
        pendingList = [plain as never];
        github.comments = github.comments.filter(comment => comment.id !== use.id);

        assert.equal((await run(jobFor(use))).status, 'complete');

        assert.deepEqual(launched(), [CLAUDE]);
        assert.deepEqual(startedRequests(), [[plain.id]]);
    });

    test('a failed hand-back keeps the deferred request on the job, and the retry defers it again', async () => {
        const first = postComment('Make the header sticky.', 'antigravity-flash38');
        const plain = postComment('Also keep it under 64px.');
        const second = postComment('Add a test for the header.', 'codex-astra');
        pendingList = [plain, second] as never;
        const job = jobFor(first);
        failRestore = true;

        await assert.rejects(run(job), /Redis connection lost/);

        assert.deepEqual(launches, [], 'the attempt fails before any launch');
        assert.deepEqual(pendingList, [], 'the claim emptied the pending list');
        assert.deepEqual((job.data.claimedPendingComments as Array<{ id: number }>).map(comment => comment.id), [plain.id, second.id],
            'every claimed comment is kept in the job data for the retry');
        assert.deepEqual((job.data.comments as Array<{ id: number }>).map(comment => comment.id), [first.id], 'the job\'s own comments are unchanged');

        // The retry claims the kept comments again and hands the other model's request back.
        assert.equal((await run(job)).status, 'complete');

        assert.equal(job.data.claimedPendingComments, undefined, 'the retry takes the kept comments off the job');
        assert.deepEqual(launched(), [ANTIGRAVITY]);
        assert.deepEqual(startedRequests(), [[first.id, plain.id]]);
        assert.deepEqual(restored.map(comment => comment.id), [second.id]);

        const drain = [...queued.values()].find(queuedJob => queuedJob.name === 'processPullRequestComment');
        assert.ok(drain, 'the cleanup queues a follow-up for the deferred request');
        assert.equal((await run(drain)).status, 'complete');
        assert.deepEqual(launched(), [ANTIGRAVITY, CODEX]);
        assert.deepEqual(startedRequests(), [[first.id, plain.id], [second.id]]);
    });
});
