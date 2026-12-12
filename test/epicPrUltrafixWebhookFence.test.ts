import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';

/**
 * The epic PR's system `/ultrafix` command is posted by epic finalization, and GitHub delivers its
 * ordinary `issue_comment` webhook as well, before or after the post returns. Only finalization may
 * start the loop from it, and only while it holds the plan's start authority: a plan paused while the
 * command is being posted keeps the start owed, whichever delivery reaches comment handling first.
 *
 * Here finalization posts through the real `triggerSystemUltrafix`, and both its dispatch and the
 * comment's webhook go through the real comment handler (`processCommentEvent`).
 */

// ========== Infrastructure mocks for the real comment handler ==========

await mock.module('simple-git', { namedExports: { simpleGit: mock.fn(() => ({})), SimpleGit: class {} } });
await mock.module('ioredis', {
    namedExports: {
        Redis: function Redis() {
            return { on: mock.fn(), connect: mock.fn(async () => {}), quit: mock.fn(async () => {}) };
        },
    },
});
const queueAdd = mock.fn(async () => {});
await mock.module('bullmq', {
    namedExports: {
        DelayedError: class DelayedError extends Error {},
        ErrorCode: { JobNotExist: -1, JobNotInState: -3 },
        Queue: function Queue() {
            return {
                add: queueAdd, close: mock.fn(), on: mock.fn(),
                getActive: mock.fn(async () => []), getWaiting: mock.fn(async () => []), getDelayed: mock.fn(async () => []),
            };
        },
        QueueEvents: function QueueEvents() {
            return { waitUntilReady: mock.fn(async () => {}), close: mock.fn(async () => {}) };
        },
        Worker: function Worker() {
            return { on: mock.fn(), close: mock.fn() };
        },
    },
});
await mock.module('better-sqlite3', {
    defaultExport: function Database() {
        return {
            exec: mock.fn(), close: mock.fn(), pragma: mock.fn(),
            prepare: mock.fn(() => ({ run: mock.fn(), get: mock.fn(), all: mock.fn(() => []) })),
        };
    },
});

const BOT = 'propr-dev[bot]';
const OWNER = 'acme';
const REPO = 'repo';
const PR = 77;

/** GitHub: the comments on the epic PR, and the webhook it emits for a posted comment. */
let comments: Array<{ id: number; body: string; user: { login: string; type: string } }> = [];
/** Runs while the comment POST is in flight, once GitHub has accepted the comment. */
let onPosted: ((comment: { id: number; body: string }) => Promise<void>) | null = null;
const octokit = {
    request: mock.fn(async (route: string, params: { body?: string } = {}) => {
        if (route.startsWith('POST') && route.includes('/comments')) {
            const comment = { id: 1000 + comments.length, body: params.body ?? '', user: { login: BOT, type: 'Bot' } };
            comments.push(comment);
            if (comment.body.startsWith('/ultrafix')) await onPosted?.(comment);
            return { data: { id: comment.id, user: { login: BOT } } };
        }
        if (route.includes('/comments')) return { data: [] };
        return { data: { head: { ref: 'epic-branch' }, labels: [] } };
    }),
    paginate: mock.fn(async () => [...comments]),
};

await mock.module('../packages/core/src/auth/githubAuth.js', {
    namedExports: {
        getAuthenticatedOctokit: mock.fn(async () => octokit),
        getGitHubInstallationToken: mock.fn(async () => 'mock-token'),
        validateGithubIntakePrerequisites: mock.fn(() => {}),
    },
});
const quietLogger = { info: mock.fn(), warn: mock.fn(), error: mock.fn(), debug: mock.fn() };
await mock.module('../packages/core/src/utils/logger.js', {
    defaultExport: { ...quietLogger, withCorrelation: mock.fn(() => quietLogger) },
    namedExports: {
        generateCorrelationId: mock.fn(() => 'test-correlation-id'),
        createCorrelatedLogger: mock.fn(() => quietLogger),
    },
});
const actualConfigManager = await import('../packages/core/src/config/configManager.js');
await mock.module('../packages/core/src/config/configManager.js', {
    namedExports: {
        ...actualConfigManager,
        loadFollowupIgnoreKeywords: mock.fn(async () => []),
        loadMonitoredRepos: mock.fn(async () => []),
        loadAiPrimaryTag: mock.fn(async () => 'AI'),
        loadPrimaryProcessingLabels: mock.fn(async () => ['AI']),
        hasValidTriggerLabel: mock.fn(async () => true),
        loadSettings: mock.fn(async () => ({})),
        getConfig: mock.fn(async () => null),
        saveConfig: mock.fn(async () => true),
    },
});
const agentRegistry = { ensureInitialized: mock.fn(async () => {}), getAllAgents: mock.fn(() => []) };
await mock.module('../packages/core/src/agents/AgentRegistry.js', {
    namedExports: {
        AgentRegistry: class AgentRegistry { static getInstance() { return agentRegistry; } },
        getAgentRegistry: mock.fn(() => agentRegistry),
    },
});
await mock.module('../packages/core/src/utils/github/labelOperations.js', {
    namedExports: {
        safeRemoveLabel: mock.fn(async () => true),
        safeAddLabel: mock.fn(async () => true),
        safeUpdateLabels: mock.fn(async (_context: unknown, removed: string[] = [], added: string[] = []) =>
            ({ success: true, removed, added, errors: [] })),
    },
});
await mock.module('../packages/core/src/webhook/mergeConflictDetector.js', {
    namedExports: {
        handleMergeCommand: mock.fn(async () => {}),
        handlePullRequestConflictDetection: mock.fn(async () => {}),
        handlePushConflictDetection: mock.fn(async () => {}),
    },
});
const actualRetryHandler = await import('../packages/core/src/utils/retryHandler.js');
const { default: retryHandlerDefault, ...retryHandlerNamedExports } = actualRetryHandler;
await mock.module('../packages/core/src/utils/retryHandler.js', {
    defaultExport: retryHandlerDefault,
    namedExports: { ...retryHandlerNamedExports, withRetry: mock.fn(async (fn: () => Promise<unknown>) => fn()), retryConfigs: { githubApi: {} } },
});

const { processCommentEvent, setUltrafixDeps } = await import('../packages/core/src/webhook/commentEventHandler.js');
const { closeConnection } = await import('../packages/core/src/db/connection.js');
const { shutdownQueue } = await import('../packages/core/src/queue/taskQueue.js');

// ========== Redis shared by finalization and comment handling ==========

const store = new Map<string, string>();
const redis = {
    get: mock.fn(async (key: string) => store.get(key) ?? null),
    setex: mock.fn(async (key: string, _ttl: number, value: string) => { store.set(key, value); }),
    set: mock.fn(async (key: string, value: string, ...args: unknown[]) => {
        if (args.includes('NX') && store.has(key)) return null;
        store.set(key, value);
        return 'OK';
    }),
    del: mock.fn(async (key: string) => Number(store.delete(key))),
    // Releases a lock its holder still owns (the label transition lock).
    eval: mock.fn(async (_script: string, _keys: number, key: string, token: string) => {
        if (store.get(key) !== token) return 0;
        store.delete(key);
        return 1;
    }),
    rpush: mock.fn(async () => 1),
    expire: mock.fn(async () => 1),
    zadd: mock.fn(async () => 1),
    zremrangebyrank: mock.fn(async () => 0),
};

// ========== The application side: epic finalization's trigger ==========

await mock.module('@propr/core', {
    namedExports: {
        getEpicExecutionQueue: mock.fn(async () => null),
        getBotUsername: () => BOT,
        getFollowupKeywords: () => [],
        findIssueSubmission: mock.fn(async () => undefined),
        findPlanIssueByRepoAndNumber: mock.fn(async () => undefined),
        gateAutoMergeArming: mock.fn(async () => ({ arm: false })),
        generateCompletionComment: mock.fn(async () => 'Completed.'),
        getAuthenticatedOctokit: mock.fn(async () => octokit),
        linkPRToPlanIssue: mock.fn(async () => undefined),
        // Finalization's dispatch reaches the same comment handler the webhook does.
        processCommentEvent,
        getPrimaryProcessingLabels: mock.fn(() => ['AI']),
        safeUpdateLabels: mock.fn(async () => ({ success: true, removed: [], added: [], errors: [] })),
        updatePlanIssueStatus: mock.fn(async () => true),
        PlanIssueStatus: { MERGED: 'merged' },
        getPlanIssuesByDraft: mock.fn(async () => []),
        db: mock.fn(() => { throw new Error('No database access expected'); }),
        logger: { withCorrelation: () => quietLogger },
    },
});
await mock.module('../src/github/autoMergeOperations.js', { namedExports: { enableAutoMerge: mock.fn(async () => ({ success: true })) } });
await mock.module('../src/jobs/issueJob/config.js', { namedExports: { redisClient: redis } });

const { startEpicPRUltrafix, EPIC_PR_ULTRAFIX_REASON, epicPRUltrafixDispatchedKey } = await import('../src/jobs/epicPrUltrafix.js');
const { getUltrafixStateKey } = await import('../src/jobs/ultrafixOrchestrationService.js');

// A started loop records the command comment it started from, as the real loop start does.
const startLoop = mock.fn(async (_redis: unknown, options: { owner: string; repo: string; pr: number; sourceCommentId?: number }) => {
    store.set(getUltrafixStateKey(options.owner, options.repo, options.pr),
        JSON.stringify({ active: true, completionStatus: null, sourceCommentId: options.sourceCommentId }));
    return { state: {}, initialAction: 'review' as const };
});
setUltrafixDeps({
    loadUltrafixRatingGoal: mock.fn(async () => 7),
    loadUltrafixMaxCycles: mock.fn(async () => 5),
    loadUltrafixPauseSeconds: mock.fn(async () => 60),
    loadPrReviewModel: mock.fn(async () => ''),
    startLoop,
    clearStateIfCurrent: mock.fn(async () => true),
    hasAutomaticWork: mock.fn(async () => false),
    reserveAutomaticWork: mock.fn(async () => 1),
    invalidateAutomaticWork: mock.fn(async () => ({ workEpoch: 1, hadAutomaticWork: false })),
    getPendingReviewState: mock.fn(async () => ({ unprocessedComments: [], latestScore: null, hasPendingReview: false })),
} as never);

after(async () => {
    await shutdownQueue();
    await closeConnection();
});

/** Whether the plan is paused (the finalizer's start authority, as `canFinalize` reads it). */
let paused = false;
const finalize = () => startEpicPRUltrafix({ owner: OWNER, repo: REPO, prNumber: PR, draftId: 'draft-1',
    goal: null, maxCycles: null, canStart: async () => !paused });

/** The comment's real `issue_comment` webhook, as GitHub delivers it: with the hidden marker. */
const deliverWebhook = (comment: { id: number; body: string }, user: { login: string; type: string } = { login: BOT, type: 'Bot' }) =>
    processCommentEvent({
        action: 'created',
        repository: { name: REPO, owner: { login: OWNER }, full_name: `${OWNER}/${REPO}` },
        issue: { number: PR, pull_request: { url: `https://api.github.com/repos/${OWNER}/${REPO}/pulls/${PR}` } },
        comment: { id: comment.id, body: comment.body, user, created_at: '2026-12-06T00:00:00Z', updated_at: '2026-12-06T00:00:00Z' },
        sender: { login: user.login, id: 1, type: user.type },
    } as never, 'issue_comment', `webhook-${comment.id}`, { redisClient: redis as never, PR_FOLLOWUP_TRIGGER_KEYWORDS: [], MODEL_LABEL_PATTERN: '^llm-(.+)$' });

const dispatchedRecord = () => store.get(epicPRUltrafixDispatchedKey(OWNER, REPO, PR, 'draft-1'));
const processedClaim = (commentId: number) => store.get(`pr-comment-processed:${OWNER}:${REPO}:${PR}:${commentId}`);
const FENCED = { status: 'ignored', reason: 'epic_finalization_command' };

beforeEach(() => {
    store.clear();
    comments = [];
    onPosted = null;
    paused = false;
    startLoop.mock.resetCalls();
    queueAdd.mock.resetCalls();
});

test('webhook first: a plan paused while the command is posted starts no loop until it resumes', async () => {
    const webhooks: unknown[] = [];
    onPosted = async comment => {
        // The user pauses the plan; GitHub delivers the comment's webhook before the POST returns.
        paused = true;
        webhooks.push(await deliverWebhook(comment));
    };
    assert.equal(await finalize(), 'deferred');
    assert.deepEqual(webhooks, [FENCED]);
    assert.equal(startLoop.mock.callCount(), 0);
    assert.equal(queueAdd.mock.callCount(), 0);
    // The webhook neither claimed nor refused the comment, so the owed dispatch can still run.
    assert.equal(processedClaim(1000), undefined);
    assert.equal(dispatchedRecord(), undefined);

    // Still paused: a redelivered webhook and the owed finalization start nothing either.
    assert.deepEqual(await deliverWebhook(comments[0]), FENCED);
    assert.equal(await finalize(), 'deferred');
    assert.equal(startLoop.mock.callCount(), 0);
    assert.equal(queueAdd.mock.callCount(), 0);

    // Resumed: the owed finalization starts the loop from the posted command, once.
    paused = false;
    assert.equal(await finalize(), 'started');
    assert.equal(comments.filter(comment => comment.body.startsWith('/ultrafix')).length, 1);
    assert.equal(startLoop.mock.callCount(), 1);
    assert.equal(queueAdd.mock.callCount(), 1);
    const loopOptions = startLoop.mock.calls[0].arguments[1] as { sourceCommentId?: number; instructions?: string };
    assert.equal(loopOptions.sourceCommentId, 1000);
    // Neither the marker nor its explanatory caption authorizes a first fix.
    assert.ok(comments[0].body.includes(EPIC_PR_ULTRAFIX_REASON));
    assert.equal(loopOptions.instructions, '');
    const job = queueAdd.mock.calls[0].arguments[1] as { commandMode: string; commandInstructions: string; ultrafixInstructionFix?: true };
    assert.equal(job.commandMode, 'review');
    assert.equal(job.commandInstructions, '');
    assert.equal(job.ultrafixInstructionFix, undefined);
    assert.equal(dispatchedRecord(), '1000');
});

test('local dispatch first: a plan paused while the command is posted ignores its later webhook until it resumes', async () => {
    onPosted = async () => { paused = true; };
    assert.equal(await finalize(), 'deferred');
    // The webhook arrives after finalization declined to dispatch.
    assert.deepEqual(await deliverWebhook(comments[0]), FENCED);
    assert.equal(startLoop.mock.callCount(), 0);
    assert.equal(queueAdd.mock.callCount(), 0);

    paused = false;
    assert.equal(await finalize(), 'started');
    assert.equal(startLoop.mock.callCount(), 1);
    assert.equal(queueAdd.mock.callCount(), 1);
});

test('webhook first without a pause: finalization starts the loop once from its own dispatch', async () => {
    const webhooks: unknown[] = [];
    onPosted = async comment => { webhooks.push(await deliverWebhook(comment)); };
    assert.equal(await finalize(), 'started');
    assert.deepEqual(webhooks, [FENCED]);
    assert.equal(startLoop.mock.callCount(), 1);
    assert.equal(queueAdd.mock.callCount(), 1);
    assert.equal(dispatchedRecord(), '1000');
});

test('local dispatch first without a pause: the later webhook starts no second loop', async () => {
    assert.equal(await finalize(), 'started');
    assert.deepEqual(await deliverWebhook(comments[0]), FENCED);
    assert.equal(startLoop.mock.callCount(), 1);
    assert.equal(queueAdd.mock.callCount(), 1);
});

test('only a registered command from a ProPR login for this pull request is left to finalization', async () => {
    onPosted = async () => { paused = true; };
    assert.equal(await finalize(), 'deferred');
    const posted = comments[0];

    // A person who copies the command, marker included, starts a loop as with any /ultrafix.
    const copied = await deliverWebhook({ id: 2000, body: posted.body }, { login: 'octocat', type: 'User' });
    assert.equal((copied as { status: string }).status, 'accepted');
    assert.equal(startLoop.mock.callCount(), 1);

    // A ProPR command whose marker names another pull request, or a plan that registered nothing,
    // is an ordinary system /ultrafix.
    store.delete(getUltrafixStateKey(OWNER, REPO, PR));
    const otherPR = posted.body.replace(`pr=${PR} -->`, 'pr=78 -->');
    assert.equal(((await deliverWebhook({ id: 2001, body: otherPR })) as { status: string }).status, 'accepted');
    store.delete(getUltrafixStateKey(OWNER, REPO, PR));
    const unregistered = posted.body.replace('draft="draft-1"', 'draft="draft-2"');
    assert.equal(((await deliverWebhook({ id: 2002, body: unregistered })) as { status: string }).status, 'accepted');
    assert.equal(startLoop.mock.callCount(), 3);
});
