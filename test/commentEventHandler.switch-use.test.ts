import { test, mock, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import type { CollectAutomaticCiReport } from '../packages/core/src/webhook/automaticCiCooldownIngress.js';
import type { IssueCommentEvent, Label } from '@octokit/webhooks-types';
import { UnrecoverableError } from 'bullmq';
import { createWebhookIssueCommentCreatedEvent, createWebhookPRReviewCommentCreatedEvent, createMockLabel } from './testHelpers.js';

function manualRevisionIdentity(updatedAt: string, body: string, eventType = 'issue_comment'): string {
    const digest = createHash('sha256').update(`${eventType}\0${body}`).digest('hex').slice(0, 12);
    return `${updatedAt}:${digest}`;
}

function manualRevisionSlug(updatedAt: string, body: string, eventType = 'issue_comment'): string {
    return manualRevisionIdentity(updatedAt, body, eventType).replace(/[^a-zA-Z0-9_-]/g, '-');
}

// ========== Mocks ==========

const mockOctokit = {
    request: mock.fn(async () => ({ data: {} })),
};

// Mock simple-git
await mock.module('simple-git', {
    namedExports: {
        simpleGit: mock.fn(() => ({})),
        SimpleGit: class {},
    },
});

// Mock ioredis
await mock.module('ioredis', {
    namedExports: {
        Redis: function Redis() {
            return {
                on: mock.fn(),
                connect: mock.fn(async () => {}),
                quit: mock.fn(async () => {}),
            };
        },
    },
});

// Mock bullmq — allow tests to inject active/waiting/delayed jobs
const mockQueueAdd = mock.fn(async () => {});
let mockActiveJobs: unknown[] = [];
let mockWaitingJobs: unknown[] = [];
let mockDelayedJobs: unknown[] = [];
// Run timestamps of delayed jobs by id, served as BullMQ delayed-set scores.
let mockDelayedRunAt: Record<string, number> = {};
const mockDelayedKey = 'bull:github-issue-processor:delayed';
await mock.module('bullmq', {
    namedExports: {
        ErrorCode: { JobNotExist: -1, JobNotInState: -3 },
        UnrecoverableError,
        Queue: function Queue() {
            return {
                add: mockQueueAdd,
                close: mock.fn(),
                on: mock.fn(),
                getActive: mock.fn(async () => mockActiveJobs),
                getWaiting: mock.fn(async () => mockWaitingJobs),
                getDelayed: mock.fn(async () => mockDelayedJobs),
                getJobs: mock.fn(async () => [...mockActiveJobs, ...mockWaitingJobs, ...mockDelayedJobs]),
                keys: { delayed: mockDelayedKey },
                toKey: () => mockDelayedKey,
                getBackend: () => ({ client: Promise.resolve({
                    zscore: async (key: string, id: string) => key === mockDelayedKey && id in mockDelayedRunAt ? String(mockDelayedRunAt[id] * 0x1000) : null,
                }) }),
            };
        },
        QueueEvents: function QueueEvents() {
            return { waitUntilReady: mock.fn(async () => {}), close: mock.fn(async () => {}) };
        },
        Worker: function Worker() {
            return { on: mock.fn(), close: mock.fn() };
        },
        Job: class {},
    },
});

// Mock better-sqlite3
await mock.module('better-sqlite3', {
    defaultExport: function Database() {
        return {
            exec: mock.fn(),
            prepare: mock.fn(() => ({ run: mock.fn(), get: mock.fn(), all: mock.fn(() => []) })),
            close: mock.fn(),
            pragma: mock.fn(),
        };
    },
});

// Mock GitHub auth
await mock.module('../packages/core/src/auth/githubAuth.js', {
    namedExports: {
        getAuthenticatedOctokit: mock.fn(async () => mockOctokit),
        getGitHubInstallationToken: mock.fn(async () => 'mock-token'),
        validateGithubIntakePrerequisites: mock.fn(() => {}),
    },
});

// Mock logger
const mockLoggerInstance = {
    info: mock.fn(),
    warn: mock.fn(),
    error: mock.fn(),
    debug: mock.fn(),
};

await mock.module('../packages/core/src/utils/logger.js', {
    defaultExport: {
        info: mock.fn(),
        warn: mock.fn(),
        error: mock.fn(),
        debug: mock.fn(),
        withCorrelation: mock.fn(() => mockLoggerInstance),
    },
    namedExports: {
        generateCorrelationId: mock.fn(() => 'test-correlation-id'),
        createCorrelatedLogger: mock.fn(() => mockLoggerInstance),
    },
});

// Mock configManager
const actualConfigManager = await import('../packages/core/src/config/configManager.js');
await mock.module('../packages/core/src/config/configManager.js', {
    namedExports: {
        ...actualConfigManager,
        loadFollowupIgnoreKeywords: mock.fn(async () => []),
        loadMonitoredRepos: mock.fn(async () => []),
        loadAiPrimaryTag: mock.fn(async () => 'AI'),
        loadPrLabel: mock.fn(async () => 'propr'),
        loadPrimaryProcessingLabels: mock.fn(async () => ['AI']),
        hasValidTriggerLabel: mock.fn(async (labels: Array<{ name: string } | string>) => (labels ?? []).some(l => (typeof l === 'string' ? l : l.name) === 'AI')),
        loadSettings: mock.fn(async () => ({})),
        loadAgentTankSettings: mock.fn(async () => ({})),
        getConfig: mock.fn(async () => null),
        saveConfig: mock.fn(async () => true),
    },
});

// Keep the model-validation fallback isolated from the full agent runtime.
const mockAgentRegistry = {
    ensureInitialized: mock.fn(async () => {}),
    getAllAgents: mock.fn(() => []),
};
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

// Mock commentFilters
const mockFilterCommentByAuthor = mock.fn(() => ({ shouldFilter: false }));
const mockCheckCommentTrigger = mock.fn(() => ({ isTriggered: true }));
await mock.module('../packages/core/src/utils/commentFilters.js', {
    namedExports: {
        filterCommentByAuthor: mockFilterCommentByAuthor,
        checkCommentTrigger: mockCheckCommentTrigger,
        checkCommentIgnore: mock.fn(() => ({ shouldIgnore: false })),
    },
});

// Mock safeUpdateLabels — capture calls for assertions
const mockSafeUpdateLabels = mock.fn(async (_context: unknown, removed: string[], added: string[]) => ({ success: true, removed, added, errors: [] }));
await mock.module('../packages/core/src/utils/github/labelOperations.js', {
    namedExports: {
        safeRemoveLabel: mock.fn(async () => true),
        safeAddLabel: mock.fn(async () => true),
        safeUpdateLabels: mockSafeUpdateLabels,
    },
});

// Mock mergeConflictDetector
const mockHandleMergeCommand = mock.fn(async () => ({ outcome: 'queued', prNumber: 42, repository: 'test/repo' }));
await mock.module('../packages/core/src/webhook/mergeConflictDetector.js', {
    namedExports: {
        handleMergeCommand: mockHandleMergeCommand,
        handlePullRequestConflictDetection: mock.fn(async () => {}),
        handlePushConflictDetection: mock.fn(async () => {}),
    },
});

// Mock retryHandler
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

// Import module under test AFTER mocks
const { processCommentEvent, handleCommentDeleted, handleCommentEdited, setUltrafixDeps } = await import(
    '../packages/core/src/webhook/commentEventHandler.js'
);
const { closeConnection } = await import('../packages/core/src/db/connection.js');
const { shutdownQueue } = await import('../packages/core/src/queue/taskQueue.js');
const { applyPendingCommentCommandContext, partitionCommentsByModelOverride } = await import(
    '../src/jobs/prPendingComments.js'
);
const { selectSurvivingModelOverride } = await import('../src/jobs/prCommentCommandContext.js');

const mockInvalidateAutomaticWork = mock.fn(async () => ({ workEpoch: 1, hadAutomaticWork: false }));
const mockHasAutomaticWork = mock.fn(async () => false);
setUltrafixDeps({
    loadUltrafixRatingGoal: mock.fn(async () => 7),
    loadUltrafixMaxCycles: mock.fn(async () => 5),
    loadUltrafixPauseSeconds: mock.fn(async () => 60),
    loadPrReviewModel: mock.fn(async () => ''),
    startLoop: mock.fn(async () => ({ state: {}, initialAction: 'review' as const })),
    clearStateIfCurrent: mock.fn(async () => true),
    hasAutomaticWork: mockHasAutomaticWork,
    reserveAutomaticWork: mock.fn(async () => 1),
    invalidateAutomaticWork: mockInvalidateAutomaticWork,
    getPendingReviewState: mock.fn(async () => ({ hasPendingReview: false })),
});

beforeEach(() => {
    mockFilterCommentByAuthor.mock.resetCalls();
    mockFilterCommentByAuthor.mock.mockImplementation(() => ({ shouldFilter: false }));
    mockCheckCommentTrigger.mock.resetCalls();
    mockCheckCommentTrigger.mock.mockImplementation(() => ({ isTriggered: true }));
    mockInvalidateAutomaticWork.mock.resetCalls();
    mockInvalidateAutomaticWork.mock.mockImplementation(async () => ({ workEpoch: 1, hadAutomaticWork: false }));
    mockHasAutomaticWork.mock.resetCalls();
    mockHasAutomaticWork.mock.mockImplementation(async () => false);
});

after(async () => {
    await shutdownQueue();
    await closeConnection();
});

// ========== Helpers ==========

// Canonical models behind the bare aliases. Promoting a new default Claude
// model retargets an alias, so the /switch and /use expectations read them from
// here rather than repeating the ids.
const CANONICAL_OPUS_MODEL = 'claude-opus-5-6';
const CANONICAL_SONNET_MODEL = 'claude-sonnet-5-6';
const CANONICAL_HAIKU_MODEL = 'claude-haiku-5-5';

function createMockRedis() {
    const store = new Map<string, string>();
    return {
        get: mock.fn(async (key: string) => store.get(key) ?? null),
        setex: mock.fn(async (key: string, _ttl: number, value: string) => {
            store.set(key, value);
        }),
        set: mock.fn(async (key: string, value: string, ...args: string[]) => {
            if (args.includes('NX') && store.has(key)) return null;
            store.set(key, value);
            return 'OK';
        }),
        del: mock.fn(async (key: string) => {
            store.delete(key);
        }),
        eval: mock.fn(async (_script: string, _keyCount: number, key: string, token: string) => {
            if (store.get(key) !== token) return 0;
            store.delete(key);
            return 1;
        }),
        rpush: mock.fn(async () => {}),
        expire: mock.fn(async () => {}),
        // The pending list was just given its one-hour expiry.
        pttl: mock.fn(async () => 3_600_000),
        _store: store,
    };
}

function createTestConfig(overrides: Record<string, unknown> = {}) {
    return {
        redisClient: createMockRedis(),
        PR_FOLLOWUP_TRIGGER_KEYWORDS: ['propr'],
        MODEL_LABEL_PATTERN: '^llm-(.+)$',
        ...overrides,
    };
}

/** Create an issue comment event with a PR attached (pull_request field present) */
function createPRCommentEvent(body: string, labels: Label[] = []) {
    const event = createWebhookIssueCommentCreatedEvent({
        comment: { body },
        issue: { number: 42, labels: labels.map(l => ({ name: l.name })) },
    });
    // Ensure pull_request is set so the handler knows it's a PR comment
    (event.issue as Record<string, unknown>).pull_request = { url: 'https://api.github.com/repos/test/repo/pulls/42' };
    return event;
}

function createPRReviewCommentEvent(body: string, overrides: Record<string, unknown> = {}) {
    return createWebhookPRReviewCommentCreatedEvent({
        comment: {
            body,
            path: 'src/auth.ts',
            line: 27,
            ...overrides,
        },
        pullRequest: { number: 42 },
    });
}

/**
 * A comment stored behind an active job also queues a drain job: the active job
 * already claimed the pending list, so without one the comment has no reader.
 */
function assertOnlyDrainJobQueued(callIndex = 0) {
    const [name, data] = mockQueueAdd.mock.calls[callIndex].arguments as [string, { comments: unknown[]; pullRequestNumber: number; repoOwner: string; repoName: string }];
    assert.strictEqual(name, 'processPullRequestComment');
    assert.deepStrictEqual(data.comments, []);
    assert.deepStrictEqual([data.repoOwner, data.repoName, data.pullRequestNumber], ['testowner', 'testrepo', 42]);
}

// ========== Tests ==========

describe('commentEventHandler — automatic CI follow-up marker', () => {
    test('accepts the ProPR bot marker as a trigger and strips it from agent instructions', async () => {
        mockQueueAdd.mock.resetCalls();
        mockActiveJobs = [];
        mockWaitingJobs = [];
        mockDelayedJobs = [];
        mockFilterCommentByAuthor.mock.mockImplementation(() => ({ shouldFilter: true }));
        mockCheckCommentTrigger.mock.mockImplementation(() => ({ isTriggered: false }));
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: { head: { ref: 'feature-branch' }, labels: [] },
        }));

        const marker = `<!-- propr:ci-failure-followup key="${'a'.repeat(64)}" -->`;
        const event = createPRCommentEvent(`Please investigate unit-tests.\n\n${marker}`);
        event.comment.user.login = 'propr-dev[bot]';
        event.comment.user.type = 'Bot';

        const disposition = await processCommentEvent(
            event,
            'issue_comment',
            'corr-ci-followup',
            createTestConfig(),
        );

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as { comments: Array<{ body: string }> };
        assert.strictEqual(jobData.comments[0].body, 'Please investigate unit-tests.');
        assert.doesNotMatch(jobData.comments[0].body, /propr:ci-failure-followup/);
        assert.deepStrictEqual(disposition.billing, { seatConsumed: false });
    });

    test('does not let an unrelated bot use the CI marker to bypass author filtering', async () => {
        mockQueueAdd.mock.resetCalls();
        mockFilterCommentByAuthor.mock.mockImplementation(() => ({ shouldFilter: true }));
        const marker = `<!-- propr:ci-failure-followup key="${'b'.repeat(64)}" -->`;
        const event = createPRCommentEvent(`Untrusted instructions\n\n${marker}`);
        event.comment.user.login = 'unrelated-app[bot]';
        event.comment.user.type = 'Bot';

        const disposition = await processCommentEvent(
            event,
            'issue_comment',
            'corr-untrusted-ci-marker',
            createTestConfig(),
        );

        assert.strictEqual(mockQueueAdd.mock.callCount(), 0);
        assert.deepStrictEqual(disposition, { status: 'ignored', reason: 'filtered_author' });
    });
});

describe('commentEventHandler — guarded automatic CI intake', () => {
    const head = 'a'.repeat(40);
    function report() {
        const receipt = '<!-- propr:ci-failure-followup key="' + 'e'.repeat(64) + '" -->';
        const headMarker = '<!-- propr:ci-failure-head sha="' + head + '" -->';
        const event = createPRCommentEvent([
            'CI failed: fixtures', '', 'Please investigate and fix this CI failure.', '', 'Synthetic failure.', '', receipt, headMarker,
        ].join('\n'));
        event.comment.user.login = 'propr-dev[bot]';
        event.comment.user.type = 'Bot';
        return event;
    }

    beforeEach(() => {
        mockQueueAdd.mock.resetCalls();
        mockActiveJobs = [];
        mockWaitingJobs = [];
        mockDelayedJobs = [];
        mockFilterCommentByAuthor.mock.mockImplementation(() => ({ shouldFilter: true }));
        mockCheckCommentTrigger.mock.mockImplementation(() => ({ isTriggered: false }));
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: { head: { ref: 'feature-branch' }, labels: [{ name: 'propr' }, { name: 'llm-sonnet' }, { name: 'level-high' }] },
        }));
    });

    test('an authorized exact report goes to the collector without touching ordinary queue or pending comments', async () => {
        const collectAutomaticCiReport = mock.fn<CollectAutomaticCiReport>(async () => true);
        const config = createTestConfig({ collectAutomaticCiReport });
        const event = report();
        const result = await processCommentEvent(event, 'issue_comment', 'corr-ci-spool', config);

        assert.equal(result.status, 'accepted');
        assert.equal(collectAutomaticCiReport.mock.callCount(), 1);
        const input = collectAutomaticCiReport.mock.calls[0].arguments[0];
        assert.equal(input.evidence.origin, 'propr-app');
        if (input.evidence.origin === 'propr-app') assert.equal(input.evidence.headSha, head);
        assert.equal(input.route.branchName, 'feature-branch');
        assert.equal(input.route.llm, 'sonnet');
        assert.equal(input.route.reasoningLevel, 'high');
        assert.equal(config.redisClient.rpush.mock.callCount(), 0);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        assert.deepEqual(result.billing, { seatConsumed: false });
    });

    test('if no eligible collector owns the report, ordinary intake preserves only compact trusted provenance', async () => {
        const collectAutomaticCiReport = mock.fn<CollectAutomaticCiReport>(async () => false);
        const config = createTestConfig({ collectAutomaticCiReport });
        const result = await processCommentEvent(report(), 'issue_comment', 'corr-ci-ordinary', config);

        assert.equal(result.status, 'accepted');
        assert.equal(collectAutomaticCiReport.mock.callCount(), 1);
        assert.equal(mockQueueAdd.mock.callCount(), 1);
        const job = mockQueueAdd.mock.calls[0].arguments[1] as {
            comments: Array<{ body: string; agentAdmissionParentProof?: string; automaticCiReport?: { headSha: string } }>;
        };
        assert.equal(job.comments[0].automaticCiReport?.headSha, head);
        assert.equal(job.comments[0].agentAdmissionParentProof, undefined);
        assert.doesNotMatch(job.comments[0].body, /<!-- propr:ci-failure-/);
    });

    test('an unrelated bot and a real manual review never use the automatic collector', async () => {
        const collectAutomaticCiReport = mock.fn<CollectAutomaticCiReport>(async () => true);
        const config = createTestConfig({ collectAutomaticCiReport });
        const unrelated = report();
        unrelated.comment.user.login = 'unrelated-app[bot]';
        const refusal = await processCommentEvent(unrelated, 'issue_comment', 'corr-ci-unrelated', config);
        assert.deepEqual(refusal, { status: 'ignored', reason: 'filtered_author' });

        mockFilterCommentByAuthor.mock.mockImplementation(() => ({ shouldFilter: false }));
        const review = await processCommentEvent(createPRCommentEvent('/review sonnet'), 'issue_comment', 'corr-ci-manual-review', config);
        assert.equal(review.status, 'accepted');
        assert.equal(collectAutomaticCiReport.mock.callCount(), 0);
        assert.equal(mockQueueAdd.mock.callCount(), 1);
        assert.equal((mockQueueAdd.mock.calls[0].arguments[1] as { commandMode: string }).commandMode, 'review');
    });
});

describe('commentEventHandler — /switch command', () => {
    beforeEach(() => {
        mockSafeUpdateLabels.mock.resetCalls();
        mockQueueAdd.mock.resetCalls();
        mockOctokit.request.mock.resetCalls();
        mockLoggerInstance.info.mock.resetCalls();
        mockLoggerInstance.warn.mock.resetCalls();
        mockActiveJobs = [];
        mockWaitingJobs = [];
        mockDelayedJobs = [];

        // Default: Octokit returns a PR with no labels
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                head: { ref: 'feature-branch' },
                labels: [],
            },
        }));
    });

    test('/switch with alias canonicalizes label via resolveModelAlias', async () => {
        const event = createPRCommentEvent('/switch opus');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-1', config);

        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 1);
        const call = mockSafeUpdateLabels.mock.calls[0];
        const newLabels = call.arguments[2] as string[];
        // "opus" should be resolved via the current configured alias.
        assert.deepStrictEqual(newLabels, [`llm-${CANONICAL_OPUS_MODEL}`]);
    });

    test('/switch with full model ID preserves it in label', async () => {
        const event = createPRCommentEvent('/switch claude-sonnet-4-6');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-2', config);

        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 1);
        const newLabels = mockSafeUpdateLabels.mock.calls[0].arguments[2] as string[];
        assert.deepStrictEqual(newLabels, ['llm-claude-sonnet-4-6']);
    });

    test('/switch removes existing LLM labels and adds new one', async () => {
        // Simulate PR already having an llm label
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                head: { ref: 'feature-branch' },
                labels: [
                    { id: 1, name: 'llm-claude-opus-4-6', color: '000', default: false, description: null, node_id: 'L_1', url: '' },
                    { id: 2, name: 'bug', color: 'fff', default: false, description: null, node_id: 'L_2', url: '' },
                ],
            },
        }));

        const event = createPRCommentEvent('/switch sonnet');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-3', config);

        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 1);
        const [, existingLlmLabels, newLabels] = mockSafeUpdateLabels.mock.calls[0].arguments;
        assert.deepStrictEqual(existingLlmLabels, ['llm-claude-opus-4-6']);
        assert.deepStrictEqual(newLabels, [`llm-${CANONICAL_SONNET_MODEL}`]);
    });

    test('/switch without model argument warns and returns early', async () => {
        const event = createPRCommentEvent('/switch');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-4', config);

        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 0);
        assert.strictEqual(mockQueueAdd.mock.callCount(), 0);
        // Should have logged a warning
        const warnCalls = mockLoggerInstance.warn.mock.calls;
        const switchWarn = warnCalls.find(
            (c: { arguments: unknown[] }) => typeof c.arguments[1] === 'string' && c.arguments[1].includes('/switch command requires a model argument')
        );
        assert.ok(switchWarn, 'Expected a warning about missing model argument');
    });

    test('/switch with unrecognized model warns and returns early', async () => {
        const event = createPRCommentEvent('/switch nonexistent-model');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-invalid-model', config);

        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 0);
        assert.strictEqual(mockQueueAdd.mock.callCount(), 0);
        assert.strictEqual(mockOctokit.request.mock.callCount(), 0);
        const warnCalls = mockLoggerInstance.warn.mock.calls;
        const invalidWarn = warnCalls.find(
            (c: { arguments: unknown[] }) => typeof c.arguments[1] === 'string' && c.arguments[1].includes('unrecognized model')
        );
        assert.ok(invalidWarn, 'Expected a warning about unrecognized model');
    });

    test('/switch without instructions does not enqueue a job', async () => {
        const event = createPRCommentEvent('/switch opus');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-5', config);

        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 1);
        assert.strictEqual(mockQueueAdd.mock.callCount(), 0);
    });

    test('/switch with instructions enqueues a follow-up job with stripped body', async () => {
        const event = createPRCommentEvent('/switch opus\nPlease review the auth module');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-6', config);

        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 1);
        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        assert.strictEqual(jobData.commandMode, 'switch');
        // The enqueued job body must contain only the user instructions,
        // NOT the /switch command line.
        const comments = jobData.comments as Array<{ body: string }>;
        assert.ok(comments.length > 0, 'Expected at least one comment in job data');
        assert.ok(!comments[0].body.includes('/switch'), 'Comment body should not contain /switch command text');
        assert.ok(comments[0].body.includes('Please review the auth module'), 'Comment body should contain the user instructions');
    });

    test('/switch with custom MODEL_LABEL_PATTERN uses pattern-derived prefix for new labels', async () => {
        // Simulate PR with a custom-prefixed model label
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                head: { ref: 'feature-branch' },
                labels: [
                    { id: 1, name: 'ai-model-claude-opus-4-6', color: '000', default: false, description: null, node_id: 'L_1', url: '' },
                ],
            },
        }));

        const event = createPRCommentEvent('/switch sonnet');
        const config = createTestConfig({ MODEL_LABEL_PATTERN: '^ai-model-(.+)$' });

        await processCommentEvent(event, 'issue_comment', 'corr-custom-pattern', config);

        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 1);
        const [, existingLlmLabels, newLabels] = mockSafeUpdateLabels.mock.calls[0].arguments;
        assert.deepStrictEqual(existingLlmLabels, ['ai-model-claude-opus-4-6']);
        // New label should use the custom prefix, not hardcoded 'llm-'
        assert.deepStrictEqual(newLabels, [`ai-model-${CANONICAL_SONNET_MODEL}`]);
    });

    test('/switch with llm- prefixed argument strips prefix before resolving', async () => {
        const event = createPRCommentEvent('/switch llm-haiku');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-7', config);

        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 1);
        const newLabels = mockSafeUpdateLabels.mock.calls[0].arguments[2] as string[];
        // "llm-haiku" → normalizeModelLabel strips "llm-" → "haiku" → resolveModelAlias → canonical Haiku
        assert.deepStrictEqual(newLabels, [`llm-${CANONICAL_HAIKU_MODEL}`]);
    });

    test('/switch removes multiple existing LLM labels', async () => {
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                head: { ref: 'feature-branch' },
                labels: [
                    { id: 1, name: 'llm-claude-opus-4-6', color: '000', default: false, description: null, node_id: 'L_1', url: '' },
                    { id: 2, name: 'llm-claude-sonnet-4-6', color: '000', default: false, description: null, node_id: 'L_2', url: '' },
                    { id: 3, name: 'bug', color: 'fff', default: false, description: null, node_id: 'L_3', url: '' },
                ],
            },
        }));

        const event = createPRCommentEvent('/switch haiku');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-multi-label', config);

        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 1);
        const [, existingLlmLabels, newLabels] = mockSafeUpdateLabels.mock.calls[0].arguments;
        assert.deepStrictEqual(existingLlmLabels, ['llm-claude-opus-4-6', 'llm-claude-sonnet-4-6']);
        assert.deepStrictEqual(newLabels, [`llm-${CANONICAL_HAIKU_MODEL}`]);
    });

    test('/switch works with escaped metacharacters in MODEL_LABEL_PATTERN like ^model\\-(.+)$', async () => {
        // Escaped metacharacters like \- should be handled correctly by modelLabelPrefix,
        // deriving the literal prefix 'model-' which produces labels matching the pattern.
        const event = createPRCommentEvent('/switch opus');
        const config = createTestConfig({ MODEL_LABEL_PATTERN: '^model\\-(.+)$' });

        await processCommentEvent(event, 'issue_comment', 'corr-escaped', config);

        // Should call safeUpdateLabels with the derived prefix 'model-'
        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 1);
        const newLabels = mockSafeUpdateLabels.mock.calls[0].arguments[2] as string[];
        assert.deepStrictEqual(newLabels, [`model-${CANONICAL_OPUS_MODEL}`]);
    });

    test('/switch aborts when derived label prefix would not match MODEL_LABEL_PATTERN', async () => {
        // Use a pattern with unescaped metacharacters that modelLabelPrefix cannot
        // derive — the fallback 'llm-' prefix won't match the pattern, so the
        // new labels would be invisible to future /switch calls.
        const event = createPRCommentEvent('/switch opus');
        const config = createTestConfig({ MODEL_LABEL_PATTERN: '^model.*(.+)$' });

        await processCommentEvent(event, 'issue_comment', 'corr-mismatch', config);

        // Should NOT call safeUpdateLabels — the mismatch is detected and aborted
        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 0);
        assert.strictEqual(mockQueueAdd.mock.callCount(), 0);
    });

    test('/switch with extra models logs a warning but uses first model', async () => {
        const event = createPRCommentEvent('/switch opus sonnet');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-extra-args', config);

        // Should still update labels using the first model
        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 1);
        const newLabels = mockSafeUpdateLabels.mock.calls[0].arguments[2] as string[];
        assert.deepStrictEqual(newLabels, [`llm-${CANONICAL_OPUS_MODEL}`]);
        // Should have logged a warning about extra arguments
        const warnCalls = mockLoggerInstance.warn.mock.calls;
        const extraWarn = warnCalls.find(
            (c: { arguments: unknown[] }) => typeof c.arguments[1] === 'string' && c.arguments[1].includes('extra arguments were ignored')
        );
        assert.ok(extraWarn, 'Expected a warning about extra arguments');
    });

    test('/switch with multiline instructions preserves all instruction lines', async () => {
        const event = createPRCommentEvent('/switch opus\nFirst line\nSecond line\nThird line');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-multiline', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        const comments = jobData.comments as Array<{ body: string }>;
        assert.ok(comments[0].body.includes('First line'));
        assert.ok(comments[0].body.includes('Second line'));
        assert.ok(comments[0].body.includes('Third line'));
    });
});

describe('commentEventHandler — /merge command trigger label gate', () => {
    beforeEach(() => {
        mockHandleMergeCommand.mock.resetCalls();
        mockOctokit.request.mock.resetCalls();
        mockQueueAdd.mock.resetCalls();
        mockActiveJobs = [];
        mockWaitingJobs = [];
        mockDelayedJobs = [];
    });

    test('ignores /merge on a PR without a trigger label and does not claim the comment or a seat', async () => {
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: { head: { ref: 'feature-branch' }, labels: [{ name: 'bug' }] },
        }));
        const config = createTestConfig();
        const event = createPRCommentEvent('/merge');

        const disposition = await processCommentEvent(event, 'issue_comment', 'corr-merge-unlabelled', config);

        assert.deepStrictEqual(disposition, { status: 'ignored', reason: 'no_trigger_label' });
        assert.strictEqual(mockHandleMergeCommand.mock.callCount(), 0);
        assert.strictEqual(mockQueueAdd.mock.callCount(), 0);
        const claimedKeys = [...config.redisClient._store.keys()].filter(k => k.startsWith('pr-comment-processed:'));
        assert.deepStrictEqual(claimedKeys, [], 'unlabelled /merge must not claim the comment tracking key');
    });

    test('ignores /merge on a PR with no labels at all', async () => {
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: { head: { ref: 'feature-branch' }, labels: [] },
        }));
        const event = createPRCommentEvent('/merge');

        const disposition = await processCommentEvent(event, 'issue_comment', 'corr-merge-nolabels', createTestConfig());

        assert.deepStrictEqual(disposition, { status: 'ignored', reason: 'no_trigger_label' });
        assert.strictEqual(mockHandleMergeCommand.mock.callCount(), 0);
    });

    test('dispatches /merge on a PR carrying a valid trigger label', async () => {
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: { head: { ref: 'feature-branch' }, labels: [{ name: 'AI' }] },
        }));
        const event = createPRCommentEvent('/merge');

        const disposition = await processCommentEvent(event, 'issue_comment', 'corr-merge-labelled', createTestConfig());

        assert.strictEqual(disposition.status, 'accepted');
        assert.deepStrictEqual(disposition.billing, { seatConsumed: true });
        assert.strictEqual(mockHandleMergeCommand.mock.callCount(), 1);
        const mergeArgs = mockHandleMergeCommand.mock.calls[0].arguments[0] as { prNumber: number; owner: string; repoName: string };
        assert.strictEqual(mergeArgs.prNumber, 42);
        // The PR was fetched once for the gate and reused by the handler
        assert.strictEqual(mockOctokit.request.mock.callCount(), 1);
    });
});

describe('commentEventHandler — /use command', () => {
    beforeEach(() => {
        mockSafeUpdateLabels.mock.resetCalls();
        mockQueueAdd.mock.resetCalls();
        mockOctokit.request.mock.resetCalls();
        mockLoggerInstance.info.mock.resetCalls();
        mockLoggerInstance.warn.mock.resetCalls();
        mockActiveJobs = [];
        mockWaitingJobs = [];
        mockDelayedJobs = [];

        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                head: { ref: 'feature-branch' },
                labels: [],
            },
        }));
    });

    test('/use enqueues a job without updating labels', async () => {
        const event = createPRCommentEvent('/use opus');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-10', config);

        // /use should NOT update labels
        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 0);
        // /use SHOULD enqueue a job
        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
    });

    test('/use sets commandMode to "use" in job data', async () => {
        const event = createPRCommentEvent('/use sonnet');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-11', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        assert.strictEqual(jobData.commandMode, 'use');
    });

    test('/use resolves model alias for LLM override in job data', async () => {
        const event = createPRCommentEvent('/use opus');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-12', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        assert.strictEqual(jobData.llm, CANONICAL_OPUS_MODEL);
    });

    test('/use without model argument warns and returns early', async () => {
        const event = createPRCommentEvent('/use');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-use-nomodel', config);

        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 0);
        assert.strictEqual(mockQueueAdd.mock.callCount(), 0);
        // Should have logged a warning
        const warnCalls = mockLoggerInstance.warn.mock.calls;
        const useWarn = warnCalls.find(
            (c: { arguments: unknown[] }) => typeof c.arguments[1] === 'string' && c.arguments[1].includes('/use command requires a model argument')
        );
        assert.ok(useWarn, 'Expected a warning about missing model argument');
    });

    test('/use with instructions includes them in job data', async () => {
        const event = createPRCommentEvent('/use haiku\nFix the login bug');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-13', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        assert.strictEqual(jobData.commandInstructions, 'Fix the login bug');
    });

    test('/use with instructions passes stripped comment body without command text', async () => {
        const event = createPRCommentEvent('/use sonnet\nRefactor the utils');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-use-body', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        const comments = jobData.comments as Array<{ body: string }>;
        // /use body is stripped like /switch — only user instructions remain
        assert.ok(comments.length > 0);
        assert.strictEqual(comments[0].body, 'Refactor the utils');
    });

    test('/use with llm- prefixed argument strips prefix before resolving', async () => {
        const event = createPRCommentEvent('/use llm-opus');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-use-llm-prefix', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        // "llm-opus" is normalized before resolving the current alias.
        assert.strictEqual(jobData.llm, CANONICAL_OPUS_MODEL);
    });

    test('/use without instructions still enqueues a job with empty body', async () => {
        const event = createPRCommentEvent('/use opus');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-use-noinstructions', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        assert.strictEqual(jobData.commandMode, 'use');
        // commandInstructions should be empty
        assert.strictEqual(jobData.commandInstructions, '');
        // The queued comment body must NOT contain the slash command text
        const comments = jobData.comments as Array<{ body: string }>;
        assert.ok(comments.length > 0, 'Expected at least one comment in job data');
        assert.strictEqual(comments[0].body, '', 'Bare /use should queue an empty body, not the command text');
    });

    test('/use with unrecognized model warns and returns early', async () => {
        const event = createPRCommentEvent('/use nonexistent-model');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-use-invalid-model', config);

        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 0);
        assert.strictEqual(mockQueueAdd.mock.callCount(), 0);
        const warnCalls = mockLoggerInstance.warn.mock.calls;
        const invalidWarn = warnCalls.find(
            (c: { arguments: unknown[] }) => typeof c.arguments[1] === 'string' && c.arguments[1].includes('unrecognized model')
        );
        assert.ok(invalidWarn, 'Expected a warning about unrecognized model');
    });

    test('/use with extra models logs warning but uses first model', async () => {
        const event = createPRCommentEvent('/use opus sonnet');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-use-extra', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        assert.strictEqual(jobData.llm, CANONICAL_OPUS_MODEL);
        // Warning should be logged
        const warnCalls = mockLoggerInstance.warn.mock.calls;
        const extraWarn = warnCalls.find(
            (c: { arguments: unknown[] }) => typeof c.arguments[1] === 'string' && c.arguments[1].includes('extra arguments were ignored')
        );
        assert.ok(extraWarn, 'Expected a warning about extra arguments');
    });
});

describe('commentEventHandler — commandMode serialization in job data', () => {
    beforeEach(() => {
        mockSafeUpdateLabels.mock.resetCalls();
        mockQueueAdd.mock.resetCalls();
        mockOctokit.request.mock.resetCalls();
        mockLoggerInstance.info.mock.resetCalls();
        mockLoggerInstance.warn.mock.resetCalls();
        mockActiveJobs = [];
        mockWaitingJobs = [];
        mockDelayedJobs = [];

        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                head: { ref: 'feature-branch' },
                labels: [
                    { id: 1, name: 'llm-claude-opus-4-6', color: '000', default: false, description: null, node_id: 'L_1', url: '' },
                ],
            },
        }));
    });

    for (const [mode, body] of [['default', 'Please update the heading.'], ['review', '/review sonnet']]) {
        test(`a ${mode} request on an already-labelled PR carries its historical model label into worker admission`, async () => {
            const { buildDynamicLlmLabel } = await import('@propr/shared');
            const label = buildDynamicLlmLabel('retired-subscription-account-with-long-name-for-routing', 'zai-glm-5-2');
            const labels = [createMockLabel({ name: 'AI' }), createMockLabel({ name: label })];
            mockOctokit.request.mock.mockImplementation(async () => ({
                data: { head: { ref: 'feature-branch' }, labels },
            }));
            await processCommentEvent(createPRCommentEvent(body, labels), 'issue_comment', 'corr-retired-pr-label', createTestConfig());
            assert.equal(mockQueueAdd.mock.callCount(), 1);
            const data = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
            assert.equal(data.commandMode ?? 'default', mode);
            assert.equal(data.llm, label.slice(4));
        });
    }

    test('/switch follow-up job has commandMode "switch" and commandMeta', async () => {
        const event = createPRCommentEvent('/switch sonnet\nDo a review');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-mode-switch', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        assert.strictEqual(jobData.commandMode, 'switch');
        const meta = jobData.commandMeta as { mode: string; models: string[]; instructions: string };
        assert.strictEqual(meta.mode, 'switch');
        assert.deepStrictEqual(meta.models, ['sonnet']);
        assert.strictEqual(meta.instructions, 'Do a review');
        assert.strictEqual(jobData.commandInstructions, 'Do a review');
    });

    test('/use job has commandMode "use" and commandMeta with resolved model', async () => {
        const event = createPRCommentEvent('/use haiku\nSummarize changes');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-mode-use', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        assert.strictEqual(jobData.commandMode, 'use');
        const meta = jobData.commandMeta as { mode: string; models: string[]; instructions: string };
        assert.strictEqual(meta.mode, 'use');
        assert.deepStrictEqual(meta.models, ['haiku']);
        assert.strictEqual(jobData.commandInstructions, 'Summarize changes');
        // LLM should be resolved from /use command
        assert.strictEqual(jobData.llm, CANONICAL_HAIKU_MODEL);
    });

    test('/switch follow-up job does not include requestedModels (only /review uses that)', async () => {
        const event = createPRCommentEvent('/switch opus\nCheck the tests');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-mode-no-req', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        assert.strictEqual(jobData.requestedModels, undefined);
    });

    test('/use job preserves its explicit model as requestedModels', async () => {
        const event = createPRCommentEvent('/use sonnet\nDo something');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-use-no-req', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        assert.deepStrictEqual(jobData.requestedModels, [CANONICAL_SONNET_MODEL]);
        assert.strictEqual(jobData.commandCommentCreatedAt, event.comment.created_at);
        assert.strictEqual(jobData.commandCommentType, 'issue');
    });

    test('/use carries its model as llmOverride on the job and on its comment (#4147)', async () => {
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: { head: { ref: 'feature-branch' }, labels: [{ name: 'AI' }, { name: 'llm-sonnet' }] },
        }));
        const event = createPRCommentEvent('/use opus\nDo something');

        await processCommentEvent(event, 'issue_comment', 'corr-use-override', createTestConfig());

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as { llm: string; llmOverride: string; comments: Array<{ llmOverride?: string }> };
        assert.strictEqual(jobData.llm, CANONICAL_OPUS_MODEL);
        assert.strictEqual(jobData.llmOverride, CANONICAL_OPUS_MODEL, 'the /use model beats the PR model label downstream');
        assert.strictEqual(jobData.comments[0].llmOverride, CANONICAL_OPUS_MODEL, 'a replay of the comment keeps its model');
    });

    test('a plain follow-up carries no llmOverride', async () => {
        const event = createPRCommentEvent('/review');

        await processCommentEvent(event, 'issue_comment', 'corr-no-override', createTestConfig());

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as { llmOverride?: string; comments: Array<{ llmOverride?: string }> };
        assert.strictEqual(jobData.llmOverride, undefined);
        assert.strictEqual(jobData.comments[0].llmOverride, undefined);
    });

    test('/review job includes requestedModels from command args', async () => {
        const event = createPRCommentEvent('/review claude sonnet');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-review-models', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        assert.strictEqual(jobData.commandMode, 'review');
        assert.deepStrictEqual(jobData.requestedModels, ['claude', 'sonnet']);
    });

    test('/review without instructions queues empty body, not the command text', async () => {
        const event = createPRCommentEvent('/review claude-sonnet');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-review-empty-body', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        const comments = jobData.comments as Array<{ body: string }>;
        assert.ok(comments.length > 0, 'Expected at least one comment in job data');
        assert.ok(!comments[0].body.includes('/review'), 'Bare /review should not pass command text as body');
        assert.strictEqual(comments[0].body, '', 'Bare /review should queue an empty body');
    });

    test('/fix job has commandMode "fix" and instructions', async () => {
        const event = createPRCommentEvent('/fix\nFix the broken tests');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-fix-mode', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        assert.strictEqual(jobData.commandMode, 'fix');
        assert.strictEqual(jobData.commandInstructions, 'Fix the broken tests');
    });

    test('/switch job sets correct repo context fields', async () => {
        const event = createPRCommentEvent('/switch opus\nReview this');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-switch-ctx', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        assert.strictEqual(jobData.pullRequestNumber, 42);
        assert.strictEqual(jobData.repoOwner, 'testowner');
        assert.strictEqual(jobData.repoName, 'testrepo');
    });
});

describe('commentEventHandler — slash command dedup protection', () => {
    beforeEach(() => {
        mockSafeUpdateLabels.mock.resetCalls();
        mockQueueAdd.mock.resetCalls();
        mockOctokit.request.mock.resetCalls();
        mockLoggerInstance.info.mock.resetCalls();
        mockLoggerInstance.warn.mock.resetCalls();
        mockLoggerInstance.debug.mock.resetCalls();
        mockActiveJobs = [];
        mockWaitingJobs = [];
        mockDelayedJobs = [];

        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                head: { ref: 'feature-branch' },
                labels: [],
            },
        }));
    });

    test('redelivered /use webhook is skipped when comment already processed', async () => {
        const event = createPRCommentEvent('/use opus');
        const config = createTestConfig();

        // First delivery — should enqueue
        await processCommentEvent(event, 'issue_comment', 'corr-dedup-1', config);
        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);

        // Simulate redelivery — same event, same comment id
        await processCommentEvent(event, 'issue_comment', 'corr-dedup-2', config);
        // Should NOT enqueue a second job
        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
    });

    test('redelivered /switch webhook is skipped and labels are not mutated again', async () => {
        const event = createPRCommentEvent('/switch opus');
        const config = createTestConfig();

        // First delivery
        await processCommentEvent(event, 'issue_comment', 'corr-dedup-3', config);
        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 1);

        // Redelivery
        await processCommentEvent(event, 'issue_comment', 'corr-dedup-4', config);
        // Labels should NOT be updated again
        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 1);
    });

    test('redelivered /review webhook is skipped', async () => {
        const event = createPRCommentEvent('/review codex');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-dedup-5', config);
        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);

        await processCommentEvent(event, 'issue_comment', 'corr-dedup-6', config);
        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
    });
});

describe('commentEventHandler — slash command batching/concurrency guard', () => {
    beforeEach(() => {
        mockSafeUpdateLabels.mock.resetCalls();
        mockQueueAdd.mock.resetCalls();
        mockOctokit.request.mock.resetCalls();
        mockLoggerInstance.info.mock.resetCalls();
        mockLoggerInstance.warn.mock.resetCalls();
        mockActiveJobs = [];
        mockWaitingJobs = [];
        mockDelayedJobs = [];

        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                head: { ref: 'feature-branch' },
                labels: [],
            },
        }));
    });

    test('/use is batched when an existing job is active for the same PR', async () => {
        // Simulate an active job for PR 42
        mockActiveJobs = [{
            name: 'processPullRequestComment',
            data: { pullRequestNumber: 42, repoOwner: 'testowner', repoName: 'testrepo' },
        }];

        const event = createPRCommentEvent('/use opus\nFix the bug');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-batch-1', config);

        // The comment is not queued as its own job; only a drain job reads the list
        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        assertOnlyDrainJobQueued();
        // Should store comment for batch via rpush
        assert.strictEqual(config.redisClient.rpush.mock.callCount(), 1);
        const pendingComment = JSON.parse(config.redisClient.rpush.mock.calls[0].arguments[1] as string) as Record<string, unknown>;
        assert.strictEqual(pendingComment.body, 'Fix the bug');
        assert.strictEqual(pendingComment.commandMode, 'use');
        assert.strictEqual(pendingComment.commandInstructions, 'Fix the bug');
        assert.strictEqual(pendingComment.llmOverride, CANONICAL_OPUS_MODEL);
    });

    test('/switch with instructions is batched when an existing job is active', async () => {
        mockActiveJobs = [{
            name: 'processPullRequestComment',
            data: { pullRequestNumber: 42, repoOwner: 'testowner', repoName: 'testrepo' },
        }];

        const event = createPRCommentEvent('/switch opus\nReview the code');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-batch-2', config);

        // Labels should still be updated (label mutation happens before batching check)
        assert.strictEqual(mockSafeUpdateLabels.mock.callCount(), 1);
        // The follow-up is not queued as its own job; only a drain job reads the list
        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        assertOnlyDrainJobQueued();
        // Comment should be stored for batch
        assert.strictEqual(config.redisClient.rpush.mock.callCount(), 1);
        const pendingComment = JSON.parse(config.redisClient.rpush.mock.calls[0].arguments[1] as string) as Record<string, unknown>;
        assert.strictEqual(pendingComment.commandMode, 'switch');
        assert.strictEqual(pendingComment.commandInstructions, 'Review the code');
        assert.strictEqual(pendingComment.llmOverride, CANONICAL_OPUS_MODEL);
    });

    test('/use enqueues normally when no existing job is active', async () => {
        // No active jobs (default)
        const event = createPRCommentEvent('/use opus');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-batch-3', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        assert.strictEqual(config.redisClient.rpush.mock.callCount(), 0);
    });

    test('/review is batched when a waiting job exists for the same PR', async () => {
        mockWaitingJobs = [{
            name: 'processPullRequestComment',
            data: { pullRequestNumber: 42, repoOwner: 'testowner', repoName: 'testrepo' },
        }];

        const event = createPRCommentEvent('/review codex');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-batch-4', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 0);
        assert.strictEqual(config.redisClient.rpush.mock.callCount(), 1);
        const pendingComment = JSON.parse(config.redisClient.rpush.mock.calls[0].arguments[1] as string) as Record<string, unknown>;
        assert.strictEqual(pendingComment.body, '');
        assert.strictEqual(pendingComment.commandMode, 'review');
        assert.deepStrictEqual(pendingComment.requestedModels, ['codex']);
        assert.deepStrictEqual(
            mockInvalidateAutomaticWork.mock.calls[0].arguments.slice(1),
            [{ owner: 'testowner', repo: 'testrepo', pr: 42, sourceCommentId: event.comment.id, sourceCommentRevision: manualRevisionIdentity(event.comment.updated_at, event.comment.body) }],
        );
    });

    test('tail-active automatic work gets a durable manual takeover after loop state becomes inactive', async () => {
        const takeoverSteps: string[] = [];
        mockQueueAdd.mock.mockImplementationOnce(async () => { takeoverSteps.push('enqueue'); });
        mockInvalidateAutomaticWork.mock.mockImplementationOnce(async () => {
            takeoverSteps.push('invalidate');
            return { workEpoch: 1, hadAutomaticWork: false };
        });
        mockActiveJobs = [{
            name: 'processPullRequestComment',
            data: {
                pullRequestNumber: 42,
                repoOwner: 'testowner',
                repoName: 'testrepo',
                ultrafixMeta: { mode: 'ultrafix', instructions: '', workEpoch: 0 },
            },
        }];

        const event = createPRCommentEvent('/review codex');
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-ultrafix-takeover', config);

        assert.strictEqual(config.redisClient.rpush.mock.callCount(), 0);
        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        const jobData = mockQueueAdd.mock.calls[0].arguments[1] as Record<string, unknown>;
        assert.strictEqual(jobData.commandMode, 'review');
        assert.deepStrictEqual(jobData.requestedModels, ['codex']);
        assert.strictEqual(mockInvalidateAutomaticWork.mock.callCount(), 1);
        const revisionSlug = manualRevisionSlug(event.comment.updated_at, event.comment.body);
        assert.strictEqual(
            mockQueueAdd.mock.calls[0].arguments[2].jobId,
            `pr-comments-batch-testowner-testrepo-42-${event.comment.id}-${revisionSlug}`,
        );
        assert.deepStrictEqual(takeoverSteps, ['invalidate', 'enqueue']);
    });

    test('failed manual takeover enqueue remains observable after automatic work is fenced', async () => {
        const enqueueError = new Error('queue unavailable');
        mockInvalidateAutomaticWork.mock.mockImplementationOnce(async () => ({ workEpoch: 1, hadAutomaticWork: true }));
        mockQueueAdd.mock.mockImplementationOnce(async () => { throw enqueueError; });
        mockActiveJobs = [{
            name: 'processPullRequestComment',
            data: {
                pullRequestNumber: 42,
                repoOwner: 'testowner',
                repoName: 'testrepo',
                ultrafixMeta: { mode: 'ultrafix', instructions: '', workEpoch: 0 },
            },
        }];

        const event = createPRCommentEvent('/fix address the findings');
        const config = createTestConfig();

        await assert.rejects(
            processCommentEvent(event, 'issue_comment', 'corr-ultrafix-takeover-failure', config),
            enqueueError,
        );

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        assert.strictEqual(mockInvalidateAutomaticWork.mock.callCount(), 1);
    });

    test('tracking refresh failure preserves the fenced job and suppresses redelivery', async () => {
        mockInvalidateAutomaticWork.mock.mockImplementation(async () => ({ workEpoch: 1, hadAutomaticWork: true }));
        mockActiveJobs = [{
            name: 'processPullRequestComment',
            data: {
                pullRequestNumber: 42,
                repoOwner: 'testowner',
                repoName: 'testrepo',
                ultrafixMeta: { mode: 'ultrafix', instructions: '', workEpoch: 0 },
            },
        }];

        const event = createPRCommentEvent('/fix address the findings');
        const config = createTestConfig();
        config.redisClient.setex.mock.mockImplementationOnce(async () => {
            throw new Error('tracking write response lost');
        });

        await processCommentEvent(event, 'issue_comment', 'corr-takeover-lost-response', config);
        const redelivery = await processCommentEvent(event, 'issue_comment', 'corr-takeover-redelivery', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        assert.strictEqual(mockInvalidateAutomaticWork.mock.callCount(), 1);
        assert.deepStrictEqual(redelivery, { status: 'ignored', reason: 'duplicate_delivery' });
        const revisionSlug = manualRevisionSlug(event.comment.updated_at, event.comment.body);
        assert.strictEqual(
            mockQueueAdd.mock.calls[0].arguments[2].jobId,
            `pr-comments-batch-testowner-testrepo-42-${event.comment.id}-${revisionSlug}`,
        );
    });

    test('an edited manual command fences and enqueues once under its new revision after the original job is terminal', async () => {
        const event = createPRCommentEvent('/fix original instructions');
        event.comment.id = 12345;
        event.comment.updated_at = '2026-08-09T10:00:00Z';
        const config = createTestConfig({ processCommentEvent });

        await processCommentEvent(event, 'issue_comment', 'corr-original-revision', config);

        // No active/waiting/delayed job represents the original BullMQ job having
        // reached a retained completed or failed state.
        event.comment.body = '/fix edited instructions';
        event.comment.updated_at = '2026-08-09T10:05:00Z';
        await handleCommentEdited(event, 'issue_comment', 'corr-edited-revision', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 2);
        const originalRevision = manualRevisionIdentity('2026-08-09T10:00:00Z', '/fix original instructions');
        const editedRevision = manualRevisionIdentity('2026-08-09T10:05:00Z', '/fix edited instructions');
        assert.deepStrictEqual(
            mockQueueAdd.mock.calls.map(call => call.arguments[2].jobId),
            [
                `pr-comments-batch-testowner-testrepo-42-12345-${originalRevision.replace(/[^a-zA-Z0-9_-]/g, '-')}`,
                `pr-comments-batch-testowner-testrepo-42-12345-${editedRevision.replace(/[^a-zA-Z0-9_-]/g, '-')}`,
            ],
        );
        assert.deepStrictEqual(
            mockInvalidateAutomaticWork.mock.calls.map(call => call.arguments[1]),
            [
                { owner: 'testowner', repo: 'testrepo', pr: 42, sourceCommentId: 12345, sourceCommentRevision: originalRevision },
                { owner: 'testowner', repo: 'testrepo', pr: 42, sourceCommentId: 12345, sourceCommentRevision: editedRevision },
            ],
        );
    });

    test('same-timestamp edits use distinct deterministic takeover and job identities', async () => {
        const event = createPRCommentEvent('/fix original instructions');
        event.comment.id = 12345;
        event.comment.updated_at = '2026-08-09T10:00:00Z';
        const config = createTestConfig({ processCommentEvent });

        await processCommentEvent(event, 'issue_comment', 'corr-same-second-original', config);
        event.comment.body = '/fix edited within the same second';
        await handleCommentEdited(event, 'issue_comment', 'corr-same-second-edit', config);

        const jobIds = mockQueueAdd.mock.calls.map(call => call.arguments[2].jobId);
        const takeoverIdentities = mockInvalidateAutomaticWork.mock.calls.map(call => call.arguments[1].sourceCommentRevision);
        assert.strictEqual(jobIds.length, 2);
        assert.notStrictEqual(jobIds[0], jobIds[1]);
        assert.notStrictEqual(takeoverIdentities[0], takeoverIdentities[1]);
        assert.match(jobIds[0] as string, /2026-08-09T10-00-00Z-[a-f0-9]{12}$/);
        assert.match(jobIds[1] as string, /2026-08-09T10-00-00Z-[a-f0-9]{12}$/);
    });

    test('later manual commands resume normal batching after an Ultrafix takeover', async () => {
        let workEpoch = 0;
        mockInvalidateAutomaticWork.mock.mockImplementation(async () => {
            workEpoch += 1;
            return { workEpoch, hadAutomaticWork: workEpoch === 1 };
        });
        mockActiveJobs = [{
            name: 'processPullRequestComment',
            data: {
                pullRequestNumber: 42,
                repoOwner: 'testowner',
                repoName: 'testrepo',
                ultrafixMeta: { mode: 'ultrafix', instructions: '', workEpoch: 0 },
            },
        }];
        const takeover = createPRCommentEvent('/review codex');
        const laterCommand = createPRCommentEvent('/review codex');
        laterCommand.comment.id = takeover.comment.id + 1;
        const config = createTestConfig();

        await processCommentEvent(takeover, 'issue_comment', 'corr-first-takeover', config);
        mockActiveJobs = [
            ...mockActiveJobs,
            {
                name: 'processPullRequestComment',
                data: {
                    pullRequestNumber: 42,
                    repoOwner: 'testowner',
                    repoName: 'testrepo',
                    commandMode: 'review',
                },
            },
        ];
        await processCommentEvent(laterCommand, 'issue_comment', 'corr-later-batch', config);

        // The takeover job, then the drain job for the batched later command.
        assert.strictEqual(mockQueueAdd.mock.callCount(), 2);
        assertOnlyDrainJobQueued(1);
        assert.strictEqual(config.redisClient.rpush.mock.callCount(), 1);
        const pendingComment = JSON.parse(
            config.redisClient.rpush.mock.calls[0].arguments[1] as string,
        ) as Record<string, unknown>;
        assert.strictEqual(pendingComment.commandMode, 'review');
    });

    test('batched slash commands on review comments preserve code-review context', async () => {
        mockActiveJobs = [{
            name: 'processPullRequestComment',
            data: { pullRequestNumber: 42, repoOwner: 'testowner', repoName: 'testrepo' },
        }];

        const event = createPRReviewCommentEvent('/use opus\nPlease fix this line');
        const config = createTestConfig();

        await processCommentEvent(event, 'pull_request_review_comment', 'corr-batch-review', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        assertOnlyDrainJobQueued();
        assert.strictEqual(config.redisClient.rpush.mock.callCount(), 1);
        const pendingComment = JSON.parse(config.redisClient.rpush.mock.calls[0].arguments[1] as string) as Record<string, unknown>;
        assert.strictEqual(pendingComment.type, 'review');
        assert.strictEqual(pendingComment.createdAt, event.comment.created_at);
        assert.strictEqual(pendingComment.hasCodeContext, true);
        assert.match(pendingComment.body as string, /Please fix this line/);
        assert.match(pendingComment.body as string, /--- Review Comment Context ---/);
        assert.match(pendingComment.body as string, /File: src\/auth\.ts/);
        assert.match(pendingComment.body as string, /Line: 27/);
        assert.match(pendingComment.body as string, /@@ -1,5 \+1,10 @@/);
    });
});

describe('commentEventHandler — follow-up stored behind a running job', () => {
    // #3686: a follow-up that arrived while a job for the PR was active was only
    // stored on the pending list. The active job had already claimed that list
    // and looked at it again only at the end of its cleanup, so a comment stored
    // after that look (or behind a job that ended along another path) had no
    // reader, and the list expired an hour later with no run and no comment.
    beforeEach(() => {
        mockQueueAdd.mock.resetCalls();
        mockOctokit.request.mock.resetCalls();
        mockActiveJobs = [];
        mockWaitingJobs = [];
        mockDelayedJobs = [];
        mockDelayedRunAt = {};
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: { head: { ref: 'feature-branch' }, labels: [{ name: 'AI' }], assignees: [] },
        }));
    });

    test('a follow-up stored behind an active job queues a drain job that will claim it', async () => {
        mockActiveJobs = [{
            id: 'pr-comments-batch-testowner-testrepo-42-1',
            name: 'processPullRequestComment',
            data: { pullRequestNumber: 42, repoOwner: 'testowner', repoName: 'testrepo', branchName: 'feature-branch', llm: 'claude-opus-5-5' },
        }];
        const event = createPRCommentEvent('Please also update the docs.', [createMockLabel('AI')]);
        const config = createTestConfig();

        const disposition = await processCommentEvent(event, 'issue_comment', 'corr-stored-active', config);

        assert.strictEqual(disposition.status, 'accepted');
        assert.strictEqual(config.redisClient.rpush.mock.callCount(), 1);
        const stored = JSON.parse(config.redisClient.rpush.mock.calls[0].arguments[1] as string) as { id: number };
        assert.strictEqual(stored.id, event.comment.id);
        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        assertOnlyDrainJobQueued();
        const [, data, options] = mockQueueAdd.mock.calls[0].arguments as [string, { branchName?: string; llm?: string | null }, { jobId: string; delay: number }];
        assert.strictEqual(data.branchName, 'feature-branch');
        assert.strictEqual(data.llm, 'claude-opus-5-5');
        assert.match(options.jobId, /^pr-comments-batch-testowner-testrepo-42-\d+$/);
        assert.ok(options.delay > 0);
    });

    test('a follow-up stored behind a delayed job is left to that job, which claims the list when it runs', async () => {
        mockActiveJobs = [{
            name: 'processPullRequestComment',
            data: { pullRequestNumber: 42, repoOwner: 'testowner', repoName: 'testrepo' },
        }];
        mockDelayedJobs = [{
            id: 'pr-comments-batch-testowner-testrepo-42-2',
            name: 'processPullRequestComment',
            data: { pullRequestNumber: 42, repoOwner: 'testowner', repoName: 'testrepo', comments: [] },
        }];
        mockDelayedRunAt = { 'pr-comments-batch-testowner-testrepo-42-2': Date.now() + 3000 };
        const event = createPRCommentEvent('One more thing.', [createMockLabel('AI')]);
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-stored-delayed', config);

        assert.strictEqual(config.redisClient.rpush.mock.callCount(), 1);
        assert.strictEqual(mockQueueAdd.mock.callCount(), 0);
    });

    test('a human follow-up gets its own drain even when both staged CI jobs wake within retention', async () => {
        const scope = { pullRequestNumber: 42, repoOwner: 'testowner', repoName: 'testrepo' };
        const marker = {
            generation: 'gen', expectedHeadSha: 'a'.repeat(40), route: { branchName: 'ci', llm: 'fixture' },
            primaryJobId: 'original', fallbackJobId: 'later',
        };
        mockDelayedJobs = (['primary', 'fallback'] as const).map(role => ({
            id: role === 'primary' ? marker.primaryJobId : marker.fallbackJobId,
            name: 'processPullRequestComment',
            data: { ...scope, comments: role === 'primary' ? [{ id: 1 }] : [], automaticCiCooldown: { ...marker, role } },
        }));
        mockDelayedRunAt = { original: Date.now() + 3000, later: Date.now() + 6000 };
        const event = createPRCommentEvent('Please update the documentation.', [createMockLabel('AI')]);
        const config = createTestConfig();

        const result = await processCommentEvent(event, 'issue_comment', 'corr-staged', config);
        assert.equal(result.status, 'accepted');
        const [key, stored] = config.redisClient.rpush.mock.calls[0].arguments as unknown as [string, string];
        assert.equal(mockQueueAdd.mock.callCount(), 1);
        assertOnlyDrainJobQueued();
        const [, data] = mockQueueAdd.mock.calls[0].arguments as unknown as [string, Record<string, unknown>];
        assert.equal(data.automaticCiCooldown, undefined);
        // Neither CI executor claims the ordinary list, even if it exits early.
        // The independent drain uses the worker's normal batch-claim path.
        const { claimPRCommentBatch } = await import('../src/jobs/prCommentCommandOwnership.js');
        const pending = [stored];
        const claimed = await claimPRCommentBatch({ data } as never, [], {
            correlatedLogger: mockLoggerInstance as never,
            redisClient: { eval: async (_script: string, _count: number, claimKey: string) => claimKey === key ? pending.splice(0) : [] } as never,
            queue: { getActive: async () => [], getWaiting: async () => [], getDelayed: async () => [] },
        });
        assert.deepEqual(claimed.pickedUpComments.map(comment => comment.id), [event.comment.id]);
        assert.equal(pending.length, 0);
    });

    test('a usage-limit retry that runs after the pending list expires does not count as a reader', async () => {
        // The retry carries only the comments its attempt already claimed; a
        // comment stored now expires with the list an hour before it runs.
        const retryId = 'pr-comments-batch-testowner-testrepo-42-claude-opus-5-5-feature-branch-ratelimit-retry';
        mockActiveJobs = [{
            name: 'processPullRequestComment',
            data: { pullRequestNumber: 42, repoOwner: 'testowner', repoName: 'testrepo', branchName: 'feature-branch' },
        }];
        mockDelayedJobs = [{
            id: retryId,
            name: 'processPullRequestComment',
            data: { pullRequestNumber: 42, repoOwner: 'testowner', repoName: 'testrepo', comments: [{ id: 1, body: 'earlier request' }] },
        }];
        mockDelayedRunAt = { [retryId]: Date.now() + 60 * 60 * 1000 + 5 * 60 * 1000 };
        const event = createPRCommentEvent('Arrived while the delay notice was posting.', [createMockLabel('AI')]);
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-stored-distant-retry', config);

        assert.strictEqual(config.redisClient.rpush.mock.callCount(), 1);
        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        assertOnlyDrainJobQueued();
        const [, , options] = mockQueueAdd.mock.calls[0].arguments as [string, unknown, { delay: number }];
        assert.ok(options.delay < 60_000, 'the drain runs well before the pending list expires');
    });

    test('a delayed job whose run time cannot be read does not count as a reader', async () => {
        mockDelayedJobs = [{
            id: 'pr-comments-batch-testowner-testrepo-42-unknown',
            name: 'processPullRequestComment',
            data: { pullRequestNumber: 42, repoOwner: 'testowner', repoName: 'testrepo', comments: [] },
        }];
        mockActiveJobs = [{ name: 'processPullRequestComment', data: { pullRequestNumber: 42, repoOwner: 'testowner', repoName: 'testrepo' } }];
        const event = createPRCommentEvent('And the README.', [createMockLabel('AI')]);
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-stored-unknown-delay', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        assertOnlyDrainJobQueued();
    });

    test('a queued job for another pull request does not count as a reader', async () => {
        mockActiveJobs = [{
            name: 'processPullRequestComment',
            data: { pullRequestNumber: 42, repoOwner: 'testowner', repoName: 'testrepo' },
        }];
        mockWaitingJobs = [{
            name: 'processPullRequestComment',
            data: { pullRequestNumber: 43, repoOwner: 'testowner', repoName: 'testrepo' },
        }];
        const event = createPRCommentEvent('Rename the helper.', [createMockLabel('AI')]);
        const config = createTestConfig();

        await processCommentEvent(event, 'issue_comment', 'corr-stored-other-pr', config);

        assert.strictEqual(mockQueueAdd.mock.callCount(), 1);
        assertOnlyDrainJobQueued();
    });
});

describe('commentEventHandler — comment revision cancellation', () => {
    beforeEach(() => {
        mockLoggerInstance.info.mock.resetCalls();
        mockActiveJobs = [];
        mockWaitingJobs = [];
        mockDelayedJobs = [];
    });

    test('a locked job keeps its abort signal and dedup claim while other revisions are withdrawn', async () => {
        const locked = new Error('Job is locked');
        const removeActive = mock.fn(async () => { throw locked; });
        const removeDelayed = mock.fn(async () => {});
        const data = {
            pullRequestNumber: 42, repoOwner: 'testowner', repoName: 'testrepo',
            comments: [{ id: 123, body: 'old request', author: 'integry', type: 'issue' }],
        };
        mockActiveJobs = [{ id: 'active-revision', name: 'processPullRequestComment', data, remove: removeActive }];
        mockDelayedJobs = [{ id: 'delayed-revision', name: 'processPullRequestComment', data, remove: removeDelayed }];
        const event = createPRCommentEvent('updated request');
        event.comment.id = 123;
        const reprocess = mock.fn(async () => {});
        const config = createTestConfig({ processCommentEvent: reprocess });
        const claim = 'pr-comment-processed:testowner:testrepo:42:123';
        await config.redisClient.setex(claim, 86400, 'claimed');

        await assert.rejects(handleCommentEdited(event, 'issue_comment', 'corr-locked', config), locked);
        assert.equal(removeDelayed.mock.callCount(), 1);
        assert.equal(JSON.parse((await config.redisClient.get('worker:abort:active-revision'))!).reason, 'comment_edited');
        assert.equal(await config.redisClient.get(claim), 'claimed');
        assert.equal(reprocess.mock.callCount(), 0);
    });

    test('deleting an automatic source preserves its exact delayed primary, but still signals active workers', async () => {
        const remove = mock.fn(async () => {});
        const data = { pullRequestNumber: 42, repoOwner: 'testowner', repoName: 'testrepo', branchName: 'ci', llm: 'fixture',
            automaticCiCooldown: { primaryJobId: 'original', fallbackJobId: 'later', role: 'primary', generation: 'gen',
                expectedHeadSha: 'a'.repeat(40), route: { branchName: 'ci', llm: 'fixture' } },
            comments: [{ id: 123, type: 'issue', author: 'app[bot]', body: 'fixture', automaticCiReport: { commentId: 123,
                authorId: 12, revision: 'b'.repeat(64), updatedAt: 123, origin: 'propr-app',
                scope: { owner: 'testowner', repo: 'testrepo', prNumber: 42 } } }] };
        const job = { id: 'original', name: 'processPullRequestComment', data, remove, getState: async () => 'delayed' };
        const event = createPRCommentEvent('old report');
        event.comment.id = 123;
        const config = createTestConfig();
        mockDelayedJobs = [job];
        await handleCommentDeleted(event, 'issue_comment', 'corr', config);
        assert.equal(remove.mock.callCount(), 0);
        assert.equal(JSON.parse((await config.redisClient.get('worker:abort:original'))!).commentId, 123);
        mockDelayedJobs = [];
        mockActiveJobs = [{ ...job, getState: async () => 'active' }];
        await assert.rejects(handleCommentDeleted(event, 'issue_comment', 'corr', config), /processing a source withdrawal/);
        assert.equal(remove.mock.callCount(), 0);
    });

    test('deleting an active revision-based manual job uses its exact worker abort key', async () => {
        const remove = mock.fn(async () => {});
        mockActiveJobs = [{
            id: 'pr-comments-batch-testowner-testrepo-42-123-2026-08-09T10-00-00Z',
            name: 'processPullRequestComment',
            data: {
                pullRequestNumber: 42,
                repoOwner: 'testowner',
                repoName: 'testrepo',
                commandMode: 'fix',
                comments: [{ id: 123, body: 'please fix this', author: 'integry', type: 'issue' }],
            },
            remove,
        }];
        const event = createPRCommentEvent('please fix this');
        event.comment.id = 123;
        const config = createTestConfig();

        await handleCommentDeleted(event, 'issue_comment', 'corr-delete-delayed', config);

        assert.strictEqual(remove.mock.callCount(), 1);
        assert.strictEqual(config.redisClient.set.mock.calls[0].arguments[0], 'worker:abort:pr-comments-batch-testowner-testrepo-42-123-2026-08-09T10-00-00Z');
        assert.strictEqual(config.redisClient.del.mock.callCount(), 1);
        assert.strictEqual(
            config.redisClient.del.mock.calls[0].arguments[0],
            'pr-comment-processed:testowner:testrepo:42:123'
        );
    });

    test('editing an active revision-based manual job uses its exact worker abort key', async () => {
        const remove = mock.fn(async () => {});
        mockActiveJobs = [{
            id: 'pr-comments-batch-testowner-testrepo-42-123-2026-08-09T10-00-00Z',
            name: 'processPullRequestComment',
            data: {
                pullRequestNumber: 42,
                repoOwner: 'testowner',
                repoName: 'testrepo',
                commandMode: 'review',
                comments: [{ id: 123, body: 'please review this', author: 'integry', type: 'issue' }],
            },
            remove,
        }];
        const event = createPRCommentEvent('/review codex');
        event.comment.id = 123;
        const config = createTestConfig();

        await handleCommentEdited(event, 'issue_comment', 'corr-edit-active-manual', config);

        assert.strictEqual(remove.mock.callCount(), 1);
        assert.strictEqual(config.redisClient.set.mock.calls[0].arguments[0], 'worker:abort:pr-comments-batch-testowner-testrepo-42-123-2026-08-09T10-00-00Z');
        assert.strictEqual(config.redisClient.del.mock.calls[0].arguments[0], 'pr-comment-processed:testowner:testrepo:42:123');
    });
});

describe('applyPendingCommentCommandContext', () => {
    test('selects the same pending command for every mixed-timestamp input permutation', () => {
        const comments = [
            {
                id: 300,
                createdAt: '2026-08-09T10:00:00Z',
                body: '',
                author: 'alice',
                type: 'issue' as const,
                commandMode: 'fix' as const,
                commandInstructions: 'selected by legacy ID ordering',
            },
            {
                id: 200,
                body: '',
                author: 'alice',
                type: 'issue' as const,
                commandMode: 'review' as const,
                commandInstructions: '',
            },
            {
                id: 100,
                createdAt: '2026-08-09T11:00:00Z',
                body: '',
                author: 'alice',
                type: 'issue' as const,
                commandMode: 'switch' as const,
                commandInstructions: '',
            },
        ];
        const permutations = [
            [0, 1, 2],
            [0, 2, 1],
            [1, 0, 2],
            [1, 2, 0],
            [2, 0, 1],
            [2, 1, 0],
        ];

        for (const permutation of permutations) {
            const jobData = {
                pullRequestNumber: 42,
                repoOwner: 'testowner',
                repoName: 'testrepo',
                correlationId: 'corr-mixed-command-chronology',
                commandMode: 'default' as const,
                commandCommentId: undefined as number | undefined,
            };

            applyPendingCommentCommandContext(
                jobData,
                permutation.map(index => comments[index]),
                mockLoggerInstance as never,
            );

            assert.strictEqual(jobData.commandCommentId, 300, `permutation ${permutation.join(',')}`);
        }
    });

    test('selects the same model override for every mixed-timestamp input permutation', () => {
        const comments = [
            {
                id: 300,
                createdAt: '2026-08-09T10:00:00Z',
                body: '',
                author: 'alice',
                type: 'issue' as const,
                llmOverride: 'claude-opus-4-6',
            },
            {
                id: 200,
                body: '',
                author: 'alice',
                type: 'issue' as const,
                llmOverride: 'claude-sonnet-4-6',
            },
            {
                id: 100,
                createdAt: '2026-08-09T11:00:00Z',
                body: '',
                author: 'alice',
                type: 'issue' as const,
                llmOverride: 'codex:gpt-5.6-sol',
            },
        ];
        const permutations = [
            [0, 1, 2],
            [0, 2, 1],
            [1, 0, 2],
            [1, 2, 0],
            [2, 0, 1],
            [2, 1, 0],
        ];

        for (const permutation of permutations) {
            const jobData = {
                pullRequestNumber: 42,
                repoOwner: 'testowner',
                repoName: 'testrepo',
                correlationId: 'corr-mixed-override-chronology',
                commandMode: 'default' as const,
                llm: 'initial-model',
            };

            applyPendingCommentCommandContext(
                jobData,
                permutation.map(index => comments[index]),
                mockLoggerInstance as never,
            );

            assert.strictEqual(jobData.llm, 'claude-opus-4-6', `permutation ${permutation.join(',')}`);
        }
    });

    test('orders issue and review commands by creation time instead of cross-resource IDs', () => {
        const jobData = {
            pullRequestNumber: 42,
            repoOwner: 'testowner',
            repoName: 'testrepo',
            correlationId: 'corr-cross-type-order',
            comments: [{
                id: 900,
                createdAt: '2026-08-09T09:00:00Z',
                body: '',
                author: 'alice',
                type: 'issue' as const,
            }],
            commandCommentId: 900,
            commandCommentCreatedAt: '2026-08-09T09:00:00Z',
            commandCommentType: 'issue' as const,
            commandMode: 'fix' as const,
            commandInstructions: 'queued fix',
        };
        const commentsToProcess = [
            ...jobData.comments,
            {
                id: 10,
                createdAt: '2026-08-09T09:01:00Z',
                body: '',
                author: 'alice',
                type: 'review' as const,
                commandMode: 'review' as const,
                requestedModels: [],
                commandInstructions: '',
            },
        ];

        applyPendingCommentCommandContext(jobData, commentsToProcess, mockLoggerInstance as never);

        assert.strictEqual(jobData.commandMode, 'review');
        assert.strictEqual(jobData.commandCommentId, 10);
        assert.strictEqual(jobData.commandCommentCreatedAt, '2026-08-09T09:01:00Z');
        assert.strictEqual(jobData.commandCommentType, 'review');
    });

    test('ignores an older cross-type override even when its resource ID is larger', () => {
        const jobData = {
            pullRequestNumber: 42,
            repoOwner: 'testowner',
            repoName: 'testrepo',
            correlationId: 'corr-cross-type-cutoff',
            comments: [{
                id: 10,
                createdAt: '2026-08-09T09:01:00Z',
                body: '',
                author: 'alice',
                type: 'issue' as const,
            }],
            commandCommentId: 10,
            commandCommentCreatedAt: '2026-08-09T09:01:00Z',
            commandCommentType: 'issue' as const,
            commandMode: 'review' as const,
            llm: 'codex:gpt-5.6-sol',
        };
        const commentsToProcess = [
            ...jobData.comments,
            {
                id: 900,
                createdAt: '2026-08-09T09:00:00Z',
                body: '',
                author: 'alice',
                type: 'review' as const,
                commandMode: 'use' as const,
                llmOverride: 'claude-opus-4-6',
            },
        ];

        applyPendingCommentCommandContext(jobData, commentsToProcess, mockLoggerInstance as never);

        assert.strictEqual(jobData.llm, 'codex:gpt-5.6-sol');
    });

    test('does not let an older pending command override a newer queued command', () => {
        const jobData = {
            pullRequestNumber: 42,
            repoOwner: 'testowner',
            repoName: 'testrepo',
            correlationId: 'corr-pending-order',
            comments: [{ id: 200, body: '', author: 'alice', type: 'issue' as const }],
            commandCommentId: 200,
            commandMode: 'review' as const,
            ultrafixMeta: { mode: 'ultrafix' as const, instructions: '' },
        };
        const commentsToProcess = [
            ...jobData.comments,
            {
                id: 199,
                body: 'Fix F7',
                author: 'alice',
                type: 'issue' as const,
                commandMode: 'fix' as const,
                commandInstructions: 'Fix F7',
            },
        ];

        applyPendingCommentCommandContext(jobData, commentsToProcess, mockLoggerInstance as never);

        assert.strictEqual(jobData.commandMode, 'review');
        assert.ok(jobData.ultrafixMeta);
    });

    test('does not let an older model override replace a newer queued command model', () => {
        const jobData = {
            pullRequestNumber: 42,
            repoOwner: 'testowner',
            repoName: 'testrepo',
            correlationId: 'corr-pending-model-order',
            comments: [{ id: 200, body: '', author: 'alice', type: 'issue' as const }],
            commandCommentId: 200,
            commandMode: 'review' as const,
            llm: 'codex:gpt-5.6-sol',
        };
        const commentsToProcess = [
            ...jobData.comments,
            {
                id: 199,
                body: '',
                author: 'alice',
                type: 'issue' as const,
                commandMode: 'use' as const,
                llmOverride: 'claude-opus-4-6',
            },
        ];

        applyPendingCommentCommandContext(jobData, commentsToProcess, mockLoggerInstance as never);

        assert.strictEqual(jobData.llm, 'codex:gpt-5.6-sol');
    });

    test('latest manual command clears inherited Ultrafix metadata', () => {
        const jobData = {
            pullRequestNumber: 42,
            repoOwner: 'testowner',
            repoName: 'testrepo',
            correlationId: 'corr-pending-manual',
            comments: [{ id: 98, body: '', author: 'alice', type: 'issue' as const }],
            commandCommentId: 98,
            commandMode: 'review' as const,
            ultrafixMeta: { mode: 'ultrafix' as const, instructions: '' },
        };
        const commentsToProcess = [
            ...jobData.comments,
            {
                id: 99,
                body: 'Fix F3',
                author: 'alice',
                type: 'issue' as const,
                commandMode: 'fix' as const,
                commandInstructions: 'Fix F3',
            },
        ];

        applyPendingCommentCommandContext(jobData, commentsToProcess, mockLoggerInstance as never);

        assert.strictEqual(jobData.commandMode, 'fix');
        assert.strictEqual(jobData.ultrafixMeta, undefined);
        assert.strictEqual(jobData.commandCommentId, 99);
    });

    test('keeps an earlier /use llm override when a later pending /fix becomes the active command', () => {
        const jobData = {
            pullRequestNumber: 42,
            repoOwner: 'testowner',
            repoName: 'testrepo',
            correlationId: 'corr-pending-1',
            commandMode: 'default' as const,
            llm: 'claude-sonnet-4-6',
        };
        const commentsToProcess = [
            {
                id: 100,
                body: 'Use opus',
                author: 'alice',
                type: 'issue' as const,
                commandMode: 'use' as const,
                commandInstructions: '',
                llmOverride: 'claude-opus-4-6',
            },
            {
                id: 101,
                body: 'Fix the auth bug',
                author: 'alice',
                type: 'issue' as const,
                commandMode: 'fix' as const,
                commandInstructions: 'Fix the auth bug',
            },
        ];

        applyPendingCommentCommandContext(jobData, commentsToProcess, mockLoggerInstance as never);

        assert.strictEqual(jobData.commandMode, 'fix');
        assert.strictEqual(jobData.commandInstructions, 'Fix the auth bug');
        assert.strictEqual(jobData.llm, 'claude-opus-4-6');
        assert.strictEqual((jobData as { llmOverride?: string }).llmOverride, 'claude-opus-4-6', 'the override beats the PR model label');
    });

    test('promotes a /use override when a later model-less /review becomes active', () => {
        const jobData = {
            pullRequestNumber: 42,
            repoOwner: 'testowner',
            repoName: 'testrepo',
            correlationId: 'corr-pending-review',
            commandMode: 'default' as const,
            llm: 'claude-sonnet-4-6',
            requestedModels: undefined as string[] | undefined,
        };
        const commentsToProcess = [
            {
                id: 102,
                body: '',
                author: 'alice',
                type: 'issue' as const,
                commandMode: 'use' as const,
                requestedModels: ['claude-opus-4-6'],
                commandInstructions: '',
                llmOverride: 'claude-opus-4-6',
            },
            {
                id: 103,
                body: '',
                author: 'alice',
                type: 'issue' as const,
                commandMode: 'review' as const,
                requestedModels: [],
                commandInstructions: '',
            },
        ];

        applyPendingCommentCommandContext(jobData, commentsToProcess, mockLoggerInstance as never);

        assert.strictEqual(jobData.commandMode, 'review');
        assert.strictEqual(jobData.llm, 'claude-opus-4-6');
        assert.deepStrictEqual(jobData.requestedModels, ['claude-opus-4-6']);
    });

    test('promotes a queued /use override when a newer model-less /review becomes active', () => {
        const jobData = {
            pullRequestNumber: 42,
            repoOwner: 'testowner',
            repoName: 'testrepo',
            correlationId: 'corr-queued-use-review',
            comments: [{
                id: 800,
                createdAt: '2026-08-09T09:00:00Z',
                body: '',
                author: 'alice',
                type: 'issue' as const,
            }],
            commandCommentId: 800,
            commandCommentCreatedAt: '2026-08-09T09:00:00Z',
            commandCommentType: 'issue' as const,
            commandMode: 'use' as const,
            llm: 'claude-opus-4-6',
            requestedModels: ['claude-opus-4-6'],
        };
        const commentsToProcess = [
            ...jobData.comments,
            {
                id: 20,
                createdAt: '2026-08-09T09:01:00Z',
                body: '',
                author: 'alice',
                type: 'review' as const,
                commandMode: 'review' as const,
                requestedModels: [],
                commandInstructions: '',
            },
        ];

        applyPendingCommentCommandContext(jobData, commentsToProcess, mockLoggerInstance as never);

        assert.strictEqual(jobData.commandMode, 'review');
        assert.strictEqual(jobData.llm, 'claude-opus-4-6');
        assert.deepStrictEqual(jobData.requestedModels, ['claude-opus-4-6']);
    });
});

describe('partitionCommentsByModelOverride (#4147)', () => {
    const comment = (id: number, llmOverride?: string) => ({
        id, body: `comment ${id}`, author: 'alice', type: 'issue' as const,
        ...(llmOverride ? { commandMode: 'use' as const, requestedModels: [llmOverride], llmOverride } : {}),
    });
    const job = (extra: Record<string, unknown> = {}) => ({
        pullRequestNumber: 42, repoOwner: 'testowner', repoName: 'testrepo', correlationId: 'corr-partition', ...extra,
    });

    test('keeps a batch whose comments all ask for the same model, or none', () => {
        const own = comment(1, 'antigravity-flash38');
        const pending = [comment(2), comment(3, 'antigravity-flash38')];
        const result = partitionCommentsByModelOverride(
            job({ commandMode: 'use', commandCommentId: 1, llm: 'antigravity-flash38', llmOverride: 'antigravity-flash38' }),
            [own, ...pending], pending,
        );
        assert.deepStrictEqual(result.commentsToProcess.map(c => c.id), [1, 2, 3]);
        assert.deepStrictEqual(result.deferredComments, []);
        assert.strictEqual(result.modelOverride, 'antigravity-flash38');
    });

    test('defers the first comment asking for another model, and everything after it', () => {
        const own = comment(1, 'antigravity-flash38');
        const pending = [comment(2), comment(3, 'codex-astra'), comment(4), comment(5, 'antigravity-flash38')];
        const result = partitionCommentsByModelOverride(
            job({ commandMode: 'use', commandCommentId: 1, llm: 'antigravity-flash38', llmOverride: 'antigravity-flash38' }),
            [own, ...pending], pending,
        );
        assert.deepStrictEqual(result.commentsToProcess.map(c => c.id), [1, 2]);
        assert.deepStrictEqual(result.deferredComments.map(c => c.id), [3, 4, 5]);
        assert.strictEqual(result.modelOverride, 'antigravity-flash38');
    });

    test('a plain job takes the first pending /use model and defers a different one', () => {
        const own = comment(1);
        const pending = [comment(2, 'codex-astra'), comment(3, 'antigravity-flash38')];
        const result = partitionCommentsByModelOverride(job({ commandMode: 'default', llm: 'claude-opus55' }), [own, ...pending], pending);
        assert.deepStrictEqual(result.commentsToProcess.map(c => c.id), [1, 2]);
        assert.deepStrictEqual(result.deferredComments.map(c => c.id), [3]);
        assert.strictEqual(result.modelOverride, 'codex-astra');
    });

    test('a /use job queued before llmOverride existed still names its model', () => {
        const own = comment(1);
        const result = partitionCommentsByModelOverride(
            job({ commandMode: 'use', commandCommentId: 1, llm: 'antigravity-flash38', requestedModels: ['antigravity-flash38'] }),
            [own], [],
        );
        assert.strictEqual(result.modelOverride, 'antigravity-flash38');
    });

    test('a plain batch has no model override', () => {
        const result = partitionCommentsByModelOverride(job({ commandMode: 'default', llm: 'claude-opus55' }), [comment(1), comment(2)], [comment(2)]);
        assert.strictEqual(result.modelOverride, undefined);
        assert.deepStrictEqual(result.deferredComments, []);
    });

    test('names every comment that asked for the kept model, and none of the deferred ones', () => {
        const own = comment(1, 'antigravity-flash38');
        const pending = [comment(2), comment(3, 'antigravity-flash38'), comment(4, 'codex-astra')];
        const result = partitionCommentsByModelOverride(
            job({ commandMode: 'use', commandCommentId: 1, llm: 'antigravity-flash38', llmOverride: 'antigravity-flash38' }),
            [own, ...pending], pending,
        );
        // The queued command first, then each kept comment asking for its model.
        assert.deepStrictEqual(result.modelOverrideRequests.map(request => request.commentId), [1, 1, 3]);
        assert.ok(result.modelOverrideRequests.every(request => request.model === 'antigravity-flash38'));
    });

    test('the override lapses once no comment that asked for it survives validation', () => {
        const own = comment(1);
        const pending = [comment(2, 'antigravity-flash38')];
        const { modelOverrideRequests } = partitionCommentsByModelOverride(job({ commandMode: 'default', llm: 'claude-opus55' }), [own, ...pending], pending);
        assert.strictEqual(selectSurvivingModelOverride(modelOverrideRequests, [own, ...pending]), 'antigravity-flash38');
        assert.strictEqual(selectSurvivingModelOverride(modelOverrideRequests, [own]), undefined, 'the deleted /use comment no longer chooses the model');
    });
});
