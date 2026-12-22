import { test, mock, describe, beforeEach } from 'node:test';
import assert from 'node:assert';
import type { PullRequestEvent, PushEvent } from '@octokit/webhooks-types';
import { ALL_MODELS, DOT_MODEL_ID } from '@propr/shared';

const dotConfig = { id: 'fixture-dot-id', alias: 'external-dot', type: 'dot', enabled: true, supportedModels: [DOT_MODEL_ID] };
const localConfig = { id: 'fixture-local-id', alias: 'local', type: 'codex', enabled: true, supportedModels: ['gpt-6.3-astra'] };
let dotConfigured = true;
let storedDotId = dotConfig.id;
let otherDotConfigured = false;
const otherDotConfig = { ...dotConfig, id: 'other-dot-id', alias: 'other-dot' };
let liveDotConfigured = true;
await mock.module('../packages/core/src/agents/AgentRegistry.js', {
    namedExports: {
        AgentRegistry: { getInstance: () => ({
            ensureInitialized: async () => {},
            getAllAgents: () => [localConfig, ...(liveDotConfigured ? [dotConfig] : []), ...(otherDotConfigured ? [otherDotConfig] : [])].map(config => ({ config })),
            getAllConfigs: async () => [localConfig, dotConfig],
            getAgentByAlias: (alias: string) => liveDotConfigured && alias === dotConfig.alias ? { config: dotConfig } : undefined,
        }) },
    },
});

// Mock Octokit used by all helper functions
const mockOctokit = {
    request: mock.fn(),
    graphql: mock.fn()
};

// Mock simple-git (transitive dependency)
await mock.module('simple-git', {
    namedExports: {
        simpleGit: mock.fn(() => ({})),
        SimpleGit: class {}
    }
});

// Mock ioredis
await mock.module('ioredis', {
    namedExports: {
        Redis: function Redis() {
            return { on: mock.fn(), quit: mock.fn(async () => {}) };
        }
    }
});

// Mock bullmq
const mockQueueAdd = mock.fn(async (..._args: unknown[]) => {});
await mock.module('bullmq', {
    namedExports: {
        Queue: function Queue() {
            return { add: mockQueueAdd, close: mock.fn(), on: mock.fn() };
        },
        Worker: function Worker() {
            return { on: mock.fn(), close: mock.fn() };
        }
    }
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
    }
});

// Mock GitHub auth
await mock.module('../packages/core/src/auth/githubAuth.js', {
    namedExports: {
        getAuthenticatedOctokit: mock.fn(async () => mockOctokit),
        getGitHubInstallationToken: mock.fn(async () => 'mock-token'),
    }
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
    }
});

// Stored configuration: the instance default row and the monitored repositories.
// Keys in failingConfigReads behave like a failed DB read: the lenient reader
// returns its fallback (as configStore does), the strict reader throws.
const storedConfig = new Map<string, unknown>();
const failingConfigReads = new Set<string>();
await mock.module('../packages/core/src/config/configStore.js', {
    namedExports: {
        getConfig: mock.fn(async (key: string, fallback: unknown, options?: { fresh?: boolean }) => {
            if (key === 'agents') {
                if (!options?.fresh) return [localConfig, dotConfig]; // Simulate the worker's stale config cache.
                if (failingConfigReads.has(key)) throw new Error('agents read failed');
                return [localConfig, { ...dotConfig, id: storedDotId, enabled: dotConfigured }, ...(otherDotConfigured ? [otherDotConfig] : [])];
            }
            return !failingConfigReads.has(key) && storedConfig.has(key) ? storedConfig.get(key) : fallback;
        }),
        getConfigStrict: mock.fn(async (key: string, fallback: unknown) => {
            if (failingConfigReads.has(key)) throw new Error(`read failed: ${key}`);
            return storedConfig.has(key) ? storedConfig.get(key) : fallback;
        }),
        getConfigWithClient: mock.fn(async (_key: string, fallback: unknown) => fallback),
        saveConfig: mock.fn(async () => true),
    }
});

// Preserve the real loadAgents reader while isolating unrelated image/OAuth services.
await mock.module('../packages/core/src/agents/version/versionService.js', {
    namedExports: {
        computeContentHash: mock.fn(),
        generateAgentBundleImageTag: mock.fn(),
        getAgentCliVersionMatrix: mock.fn(),
    },
});
await mock.module('../packages/core/src/agents/dot/dotOAuthRegistration.js', {
    namedExports: { hasActiveDotOAuthRegistration: async () => false },
});

// Trigger labels: processing label `AI`, PR label `propr`.
await mock.module('../packages/core/src/config/configManager.js', {
    namedExports: {
        loadValidTriggerLabels: mock.fn(async () => ['AI', 'propr']),
        hasValidTriggerLabel: async (labels: string[]) => labels.includes('AI') || labels.includes('propr'),
    }
});

// ProPR task rows (repository + pr_number)
const taskRows: Array<{ repository: string; pr_number: number }> = [];
function createTaskQuery() {
    let repository = '';
    let prNumber = -1;
    const query = {
        whereRaw: (_sql: string, bindings: string[]) => { repository = bindings[0]; return query; },
        andWhere: (where: { pr_number: number }) => { prNumber = where.pr_number; return query; },
        first: async () => taskRows.find(row => row.repository.toLowerCase() === repository && row.pr_number === prNumber),
    };
    return query;
}
await mock.module('../packages/core/src/db/connection.js', {
    namedExports: { db: mock.fn(() => createTaskQuery()) }
});

// Mock taskQueue
const mockGetIssueQueue = mock.fn(async () => ({ add: mockQueueAdd }));
await mock.module('../packages/core/src/queue/taskQueue.js', {
    namedExports: {
        getIssueQueue: mockGetIssueQueue,
    }
});

// Import the module under test
const { revalidateManualDotMergeRoute } = await import('../packages/core/src/config/manualDotMergeRoute.js');
const { handlePullRequestConflictDetection, handlePushConflictDetection, handleMergeCommand } = await import('../packages/core/src/webhook/mergeConflictDetector.js');
const { sweepConflictedPullRequests, getMergeConflictSweepIntervalMs, classifyMergeability, CONFLICT_PUSH_DEBOUNCE_MS, RESERVE_CONFLICT_ATTEMPT_SCRIPT, RELEASE_CONFLICT_ATTEMPT_SCRIPT } = await import('../packages/core/src/webhook/mergeConflictAutoResolve.js');

const sleeps: number[] = [];
const deps = { sleep: async (ms: number) => { sleeps.push(ms); } };

// Mock Redis client factory supporting SET NX EX, INCR/DECR, EXPIRE and the
// reservation scripts (each EVAL runs synchronously, i.e. atomically, like Redis).
function createMockRedis() {
    const store = new Map<string, string>();
    const ttls = new Map<string, number>();
    return {
        eval: mock.fn(async (script: string, _numKeys: number, dedupKey: string, attemptsKey: string, ...args: Array<string | number>) => {
            const attempts = Number(store.get(attemptsKey) ?? 0);
            if (script === RESERVE_CONFLICT_ATTEMPT_SCRIPT) {
                const [value, dedupTtl, limit, window] = args;
                if (store.has(dedupKey)) return 'already_queued';
                if (attempts >= Number(limit)) return 'attempt_limit';
                store.set(dedupKey, String(value));
                ttls.set(dedupKey, Number(dedupTtl));
                store.set(attemptsKey, String(attempts + 1));
                if (!ttls.has(attemptsKey)) ttls.set(attemptsKey, Number(window));
                return 'reserved';
            }
            if (script === RELEASE_CONFLICT_ATTEMPT_SCRIPT) {
                store.delete(dedupKey);
                if (attempts > 0) store.set(attemptsKey, String(attempts - 1));
                return 1;
            }
            throw new Error('unexpected script');
        }),
        get: mock.fn(async (key: string) => store.get(key) ?? null),
        set: mock.fn(async (key: string, value: string, _ex: 'EX', seconds: number, nx: 'NX') => {
            if (nx === 'NX' && store.has(key)) return null;
            store.set(key, value);
            ttls.set(key, seconds);
            return 'OK';
        }),
        del: mock.fn(async (key: string) => { store.delete(key); }),
        incr: mock.fn(async (key: string) => { const next = Number(store.get(key) ?? 0) + 1; store.set(key, String(next)); return next; }),
        decr: mock.fn(async (key: string) => { const next = Number(store.get(key) ?? 0) - 1; store.set(key, String(next)); return next; }),
        expire: mock.fn(async (key: string, seconds: number) => { ttls.set(key, seconds); }),
        _store: store,
        _ttls: ttls,
    };
}

function createMockPREvent(options: { action?: string; prNumber?: number; repoFullName?: string } = {}): PullRequestEvent {
    const { action = 'synchronize', prNumber = 42, repoFullName = 'test-owner/test-repo' } = options;
    return {
        action,
        pull_request: { number: prNumber, state: 'open', draft: false, labels: [] },
        repository: { full_name: repoFullName, name: repoFullName.split('/')[1], owner: { login: repoFullName.split('/')[0] } },
    } as unknown as PullRequestEvent;
}

function createMockPushEvent(options: { ref?: string; repoFullName?: string; deleted?: boolean } = {}): PushEvent {
    const { ref = 'refs/heads/main', repoFullName = 'test-owner/test-repo', deleted = false } = options;
    return {
        ref,
        deleted,
        commits: [{ id: 'commit-sha-1', message: 'test commit' }],
        repository: { full_name: repoFullName, name: repoFullName.split('/')[1], owner: { login: repoFullName.split('/')[0] } },
    } as unknown as PushEvent;
}

interface PullRequestState {
    number?: number;
    state?: string;
    mergeable?: boolean | null;
    mergeableState?: string;
    draft?: boolean;
    headSha?: string;
    baseSha?: string;
    labels?: Array<{ name: string }>;
    headRepo?: { full_name: string } | null;
    baseRepo?: { id: number; html_url: string };
}

function pullRequest(options: PullRequestState = {}) {
    return {
        number: options.number ?? 42,
        state: options.state ?? 'open',
        mergeable: options.mergeable === undefined ? false : options.mergeable,
        mergeable_state: options.mergeableState ?? (options.mergeable === null ? 'unknown' : 'dirty'),
        draft: options.draft ?? false,
        head: { ref: 'feature-branch', sha: options.headSha ?? 'head-sha-123', repo: options.headRepo === undefined ? { full_name: 'test-owner/test-repo' } : options.headRepo },
        base: { ref: 'main', sha: options.baseSha ?? 'base-sha-456', repo: options.baseRepo },
        labels: options.labels ?? [{ name: 'AI' }],
    };
}

/** Mock a GraphQL page or successive per-PR REST reads. */
function routeGitHub(
    reads: Record<number, PullRequestState[]>, list: number[] = Object.keys(reads).map(Number),
    graphRepo?: { fullDatabaseId: string; url: string },
) {
    const counters = new Map<number, number>();
    mockOctokit.graphql.mock.mockImplementation(async (_query: string, params: { after: string | null; first: number }) => {
        const start = Number(params.after ?? 0);
        const end = start + params.first;
        const nodes = list.slice(start, end).map(number => {
            const pr = pullRequest({ number, ...reads[number]?.[0] });
            return {
                number, isDraft: pr.draft, mergeable: pr.mergeable === null ? 'UNKNOWN' : pr.mergeable ? 'MERGEABLE' : 'CONFLICTING',
                labels: { nodes: pr.labels }, headRefName: pr.head.ref, headRefOid: pr.head.sha,
                headRepository: pr.head.repo, baseRefName: pr.base.ref, baseRefOid: pr.base.sha,
            };
        });
        return { repository: { ...graphRepo, pullRequests: { nodes, pageInfo: { hasNextPage: end < list.length, endCursor: String(end) } } } };
    });
    mockOctokit.request.mock.mockImplementation(async (route: string, params: { pull_number?: number }) => {
        if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') {
            const number = params.pull_number as number;
            const sequence = reads[number] ?? [{ state: 'closed' }];
            const index = counters.get(number) ?? 0;
            counters.set(number, index + 1);
            return { data: pullRequest({ number, ...sequence[Math.min(index, sequence.length - 1)] }) };
        }
        throw new Error(`Unexpected route ${route}`);
    });
}

function skipReasons(level: 'info' | 'warn' = 'info'): string[] {
    return mockLoggerInstance[level].mock.calls
        .map(call => (call.arguments[0] as { reason?: string }).reason)
        .filter((reason): reason is string => typeof reason === 'string');
}

function enableInstance(enabled: boolean) {
    storedConfig.set('auto_resolve_merge_conflicts', enabled);
}

function resetMocks() {
    mockOctokit.request.mock.resetCalls();
    mockOctokit.graphql.mock.resetCalls();
    mockOctokit.graphql.mock.mockImplementation(async () => { throw new Error('unexpected GraphQL call'); });
    mockOctokit.request.mock.mockImplementation(async () => { throw new Error('unexpected GitHub call'); });
    mockQueueAdd.mock.resetCalls();
    mockQueueAdd.mock.mockImplementation(async () => {});
    for (const fn of Object.values(mockLoggerInstance)) fn.mock.resetCalls();
    dotConfigured = true;
    storedDotId = dotConfig.id;
    otherDotConfigured = false;
    liveDotConfigured = true;
    storedConfig.clear();
    failingConfigReads.clear();
    taskRows.length = 0;
    sleeps.length = 0;
    enableInstance(true);
}

describe('mergeConflictDetector - classification', () => {
    test('mergeable false or a dirty state is conflicted; null is unknown', () => {
        assert.equal(classifyMergeability({ mergeable: false, mergeable_state: 'dirty' }), 'conflicted');
        assert.equal(classifyMergeability({ mergeable: null, mergeable_state: 'dirty' }), 'conflicted');
        assert.equal(classifyMergeability({ mergeable: true, mergeable_state: 'clean' }), 'clean');
        assert.equal(classifyMergeability({ mergeable: null, mergeable_state: 'unknown' }), 'unknown');
    });
});

describe('mergeConflictDetector - pull_request events', () => {
    beforeEach(resetMocks);

    test('disabled setting skips with auto_resolve_disabled before any GitHub call', async () => {
        enableInstance(false);
        const result = await handlePullRequestConflictDetection(createMockPREvent(), createMockRedis(), 'cid', deps);
        assert.deepEqual({ outcome: result?.outcome, reason: result?.reason }, { outcome: 'skipped', reason: 'auto_resolve_disabled' });
        assert.equal(mockOctokit.request.mock.callCount(), 0);
        assert.deepEqual(skipReasons(), ['auto_resolve_disabled']);
    });

    test('only proven foreign ownership suppresses the conflict reservation and queue', async () => {
        const baseRepo = { id: 713, html_url: 'https://github.com/current/repo-name' };
        const policy = mock.fn(async () => (repository: unknown, number: unknown) => {
            assert.deepEqual(repository, baseRepo);
            return number === 42 ? 'foreign' as const : number === 43 ? 'self' as const : 'unknown' as const;
        });
        routeGitHub({ 42: [{ mergeable: null }, { baseRepo }], 43: [{ baseRepo }], 44: [{ baseRepo }] });
        const redis = createMockRedis();
        const event = (prNumber: number) => handlePullRequestConflictDetection(createMockPREvent({ prNumber }), redis, 'cid',
            { ...deps, readPrOrigins: policy });
        assert.equal((await event(42))?.reason, 'foreign_pr_origin');
        assert.equal(redis.eval.mock.callCount(), 0, 'foreign PR consumes no attempt');
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        const quiet = mockLoggerInstance.debug.mock.calls.find(call =>
            (call.arguments[0] as { reason?: string }).reason === 'foreign_pr_origin');
        assert.ok(quiet, 'the skip is still explainable at debug level');
        assert.equal((await event(43))?.outcome, 'queued');
        assert.equal((await event(44))?.outcome, 'queued');
        assert.equal(redis.eval.mock.callCount(), 2);
        assert.equal(mockQueueAdd.mock.callCount(), 2);
    });

    test('a repository override enables the feature when the instance default is off', async () => {
        enableInstance(false);
        storedConfig.set('repos_to_monitor', [{ id: '1', name: 'Test-Owner/Test-Repo', enabled: true, autoResolveMergeConflicts: true }]);
        routeGitHub({ 42: [{}] });
        const result = await handlePullRequestConflictDetection(createMockPREvent(), createMockRedis(), 'cid', deps);
        assert.equal(result?.outcome, 'queued');
    });

    test('a repository override disables the feature when the instance default is on', async () => {
        storedConfig.set('repos_to_monitor', [{ id: '1', name: 'test-owner/test-repo', enabled: true, autoResolveMergeConflicts: false }]);
        const result = await handlePullRequestConflictDetection(createMockPREvent(), createMockRedis(), 'cid', deps);
        assert.equal(result?.reason, 'auto_resolve_disabled');
        assert.equal(mockOctokit.request.mock.callCount(), 0);
    });

    test('a failed repository config read does not fall back to an enabled instance default', async () => {
        storedConfig.set('repos_to_monitor', [{ id: '1', name: 'test-owner/test-repo', enabled: true, autoResolveMergeConflicts: false }]);
        failingConfigReads.add('repos_to_monitor');
        routeGitHub({ 42: [{}] });
        await assert.rejects(handlePullRequestConflictDetection(createMockPREvent(), createMockRedis(), 'cid', deps), /repos_to_monitor/);
        assert.equal(mockOctokit.request.mock.callCount(), 0);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('a stored repository config that is not a list stops detection', async () => {
        storedConfig.set('repos_to_monitor', { name: 'test-owner/test-repo', autoResolveMergeConflicts: false });
        routeGitHub({ 42: [{}] });
        await assert.rejects(handlePullRequestConflictDetection(createMockPREvent(), createMockRedis(), 'cid', deps), /not a list/);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('a missing repository config row inherits the enabled instance default', async () => {
        routeGitHub({ 42: [{}] });
        const result = await handlePullRequestConflictDetection(createMockPREvent(), createMockRedis(), 'cid', deps);
        assert.equal(result?.outcome, 'queued');
    });

    test('irrelevant actions are ignored', async () => {
        const result = await handlePullRequestConflictDetection(createMockPREvent({ action: 'labeled' }), createMockRedis(), 'cid', deps);
        assert.equal(result, null);
    });

    test('closed and draft PRs are skipped with a reason', async () => {
        routeGitHub({ 42: [{ state: 'closed' }], 43: [{ draft: true }] });
        const closed = await handlePullRequestConflictDetection(createMockPREvent(), createMockRedis(), 'cid', deps);
        const draft = await handlePullRequestConflictDetection(createMockPREvent({ prNumber: 43 }), createMockRedis(), 'cid', deps);
        assert.equal(closed?.reason, 'pull_request_closed');
        assert.equal(draft?.reason, 'draft_pull_request');
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('a PR converted to draft while mergeability is polled is skipped without reserving an attempt', async () => {
        routeGitHub({ 42: [{ mergeable: null }, { mergeable: false, draft: true }] });
        const redis = createMockRedis();
        const result = await handlePullRequestConflictDetection(createMockPREvent(), redis, 'cid', deps);
        assert.equal(result?.reason, 'draft_pull_request');
        assert.deepEqual(sleeps, [2000]);
        assert.equal(redis.eval.mock.callCount(), 0);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('a clean PR is skipped with not_conflicted', async () => {
        routeGitHub({ 42: [{ mergeable: true, mergeableState: 'clean' }] });
        const result = await handlePullRequestConflictDetection(createMockPREvent(), createMockRedis(), 'cid', deps);
        assert.equal(result?.reason, 'not_conflicted');
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('mergeable: null is re-read on the 2s/5s/10s/20s schedule until GitHub reports the conflict', async () => {
        routeGitHub({ 42: [{ mergeable: null }, { mergeable: null }, { mergeable: false }] });
        const result = await handlePullRequestConflictDetection(createMockPREvent(), createMockRedis(), 'cid', deps);
        assert.equal(result?.outcome, 'queued');
        assert.deepEqual(sleeps, [2000, 5000]);
    });

    test('mergeability that never resolves is skipped with a warning (mergeability_unknown)', async () => {
        routeGitHub({ 42: [{ mergeable: null }] });
        const result = await handlePullRequestConflictDetection(createMockPREvent(), createMockRedis(), 'cid', deps);
        assert.equal(result?.reason, 'mergeability_unknown');
        assert.deepEqual(sleeps, [2000, 5000, 10000, 20000]);
        assert.deepEqual(skipReasons('warn'), ['mergeability_unknown']);
    });

    test('a PR identified only by the pr_label, an llm-* label or a tasks row is eligible', async () => {
        taskRows.push({ repository: 'test-owner/test-repo', pr_number: 44 });
        routeGitHub({ 42: [{ labels: [{ name: 'propr' }] }], 43: [{ labels: [{ name: 'llm-claude-opus55' }] }], 44: [{ labels: [] }] });
        for (const prNumber of [42, 43, 44]) {
            const result = await handlePullRequestConflictDetection(createMockPREvent({ prNumber }), createMockRedis(), 'cid', deps);
            assert.equal(result?.outcome, 'queued', `PR #${prNumber} should be queued`);
        }
    });

    test('a human PR without ProPR signals is skipped with not_propr_pull_request', async () => {
        routeGitHub({ 42: [{ labels: [{ name: 'bug' }] }] });
        const result = await handlePullRequestConflictDetection(createMockPREvent(), createMockRedis(), 'cid', deps);
        assert.equal(result?.reason, 'not_propr_pull_request');
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        assert.deepEqual(skipReasons(), ['not_propr_pull_request']);
    });

    test('a PR whose head repository was deleted is skipped with fork_pull_request', async () => {
        routeGitHub({ 42: [{ headRepo: null }] });
        const result = await handlePullRequestConflictDetection(createMockPREvent(), createMockRedis(), 'cid', deps);
        assert.equal(result?.reason, 'fork_pull_request');
    });

    test('the same head+base pair is queued once with a 30-minute dedup key', async () => {
        routeGitHub({ 42: [{}] });
        const redis = createMockRedis();
        const first = await handlePullRequestConflictDetection(createMockPREvent(), redis, 'cid', deps);
        const second = await handlePullRequestConflictDetection(createMockPREvent(), redis, 'cid', deps);
        assert.equal(first?.outcome, 'queued');
        assert.equal(second?.reason, 'already_queued');
        assert.equal(mockQueueAdd.mock.callCount(), 1);
        const dedupKey = 'merge-conflict-queued:test-owner/test-repo#42:head-sha-123:base-sha-456';
        assert.equal(redis._ttls.get(dedupKey), 1800);

        const [name, data] = mockQueueAdd.mock.calls[0].arguments as [string, Record<string, unknown>];
        assert.equal(name, 'processMergeConflict');
        assert.equal(data.triggerSource, 'pull_request');
        assert.equal(data.headSha, 'head-sha-123');
        assert.equal(data.baseSha, 'base-sha-456');
    });

    test('a new head SHA after an earlier attempt is queued again', async () => {
        const redis = createMockRedis();
        routeGitHub({ 42: [{ headSha: 'head-1' }] });
        await handlePullRequestConflictDetection(createMockPREvent(), redis, 'cid', deps);
        routeGitHub({ 42: [{ headSha: 'head-2' }] });
        const result = await handlePullRequestConflictDetection(createMockPREvent(), redis, 'cid', deps);
        assert.equal(result?.outcome, 'queued');
        assert.equal(mockQueueAdd.mock.callCount(), 2);
    });

    test('an enqueue failure releases the dedup key so the next event can retry', async () => {
        routeGitHub({ 42: [{}] });
        const redis = createMockRedis();
        mockQueueAdd.mock.mockImplementationOnce(async () => { throw new Error('redis down'); });
        await assert.rejects(handlePullRequestConflictDetection(createMockPREvent(), redis, 'cid', deps), /redis down/);
        assert.equal(redis._store.has('merge-conflict-queued:test-owner/test-repo#42:head-sha-123:base-sha-456'), false);
        const retry = await handlePullRequestConflictDetection(createMockPREvent(), redis, 'cid', deps);
        assert.equal(retry?.outcome, 'queued');
    });

    test('more than 3 attempts within 24h are refused with attempt_limit', async () => {
        const redis = createMockRedis();
        for (let attempt = 1; attempt <= 3; attempt++) {
            routeGitHub({ 42: [{ baseSha: `base-${attempt}` }] });
            const result = await handlePullRequestConflictDetection(createMockPREvent(), redis, 'cid', deps);
            assert.equal(result?.outcome, 'queued');
        }
        assert.equal(redis._ttls.get('merge-conflict-attempts:test-owner/test-repo#42'), 24 * 3600);
        routeGitHub({ 42: [{ baseSha: 'base-4' }] });
        const limited = await handlePullRequestConflictDetection(createMockPREvent(), redis, 'cid', deps);
        assert.equal(limited?.reason, 'attempt_limit');
        assert.equal(mockQueueAdd.mock.callCount(), 3);
        assert.deepEqual(skipReasons('warn'), ['attempt_limit']);
    });

    test('concurrent detectors for distinct conflict states cannot exceed the attempt limit', async () => {
        const redis = createMockRedis();
        redis._store.set('merge-conflict-attempts:test-owner/test-repo#42', '2');
        routeGitHub({ 42: [{ baseSha: 'base-a' }, { baseSha: 'base-b' }] });
        const results = await Promise.all([
            handlePullRequestConflictDetection(createMockPREvent(), redis, 'cid', deps),
            handlePullRequestConflictDetection(createMockPREvent(), redis, 'cid', deps),
        ]);
        assert.deepEqual(results.map(result => result?.reason ?? result?.outcome).sort(), ['attempt_limit', 'queued']);
        assert.equal(mockQueueAdd.mock.callCount(), 1);
        assert.equal(redis._store.get('merge-conflict-attempts:test-owner/test-repo#42'), '3');
        const baseShas = mockQueueAdd.mock.calls.map(call => (call.arguments[1] as { baseSha: string }).baseSha);
        assert.equal(redis._store.has(`merge-conflict-queued:test-owner/test-repo#42:head-sha-123:${baseShas[0]}`), true);
        assert.equal([...redis._store.keys()].filter(key => key.startsWith('merge-conflict-queued:')).length, 1, 'the refused state leaves no dedup key');
    });

    test('an enqueue failure after the window expired does not leave a negative attempt counter', async () => {
        routeGitHub({ 42: [{}] });
        const redis = createMockRedis();
        mockQueueAdd.mock.mockImplementationOnce(async () => {
            redis._store.delete('merge-conflict-attempts:test-owner/test-repo#42');
            throw new Error('redis down');
        });
        await assert.rejects(handlePullRequestConflictDetection(createMockPREvent(), redis, 'cid', deps), /redis down/);
        assert.equal(redis._store.has('merge-conflict-attempts:test-owner/test-repo#42'), false);
    });
});

describe('mergeConflictDetector - push events', () => {
    beforeEach(resetMocks);

    test('a failed repository config read stops push fan-out', async () => {
        storedConfig.set('repos_to_monitor', [{ id: '1', name: 'test-owner/test-repo', enabled: true, autoResolveMergeConflicts: false }]);
        failingConfigReads.add('repos_to_monitor');
        routeGitHub({ 42: [{}] });
        await assert.rejects(handlePushConflictDetection(createMockPushEvent(), createMockRedis(), 'cid', deps), /repos_to_monitor/);
        assert.equal(mockOctokit.request.mock.callCount(), 0);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('disabled setting costs no GitHub calls', async () => {
        enableInstance(false);
        const results = await handlePushConflictDetection(createMockPushEvent(), createMockRedis(), 'cid', deps);
        assert.deepEqual(results, []);
        assert.equal(mockOctokit.request.mock.callCount(), 0);
        assert.deepEqual(mockLoggerInstance.debug.mock.calls.map(call => (call.arguments[0] as { reason?: string }).reason), ['auto_resolve_disabled']);
    });

    test('tags, deleted branches and push salvage rescue refs are ignored', async () => {
        assert.deepEqual(await handlePushConflictDetection(createMockPushEvent({ ref: 'refs/tags/v1.0' }), createMockRedis(), 'cid', deps), []);
        assert.deepEqual(await handlePushConflictDetection(createMockPushEvent({ deleted: true }), createMockRedis(), 'cid', deps), []);
        assert.deepEqual(await handlePushConflictDetection(createMockPushEvent({ ref: 'refs/heads/propr/rescue/task-1' }), createMockRedis(), 'cid', deps), []);
        assert.equal(mockOctokit.request.mock.callCount(), 0);
    });

    test('a base advance queues a conflict from one GraphQL request', async () => {
        routeGitHub({ 42: [{}] });
        const results = await handlePushConflictDetection(createMockPushEvent(), createMockRedis(), 'cid', deps);
        assert.deepEqual(results.map(result => result.outcome), ['queued']);
        const [, data] = mockQueueAdd.mock.calls[0].arguments as [string, Record<string, unknown>];
        assert.equal(data.triggerSource, 'push');
        assert.equal(mockOctokit.graphql.mock.callCount(), 1);
        assert.doesNotMatch(String(mockOctokit.graphql.mock.calls[0].arguments[0]), /\bfullDatabaseId\b/);
        assert.deepEqual(mockOctokit.graphql.mock.calls[0].arguments[1], {
            owner: 'test-owner', repo: 'test-repo', base: 'main', first: 30, after: null,
        });
        assert.equal(mockOctokit.request.mock.callCount(), 0);
    });

    test('push fan-out uses the authenticated base repository once per page and never adds REST reads', async () => {
        const url = 'https://github.com/current/repo-name';
        routeGitHub({ 42: [{}], 43: [{}] }, [42, 43], { fullDatabaseId: '4294967297', url });
        const readPrOrigins = mock.fn(async () => (repository: unknown, number: unknown) => {
            assert.deepEqual(repository, { id: 4_294_967_297, html_url: url });
            return number === 42 ? 'foreign' as const : 'self' as const;
        });
        const redis = createMockRedis();
        const results = await handlePushConflictDetection(createMockPushEvent(), redis, 'cid', { ...deps, readPrOrigins });
        assert.deepEqual(results.map(result => [result.prNumber, result.outcome, result.reason]), [
            [42, 'skipped', 'foreign_pr_origin'], [43, 'queued', undefined],
        ]);
        assert.equal(readPrOrigins.mock.callCount(), 1);
        assert.equal(redis.eval.mock.callCount(), 1);
        assert.equal(mockQueueAdd.mock.callCount(), 1);
        assert.match(String(mockOctokit.graphql.mock.calls[0].arguments[0]), /\bfullDatabaseId url\b/);
        assert.equal(mockOctokit.graphql.mock.callCount(), 1);
        assert.equal(mockOctokit.request.mock.callCount(), 0);
    });

    test('drafts and unmanaged PRs never cause detail reads, and unknown mergeability waits for a later sweep', async () => {
        routeGitHub({ 1: [{ mergeable: null }], 2: [{ draft: true }], 3: [{ labels: [] }] });
        const results = await handlePushConflictDetection(createMockPushEvent(), createMockRedis(), 'cid', deps);
        assert.deepEqual(results.map(result => result.reason), ['mergeability_unknown', 'not_propr_pull_request']);
        assert.equal(mockOctokit.graphql.mock.callCount(), 1);
        assert.equal(mockOctokit.request.mock.callCount(), 0);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('coalesces pushes per base branch and runs a trailing sweep', async context => {
        context.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
        routeGitHub({});
        const redis = createMockRedis();
        const push = (ref = 'refs/heads/main') => handlePushConflictDetection(createMockPushEvent({ ref }), redis, 'cid', deps);
        await push();
        await push();
        await push();
        await push('refs/heads/epic');
        assert.equal(mockOctokit.graphql.mock.callCount(), 2);

        context.mock.timers.tick(CONFLICT_PUSH_DEBOUNCE_MS - 1);
        assert.equal(mockOctokit.graphql.mock.callCount(), 2);
        context.mock.timers.tick(1);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(mockOctokit.graphql.mock.callCount(), 3);
        assert.equal((mockOctokit.graphql.mock.calls[2].arguments[1] as { base: string }).base, 'main');
    });
});

describe('mergeConflictDetector - sweep', () => {
    beforeEach(resetMocks);

    test('evaluates open PRs only for repositories whose effective setting is on', async () => {
        enableInstance(false);
        storedConfig.set('repos_to_monitor', [
            { id: '1', name: 'test-owner/on', enabled: true, autoResolveMergeConflicts: true },
            { id: '2', name: 'test-owner/off', enabled: true },
        ]);
        routeGitHub({ 42: [{}] });
        const results = await sweepConflictedPullRequests({ repositories: ['test-owner/on', 'test-owner/off'], redisClient: createMockRedis(), deps });
        assert.deepEqual(results.map(result => [result.repository, result.outcome]), [['test-owner/on', 'queued']]);
        const [, data] = mockQueueAdd.mock.calls[0].arguments as [string, Record<string, unknown>];
        assert.equal(data.triggerSource, 'sweep');
        assert.equal(mockOctokit.graphql.mock.callCount(), 1);
        assert.equal((mockOctokit.graphql.mock.calls[0].arguments[1] as { repo: string }).repo, 'on');
    });

    test('successive sweeps advance through pages so a PR beyond the first page is evaluated, then wrap', async () => {
        storedConfig.set('repos_to_monitor', [{ id: '1', name: 'test-owner/test-repo', enabled: true }]);
        const reads: Record<number, PullRequestState[]> = {};
        for (let number = 1; number <= 30; number++) reads[number] = [{ mergeable: true, mergeableState: 'clean' }];
        reads[31] = [{}];
        routeGitHub(reads);
        const redis = createMockRedis();
        const sweep = () => sweepConflictedPullRequests({ repositories: ['test-owner/test-repo'], redisClient: redis, deps });
        const cursors = () => mockOctokit.graphql.mock.calls.map(call => (call.arguments[1] as { after: string | null }).after);

        const first = await sweep();
        assert.equal(first.length, 30);
        assert.ok(first.every(result => result.reason === 'not_conflicted'));

        const second = await sweep();
        assert.deepEqual(second.map(result => [result.prNumber, result.outcome]), [[31, 'queued']]);

        const third = await sweep();
        assert.equal(third[0]?.prNumber, 1, 'the cursor wraps to the first page after the last');
        assert.deepEqual(cursors(), [null, '30', null]);
    });

    test('a sweep does not round an imprecise repository ID into another origin', async () => {
        routeGitHub({ 42: [{}] }, [42], { fullDatabaseId: '9007199254740993', url: 'https://github.com/current/repo-name' });
        const readPrOrigins = mock.fn(async () => (repository: unknown) => {
            assert.equal(repository, undefined);
            return 'unknown' as const;
        });
        const redis = createMockRedis();
        const results = await sweepConflictedPullRequests({ repositories: ['test-owner/test-repo'], redisClient: redis,
            deps: { ...deps, readPrOrigins } });
        assert.equal(results[0]?.outcome, 'queued');
        assert.equal(redis.eval.mock.callCount(), 1);
        assert.equal(mockQueueAdd.mock.callCount(), 1);
        assert.equal(mockOctokit.request.mock.callCount(), 0);
    });

    test('a cursor past the end wraps on the next sweep without a second request', async () => {
        storedConfig.set('repos_to_monitor', [{ id: '1', name: 'test-owner/test-repo', enabled: true }]);
        routeGitHub({ 42: [{}] });
        const redis = createMockRedis();
        redis._store.set('merge-conflict-graphql-cursor:test-owner/test-repo:*', '30');
        const results = await sweepConflictedPullRequests({ repositories: ['test-owner/test-repo'], redisClient: redis, deps });
        assert.deepEqual(results, []);
        assert.equal(mockOctokit.graphql.mock.callCount(), 1);
        assert.equal(redis._store.get('merge-conflict-graphql-cursor:test-owner/test-repo:*'), '');
    });

    test('a failed repository config read stops the sweep instead of using the enabled instance default', async () => {
        storedConfig.set('repos_to_monitor', [{ id: '1', name: 'test-owner/test-repo', enabled: true, autoResolveMergeConflicts: false }]);
        failingConfigReads.add('repos_to_monitor');
        routeGitHub({ 42: [{}] });
        await assert.rejects(sweepConflictedPullRequests({ repositories: ['test-owner/test-repo'], redisClient: createMockRedis(), deps }), /repos_to_monitor/);
        assert.equal(mockOctokit.request.mock.callCount(), 0);
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('runs every 5 minutes in polling mode and every 15 minutes otherwise', () => {
        assert.equal(getMergeConflictSweepIntervalMs('polling', {}), 5 * 60 * 1000);
        assert.equal(getMergeConflictSweepIntervalMs('routing_websocket', {}), 15 * 60 * 1000);
        assert.equal(getMergeConflictSweepIntervalMs('direct_webhook', { MERGE_CONFLICT_SWEEP_INTERVAL_MS: '60000' }), 60000);
    });
});

describe('mergeConflictDetector - handleMergeCommand', () => {
    beforeEach(resetMocks);

    test('queues a ProPR PR regardless of the auto-resolve setting', async () => {
        enableInstance(false);
        routeGitHub({ 42: [{ mergeable: true, mergeableState: 'clean' }] });
        const result = await handleMergeCommand({ owner: 'test-owner', repoName: 'test-repo', prNumber: 42, redisClient: createMockRedis(), correlationId: 'cid', userId: '7' });
        assert.equal(result?.outcome, 'queued');
        const [, data] = mockQueueAdd.mock.calls[0].arguments as [string, Record<string, unknown>];
        assert.equal(data.triggerSource, 'comment');
        assert.equal(data.userId, '7');
        assert.equal('commandCommentId' in data, false);
    });

    test('records the /merge comment so its task can be traced back to it', async () => {
        routeGitHub({ 42: [{ mergeable: false, mergeableState: 'dirty' }] });
        const result = await handleMergeCommand({ owner: 'test-owner', repoName: 'test-repo', prNumber: 42, commentId: 9001, redisClient: createMockRedis(), correlationId: 'cid' });
        assert.equal(result?.outcome, 'queued');
        const [, data] = mockQueueAdd.mock.calls[0].arguments as [string, Record<string, unknown>];
        assert.equal(data.commandCommentId, 9001);
    });

    test('two transports enqueue the same BullMQ ID for the same command revision', async () => {
        routeGitHub({ 42: [{ mergeable: false, mergeableState: 'dirty' }] });
        const command = { owner: 'test-owner', repoName: 'test-repo', prNumber: 42, commentId: 9001,
            commandIdentity: 'issue_comment-9001-revision', redisClient: createMockRedis(), correlationId: 'cid' };
        const first = await handleMergeCommand(command);
        const second = await handleMergeCommand({ ...command, correlationId: 'other-transport' });
        assert.ok(first?.jobId);
        assert.equal(second?.jobId, first.jobId);
    });

    test('a manual Dot-labeled PR pins the exact Dot account rather than the instance default', async () => {
        const label = `llm-external-dot~${DOT_MODEL_ID}`;
        routeGitHub({ 42: [{ labels: [{ name: 'AI' }, { name: label }] }] });
        const result = await handleMergeCommand({ owner: 'test-owner', repoName: 'test-repo', prNumber: 42, redisClient: createMockRedis(), correlationId: 'cid' });
        assert.equal(result?.outcome, 'queued');
        assert.deepEqual((mockQueueAdd.mock.calls[0].arguments[1] as { manualDotRoute: unknown }).manualDotRoute, {
            label, agentAlias: 'external-dot', agentId: 'fixture-dot-id', model: DOT_MODEL_ID,
        });
    });

    for (const unavailable of [false, true]) {
        test(`a manual Dot route ${unavailable ? 'disabled' : 'competing with another model'} does not enqueue a default merge`, async () => {
            dotConfigured = !unavailable; // The live registry may still have the now-disabled account cached.
            const labels = [{ name: 'AI' }, { name: `llm-external-dot~${DOT_MODEL_ID}` }];
            if (!unavailable) labels.push({ name: 'llm-codex-astra' });
            routeGitHub({ 42: [{ labels }] });
            const result = await handleMergeCommand({ owner: 'test-owner', repoName: 'test-repo', prNumber: 42, redisClient: createMockRedis(), correlationId: 'cid' });
            assert.equal(result?.reason, 'dot_merge_route_unavailable');
            assert.equal(mockQueueAdd.mock.callCount(), 0);
        });
    }

    test('manual Dot rejects replaced persisted identity and failed strict reads despite a live cached account', async () => {
        const label = `llm-external-dot~${DOT_MODEL_ID}`;
        const route = { label, agentAlias: dotConfig.alias, agentId: dotConfig.id, model: DOT_MODEL_ID };
        const command = { owner: 'test-owner', repoName: 'test-repo', prNumber: 42, redisClient: createMockRedis(), correlationId: 'cid' };
        routeGitHub({ 42: [{ labels: [{ name: 'AI' }, { name: label }] }] });
        storedDotId = 'replacement-dot-id';
        assert.equal((await handleMergeCommand(command))?.reason, 'dot_merge_route_unavailable');
        await assert.rejects(revalidateManualDotMergeRoute(['AI', label], route), /one available Dot model/);
        storedDotId = dotConfig.id;
        failingConfigReads.add('agents');
        assert.equal((await handleMergeCommand(command))?.reason, 'dot_merge_route_unavailable');
        await assert.rejects(revalidateManualDotMergeRoute(['AI', label], route), /one available Dot model/);
        assert.equal(mockQueueAdd.mock.callCount(), 0);

        const local = ALL_MODELS.find(model => model.id !== DOT_MODEL_ID && model.githubLabel.startsWith('llm-'));
        assert.ok(local);
        routeGitHub({ 42: [{ labels: [{ name: 'AI' }, { name: local.githubLabel }] }] });
        assert.equal((await handleMergeCommand(command))?.outcome, 'queued');
        assert.equal((mockQueueAdd.mock.calls[0].arguments[1] as { manualDotRoute?: unknown }).manualDotRoute, undefined);
    });

    test('a generic Dot label is ambiguous with multiple custom accounts, but an explicit account label is valid', async () => {
        otherDotConfigured = true;
        const command = { owner: 'test-owner', repoName: 'test-repo', prNumber: 42, redisClient: createMockRedis(), correlationId: 'cid' };
        routeGitHub({ 42: [{ labels: [{ name: 'AI' }, { name: 'llm-dot-astra' }] }] });
        assert.equal((await handleMergeCommand(command))?.reason, 'dot_merge_route_unavailable');
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        routeGitHub({ 42: [{ labels: [{ name: 'AI' }, { name: `llm-external-dot~${DOT_MODEL_ID}` }] }] });
        assert.equal((await handleMergeCommand(command))?.outcome, 'queued');
        assert.equal(mockQueueAdd.mock.callCount(), 1);
    });

    test('a manual Dot route requires the processing label both at admission and when revalidated', async () => {
        const label = 'llm-dot-astra';
        routeGitHub({ 42: [{ labels: [{ name: label }] }] });
        const result = await handleMergeCommand({ owner: 'test-owner', repoName: 'test-repo', prNumber: 42, redisClient: createMockRedis(), correlationId: 'cid' });
        assert.equal(result?.reason, 'not_propr_pull_request');
        assert.equal(mockQueueAdd.mock.callCount(), 0);
        const route = { label, agentAlias: dotConfig.alias, agentId: dotConfig.id, model: DOT_MODEL_ID };
        assert.deepEqual((await revalidateManualDotMergeRoute(['AI', label], route)).route, route);
        await assert.rejects(revalidateManualDotMergeRoute([label], route), /one available Dot model/);
        await assert.rejects(revalidateManualDotMergeRoute(['AI', label], { ...route, agentId: 'removed' }), /one available Dot model/);
    });

    test('automatic detection keeps its existing default policy even on a Dot-labeled PR', async () => {
        routeGitHub({ 42: [{ labels: [{ name: 'AI' }, { name: 'llm-dot-astra' }] }] });
        const result = await handlePullRequestConflictDetection(createMockPREvent(), createMockRedis(), 'cid', deps);
        assert.equal(result?.outcome, 'queued');
        assert.equal((mockQueueAdd.mock.calls[0].arguments[1] as { manualDotRoute?: unknown }).manualDotRoute, undefined);
    });

    test('a human PR is refused with not_propr_pull_request', async () => {
        routeGitHub({ 42: [{ labels: [{ name: 'bug' }] }] });
        const result = await handleMergeCommand({ owner: 'test-owner', repoName: 'test-repo', prNumber: 42, redisClient: createMockRedis(), correlationId: 'cid' });
        assert.deepEqual({ outcome: result?.outcome, reason: result?.reason }, { outcome: 'skipped', reason: 'not_propr_pull_request' });
        assert.equal(mockQueueAdd.mock.callCount(), 0);
    });

    test('a closed PR returns null', async () => {
        routeGitHub({ 42: [{ state: 'closed' }] });
        const result = await handleMergeCommand({ owner: 'test-owner', repoName: 'test-repo', prNumber: 42, redisClient: createMockRedis(), correlationId: 'cid' });
        assert.equal(result, null);
    });
});
