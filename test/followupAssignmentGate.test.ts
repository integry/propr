import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, mock, test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { generateKeyPairSync, sign } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWebhookIssueCommentCreatedEvent, createWebhookPRReviewCommentCreatedEvent } from './testHelpers.js';
import { parentExecutionMarker, parentScopeFromCommentJob, parentScopeFromIssueBody } from '../packages/core/src/agents/agentRunNesting.js';
import { readPrOriginRegistry } from '../packages/core/src/intake/prOriginRegistry.js';

const root = await mkdtemp(path.join(tmpdir(), 'followup-gate-'));
process.env.DATA_DIR = root;
process.env.DB_FILENAME = path.join(root, 'core.sqlite');
process.env.NODE_ENV = 'test';

// ========== Fake GitHub ==========

type GitHubUser = { id: number; login: string };
const ALICE: GitHubUser = { id: 101, login: 'alice' };
const BOB: GitHubUser = { id: 202, login: 'bob' };
const BOT_LOGIN = 'propr-dev[bot]';

let ownershipLabels = ['AI', 'propr'];
const github = {
    assignees: new Map<number, GitHubUser[]>(),
    failRead: false,
    failPost: false,
    posted: [] as Array<{ issue_number: number; body: string }>,
};

const mockRequest = mock.fn(async (route: string, parameters: Record<string, unknown> = {}) => {
    if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}') {
        if (github.failRead) throw Object.assign(new Error('GitHub is down'), { status: 403 });
        const number = Number(parameters.issue_number);
        return { data: { number, assignees: (github.assignees.get(number) ?? []).map(user => ({ ...user, avatar_url: null })) } };
    }
    if (route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments') {
        if (github.failPost) throw Object.assign(new Error('Forbidden'), { status: 403 });
        github.posted.push({ issue_number: Number(parameters.issue_number), body: String(parameters.body) });
        return { data: { id: 1 } };
    }
    if (route.includes('/comments')) return { data: [] };
    return { data: { head: { ref: 'feature-branch' }, labels: ownershipLabels.map(name => ({ name })) } };
});
const mockOctokit = {
    request: mockRequest,
    paginate: mock.fn(async () => []),
};

function assigneeReads(): number {
    return mockRequest.mock.calls.filter(call => call.arguments[0] === 'GET /repos/{owner}/{repo}/issues/{issue_number}').length;
}

// ========== Module mocks ==========

let gateEnabled = false;
let ignoreKeywords: string[] = [];
const mockLoadFollowupRequiresAssignment = mock.fn(async () => gateEnabled);

await mock.module('simple-git', { namedExports: { simpleGit: mock.fn(() => ({})), SimpleGit: class {} } });
await mock.module('ioredis', {
    namedExports: {
        Redis: function Redis() {
            return { on: mock.fn(), connect: mock.fn(async () => {}), quit: mock.fn(async () => {}) };
        },
    },
});

const mockQueueAdd = mock.fn(async () => {});
await mock.module('bullmq', {
    namedExports: {
        DelayedError: class DelayedError extends Error {},
        ErrorCode: { JobNotExist: -1, JobNotInState: -3 },
        Queue: function Queue() {
            return {
                add: mockQueueAdd,
                close: mock.fn(),
                on: mock.fn(),
                getActive: mock.fn(async () => []),
                getWaiting: mock.fn(async () => []),
                getDelayed: mock.fn(async () => []),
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

await mock.module('../packages/core/src/auth/githubAuth.js', {
    namedExports: {
        getAuthenticatedOctokit: mock.fn(async () => mockOctokit),
        getGitHubInstallationToken: mock.fn(async () => 'mock-token'),
        validateGithubIntakePrerequisites: mock.fn(() => {}),
    },
});

const mockLoggerInstance = { info: mock.fn(), warn: mock.fn(), error: mock.fn(), debug: mock.fn() };
const mockLogger = { ...mockLoggerInstance, withCorrelation: mock.fn(() => mockLoggerInstance) };
await mock.module('../packages/core/src/utils/logger.js', {
    defaultExport: mockLogger,
    namedExports: {
        generateCorrelationId: mock.fn(() => 'test-correlation-id'),
        createCorrelatedLogger: mock.fn(() => mockLoggerInstance),
    },
});

await mock.module('../packages/core/src/config/configManagerAssignment.js', {
    namedExports: {
        FOLLOWUP_REQUIRES_ASSIGNMENT_CONFIG_KEY: 'followup_requires_assignment',
        loadFollowupRequiresAssignment: mockLoadFollowupRequiresAssignment,
        saveFollowupRequiresAssignment: mock.fn(async () => true),
    },
});

const actualConfigManager = await import('../packages/core/src/config/configManager.js');
await mock.module('../packages/core/src/config/configManager.js', {
    namedExports: {
        ...actualConfigManager,
        loadFollowupRequiresAssignment: mockLoadFollowupRequiresAssignment,
        loadFollowupIgnoreKeywords: mock.fn(async () => ignoreKeywords),
        hasValidTriggerLabel: mock.fn(async (labels: Array<{ name: string } | string>) => (labels ?? []).some(l => (typeof l === 'string' ? l : l.name) === 'AI')),
    },
});

const actualCommentFilters = await import('../packages/core/src/utils/commentFilters.js');
const BOT_LOGINS = new Set([BOT_LOGIN]);
// Set to exercise the real author filter (whitelist, bot exclusions).
let useRealAuthorFilter = false;
const mockFilterCommentByAuthor = mock.fn((author: string, ...rest: Array<string | null>) => (useRealAuthorFilter
    ? actualCommentFilters.filterCommentByAuthor(author, ...rest)
    : { shouldFilter: BOT_LOGINS.has(author) }));
const mockCheckCommentTrigger = mock.fn(() => ({ isTriggered: true }));
await mock.module('../packages/core/src/utils/commentFilters.js', {
    namedExports: {
        filterCommentByAuthor: mockFilterCommentByAuthor,
        checkCommentTrigger: mockCheckCommentTrigger,
        checkCommentIgnore: actualCommentFilters.checkCommentIgnore,
    },
});

const actualRetryHandler = await import('../packages/core/src/utils/retryHandler.js');
const { default: retryHandlerDefault, ...retryHandlerNamedExports } = actualRetryHandler;
await mock.module('../packages/core/src/utils/retryHandler.js', {
    defaultExport: retryHandlerDefault,
    namedExports: {
        ...retryHandlerNamedExports,
        withRetry: mock.fn(async (fn: () => Promise<unknown>) => fn()),
        retryConfigs: { githubApi: {} },
    },
});

const mockAgentRegistry = { ensureInitialized: mock.fn(async () => {}), getAllAgents: mock.fn(() => []) };
await mock.module('../packages/core/src/agents/AgentRegistry.js', {
    namedExports: {
        AgentRegistry: class AgentRegistry {
            static getInstance() {
                return mockAgentRegistry;
            }
        },
        getAgentRegistry: mock.fn(() => mockAgentRegistry),
    },
});
const mockHandleMergeCommand = mock.fn(async () => ({ outcome: 'queued', jobId: 'merge-job' }));
const changeLabels = mock.fn(async (_ctx: unknown, removed: string[], added: string[]) => ({ success: true, added, removed, errors: [] }));
await mock.module('../packages/core/src/utils/github/labelOperations.js', { namedExports: {
    ...await import('../packages/core/src/utils/github/labelOperations.js'), safeUpdateLabels: changeLabels,
} });
await mock.module('../packages/core/src/webhook/mergeConflictDetector.js', {
    namedExports: {
        handleMergeCommand: mockHandleMergeCommand,
        handlePullRequestConflictDetection: mock.fn(async () => {}),
        handlePushConflictDetection: mock.fn(async () => {}),
    },
});

// ========== Modules under test ==========

const { db, runMigrations, closeConnection } = await import('../packages/core/src/db/connection.js');
const { loadSettingsFromConfig } = await import('../packages/core/src/daemon/configLoader.js');
const { shutdownQueue, getIssueQueue } = await import('../packages/core/src/queue/taskQueue.js');
const gate = await import('../packages/core/src/webhook/followupAssignmentGate.js');
const { loadTaskAssignees } = await import('../packages/core/src/services/taskAssignmentService.js');
const { processCommentEvent, dispatchPostedFollowup, setUltrafixDeps } = await import('../packages/core/src/webhook/commentEventHandler.js');
// Enough of the ultrafix wiring for an accepted manual /fix or /review to dispatch.
setUltrafixDeps({
    loadUltrafixRatingGoal: async () => 7,
    loadUltrafixMaxCycles: async () => 5,
    loadUltrafixPauseSeconds: async () => 60,
    loadPrReviewModel: async () => '',
    startLoop: async () => ({ state: {}, initialAction: 'review' as const }),
    clearStateIfCurrent: async () => true,
    hasAutomaticWork: async () => false,
    reserveAutomaticWork: async () => 1,
    invalidateAutomaticWork: async () => ({ workEpoch: 1, hadAutomaticWork: false }),
    getPendingReviewState: async () => ({ hasPendingReview: false }),
});
const { buildCiFailureFollowupComment, isAutomaticCiRequest, isCiFailureFollowupComment, hasAutoCiPrLabel, stripCiFailureFollowupMarker } = await import('../packages/core/src/webhook/ciFailureFollowup.js');

function failureReport(excerpt?: string) {
    return buildCiFailureFollowupComment({ owner: 'o', repo: 'r', prNumber: 42, evidence: {
        kind: 'status', state: 'failure', name: 'lint', sha: 'a'.repeat(40), source: 'status:lint', url: '',
    } }, excerpt);
}

// The polling module sees @propr/core through this mock, wired to the same
// gate source so both intake paths are exercised against one fake GitHub.
await mock.module('../src/jobs/ultrafixResumeClaim.js', { namedExports: { hasUltrafixResumeCandidate: async () => false } });
const { skipAgentIntake } = await import('../packages/core/src/intake/agentIntakeReadiness.js');
const { classifyAutomaticCiReport } = await import('../packages/core/src/webhook/automaticCiFollowupEvidence.js');
const { parseSlashCommand } = await import('../packages/core/src/webhook/slashCommandParser.js');
await mock.module('@propr/core', {
    namedExports: {
        classifyAutomaticCiReport, parseSlashCommand, isAutomaticCiRequest, isCiFailureFollowupComment, hasAutoCiPrLabel, stripCiFailureFollowupMarker,
        skipAgentIntake,
        pollPublishedIssueUpdates: async () => undefined,
        processCommentEvent,
        parentScopeFromCommentJob,
        parentScopeFromIssueBody,
        logger: mockLogger,
        generateCorrelationId: () => 'poll-correlation-id',
        handleError: (error: unknown) => { throw error; },
        getIssueQueue,
        COMMENT_BATCH_DELAY_MS: 0,
        filterCommentByAuthor: mockFilterCommentByAuthor,
        checkCommentTrigger: mockCheckCommentTrigger,
        checkCommentIgnore: actualCommentFilters.checkCommentIgnore,
        loadFollowupIgnoreKeywords: async () => ignoreKeywords,
        extractLlmFromLabels: () => null,
        resolveModelAlias: (model: string) => model,
        hasValidTriggerLabel: async () => true,
        getCheckRunsStatusForRepo: async () => ({ allPassing: false }),
        getCurrentPRHead: async () => null,
        triggerUltrafixCheckRunHook: async () => undefined,
        createFollowupGateEvaluator: gate.createFollowupGateEvaluator,
        getSystemBotUsernames: gate.getSystemBotUsernames,
        isSystemFollowupComment: gate.isSystemFollowupComment,
        refuseGatedComment: gate.refuseGatedComment,
        rememberRefusedComment: gate.rememberRefusedComment,
        wasRefused: gate.wasRefused,
    },
});
const { pollForPullRequestComments } = await import('../src/polling/prCommentPolling.js');

before(async () => {
    await runMigrations();
});

after(async () => {
    await shutdownQueue();
    await closeConnection();
    await rm(root, { recursive: true, force: true });
});

// ========== Helpers ==========

function createMockRedis() {
    const store = new Map<string, string>();
    return {
        get: mock.fn(async (key: string) => store.get(key) ?? null),
        setex: mock.fn(async (key: string, _ttl: number, value: string) => { store.set(key, value); }),
        set: mock.fn(async (key: string, value: string, ...args: unknown[]) => {
            if (args.includes('NX') && store.has(key)) return null;
            store.set(key, value);
            return 'OK';
        }),
        del: mock.fn(async (key: string) => { store.delete(key); return 1; }),
        eval: mock.fn(async (script: string, _keyCount: number, key: string, token: string) => {
            if (store.get(key) !== token) return 0;
            if (script.includes("redis.call('DEL'")) store.delete(key);
            return 1;
        }),
        rpush: mock.fn(async () => {}),
        expire: mock.fn(async () => {}),
        pipeline: () => {
            const ops: Array<() => void> = [];
            const pipe = {
                setex: (key: string, _ttl: number, value: string) => { ops.push(() => store.set(key, value)); return pipe; },
                exec: async () => { ops.forEach(op => op()); return []; },
            };
            return pipe;
        },
        _store: store,
    };
}

type MockRedis = ReturnType<typeof createMockRedis>;

function createConfig(redisClient: MockRedis = createMockRedis()) {
    return { redisClient, PR_FOLLOWUP_TRIGGER_KEYWORDS: [], MODEL_LABEL_PATTERN: '^llm-(.+)$' } as never;
}

const PR = 42;
const OWNER = 'testowner';
const REPO = 'testrepo';
let nextCommentId = 1000;

function prCommentEvent(body: string, author: GitHubUser | { id: number; login: string; type: 'Bot' }) {
    const event = createWebhookIssueCommentCreatedEvent({
        comment: { id: nextCommentId++, body, user: author },
        issue: { number: PR, labels: [{ name: 'AI' }] },
    });
    (event.issue as Record<string, unknown>).pull_request = { url: `https://api.github.com/repos/${OWNER}/${REPO}/pulls/${PR}` };
    return event;
}

function trackingKey(commentId: number): string {
    return `pr-comment-processed:${OWNER}:${REPO}:${PR}:${commentId}`;
}

function refusedKey(commentId: number): string {
    return `pr-comment-refused:${OWNER}:${REPO}:${PR}:${commentId}`;
}

const pullRequest = { repoOwner: OWNER, repoName: REPO, pullRequestNumber: PR };

beforeEach(() => {
    ownershipLabels = ['AI', 'propr'];
    useRealAuthorFilter = false;
    gateEnabled = false;
    ignoreKeywords = [];
    github.assignees.clear();
    github.failRead = false;
    github.failPost = false;
    github.posted = [];
    mockRequest.mock.resetCalls();
    mockQueueAdd.mock.resetCalls();
    mockHandleMergeCommand.mock.resetCalls();
    changeLabels.mock.resetCalls();
    mockLoggerInstance.info.mock.resetCalls();
    mockLoadFollowupRequiresAssignment.mock.resetCalls();
});

// ========== Gate decision ==========

describe('commentAuthorMayFollowUp', () => {
    test('gate off: allows without any GitHub call', async () => {
        github.assignees.set(PR, [ALICE]);
        const decision = await gate.commentAuthorMayFollowUp({ ...pullRequest, authorId: BOB.id, authorLogin: BOB.login }, { github: mockOctokit });
        assert.deepEqual(decision, { allowed: true, reason: 'gate_disabled' });
        assert.equal(mockRequest.mock.callCount(), 0);
    });

    test('no assignees: allows', async () => {
        gateEnabled = true;
        const decision = await gate.commentAuthorMayFollowUp({ ...pullRequest, authorId: BOB.id, authorLogin: BOB.login }, { github: mockOctokit });
        assert.deepEqual(decision, { allowed: true, reason: 'no_assignees' });
    });

    test('assigned author: allows by id, and by login case-insensitively', async () => {
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);
        assert.deepEqual(
            await gate.commentAuthorMayFollowUp({ ...pullRequest, authorId: ALICE.id, authorLogin: 'renamed-alice' }, { github: mockOctokit }),
            { allowed: true, reason: 'author_assigned' },
        );
        assert.deepEqual(
            await gate.commentAuthorMayFollowUp({ ...pullRequest, authorLogin: 'ALICE' }, { github: mockOctokit }),
            { allowed: true, reason: 'author_assigned' },
        );
    });

    test('unassigned author: denies', async () => {
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);
        const decision = await gate.commentAuthorMayFollowUp({ ...pullRequest, authorId: BOB.id, authorLogin: BOB.login }, { github: mockOctokit });
        assert.deepEqual(decision, { allowed: false, reason: 'author_not_assigned' });
    });

    test('system-authored comment: allows without reading assignees', async () => {
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);
        const decision = await gate.commentAuthorMayFollowUp({ ...pullRequest, authorLogin: BOT_LOGIN, systemAuthored: true }, { github: mockOctokit });
        assert.deepEqual(decision, { allowed: true, reason: 'system_authored' });
        assert.equal(assigneeReads(), 0);
    });

    test('failed live read: fails closed', async () => {
        gateEnabled = true;
        github.failRead = true;
        const decision = await gate.commentAuthorMayFollowUp({ ...pullRequest, authorId: ALICE.id, authorLogin: ALICE.login }, { github: mockOctokit });
        assert.deepEqual(decision, { allowed: false, reason: 'assignment_unavailable' });
    });

    test('evaluator reads live assignees once for several authors', async () => {
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);
        const evaluator = await gate.createFollowupGateEvaluator(pullRequest, { github: mockOctokit });
        assert.equal((await evaluator.decide({ authorId: ALICE.id, authorLogin: ALICE.login })).allowed, true);
        assert.equal((await evaluator.decide({ authorId: BOB.id, authorLogin: BOB.login })).allowed, false);
        assert.equal((await evaluator.decide({ authorId: BOB.id, authorLogin: BOB.login })).allowed, false);
        assert.equal(assigneeReads(), 1);
    });

    test('refreshes the stored projection of tasks on the pull request', async () => {
        gateEnabled = true;
        await db('tasks').insert({ task_id: 'pr-comment-gate-1', repository: `${OWNER}/${REPO}`, task_type: 'pr-comment', issue_number: PR });
        await db('tasks').insert({ task_id: 'issue-gate-2', repository: `${OWNER}/${REPO}`, task_type: 'issue', issue_number: 7, pr_number: PR });
        await db('tasks').insert({ task_id: 'other-pr-gate-3', repository: `${OWNER}/${REPO}`, task_type: 'pr-comment', issue_number: PR + 1 });
        github.assignees.set(PR, [ALICE]);

        await gate.commentAuthorMayFollowUp({ ...pullRequest, authorId: BOB.id, authorLogin: BOB.login }, { github: mockOctokit });

        const stored = await loadTaskAssignees(['pr-comment-gate-1', 'issue-gate-2', 'other-pr-gate-3']);
        assert.deepEqual(stored.get('pr-comment-gate-1')?.map(user => user.login), ['alice']);
        assert.deepEqual(stored.get('issue-gate-2')?.map(user => user.login), ['alice']);
        assert.equal(stored.has('other-pr-gate-3'), false);
    });
});

// ========== One-time notice ==========

describe('refuseGatedComment', () => {
    const denied = { allowed: false, reason: 'author_not_assigned' } as const;

    test('posts one notice per (pull request, author) and logs every refusal', async () => {
        const redisClient = createMockRedis();
        const options = { redisClient: redisClient as never, github: mockOctokit };
        await gate.refuseGatedComment({ ...pullRequest, authorLogin: 'bob', decision: denied }, options);
        await gate.refuseGatedComment({ ...pullRequest, authorLogin: 'Bob', decision: denied }, options);
        assert.equal(github.posted.length, 1);
        assert.match(github.posted[0].body, /^@bob /);

        await gate.refuseGatedComment({ ...pullRequest, authorLogin: 'carol', decision: denied }, options);
        await gate.refuseGatedComment({ ...pullRequest, pullRequestNumber: PR + 1, authorLogin: 'bob', decision: denied }, options);
        assert.equal(github.posted.length, 3);

        const refusals = mockLogger.info.mock.calls.filter(call => call.arguments[1] === 'Follow-up comment refused by the assignment gate');
        assert.equal(refusals.length, 4);
        assert.deepEqual(
            { ...(refusals[0].arguments[0] as Record<string, unknown>) },
            { repository: `${OWNER}/${REPO}`, pullRequestNumber: PR, commentId: undefined, author: 'bob', reason: 'author_not_assigned' },
        );
        const ttlArgs = redisClient.set.mock.calls[0].arguments.slice(2);
        assert.deepEqual(ttlArgs, ['EX', gate.FOLLOWUP_ASSIGNMENT_NOTICE_TTL_SECONDS, 'NX']);
    });

    test('a failed read posts no notice', async () => {
        const redisClient = createMockRedis();
        await gate.refuseGatedComment({ ...pullRequest, authorLogin: 'bob', decision: { allowed: false, reason: 'assignment_unavailable' } }, { redisClient: redisClient as never, github: mockOctokit });
        assert.equal(github.posted.length, 0);
        assert.equal(redisClient._store.size, 0);
    });

    test('posts no notice to one of ProPR\'s own logins, whatever its case', async () => {
        const redisClient = createMockRedis();
        const options = { redisClient: redisClient as never, github: mockOctokit };
        await gate.refuseGatedComment({ ...pullRequest, authorLogin: BOT_LOGIN, decision: denied }, options);
        await gate.refuseGatedComment({ ...pullRequest, authorLogin: BOT_LOGIN.toUpperCase(), decision: denied }, options);
        assert.equal(github.posted.length, 0);
        assert.equal(redisClient._store.size, 0);
        // Still logged as a refusal.
        const refusals = mockLogger.info.mock.calls.filter(call => call.arguments[1] === 'Follow-up comment refused by the assignment gate');
        assert.ok(refusals.some(call => (call.arguments[0] as { author?: string }).author === BOT_LOGIN));
    });

    test('a failed post releases the claim so the next refusal explains', async () => {
        const redisClient = createMockRedis();
        const options = { redisClient: redisClient as never, github: mockOctokit };
        github.failPost = true;
        await gate.refuseGatedComment({ ...pullRequest, authorLogin: 'bob', decision: denied }, options);
        github.failPost = false;
        await gate.refuseGatedComment({ ...pullRequest, authorLogin: 'bob', decision: denied }, options);
        assert.equal(github.posted.length, 1);
    });
});

// ========== Webhook intake ==========

describe('processCommentEvent with the assignment gate', () => {
    test('gate off: processes the comment and adds no assignee read', async () => {
        github.assignees.set(PR, [ALICE]);
        const disposition = await processCommentEvent(prCommentEvent('please fix', BOB), 'issue_comment', 'c1', createConfig());
        assert.equal(disposition.status, 'accepted');
        assert.equal(mockQueueAdd.mock.callCount(), 1);
        assert.equal(assigneeReads(), 0);
    });

    test('gate on, unassigned pull request: processes every comment', async () => {
        gateEnabled = true;
        const disposition = await processCommentEvent(prCommentEvent('please fix', BOB), 'issue_comment', 'c2', createConfig());
        assert.equal(disposition.status, 'accepted');
        assert.equal(mockQueueAdd.mock.callCount(), 1);
    });

    test('gate on, assigned to A: A starts work, B is ignored and told once', async () => {
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);
        const redisClient = createMockRedis();

        const fromAlice = await processCommentEvent(prCommentEvent('please fix', ALICE), 'issue_comment', 'c3', createConfig(redisClient));
        assert.equal(fromAlice.status, 'accepted');
        assert.equal(mockQueueAdd.mock.callCount(), 1);

        mockQueueAdd.mock.resetCalls();
        const first = prCommentEvent('please fix', BOB);
        const second = prCommentEvent('and this too', BOB);
        assert.deepEqual(await processCommentEvent(first, 'issue_comment', 'c4', createConfig(redisClient)), { status: 'ignored', reason: 'author_not_assigned' });
        assert.deepEqual(await processCommentEvent(second, 'issue_comment', 'c5', createConfig(redisClient)), { status: 'ignored', reason: 'author_not_assigned' });
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        assert.equal(redisClient._store.has(trackingKey(first.comment.id)), false);
        assert.equal(github.posted.length, 1);
        assert.match(github.posted[0].body, /^@bob /);
    });

    for (const command of ['/review', '/fix', '/ultrafix']) {
        test(`a gated ${command} is refused and not claimed`, async () => {
            gateEnabled = true;
            github.assignees.set(PR, [ALICE]);
            const redisClient = createMockRedis();
            const event = prCommentEvent(command, BOB);
            const disposition = await processCommentEvent(event, 'issue_comment', 'c6', createConfig(redisClient));
            assert.deepEqual(disposition, { status: 'ignored', reason: 'author_not_assigned' });
            assert.equal(redisClient._store.has(trackingKey(event.comment.id)), false);
            assert.equal(mockQueueAdd.mock.callCount(), 0);
        });
    }

    test('a redelivered, already-handled slash command is deduplicated before the gate reads GitHub', async () => {
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);
        const redisClient = createMockRedis();
        const event = prCommentEvent('/review', ALICE);
        redisClient._store.set(trackingKey(event.comment.id), String(Date.now()));
        assert.deepEqual(await processCommentEvent(event, 'issue_comment', 'c11', createConfig(redisClient)), { status: 'ignored', reason: 'duplicate_delivery' });
        assert.equal(assigneeReads(), 0);
    });

    test('the CI-failure follow-up comment is processed regardless of assignment', async () => {
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);
        const body = failureReport();
        const disposition = await processCommentEvent(prCommentEvent(body, { id: 999, login: BOT_LOGIN, type: 'Bot' }), 'issue_comment', 'c7', createConfig());
        assert.equal(disposition.status, 'accepted');
        assert.equal(mockQueueAdd.mock.callCount(), 1);
        assert.equal(assigneeReads(), 0);
    });

    test('an app CI report cannot use the AI label or a keyword when the PR label was removed after posting', async () => {
        ownershipLabels = ['AI'];
        const body = failureReport('@propr fix CI');
        const disposition = await processCommentEvent(prCommentEvent(body, { id: 999, login: BOT_LOGIN, type: 'Bot' }), 'issue_comment', 'ci-removed', createConfig());
        assert.deepEqual(disposition, { status: 'ignored', reason: 'missing_ci_pr_label' });
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('only an opted-in automatic webhook report reaches the cooldown collector; quoted human requests stay ordinary', async () => {
        const collect = mock.fn(async () => true);
        const intake = async (author: Parameters<typeof prCommentEvent>[1]) => {
            const event = prCommentEvent(failureReport(), author);
            event.comment.issue_url = `https://api.github.com/repos/${OWNER}/${REPO}/issues/${PR}`;
            event.comment.updated_at = '2026-10-09T10:01:00Z';
            return processCommentEvent(event, 'issue_comment', 'joint-ci', Object.assign(createConfig(), { collectAutomaticCiReport: collect }));
        };
        const bot = { id: 999, login: BOT_LOGIN, type: 'Bot' as const };
        ownershipLabels = ['AI'];
        assert.deepEqual(await intake(bot), { status: 'ignored', reason: 'missing_ci_pr_label' });
        assert.equal(collect.mock.callCount(), 0);
        ownershipLabels = ['AI', 'propr'];
        assert.equal((await intake(bot)).status, 'accepted');
        assert.equal(collect.mock.callCount(), 1);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        assert.equal((await intake(ALICE)).status, 'accepted');
        assert.equal(collect.mock.callCount(), 1);
        assert.equal(mockQueueAdd.mock.callCount(), 1);
    });

    test('an authorized explicit API request with an actual CI report retains independent provenance on its queued comment', async () => {
        ownershipLabels = [];
        const event = prCommentEvent(failureReport(), { id: 999, login: BOT_LOGIN, type: 'Bot' });
        const outcome = await dispatchPostedFollowup({ owner: OWNER, repo: REPO, prNumber: PR, comment: event.comment, userId: '101' }, 'api', createConfig());
        assert.equal(outcome.state, 'queued');
        const queued = mockQueueAdd.mock.calls[0].arguments[1] as unknown as { comments: Array<{ id: number; ciRequestOrigin?: string }> };
        assert.deepEqual(queued.comments.map(c => [c.id, c.ciRequestOrigin]), [[event.comment.id, 'explicit_api']]);
    });

    test('a failed live read fails the delivery so it can be redelivered, and logs it', async () => {
        gateEnabled = true;
        github.failRead = true;
        await assert.rejects(processCommentEvent(prCommentEvent('please fix', ALICE), 'issue_comment', 'c8', createConfig()), /Could not read the assignees/);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        assert.equal(github.posted.length, 0);
        const refusal = mockLoggerInstance.info.mock.calls.find(call => call.arguments[1] === 'Follow-up comment refused by the assignment gate');
        assert.equal((refusal?.arguments[0] as { reason?: string })?.reason, 'assignment_unavailable');
    });

    test('a slash command whose live read fails is not claimed, so its redelivery reaches the gate again', async () => {
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);
        github.failRead = true;
        const redisClient = createMockRedis();
        const event = prCommentEvent('/review', BOB);
        await assert.rejects(processCommentEvent(event, 'issue_comment', 'c9', createConfig(redisClient)), /Could not read the assignees/);
        assert.equal(redisClient._store.has(trackingKey(event.comment.id)), false);

        github.failRead = false;
        assert.deepEqual(await processCommentEvent(event, 'issue_comment', 'c10', createConfig(redisClient)), { status: 'ignored', reason: 'author_not_assigned' });
        assert.equal(redisClient._store.has(trackingKey(event.comment.id)), false);
    });

    describe('redelivery of a refused comment', () => {
        const REFUSED = { status: 'ignored', reason: 'author_not_assigned' };

        for (const body of ['please fix', '/fix', '/review', '/merge']) {
            test(`a refused "${body}" stays refused when redelivered after its author is assigned`, async () => {
                gateEnabled = true;
                github.assignees.set(PR, [ALICE]);
                const redisClient = createMockRedis();
                const event = prCommentEvent(body, BOB);
                assert.deepEqual(await processCommentEvent(event, 'issue_comment', 'r1', createConfig(redisClient)), REFUSED);
                assert.ok(redisClient._store.has(refusedKey(event.comment.id)));

                github.assignees.set(PR, [ALICE, BOB]);
                const readsBefore = assigneeReads();
                assert.deepEqual(await processCommentEvent(event, 'issue_comment', 'r2', createConfig(redisClient)), REFUSED);
                // ...and switching the gate off does not release it either.
                gateEnabled = false;
                assert.deepEqual(await processCommentEvent(event, 'issue_comment', 'r3', createConfig(redisClient)), REFUSED);
                assert.equal(assigneeReads(), readsBefore);
                assert.equal(mockQueueAdd.mock.callCount(), 0);
                assert.equal(mockHandleMergeCommand.mock.callCount(), 0);
                assert.equal(redisClient._store.has(trackingKey(event.comment.id)), false);
                assert.equal(github.posted.length, 1);

                // A new comment from the now-assigned author starts work.
                gateEnabled = true;
                const fresh = prCommentEvent(body, BOB);
                const disposition = await processCommentEvent(fresh, 'issue_comment', 'r4', createConfig(redisClient));
                assert.equal(disposition.status, 'accepted');
                assert.equal(disposition.billing?.seatConsumed, true);
                if (body === '/merge') assert.equal(mockHandleMergeCommand.mock.callCount(), 1);
                else assert.equal(mockQueueAdd.mock.callCount(), 1);
            });
        }

        test('a delivery accepted once is still deduplicated as before', async () => {
            gateEnabled = true;
            github.assignees.set(PR, [ALICE]);
            const redisClient = createMockRedis();
            const event = prCommentEvent('please fix', ALICE);
            assert.equal((await processCommentEvent(event, 'issue_comment', 'r5', createConfig(redisClient))).status, 'accepted');
            assert.deepEqual(await processCommentEvent(event, 'issue_comment', 'r6', createConfig(redisClient)), { status: 'ignored', reason: 'duplicate_delivery' });
            assert.equal(redisClient._store.has(refusedKey(event.comment.id)), false);
            assert.equal(mockQueueAdd.mock.callCount(), 1);
        });

        test('a refused comment is not recorded when the author filter drops it first', async () => {
            gateEnabled = true;
            github.assignees.set(PR, [ALICE]);
            const redisClient = createMockRedis();
            const event = prCommentEvent('please fix', BOB);
            mockFilterCommentByAuthor.mock.mockImplementationOnce(() => ({ shouldFilter: true }));
            assert.deepEqual(await processCommentEvent(event, 'issue_comment', 'r7', createConfig(redisClient)), { status: 'ignored', reason: 'filtered_author' });
            assert.equal(redisClient._store.has(refusedKey(event.comment.id)), false);
            assert.equal(assigneeReads(), 0);
        });

        for (const body of ['please fix', '/fix']) {
            test(`a "${body}" whose refusal cannot be recorded fails the delivery, tells nobody, and is decided again on redelivery`, async () => {
                gateEnabled = true;
                github.assignees.set(PR, [ALICE]);
                const redisClient = createMockRedis();
                const event = prCommentEvent(body, BOB);
                redisClient.setex.mock.mockImplementation(async () => { throw new Error('Redis unavailable'); });
                await assert.rejects(processCommentEvent(event, 'issue_comment', 'r8', createConfig(redisClient)), /Redis unavailable/);
                redisClient.setex.mock.restore();
                assert.equal(github.posted.length, 0);
                assert.equal(redisClient._store.has(refusedKey(event.comment.id)), false);
                assert.equal(redisClient._store.has(trackingKey(event.comment.id)), false);
                assert.equal(mockQueueAdd.mock.callCount(), 0);

                // Storage is back and Bob is still unassigned: now the refusal is definitive.
                assert.deepEqual(await processCommentEvent(event, 'issue_comment', 'r9', createConfig(redisClient)), REFUSED);
                assert.ok(redisClient._store.has(refusedKey(event.comment.id)));
                assert.equal(github.posted.length, 1);
                github.assignees.set(PR, [ALICE, BOB]);
                assert.deepEqual(await processCommentEvent(event, 'issue_comment', 'r10', createConfig(redisClient)), REFUSED);
                assert.equal(mockQueueAdd.mock.callCount(), 0);
            });
        }

        test('an unreadable refusal record fails the delivery instead of starting work', async () => {
            gateEnabled = true;
            github.assignees.set(PR, [ALICE, BOB]);
            const redisClient = createMockRedis();
            const event = prCommentEvent('please fix', BOB);
            redisClient._store.set(refusedKey(event.comment.id), String(Date.now()));
            redisClient.get.mock.mockImplementation(async () => { throw new Error('Redis unavailable'); });
            await assert.rejects(processCommentEvent(event, 'issue_comment', 'r11', createConfig(redisClient)), /Redis unavailable/);
            await assert.rejects(processCommentEvent(prCommentEvent('/fix', BOB), 'issue_comment', 'r12', createConfig(redisClient)), /Redis unavailable/);
            redisClient.get.mock.restore();
            assert.equal(mockQueueAdd.mock.callCount(), 0);
        });

        test('an unreadable assignment is not recorded, so the redelivery after the outage proceeds', async () => {
            gateEnabled = true;
            github.assignees.set(PR, [ALICE, BOB]);
            github.failRead = true;
            const redisClient = createMockRedis();
            const event = prCommentEvent('/review', BOB);
            await assert.rejects(processCommentEvent(event, 'issue_comment', 'r13', createConfig(redisClient)), /Could not read the assignees/);
            assert.equal(redisClient._store.has(refusedKey(event.comment.id)), false);

            github.failRead = false;
            const disposition = await processCommentEvent(event, 'issue_comment', 'r14', createConfig(redisClient));
            assert.equal(disposition.status, 'accepted');
            assert.equal(mockQueueAdd.mock.callCount(), 1);
        });
    });
});

// ========== Polling intake ==========

const originRepository = { id: 377, html_url: `https://github.com/${OWNER}/${REPO}` };

describe('pollForPullRequestComments with the assignment gate', () => {
    const openPr = { number: PR, title: 'PR', get labels() { return ownershipLabels.map(name => ({ name })); }, head: { ref: 'feature-branch' }, base: { repo: originRepository } };
    const comments = [
        { id: 1, body: 'from alice', user: ALICE, created_at: '2026-10-09T10:00:00Z' },
        { id: 2, body: 'from bob', user: BOB, created_at: '2026-10-09T10:01:00Z' },
        { id: 3, body: 'bob again', user: BOB, created_at: '2026-10-09T10:02:00Z' },
    ];
    const pollingOctokit = (prComments: Array<{ id: number; body: string; user: GitHubUser; created_at: string }>) => ({
        paginate: async <T>(endpoint: string): Promise<T[]> => {
            if (endpoint === 'GET /repos/{owner}/{repo}/pulls') return [openPr] as T[];
            if (endpoint === 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments') return prComments as T[];
            return [];
        },
    });

    async function poll(redisClient: MockRedis, prComments = comments, repository = `${OWNER}/${REPO}`, resolveReceiptAuthor = async () => BOT_LOGIN): Promise<number[]> {
        const watermark = `pr-command-polling:since:${repository.toLowerCase()}`;
        if (!redisClient._store.has(watermark)) redisClient._store.set(watermark, '1');
        await pollForPullRequestComments(pollingOctokit(prComments), repository, 'poll', {
            redisClient: redisClient as never,
            resolveReceiptAuthor,
            PR_FOLLOWUP_TRIGGER_KEYWORDS: [],
            MODEL_LABEL_PATTERN: '^llm-(.+)$',
            readPrOrigins: readPrOriginRegistry,
        });
        const jobs = mockQueueAdd.mock.calls.map(call => (call.arguments as unknown[])[1] as { comments: Array<{ id: number }> });
        return jobs.flatMap(job => job.comments.map(comment => comment.id));
    }

    test('only the verified owner admits actionable comments across independent webhook and polling instances', async t => {
        const owner = 'staging';
        const keys = generateKeyPairSync('ed25519');
        const registryPath = path.join(root, 'test-pr-origins.json');
        const receipt = { host: 'github.com', repositoryId: String(originRepository.id), pullRequestNumber: PR, issuer: owner };
        const message = Buffer.from(JSON.stringify(['propr-pr-origin-v1', receipt.host, receipt.repositoryId, receipt.pullRequestNumber, receipt.issuer]));
        await writeFile(registryPath, JSON.stringify({
            version: 1,
            issuers: [{ id: owner, publicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'), repositories: [receipt.repositoryId] }],
            origins: [{ ...receipt, signature: sign(null, message, keys.privateKey).toString('base64url') }],
        }), { mode: 0o644 });
        const previousPath = process.env.PROPR_PR_ORIGIN_REGISTRY_FILE;
        const previousIdentity = process.env.PROPR_INSTANCE_ID;
        t.after(() => {
            if (previousPath === undefined) delete process.env.PROPR_PR_ORIGIN_REGISTRY_FILE;
            else process.env.PROPR_PR_ORIGIN_REGISTRY_FILE = previousPath;
            if (previousIdentity === undefined) delete process.env.PROPR_INSTANCE_ID;
            else process.env.PROPR_INSTANCE_ID = previousIdentity;
        });
        process.env.PROPR_PR_ORIGIN_REGISTRY_FILE = registryPath;
        process.env.PROPR_INSTANCE_ID = 'production';
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);

        const other = createMockRedis();
        const prose = prCommentEvent('please fix', ALICE);
        const command = prCommentEvent('/review', ALICE);
        const manual = prCommentEvent('please fix this manual PR', ALICE);
        const inline = createWebhookPRReviewCommentCreatedEvent({
            comment: { id: 900, body: 'please fix', user: ALICE }, pullRequest: { number: PR },
        });
        for (const event of [prose, command, inline]) Object.assign(event.repository, originRepository);
        Object.assign(manual.repository, originRepository, { id: 378 });
        command.comment.updated_at = command.comment.created_at;

        for (const event of [prose, command]) {
            assert.deepEqual(await processCommentEvent(event, 'issue_comment', 'other', createConfig(other)), { status: 'ignored', reason: 'foreign_pr_origin' });
        }
        assert.deepEqual(await processCommentEvent(inline, 'pull_request_review_comment', 'other', createConfig(other)), { status: 'ignored', reason: 'foreign_pr_origin' });
        assert.deepEqual(await poll(other, [{ ...prose.comment, user: ALICE }, { ...command.comment, user: ALICE }]), []);
        assert.equal(assigneeReads(), 0);
        assert.equal(github.posted.length, 0);
        assert.equal(other._store.size, 1); // only general polling watermark, no claims or receipts

        assert.equal((await processCommentEvent(manual, 'issue_comment', 'manual', createConfig(other))).status, 'accepted');
        process.env.PROPR_INSTANCE_ID = owner;
        const owningRedis = createMockRedis();
        assert.equal((await processCommentEvent(prose, 'issue_comment', 'owner', createConfig(owningRedis))).status, 'accepted');
        assert.equal((await processCommentEvent(command, 'issue_comment', 'owner', createConfig(owningRedis))).status, 'accepted');
        const polledOnly = prCommentEvent('please fix this from the poll', ALICE);
        await poll(owningRedis, [{ ...polledOnly.comment, user: ALICE }]);
        assert.equal(mockQueueAdd.mock.callCount(), 4); // one manual PR plus three jobs on the owning instance
    });

    for (const repoSpelling of [`${OWNER}/${REPO}`, `${OWNER}/${REPO}`.toUpperCase()]) {
        test(`one /review when a poll of ${repoSpelling} races its webhook`, async () => {
            const redis = createMockRedis();
            const event = prCommentEvent('/review', ALICE);
            event.comment.updated_at = event.comment.created_at;
            // Deliver both copies before either can write the completed receipt.
            let release!: () => void;
            const bothRead = new Promise<void>(resolve => { release = resolve; });
            let reads = 0;
            redis.get.mock.mockImplementation(async (key: string) => {
                const value = redis._store.get(key) ?? null;
                if (key.startsWith('pr-command-processed:')) {
                    if (++reads === 2) release();
                    await bothRead;
                }
                return value;
            });
            await Promise.all([
                processCommentEvent(event, 'issue_comment', 'command-parity', createConfig(redis)),
                poll(redis, [{ ...event.comment, user: ALICE }], repoSpelling),
            ]);
            assert.equal(mockQueueAdd.mock.callCount(), 1);
            const options = (mockQueueAdd.mock.calls[0].arguments as unknown[])[2] as { jobId: string };
            assert.ok(options.jobId.startsWith(`pr-comments-batch-${OWNER}-${REPO}-${PR}-`));
        });
    }

    test('unchanged conditional pages still retry prose after an assignment read outage', async () => {
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);
        github.failRead = true;
        const redis = createMockRedis();
        let unchanged = 0;
        const octokit = {
            ...pollingOctokit([]),
            request: (async (route: string, opts: { headers?: Record<string, string> }) => {
                if (opts.headers?.['if-none-match'] === '"unchanged"') {
                    unchanged++;
                    throw Object.assign(new Error('Not modified'), { status: 304 });
                }
                return { data: route.includes('issue_number') ? [comments[0]] : [], headers: { etag: '"unchanged"' } };
            }) as unknown as NonNullable<Parameters<typeof pollForPullRequestComments>[0]['request']>,
        };
        const config = {
            redisClient: redis as never, resolveReceiptAuthor: async () => BOT_LOGIN,
            PR_FOLLOWUP_TRIGGER_KEYWORDS: [], MODEL_LABEL_PATTERN: '^llm-(.+)$',
        };
        await pollForPullRequestComments(octokit, `${OWNER}/${REPO}`, 'outage', config);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        github.failRead = false;
        await pollForPullRequestComments(octokit, `${OWNER}/${REPO}`, 'recovery', config);
        assert.equal(unchanged, 2);
        assert.equal(mockQueueAdd.mock.callCount(), 1);
    });

    test('repository hints keep an unreadable assignment eligible after the overlap and recheck authenticated receipts', async t => {
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);
        github.failRead = true;
        let now = Date.parse('2026-12-10T12:00:00Z');
        t.mock.method(Date, 'now', () => now);
        const redis = createMockRedis();
        const rawEval = async (script: string, key: string, token: string) => {
            if (redis._store.get(key) !== token) return 0;
            if (script.includes("redis.call('DEL'")) redis._store.delete(key);
            return 1;
        };
        redis.eval.mock.mockImplementation(async (script: string, _keyCount: number, key: string, previous: string, next?: string) => {
            if (!key.startsWith('pr-comment-incremental:')) return rawEval(script, key, previous);
            if ((redis._store.get(key) ?? '') !== previous) return 0;
            redis._store.set(key, next!);
            return 1;
        });
        const paths: string[] = [];
        const recorded = [{ id: 8, body: 'already delivered', user: ALICE, created_at: '2026-12-10T11:59:01Z' },
            { id: 9, body: '8✓', user: { login: BOT_LOGIN, id: 999 }, created_at: '2026-12-10T11:59:01Z' }];
        const candidate = { ...comments[0], created_at: '2026-12-10T11:59:59Z' };
        const octokit = {
            ...pollingOctokit([]),
            request: (async (route: string) => {
                paths.push(route);
                return { data: route.includes('issue_number') ? [candidate, ...recorded] : [], headers: {} };
            }) as unknown as NonNullable<Parameters<typeof pollForPullRequestComments>[0]['request']>,
        };
        const config = {
            redisClient: redis as never, resolveReceiptAuthor: async () => BOT_LOGIN,
            PR_FOLLOWUP_TRIGGER_KEYWORDS: [], MODEL_LABEL_PATTERN: '^llm-(.+)$',
        };

        await pollForPullRequestComments(octokit, `${OWNER}/${REPO}`, 'cold', config);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        const key = [...redis._store.keys()].find(k => k.startsWith('pr-comment-incremental:'))!;
        assert.deepEqual(JSON.parse(redis._store.get(key)!).retry, [PR]);
        paths.length = 0;
        github.failRead = false;
        now += 3 * 60_000;
        await pollForPullRequestComments({ ...octokit }, `${OWNER}/${REPO}`, 'restart', config);
        assert.deepEqual(paths, [
            'GET /repos/{owner}/{repo}/issues/comments', 'GET /repos/{owner}/{repo}/pulls/comments',
            'GET /repos/{owner}/{repo}/issues/{issue_number}/comments', 'GET /repos/{owner}/{repo}/pulls/{pull_number}/comments',
        ]);
        assert.equal(mockQueueAdd.mock.callCount(), 1);
        assert.deepEqual((mockQueueAdd.mock.calls[0].arguments[1] as unknown as { comments: Array<{ id: number }> }).comments.map(x => x.id), [candidate.id]);
        assert.deepEqual(JSON.parse(redis._store.get(key)!).retry, []);
        paths.length = 0;
        now += 60_000;
        await pollForPullRequestComments(octokit, `${OWNER}/${REPO}`, 'quiet', config);
        assert.deepEqual(paths, ['GET /repos/{owner}/{repo}/issues/comments', 'GET /repos/{owner}/{repo}/pulls/comments']);
        assert.equal(mockQueueAdd.mock.callCount(), 1);

        const prior = redis._store.get(key);
        paths.length = 0;
        now += 60_000;
        await assert.rejects(pollForPullRequestComments({
            ...octokit, paginate: async () => { throw new Error('incomplete open PR listing'); },
        }, `${OWNER}/${REPO}`, 'listing-failed', config), /incomplete open PR listing/);
        assert.equal(redis._store.get(key), prior);
        assert.deepEqual(paths, []);
    });

    test('an inline command, conversation command and distinct edits own separate claims and queue IDs', async () => {
        const redis = createMockRedis();
        const event = prCommentEvent('/review', ALICE);
        event.comment.updated_at = event.comment.created_at;
        const inline = createWebhookPRReviewCommentCreatedEvent({
            comment: { id: event.comment.id, body: event.comment.body, user: ALICE }, pullRequest: { number: PR },
        });
        inline.comment.updated_at = event.comment.updated_at;
        await processCommentEvent(inline, 'pull_request_review_comment', 'inline', createConfig(redis));
        await processCommentEvent(event, 'issue_comment', 'issue', createConfig(redis));
        for (const body of ['/review first', '/review second', '/review second']) {
            // GitHub timestamps have second precision. The body disambiguates edits.
            const edited = { ...event, action: 'edited' as const, comment: { ...event.comment, body, updated_at: '2026-12-01T10:01:00Z' } };
            await processCommentEvent(edited, 'issue_comment', 'edited', createConfig(redis));
        }
        const ids = mockQueueAdd.mock.calls.map(call => ((call.arguments as unknown[])[2] as { jobId: string }).jobId);
        assert.equal(ids.length, 4);
        assert.equal(new Set(ids).size, 4);
    });

    test('a poll keeps the configured repository spelling in the job, not the dedup ID', async () => {
        const event = prCommentEvent('/review', ALICE);
        event.comment.updated_at = event.comment.created_at;
        const owner = OWNER.toUpperCase();
        const repo = REPO.toUpperCase();
        await poll(createMockRedis(), [{ ...event.comment, user: ALICE }], `${owner}/${repo}`);
        const [, data, options] = mockQueueAdd.mock.calls[0].arguments as unknown as [string, { repoOwner: string; repoName: string }, { jobId: string }];
        assert.equal(data.repoOwner, owner);
        assert.equal(data.repoName, repo);
        assert.ok(options.jobId.startsWith(`pr-comments-batch-${OWNER}-${REPO}-${PR}-`));
    });

    for (const [command, body, expectedMode] of [
        ['review', '/review', 'review'], ['fix', '/fix tidy', 'fix'], ['validate', '/validate F1', 'validate'],
        ['use', '/use gpt-6.2-astra\nhelp', 'use'], ['switch', '/switch gpt-6.2-astra', null],
        ['merge', '/merge', null], ['scope', '/scope keep logging', null], ['ultrafix', '/ultrafix', 'review'],
    ] as const) {
        for (const transport of ['polling', 'webhook'] as const) {
            test(`${transport} dispatches /${command} as its dedicated operation and deduplicates the other transport`, async () => {
                const redis = createMockRedis();
                const event = prCommentEvent(body, ALICE);
                Object.assign(event.sender, ALICE);
                event.comment.updated_at = event.comment.created_at;
                const polled = [{ ...event.comment, user: ALICE }];
                const webhook = () => processCommentEvent(event, 'issue_comment', 'command-parity', createConfig(redis));
                const polling = () => poll(redis, polled);
                await (transport === 'polling' ? polling() : webhook());
                // Simulate expiry of the old one-day claim before the other transport sees it.
                redis._store.delete(trackingKey(event.comment.id));
                await (transport === 'polling' ? webhook() : polling());
                assert.equal(mockHandleMergeCommand.mock.callCount(), command === 'merge' ? 1 : 0);
                assert.equal(mockQueueAdd.mock.callCount(), expectedMode === null ? 0 : 1);
                if (expectedMode !== null) {
                    const data = mockQueueAdd.mock.calls[0].arguments[1] as { commandMode: string; userId: string };
                    assert.equal(data.commandMode, expectedMode);
                    assert.equal(data.userId, String(ALICE.id));
                }
                if (command === 'scope') assert.equal(github.posted.filter(post => post.body.includes('propr:accepted-request')).length, 1);
                if (command === 'switch') assert.deepEqual(changeLabels.mock.calls.map(call => call.arguments[2]), [['llm-gpt-6.2-astra']]);
            });
            test(`${transport} refuses unassigned /${command} without work`, async () => {
                gateEnabled = true;
                github.assignees.set(PR, [ALICE]);
                const redis = createMockRedis();
                const event = prCommentEvent(body, BOB);
                if (transport === 'polling') await poll(redis, [{ ...event.comment, user: BOB }]);
                else await processCommentEvent(event, 'issue_comment', 'denied', createConfig(redis));
                assert.equal(mockHandleMergeCommand.mock.callCount(), 0);
                assert.equal(mockQueueAdd.mock.callCount(), 0);
                assert.equal(changeLabels.mock.callCount(), 0);
                assert.equal(github.posted.length, 1);
                assert.match(github.posted[0].body, /^@bob /);
            });
        }
    }

    test('a hot-added repository starts at its first poll, not daemon startup, and retains that boundary', async t => {
        const redis = createMockRedis();
        const enabled = Date.now() + 86_400_000;
        const clock = t.mock.method(Date, 'now', () => enabled);
        const repository = `${OWNER}/${REPO}`;
        const key = `pr-command-polling:since:${repository}`;
        const config = {
            redisClient: redis as never, resolveReceiptAuthor: async () => BOT_LOGIN,
            PR_FOLLOWUP_TRIGGER_KEYWORDS: [], MODEL_LABEL_PATTERN: '^llm-(.+)$',
        };
        const before = { ...comments[0], body: '/merge', created_at: new Date(enabled - 3_600_000).toISOString() };
        await pollForPullRequestComments(pollingOctokit([before]), repository, 'first', config);
        assert.equal(redis._store.get(key), String(enabled));
        assert.equal(mockHandleMergeCommand.mock.callCount(), 0);
        const whileOffline = { ...before, id: 2, created_at: new Date(enabled + 3_600_000).toISOString() };
        clock.mock.mockImplementation(() => enabled + 86_400_000);
        await pollForPullRequestComments(pollingOctokit([before, whileOffline]), repository, 'restart', config);
        assert.equal(redis._store.get(key), String(enabled));
        assert.equal(mockHandleMergeCommand.mock.callCount(), 1);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('a failed first GitHub read does not move the start past commands received during the outage', async () => {
        const redis = createMockRedis();
        const repository = `${OWNER}/${REPO}`;
        const key = `pr-command-polling:since:${repository}`;
        await assert.rejects(pollForPullRequestComments({ paginate: async () => { throw new Error('offline'); } }, repository, 'offline', {
            redisClient: redis as never, resolveReceiptAuthor: async () => BOT_LOGIN,
            PR_FOLLOWUP_TRIGGER_KEYWORDS: [], MODEL_LABEL_PATTERN: '^llm-(.+)$',
        }), /offline/);
        assert.ok(redis._store.has(key));
    });

    for (const first of ['polling', 'webhook'] as const) {
        test(`${first} explains a mixed-case command once instead of merging or starting a prose job`, async () => {
            const redis = createMockRedis();
            const event = prCommentEvent('/Merge', ALICE);
            event.comment.updated_at = event.comment.created_at;
            const polling = () => poll(redis, [{ ...event.comment, user: ALICE }]);
            const webhook = () => processCommentEvent(event, 'issue_comment', 'case-check', createConfig(redis));
            await (first === 'polling' ? polling() : webhook());
            assert.equal(github.posted.length, 1);
            assert.match(github.posted[0].body, /did not start a run.*\/Merge/);
            await (first === 'polling' ? webhook() : polling());
            assert.equal(github.posted.length, 1);
            assert.equal(mockHandleMergeCommand.mock.callCount(), 0);
            assert.equal(mockQueueAdd.mock.callCount(), 0);
        });
    }

    test('polling does not repost a /scope usage reply after the transient claim expires', async () => {
        const redis = createMockRedis();
        const original = { ...comments[0], body: '/scope' };
        await poll(redis, [original]);
        redis._store.delete(trackingKey(original.id));
        await poll(redis, [original]);
        assert.equal(github.posted.length, 1);
        assert.match(github.posted[0].body, /did not record a scope decision/);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('polling does not retroactively execute commands from before the first tracked cycle', async () => {
        const redis = createMockRedis();
        const key = `pr-command-polling:since:${OWNER}/${REPO}`;
        redis._store.set(key, String(Date.parse('2026-10-10T00:00:00Z')));
        await poll(redis, [{ ...comments[0], body: '/merge' }]);
        assert.equal(mockHandleMergeCommand.mock.callCount(), 0);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('polling never attributes an edited command to its original author or queues it as prose', async () => {
        const edited = { ...comments[0], body: '/merge', updated_at: '2026-10-09T10:01:00Z' };
        await poll(createMockRedis(), [edited]);
        assert.equal(mockHandleMergeCommand.mock.callCount(), 0);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('an unknown command is explained once and never billed or dispatched as prose', async () => {
        const redis = createMockRedis();
        const event = prCommentEvent('/merg', ALICE);
        await poll(redis, [{ ...event.comment, user: ALICE }]);
        const repeated = await processCommentEvent(event, 'issue_comment', 'duplicate', createConfig(redis));
        assert.equal(repeated.reason, 'duplicate_delivery');
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        assert.equal(github.posted.length, 1);
        assert.match(github.posted[0].body, /did not start a run.*not a built-in or enabled plugin/);
    });

    test('after Redis expiry, unresolved App identity defers history; recovery consumes only its own exact receipt', async () => {
        useRealAuthorFilter = true;
        const original = comments[0];
        const bot = { id: 501, login: 'custom-self-hosted[bot]', type: 'Bot' as const };
        const history = [
            original,
            { id: 20, body: '_Processing comment ID: 1✓_\n<!-- propr:work-evidence phase=completed trigger-comment-ids=1 -->', user: bot, created_at: original.created_at },
            { ...comments[1], id: 21, user: { ...bot, login: 'some-other[bot]' }, body: '2✓' },
            { ...comments[2], id: 22, user: bot, body: '13✓' },
            comments[1], comments[2],
        ];
        const redis = createMockRedis();
        const repository = `${OWNER}/${REPO}`;
        assert.deepEqual(await poll(redis, history, repository, async () => { throw new Error('GitHub unavailable'); }), []);
        assert.deepEqual([...redis._store.keys()], [`pr-command-polling:since:${repository}`]);
        assert.deepEqual(await poll(redis, history, repository, async () => bot.login), [2, 3]);
    });

    test('polling leaves a goal resource placeholder inert on an opted-in PR', async () => {
        assert.deepEqual(await poll(createMockRedis(), [{ id: 1, body: '<!-- propr-parent-execution-pending -->', user: ALICE, created_at: '2026-10-09T10:00:00Z' }]), []);
    });

    for (const copied of [false, true]) {
        test(`polling ${copied ? 'rejects a copied' : 'retains a valid'} signed parent association`, async () => {
            process.env.SYSTEM_TASK_SECRET = 'polling-parent-regression-root';
            const nonce = 'c'.repeat(40);
            const marker = parentExecutionMarker(nonce, { repoOwner: OWNER, repoName: REPO, number: PR, commentId: 1 });
            const id = copied ? 2 : 1;
            assert.deepEqual(await poll(createMockRedis(), [{ id, body: `please fix\n${marker}`, user: ALICE, created_at: '2026-10-09T10:00:00Z' }]), [id]);
            const queued = mockQueueAdd.mock.calls[0].arguments[1] as Parameters<typeof parentScopeFromCommentJob>[0] & { comments: Parameters<typeof parentScopeFromCommentJob>[1] };
            assert.equal(queued.agentAdmissionParent, copied ? undefined : `goal:${nonce}`);
            assert.equal(parentScopeFromCommentJob(queued, queued.comments), copied ? undefined : `goal:${nonce}`);
        });
    }

    test('a /scope comment never starts follow-up work from polling; the plain comment beside it still does', async () => {
        const scopeDecision = { id: 1, body: '/scope The retry cap moves to a separate PR.', user: ALICE, created_at: '2026-10-09T10:00:00Z' };
        const followUp = { id: 2, body: 'please also fix the lint errors', user: ALICE, created_at: '2026-10-09T10:01:00Z' };
        assert.deepEqual(await poll(createMockRedis(), [scopeDecision, followUp]), [2]);
    });

    test('a status comment with an ignore keyword is never queued; a genuine follow-up from the same account still is', async () => {
        ignoreKeywords = ['deployment closed**'];
        const status = { id: 1, body: `**PR ${PR} deployment closed**`, user: ALICE, created_at: '2026-10-09T10:00:00Z' };
        const followUp = { id: 2, body: 'please also fix the lint errors', user: ALICE, created_at: '2026-10-09T10:01:00Z' };
        assert.deepEqual(await poll(createMockRedis(), [status]), []);
        assert.deepEqual(await poll(createMockRedis(), [status, followUp]), [2]);
    });

    test('gate off: queues every comment and adds no assignee read', async () => {
        github.assignees.set(PR, [ALICE]);
        assert.deepEqual(await poll(createMockRedis()), [1, 2, 3]);
        assert.equal(assigneeReads(), 0);
    });

    test('gate on, unassigned pull request: queues every comment', async () => {
        gateEnabled = true;
        assert.deepEqual(await poll(createMockRedis()), [1, 2, 3]);
        assert.equal(assigneeReads(), 1);
    });

    test('gate on, assigned to A: queues only A, reads once per pull request, tells B once', async () => {
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);
        const redisClient = createMockRedis();
        assert.deepEqual(await poll(redisClient), [1]);
        assert.equal(assigneeReads(), 1);
        assert.equal(mockLoadFollowupRequiresAssignment.mock.callCount(), 1);
        assert.equal(github.posted.length, 1);
        assert.equal(redisClient._store.has(trackingKey(2)), false);

        // A later poll still refuses B's comments without a second notice.
        mockQueueAdd.mock.resetCalls();
        assert.deepEqual(await poll(redisClient), []);
        assert.equal(github.posted.length, 1);
    });

    test('a refused comment is dropped for good, as on the webhook path', async () => {
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);
        const redisClient = createMockRedis();
        const fromBob = comments.filter(comment => comment.user === BOB);
        assert.deepEqual(await poll(redisClient, fromBob), []);
        assert.equal(assigneeReads(), 1);
        assert.ok(redisClient._store.has(`pr-comment-refused:${OWNER}:${REPO}:${PR}:2`));
        assert.ok(redisClient._store.has(`pr-comment-refused:${OWNER}:${REPO}:${PR}:3`));
        assert.equal(redisClient._store.has(trackingKey(2)), false);

        // Later polls skip the refused comments without asking GitHub again.
        assert.deepEqual(await poll(redisClient, fromBob), []);
        assert.equal(assigneeReads(), 1);

        // Assigning B afterwards does not queue the comments refused earlier...
        github.assignees.set(PR, [ALICE, BOB]);
        assert.deepEqual(await poll(redisClient, fromBob), []);
        // ...and neither does switching the gate off.
        gateEnabled = false;
        assert.deepEqual(await poll(redisClient, fromBob), []);

        // B's next comment is a new one, and goes through.
        gateEnabled = true;
        assert.deepEqual(await poll(redisClient, [...fromBob, { id: 4, body: 'now assigned', user: BOB, created_at: '2026-10-09T10:03:00Z' }]), [4]);
    });

    test('a refusal that cannot be recorded is asked about again on the next poll', async () => {
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);
        const redisClient = createMockRedis();
        const fromBob = comments.filter(comment => comment.user === BOB);
        redisClient.setex.mock.mockImplementation(async () => { throw new Error('Redis unavailable'); });
        assert.deepEqual(await poll(redisClient, fromBob), []);
        redisClient.setex.mock.restore();
        // Not recorded, so not definitive: nobody was told it was refused.
        assert.equal(github.posted.length, 0);
        github.assignees.set(PR, [ALICE, BOB]);
        assert.deepEqual(await poll(redisClient, fromBob), [2, 3]);
    });

    test('a comment refused on the webhook is not queued by a later poll once its author is assigned', async () => {
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);
        const redisClient = createMockRedis();
        const event = prCommentEvent('please fix', BOB);
        assert.deepEqual(await processCommentEvent(event, 'issue_comment', 'x1', createConfig(redisClient)), { status: 'ignored', reason: 'author_not_assigned' });

        github.assignees.set(PR, [ALICE, BOB]);
        const readsBefore = assigneeReads();
        const sameComment = { id: event.comment.id, body: 'please fix', user: BOB, created_at: '2026-10-09T10:01:00Z' };
        assert.deepEqual(await poll(redisClient, [sameComment]), []);
        assert.equal(assigneeReads(), readsBefore);
        assert.deepEqual(await poll(redisClient, [sameComment, { id: 5, body: 'now assigned', user: BOB, created_at: '2026-10-09T10:02:00Z' }]), [5]);
    });

    for (const body of ['please fix', '/fix']) {
        test(`a "${body}" refused by a poll is not started by a webhook delivery of the same comment`, async () => {
            gateEnabled = true;
            github.assignees.set(PR, [ALICE]);
            const redisClient = createMockRedis();
            const event = prCommentEvent(body, BOB);
            assert.deepEqual(await poll(redisClient, [{ id: event.comment.id, body, user: BOB, created_at: '2026-10-09T10:01:00Z' }]), []);
            assert.ok(redisClient._store.has(refusedKey(event.comment.id)));

            github.assignees.set(PR, [ALICE, BOB]);
            assert.deepEqual(await processCommentEvent(event, 'issue_comment', 'x2', createConfig(redisClient)), { status: 'ignored', reason: 'author_not_assigned' });
            assert.equal(mockQueueAdd.mock.callCount(), 0);
            assert.equal(redisClient._store.has(trackingKey(event.comment.id)), false);
        });
    }

    describe('when the configured repository is spelled in a different case than the webhook payload', () => {
        const upperRepository = `${OWNER.toUpperCase()}/${REPO.toUpperCase()}`;

        test('a comment refused on the webhook is not queued by a poll of the upper-case repository once its author is assigned', async () => {
            gateEnabled = true;
            github.assignees.set(PR, [ALICE]);
            const redisClient = createMockRedis();
            const event = prCommentEvent('please fix', BOB);
            assert.deepEqual(await processCommentEvent(event, 'issue_comment', 'x3', createConfig(redisClient)), { status: 'ignored', reason: 'author_not_assigned' });
            assert.ok(redisClient._store.has(refusedKey(event.comment.id)));

            github.assignees.set(PR, [ALICE, BOB]);
            const sameComment = { id: event.comment.id, body: 'please fix', user: BOB, created_at: '2026-10-09T10:01:00Z' };
            assert.deepEqual(await poll(redisClient, [sameComment], upperRepository), []);
            assert.equal(mockQueueAdd.mock.callCount(), 0);

            // A new comment from the now-assigned author still goes through.
            assert.deepEqual(await poll(redisClient, [sameComment, { id: 6, body: 'now assigned', user: BOB, created_at: '2026-10-09T10:02:00Z' }], upperRepository), [6]);
        });

        for (const body of ['please fix', '/fix']) {
            test(`a "${body}" refused by a poll of the upper-case repository is not started by a webhook delivery of the same comment`, async () => {
                gateEnabled = true;
                github.assignees.set(PR, [ALICE]);
                const redisClient = createMockRedis();
                const event = prCommentEvent(body, BOB);
                assert.deepEqual(await poll(redisClient, [{ id: event.comment.id, body, user: BOB, created_at: '2026-10-09T10:01:00Z' }], upperRepository), []);
                // One canonical record, whichever spelling refused it.
                assert.deepEqual([...redisClient._store.keys()].filter(key => key.startsWith('pr-comment-refused:')), [refusedKey(event.comment.id)]);

                github.assignees.set(PR, [ALICE, BOB]);
                assert.deepEqual(await processCommentEvent(event, 'issue_comment', 'x4', createConfig(redisClient)), { status: 'ignored', reason: 'author_not_assigned' });
                assert.equal(mockQueueAdd.mock.callCount(), 0);
                assert.equal(redisClient._store.has(trackingKey(event.comment.id)), false);
            });
        }

        const noticeKeys = (redisClient: MockRedis) => [...redisClient._store.keys()].filter(key => key.startsWith('followup-assignment-notice:'));

        test('two refused comments from one author, on the webhook then a poll of the upper-case repository, explain once', async () => {
            gateEnabled = true;
            github.assignees.set(PR, [ALICE]);
            const redisClient = createMockRedis();
            const event = prCommentEvent('please fix', BOB);
            assert.deepEqual(await processCommentEvent(event, 'issue_comment', 'n1', createConfig(redisClient)), { status: 'ignored', reason: 'author_not_assigned' });
            assert.equal(github.posted.length, 1);

            const another = { id: event.comment.id + 1000, body: 'please fix this too', user: BOB, created_at: '2026-10-09T10:05:00Z' };
            assert.deepEqual(await poll(redisClient, [another], upperRepository), []);
            assert.ok(redisClient._store.has(refusedKey(another.id)));
            assert.equal(github.posted.length, 1);
            assert.deepEqual(noticeKeys(redisClient), [`followup-assignment-notice:${OWNER.toLowerCase()}:${REPO.toLowerCase()}:${PR}:${BOB.login.toLowerCase()}`]);
        });

        test('two refused comments from one author, on a poll of the upper-case repository then the webhook, explain once', async () => {
            gateEnabled = true;
            github.assignees.set(PR, [ALICE]);
            const redisClient = createMockRedis();
            const event = prCommentEvent('/fix', BOB);
            const polled = { id: event.comment.id + 1000, body: 'please fix', user: BOB, created_at: '2026-10-09T10:05:00Z' };
            assert.deepEqual(await poll(redisClient, [polled], upperRepository), []);
            assert.equal(github.posted.length, 1);

            assert.deepEqual(await processCommentEvent(event, 'issue_comment', 'n2', createConfig(redisClient)), { status: 'ignored', reason: 'author_not_assigned' });
            assert.ok(redisClient._store.has(refusedKey(event.comment.id)));
            assert.equal(github.posted.length, 1);
            assert.equal(noticeKeys(redisClient).length, 1);

            // The shared notice does not hold back the now-assigned author's next comment.
            github.assignees.set(PR, [ALICE, BOB]);
            assert.deepEqual(await poll(redisClient, [polled, { id: polled.id + 1, body: 'now assigned', user: BOB, created_at: '2026-10-09T10:06:00Z' }], upperRepository), [polled.id + 1]);
        });

        test('a failed live read through the upper-case repository records no refusal and proceeds after the outage', async () => {
            gateEnabled = true;
            github.assignees.set(PR, [ALICE]);
            github.failRead = true;
            const redisClient = createMockRedis();
            assert.deepEqual(await poll(redisClient, comments, upperRepository), []);
            assert.deepEqual([...redisClient._store.keys()].filter(key => key.startsWith('pr-comment-refused:')), []);

            github.failRead = false;
            assert.deepEqual(await poll(redisClient, comments, upperRepository), [1]);
        });
    });

    test('a failed live read queues nothing and is asked about again on the next poll', async () => {
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);
        github.failRead = true;
        const redisClient = createMockRedis();
        assert.deepEqual(await poll(redisClient), []);
        assert.equal(github.posted.length, 0);
        assert.deepEqual([...redisClient._store.keys()].filter(key => key.startsWith('pr-comment-refused:')), []);

        github.failRead = false;
        assert.deepEqual(await poll(redisClient), [1]);
    });
    describe('with ProPR\'s bot whitelisted and the real author filter', () => {
        const BOT: GitHubUser = { id: 999, login: BOT_LOGIN };
        const ciFollowup = failureReport();
        before(async () => {
            await actualConfigManager.saveSettings({ github_user_whitelist: ['alice', 'bob', BOT_LOGIN] });
            await loadSettingsFromConfig();
        });

        beforeEach(() => {
            useRealAuthorFilter = true;
            gateEnabled = true;
            github.assignees.set(PR, [ALICE]);
        });

        after(async () => {
            useRealAuthorFilter = false;
            await actualConfigManager.saveSettings({ github_user_whitelist: [] });
            await loadSettingsFromConfig();
        });

        for (const [name, body] of [['CI-failure follow-up', ciFollowup], ['/ultrafix', '/ultrafix']]) {
            test(`a system ${name} on a pull request assigned to A is queued, not refused`, async () => {
                const redisClient = createMockRedis();
                const queued = await poll(redisClient, [{ id: 10, body, user: BOT, created_at: '2026-10-09T10:00:00Z' }]);
                assert.deepEqual(queued, [10]);
                // Unlike a prose job, a real Ultrafix start posts its own acknowledgement.
                assert.equal(github.posted.length, body === '/ultrafix' ? 1 : 0);
                assert.equal(mockLoggerInstance.info.mock.calls.some(call => call.arguments[1] === 'Follow-up comment refused by the assignment gate'), false);
            });
        }

        test('polling checks the configured label before collecting; the ordinary fallback retains provenance but not control markers', async () => {
            const created = '2026-10-09T10:00:00Z';
            const fixture = { id: 15, body: ciFollowup, user: { ...BOT, type: 'Bot' }, created_at: created, updated_at: created,
                issue_url: `https://api.github.com/repos/${OWNER}/${REPO}/issues/${PR}` };
            const collect = mock.fn(async () => false);
            const run = async () => {
                const redisClient = createMockRedis();
                redisClient._store.set(`pr-command-polling:since:${OWNER}/${REPO}`, '1');
                await pollForPullRequestComments(pollingOctokit([fixture]), `${OWNER}/${REPO}`, 'poll', {
                    redisClient: redisClient as never, resolveReceiptAuthor: async () => BOT_LOGIN, PR_FOLLOWUP_TRIGGER_KEYWORDS: [],
                    MODEL_LABEL_PATTERN: '^llm-(.+)$', collectAutomaticCiReport: collect,
                });
            };
            ownershipLabels = ['AI'];
            await run();
            assert.equal(collect.mock.callCount(), 0);
            assert.equal(mockQueueAdd.mock.callCount(), 0);
            ownershipLabels = ['AI', 'propr'];
            await run();
            assert.equal(collect.mock.callCount(), 1);
            const job = (mockQueueAdd.mock.calls[0].arguments as unknown[])[1] as { comments: Array<{ ciRequestOrigin?: string; body: string }> };
            assert.equal(job.comments[0].ciRequestOrigin, 'automatic');
            assert.doesNotMatch(job.comments[0].body, /<!-- propr:ci-failure-followup/);
        });

        test('a whitelisted app CI report cannot be picked up by polling without the configured PR label', async () => {
            ownershipLabels = ['AI'];
            assert.deepEqual(await poll(createMockRedis(), [{ id: 15, body: ciFollowup, user: BOT, created_at: '2026-10-09T10:00:00Z' }]), []);
        });

        test('a plain comment from ProPR\'s whitelisted bot is refused without a notice addressed to itself', async () => {
            const queued = await poll(createMockRedis(), [{ id: 12, body: 'ProPR status update', user: BOT, created_at: '2026-10-09T10:00:00Z' }]);
            assert.deepEqual(queued, []);
            assert.equal(github.posted.length, 0);
        });

        test('the system marker from a person is not an exemption', async () => {
            const queued = await poll(createMockRedis(), [{ id: 11, body: ciFollowup, user: BOB, created_at: '2026-10-09T10:00:00Z' }]);
            assert.deepEqual(queued, []);
            assert.equal(github.posted.length, 1);
            assert.match(github.posted[0].body, /^@bob /);
        });
    });
});
