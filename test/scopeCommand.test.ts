/**
 * `/scope <text>` records an owner's scope decision through a ProPR
 * acknowledgement and never starts an agent run (issue #4017). These tests
 * drive the real webhook intake (`processCommentEvent`) against a fake GitHub,
 * then feed what ProPR posted back to the review evidence collector, so the
 * acknowledgement is proven to bind the decision the way reviews read it.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, mock, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { UnrecoverableError } from 'bullmq';
import { createWebhookIssueCommentCreatedEvent } from './testHelpers.js';

const root = await mkdtemp(path.join(tmpdir(), 'scope-command-'));
process.env.DATA_DIR = root;
process.env.DB_FILENAME = path.join(root, 'core.sqlite');
process.env.GIT_CLONES_BASE_PATH = path.join(root, 'clones');
process.env.NODE_ENV = 'test';

// ========== Fake GitHub ==========

type GitHubUser = { id: number; login: string };
const ALICE: GitHubUser = { id: 101, login: 'alice' };
const BOB: GitHubUser = { id: 202, login: 'bob' };
const BOT_LOGIN = 'propr-dev[bot]';

const github = {
    assignees: new Map<number, GitHubUser[]>(),
    failPost: false,
    posted: [] as Array<{ issue_number: number; body: string }>,
};

const mockRequest = mock.fn(async (route: string, parameters: Record<string, unknown> = {}) => {
    if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}') {
        const number = Number(parameters.issue_number);
        return { data: { number, assignees: (github.assignees.get(number) ?? []).map(user => ({ ...user, avatar_url: null })) } };
    }
    if (route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments') {
        if (github.failPost) throw Object.assign(new Error('Forbidden'), { status: 403 });
        github.posted.push({ issue_number: Number(parameters.issue_number), body: String(parameters.body) });
        return { data: { id: 1 } };
    }
    if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments') {
        // What ProPR posted, as GitHub lists it: ProPR's acknowledgements are durable evidence.
        const number = Number(parameters.issue_number);
        const perPage = Number(parameters.per_page ?? 30);
        const page = Number(parameters.page ?? 1);
        const listed = github.posted
            .filter(posted => posted.issue_number === number)
            .map((posted, index) => ({ id: 90000 + index, user: { login: BOT_LOGIN, type: 'Bot' }, body: posted.body }));
        return { data: listed.slice((page - 1) * perPage, page * perPage) };
    }
    if (route.includes('/comments')) return { data: [] };
    return { data: { head: { ref: 'feature-branch' }, labels: [{ name: 'AI' }] } };
});
const mockOctokit = { request: mockRequest, paginate: mock.fn(async () => []) };

// ========== Module mocks ==========

let gateEnabled = false;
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
        ErrorCode: { JobNotExist: -1, JobNotInState: -3 },
        UnrecoverableError,
        Job: class {},
        Queue: function Queue() {
            return {
                add: mockQueueAdd,
                close: mock.fn(),
                on: mock.fn(),
                getActive: mock.fn(async () => []),
                getWaiting: mock.fn(async () => []),
                getDelayed: mock.fn(async () => []),
                getJobs: mock.fn(async () => []),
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
await mock.module('../packages/core/src/utils/logger.js', {
    defaultExport: { ...mockLoggerInstance, withCorrelation: mock.fn(() => mockLoggerInstance) },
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
        loadFollowupIgnoreKeywords: mock.fn(async () => []),
        hasValidTriggerLabel: mock.fn(async (labels: Array<{ name: string } | string>) => (labels ?? []).some(l => (typeof l === 'string' ? l : l.name) === 'AI')),
    },
});

const actualCommentFilters = await import('../packages/core/src/utils/commentFilters.js');
// ProPR's own comments are filtered, as the real author filter does by default.
const mockFilterCommentByAuthor = mock.fn((author: string) => ({ shouldFilter: author === BOT_LOGIN }));
await mock.module('../packages/core/src/utils/commentFilters.js', {
    namedExports: {
        filterCommentByAuthor: mockFilterCommentByAuthor,
        checkCommentTrigger: mock.fn(() => ({ isTriggered: true })),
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
await mock.module('../packages/core/src/webhook/mergeConflictDetector.js', {
    namedExports: {
        handleMergeCommand: mock.fn(async () => {}),
        handlePullRequestConflictDetection: mock.fn(async () => {}),
        handlePushConflictDetection: mock.fn(async () => {}),
    },
});

// ========== Modules under test ==========

const { runMigrations, closeConnection } = await import('../packages/core/src/db/connection.js');
const { shutdownQueue } = await import('../packages/core/src/queue/taskQueue.js');
const { processCommentEvent, setUltrafixDeps } = await import('../packages/core/src/webhook/commentEventHandler.js');
const { SCOPE_USAGE_REPLY, SCOPE_EDITED_REPLY, scopeBodyDigest, scopeRecordedKey, acknowledgedScopeDigests, handleScopeCommand } = await import('../packages/core/src/webhook/scopeCommand.js');
const { collectFollowupRequestEvidence } = await import('../src/jobs/reviewFollowupRequests.js');
const { acceptedRequestDigest } = await import('../src/shared/workEvidenceMarker.js');
const { receiptConsumesRequest } = await import('../src/jobs/requestReceipts.js');
const mockInvalidateAutomaticWork = mock.fn(async () => ({ workEpoch: 1, hadAutomaticWork: false }));
setUltrafixDeps({
    loadUltrafixRatingGoal: async () => 7,
    loadUltrafixMaxCycles: async () => 5,
    loadUltrafixPauseSeconds: async () => 60,
    loadPrReviewModel: async () => '',
    startLoop: async () => ({ state: {}, initialAction: 'review' as const }),
    clearStateIfCurrent: async () => true,
    hasAutomaticWork: async () => false,
    reserveAutomaticWork: async () => 1,
    invalidateAutomaticWork: mockInvalidateAutomaticWork,
    getPendingReviewState: async () => ({ hasPendingReview: false }),
});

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
        rpush: mock.fn(async () => {}),
        expire: mock.fn(async () => {}),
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
let nextCommentId = 5000;

function prCommentEvent(body: string, author: GitHubUser, id = nextCommentId++) {
    const event = createWebhookIssueCommentCreatedEvent({
        comment: { id, body, user: author },
        issue: { number: PR, labels: [{ name: 'AI' }] },
    });
    (event.issue as Record<string, unknown>).pull_request = { url: `https://api.github.com/repos/${OWNER}/${REPO}/pulls/${PR}` };
    return event;
}

/** The same comment as GitHub delivers it after an edit. */
function editedEvent(event: ReturnType<typeof prCommentEvent>, body: string) {
    return { ...event, action: 'edited', comment: { ...event.comment, body, updated_at: '2026-12-05T11:00:00Z' } } as typeof event;
}

/** The PR's comments as a review reads them: the person's comment plus everything ProPR posted. */
function reviewComments(event: ReturnType<typeof prCommentEvent>) {
    return [
        { id: event.comment.id, user: { login: event.comment.user.login, type: 'User' }, body: event.comment.body, created_at: event.comment.created_at },
        ...github.posted.map((posted, index) => ({ id: 90000 + index, user: { login: BOT_LOGIN, type: 'Bot' }, body: posted.body, created_at: '2026-12-05T10:00:05Z' })),
    ];
}

beforeEach(() => {
    gateEnabled = false;
    github.assignees.clear();
    github.failPost = false;
    github.posted = [];
    mockQueueAdd.mock.resetCalls();
    mockInvalidateAutomaticWork.mock.resetCalls();
});

// ========== Tests ==========

describe('/scope through webhook intake', () => {
    test('an authorized /scope is acknowledged, starts no task, and binds the decision for reviews', async () => {
        const event = prCommentEvent('/scope Remove the derived image from this PR.', ALICE);
        const disposition = await processCommentEvent(event, 'issue_comment', 's1', createConfig());

        assert.equal(disposition.status, 'accepted');
        assert.equal(mockQueueAdd.mock.callCount(), 0, 'no agent job is queued');
        assert.equal(mockInvalidateAutomaticWork.mock.callCount(), 0, 'a scope decision does not fence Ultrafix work');
        assert.equal(github.posted.length, 1);
        const [ack] = github.posted;
        assert.equal(ack.issue_number, PR);
        assert.match(ack.body, /Scope decision recorded\*\* from @alice/);
        assert.ok(ack.body.includes('> Remove the derived image from this PR.'));
        assert.ok(ack.body.endsWith(
            `<!-- propr:work-evidence phase=completed trigger-comment-ids=${event.comment.id} -->\n`
            + `<!-- propr:accepted-request comment-id=${event.comment.id} body-sha256=${acceptedRequestDigest(event.comment.body)} -->`,
        ));
        // A receipt that consumed the comment, so polling never reads it as a pending request.
        assert.ok(receiptConsumesRequest(ack.body, event.comment.id));

        const evidence = collectFollowupRequestEvidence(reviewComments(event), BOT_LOGIN);
        assert.deepEqual(evidence, {
            requests: [{ commentId: event.comment.id, createdAt: event.comment.created_at, requester: 'alice', text: 'Remove the derived image from this PR.', kind: 'scope' }],
            unverified: [],
        });
    });

    test('the decision continues onto the lines below the command', async () => {
        const event = prCommentEvent('/scope F17 is not required:\nrenames after a direct commit are out of scope.', ALICE);
        await processCommentEvent(event, 'issue_comment', 's2', createConfig());
        const { requests } = collectFollowupRequestEvidence(reviewComments(event), BOT_LOGIN);
        assert.equal(requests[0].text, 'F17 is not required:\nrenames after a direct commit are out of scope.');
        assert.ok(github.posted[0].body.includes('> F17 is not required:\n> renames after a direct commit are out of scope.'));
    });

    test('a redelivery does not acknowledge the decision twice', async () => {
        const redisClient = createMockRedis();
        const event = prCommentEvent('/scope The retry cap moves to a separate PR.', ALICE);
        await processCommentEvent(event, 'issue_comment', 's3', createConfig(redisClient));
        assert.deepEqual(await processCommentEvent(event, 'issue_comment', 's4', createConfig(redisClient)), { status: 'ignored', reason: 'duplicate_delivery' });
        assert.equal(github.posted.length, 1);
    });

    test('/scope with no text is refused with a usage reply and records nothing', async () => {
        const event = prCommentEvent('/scope', ALICE);
        await processCommentEvent(event, 'issue_comment', 's5', createConfig());
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        assert.equal(github.posted.length, 1);
        assert.equal(github.posted[0].body, `@alice ${SCOPE_USAGE_REPLY}`);
        assert.ok(!github.posted[0].body.includes('propr:work-evidence'));
        assert.deepEqual(collectFollowupRequestEvidence(reviewComments(event), BOT_LOGIN), { requests: [], unverified: [] });
    });

    test('/scope from an author the assignment gate refuses gets the gate\'s refusal and records nothing', async () => {
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);
        const event = prCommentEvent('/scope Remove the derived image from this PR.', BOB);
        const disposition = await processCommentEvent(event, 'issue_comment', 's6', createConfig());
        assert.deepEqual(disposition, { status: 'ignored', reason: 'author_not_assigned' });
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        assert.equal(github.posted.length, 1);
        assert.match(github.posted[0].body, /^@bob ProPR only starts follow-up work on this pull request for people assigned to it/);
        assert.deepEqual(collectFollowupRequestEvidence(reviewComments(event), BOT_LOGIN), { requests: [], unverified: [] });
    });

    test('/scope from an assigned author is recorded with the gate on', async () => {
        gateEnabled = true;
        github.assignees.set(PR, [ALICE]);
        const event = prCommentEvent('/scope Criterion 3 means every issue in the epic\'s execution.', ALICE);
        assert.equal((await processCommentEvent(event, 'issue_comment', 's7', createConfig())).status, 'accepted');
        assert.equal(collectFollowupRequestEvidence(reviewComments(event), BOT_LOGIN).requests.length, 1);
    });

    test('/scope from a filtered author is ignored like any other command', async () => {
        const event = prCommentEvent('/scope Drop the migration.', { id: 999, login: BOT_LOGIN });
        assert.deepEqual(await processCommentEvent(event, 'issue_comment', 's8', createConfig()), { status: 'ignored', reason: 'filtered_author' });
        assert.equal(github.posted.length, 0);
    });

    test('editing an acknowledged /scope unbinds it, says so once, and is not recorded again', async () => {
        const redisClient = createMockRedis();
        const event = prCommentEvent('/scope Remove the derived image from this PR.', ALICE);
        await processCommentEvent(event, 'issue_comment', 's9', createConfig(redisClient));
        const ack = github.posted[0].body;

        // An edit withdraws the comment's processed claim before re-processing it (see handleCommentEdited).
        const edited = editedEvent(event, '/scope Remove the derived image and the thumbnails from this PR.');
        redisClient._store.delete(`pr-comment-processed:${OWNER}:${REPO}:${PR}:${event.comment.id}`);
        await processCommentEvent(edited, 'issue_comment', 's10', createConfig(redisClient));
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        assert.equal(github.posted.length, 2);
        assert.equal(github.posted[1].body, `@alice ${SCOPE_EDITED_REPLY}`);

        const afterEdit = [
            { id: event.comment.id, user: { login: 'alice', type: 'User' }, body: edited.comment.body, created_at: event.comment.created_at },
            { id: 90000, user: { login: BOT_LOGIN, type: 'Bot' }, body: ack, created_at: '2026-12-05T10:00:05Z' },
        ];
        assert.deepEqual(collectFollowupRequestEvidence(afterEdit, BOT_LOGIN), {
            requests: [], unverified: [{ commentId: event.comment.id, reason: 'edited' }],
        });

        // A second edit stays quiet.
        redisClient._store.delete(`pr-comment-processed:${OWNER}:${REPO}:${PR}:${event.comment.id}`);
        await processCommentEvent(editedEvent(event, '/scope Something else.'), 'issue_comment', 's11', createConfig(redisClient));
        assert.equal(github.posted.length, 2);
    });

    test('a failed usage reply can be retried, but the posted refusal survives claim expiry', async () => {
        const redis = createMockRedis();
        const event = prCommentEvent('/scope', ALICE);
        const key = `pr-comment-processed:${OWNER}:${REPO}:${PR}:${event.comment.id}`;
        github.failPost = true;
        await processCommentEvent(event, 'issue_comment', 'failed-usage', createConfig(redis));
        assert.equal(github.posted.length, 0);
        redis._store.delete(key);
        github.failPost = false;
        await processCommentEvent(event, 'issue_comment', 'retry-usage', createConfig(redis));
        assert.equal(github.posted.length, 1);
        redis._store.delete(key);
        const repeat = await processCommentEvent(event, 'issue_comment', 'repeat-usage', createConfig(redis));
        assert.equal(repeat.reason, 'duplicate_delivery');
        assert.equal(github.posted.length, 1);
    });

    test('a refused empty /scope edited to add the decision is recorded as it now reads', async () => {
        const redisClient = createMockRedis();
        const event = prCommentEvent('/scope', ALICE);
        await processCommentEvent(event, 'issue_comment', 's12', createConfig(redisClient));
        redisClient._store.delete(`pr-comment-processed:${OWNER}:${REPO}:${PR}:${event.comment.id}`);
        const edited = editedEvent(event, '/scope The retry cap moves to a separate PR.');
        await processCommentEvent(edited, 'issue_comment', 's13', createConfig(redisClient));
        assert.equal(github.posted.length, 2);
        assert.ok(github.posted[1].body.includes(`body-sha256=${acceptedRequestDigest(edited.comment.body)}`));
    });

    test('a plain scope comment without the command is an ordinary follow-up, as before', async () => {
        const event = prCommentEvent('Scope change: remove the derived image from this PR', ALICE);
        assert.equal((await processCommentEvent(event, 'issue_comment', 's14', createConfig())).status, 'accepted');
        assert.equal(mockQueueAdd.mock.callCount(), 1, 'the plain comment starts follow-up work');
        assert.ok(!github.posted.some(posted => posted.body.includes('Scope decision recorded')));
    });

    test('an attempt interrupted before its acknowledgement posted is retried once its claim lapses', async () => {
        const redisClient = createMockRedis();
        const event = prCommentEvent('/scope Remove the derived image from this PR.', ALICE);
        const claimKey = `pr-comment-processed:${OWNER}:${REPO}:${PR}:${event.comment.id}`;
        const recordedKey = scopeRecordedKey(OWNER, REPO, PR, event.comment.id);
        // What an interrupted attempt leaves: an in-progress claim and (from an earlier build) a bare record write, but no acknowledgement.
        redisClient._store.set(claimKey, '1');
        redisClient._store.set(recordedKey, '1733360000000');
        assert.deepEqual(await processCommentEvent(event, 'issue_comment', 's17', createConfig(redisClient)), { status: 'ignored', reason: 'duplicate_delivery' });

        redisClient._store.delete(claimKey); // the short attempt claim lapsed
        assert.equal((await processCommentEvent(event, 'issue_comment', 's18', createConfig(redisClient))).status, 'accepted');
        assert.equal(github.posted.length, 1);
        assert.equal(collectFollowupRequestEvidence(reviewComments(event), BOT_LOGIN).requests.length, 1);
        assert.equal(redisClient._store.get(recordedKey), `acknowledged:${acceptedRequestDigest(event.comment.body)}`);
    });

    test('a /scope attempt claims the comment briefly and keeps the claim once it completes', async () => {
        const redisClient = createMockRedis();
        const event = prCommentEvent('/scope Remove the derived image from this PR.', ALICE);
        const claimKey = `pr-comment-processed:${OWNER}:${REPO}:${PR}:${event.comment.id}`;
        await processCommentEvent(event, 'issue_comment', 's19', createConfig(redisClient));
        const claimTtls = redisClient.set.mock.calls
            .filter(call => call.arguments[0] === claimKey)
            .map(call => call.arguments[call.arguments.indexOf('EX') + 1]);
        assert.deepEqual(claimTtls, [600, 86400]);
    });

    test('an attempt interrupted after its acknowledgement posted is reconciled from GitHub, not posted again', async () => {
        const redisClient = createMockRedis();
        const event = prCommentEvent('/scope Remove the derived image from this PR.', ALICE);
        const claimKey = `pr-comment-processed:${OWNER}:${REPO}:${PR}:${event.comment.id}`;
        const recordedKey = scopeRecordedKey(OWNER, REPO, PR, event.comment.id);
        await processCommentEvent(event, 'issue_comment', 's20', createConfig(redisClient));
        // The worker died after posting: neither the record nor the completed claim was written.
        redisClient._store.delete(claimKey);
        redisClient._store.delete(recordedKey);
        assert.equal((await processCommentEvent(event, 'issue_comment', 's21', createConfig(redisClient))).status, 'accepted');
        assert.equal(github.posted.length, 1);
        assert.equal(redisClient._store.get(recordedKey), `acknowledged:${acceptedRequestDigest(event.comment.body)}`);
    });

    test('editing an acknowledged /scope after its Redis record expired is still not recorded again', async () => {
        const redisClient = createMockRedis();
        const event = prCommentEvent('/scope Remove the derived image from this PR.', ALICE);
        await processCommentEvent(event, 'issue_comment', 's22', createConfig(redisClient));
        const ack = github.posted[0].body;
        redisClient._store.clear(); // every TTL lapsed

        const edited = editedEvent(event, '/scope Keep the derived image; drop the thumbnails instead.');
        await processCommentEvent(edited, 'issue_comment', 's23', createConfig(redisClient));
        assert.equal(github.posted.length, 2);
        assert.equal(github.posted[1].body, `@alice ${SCOPE_EDITED_REPLY}`);
        const afterEdit = [
            { id: event.comment.id, user: { login: 'alice', type: 'User' }, body: edited.comment.body, created_at: event.comment.created_at },
            ...github.posted.map((posted, index) => ({ id: 90000 + index, user: { login: BOT_LOGIN, type: 'Bot' }, body: posted.body, created_at: '2026-12-05T10:00:05Z' })),
        ];
        assert.equal(afterEdit[1].body, ack);
        assert.deepEqual(collectFollowupRequestEvidence(afterEdit, BOT_LOGIN), {
            requests: [], unverified: [{ commentId: event.comment.id, reason: 'edited' }],
        });
    });

    test('a redelivered edit that was itself recorded is not refused or recorded twice', async () => {
        const redisClient = createMockRedis();
        const event = prCommentEvent('/scope', ALICE);
        const claimKey = `pr-comment-processed:${OWNER}:${REPO}:${PR}:${event.comment.id}`;
        await processCommentEvent(event, 'issue_comment', 's24', createConfig(redisClient));
        redisClient._store.delete(claimKey);
        const edited = editedEvent(event, '/scope The retry cap moves to a separate PR.');
        await processCommentEvent(edited, 'issue_comment', 's25', createConfig(redisClient));
        redisClient._store.clear();
        await processCommentEvent(edited, 'issue_comment', 's26', createConfig(redisClient));
        assert.equal(github.posted.length, 2);
        assert.equal(collectFollowupRequestEvidence(reviewComments(edited), BOT_LOGIN).requests.length, 1);
    });

    test('a failed acknowledgement fails the delivery and releases the record so a redelivery retries', async () => {
        const redisClient = createMockRedis();
        const event = prCommentEvent('/scope Remove the derived image from this PR.', ALICE);
        github.failPost = true;
        await assert.rejects(processCommentEvent(event, 'issue_comment', 's15', createConfig(redisClient)), /Forbidden/);
        github.failPost = false;
        assert.equal((await processCommentEvent(event, 'issue_comment', 's16', createConfig(redisClient))).status, 'accepted');
        assert.equal(github.posted.length, 1);
    });
});

describe('handleScopeCommand', () => {
    test('binds the digest reviews check, independent of line endings', () => {
        assert.equal(scopeBodyDigest('/scope a\r\nb'), acceptedRequestDigest('/scope a\nb'));
        assert.equal(scopeBodyDigest('/scope a\nb'), acceptedRequestDigest('/scope a\nb'));
    });

    test('only ProPR\'s own completing footer counts as an acknowledgement', () => {
        const footer = (id: number) => `ok\n<!-- propr:work-evidence phase=completed trigger-comment-ids=${id} -->\n<!-- propr:accepted-request comment-id=${id} body-sha256=${'a'.repeat(64)} -->`;
        assert.deepEqual([...acknowledgedScopeDigests([{ user: { login: BOT_LOGIN }, body: footer(7) }], 7)], ['a'.repeat(64)]);
        assert.equal(acknowledgedScopeDigests([{ user: { login: 'mallory' }, body: footer(7) }], 7).size, 0);
        assert.equal(acknowledgedScopeDigests([{ user: { login: BOT_LOGIN }, body: footer(8) }], 7).size, 0);
        assert.equal(acknowledgedScopeDigests([{ user: { login: BOT_LOGIN }, body: `${footer(7)}\ntrailing prose` }], 7).size, 0);
    });

    test('an API-posted /scope quotes the decision without the registration marker', async () => {
        const posted: string[] = [];
        const body = '/scope Keep the API stable.\n\n<!-- propr-api-followup:0f8b6c1e-3d2a-4b5c-9e7f-1a2b3c4d5e6f -->';
        await handleScopeCommand(
            { owner: OWNER, repo: REPO, prNumber: PR, comment: { id: 7, body }, commentAuthor: BOT_LOGIN, text: 'Keep the API stable.\n\n<!-- propr-api-followup:0f8b6c1e-3d2a-4b5c-9e7f-1a2b3c4d5e6f -->', edited: false },
            { redisClient: createMockRedis() as never, correlatedLogger: mockLoggerInstance, github: { request: async (route, parameters) => { if (route.startsWith('POST')) posted.push(String(parameters.body)); return { data: [] }; } } },
        );
        assert.equal(posted.length, 1);
        assert.ok(!posted[0].split('\n').some(line => line.startsWith('>') && line.includes('propr-api-followup')));
        assert.ok(posted[0].includes(`body-sha256=${acceptedRequestDigest(body)}`));
        const evidence = collectFollowupRequestEvidence([
            { id: 7, user: { login: BOT_LOGIN }, body, created_at: '2026-12-05T10:00:00Z' },
            { id: 8, user: { login: BOT_LOGIN }, body: posted[0], created_at: '2026-12-05T10:00:01Z' },
        ], BOT_LOGIN);
        assert.deepEqual(evidence.requests, [{ commentId: 7, createdAt: '2026-12-05T10:00:00Z', requester: undefined, text: 'Keep the API stable.', kind: 'scope' }]);
    });
});
