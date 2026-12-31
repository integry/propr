import { after, test, mock, describe } from 'node:test';
import assert from 'node:assert';
import { setupPrOriginReceipt } from './fixtures/prOriginReceipt.js';
import type { CheckRunEvent, CheckSuiteEvent } from '@octokit/webhooks-types';

// Mock Octokit used by all helper functions
const mockOctokit = {
    request: mock.fn()
};

const mockRedisGet = mock.fn(async () => null);
const mockRedisDel = mock.fn(async (_key?: string) => 0);
// Backing store for the `require_up_to_date` tests, which route mockRedisGet to it.
const redisValues = new Map<string, string>();
const redisSortedSets = new Map<string, Map<string, number>>();
const redisConstructorCalls: unknown[][] = [];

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
        Redis: function Redis(...args: unknown[]) {
            redisConstructorCalls.push(args);
            return {
                on: mock.fn(),
                get: mockRedisGet,
                mget: mock.fn(async (...keys: string[]) => Promise.all(keys.map(key => mockRedisGet(key)))),
                del: mockRedisDel,
                set: mock.fn(async (key: string, value: string, _ex?: string, _ttl?: number, nx?: string) => {
                    if (nx === 'NX' && redisValues.has(key)) return null;
                    redisValues.set(key, value);
                    return 'OK';
                }),
                expire: mock.fn(async () => 1),
                zadd: mock.fn(async (key: string, score: number, member: string) => {
                    (redisSortedSets.get(key) ?? redisSortedSets.set(key, new Map()).get(key)!).set(member, score);
                    return 1;
                }),
                zrange: mock.fn(async (key: string, _start?: number, _stop?: number, withScores?: string) => {
                    const sorted = [...(redisSortedSets.get(key) ?? new Map<string, number>()).entries()].sort((a, b) => a[1] - b[1]);
                    return withScores ? sorted.flatMap(([member, score]) => [member, String(score)]) : sorted.map(([member]) => member);
                }),
                zrem: mock.fn(async (key: string, member: string) => (redisSortedSets.get(key)?.delete(member) ? 1 : 0)),
                // The up-to-date gate's token-checked renew/release scripts; TTLs are not simulated.
                eval: mock.fn(async (script: string, _keys: number, key: string, ...args: Array<string | number>) => {
                    if (_keys === 3 && script.includes('local prior')) {
                        const [turnKey, proofKey, owner, pr, base, tree, value] = args.map(String);
                        if (redisValues.get(key) !== owner || redisValues.get(turnKey) !== pr) return null;
                        const prior = redisValues.get(proofKey);
                        if (prior) {
                            const parsed = JSON.parse(prior);
                            return parsed.base === base && parsed.tree === tree ? prior : null;
                        }
                        redisValues.set(proofKey, value); return value;
                    }
                    if (_keys === 3 && script.includes("redis.call('GET', KEYS[3]) == ARGV[3]")) {
                        const [turnKey, proofKey, owner, pr, value] = args.map(String);
                        return Number(redisValues.get(key) === owner && redisValues.get(turnKey) === pr && redisValues.get(proofKey) === value);
                    }
                    if (_keys === 3 && script.includes("redis.call('ZADD', KEYS[2]")) {
                        const [eligibleKey, seenKey, owner, pr] = args.map(String);
                        if (redisValues.get(key) !== owner) return 0;
                        (redisSortedSets.get(eligibleKey) ?? redisSortedSets.set(eligibleKey, new Map()).get(eligibleKey)!).set(pr, Number(pr));
                        redisValues.set(seenKey, owner);
                        return 1;
                    }
                    if (_keys === 4 && script.includes("redis.call('ZREM', KEYS[3]")) {
                        const [turnKey, eligibleKey, seenKey, owner, pr] = args.map(String);
                        if (redisValues.get(key) !== owner || (redisValues.has(seenKey) && redisValues.get(seenKey) !== owner)) return 0;
                        redisSortedSets.get(eligibleKey)?.delete(pr);
                        redisValues.delete(seenKey);
                        if (redisValues.get(turnKey) === pr) { redisValues.delete(turnKey); return 1; }
                        return 2;
                    }
                    if (_keys === 1 && script.includes("redis.call('DEL', KEYS[1])") && script.includes('return 1')) {
                        if (redisValues.get(key) === String(args[0])) redisValues.delete(key);
                        return 1;
                    }
                    if ((_keys === 4 || _keys === 5) && script.includes('set') && script.includes('KEYS[4]')) {
                        const [turn, marker, updates] = args.slice(0, 3).map(String);
                        const proofKey = _keys === 5 ? String(args[3]) : undefined;
                        const [token, pr, expected, raw, _markerTtl, attempts, _updateTtl, proof] = args.slice(_keys - 1).map(String);
                        if (proofKey && redisValues.get(proofKey) !== proof) return 0;
                        if (redisValues.get(key) !== token || redisValues.get(turn) !== pr || (redisValues.get(marker) ?? '') !== expected) return 0;
                        redisValues.set(marker, raw); redisValues.set(updates, attempts); return 1;
                    }
                    if (_keys === 3 && script.includes('expire')) {
                        const [turn, marker, token, pr, raw] = args.map(String);
                        return redisValues.get(key) === token && redisValues.get(turn) === pr && redisValues.get(marker) === raw ? 1 : 0;
                    }
                    if (_keys === 2 && script.includes('set')) {
                        const [marker, token, raw, prior] = args.map(String);
                        if (redisValues.get(key) !== token || redisValues.get(marker) !== raw) return 0;
                        redisValues.set(marker, prior); return 1;
                    }
                    if (_keys === 5 && script.includes('zrem')) {
                        const [merging, turn, eligible, seen, raw, pr, token] = args.map(String);
                        if (redisValues.get(key) !== raw || (token ? redisValues.get(merging) !== token : redisValues.has(merging))) return 0;
                        if (redisValues.get(turn) === pr) redisValues.delete(turn);
                        redisValues.delete(key); redisSortedSets.get(eligible)?.delete(pr); redisValues.delete(seen);
                        return 1;
                    }
                    const [token, settleBefore] = args;
                    // The retry set's settle: remove the member unless it was deferred again after `settleBefore`.
                    if (script.includes("'zscore'")) {
                        const score = redisSortedSets.get(key)?.get(String(token));
                        return score !== undefined && score <= Number(settleBefore) && redisSortedSets.get(key)!.delete(String(token)) ? 1 : 0;
                    }
                    if (redisValues.get(key) !== String(token)) return 0;
                    if (script.includes("'del'")) redisValues.delete(key);
                    return 1;
                }),
                quit: mock.fn(async () => {}),
                disconnect: mock.fn(),
            };
        }
    }
});

// Mock bullmq
await mock.module('bullmq', {
    namedExports: {
        ErrorCode: { JobNotExist: -1, JobNotInState: -3 },
        Queue: function Queue() {
            return { add: mock.fn(), close: mock.fn(), on: mock.fn() };
        },
        QueueEvents: function QueueEvents() {
            return { waitUntilReady: mock.fn(async () => {}), close: mock.fn(async () => {}) };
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
    }
});

// Mock logger
const mockLogger = {
    info: mock.fn(),
    warn: mock.fn(),
    error: mock.fn(),
    debug: mock.fn(),
    withCorrelation: mock.fn(() => ({
        info: mock.fn(),
        warn: mock.fn(),
        error: mock.fn(),
        debug: mock.fn(),
    })),
};

await mock.module('../packages/core/src/utils/logger.js', {
    defaultExport: mockLogger
});

// Mock planIssueManager
const mockFindPlanIssueByRepoAndPR = mock.fn(async () => null);
const mockFindPlanIssueByRepoAndNumber = mock.fn(async () => null);
const mockUpdatePlanIssueByPR = mock.fn(async () => {});

await mock.module('../packages/core/src/config/planIssueManager.js', {
    namedExports: {
        PlanIssueStatus: { MERGED: 'merged' },
        findPlanIssueByRepoAndPR: mockFindPlanIssueByRepoAndPR,
        findPlanIssueByRepoAndNumber: mockFindPlanIssueByRepoAndNumber,
        updatePlanIssueByPR: mockUpdatePlanIssueByPR
    }
});

// The branch-update fallback delegates conflict classification and reservation to this resolver.
const mockPolledConflictResolver = mock.fn(async () => ({ outcome: 'skipped', reason: 'auto_resolve_disabled' }));
await mock.module('../packages/core/src/webhook/mergeConflictAutoResolve.js', {
    namedExports: { maybeQueueConflictResolution: mockPolledConflictResolver },
});

// Mock planIssueTracking
const mockTriggerNextPendingIssue = mock.fn(async () => {});

await mock.module('../packages/core/src/webhook/planIssueTracking.js', {
    namedExports: {
        triggerNextPendingIssue: mockTriggerNextPendingIssue
    }
});

// Mock taskExecutionService (isEpicBranch)
await mock.module('../packages/core/src/services/taskExecutionService.js', {
    namedExports: {
        isEpicBranch: mock.fn((branchName: string) => /^\d+-epic-\w+-\w+-\w+$/.test(branchName)),
        extractFirstIssueIdFromEpicBranch: mock.fn((branchName: string) => {
            const match = branchName.match(/^(\d+)-epic-/);
            return match ? parseInt(match[1], 10) : null;
        }),
    }
});

// These epic PRs have no plan: their eligibility follows the label rule. Incomplete and
// unreadable plans are covered by packages/core/test/autoMergeEpicIncomplete.test.ts.
const realEpicReviewContext = await import('../packages/core/src/services/epicReviewContext.js');
await mock.module('../packages/core/src/services/epicReviewContext.js', {
    namedExports: { ...realEpicReviewContext, readEpicPlanCompletion: async () => 'no_plan' },
});

// Stored review scores of the PR (the auto-merge evaluation reads the review of the head from
// them). None by default; a test may make the lookup fail.
const noReviewScores = async () => [] as never[];
const mockLoadPullRequestScoreHistory = mock.fn(noReviewScores as (...args: unknown[]) => Promise<never[]>);
const realReviewScoreStore = await import('../packages/core/src/services/reviewScoreStore.js');
await mock.module('../packages/core/src/services/reviewScoreStore.js', {
    namedExports: { ...realReviewScoreStore, loadPullRequestScoreHistory: mockLoadPullRequestScoreHistory },
});

const cleanDispatchWitnesses = new Map<string, { repository: string; prNumber: number; parent: string; base: string }>();
const actualCleanDispatchStore = await import('../packages/core/src/webhook/cleanBranchDispatchStore.js');
await mock.module('../packages/core/src/webhook/cleanBranchDispatchStore.js', { namedExports: {
    ...actualCleanDispatchStore,
    recordCleanBranchDispatch: async (attempt: { attemptId: string; repository: string; prNumber: number; parent: string; base: string }) => {
        cleanDispatchWitnesses.set(attempt.attemptId, attempt);
    },
    discardCleanBranchDispatch: async (attemptId: string) => { cleanDispatchWitnesses.delete(attemptId); },
    wasCleanBranchUpdateDispatched: async (repository: string, prNumber: number, parent: string) => [...cleanDispatchWitnesses.values()]
        .some(row => row.repository.toLowerCase() === repository.toLowerCase() && row.prNumber === prNumber && row.parent === parent),
    wasExactCleanBranchUpdateDispatched: async (attempt: { attemptId: string; repository: string; prNumber: number; parent: string; base: string }) => {
        const row = cleanDispatchWitnesses.get(attempt.attemptId);
        return row?.repository.toLowerCase() === attempt.repository.toLowerCase() && row.prNumber === attempt.prNumber
            && row.parent === attempt.parent && row.base === attempt.base;
    },
} });

// Mock the repository auto-merge policy gate (covered by packages/core/test/autoMergeGate.test.ts)
type PolicyDecision = { arm: boolean; reason: string; method?: 'merge' | 'squash' | 'rebase' };
const armedDecision: PolicyDecision = { arm: true, reason: 'armed' };
// Like the real gate, the evaluation reports the PR head it read from GitHub.
const evaluateCurrentHead = async (input: { owner: string; repo: string; prNumber: number }) => ({
    decision: armedDecision as PolicyDecision,
    pullRequest: { headSha: await getCurrentPRHead(input.owner, input.repo, input.prNumber) } as { headSha: string | null } | null,
});
const mockEvaluatePullRequestAutoMerge = mock.fn(evaluateCurrentHead);
const mockEvaluateEarlyBranchUpdate = mock.fn(async (_input: Parameters<typeof evaluateCurrentHead>[0]): Promise<Awaited<ReturnType<typeof evaluateCurrentHead>> | null> => null);
// Like the real resolver: the policy's method, else the repository default (squash here).
const resolveWithPolicyMethod = async (input: { method?: 'merge' | 'squash' | 'rebase' }) => input.method ?? 'squash';
const mockResolveDirectMergeMethod = mock.fn(resolveWithPolicyMethod);
// `require_up_to_date` decisions recorded through the gate's timeline event.
const mockRecordAutoMergeDecisionEvent = mock.fn(async (_input: { prNumber: number; action?: string; decision: { reason: string } }) => true);
const mockWithdrawNativeAutoMergeForUpToDate = mock.fn(async (_input: { prNumber: number; opportunity: string }) => true);
// Like the real helper: evaluate, then withdraw only an armed request under `require_up_to_date`.
const mockWithdrawNativeAutoMergeIfUpToDateRequired = mock.fn(async (input: { owner: string; repo: string; prNumber: number; opportunity: string }) => {
    const { decision, pullRequest } = await mockEvaluatePullRequestAutoMerge(input as never) as unknown as {
        decision: { arm?: boolean; upToDate?: unknown }; pullRequest: { autoMergeArmed?: boolean } | null;
    };
    if (!decision.arm || !decision.upToDate || !pullRequest?.autoMergeArmed) return false;
    return mockWithdrawNativeAutoMergeForUpToDate({ prNumber: input.prNumber, opportunity: input.opportunity });
});
const realPolicyGate = await import('../packages/core/src/services/autoMergeGate.js');
await mock.module('../packages/core/src/services/autoMergeGate.js', {
    namedExports: {
        evaluatePullRequestAutoMerge: mockEvaluatePullRequestAutoMerge,
        evaluatePullRequestEarlyBranchUpdate: mockEvaluateEarlyBranchUpdate,
        resolveDirectMergeMethod: mockResolveDirectMergeMethod,
        recordAutoMergeDecisionEvent: mockRecordAutoMergeDecisionEvent,
        withdrawNativeAutoMergeForUpToDate: mockWithdrawNativeAutoMergeForUpToDate,
        withdrawNativeAutoMergeIfUpToDateRequired: mockWithdrawNativeAutoMergeIfUpToDateRequired,
    }
});

// Failed-CI head and label validation happens only after the repository opts in.
let automaticCiEnabled = false;
const actualConfigLoader = await import('../packages/core/src/daemon/configLoader.js');
await mock.module('../packages/core/src/daemon/configLoader.js', { namedExports: {
    ...actualConfigLoader, isAutoCiFollowupEnabledForRepository: async () => automaticCiEnabled,
} });

// Import the modules under test
const actualCheckRunHelpers = await import('../packages/core/src/webhook/checkRunHelpers.js');
let earlyWork: 'idle' | 'active' | 'unknown' = 'idle';
await mock.module('../packages/core/src/webhook/checkRunHelpers.js', { namedExports: {
    ...actualCheckRunHelpers,
    readActiveTasksForPR: async () => {
        if (earlyWork === 'unknown') throw new Error('synthetic task read unavailable');
        return { activeTasks: earlyWork === 'active' ? [{ taskId: 'active-task', state: 'processing' }] : [], queuedJobs: [] };
    },
} });
const {
    mergePR,
    deleteBranch,
    getCurrentPRHead,
    areAllChecksPassing,
    getCiMergeReadiness,
    NO_CI_GRACE_MS,
    getCheckRunsStatus,
    getCheckRunsStatusForRepo,
    getPRAutoMergeInfo,
    linkedIssueHasAutoMergeLabel,
    getFirstCommitMessage,
    findPRsForCommitCached,
    COMMIT_PRS_CACHE_TTL_SECONDS,
    COMMIT_PRS_EMPTY_CACHE_TTL_SECONDS,
    OPEN_PRS_HEAD_LOOKUP_MAX_PAGES,
    resetUltrafixStateRedisForTests,
    clearUltrafixLoopStateForLabelRemoval
} = actualCheckRunHelpers;

const {
    handleCheckRunEvent,
    handleCheckSuiteEvent,
    handleStatusEvent,
    reevaluatePRAutoMerge,
    setUltrafixCheckRunHook,
    shouldAutoMergePR,
    triggerUltrafixCheckRunHook,
} = await import('../packages/core/src/webhook/checkRunHandler.js');
const { closeConnection } = await import('../packages/core/src/db/connection.js');
const { shutdownQueue } = await import('../packages/core/src/queue/taskQueue.js');
import type { PRMergeContext } from '../packages/core/src/webhook/checkRunHandler.js';

after(async () => {
    resetUltrafixStateRedisForTests();
    await shutdownQueue();
    await closeConnection();
});

// Helper to reset all mocks
function resetMocks(): void {
    automaticCiEnabled = false;
    earlyWork = 'idle';
    mockOctokit.request.mock.resetCalls();
    mockRedisGet.mock.resetCalls();
    mockRedisGet.mock.mockImplementation(async () => null);
    mockRedisDel.mock.resetCalls();
    mockRedisDel.mock.mockImplementation(async () => 0);
    redisValues.clear();
    redisSortedSets.clear();
    mockRecordAutoMergeDecisionEvent.mock.resetCalls();
    mockWithdrawNativeAutoMergeForUpToDate.mock.resetCalls();
    mockWithdrawNativeAutoMergeIfUpToDateRequired.mock.resetCalls();
    redisConstructorCalls.length = 0;
    mockFindPlanIssueByRepoAndPR.mock.resetCalls();
    mockFindPlanIssueByRepoAndNumber.mock.resetCalls();
    mockUpdatePlanIssueByPR.mock.resetCalls();
    mockTriggerNextPendingIssue.mock.resetCalls();
    mockEvaluatePullRequestAutoMerge.mock.resetCalls();
    mockEvaluatePullRequestAutoMerge.mock.mockImplementation(evaluateCurrentHead);
    mockEvaluateEarlyBranchUpdate.mock.resetCalls();
    mockEvaluateEarlyBranchUpdate.mock.mockImplementation(async () => null);
    mockLoadPullRequestScoreHistory.mock.resetCalls();
    mockLoadPullRequestScoreHistory.mock.mockImplementation(noReviewScores);
    mockResolveDirectMergeMethod.mock.resetCalls();
    mockResolveDirectMergeMethod.mock.mockImplementation(resolveWithPolicyMethod);
    resetUltrafixStateRedisForTests();
}

// Helper to create a mock CheckRunEvent payload
function createMockCheckRunPayload(options: {
    action?: string;
    conclusion?: string | null;
    headSha?: string;
    pullRequests?: Array<{ number: number }>;
    repoFullName?: string;
    checkRunName?: string;
}): CheckRunEvent {
    const {
        action = 'completed',
        conclusion = 'success',
        headSha = 'abc123sha',
        pullRequests = [{ number: 42 }],
        repoFullName = 'test-owner/test-repo',
        checkRunName = 'CI Tests'
    } = options;

    return {
        action,
        check_run: {
            id: 1,
            name: checkRunName,
            head_sha: headSha,
            conclusion,
            status: 'completed',
            pull_requests: pullRequests.map(pr => ({
                number: pr.number,
                id: pr.number,
                url: `https://api.github.com/repos/${repoFullName}/pulls/${pr.number}`,
                head: { sha: headSha, ref: 'feature-branch' },
                base: { sha: 'base123', ref: 'main' }
            })),
            check_suite: { id: 1 },
            app: { id: 1 },
            started_at: new Date().toISOString(),
            html_url: `https://github.com/${repoFullName}/runs/1`,
            details_url: null,
            external_id: '',
            node_id: 'node1',
            output: { title: null, summary: null, text: null, annotations_count: 0, annotations_url: '' },
            url: `https://api.github.com/repos/${repoFullName}/check-runs/1`
        },
        repository: {
            id: 1,
            node_id: 'R_1',
            name: repoFullName.split('/')[1],
            full_name: repoFullName,
            private: false,
            owner: {
                login: repoFullName.split('/')[0],
                id: 1,
                node_id: 'U_1',
                avatar_url: '',
                gravatar_id: '',
                url: '',
                html_url: '',
                followers_url: '',
                following_url: '',
                gists_url: '',
                starred_url: '',
                subscriptions_url: '',
                organizations_url: '',
                repos_url: '',
                events_url: '',
                received_events_url: '',
                type: 'User',
                site_admin: false
            },
            html_url: `https://github.com/${repoFullName}`,
            description: null,
            fork: false,
            url: `https://api.github.com/repos/${repoFullName}`,
            forks_url: '', keys_url: '', collaborators_url: '', teams_url: '', hooks_url: '',
            issue_events_url: '', events_url: '', assignees_url: '', branches_url: '', tags_url: '',
            blobs_url: '', git_tags_url: '', git_refs_url: '', trees_url: '', statuses_url: '',
            languages_url: '', stargazers_url: '', contributors_url: '', subscribers_url: '',
            subscription_url: '', commits_url: '', git_commits_url: '', comments_url: '',
            issue_comment_url: '', contents_url: '', compare_url: '', merges_url: '', archive_url: '',
            downloads_url: '', issues_url: '', pulls_url: '', milestones_url: '', notifications_url: '',
            labels_url: '', releases_url: '', deployments_url: '', created_at: '', updated_at: '',
            pushed_at: '', git_url: '', ssh_url: '', clone_url: '', svn_url: '', homepage: null,
            size: 0, stargazers_count: 0, watchers_count: 0, language: null, has_issues: true,
            has_projects: true, has_downloads: true, has_wiki: true, has_pages: false, has_discussions: false,
            forks_count: 0, mirror_url: null, archived: false, disabled: false, open_issues_count: 0,
            license: null, allow_forking: true, is_template: false, web_commit_signoff_required: false,
            topics: [], visibility: 'public', forks: 0, open_issues: 0, watchers: 0, default_branch: 'main'
        },
        sender: {
            login: 'github-actions', id: 1, node_id: 'U_1', avatar_url: '', gravatar_id: '', url: '',
            html_url: '', followers_url: '', following_url: '', gists_url: '', starred_url: '',
            subscriptions_url: '', organizations_url: '', repos_url: '', events_url: '',
            received_events_url: '', type: 'Bot', site_admin: false
        }
    } as CheckRunEvent;
}

// ============= Ultrafix readiness (getCheckRunsStatus + nonBlockingChecks) =============

type FakeCheckRun = { name: string; status: string; conclusion: string | null };
type FakeStatus = { context: string; state: string };

function mockCheckSignals(checkRuns: FakeCheckRun[], statuses: FakeStatus[] = [], combinedState?: string): void {
    mockOctokit.request.mock.mockImplementation(async (route: string) => {
        if (route.includes('/status')) {
            const state = combinedState
                ?? (statuses.some(s => s.state === 'failure' || s.state === 'error') ? 'failure'
                    : statuses.some(s => s.state === 'pending') ? 'pending' : 'success');
            return { data: { state: statuses.length ? state : 'pending', total_count: statuses.length, statuses } };
        }
        return { data: { check_runs: checkRuns } };
    });
}

const unsignedPatterns = ['Validate unsigned *', 'Finalize unsigned validation checksums'];

describe('getCheckRunsStatus with nonBlockingChecks (Ultrafix readiness)', () => {
    test('all passing checks are ready', async () => {
        resetMocks();
        mockCheckSignals([
            { name: 'Build & Lint Check', status: 'completed', conclusion: 'success' },
            { name: 'Optional', status: 'completed', conclusion: 'skipped' },
        ]);
        const status = await getCheckRunsStatus('owner', 'repo', 'sha123', unsignedPatterns);
        assert.strictEqual(status.allPassing, true);
        assert.deepStrictEqual(status.blockingFailed, []);
        assert.deepStrictEqual(status.blockingPending, []);
    });

    test('a failing check matching a non-blocking pattern is ready', async () => {
        resetMocks();
        mockCheckSignals([
            { name: 'Build & Lint Check', status: 'completed', conclusion: 'success' },
            { name: 'Validate unsigned darwin-arm64 package', status: 'completed', conclusion: 'failure' },
            { name: 'Validate unsigned linux-x64 package', status: 'completed', conclusion: 'failure' },
            { name: 'Finalize unsigned validation checksums', status: 'completed', conclusion: 'failure' },
        ]);
        const status = await getCheckRunsStatus('owner', 'repo', 'sha123', unsignedPatterns);
        assert.strictEqual(status.allPassing, true);
        assert.strictEqual(status.anyFailed, false);
        assert.strictEqual(status.nonBlockingCount, 3);
        // Without patterns the same head is still not ready (unchanged default semantics).
        const legacy = await getCheckRunsStatus('owner', 'repo', 'sha123');
        assert.strictEqual(legacy.allPassing, false);
        assert.strictEqual(legacy.anyFailed, true);
    });

    test('a failing check not matching any pattern is not ready', async () => {
        resetMocks();
        mockCheckSignals([
            { name: 'Run Full Test Suite', status: 'completed', conclusion: 'failure' },
            { name: 'Validate unsigned linux-arm64 package', status: 'completed', conclusion: 'failure' },
        ]);
        const status = await getCheckRunsStatus('owner', 'repo', 'sha123', unsignedPatterns);
        assert.strictEqual(status.allPassing, false);
        assert.strictEqual(status.anyFailed, true);
        assert.deepStrictEqual(status.blockingFailed, ['Run Full Test Suite']);
    });

    test('a pending non-blocking check is ready', async () => {
        resetMocks();
        mockCheckSignals([
            { name: 'Build & Lint Check', status: 'completed', conclusion: 'success' },
            { name: 'Validate unsigned darwin-x64 package', status: 'queued', conclusion: null },
        ]);
        const status = await getCheckRunsStatus('owner', 'repo', 'sha123', unsignedPatterns);
        assert.strictEqual(status.allPassing, true);
        assert.strictEqual(status.anyPending, false);
    });

    test('a pending blocking check is not ready', async () => {
        resetMocks();
        mockCheckSignals([
            { name: 'Run Full Test Suite', status: 'in_progress', conclusion: null },
            { name: 'Validate unsigned darwin-x64 package', status: 'completed', conclusion: 'failure' },
        ]);
        const status = await getCheckRunsStatus('owner', 'repo', 'sha123', unsignedPatterns);
        assert.strictEqual(status.allPassing, false);
        assert.strictEqual(status.anyPending, true);
        assert.strictEqual(status.anyFailed, false);
        assert.deepStrictEqual(status.blockingPending, ['Run Full Test Suite']);
    });

    test('legacy commit statuses matching a pattern are excluded; blocking ones still gate', async () => {
        resetMocks();
        mockCheckSignals(
            [{ name: 'Build & Lint Check', status: 'completed', conclusion: 'success' }],
            [
                { context: 'ci/legacy-build', state: 'success' },
                { context: 'Validate unsigned windows package', state: 'failure' },
            ],
        );
        const ready = await getCheckRunsStatus('owner', 'repo', 'sha123', unsignedPatterns);
        assert.strictEqual(ready.allPassing, true);
        assert.strictEqual(ready.count, 3);
        assert.strictEqual(ready.nonBlockingCount, 1);
        // The combined legacy state is 'failure', so without patterns it still blocks.
        assert.strictEqual((await getCheckRunsStatus('owner', 'repo', 'sha123')).allPassing, false);

        resetMocks();
        mockCheckSignals(
            [{ name: 'Validate unsigned darwin-arm64 package', status: 'completed', conclusion: 'failure' }],
            [
                { context: 'ci/legacy-build', state: 'pending' },
                { context: 'Validate unsigned windows package', state: 'failure' },
            ],
        );
        const pending = await getCheckRunsStatus('owner', 'repo', 'sha123', unsignedPatterns);
        assert.strictEqual(pending.allPassing, false);
        assert.deepStrictEqual(pending.blockingPending, ['ci/legacy-build']);
        assert.deepStrictEqual(pending.blockingFailed, []);

        resetMocks();
        mockCheckSignals([], [{ context: 'ci/legacy-build', state: 'error' }]);
        const failed = await getCheckRunsStatus('owner', 'repo', 'sha123', unsignedPatterns);
        assert.strictEqual(failed.allPassing, false);
        assert.deepStrictEqual(failed.blockingFailed, ['ci/legacy-build']);
    });

    test('getCheckRunsStatusForRepo resolves the repository patterns', async () => {
        resetMocks();
        mockCheckSignals([
            { name: 'Build & Lint Check', status: 'completed', conclusion: 'success' },
            { name: 'Validate unsigned linux-x64 package', status: 'completed', conclusion: 'failure' },
        ]);
        const loader = mock.fn(async () => unsignedPatterns);
        const status = await getCheckRunsStatusForRepo('owner', 'repo', 'sha123', loader);
        assert.strictEqual(status.allPassing, true);
        assert.deepStrictEqual(loader.mock.calls[0].arguments, ['owner', 'repo']);

        // A loader failure falls back to treating every check as blocking.
        const failing = await getCheckRunsStatusForRepo('owner', 'repo', 'sha123', async () => { throw new Error('db down'); });
        assert.strictEqual(failing.allPassing, false);
    });

    test('areAllChecksPassing also ignores non-blocking legacy statuses', async () => {
        resetMocks();
        mockCheckSignals(
            [{ name: 'Build & Lint Check', status: 'completed', conclusion: 'success' }],
            [{ context: 'Finalize unsigned validation checksums', state: 'failure' }],
        );
        assert.strictEqual(await areAllChecksPassing('owner', 'repo', 'sha123', async () => unsignedPatterns), true);
        assert.strictEqual(await areAllChecksPassing('owner', 'repo', 'sha123', async () => []), false);
    });
});

// ============= getCiMergeReadiness Tests =============
describe('getCiMergeReadiness', () => {
    const observedAt = Date.parse('2026-10-19T23:46:00Z');
    function respond(checkRuns: unknown[], statusCount = 0, fail: { checkRuns?: boolean; status?: boolean } = {}): void {
        mockOctokit.request.mock.mockImplementation(async (route: string) => {
            if (route.endsWith('/check-runs')) {
                if (fail.checkRuns) throw new Error('check runs unavailable');
                return { data: { check_runs: checkRuns } };
            }
            if (route.endsWith('/status')) {
                if (fail.status) throw new Error('statuses unavailable');
                return { data: { state: statusCount ? 'success' : 'pending', total_count: statusCount, statuses: [] } };
            }
            throw new Error(`unexpected ${route}`);
        });
    }
    function observationStore(): { get: (key: string) => Promise<string | null>; set: (key: string, value: string) => Promise<'OK'>; del: (key: string) => Promise<number>; entries: Map<string, string> } {
        const entries = new Map<string, string>();
        return {
            entries,
            get: async (key: string) => entries.get(key) ?? null,
            set: async (key: string, value: string) => { entries.set(key, value); return 'OK'; },
            del: async (key: string) => Number(entries.delete(key)),
        };
    }
    function readiness(sha: string, now: number, observations = observationStore()): ReturnType<typeof getCiMergeReadiness> {
        return getCiMergeReadiness('owner', 'repo', sha, { prNumber: 7, now, loadNonBlockingChecks: async () => [], observations: observations as never });
    }

    test('passing checks allow the merge', async () => {
        resetMocks();
        respond([{ name: 'build', status: 'completed', conclusion: 'success' }]);
        assert.deepStrictEqual(await readiness('sha', observedAt), { ready: true, reason: 'checks_passing' });
    });

    test('pending checks hold the merge', async () => {
        resetMocks();
        respond([{ name: 'build', status: 'in_progress', conclusion: null }]);
        assert.deepStrictEqual(await readiness('sha', observedAt + NO_CI_GRACE_MS * 10), { ready: false, reason: 'checks_not_passing', pendingWithoutFailure: true });
    });

    test('failed checks hold the merge, also while others still run', async () => {
        resetMocks();
        respond([{ name: 'build', status: 'completed', conclusion: 'failure' }]);
        assert.deepStrictEqual(await readiness('sha', observedAt), { ready: false, reason: 'checks_not_passing' });
        respond([{ name: 'build', status: 'completed', conclusion: 'failure' }, { name: 'lint', status: 'in_progress', conclusion: null }]);
        assert.deepStrictEqual(await readiness('sha', observedAt), { ready: false, reason: 'checks_not_passing' });
    });

    test('a head with no CI at all is mergeable once it was seen without checks for the grace period', async () => {
        resetMocks();
        respond([]);
        const observations = observationStore();
        assert.deepStrictEqual(await readiness('sha', observedAt, observations), { ready: false, reason: 'waiting_for_ci' });
        assert.deepStrictEqual(await readiness('sha', observedAt + NO_CI_GRACE_MS - 1, observations), { ready: false, reason: 'waiting_for_ci' });
        assert.deepStrictEqual(await readiness('sha', observedAt + NO_CI_GRACE_MS, observations), { ready: true, reason: 'no_ci' });
    });

    test('an old commit newly observed as the head still waits for checks to register', async () => {
        resetMocks();
        respond([]);
        // The commit itself may be days old; only ProPR's observation of the head counts,
        // so no commit lookup is made at all.
        assert.deepStrictEqual(await readiness('old-commit', observedAt + 10 * 24 * 60 * 60_000), { ready: false, reason: 'waiting_for_ci' });
        assert.ok(!mockOctokit.request.mock.calls.some(call => call.arguments[0] === 'GET /repos/{owner}/{repo}/commits/{ref}'));
    });

    test('a different head restarts the grace period', async () => {
        resetMocks();
        respond([]);
        const observations = observationStore();
        assert.deepStrictEqual(await readiness('first', observedAt, observations), { ready: false, reason: 'waiting_for_ci' });
        assert.deepStrictEqual(await readiness('second', observedAt + NO_CI_GRACE_MS, observations), { ready: false, reason: 'waiting_for_ci' });
        assert.deepStrictEqual(await readiness('second', observedAt + 2 * NO_CI_GRACE_MS - 1, observations), { ready: false, reason: 'waiting_for_ci' });
        assert.deepStrictEqual(await readiness('second', observedAt + 2 * NO_CI_GRACE_MS, observations), { ready: true, reason: 'no_ci' });
        // Returning to an earlier head does not reuse its old observation.
        assert.deepStrictEqual(await readiness('first', observedAt + 3 * NO_CI_GRACE_MS, observations), { ready: false, reason: 'waiting_for_ci' });
    });

    test('a head with CI in between restarts the grace period for an earlier head', async () => {
        resetMocks();
        const observations = observationStore();
        respond([]);
        assert.deepStrictEqual(await readiness('first', observedAt, observations), { ready: false, reason: 'waiting_for_ci' });
        respond([{ name: 'build', status: 'in_progress', conclusion: null }]);
        assert.deepStrictEqual(await readiness('second', observedAt + NO_CI_GRACE_MS, observations), { ready: false, reason: 'checks_not_passing', pendingWithoutFailure: true });
        // The branch is reset to the first head after its original grace period passed.
        respond([]);
        assert.deepStrictEqual(await readiness('first', observedAt + 2 * NO_CI_GRACE_MS, observations), { ready: false, reason: 'waiting_for_ci' });
        assert.deepStrictEqual(await readiness('first', observedAt + 3 * NO_CI_GRACE_MS - 1, observations), { ready: false, reason: 'waiting_for_ci' });
        assert.deepStrictEqual(await readiness('first', observedAt + 3 * NO_CI_GRACE_MS, observations), { ready: true, reason: 'no_ci' });
    });

    test('an unreadable observation store never allows the merge', async () => {
        resetMocks();
        respond([]);
        const broken = { get: async () => { throw new Error('redis down'); }, set: async () => 'OK' };
        assert.deepStrictEqual(await readiness('sha', observedAt + NO_CI_GRACE_MS * 10, broken as never), { ready: false, reason: 'unavailable' });
    });

    test('an API failure never allows the merge', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => { throw new Error('boom'); });
        assert.deepStrictEqual(await readiness('sha', observedAt), { ready: false, reason: 'unavailable' });
    });

    for (const failed of ['checkRuns', 'status'] as const) {
        test(`a failed ${failed} request with the other endpoint empty is not evidence of no CI`, async () => {
            resetMocks();
            respond([], 0, { [failed]: true });
            const observations = observationStore();
            assert.deepStrictEqual(await readiness('sha', observedAt, observations), { ready: false, reason: 'unavailable' });
            assert.deepStrictEqual(await readiness('sha', observedAt + NO_CI_GRACE_MS * 10, observations), { ready: false, reason: 'unavailable' });
            // An unreadable endpoint does not start the no-CI grace period either.
            assert.equal(observations.entries.size, 0);
        });
    }

    test('passing check runs do not allow the merge while the status request fails', async () => {
        resetMocks();
        respond([{ name: 'build', status: 'completed', conclusion: 'success' }], 0, { status: true });
        assert.deepStrictEqual(await readiness('sha', observedAt + NO_CI_GRACE_MS * 10), { ready: false, reason: 'unavailable' });
    });

    test('passing statuses do not allow the merge while the check-runs request fails', async () => {
        resetMocks();
        respond([], 1, { checkRuns: true });
        assert.deepStrictEqual(await readiness('sha', observedAt + NO_CI_GRACE_MS * 10), { ready: false, reason: 'unavailable' });
    });
});

// ============= areAllChecksPassing Tests =============

describe('areAllChecksPassing', () => {
    test('a failing check the repository marked non-blocking does not hold automation back', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                check_runs: [
                    { name: 'Run Full Test Suite', status: 'completed', conclusion: 'success' },
                    { name: 'Validate unsigned darwin-x64 package', status: 'completed', conclusion: 'failure' },
                    { name: 'Packaged Connect (darwin-arm64)', status: 'in_progress', conclusion: null },
                ]
            }
        }));
        const nonBlocking = async () => ['Validate unsigned * package', 'packaged connect*'];
        assert.strictEqual(await areAllChecksPassing('owner', 'repo', 'sha123', nonBlocking), true);
        // Without the setting the same checks still block.
        assert.strictEqual(await areAllChecksPassing('owner', 'repo', 'sha123', async () => []), false);
    });

    test('a blocking failure still fails when other failures are non-blocking', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                check_runs: [
                    { name: 'Build & Lint Check', status: 'completed', conclusion: 'failure' },
                    { name: 'Validate unsigned linux-x64 package', status: 'completed', conclusion: 'failure' },
                ]
            }
        }));
        assert.strictEqual(await areAllChecksPassing('owner', 'repo', 'sha123', async () => ['Validate unsigned * package']), false);
    });

    test('returns true when all checks completed with success', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                check_runs: [
                    { name: 'CI', status: 'completed', conclusion: 'success' },
                    { name: 'Build', status: 'completed', conclusion: 'success' }
                ]
            }
        }));

        const result = await areAllChecksPassing('owner', 'repo', 'sha123');
        assert.strictEqual(result, true);
    });

    test('returns true when checks are success + skipped mix', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                check_runs: [
                    { name: 'CI', status: 'completed', conclusion: 'success' },
                    { name: 'Optional', status: 'completed', conclusion: 'skipped' }
                ]
            }
        }));

        const result = await areAllChecksPassing('owner', 'repo', 'sha123');
        assert.strictEqual(result, true);
    });

    test('returns false when any check is in_progress', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                check_runs: [
                    { name: 'CI', status: 'completed', conclusion: 'success' },
                    { name: 'Build', status: 'in_progress', conclusion: null }
                ]
            }
        }));

        const result = await areAllChecksPassing('owner', 'repo', 'sha123');
        assert.strictEqual(result, false);
    });

    test('returns false when any check failed', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                check_runs: [
                    { name: 'CI', status: 'completed', conclusion: 'success' },
                    { name: 'Build', status: 'completed', conclusion: 'failure' }
                ]
            }
        }));

        const result = await areAllChecksPassing('owner', 'repo', 'sha123');
        assert.strictEqual(result, false);
    });

    test('returns false when no check runs exist', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: { check_runs: [] }
        }));

        const result = await areAllChecksPassing('owner', 'repo', 'sha123');
        assert.strictEqual(result, false);
    });

    test('returns false on API error', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => {
            throw new Error('API error');
        });

        const result = await areAllChecksPassing('owner', 'repo', 'sha123');
        assert.strictEqual(result, false);
    });

    test('returns true when all checks are skipped', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                check_runs: [
                    { name: 'Optional CI', status: 'completed', conclusion: 'skipped' },
                    { name: 'Optional Lint', status: 'completed', conclusion: 'skipped' }
                ]
            }
        }));

        const result = await areAllChecksPassing('owner', 'repo', 'sha123');
        assert.strictEqual(result, true);
    });

    test('returns true with single successful check', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                check_runs: [
                    { name: 'CI', status: 'completed', conclusion: 'success' }
                ]
            }
        }));

        const result = await areAllChecksPassing('owner', 'repo', 'sha123');
        assert.strictEqual(result, true);
    });

    test('returns false when any check has queued status', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                check_runs: [
                    { name: 'CI', status: 'completed', conclusion: 'success' },
                    { name: 'Deploy', status: 'queued', conclusion: null }
                ]
            }
        }));

        const result = await areAllChecksPassing('owner', 'repo', 'sha123');
        assert.strictEqual(result, false);
    });

    test('returns false when any check has cancelled conclusion', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                check_runs: [
                    { name: 'CI', status: 'completed', conclusion: 'success' },
                    { name: 'Build', status: 'completed', conclusion: 'cancelled' }
                ]
            }
        }));

        const result = await areAllChecksPassing('owner', 'repo', 'sha123');
        assert.strictEqual(result, false);
    });

    test('returns false when any check has neutral conclusion', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                check_runs: [
                    { name: 'CI', status: 'completed', conclusion: 'success' },
                    { name: 'Code Quality', status: 'completed', conclusion: 'neutral' }
                ]
            }
        }));

        const result = await areAllChecksPassing('owner', 'repo', 'sha123');
        assert.strictEqual(result, false);
    });

    test('returns false when any check has timed_out conclusion', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                check_runs: [
                    { name: 'CI', status: 'completed', conclusion: 'success' },
                    { name: 'Integration', status: 'completed', conclusion: 'timed_out' }
                ]
            }
        }));

        const result = await areAllChecksPassing('owner', 'repo', 'sha123');
        assert.strictEqual(result, false);
    });

    test('returns false when any check has action_required conclusion', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                check_runs: [
                    { name: 'CI', status: 'completed', conclusion: 'success' },
                    { name: 'Security Scan', status: 'completed', conclusion: 'action_required' }
                ]
            }
        }));

        const result = await areAllChecksPassing('owner', 'repo', 'sha123');
        assert.strictEqual(result, false);
    });

    test('returns false when any check has stale conclusion', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                check_runs: [
                    { name: 'CI', status: 'completed', conclusion: 'success' },
                    { name: 'Old Check', status: 'completed', conclusion: 'stale' }
                ]
            }
        }));

        const result = await areAllChecksPassing('owner', 'repo', 'sha123');
        assert.strictEqual(result, false);
    });

    test('correctly aggregates many checks with mixed success/skipped', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                check_runs: [
                    { name: 'Unit Tests', status: 'completed', conclusion: 'success' },
                    { name: 'Integration Tests', status: 'completed', conclusion: 'success' },
                    { name: 'E2E Tests', status: 'completed', conclusion: 'skipped' },
                    { name: 'Lint', status: 'completed', conclusion: 'success' },
                    { name: 'Type Check', status: 'completed', conclusion: 'success' },
                    { name: 'Optional Coverage', status: 'completed', conclusion: 'skipped' }
                ]
            }
        }));

        const result = await areAllChecksPassing('owner', 'repo', 'sha123');
        assert.strictEqual(result, true);
    });

    test('returns false when one check among many fails', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                check_runs: [
                    { name: 'Unit Tests', status: 'completed', conclusion: 'success' },
                    { name: 'Integration Tests', status: 'completed', conclusion: 'success' },
                    { name: 'E2E Tests', status: 'completed', conclusion: 'failure' },
                    { name: 'Lint', status: 'completed', conclusion: 'success' },
                    { name: 'Type Check', status: 'completed', conclusion: 'success' }
                ]
            }
        }));

        const result = await areAllChecksPassing('owner', 'repo', 'sha123');
        assert.strictEqual(result, false);
    });

    test('returns false when one check among many is in_progress', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                check_runs: [
                    { name: 'Unit Tests', status: 'completed', conclusion: 'success' },
                    { name: 'Integration Tests', status: 'completed', conclusion: 'success' },
                    { name: 'E2E Tests', status: 'in_progress', conclusion: null },
                    { name: 'Lint', status: 'completed', conclusion: 'success' },
                    { name: 'Type Check', status: 'completed', conclusion: 'success' }
                ]
            }
        }));

        const result = await areAllChecksPassing('owner', 'repo', 'sha123');
        assert.strictEqual(result, false);
    });
});

// ============= getCurrentPRHead Tests =============

describe('getCurrentPRHead', () => {
    test('returns the current PR head SHA', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: { head: { sha: 'current-sha-456' } }
        }));

        const result = await getCurrentPRHead('owner', 'repo', 42);
        assert.strictEqual(result, 'current-sha-456');
    });

    test('returns null on API error', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => {
            throw new Error('API error');
        });

        const result = await getCurrentPRHead('owner', 'repo', 42);
        assert.strictEqual(result, null);
    });
});

// ============= getPRAutoMergeInfo Tests =============

describe('getPRAutoMergeInfo', () => {
    test('returns correct info for PR with auto-merge label', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                labels: [{ name: 'auto-merge' }, { name: 'enhancement' }],
                draft: false,
                base: { ref: 'main' },
                head: { ref: 'feature-branch' }
            }
        }));

        const result = await getPRAutoMergeInfo('owner', 'repo', 42);
        assert.strictEqual(result.hasLabel, true);
        assert.strictEqual(result.hasActiveUltrafixLoop, false);
        assert.strictEqual(result.isDraft, false);
        assert.strictEqual(result.baseBranch, 'main');
        assert.strictEqual(result.headBranch, 'feature-branch');
    });

    test('returns hasActiveUltrafixLoop true when Redis state is active', async () => {
        resetMocks();
        mockRedisGet.mock.mockImplementation(async (key: string) => key.startsWith('ultrafix:state:')
            ? JSON.stringify({ active: true, workEpoch: 0 })
            : null);
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                labels: [{ name: 'auto-merge' }, { name: 'ultrafix' }],
                draft: false,
                base: { ref: 'main' },
                head: { ref: 'feature-branch' }
            }
        }));

        const result = await getPRAutoMergeInfo('owner', 'repo', 42);
        assert.strictEqual(result.hasActiveUltrafixLoop, true);
    });

    test('preserves a new loop published after the initial label snapshot', async () => {
        resetMocks();
        let newLoopPublished = false;
        mockOctokit.request.mock.mockImplementation(async () => {
            const response = {
                data: {
                    labels: [{ name: 'auto-merge' }],
                    draft: false,
                    base: { ref: 'main' },
                    head: { ref: 'feature-branch' }
                }
            };
            newLoopPublished = true;
            return response;
        });
        mockRedisGet.mock.mockImplementation(async (key: string) => {
            assert.strictEqual(newLoopPublished, true);
            if (key.startsWith('ultrafix:state:')) {
                return JSON.stringify({ active: true, workEpoch: 2 });
            }
            if (key.startsWith('ultrafix:automatic-work-epoch:')) return '2';
            return null;
        });

        const result = await getPRAutoMergeInfo('owner', 'repo', 42);

        assert.strictEqual(result.hasUltrafixLabel, false);
        assert.strictEqual(result.hasActiveUltrafixLoop, true);
        assert.strictEqual(mockRedisDel.mock.callCount(), 0);
    });

    test('returns hasActiveUltrafixLoop false for state from a superseded work epoch', async () => {
        resetMocks();
        mockRedisGet.mock.mockImplementation(async (key: string) => key.startsWith('ultrafix:state:')
            ? JSON.stringify({ active: true, workEpoch: 0 })
            : '1');
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                labels: [{ name: 'auto-merge' }, { name: 'ultrafix' }],
                draft: false,
                base: { ref: 'main' },
                head: { ref: 'feature-branch' }
            }
        }));

        const result = await getPRAutoMergeInfo('owner', 'repo', 42);
        assert.strictEqual(result.hasActiveUltrafixLoop, false);
    });

    test('label removal keeps a finished failed loop so auto-merge stays blocked', async () => {
        resetMocks();
        mockRedisGet.mock.mockImplementation(async (key: string) => key.startsWith('ultrafix:state:')
            ? JSON.stringify({ active: false, completionStatus: 'failed' })
            : null);

        assert.strictEqual(await clearUltrafixLoopStateForLabelRemoval('owner', 'repo', 42), 'kept_failed');
        assert.strictEqual(mockRedisDel.mock.callCount(), 0);

        // The kept result still refuses the PR even though the label is gone.
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: { labels: [], draft: false, base: { ref: 'main' }, head: { ref: 'feature-branch' } }
        }));
        const prInfo = await getPRAutoMergeInfo('owner', 'repo', 42);
        assert.strictEqual(prInfo.ultrafixCompletionStatus, 'failed');
        assert.strictEqual(await shouldAutoMergePR({ owner: 'owner', repoName: 'repo', prNumber: 42, headSha: 'abc', prInfo, log: mockLogger.withCorrelation('test-correlation') } as PRMergeContext), false);
    });

    test('label removal preserves state when the state read fails', async () => {
        resetMocks();
        mockRedisGet.mock.mockImplementation(async () => { throw new Error('redis read failed'); });

        await assert.rejects(clearUltrafixLoopStateForLabelRemoval('owner', 'repo', 42), /preserving it after label removal/);
        assert.strictEqual(mockRedisDel.mock.callCount(), 0);
    });

    test('label removal clears a running loop', async () => {
        resetMocks();
        mockRedisGet.mock.mockImplementation(async (key: string) => key.startsWith('ultrafix:state:')
            ? JSON.stringify({ active: true })
            : null);

        assert.strictEqual(await clearUltrafixLoopStateForLabelRemoval('owner', 'repo', 42), 'cleared');
        assert.strictEqual(mockRedisDel.mock.callCount(), 1);
    });

    test('returns ultrafix completion status when loop finished', async () => {
        resetMocks();
        mockRedisGet.mock.mockImplementation(async (key: string) => key.startsWith('ultrafix:state:')
            ? JSON.stringify({ active: false, completionStatus: 'failed' })
            : null);
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                labels: [{ name: 'auto-merge' }, { name: 'ultrafix' }],
                draft: false,
                base: { ref: 'main' },
                head: { ref: 'feature-branch' }
            }
        }));

        const result = await getPRAutoMergeInfo('owner', 'repo', 42);
        assert.strictEqual(result.hasActiveUltrafixLoop, false);
        assert.strictEqual(result.ultrafixCompletionStatus, 'failed');
    });

    // A manual /review or /fix raises the epoch (issue #4105): a stale success no longer counts,
    // but a finished loop's failure keeps blocking auto-merge until a later loop or review replaces it.
    for (const [completionStatus, expected] of [['succeeded', null], ['failed', 'failed']] as const) {
        test(`reads a stale ${completionStatus} completion status from a superseded work epoch as ${expected}`, async () => {
            resetMocks();
            mockRedisGet.mock.mockImplementation(async (key: string) => key.startsWith('ultrafix:state:')
                ? JSON.stringify({ active: false, completionStatus, workEpoch: 0 })
                : '1');
            mockOctokit.request.mock.mockImplementation(async () => ({
                data: {
                    labels: [{ name: 'auto-merge' }, { name: 'ultrafix' }],
                    draft: false,
                    base: { ref: 'main' },
                    head: { ref: 'feature-branch' }
                }
            }));

            const result = await getPRAutoMergeInfo('owner', 'repo', 42);
            assert.strictEqual(result.hasActiveUltrafixLoop, false);
            assert.strictEqual(result.ultrafixCompletionStatus, expected);
        });
    }

    test('uses REDIS_URL for ultrafix state lookup when configured', async () => {
        resetMocks();
        const originalRedisUrl = process.env.REDIS_URL;
        const originalRedisHost = process.env.REDIS_HOST;
        const originalRedisPort = process.env.REDIS_PORT;
        const originalRedisTlsRejectUnauthorized = process.env.REDIS_TLS_REJECT_UNAUTHORIZED;
        process.env.REDIS_URL = 'rediss://user:secret@example.com:6380/4';
        process.env.REDIS_TLS_REJECT_UNAUTHORIZED = 'false';
        delete process.env.REDIS_HOST;
        delete process.env.REDIS_PORT;

        try {
            mockOctokit.request.mock.mockImplementation(async () => ({
                data: {
                    labels: [{ name: 'auto-merge' }, { name: 'ultrafix' }],
                    draft: false,
                    base: { ref: 'main' },
                    head: { ref: 'feature-branch' }
                }
            }));

            await getPRAutoMergeInfo('owner', 'repo', 42);

            assert.deepStrictEqual(redisConstructorCalls[0], [
                'rediss://user:secret@example.com:6380/4',
                {
                    maxRetriesPerRequest: null,
                    enableReadyCheck: false,
                    host: 'example.com',
                    port: 6380,
                    username: 'user',
                    password: 'secret',
                    db: 4,
                    tls: {
                        rejectUnauthorized: false
                    }
                }
            ]);
        } finally {
            if (originalRedisUrl === undefined) delete process.env.REDIS_URL;
            else process.env.REDIS_URL = originalRedisUrl;
            if (originalRedisHost === undefined) delete process.env.REDIS_HOST;
            else process.env.REDIS_HOST = originalRedisHost;
            if (originalRedisPort === undefined) delete process.env.REDIS_PORT;
            else process.env.REDIS_PORT = originalRedisPort;
            if (originalRedisTlsRejectUnauthorized === undefined) delete process.env.REDIS_TLS_REJECT_UNAUTHORIZED;
            else process.env.REDIS_TLS_REJECT_UNAUTHORIZED = originalRedisTlsRejectUnauthorized;
        }
    });

    test('uses Redis auth and TLS env config for ultrafix state lookup without REDIS_URL', async () => {
        resetMocks();
        const originalEnv = {
            REDIS_URL: process.env.REDIS_URL,
            REDIS_HOST: process.env.REDIS_HOST,
            REDIS_PORT: process.env.REDIS_PORT,
            REDIS_USERNAME: process.env.REDIS_USERNAME,
            REDIS_PASSWORD: process.env.REDIS_PASSWORD,
            REDIS_TLS: process.env.REDIS_TLS,
            REDIS_TLS_REJECT_UNAUTHORIZED: process.env.REDIS_TLS_REJECT_UNAUTHORIZED,
        };
        delete process.env.REDIS_URL;
        process.env.REDIS_HOST = 'secure-redis.internal';
        process.env.REDIS_PORT = '6381';
        process.env.REDIS_USERNAME = 'planner';
        process.env.REDIS_PASSWORD = 'secret-pass';
        process.env.REDIS_TLS = 'true';
        process.env.REDIS_TLS_REJECT_UNAUTHORIZED = 'false';

        try {
            mockOctokit.request.mock.mockImplementation(async () => ({
                data: {
                    labels: [{ name: 'auto-merge' }, { name: 'ultrafix' }],
                    draft: false,
                    base: { ref: 'main' },
                    head: { ref: 'feature-branch' }
                }
            }));

            await getPRAutoMergeInfo('owner', 'repo', 42);

            assert.deepStrictEqual(redisConstructorCalls[0], [
                {
                    host: 'secure-redis.internal',
                    port: 6381,
                    username: 'planner',
                    password: 'secret-pass',
                    tls: {
                        rejectUnauthorized: false
                    },
                    maxRetriesPerRequest: null,
                    enableReadyCheck: false
                }
            ]);
        } finally {
            for (const [key, value] of Object.entries(originalEnv)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }
    });

    test('returns hasLabel false when label is missing', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                labels: [{ name: 'bug' }],
                draft: false,
                base: { ref: 'main' },
                head: { ref: 'feature' }
            }
        }));

        const result = await getPRAutoMergeInfo('owner', 'repo', 42);
        assert.strictEqual(result.hasLabel, false);
    });

    test('returns isDraft true for draft PRs', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                labels: [],
                draft: true,
                base: { ref: 'main' },
                head: { ref: 'feature' }
            }
        }));

        const result = await getPRAutoMergeInfo('owner', 'repo', 42);
        assert.strictEqual(result.isDraft, true);
    });

    test('returns defaults on API error', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => {
            throw new Error('API error');
        });

        const result = await getPRAutoMergeInfo('owner', 'repo', 42);
        assert.strictEqual(result.hasLabel, false);
        assert.strictEqual(result.isDraft, false);
        assert.strictEqual(result.baseBranch, '');
        assert.strictEqual(result.headBranch, '');
    });
});

// ============= linkedIssueHasAutoMergeLabel Tests =============

describe('linkedIssueHasAutoMergeLabel', () => {
    test('returns true when linked issue has auto-merge label', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls')) {
                return { data: { body: 'Fixes #100' } };
            }
            if (endpoint.includes('issues')) {
                return { data: { labels: [{ name: 'auto-merge' }] } };
            }
            return { data: {} };
        });

        const result = await linkedIssueHasAutoMergeLabel('owner', 'repo', 42);
        assert.strictEqual(result, true);
    });

    test('returns false when linked issue lacks label', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls')) {
                return { data: { body: 'Closes #100' } };
            }
            if (endpoint.includes('issues')) {
                return { data: { labels: [{ name: 'bug' }] } };
            }
            return { data: {} };
        });

        const result = await linkedIssueHasAutoMergeLabel('owner', 'repo', 42);
        assert.strictEqual(result, false);
    });

    test('returns false when no linked issues in PR body', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: { body: 'This PR adds a feature' }
        }));

        const result = await linkedIssueHasAutoMergeLabel('owner', 'repo', 42);
        assert.strictEqual(result, false);
    });

    test('handles multiple linked issues', async () => {
        resetMocks();
        let issueCallCount = 0;
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls')) {
                return { data: { body: 'Fixes #100 and closes #101' } };
            }
            if (endpoint.includes('issues')) {
                issueCallCount++;
                // First issue doesn't have label, second does
                if (issueCallCount === 1) {
                    return { data: { labels: [{ name: 'bug' }] } };
                }
                return { data: { labels: [{ name: 'auto-merge' }] } };
            }
            return { data: {} };
        });

        const result = await linkedIssueHasAutoMergeLabel('owner', 'repo', 42);
        assert.strictEqual(result, true);
    });
});

// ============= mergePR Tests =============

describe('mergePR', () => {
    test('successfully merges PR with squash method', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: { merged: true, sha: 'merge-sha-789' }
        }));

        const result = await mergePR({ owner: 'test-owner', repoName: 'test-repo', prNumber: 42 });

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.merged, true);
        assert.strictEqual(result.sha, 'merge-sha-789');

        const apiCalls = mockOctokit.request.mock.calls;
        const mergeCall = apiCalls.find((call: { arguments: [string, { merge_method?: string }] }) =>
            call.arguments[0].includes('merge')
        );
        assert.ok(mergeCall);
        assert.strictEqual((mergeCall as { arguments: [string, { merge_method?: string }] }).arguments[1].merge_method, 'squash');
    });

    test('handles merge failure', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => {
            throw new Error('Merge conflict');
        });

        const result = await mergePR({ owner: 'test-owner', repoName: 'test-repo', prNumber: 42 });

        assert.strictEqual(result.success, false);
        assert.ok(result.error);
    });

    test('uses custom commit title and message', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: { merged: true, sha: 'merge-sha' }
        }));

        await mergePR({
            owner: 'test-owner',
            repoName: 'test-repo',
            prNumber: 42,
            commitTitle: 'Custom title',
            commitMessage: 'Custom message'
        });

        const apiCalls = mockOctokit.request.mock.calls;
        const mergeCall = apiCalls[0] as { arguments: [string, { commit_title?: string; commit_message?: string }] };
        assert.strictEqual(mergeCall.arguments[1].commit_title, 'Custom title');
        assert.strictEqual(mergeCall.arguments[1].commit_message, 'Custom message');
    });

    test('pins the expected head SHA when given', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({ data: { merged: true, sha: 'merge-sha' } }));

        await mergePR({ owner: 'test-owner', repoName: 'test-repo', prNumber: 42, sha: 'evaluated-head' });
        await mergePR({ owner: 'test-owner', repoName: 'test-repo', prNumber: 42 });

        const calls = mockOctokit.request.mock.calls as unknown as Array<{ arguments: [string, { sha?: string }] }>;
        assert.strictEqual(calls[0].arguments[1].sha, 'evaluated-head');
        assert.ok(!('sha' in calls[1].arguments[1]));
    });
});

// ============= deleteBranch Tests =============

describe('deleteBranch', () => {
    function mockPullRequestHead(head: Record<string, unknown>) {
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.startsWith('GET')) return { data: { head } };
            return { data: {} };
        });
    }

    function deleteRefCall() {
        return mockOctokit.request.mock.calls.find((call: { arguments: [string, Record<string, unknown>] }) =>
            call.arguments[0].startsWith('DELETE'));
    }

    test('deletes the branch when the head is in the base repository', async () => {
        resetMocks();
        mockPullRequestHead({ ref: 'feature', repo: { full_name: 'test-owner/test-repo', owner: { login: 'test-owner' } } });

        await deleteBranch('test-owner', 'test-repo', 42, mockLogger);

        const call = deleteRefCall();
        assert.ok(call, 'Expected the branch ref to be deleted');
        assert.strictEqual(call.arguments[1].ref, 'heads/feature');
    });

    test('keeps a same-owner fork branch, which is a different repository', async () => {
        resetMocks();
        mockPullRequestHead({ ref: 'feature', repo: { full_name: 'test-owner/test-repo-fork', owner: { login: 'test-owner' } } });

        await deleteBranch('test-owner', 'test-repo', 42, mockLogger);

        assert.strictEqual(deleteRefCall(), undefined, 'Expected no branch deletion for a same-owner fork');
    });

    test('keeps a different-owner fork branch', async () => {
        resetMocks();
        mockPullRequestHead({ ref: 'feature', repo: { full_name: 'contributor/test-repo', owner: { login: 'contributor' } } });

        await deleteBranch('test-owner', 'test-repo', 42, mockLogger);

        assert.strictEqual(deleteRefCall(), undefined, 'Expected no branch deletion for a fork');
    });

    test('keeps the branch when the head repository has been deleted', async () => {
        resetMocks();
        mockPullRequestHead({ ref: 'feature', repo: null });

        await deleteBranch('test-owner', 'test-repo', 42, mockLogger);

        assert.strictEqual(deleteRefCall(), undefined, 'Expected no branch deletion without a head repository');
    });
});

// ============= getFirstCommitMessage Tests =============

describe('getFirstCommitMessage', () => {
    test('returns first commit title and message', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: [
                { commit: { message: 'First commit title\n\nFirst commit body' } },
                { commit: { message: 'Second commit' } }
            ]
        }));

        const result = await getFirstCommitMessage('owner', 'repo', 42);

        assert.ok(result);
        assert.strictEqual(result.title, 'First commit title');
        assert.strictEqual(result.message, 'First commit body');
    });

    test('returns null when no commits', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: []
        }));

        const result = await getFirstCommitMessage('owner', 'repo', 42);
        assert.strictEqual(result, null);
    });

    test('handles commit with no body', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: [{ commit: { message: 'Single line commit' } }]
        }));

        const result = await getFirstCommitMessage('owner', 'repo', 42);

        assert.ok(result);
        assert.strictEqual(result.title, 'Single line commit');
        assert.strictEqual(result.message, '');
    });
});

// ============= handleCheckRunEvent Tests =============

describe('handleCheckRunEvent', () => {
    test('skips when action is not completed', async () => {
        resetMocks();

        const payload = createMockCheckRunPayload({ action: 'created' });
        await handleCheckRunEvent(payload, 'test-correlation-id');

        assert.strictEqual(mockOctokit.request.mock.calls.length, 0);
    });

    test('skips a failed check run when the PR has moved to a newer head', async () => {
        resetMocks();
        automaticCiEnabled = true;
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('/pulls/')) {
                return { data: { state: 'open', labels: [{ name: 'propr' }], head: { sha: 'newer-sha' } } };
            }
            throw new Error(`Unexpected GitHub request: ${endpoint}`);
        });

        const payload = createMockCheckRunPayload({ conclusion: 'failure', headSha: 'stale-sha' });
        await handleCheckRunEvent(payload, 'test-correlation-id');

        assert.strictEqual(mockOctokit.request.mock.calls.length, 1);
        assert.match(mockOctokit.request.mock.calls[0].arguments[0] as string, /\/pulls\/\{pull_number\}/);
        assert.equal(
            mockOctokit.request.mock.calls.some(call => (call.arguments[0] as string).startsWith('POST ')),
            false,
        );
    });

    test('skips a failed legacy status when the associated PR has moved to a newer head', async () => {
        resetMocks();
        automaticCiEnabled = true;
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('/commits/{commit_sha}/pulls')) {
                return { data: [{ number: 42, state: 'open' }] };
            }
            if (endpoint.includes('/pulls/{pull_number}')) {
                return { data: { state: 'open', labels: [{ name: 'propr' }], head: { sha: 'newer-sha' } } };
            }
            throw new Error(`Unexpected GitHub request: ${endpoint}`);
        });

        await handleStatusEvent({
            sha: 'stale-sha',
            state: 'failure',
            context: 'legacy-ci',
            repository: { full_name: 'test-owner/test-repo' },
        }, 'test-correlation-id');

        assert.deepStrictEqual(
            mockOctokit.request.mock.calls.map(call => call.arguments[0]),
            [
                'GET /repos/{owner}/{repo}/commits/{commit_sha}/pulls',
                'GET /repos/{owner}/{repo}/pulls/{pull_number}',
            ],
        );
        assert.equal(
            mockOctokit.request.mock.calls.some(call => (call.arguments[0] as string).startsWith('POST ')),
            false,
        );
    });

    test('skips when conclusion is cancelled', async () => {
        resetMocks();

        const payload = createMockCheckRunPayload({ conclusion: 'cancelled' });
        await handleCheckRunEvent(payload, 'test-correlation-id');

        assert.strictEqual(mockOctokit.request.mock.calls.length, 0);
    });

    test('skips when no pull requests are associated and no open PR has the commit', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('/commits/{commit_sha}/pulls')) return { data: [{ number: 9, state: 'closed' }] };
            if (endpoint === 'GET /repos/{owner}/{repo}/pulls') return { data: [{ number: 10, head: { sha: 'other-sha' } }] };
            throw new Error(`Unexpected GitHub request: ${endpoint}`);
        });

        const payload = createMockCheckRunPayload({ pullRequests: [] });
        await handleCheckRunEvent(payload, 'test-correlation-id');

        // The commit lists no open PR, so the open PRs are scanned for the head SHA (fork PRs) before giving up.
        assert.deepStrictEqual(
            mockOctokit.request.mock.calls.map(call => call.arguments[0]),
            ['GET /repos/{owner}/{repo}/commits/{commit_sha}/pulls', 'GET /repos/{owner}/{repo}/pulls'],
        );
    });

    test('resolves a fork pull request by head SHA when GitHub lists no PR for the commit', async () => {
        resetMocks();
        automaticCiEnabled = true;
        mockOctokit.request.mock.mockImplementation(async (endpoint: string, params?: Record<string, unknown>) => {
            // GitHub never associates a fork's head commit with a PR of the base repository.
            if (endpoint.includes('/commits/{commit_sha}/pulls')) return { data: [] };
            if (endpoint === 'GET /repos/{owner}/{repo}/pulls') {
                assert.strictEqual(params?.state, 'open');
                return { data: [
                    { number: 54, head: { sha: 'other-sha' } },
                    { number: 55, head: { sha: 'FORK-SHA' } },
                ] };
            }
            if (endpoint.includes('/pulls/{pull_number}')) {
                assert.strictEqual(params?.pull_number, 55);
                return { data: { state: 'open', labels: [{ name: 'propr' }], head: { sha: 'newer-sha' } } };
            }
            throw new Error(`Unexpected GitHub request: ${endpoint}`);
        });

        const payload = createMockCheckRunPayload({ conclusion: 'failure', headSha: 'fork-sha', pullRequests: [] });
        await handleCheckRunEvent(payload, 'test-correlation-id');

        assert.deepStrictEqual(
            mockOctokit.request.mock.calls.map(call => call.arguments[0]),
            [
                'GET /repos/{owner}/{repo}/commits/{commit_sha}/pulls',
                'GET /repos/{owner}/{repo}/pulls',
                'GET /repos/{owner}/{repo}/pulls/{pull_number}',
            ],
        );
    });

    test('processes check run with success conclusion', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls') && !endpoint.includes('merge') && !endpoint.includes('commits')) {
                return {
                    data: {
                        labels: [{ name: 'auto-merge' }],
                        draft: false,
                        mergeable: true,
                        mergeable_state: 'clean',
                        base: { ref: 'main' },
                        head: { ref: 'feature', sha: 'abc123sha', repo: { owner: { login: 'test-owner' } } },
                        body: ''
                    }
                };
            }
            if (endpoint.includes('check-runs')) {
                return {
                    data: {
                        check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }]
                    }
                };
            }
            if (endpoint.includes('merge')) {
                return { data: { merged: true, sha: 'merge123' } };
            }
            return { data: {} };
        });

        const payload = createMockCheckRunPayload({ conclusion: 'success' });
        await handleCheckRunEvent(payload, 'test-correlation-id');

        // Should have made API calls to process the PR
        assert.ok(mockOctokit.request.mock.calls.length > 0, 'Should make API calls');
    });

    test('processes check run with skipped conclusion', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls') && !endpoint.includes('merge')) {
                return {
                    data: {
                        labels: [{ name: 'auto-merge' }],
                        draft: false,
                        mergeable: true,
                        mergeable_state: 'clean',
                        base: { ref: 'main' },
                        head: { ref: 'feature', sha: 'abc123sha', repo: { owner: { login: 'test-owner' } } },
                        body: ''
                    }
                };
            }
            if (endpoint.includes('check-runs')) {
                return {
                    data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] }
                };
            }
            if (endpoint.includes('merge')) {
                return { data: { merged: true, sha: 'merge123' } };
            }
            return { data: {} };
        });

        const payload = createMockCheckRunPayload({ conclusion: 'skipped' });
        await handleCheckRunEvent(payload, 'test-correlation-id');

        assert.ok(mockOctokit.request.mock.calls.length > 0, 'Should process skipped conclusion');
    });

    test('skips draft PRs', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: {
                labels: [{ name: 'auto-merge' }],
                draft: true,
                base: { ref: 'main' },
                head: { ref: 'feature' }
            }
        }));

        const payload = createMockCheckRunPayload({});
        await handleCheckRunEvent(payload, 'test-correlation-id');

        const mergeCall = mockOctokit.request.mock.calls.find((call: { arguments: [string] }) =>
            call.arguments[0].includes('merge')
        );
        assert.strictEqual(mergeCall, undefined, 'Should not merge draft PRs');
    });

    test('skips PR without auto-merge label', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls')) {
                return {
                    data: {
                        labels: [{ name: 'bug' }],
                        draft: false,
                        base: { ref: 'main' },
                        head: { ref: 'feature' },
                        body: ''
                    }
                };
            }
            return { data: { labels: [] } };
        });

        const payload = createMockCheckRunPayload({});
        await handleCheckRunEvent(payload, 'test-correlation-id');

        const mergeCall = mockOctokit.request.mock.calls.find((call: { arguments: [string] }) =>
            call.arguments[0].includes('merge')
        );
        assert.strictEqual(mergeCall, undefined, 'Should not merge without label');
    });

    test('skips merge when SHA mismatch (newer commits pushed)', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls') && !endpoint.includes('merge')) {
                return {
                    data: {
                        labels: [{ name: 'auto-merge' }],
                        draft: false,
                        mergeable: true,
                        mergeable_state: 'clean',
                        base: { ref: 'main' },
                        head: { ref: 'feature', sha: 'different-sha-456' }, // Different SHA
                        body: ''
                    }
                };
            }
            if (endpoint.includes('check-runs')) {
                return {
                    data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] }
                };
            }
            return { data: {} };
        });

        const payload = createMockCheckRunPayload({ headSha: 'abc123sha' }); // Check run for old SHA
        await handleCheckRunEvent(payload, 'test-correlation-id');

        const mergeCall = mockOctokit.request.mock.calls.find((call: { arguments: [string] }) =>
            call.arguments[0].includes('merge')
        );
        assert.strictEqual(mergeCall, undefined, 'Should NOT merge when SHA mismatch');
    });

    test('merges when SHA matches and all checks pass', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls') && !endpoint.includes('merge') && !endpoint.includes('commits')) {
                return {
                    data: {
                        labels: [{ name: 'auto-merge' }],
                        draft: false,
                        mergeable: true,
                        mergeable_state: 'clean',
                        base: { ref: 'main' },
                        head: { ref: 'feature', sha: 'abc123sha', repo: { owner: { login: 'test-owner' } } },
                        body: ''
                    }
                };
            }
            if (endpoint.includes('check-runs')) {
                return {
                    data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] }
                };
            }
            if (endpoint.includes('merge')) {
                return { data: { merged: true, sha: 'merge123' } };
            }
            return { data: {} };
        });

        const payload = createMockCheckRunPayload({ headSha: 'abc123sha' });
        await handleCheckRunEvent(payload, 'test-correlation-id');

        const mergeCall = mockOctokit.request.mock.calls.find((call: { arguments: [string] }) =>
            call.arguments[0].includes('merge')
        );
        assert.ok(mergeCall, 'Should merge when SHA matches');
    });

    test('does not merge when the repository auto-merge policy skips the PR, and uses its merge method otherwise', async () => {
        const mockMergeablePR = async (endpoint: string) => {
            if (endpoint.includes('pulls') && !endpoint.includes('merge') && !endpoint.includes('commits')) {
                return {
                    data: {
                        labels: [{ name: 'auto-merge' }], draft: false, mergeable: true, mergeable_state: 'clean', body: '',
                        base: { ref: 'main' }, head: { ref: 'feature', sha: 'abc123sha', repo: { owner: { login: 'test-owner' } } },
                    }
                };
            }
            if (endpoint.includes('check-runs')) return { data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] } };
            if (endpoint.includes('merge')) return { data: { merged: true, sha: 'merge123' } };
            return { data: {} };
        };
        const mergeCalls = () => mockOctokit.request.mock.calls.filter((call: { arguments: [string] }) => call.arguments[0].includes('/merge'));

        resetMocks();
        mockOctokit.request.mock.mockImplementation(mockMergeablePR);
        mockEvaluatePullRequestAutoMerge.mock.mockImplementation(async () => ({
            decision: { arm: false, reason: 'skipped_protected_path' }, pullRequest: null,
        }));
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
        assert.equal(mockEvaluatePullRequestAutoMerge.mock.callCount(), 1);
        assert.equal(mergeCalls().length, 0, 'a skipped policy decision leaves the merge to a human');

        resetMocks();
        mockOctokit.request.mock.mockImplementation(mockMergeablePR);
        mockEvaluatePullRequestAutoMerge.mock.mockImplementation(async () => ({
            decision: { arm: true, reason: 'armed', method: 'rebase' }, pullRequest: { headSha: 'abc123sha' },
        }));
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
        assert.equal(mergeCalls().length, 1);
        assert.equal((mergeCalls()[0].arguments as unknown as [string, { merge_method: string }])[1].merge_method, 'rebase');

        // A policy without a method merges with the repository-supported method the arming gate would use.
        resetMocks();
        mockOctokit.request.mock.mockImplementation(mockMergeablePR);
        mockResolveDirectMergeMethod.mock.mockImplementation(async () => 'merge');
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
        assert.deepEqual(mockResolveDirectMergeMethod.mock.calls[0].arguments[0], { owner: 'test-owner', repo: 'test-repo', method: undefined });
        assert.equal(mergeCalls().length, 1);
        assert.equal((mergeCalls()[0].arguments as unknown as [string, { merge_method: string }])[1].merge_method, 'merge');
    });

    test('merges only the head the auto-merge policy evaluated', async () => {
        const mockMergeablePR = async (endpoint: string) => {
            if (endpoint.includes('pulls') && !endpoint.includes('merge') && !endpoint.includes('commits')) {
                return {
                    data: {
                        labels: [{ name: 'auto-merge' }], draft: false, mergeable: true, mergeable_state: 'clean', body: '',
                        base: { ref: 'main' }, head: { ref: 'feature', sha: 'abc123sha', repo: { owner: { login: 'test-owner' } } },
                    }
                };
            }
            if (endpoint.includes('check-runs')) return { data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] } };
            if (endpoint.includes('merge')) return { data: { merged: true, sha: 'merge123' } };
            return { data: {} };
        };
        const mergeCalls = () => mockOctokit.request.mock.calls.filter((call: { arguments: [string] }) => call.arguments[0].includes('/merge'));

        // A protected head pushed during evaluation was what the policy saw: the
        // decision does not cover the head whose checks passed, so nothing merges.
        resetMocks();
        mockOctokit.request.mock.mockImplementation(mockMergeablePR);
        mockEvaluatePullRequestAutoMerge.mock.mockImplementation(async () => ({ decision: armedDecision, pullRequest: { headSha: 'newer-head' } }));
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
        assert.equal(mergeCalls().length, 0);

        // The REST merge pins the evaluated head so GitHub refuses a replacement head.
        resetMocks();
        mockOctokit.request.mock.mockImplementation(mockMergeablePR);
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
        assert.equal(mergeCalls().length, 1);
        assert.equal((mergeCalls()[0].arguments as unknown as [string, { sha?: string }])[1].sha, 'abc123sha');
    });

    test('does not merge after one successful check while GitHub still reports required checks blocked', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls') && !endpoint.includes('merge') && !endpoint.includes('commits')) {
                return {
                    data: {
                        labels: [{ name: 'auto-merge' }],
                        draft: false,
                        mergeable: false,
                        mergeable_state: 'blocked',
                        base: { ref: 'main' },
                        head: { ref: 'feature', sha: 'abc123sha' },
                        body: ''
                    }
                };
            }
            if (endpoint.includes('check-runs')) {
                return { data: { check_runs: [{ name: 'Unrelated fast check', status: 'completed', conclusion: 'success' }] } };
            }
            return { data: {} };
        });

        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');

        const mergeCall = mockOctokit.request.mock.calls.find((call: { arguments: [string] }) =>
            call.arguments[0].includes('merge')
        );
        assert.strictEqual(mergeCall, undefined);
    });

    test('handles errors gracefully without throwing', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => {
            throw new Error('API error');
        });

        const payload = createMockCheckRunPayload({});

        // Should not throw
        await handleCheckRunEvent(payload, 'test-correlation-id');
        // Test passes if no error is thrown
    });

    test('processes multiple PRs from same check run', async () => {
        resetMocks();
        let prCallCount = 0;
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls') && !endpoint.includes('merge')) {
                prCallCount++;
                return {
                    data: {
                        labels: [{ name: 'auto-merge' }],
                        draft: false,
                        mergeable: true,
                        mergeable_state: 'clean',
                        base: { ref: 'main' },
                        head: { ref: 'feature', sha: 'abc123sha', repo: { owner: { login: 'test-owner' } } },
                        body: ''
                    }
                };
            }
            if (endpoint.includes('check-runs')) {
                return {
                    data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] }
                };
            }
            if (endpoint.includes('merge')) {
                return { data: { merged: true, sha: 'merge123' } };
            }
            return { data: {} };
        });

        const payload = createMockCheckRunPayload({
            pullRequests: [{ number: 42 }, { number: 43 }]
        });
        await handleCheckRunEvent(payload, 'test-correlation-id');

        // Should have processed both PRs
        assert.ok(prCallCount >= 2, 'Should process multiple PRs');
    });

    test('updates plan issue status after successful merge', async () => {
        resetMocks();
        mockFindPlanIssueByRepoAndPR.mock.mockImplementation(async () => ({
            id: 'plan-123',
            draft_id: 'draft-456',
            status: 'in_progress'
        }));

        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls') && !endpoint.includes('merge') && !endpoint.includes('commits')) {
                return {
                    data: {
                        labels: [{ name: 'auto-merge' }],
                        draft: false,
                        mergeable: true,
                        mergeable_state: 'clean',
                        base: { ref: 'main' },
                        head: { ref: 'feature', sha: 'abc123sha', repo: { owner: { login: 'test-owner' } } },
                        body: ''
                    }
                };
            }
            if (endpoint.includes('check-runs')) {
                return {
                    data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] }
                };
            }
            if (endpoint.includes('merge')) {
                return { data: { merged: true, sha: 'merge123' } };
            }
            return { data: {} };
        });

        const payload = createMockCheckRunPayload({ headSha: 'abc123sha' });
        await handleCheckRunEvent(payload, 'test-correlation-id');

        assert.strictEqual(mockUpdatePlanIssueByPR.mock.calls.length, 1, 'Should update plan issue');
        const updateCall = mockUpdatePlanIssueByPR.mock.calls[0] as { arguments: [string, number, { status: string }] };
        assert.strictEqual(updateCall.arguments[2].status, 'merged');
    });

    test('does not trigger next issue for epic branch without auto-merge label', async () => {
        resetMocks();
        mockFindPlanIssueByRepoAndNumber.mock.mockImplementation(async () => ({
            id: 'plan-123',
            draft_id: 'draft-456'
        }));

        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls') && !endpoint.includes('merge')) {
                return {
                    data: {
                        labels: [], // No auto-merge label
                        draft: false,
                        base: { ref: 'main' },
                        head: { ref: '800-epic-short-name-x7y', sha: 'abc123sha' }, // Epic branch
                        body: ''
                    }
                };
            }
            if (endpoint.includes('check-runs')) {
                return {
                    data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] }
                };
            }
            return { data: {} };
        });

        const payload = createMockCheckRunPayload({ headSha: 'abc123sha' });
        await handleCheckRunEvent(payload, 'test-correlation-id');

        const mergeCall = mockOctokit.request.mock.calls.find((call: { arguments: [string] }) =>
            call.arguments[0].includes('merge')
        );
        assert.strictEqual(mergeCall, undefined, 'Should not merge epic PR without label');
        assert.strictEqual(mockTriggerNextPendingIssue.mock.calls.length, 0, 'Should not trigger next issue until previous child PR is merged');
    });

    test('merges epic branch when it has auto-merge label', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls') && !endpoint.includes('merge') && !endpoint.includes('commits')) {
                return {
                    data: {
                        labels: [{ name: 'auto-merge' }],
                        draft: false,
                        mergeable: true,
                        mergeable_state: 'clean',
                        base: { ref: 'main' },
                        head: { ref: '800-epic-short-name-x7y', sha: 'abc123sha', repo: { owner: { login: 'test-owner' } } },
                        body: ''
                    }
                };
            }
            if (endpoint.includes('check-runs')) {
                return {
                    data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] }
                };
            }
            if (endpoint.includes('merge')) {
                return { data: { merged: true, sha: 'merge123' } };
            }
            return { data: {} };
        });

        const payload = createMockCheckRunPayload({ headSha: 'abc123sha' });
        await handleCheckRunEvent(payload, 'test-correlation-id');

        const mergeCall = mockOctokit.request.mock.calls.find((call: { arguments: [string] }) =>
            call.arguments[0].includes('merge')
        );
        assert.ok(mergeCall, 'Should merge epic PR with auto-merge label');
    });

    test('deletes branch after successful merge', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls') && !endpoint.includes('merge') && !endpoint.includes('commits')) {
                return {
                    data: {
                        labels: [{ name: 'auto-merge' }],
                        draft: false,
                        mergeable: true,
                        mergeable_state: 'clean',
                        base: { ref: 'main' },
                        head: { ref: 'feature', sha: 'abc123sha', repo: { full_name: 'test-owner/test-repo', owner: { login: 'test-owner' } } },
                        body: ''
                    }
                };
            }
            if (endpoint.includes('check-runs')) {
                return {
                    data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] }
                };
            }
            if (endpoint.includes('merge')) {
                return { data: { merged: true, sha: 'merge123' } };
            }
            return { data: {} };
        });

        const payload = createMockCheckRunPayload({ headSha: 'abc123sha' });
        await handleCheckRunEvent(payload, 'test-correlation-id');

        const deleteCall = mockOctokit.request.mock.calls.find((call: { arguments: [string] }) =>
            call.arguments[0].includes('DELETE') && call.arguments[0].includes('refs')
        );
        assert.ok(deleteCall, 'Should delete branch after merge');
    });

    test('does not delete branch from fork', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls') && !endpoint.includes('merge') && !endpoint.includes('commits')) {
                return {
                    data: {
                        labels: [{ name: 'auto-merge' }],
                        draft: false,
                        mergeable: true,
                        mergeable_state: 'clean',
                        base: { ref: 'main' },
                        head: {
                            ref: 'feature',
                            sha: 'abc123sha',
                            repo: { owner: { login: 'fork-owner' } } // Different owner - fork
                        },
                        body: ''
                    }
                };
            }
            if (endpoint.includes('check-runs')) {
                return {
                    data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] }
                };
            }
            if (endpoint.includes('merge')) {
                return { data: { merged: true, sha: 'merge123' } };
            }
            return { data: {} };
        });

        const payload = createMockCheckRunPayload({ headSha: 'abc123sha' });
        await handleCheckRunEvent(payload, 'test-correlation-id');

        const deleteCall = mockOctokit.request.mock.calls.find((call: { arguments: [string] }) =>
            call.arguments[0].includes('DELETE') && call.arguments[0].includes('refs')
        );
        assert.strictEqual(deleteCall, undefined, 'Should not delete branch from fork');
    });
});

// ============= shouldAutoMergePR Tests =============

describe('shouldAutoMergePR', () => {
    // Helper to create a mock PRMergeContext
    function createMockPRMergeContext(options: {
        owner?: string;
        repoName?: string;
        prNumber?: number;
        headSha?: string;
        hasLabel?: boolean;
        hasUltrafixLabel?: boolean;
        hasActiveUltrafixLoop?: boolean;
        ultrafixCompletionStatus?: 'succeeded' | 'failed' | null;
        ultrafixStateUnavailable?: boolean;
        isDraft?: boolean;
        baseBranch?: string;
        headBranch?: string;
        mergeable?: boolean | null;
        mergeableState?: string;
    }): PRMergeContext {
        const {
            owner = 'test-owner',
            repoName = 'test-repo',
            prNumber = 42,
            headSha = 'abc123sha',
            hasLabel = false,
            hasUltrafixLabel = false,
            hasActiveUltrafixLoop = false,
            ultrafixCompletionStatus = null,
            ultrafixStateUnavailable = false,
            isDraft = false,
            baseBranch = 'main',
            headBranch = 'feature-branch',
            mergeable = true,
            mergeableState = 'clean'
        } = options;

        return {
            owner,
            repoName,
            prNumber,
            headSha,
            prInfo: {
                hasLabel,
                hasUltrafixLabel,
                hasActiveUltrafixLoop,
                ultrafixCompletionStatus,
                ultrafixStateUnavailable,
                isDraft,
                baseBranch,
                headBranch,
                mergeable,
                mergeableState
            },
            log: mockLogger.withCorrelation('test-correlation')
        };
    }

    test('returns true with direct auto-merge label on regular branch', async () => {
        resetMocks();
        // No API calls needed - PR already has the label
        const ctx = createMockPRMergeContext({
            hasLabel: true,
            headBranch: 'feature-branch'
        });

        const result = await shouldAutoMergePR(ctx);
        assert.strictEqual(result, true);
    });

    test('returns false when PR is blocked by ultrafix label', async () => {
        resetMocks();
        const ctx = createMockPRMergeContext({
            hasLabel: true,
            hasActiveUltrafixLoop: true,
            headBranch: 'feature-branch'
        });

        const result = await shouldAutoMergePR(ctx);
        assert.strictEqual(result, false);
    });

    test('blocks epic auto-merge progression while ultrafix loop is active', async () => {
        resetMocks();
        const ctx = createMockPRMergeContext({
            hasLabel: false,
            hasActiveUltrafixLoop: true,
            hasUltrafixLabel: true,
            headBranch: '800-epic-short-name-x7y'
        });

        const result = await shouldAutoMergePR(ctx);
        assert.strictEqual(result, false);
        assert.strictEqual(mockTriggerNextPendingIssue.mock.calls.length, 0);
    });

    test('keeps auto-merge blocked while the ultrafix label remains without a success state', async () => {
        resetMocks();
        const ctx = createMockPRMergeContext({
            hasLabel: true,
            hasUltrafixLabel: true,
            hasActiveUltrafixLoop: false,
            headBranch: 'feature-branch'
        });

        const result = await shouldAutoMergePR(ctx);
        assert.strictEqual(result, false);
    });

    test('unavailable retained Ultrafix state cannot be bypassed after label removal', async () => {
        resetMocks();
        const ctx = createMockPRMergeContext({
            hasLabel: true, hasUltrafixLabel: false, ultrafixStateUnavailable: true, headBranch: 'feature-branch',
        });
        assert.strictEqual(await shouldAutoMergePR(ctx), false);
    });

    test('fails closed when ultrafix state is unavailable while ultrafix is still labeled', async () => {
        resetMocks();
        const ctx = createMockPRMergeContext({
            hasLabel: true,
            hasUltrafixLabel: true,
            ultrafixStateUnavailable: true,
            headBranch: 'feature-branch'
        });

        const result = await shouldAutoMergePR(ctx);
        assert.strictEqual(result, false);
    });

    test('does not use a linked issue to bypass unavailable ultrafix state', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls')) {
                return { data: { body: 'Fixes #100' } };
            }
            if (endpoint.includes('issues')) {
                return { data: { labels: [{ name: 'auto-merge' }] } };
            }
            return { data: {} };
        });

        const ctx = createMockPRMergeContext({
            hasLabel: false,
            hasUltrafixLabel: true,
            ultrafixStateUnavailable: true,
            headBranch: 'feature-branch'
        });

        const result = await shouldAutoMergePR(ctx);
        assert.strictEqual(result, false);
    });

    test('blocks auto-merge when ultrafix finished unsuccessfully', async () => {
        resetMocks();
        const ctx = createMockPRMergeContext({
            hasLabel: true,
            hasUltrafixLabel: false,
            hasActiveUltrafixLoop: false,
            ultrafixCompletionStatus: 'failed',
            headBranch: 'feature-branch'
        });

        const result = await shouldAutoMergePR(ctx);
        assert.strictEqual(result, false);
    });

    test('allows auto-merge after ultrafix completed successfully', async () => {
        resetMocks();
        const ctx = createMockPRMergeContext({
            hasLabel: true,
            hasUltrafixLabel: false,
            hasActiveUltrafixLoop: false,
            ultrafixCompletionStatus: 'succeeded',
            headBranch: 'feature-branch'
        });

        const result = await shouldAutoMergePR(ctx);
        assert.strictEqual(result, true);
    });

    test('returns true with auto-merge label on linked issue', async () => {
        resetMocks();
        // Mock linkedIssueHasAutoMergeLabel to return true
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls')) {
                return { data: { body: 'Fixes #100' } };
            }
            if (endpoint.includes('issues')) {
                return { data: { labels: [{ name: 'auto-merge' }] } };
            }
            return { data: {} };
        });

        const ctx = createMockPRMergeContext({
            hasLabel: false, // PR doesn't have label
            headBranch: 'feature-branch'
        });

        const result = await shouldAutoMergePR(ctx);
        assert.strictEqual(result, true);
    });

    test('returns false without any auto-merge label', async () => {
        resetMocks();
        // Mock linkedIssueHasAutoMergeLabel to return false
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls')) {
                return { data: { body: 'Fixes #100' } };
            }
            if (endpoint.includes('issues')) {
                return { data: { labels: [{ name: 'bug' }] } }; // No auto-merge label
            }
            return { data: {} };
        });

        const ctx = createMockPRMergeContext({
            hasLabel: false,
            headBranch: 'feature-branch'
        });

        const result = await shouldAutoMergePR(ctx);
        assert.strictEqual(result, false);
    });

    test('returns true for epic branch with auto-merge label', async () => {
        resetMocks();
        const ctx = createMockPRMergeContext({
            hasLabel: true,
            headBranch: '800-epic-short-name-x7y' // Epic branch pattern
        });

        const result = await shouldAutoMergePR(ctx);
        assert.strictEqual(result, true);
    });

    test('returns false for epic branch without auto-merge label', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls') && !endpoint.includes('merge') && !endpoint.includes('commits')) {
                return {
                    data: {
                        head: { sha: 'abc123sha' }
                    }
                };
            }
            if (endpoint.includes('check-runs')) {
                return {
                    data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] }
                };
            }
            return { data: {} };
        });

        mockFindPlanIssueByRepoAndNumber.mock.mockImplementation(async () => null);

        const ctx = createMockPRMergeContext({
            hasLabel: false,
            headBranch: '800-epic-short-name-x7y' // Epic branch pattern
        });

        const result = await shouldAutoMergePR(ctx);
        assert.strictEqual(result, false);
    });

    test('returns false when no linked issues found and PR has no label', async () => {
        resetMocks();
        // PR body without issue reference
        mockOctokit.request.mock.mockImplementation(async () => ({
            data: { body: 'This PR adds a feature without issue reference' }
        }));

        const ctx = createMockPRMergeContext({
            hasLabel: false,
            headBranch: 'feature-branch'
        });

        const result = await shouldAutoMergePR(ctx);
        assert.strictEqual(result, false);
    });

    test('epic branch without auto-merge label does not trigger next issue from checks', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls') && !endpoint.includes('merge') && !endpoint.includes('commits')) {
                return { data: { head: { sha: 'abc123sha' } } };
            }
            if (endpoint.includes('check-runs')) {
                return {
                    data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] }
                };
            }
            return { data: {} };
        });

        mockFindPlanIssueByRepoAndNumber.mock.mockImplementation(async () => ({
            id: 'plan-123',
            draft_id: 'draft-456'
        }));

        const ctx = createMockPRMergeContext({
            hasLabel: false,
            headBranch: '800-epic-short-name-x7y'
        });

        await shouldAutoMergePR(ctx);

        assert.strictEqual(mockTriggerNextPendingIssue.mock.calls.length, 0);
    });

    test('returns true when only linked issue has label (PR label false)', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('pulls')) {
                return { data: { body: 'Closes #50' } };
            }
            if (endpoint.includes('issues')) {
                return { data: { labels: [{ name: 'auto-merge' }, { name: 'enhancement' }] } };
            }
            return { data: {} };
        });

        const ctx = createMockPRMergeContext({
            hasLabel: false,
            headBranch: 'fix-bug'
        });

        const result = await shouldAutoMergePR(ctx);
        assert.strictEqual(result, true);
    });

    test('returns true when PR has label regardless of linked issue', async () => {
        resetMocks();
        // Even if linkedIssueHasAutoMergeLabel would be checked, PR label takes precedence
        // For non-epic branches with hasLabel=true, we don't even check linked issue

        const ctx = createMockPRMergeContext({
            hasLabel: true,
            headBranch: 'feature-branch'
        });

        const result = await shouldAutoMergePR(ctx);
        assert.strictEqual(result, true);

        // Verify linkedIssueHasAutoMergeLabel wasn't called (no pulls API call for body)
        // When PR has label, we skip the linked issue check
    });
});

// ============= Check intake fallbacks, check_suite, and the Ultrafix hook =============

type HookCall = [string, string, number, string];

function installHookRecorder(): HookCall[] {
    const calls: HookCall[] = [];
    setUltrafixCheckRunHook(async (owner, repo, prNumber, headSha) => {
        calls.push([owner, repo, prNumber, headSha]);
    });
    return calls;
}

function clearHook(): void {
    setUltrafixCheckRunHook(null as unknown as Parameters<typeof setUltrafixCheckRunHook>[0]);
}

/** GitHub stub: the commit maps to open PR #77, which is labelled auto-merge, clean, and green. */
function mockGreenAutoMergePR(headSha: string): void {
    mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
        if (endpoint.includes('/commits/{commit_sha}/pulls')) {
            return { data: [{ number: 77, state: 'open' }, { number: 78, state: 'closed' }] };
        }
        if (endpoint.includes('merge')) return { data: { merged: true, sha: 'merge123' } };
        if (endpoint.includes('check-runs')) {
            return { data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] } };
        }
        if (endpoint.includes('pulls')) {
            return {
                data: {
                    labels: [{ name: 'auto-merge' }],
                    draft: false,
                    mergeable: true,
                    mergeable_state: 'clean',
                    base: { ref: 'main' },
                    head: { ref: 'feature', sha: headSha, repo: { owner: { login: 'test-owner' } } },
                    body: '',
                },
            };
        }
        return { data: {} };
    });
}

function mergeCalls(): string[] {
    return mockOctokit.request.mock.calls
        .map(call => call.arguments[0] as string)
        .filter(endpoint => endpoint.startsWith('PUT') && endpoint.includes('/merge'));
}

function createMockCheckSuitePayload(options: {
    action?: string;
    conclusion?: string | null;
    headSha?: string;
    pullRequests?: Array<{ number: number }>;
}): CheckSuiteEvent {
    const { action = 'completed', conclusion = 'success', headSha = 'suite-sha', pullRequests = [] } = options;
    return {
        action,
        check_suite: {
            id: 10,
            head_sha: headSha,
            head_branch: 'feature',
            status: 'completed',
            conclusion,
            pull_requests: pullRequests.map(pr => ({ number: pr.number, id: pr.number })),
        },
        repository: { full_name: 'test-owner/test-repo' },
    } as unknown as CheckSuiteEvent;
}

describe('check intake fallbacks and Ultrafix hook', () => {
    test('handleCheckRunEvent falls back to findPRsForCommit when pull_requests is empty', async () => {
        resetMocks();
        mockGreenAutoMergePR('push-sha');
        const hookCalls = installHookRecorder();
        try {
            await handleCheckRunEvent(createMockCheckRunPayload({ pullRequests: [], headSha: 'push-sha' }), 'cid');
        } finally {
            clearHook();
        }

        const lookup = mockOctokit.request.mock.calls.find(call =>
            (call.arguments[0] as string).includes('/commits/{commit_sha}/pulls'));
        assert.ok(lookup, 'Should look up PRs for the commit');
        assert.strictEqual((lookup.arguments[1] as { commit_sha: string }).commit_sha, 'push-sha');
        assert.deepStrictEqual(hookCalls, [['test-owner', 'test-repo', 77, 'push-sha']]);
        assert.strictEqual(mergeCalls().length, 1, 'Should auto-merge the resolved PR');
    });

    test('handleCheckRunEvent uses payload PRs without a commit lookup', async () => {
        resetMocks();
        mockGreenAutoMergePR('abc123sha');
        const hookCalls = installHookRecorder();
        try {
            await handleCheckRunEvent(createMockCheckRunPayload({ pullRequests: [{ number: 42 }] }), 'cid');
        } finally {
            clearHook();
        }

        assert.ok(!mockOctokit.request.mock.calls.some(call =>
            (call.arguments[0] as string).includes('/commits/{commit_sha}/pulls')));
        assert.deepStrictEqual(hookCalls, [['test-owner', 'test-repo', 42, 'abc123sha']]);
    });

    for (const conclusion of ['success', 'neutral']) {
        test(`handleCheckSuiteEvent with ${conclusion} triggers auto-merge and the Ultrafix hook`, async () => {
            resetMocks();
            mockGreenAutoMergePR('suite-sha');
            const hookCalls = installHookRecorder();
            try {
                await handleCheckSuiteEvent(createMockCheckSuitePayload({ conclusion }), 'cid');
            } finally {
                clearHook();
            }

            assert.deepStrictEqual(hookCalls, [['test-owner', 'test-repo', 77, 'suite-sha']]);
            assert.strictEqual(mergeCalls().length, 1);
        });
    }

    test('handleCheckSuiteEvent uses PRs from the suite payload when present', async () => {
        resetMocks();
        mockGreenAutoMergePR('suite-sha');
        const hookCalls = installHookRecorder();
        try {
            await handleCheckSuiteEvent(createMockCheckSuitePayload({ pullRequests: [{ number: 5 }] }), 'cid');
        } finally {
            clearHook();
        }

        assert.ok(!mockOctokit.request.mock.calls.some(call =>
            (call.arguments[0] as string).includes('/commits/{commit_sha}/pulls')));
        assert.deepStrictEqual(hookCalls, [['test-owner', 'test-repo', 5, 'suite-sha']]);
    });

    test('handleCheckSuiteEvent ignores failed or incomplete suites', async () => {
        resetMocks();
        mockGreenAutoMergePR('suite-sha');
        const hookCalls = installHookRecorder();
        try {
            await handleCheckSuiteEvent(createMockCheckSuitePayload({ conclusion: 'failure' }), 'cid');
            await handleCheckSuiteEvent(createMockCheckSuitePayload({ action: 'requested', conclusion: null }), 'cid');
        } finally {
            clearHook();
        }

        assert.strictEqual(mockOctokit.request.mock.calls.length, 0);
        assert.deepStrictEqual(hookCalls, []);
    });

    test('handleCheckRunEvent resolves a PR whose head is the default branch', async () => {
        // e.g. an open `main` -> `release` PR: the run reports head_branch
        // `main` with an empty pull_requests array.
        resetMocks();
        mockGreenAutoMergePR('main-sha');
        const hookCalls = installHookRecorder();
        const payload = createMockCheckRunPayload({ pullRequests: [], headSha: 'main-sha' });
        (payload.check_run as unknown as { check_suite: Record<string, unknown> }).check_suite = { id: 1, head_branch: 'main' };
        (payload.repository as unknown as Record<string, unknown>).default_branch = 'main';
        try {
            await handleCheckRunEvent(payload, 'cid');
        } finally {
            clearHook();
        }

        const lookup = mockOctokit.request.mock.calls.find(call =>
            (call.arguments[0] as string).includes('/commits/{commit_sha}/pulls'));
        assert.ok(lookup, 'default-branch runs still look up PRs for the commit');
        assert.deepStrictEqual(hookCalls, [['test-owner', 'test-repo', 77, 'main-sha']]);
    });

    test('handleCheckRunEvent still looks up PRs for runs on other branches', async () => {
        resetMocks();
        mockGreenAutoMergePR('push-sha');
        const hookCalls = installHookRecorder();
        const payload = createMockCheckRunPayload({ pullRequests: [], headSha: 'push-sha' });
        (payload.check_run as unknown as { check_suite: Record<string, unknown> }).check_suite = { id: 1, head_branch: 'feature' };
        (payload.repository as unknown as Record<string, unknown>).default_branch = 'main';
        try {
            await handleCheckRunEvent(payload, 'cid');
        } finally {
            clearHook();
        }

        assert.deepStrictEqual(hookCalls, [['test-owner', 'test-repo', 77, 'push-sha']]);
    });

    test('handleCheckSuiteEvent with skipped wakes the Ultrafix hook like a passing suite', async () => {
        resetMocks();
        mockGreenAutoMergePR('suite-sha');
        const hookCalls = installHookRecorder();
        try {
            await handleCheckSuiteEvent(createMockCheckSuitePayload({ conclusion: 'skipped' }), 'cid');
        } finally {
            clearHook();
        }

        assert.deepStrictEqual(hookCalls, [['test-owner', 'test-repo', 77, 'suite-sha']]);
    });

    test('handleCheckSuiteEvent resolves a PR whose head is the default branch', async () => {
        resetMocks();
        mockGreenAutoMergePR('suite-sha');
        const hookCalls = installHookRecorder();
        const payload = createMockCheckSuitePayload({});
        (payload.check_suite as unknown as Record<string, unknown>).head_branch = 'main';
        (payload.repository as unknown as Record<string, unknown>).default_branch = 'main';
        try {
            await handleCheckSuiteEvent(payload, 'cid');
        } finally {
            clearHook();
        }

        assert.ok(mockOctokit.request.mock.calls.some(call =>
            (call.arguments[0] as string).includes('/commits/{commit_sha}/pulls')));
        assert.deepStrictEqual(hookCalls, [['test-owner', 'test-repo', 77, 'suite-sha']]);
    });

    test('triggerUltrafixCheckRunHook dispatches to the registered hook', async () => {
        const hookCalls = installHookRecorder();
        try {
            assert.strictEqual(await triggerUltrafixCheckRunHook({ owner: 'o', repo: 'r', prNumber: 3, headSha: 'sha3' }), true);
        } finally {
            clearHook();
        }
        assert.deepStrictEqual(hookCalls, [['o', 'r', 3, 'sha3']]);
    });

    test('triggerUltrafixCheckRunHook returns false without a hook and swallows hook errors', async () => {
        clearHook();
        assert.strictEqual(await triggerUltrafixCheckRunHook({ owner: 'o', repo: 'r', prNumber: 3, headSha: 'sha3' }), false);

        setUltrafixCheckRunHook(async () => { throw new Error('boom'); });
        const warn = mock.fn();
        try {
            assert.strictEqual(await triggerUltrafixCheckRunHook({ owner: 'o', repo: 'r', prNumber: 3, headSha: 'sha3' }), false);
            // The caller's correlated logger reports the failure.
            assert.strictEqual(await triggerUltrafixCheckRunHook({ owner: 'o', repo: 'r', prNumber: 3, headSha: 'sha3' }, { warn } as never), false);
        } finally {
            clearHook();
        }
        assert.strictEqual(warn.mock.callCount(), 1);
        assert.match(String(warn.mock.calls[0].arguments[1]), /Ultrafix check hook failed/);
    });
});

describe('commit to PR lookup cache', () => {
    function memoryCache() {
        const store = new Map<string, string>();
        const set = mock.fn(async (key: string, value: string, ..._options: Array<string | number>) => { store.set(key, value); return 'OK' as const; });
        return { store, set, get: async (key: string) => store.get(key) ?? null };
    }
    const lookups = () => mockOctokit.request.mock.calls.filter(call =>
        (call.arguments[0] as string).includes('/commits/{commit_sha}/pulls'));

    test('a burst of check runs for one commit costs one GitHub lookup', async () => {
        resetMocks();
        mockGreenAutoMergePR('burst-sha');
        const cache = memoryCache();

        const burst = await Promise.all([1, 2, 3].map(() =>
            findPRsForCommitCached('test-owner', 'test-repo', 'burst-sha', { cache })));
        const later = await findPRsForCommitCached('test-owner', 'test-repo', 'burst-sha', { cache });

        for (const prs of [...burst, later]) assert.deepStrictEqual(prs, [{ number: 77 }]);
        assert.strictEqual(lookups().length, 1);
        assert.deepStrictEqual(cache.set.mock.calls[0].arguments.slice(2), ['EX', COMMIT_PRS_CACHE_TTL_SECONDS]);
    });

    test('a status refresh can defer a throttled lookup it shares with a webhook handler', async () => {
        resetMocks();
        const { GitHubRateLimitError } = await import('../packages/core/src/auth/githubRateLimit.js');
        const deferral = new GitHubRateLimitError(Date.now() + 30_000);
        mockOctokit.request.mock.mockImplementation(async () => { throw deferral; });
        const cache = memoryCache();
        const foreground = findPRsForCommitCached('test-owner', 'test-repo', 'deferred-sha', { cache });
        const status = findPRsForCommitCached('test-owner', 'test-repo', 'deferred-sha', { cache, deferOnRateLimit: true });
        await assert.rejects(status, error => error === deferral);
        assert.deepEqual(await foreground, []);
        assert.equal(lookups().length, 1);
        assert.equal(cache.set.mock.callCount(), 0);

        mockGreenAutoMergePR('deferred-sha');
        assert.deepEqual(await findPRsForCommitCached('test-owner', 'test-repo', 'deferred-sha', { cache, deferOnRateLimit: true }), [{ number: 77 }]);
        assert.equal(lookups().length, 2);
    });

    test('commits and repositories are cached separately, and empty results are cached too', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({ data: [{ number: 9, state: 'closed' }] }));
        const cache = memoryCache();

        assert.deepStrictEqual(await findPRsForCommitCached('test-owner', 'test-repo', 'main-sha', { cache }), []);
        assert.deepStrictEqual(await findPRsForCommitCached('test-owner', 'test-repo', 'main-sha', { cache }), []);
        await findPRsForCommitCached('test-owner', 'other-repo', 'main-sha', { cache });
        await findPRsForCommitCached('test-owner', 'test-repo', 'next-sha', { cache });
        assert.strictEqual(lookups().length, 3);
        // A PR may be opened for the commit moments later: "none" expires sooner.
        assert.deepStrictEqual(cache.set.mock.calls[0].arguments.slice(2), ['EX', COMMIT_PRS_EMPTY_CACHE_TTL_SECONDS]);
        assert.ok(COMMIT_PRS_EMPTY_CACHE_TTL_SECONDS < COMMIT_PRS_CACHE_TTL_SECONDS);
    });

    test('repeated empty lookups for one commit are cached for longer each time, up to the positive TTL', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async () => ({ data: [] }));
        const cache = memoryCache();

        for (let i = 0; i < 4; i++) {
            cache.store.clear(); // the previous entry expired
            await findPRsForCommitCached('test-owner', 'test-repo', 'slow-push-sha', { cache });
        }
        assert.deepStrictEqual(cache.set.mock.calls.map(call => call.arguments[3]), [
            COMMIT_PRS_EMPTY_CACHE_TTL_SECONDS,
            COMMIT_PRS_EMPTY_CACHE_TTL_SECONDS * 2,
            COMMIT_PRS_EMPTY_CACHE_TTL_SECONDS * 4,
            COMMIT_PRS_CACHE_TTL_SECONDS,
        ]);

        // A PR found for the commit resets the streak.
        cache.store.clear();
        mockGreenAutoMergePR('slow-push-sha');
        await findPRsForCommitCached('test-owner', 'test-repo', 'slow-push-sha', { cache });
        cache.store.clear();
        mockOctokit.request.mock.mockImplementation(async () => ({ data: [] }));
        await findPRsForCommitCached('test-owner', 'test-repo', 'slow-push-sha', { cache });
        assert.strictEqual(cache.set.mock.calls.at(-1)!.arguments[3], COMMIT_PRS_EMPTY_CACHE_TTL_SECONDS);
    });

    test('a fork PR is found by head SHA, scanning open PRs page by page until a short page', async () => {
        resetMocks();
        const pages: Record<number, Array<{ number: number; head: { sha: string } }>> = {
            1: Array.from({ length: 100 }, (_, i) => ({ number: i + 1, head: { sha: `sha-${i + 1}` } })),
            2: [{ number: 101, head: { sha: 'other' } }, { number: 102, head: { sha: 'fork-head' } }],
        };
        mockOctokit.request.mock.mockImplementation(async (endpoint: string, params?: Record<string, unknown>) => {
            if (endpoint.includes('/commits/{commit_sha}/pulls')) return { data: [] };
            if (endpoint === 'GET /repos/{owner}/{repo}/pulls') {
                assert.deepStrictEqual(
                    { state: params?.state, per_page: params?.per_page, owner: params?.owner, repo: params?.repo },
                    { state: 'open', per_page: 100, owner: 'test-owner', repo: 'test-repo' },
                );
                return { data: pages[Number(params?.page)] ?? [] };
            }
            throw new Error(`Unexpected GitHub request: ${endpoint}`);
        });
        const cache = memoryCache();

        const prs = await findPRsForCommitCached('test-owner', 'test-repo', 'fork-head', { cache });

        assert.deepStrictEqual(prs, [{ number: 102 }]);
        const listPages = mockOctokit.request.mock.calls
            .filter(call => call.arguments[0] === 'GET /repos/{owner}/{repo}/pulls')
            .map(call => (call.arguments[1] as { page: number }).page);
        assert.deepStrictEqual(listPages, [1, 2]);
        // A found PR is cached like one listed for the commit itself.
        assert.deepStrictEqual(cache.set.mock.calls[0].arguments.slice(2), ['EX', COMMIT_PRS_CACHE_TTL_SECONDS]);
    });

    test('the open PR scan for a commit is bounded', async () => {
        resetMocks();
        const fullPage = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, head: { sha: `sha-${i + 1}` } }));
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('/commits/{commit_sha}/pulls')) return { data: [] };
            if (endpoint === 'GET /repos/{owner}/{repo}/pulls') return { data: fullPage };
            throw new Error(`Unexpected GitHub request: ${endpoint}`);
        });
        const cache = memoryCache();

        assert.deepStrictEqual(await findPRsForCommitCached('test-owner', 'test-repo', 'missing', { cache }), []);
        const listCalls = mockOctokit.request.mock.calls.filter(call => call.arguments[0] === 'GET /repos/{owner}/{repo}/pulls');
        assert.strictEqual(listCalls.length, OPEN_PRS_HEAD_LOOKUP_MAX_PAGES);
    });

    test('a failed lookup is not cached', async () => {
        resetMocks();
        const cache = memoryCache();
        mockOctokit.request.mock.mockImplementation(async () => { throw new Error('502'); });
        assert.deepStrictEqual(await findPRsForCommitCached('test-owner', 'test-repo', 'flaky-sha', { cache }), []);
        assert.strictEqual(cache.store.size, 0);

        mockGreenAutoMergePR('flaky-sha');
        assert.deepStrictEqual(await findPRsForCommitCached('test-owner', 'test-repo', 'flaky-sha', { cache }), [{ number: 77 }]);
    });

    test('an unavailable cache falls back to the plain lookup', async () => {
        resetMocks();
        mockGreenAutoMergePR('no-cache-sha');
        const broken = {
            get: async () => { throw new Error('redis down'); },
            set: async () => { throw new Error('redis down'); },
        };
        assert.deepStrictEqual(await findPRsForCommitCached('test-owner', 'test-repo', 'no-cache-sha', { cache: broken }), [{ number: 77 }]);
    });
});

// ============= auto_merge.require_up_to_date =============

describe('auto_merge.require_up_to_date', () => {
    const upToDateDecision = { arm: true, reason: 'armed', upToDate: { maxBranchUpdatesPerHour: 3 } };
    /** An auto-merge PR whose checks passed; `behindBy` is how far its head is behind `main`. */
    function mockBehindPR(options: {
        behindBy: number; mergeableState?: string; checks?: string; prNumber?: number; baseRepoId?: number; nativeArmed?: boolean; onMerge?: () => void;
    }) {
        const { behindBy, mergeableState = 'behind', checks = 'success' } = options;
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint === 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch') return { data: { message: 'Updating pull request branch.' } };
            if (endpoint === 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge') {
                options.onMerge?.();
                return { data: { merged: true, sha: 'merge123' } };
            }
            if (endpoint === 'GET /repos/{owner}/{repo}/compare/{basehead}') return { data: { behind_by: behindBy, base_commit: { sha: 'base-tip' } } };
            if (endpoint === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') {
                return { data: {
                    state: 'open', labels: [{ name: 'auto-merge' }], draft: false, mergeable: true, mergeable_state: mergeableState, body: '',
                    number: options.prNumber ?? 42,
                    base: { ref: 'main', repo: { id: options.baseRepoId ?? 377, html_url: 'https://github.com/test-owner/test-repo' } },
                    head: { ref: 'feature', sha: 'abc123sha', repo: { id: 377, html_url: 'https://github.com/other/fork', owner: { login: 'test-owner' } } },
                    ...(options.nativeArmed ? { auto_merge: { enabled_by: { login: 'propr-dev[bot]' } } } : {}),
                } };
            }
            if (endpoint.includes('check-runs')) {
                return { data: { check_runs: [{ name: 'CI', status: checks === 'pending' ? 'in_progress' : 'completed', conclusion: checks === 'pending' ? null : checks }] } };
            }
            return { data: {} };
        });
    }
    const calls = (route: string) => mockOctokit.request.mock.calls.filter((call: { arguments: unknown[] }) => call.arguments[0] === route);
    const updateCalls = () => calls('PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch');
    const mergeCalls = () => calls('PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge');
    const recordedReasons = () => mockRecordAutoMergeDecisionEvent.mock.calls.map(call => [call.arguments[0].decision.reason, call.arguments[0].action]);
    function useUpToDatePolicy(options: { nativeArmed?: boolean } = {}): void {
        mockRedisGet.mock.mockImplementation((async (key: string) => redisValues.get(key) ?? null) as never);
        mockRedisDel.mock.mockImplementation(async (key?: string) => (redisValues.delete(key ?? '') ? 1 : 0));
        mockEvaluatePullRequestAutoMerge.mock.mockImplementation(async input => ({
            decision: upToDateDecision as PolicyDecision,
            pullRequest: { headSha: await getCurrentPRHead(input.owner, input.repo, input.prNumber), baseRef: 'main',
                ...(options.nativeArmed ? { autoMergeArmed: true } : {}) } as { headSha: string | null } | null,
        }));
    }
    const MERGE_OWNERSHIP_KEY = 'auto-merge:up-to-date:merging:test-owner/test-repo';

    test('option off: a behind PR is skipped as before, without a branch update', async () => {
        resetMocks();
        mockBehindPR({ behindBy: 2 });
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
        assert.equal(updateCalls().length, 0);
        assert.equal(mergeCalls().length, 0);
        assert.equal(calls('GET /repos/{owner}/{repo}/compare/{basehead}').length, 0, 'the base is not compared without the option');
        assert.equal(mockRecordAutoMergeDecisionEvent.mock.callCount(), 0);
    });

    test('option off: a clean PR still merges without comparing the base', async () => {
        resetMocks();
        mockBehindPR({ behindBy: 2, mergeableState: 'clean' });
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
        assert.equal(mergeCalls().length, 1);
        assert.equal(calls('GET /repos/{owner}/{repo}/compare/{basehead}').length, 0);
    });

    test('a behind PR that passes every other gate is updated with its expected head instead of merged', async () => {
        for (const mergeableState of ['behind', 'clean']) {
            resetMocks();
            useUpToDatePolicy();
            mockBehindPR({ behindBy: 2, mergeableState });
            await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
            assert.equal(mergeCalls().length, 0, `${mergeableState}: the behind head is never merged`);
            assert.equal(updateCalls().length, 1, mergeableState);
            assert.equal((updateCalls()[0].arguments[1] as { expected_head_sha?: string }).expected_head_sha, 'abc123sha');
            assert.deepEqual(recordedReasons(), [['updated_branch', 'branch_updated']]);

            // A second green check for the same head does not update again or merge.
            await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
            assert.equal(updateCalls().length, 1);
            assert.equal(mergeCalls().length, 0);
        }
    });

    for (const [manualRecovery, early, failDuringReview] of [[false, false, false], [true, false, false], [false, true, false],
        [true, true, false], [false, true, true]] as const) test(
        failDuringReview ? 'early update refuses same-head completion becoming failed during review check'
            : `${manualRecovery ? 'later manual recovery' : 'bound Ultrafix success'} ${early ? 'early' : 'green'} update preserves genuine proof and merges only after fresh CI`, async () => {
        resetMocks();
        useUpToDatePolicy();
        if (early) mockEvaluateEarlyBranchUpdate.mock.mockImplementation(async input => ({
            decision: { ...upToDateDecision, upToDate: { ...upToDateDecision.upToDate, updateBeforeCi: true } } as PolicyDecision,
            pullRequest: { headSha: await getCurrentPRHead(input.owner, input.repo, input.prNumber), baseRef: 'main', autoMergeArmed: false },
        }));
        cleanDispatchWitnesses.clear();
        const h1 = 'reviewed-head', h2 = 'clean-updated-head', base = 'base-tip', tree = 'verified-tree';
        const originalBound = manualRecovery ? 'old-bound-head' : h1;
        const markerKey = `clean-branch-update:tree:test-owner/test-repo#42:${h1}`;
        redisValues.set('ultrafix:state:test-owner:test-repo:42', JSON.stringify({ active: false, workEpoch: 0, completionStatus: 'succeeded',
            completedHeadSha: originalBound, completedAt: '2026-12-01T00:01:00Z' }));
        let scoreReads = 0;
        mockLoadPullRequestScoreHistory.mock.mockImplementation(async () => {
            if (++scoreReads === 2 && failDuringReview) {
                redisValues.set('ultrafix:state:test-owner:test-repo:42', JSON.stringify({ active: false, workEpoch: 0,
                    completionStatus: 'failed', completedAt: '2026-12-01T00:03:00Z' }));
            }
            return [{ task_id: 'bound-review', head_sha: originalBound, source: 'ultrafix', score: 9,
            goal: 8, goal_reached: 1, blocker_count: 0, created_at: '2026-12-01T00:00:00Z' },
            ...(manualRecovery ? [{ task_id: 'later-manual', head_sha: h1, source: 'review', score: 9, goal: null,
                goal_reached: null, blocker_count: 0, created_at: '2026-12-01T00:02:00Z' }] : [])] as never;
        });
        let current = h1;
        let ci = early ? 'pending' : 'success';
        const graphClient = mockOctokit as typeof mockOctokit & { graphql?: (query: string, params: Record<string, unknown>) => Promise<unknown> };
        graphClient.graphql = async (query, params) => {
            assert.match(query, /potentialMergeCommit/);
            assert.deepEqual(params, { owner: 'test-owner', repo: 'test-repo', number: 42 });
            return { repository: { nameWithOwner: 'test-owner/test-repo', pullRequest: { state: 'OPEN', isDraft: false,
                mergeable: 'MERGEABLE', headRefOid: h1, baseRefOid: base, baseRefName: 'main', headRepository: { nameWithOwner: 'test-owner/test-repo' },
                potentialMergeCommit: { tree: { oid: tree }, parents: { nodes: [{ oid: base }, { oid: h1 }] } } } } };
        };
        mockOctokit.request.mock.mockImplementation(async (endpoint: string, params: Record<string, unknown> = {}) => {
            if (endpoint === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') return { data: { number: 42, state: 'open', labels: [{ name: 'auto-merge' }], draft: false,
                mergeable: true, mergeable_state: current === h1 ? 'behind' : 'clean', body: '', base: { ref: 'main', sha: base, repo: { id: 377, html_url: 'https://github.com/test-owner/test-repo' } },
                head: { ref: 'feature', sha: current, repo: { id: 377, owner: { login: 'test-owner' }, html_url: 'https://github.com/test-owner/test-repo' } } } };
            if (endpoint === 'GET /repos/{owner}/{repo}/compare/{basehead}') return { data: { behind_by: current === h1 ? 1 : 0, base_commit: { sha: base } } };
            if (endpoint === 'GET /repos/{owner}/{repo}/commits/{ref}') {
                if (manualRecovery && params.ref === h1) return { data: { sha: h1, committer: { login: 'user' }, parents: [{ sha: originalBound }] } };
                assert.equal(params.ref, h2);
                return { data: { sha: h2, committer: { login: 'web-flow' }, parents: [{ sha: h1 }, { sha: base }], commit: { verification: { verified: true }, tree: { sha: tree } } } };
            }
            if (endpoint === 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch') {
                const marker = JSON.parse(redisValues.get(markerKey)!);
                assert.deepEqual({ base: marker.base, tree: marker.tree }, { base, tree });
                assert.equal(cleanDispatchWitnesses.get(marker.attemptId)?.parent, h1, 'durable witness is present before actual PUT');
                assert.match(marker.attemptId, /^bound-clean:/);
                if (early) {
                    const intent = JSON.parse(redisValues.get('auto-merge:up-to-date:marker:test-owner/test-repo#42')!);
                    assert.equal(intent.fromHead, h1);
                    assert.ok(redisSortedSets.get('auto-merge:up-to-date:deferred')?.has('test-owner/test-repo#42'));
                }
                assert.equal(params.expected_head_sha, h1);
                current = h2; ci = 'pending';
                return { data: { message: 'Updating pull request branch.' } };
            }
            if (endpoint === 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge') return { data: { merged: true, sha: 'merge123' } };
            if (endpoint.includes('check-runs')) return { data: { check_runs: [{ name: 'CI', status: ci === 'pending' ? 'in_progress' : 'completed', conclusion: ci === 'pending' ? null : 'success' }] } };
            return { data: {} };
        });
        try {
            await handleCheckRunEvent(createMockCheckRunPayload({ headSha: h1 }), 'bound-h1');
            if (failDuringReview) {
                assert.ok(scoreReads >= 2, 'the completion changed during the early review admission');
                assert.equal(updateCalls().length, 0); assert.equal(mergeCalls().length, 0);
                assert.equal(cleanDispatchWitnesses.size, 0);
                assert.equal(redisValues.has('auto-merge:up-to-date:marker:test-owner/test-repo#42'), false);
                return;
            }
            assert.equal(updateCalls().length, 1);
            assert.equal(mergeCalls().length, 0);
            assert.equal(current, h2);
            await handleCheckRunEvent(createMockCheckRunPayload({ headSha: h2 }), 'bound-h2-pending');
            assert.equal(mergeCalls().length, 0, 'old head CI never authorizes the updated head');
            ci = 'success';
            await handleCheckRunEvent(createMockCheckRunPayload({ headSha: h2 }), 'bound-h2-green');
            assert.equal(mergeCalls().length, 1);
            assert.equal((mergeCalls()[0].arguments[1] as { sha?: string }).sha, h2);
        } finally {
            delete graphClient.graphql;
            cleanDispatchWitnesses.clear();
        }
    });

    for (const mode of ['queued', 'disabled', 'unknown', 'wrong-head'] as const) {
        test(`bound check-run conflict fallback uses only a verified exact trial: ${mode}`, async () => {
            resetMocks();
            useUpToDatePolicy();
            mockBehindPR({ behindBy: 1 });
            cleanDispatchWitnesses.clear();
            const head = 'abc123sha';
            redisValues.set('ultrafix:state:test-owner:test-repo:42', JSON.stringify({ active: false, workEpoch: 0,
                completionStatus: 'succeeded', completedHeadSha: head, completedAt: '2026-12-01T00:01:00Z' }));
            mockLoadPullRequestScoreHistory.mock.mockImplementation(async () => [{ task_id: 'bound-review', head_sha: head, source: 'ultrafix',
                score: 9, goal: 8, goal_reached: 1, blocker_count: 0, created_at: '2026-12-01T00:00:00Z' }] as never);
            const graphClient = mockOctokit as typeof mockOctokit & { graphql?: (query: string, params: Record<string, unknown>) => Promise<unknown> };
            graphClient.graphql = async () => ({ repository: { nameWithOwner: 'test-owner/test-repo', pullRequest: {
                state: 'OPEN', isDraft: false, mergeable: mode === 'unknown' ? 'UNKNOWN' : 'CONFLICTING',
                headRefOid: mode === 'wrong-head' ? 'other-head' : head, baseRefOid: 'base-tip', baseRefName: 'main',
                headRepository: { nameWithOwner: 'test-owner/test-repo' }, potentialMergeCommit: null,
            } } });
            mockPolledConflictResolver.mock.resetCalls();
            let queued = false;
            mockPolledConflictResolver.mock.mockImplementation(async () => {
                if (mode === 'disabled') return { outcome: 'skipped', reason: 'auto_resolve_disabled' };
                const result = queued ? { outcome: 'skipped', reason: 'already_queued' } : { outcome: 'queued', reason: 'queued' };
                queued = true;
                return result;
            });
            try {
                for (let i = 0; i < 2; i++) await handleCheckRunEvent(createMockCheckRunPayload({ headSha: head }), `bound-conflict-${i}`);
                assert.equal(updateCalls().length, 0);
                assert.equal(mergeCalls().length, 0);
                assert.equal(cleanDispatchWitnesses.size, 0);
                const confirmed = mode === 'queued' || mode === 'disabled';
                assert.equal(mockPolledConflictResolver.mock.callCount(), confirmed ? 2 : 0);
                assert.deepEqual(recordedReasons(), [[confirmed ? 'waiting_branch_update_conflict' : 'waiting_base_comparison_unavailable', 'waiting']]);
                assert.equal(calls('POST /repos/{owner}/{repo}/issues/{issue_number}/comments').length, mode === 'disabled' ? 1 : 0);
            } finally {
                delete graphClient.graphql;
                mockPolledConflictResolver.mock.mockImplementation(async () => ({ outcome: 'skipped', reason: 'auto_resolve_disabled' }));
            }
        });
    }

    test('only the owner requests a behind-branch update for a PR with a verified origin', async t => {
        await setupPrOriginReceipt(t);
        const run = async (local: string, prNumber = 42, baseRepoId = 377) => {
            resetMocks();
            useUpToDatePolicy();
            process.env.PROPR_INSTANCE_ID = local;
            mockBehindPR({ behindBy: 2, prNumber, baseRepoId });
            await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'origin-check');
            return updateCalls().length;
        };
        assert.equal(await run('instance-a'), 0, 'foreign PR must not receive an update request');
        assert.equal(mergeCalls().length, 0);
        assert.equal(calls('POST /repos/{owner}/{repo}/issues/{issue_number}/comments').length, 0);
        assert.deepEqual(recordedReasons(), []);
        assert.equal([...redisValues.keys()].some(k => k.startsWith('auto-merge:up-to-date:')), false);
        assert.equal([...redisSortedSets.values()].some(set => set.size > 0), false);
        assert.equal(await run('instance-b'), 1, 'owner still updates');
        assert.equal(await run('instance-a', 42, 378), 1, 'receipt for the head, not the base, is irrelevant');
        assert.equal(await run('instance-a', 43), 1, 'mismatched PR identity is inconclusive');

        // The narrow update guard is not a new veto on merging an already-current head.
        resetMocks();
        useUpToDatePolicy();
        mockBehindPR({ behindBy: 0, mergeableState: 'clean' });
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'current-head');
        assert.equal(mergeCalls().length, 1);
        assert.equal(updateCalls().length, 0);
    });

    test('an up-to-date head merges while holding the repository merge ownership', async () => {
        resetMocks();
        useUpToDatePolicy();
        const ownershipAtMerge: Array<string | undefined> = [];
        mockBehindPR({ behindBy: 0, mergeableState: 'clean', onMerge: () => ownershipAtMerge.push(redisValues.get(MERGE_OWNERSHIP_KEY)) });
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
        assert.equal(updateCalls().length, 0);
        assert.equal(mergeCalls().length, 1);
        assert.equal((mergeCalls()[0].arguments[1] as { sha?: string }).sha, 'abc123sha');
        assert.match(ownershipAtMerge[0] ?? '', /^42:/, 'the comparison-through-merge is owned by this PR');
        assert.equal(redisValues.has(MERGE_OWNERSHIP_KEY), false, 'released after the merge attempt');
    });

    test('an attempt that lost the merge ownership while resolving the merge method does not merge', async () => {
        resetMocks();
        useUpToDatePolicy();
        mockBehindPR({ behindBy: 0, mergeableState: 'clean' });
        // The ownership expires while awaiting the merge method, and PR 41 takes it over and merges.
        mockResolveDirectMergeMethod.mock.mockImplementation(async () => {
            redisValues.set(MERGE_OWNERSHIP_KEY, '41:other-token');
            return 'squash';
        });
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
        assert.equal(mergeCalls().length, 0, 'the stale comparison does not merge');
        assert.equal(redisValues.get(MERGE_OWNERSHIP_KEY), '41:other-token', 'the other holder keeps its ownership');
        assert.deepEqual(recordedReasons(), [['waiting_branch_update_serialized', 'waiting']]);
        assert.ok(redisSortedSets.get('auto-merge:up-to-date:deferred')?.has('test-owner/test-repo#42'), 'retried by the sweep');
    });

    test('a current head waits while another PR in the repository owns the comparison-through-merge', async () => {
        resetMocks();
        useUpToDatePolicy();
        redisValues.set(MERGE_OWNERSHIP_KEY, '41:other-token');
        mockBehindPR({ behindBy: 0, mergeableState: 'clean' });
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
        assert.equal(calls('GET /repos/{owner}/{repo}/compare/{basehead}').length, 0);
        assert.equal(mergeCalls().length, 0);
        assert.deepEqual(recordedReasons(), [['waiting_branch_update_serialized', 'waiting']]);
        assert.equal(redisValues.get(MERGE_OWNERSHIP_KEY), '41:other-token');
        assert.ok(redisSortedSets.get('auto-merge:up-to-date:deferred')?.has('test-owner/test-repo#42'), 'retried by the sweep without another check event');
    });

    test('a natively armed PR has its native auto-merge withdrawn on the guarded merge path', async () => {
        resetMocks();
        useUpToDatePolicy({ nativeArmed: true });
        mockBehindPR({ behindBy: 2, mergeableState: 'clean' });
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
        assert.equal(mockWithdrawNativeAutoMergeForUpToDate.mock.callCount(), 1);
        assert.equal(mockWithdrawNativeAutoMergeForUpToDate.mock.calls[0].arguments[0].opportunity, 'check_merge');
        assert.equal(updateCalls().length, 1);
        assert.equal(mergeCalls().length, 0);

        // Without the option nothing is withdrawn.
        resetMocks();
        mockBehindPR({ behindBy: 0, mergeableState: 'clean' });
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
        assert.equal(mockWithdrawNativeAutoMergeForUpToDate.mock.callCount(), 0);
    });

    test('a native request is withdrawn before gates that only hold back ProPR\'s own merge', async () => {
        // Pending CI and a non-clean mergeable state each return before the policy evaluation; GitHub's armed request would still merge the behind head later.
        const holdBacks: Array<[string, () => void]> = [
            ['pending CI', () => mockBehindPR({ behindBy: 2, checks: 'pending', nativeArmed: true })],
            ['not mergeable', () => mockBehindPR({ behindBy: 2, mergeableState: 'blocked', nativeArmed: true })],
        ];
        for (const [label, arrange] of holdBacks) {
            resetMocks();
            useUpToDatePolicy({ nativeArmed: true });
            arrange();
            await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
            assert.equal(mockWithdrawNativeAutoMergeForUpToDate.mock.callCount(), 1, `${label}: ProPR's native request is withdrawn`);
            assert.equal(updateCalls().length, 0, `${label}: the branch is not updated past the gate`);
            assert.equal(mergeCalls().length, 0, label);
        }

        // Without the option, or without an armed request, nothing is withdrawn.
        resetMocks();
        mockBehindPR({ behindBy: 2, checks: 'pending', nativeArmed: true });
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
        resetMocks();
        useUpToDatePolicy();
        mockBehindPR({ behindBy: 2, checks: 'pending' });
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
        assert.equal(mockWithdrawNativeAutoMergeIfUpToDateRequired.mock.callCount(), 0, 'no evaluation when GitHub reports no armed request');
        assert.equal(mockWithdrawNativeAutoMergeForUpToDate.mock.callCount(), 0);
    });

    test('a head GitHub still reports as behind does not merge even when the comparison says it is current', async () => {
        resetMocks();
        useUpToDatePolicy();
        mockBehindPR({ behindBy: 0, mergeableState: 'behind' });
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
        assert.equal(updateCalls().length, 0);
        assert.equal(mergeCalls().length, 0);
    });

    test('the updated head records that it waits for CI instead of merging', async () => {
        resetMocks();
        useUpToDatePolicy();
        redisValues.set('auto-merge:up-to-date:marker:test-owner/test-repo#42', JSON.stringify({ fromHead: 'old-head', baseSha: 'base-tip', requestedAt: Date.now() }));
        mockBehindPR({ behindBy: 0, mergeableState: 'clean', checks: 'pending' });
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
        assert.equal(mergeCalls().length, 0);
        assert.deepEqual(recordedReasons(), [['waiting_for_ci_updated_head', 'waiting']]);
    });
});

// Daemon entry points import the core package; route them to the same core sources and mock GitHub.
let sweepModule: Promise<typeof import('../src/daemon/autoMergeSweep.js')> | null = null;
const loadSweep = () => sweepModule ??= (async () => {
    const retry = await import('../packages/core/src/webhook/autoMergeUpToDateRetry.js');
    await mock.module('@propr/core', {
        namedExports: {
            db: () => { throw new Error('the sweep test injects its plan candidates'); },
            generateCorrelationId: () => 'sweep-correlation-id',
            logger: mockLogger,
            PlanIssueStatus: { MERGED: 'merged', CLOSED: 'closed' },
            reevaluatePRAutoMerge,
            loadDeferredUpToDateCandidates: retry.loadDeferredUpToDateCandidates,
            settleDeferredUpToDateCandidate: retry.settleDeferredUpToDateCandidate,
        },
    });
    return import('../src/daemon/autoMergeSweep.js');
})();

function useUpToDatePolicy(): void {
    mockRedisGet.mock.mockImplementation((async (key: string) => redisValues.get(key) ?? null) as never);
    mockRedisDel.mock.mockImplementation(async (key?: string) => (redisValues.delete(key ?? '') ? 1 : 0));
    mockEvaluatePullRequestAutoMerge.mock.mockImplementation(async input => ({
        decision: { arm: true, reason: 'armed', upToDate: { maxBranchUpdatesPerHour: 3 } } as PolicyDecision,
        pullRequest: { headSha: await getCurrentPRHead(input.owner, input.repo, input.prNumber), baseRef: 'main' } as { headSha: string | null } | null,
    }));
}

describe('auto_merge.require_up_to_date sweep retries', () => {
    const DEFERRED_KEY = 'auto-merge:up-to-date:deferred';
    const MERGE_OWNERSHIP_KEY = 'auto-merge:up-to-date:merging:test-owner/test-repo';
    const mergeCalls = () => mockOctokit.request.mock.calls.filter((call: { arguments: unknown[] }) => call.arguments[0] === 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge');
    /** An auto-merge PR (not a plan PR) whose head is current with `main`. */
    function mockCurrentPR(options: { ciUnavailable?: boolean; mergeable?: boolean | null; mergeableState?: string; title?: string } = {}) {
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint === 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge') return { data: { merged: true, sha: 'merge123' } };
            if (endpoint === 'GET /repos/{owner}/{repo}/compare/{basehead}') return { data: { behind_by: 0, base_commit: { sha: 'base-tip' } } };
            if (endpoint === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') {
                return { data: {
                    state: 'open', labels: [{ name: 'auto-merge' }], draft: false, body: '', ...(options.title ? { title: options.title } : {}),
                    mergeable: options.mergeable === undefined ? true : options.mergeable, mergeable_state: options.mergeableState ?? 'clean',
                    base: { ref: 'main' }, head: { ref: 'feature', sha: 'abc123sha', label: 'test-owner:feature', repo: { owner: { login: 'test-owner' } } },
                } };
            }
            // Both CI endpoints failing makes CI readiness `unavailable`.
            if (options.ciUnavailable && (endpoint.includes('check-runs') || endpoint.endsWith('/status'))) throw new Error('GitHub 502');
            if (endpoint.includes('check-runs')) return { data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] } };
            return { data: {} };
        });
    }
    /** The production sweep over the Redis retry set; PR 42 is not a plan PR. */
    async function sweep(): Promise<void> {
        const { sweepAutoMergeCandidates } = await loadSweep();
        await sweepAutoMergeCandidates(async () => []);
    }
    const deferred = () => redisSortedSets.get(DEFERRED_KEY)?.has('test-owner/test-repo#42') ?? false;

    const transientGates: Array<[string, Parameters<typeof mockCurrentPR>[0]]> = [
        ['CI unavailable', { ciUnavailable: true }],
        ['mergeability not computed yet', { mergeable: null, mergeableState: 'unknown' }],
    ];
    for (const [label, firstSweep] of transientGates) {
        test(`a deferred non-plan PR whose first sweep finds ${label} merges on the next sweep without another webhook`, async () => {
            resetMocks();
            useUpToDatePolicy();
            // A green check finds another PR owning the merge: PR 42 is deferred.
            redisValues.set(MERGE_OWNERSHIP_KEY, '41:other-token');
            mockCurrentPR();
            await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
            assert.equal(mergeCalls().length, 0);
            assert.ok(deferred(), 'deferred for the sweep');
            redisValues.delete(MERGE_OWNERSHIP_KEY);

            mockCurrentPR(firstSweep);
            await sweep();
            assert.equal(mergeCalls().length, 0, `${label}: nothing merges`);
            assert.ok(deferred(), `${label}: the inconclusive evaluation keeps the retry entry`);

            // The gate recovers; the head is unchanged, so no check event arrives.
            mockCurrentPR();
            await sweep();
            assert.equal(mergeCalls().length, 1, 'the next sweep merges the PR');
            assert.equal(deferred(), false, 'the merged PR leaves the retry set');
        });
    }

    test('ProPR\'s own merge passes a commit title without the title status slot', async () => {
        resetMocks();
        useUpToDatePolicy();
        mockCurrentPR({ title: '✅❽ [12 by Claude Opus 5.5] Add retries' });
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
        assert.equal(mergeCalls().length, 1);
        const params = mergeCalls()[0].arguments[1] as Record<string, unknown>;
        assert.equal(params.commit_title, '[12 by Claude Opus 5.5] Add retries (#42)');
    });

    test('a closed PR resolves the evaluation; a failed check and an unreadable PR do not', async () => {
        resetMocks();
        useUpToDatePolicy();
        const openPR = { state: 'open', labels: [{ name: 'auto-merge' }], draft: false, mergeable: true, mergeable_state: 'clean', body: '',
            base: { ref: 'main' }, head: { ref: 'feature', sha: 'abc123sha' } };
        const failingChecks = (endpoint: string) => {
            if (endpoint === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') return { data: openPR };
            if (endpoint.includes('check-runs')) return { data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'failure' }] } };
            return { data: {} };
        };
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => failingChecks(endpoint));
        assert.equal(await reevaluatePRAutoMerge('test-owner', 'test-repo', 42, { correlationId: 'c' }), 'inconclusive',
            'a failed check keeps the retry: the green event of a re-run or new head may meet a transient refusal');

        // The head lookup succeeds, then the auto-merge info read fails.
        let prReads = 0;
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint === 'GET /repos/{owner}/{repo}/pulls/{pull_number}' && ++prReads > 1) throw new Error('GitHub 502');
            return failingChecks(endpoint);
        });
        assert.equal(await reevaluatePRAutoMerge('test-owner', 'test-repo', 42, { correlationId: 'c' }), 'inconclusive', 'an unreadable PR is not settled');

        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => (endpoint === 'GET /repos/{owner}/{repo}/pulls/{pull_number}'
            ? { data: { ...openPR, state: 'closed' } } : { data: {} }));
        redisSortedSets.set(DEFERRED_KEY, new Map([['test-owner/test-repo#42', Date.now()]]));
        await sweep();
        assert.equal(deferred(), false, 'a closed PR leaves the retry set');
    });

    test('a non-plan PR updated by ProPR stays retried through running CI and merges after a green event met unknown mergeability', async () => {
        resetMocks();
        useUpToDatePolicy();
        // The PR's state on GitHub, advanced step by step below.
        const pr = { head: 'old-head', checks: 'success' as 'success' | 'pending', mergeable: true as boolean | null, mergeableState: 'behind' };
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint === 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch') {
                pr.head = 'updated-head';
                return { data: { message: 'Updating pull request branch.' } };
            }
            if (endpoint === 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge') return { data: { merged: true, sha: 'merge123' } };
            if (endpoint === 'GET /repos/{owner}/{repo}/compare/{basehead}') {
                return { data: { behind_by: pr.head === 'old-head' ? 2 : 0, base_commit: { sha: 'base-tip' } } };
            }
            if (endpoint === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') {
                return { data: {
                    state: 'open', labels: [{ name: 'auto-merge' }], draft: false, body: '', mergeable: pr.mergeable, mergeable_state: pr.mergeableState,
                    base: { ref: 'main' }, head: { ref: 'feature', sha: pr.head, repo: { owner: { login: 'test-owner' } } },
                } };
            }
            if (endpoint.includes('check-runs')) {
                return { data: { check_runs: [{ name: 'CI', status: pr.checks === 'pending' ? 'in_progress' : 'completed', conclusion: pr.checks === 'pending' ? null : 'success' }] } };
            }
            return { data: {} };
        });

        // 1. A green check on the behind head: ProPR updates the branch and defers the PR.
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'old-head' }), 'test-correlation-id');
        assert.equal(pr.head, 'updated-head', 'the branch was updated');
        assert.equal(mergeCalls().length, 0);
        assert.ok(deferred(), 'deferred for the sweep');

        // 2. A sweep while CI runs on the updated head keeps the retry entry.
        Object.assign(pr, { checks: 'pending', mergeable: true, mergeableState: 'clean' });
        await sweep();
        assert.equal(mergeCalls().length, 0);
        assert.ok(deferred(), 'running checks do not settle the retry');

        // 3. The final green check arrives while GitHub has not computed mergeability yet.
        Object.assign(pr, { checks: 'success', mergeable: null, mergeableState: 'unknown' });
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'updated-head' }), 'test-correlation-id');
        assert.equal(mergeCalls().length, 0);
        assert.ok(deferred(), 'still retried: no further event will arrive');

        // 4. Mergeability resolves without another event; the sweep merges the updated head.
        Object.assign(pr, { mergeable: true, mergeableState: 'clean' });
        await sweep();
        assert.equal(mergeCalls().length, 1, 'the recovery sweep merges the PR');
        assert.equal((mergeCalls()[0].arguments[1] as { sha?: string }).sha, 'updated-head');
        assert.equal(deferred(), false, 'the merged PR leaves the retry set');
    });

    test('a non-plan PR updated by ProPR stays retried after its CI fails and merges once a green re-run met unknown mergeability', async () => {
        resetMocks();
        useUpToDatePolicy();
        const TURN_KEY = 'auto-merge:up-to-date:turn:test-owner/test-repo';
        // The PR's state on GitHub, advanced step by step below.
        const pr = { head: 'old-head', checks: 'success' as 'success' | 'failure', mergeable: true as boolean | null, mergeableState: 'behind' };
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint === 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch') {
                pr.head = 'updated-head';
                return { data: { message: 'Updating pull request branch.' } };
            }
            if (endpoint === 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge') return { data: { merged: true, sha: 'merge123' } };
            if (endpoint === 'GET /repos/{owner}/{repo}/compare/{basehead}') {
                return { data: { behind_by: pr.head === 'old-head' ? 2 : 0, base_commit: { sha: 'base-tip' } } };
            }
            if (endpoint === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') {
                return { data: {
                    state: 'open', labels: [{ name: 'auto-merge' }], draft: false, body: '', mergeable: pr.mergeable, mergeable_state: pr.mergeableState,
                    base: { ref: 'main' }, head: { ref: 'feature', sha: pr.head, repo: { owner: { login: 'test-owner' } } },
                } };
            }
            if (endpoint.includes('check-runs')) return { data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: pr.checks }] } };
            return { data: {} };
        });

        // 1. A green check on the behind head: ProPR updates the branch and defers the PR.
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'old-head' }), 'test-correlation-id');
        assert.equal(pr.head, 'updated-head', 'the branch was updated');
        assert.ok(deferred(), 'deferred for the sweep');
        assert.equal(redisValues.get(TURN_KEY), '42', 'the PR holds the update turn');

        // 2. CI fails on the updated head. Sweeps keep the retry entry; the failure only ends the update turn.
        Object.assign(pr, { checks: 'failure', mergeable: true, mergeableState: 'clean' });
        await sweep();
        await sweep();
        assert.equal(mergeCalls().length, 0);
        assert.ok(deferred(), 'a failed check does not settle the retry');
        assert.equal(redisValues.has(TURN_KEY), false, 'the failed head gives up the update turn for the next PR');

        // 3. The failed check is re-run on the same head; its green event arrives before GitHub recomputed mergeability.
        Object.assign(pr, { checks: 'success', mergeable: null, mergeableState: 'unknown' });
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'updated-head' }), 'test-correlation-id');
        assert.equal(mergeCalls().length, 0);
        assert.ok(deferred(), 'still retried: no further event will arrive');

        // 4. Mergeability resolves without another event; the sweep merges the updated head.
        Object.assign(pr, { mergeable: true, mergeableState: 'clean' });
        await sweep();
        assert.equal(mergeCalls().length, 1, 'the recovery sweep merges the PR');
        assert.equal((mergeCalls()[0].arguments[1] as { sha?: string }).sha, 'updated-head');
        assert.equal(deferred(), false, 'the merged PR leaves the retry set');
    });

    // Each state waits on a change that may re-drive no merge: a review produces no check event, and the
    // green event of a new head (conflicts) or of a re-run (a failing non-required check) may meet unknown mergeability.
    const mergeabilityRefusals: Array<[string, Parameters<typeof mockCurrentPR>[0], boolean]> = [
        ['blocked (an approval dismissed by the update)', { mergeable: true, mergeableState: 'blocked' }, false],
        ['dirty (conflicts with the base)', { mergeable: false, mergeableState: 'dirty' }, true],
        ['unstable (a non-required check failed)', { mergeable: true, mergeableState: 'unstable' }, true],
    ];
    for (const [label, refusal, greenEvent] of mergeabilityRefusals) {
        test(`a deferred non-plan PR GitHub reports as ${label} stays retried and merges once mergeable`, async () => {
            resetMocks();
            useUpToDatePolicy();
            redisSortedSets.set(DEFERRED_KEY, new Map([['test-owner/test-repo#42', Date.now()]]));
            mockCurrentPR(refusal);
            await sweep();
            assert.equal(mergeCalls().length, 0);
            assert.ok(deferred(), `${label}: the refusal does not settle the retry`);

            if (greenEvent) {
                mockCurrentPR({ mergeable: null, mergeableState: 'unknown' });
                await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');
                assert.equal(mergeCalls().length, 0);
                assert.ok(deferred(), `${label}: the green event met unknown mergeability`);
            }

            mockCurrentPR();
            await sweep();
            assert.equal(mergeCalls().length, 1, `${label}: the recovery sweep merges the PR`);
            assert.equal(deferred(), false, 'the merged PR leaves the retry set');
        });
    }

    test('a PR labelled only through its linked issue is inconclusive while the issue cannot be read', async () => {
        resetMocks();
        useUpToDatePolicy();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') {
                return { data: { state: 'open', labels: [], draft: false, mergeable: true, mergeable_state: 'clean', body: 'Fixes #100',
                    base: { ref: 'main' }, head: { ref: 'feature', sha: 'abc123sha' } } };
            }
            if (endpoint === 'GET /repos/{owner}/{repo}/issues/{issue_number}') throw new Error('GitHub 502');
            return { data: {} };
        });
        assert.equal(await reevaluatePRAutoMerge('test-owner', 'test-repo', 42, { correlationId: 'c' }), 'inconclusive');
        assert.equal(mergeCalls().length, 0, 'still never merges');
    });
});

// ============= ProPR's own `ProPR review` status is never CI =============

describe('ProPR review status self-ignore', () => {
    const own = { name: 'ProPR review', status: 'completed', conclusion: 'failure' };

    /** Like mockGreenAutoMergePR, with the given head check runs, statuses and mergeable state. */
    function mockAutoMergePR(headSha: string, checkRuns: unknown[], options: { mergeableState?: string; statuses?: unknown[] } = {}): void {
        const statuses = options.statuses ?? [];
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('/commits/{commit_sha}/pulls')) return { data: [{ number: 77, state: 'open' }] };
            if (endpoint.includes('merge')) return { data: { merged: true, sha: 'merge123' } };
            if (endpoint.includes('check-runs')) return { data: { check_runs: checkRuns } };
            if (endpoint.endsWith('/status')) {
                const failing = statuses.some(status => (status as { state: string }).state === 'failure');
                return { data: { state: statuses.length ? (failing ? 'failure' : 'success') : 'pending', total_count: statuses.length, statuses } };
            }
            if (endpoint.includes('pulls')) {
                return {
                    data: {
                        labels: [{ name: 'auto-merge' }], draft: false, mergeable: true,
                        mergeable_state: options.mergeableState ?? 'clean', base: { ref: 'main' },
                        head: { ref: 'feature', sha: headSha, repo: { owner: { login: 'test-owner' } } }, body: '',
                    },
                };
            }
            return { data: {} };
        });
    }

    test('a failing ProPR review check run starts no follow-up, wake-up or merge', async () => {
        resetMocks();
        const hookCalls = installHookRecorder();
        try {
            await handleCheckRunEvent(createMockCheckRunPayload({ conclusion: 'failure', checkRunName: 'ProPR review' }), 'cid');
            await handleCheckRunEvent(createMockCheckRunPayload({ conclusion: 'success', checkRunName: 'ProPR review' }), 'cid');
        } finally {
            clearHook();
        }
        assert.strictEqual(mockOctokit.request.mock.calls.length, 0);
        assert.deepStrictEqual(hookCalls, []);
    });

    test('a ProPR review commit status starts no follow-up and no wake-up', async () => {
        resetMocks();
        const hookCalls = installHookRecorder();
        try {
            for (const state of ['failure', 'success']) {
                await handleStatusEvent({ sha: 'abc', state, context: 'ProPR review', repository: { full_name: 'test-owner/test-repo' } }, 'cid');
            }
        } finally {
            clearHook();
        }
        assert.strictEqual(mockOctokit.request.mock.calls.length, 0);
        assert.deepStrictEqual(hookCalls, []);
    });

    test('CI readiness and Ultrafix readiness ignore a failing or pending ProPR review status', async () => {
        resetMocks();
        mockCheckSignals([{ name: 'build', status: 'completed', conclusion: 'success' }, own], [{ context: 'ProPR review', state: 'failure' }]);
        const readiness = await getCiMergeReadiness('owner', 'repo', 'sha', { prNumber: 7, loadNonBlockingChecks: async () => [], observations: { get: async () => null, set: async () => 'OK', del: async () => 0 } as never });
        assert.deepStrictEqual(readiness, { ready: true, reason: 'checks_passing', proprReviewNotPassing: true });

        const status = await getCheckRunsStatus('owner', 'repo', 'sha');
        assert.strictEqual(status.allPassing, true);
        assert.deepStrictEqual(status.blockingFailed, []);
        assert.strictEqual(await areAllChecksPassing('owner', 'repo', 'sha', async () => []), true);

        mockCheckSignals([{ name: 'build', status: 'completed', conclusion: 'success' }, { name: 'ProPR review', status: 'in_progress', conclusion: null }]);
        assert.strictEqual((await getCheckRunsStatus('owner', 'repo', 'sha')).anyPending, false);

        // A real failure next to it still holds the merge.
        mockCheckSignals([{ name: 'build', status: 'completed', conclusion: 'failure' }, own]);
        assert.strictEqual((await getCheckRunsStatus('owner', 'repo', 'sha')).anyFailed, true);
    });

    test('a head whose only signal is the ProPR review status counts as having no CI', async () => {
        resetMocks();
        mockCheckSignals([own]);
        assert.strictEqual(await areAllChecksPassing('owner', 'repo', 'sha', async () => []), false, 'no CI signal is not passing CI');
        const readiness = await getCiMergeReadiness('owner', 'repo', 'sha', { prNumber: 7, loadNonBlockingChecks: async () => [], observations: { get: async () => null, set: async () => 'OK', del: async () => 0 } as never });
        assert.strictEqual(readiness.reason, 'waiting_for_ci');
    });

    test('auto-merge merges an unstable PR when only the ProPR review status is failing', async () => {
        resetMocks();
        mockAutoMergePR('abc123sha', [{ name: 'CI', status: 'completed', conclusion: 'success' }, own], { mergeableState: 'unstable' });
        await handleCheckRunEvent(createMockCheckRunPayload({ pullRequests: [{ number: 77 }] }), 'cid');
        assert.strictEqual(mergeCalls().length, 1);
    });

    test('auto-merge still refuses an unstable PR without a failing ProPR review status', async () => {
        resetMocks();
        mockAutoMergePR('abc123sha', [{ name: 'CI', status: 'completed', conclusion: 'success' }], { mergeableState: 'unstable' });
        await handleCheckRunEvent(createMockCheckRunPayload({ pullRequests: [{ number: 77 }] }), 'cid');
        assert.strictEqual(mergeCalls().length, 0);
    });
});

describe('auto-merge decision journal on the direct merge path (issue #4105)', () => {
    const STATE_KEY = 'ultrafix:state:test-owner:test-repo:42';
    const EPOCH_KEY = 'ultrafix:automatic-work-epoch:test-owner:test-repo:42';

    /** An open PR with green CI whose linked issue #4071 carries `auto-merge` (the #4103 setup). */
    function mockLinkedIssueAutoMergePR(): void {
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint === 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge') return { data: { merged: true, sha: 'merge123' } };
            if (endpoint === 'GET /repos/{owner}/{repo}/issues/{issue_number}') return { data: { labels: [{ name: 'auto-merge' }] } };
            if (endpoint.includes('check-runs')) return { data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] } };
            if (endpoint.includes('pulls')) {
                return { data: {
                    state: 'open', labels: [], draft: false, mergeable: true, mergeable_state: 'clean', body: 'Fixes #4071',
                    base: { ref: 'main' }, head: { ref: '4071-feature', sha: 'abc123sha', repo: { owner: { login: 'test-owner' } } },
                } };
            }
            return { data: {} };
        });
    }
    const mergeCalls = () => mockOctokit.request.mock.calls.filter((call: { arguments: unknown[] }) => call.arguments[0] === 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge');
    const recorded = () => mockRecordAutoMergeDecisionEvent.mock.calls.map(call => {
        const input = call.arguments[0] as { prNumber: number; action?: string; decision: { reason: string; arm: boolean }; headSha?: string; opportunity?: string; oncePerHead?: boolean };
        return { reason: input.decision.reason, arm: input.decision.arm, action: input.action, headSha: input.headSha, opportunity: input.opportunity, oncePerHead: input.oncePerHead };
    });

    test('#4103: a failed loop hidden by a manual /review epoch is refused with ultrafix_failed, and the refusal is journaled', async () => {
        resetMocks();
        mockLinkedIssueAutoMergePR();
        // The loop failed at epoch 1; the manual /review raised the epoch to 2.
        mockRedisGet.mock.mockImplementation((async (key: string) => {
            if (key === STATE_KEY) return JSON.stringify({ active: false, workEpoch: 1, completionStatus: 'failed', completedAt: '2026-12-07T06:46:59.000Z' });
            if (key === EPOCH_KEY) return '2';
            return null;
        }) as never);

        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');

        assert.equal(mergeCalls().length, 0, 'the PR is not merged');
        assert.deepEqual(recorded(), [{
            reason: 'ultrafix_failed', arm: false, action: 'refused', headSha: 'abc123sha', opportunity: 'check_merge', oncePerHead: true,
        }]);
    });

    test('a merge by auto-merge is journaled with its reason', async () => {
        resetMocks();
        mockLinkedIssueAutoMergePR();

        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');

        assert.equal(mergeCalls().length, 1);
        assert.deepEqual(recorded(), [{
            reason: 'armed', arm: true, action: 'merged', headSha: 'abc123sha', opportunity: 'check_merge', oncePerHead: true,
        }]);
    });

    test('a policy refusal is journaled with the policy reason', async () => {
        resetMocks();
        mockLinkedIssueAutoMergePR();
        mockEvaluatePullRequestAutoMerge.mock.mockImplementation(async input => ({
            decision: { arm: false, reason: 'skipped_protected_path' } as PolicyDecision,
            pullRequest: { headSha: await getCurrentPRHead(input.owner, input.repo, input.prNumber) } as { headSha: string | null } | null,
        }));

        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');

        assert.equal(mergeCalls().length, 0);
        assert.deepEqual(recorded(), [{
            reason: 'skipped_protected_path', arm: false, action: undefined, headSha: 'abc123sha', opportunity: 'check_merge', oncePerHead: true,
        }]);
    });

    test('a PR that never requested auto-merge records no decision', async () => {
        resetMocks();
        mockOctokit.request.mock.mockImplementation(async (endpoint: string) => {
            if (endpoint === 'GET /repos/{owner}/{repo}/issues/{issue_number}') return { data: { labels: [] } };
            if (endpoint.includes('check-runs')) return { data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] } };
            if (endpoint.includes('pulls')) {
                return { data: {
                    state: 'open', labels: [], draft: false, mergeable: true, mergeable_state: 'clean', body: 'Fixes #4071',
                    base: { ref: 'main' }, head: { ref: '4071-feature', sha: 'abc123sha', repo: { owner: { login: 'test-owner' } } },
                } };
            }
            return { data: {} };
        });

        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'abc123sha' }), 'test-correlation-id');

        assert.equal(mergeCalls().length, 0);
        assert.equal(mockRecordAutoMergeDecisionEvent.mock.callCount(), 0);
    });
});


describe('polling an ordinary auto-merge PR without a check webhook or native arm', () => {
    const originRepository = { id: 377, html_url: 'https://github.com/test-owner/test-repo' };
    function arrange(onBranchUpdate?: () => void) {
        resetMocks();
        const live = { state: 'open', draft: false, number: 42, labels: [{ name: 'auto-merge' }], auto_merge: null as object | null,
            mergeable: true as boolean | null, mergeable_state: 'clean', base: { ref: 'main', sha: 'base-tip', repo: originRepository },
            head: { ref: 'feature', sha: 'current-head', repo: { owner: { login: 'test-owner' } } }, body: '' };
        mockEvaluatePullRequestAutoMerge.mock.mockImplementation(async input => ({
            decision: armedDecision, pullRequest: { headSha: await getCurrentPRHead(input.owner, input.repo, input.prNumber), baseRef: live.base.ref },
        }));
        let ci = 'in_progress';
        let outcome = 'success';
        let behindBy = 0;
        mockOctokit.request.mock.mockImplementation(async (route: string, args: Record<string, unknown>) => {
            if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') return { data: { ...live } };
            if (route.includes('/compare/')) return { data: { behind_by: behindBy, base_commit: { sha: 'base-tip' } } };
            if (route.includes('/update-branch')) { onBranchUpdate?.(); return { data: {} }; }
            if (route.includes('check-runs')) {
                if (ci === 'unavailable') throw new Error('synthetic CI unavailable');
                return { data: { check_runs: ci === 'not_registered' ? [] : [{ name: 'CI', status: ci, conclusion: ci === 'completed' ? outcome : null }] } };
            }
            if (route === 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge') {
                assert.equal(args.sha, live.head.sha);
                if (live.state !== 'open') throw Object.assign(new Error('PR is closed'), { status: 405 });
                live.state = 'closed';
                return { data: { merged: true, sha: 'merge-sha' } };
            }
            return { data: {} };
        });
        return { live, green: () => { ci = 'completed'; outcome = 'success'; }, behind: (count: number) => { behindBy = count; },
            failed: () => { ci = 'completed'; outcome = 'failure'; }, unavailable: () => { ci = 'unavailable'; }, unregistered: () => { ci = 'not_registered'; } };
    }
    async function poll(foreign: boolean | (() => boolean) = false, inCooldown = () => false) {
        await loadSweep(); // Install the daemon-to-core module wiring.
        const { pollLabelledPullRequests } = await import('../src/polling/polledAutoMerge.js');
        await pollLabelledPullRequests({ paginate: async <T>() => [{ number: 42, pull_request: {} }] as T[] }, {
            owner: 'test-owner', repo: 'test-repo', correlationId: 'poll', inCooldown,
            readPrOrigins: async () => (repo, number) => {
                assert.deepEqual(repo, originRepository); assert.equal(number, 42);
                return (typeof foreign === 'function' ? foreign() : foreign) ? 'foreign' : 'unknown';
            },
        });
    }
    function optInEarly() {
        useUpToDatePolicy();
        mockEvaluateEarlyBranchUpdate.mock.mockImplementation(async input => ({
            decision: { ...armedDecision, upToDate: { maxBranchUpdatesPerHour: 3, updateBeforeCi: true } },
            pullRequest: { headSha: await getCurrentPRHead(input.owner, input.repo, input.prNumber), baseRef: 'main', autoMergeArmed: false },
        }));
    }
    const updateCalls = () => mockOctokit.request.mock.calls.filter(c => String(c.arguments[0]).includes('/update-branch'));
    const turnKey = 'auto-merge:up-to-date:turn:test-owner/test-repo';
    const ownershipKey = 'auto-merge:up-to-date:merging:test-owner/test-repo';

    test('#4596 opt-in: the pending old head updates exactly once; only fresh green CI can merge', async () => {
        const { live, green, behind } = arrange();
        optInEarly();
        live.mergeable_state = 'behind'; behind(2);
        await poll(); await poll();
        assert.equal(updateCalls().length, 1);
        assert.equal((updateCalls()[0].arguments[1] as { expected_head_sha: string }).expected_head_sha, 'current-head');
        assert.equal(mergeCalls().length, 0);
        assert.equal(redisValues.get(turnKey), '42');
        assert.equal(redisSortedSets.get('auto-merge:up-to-date:deferred')?.size ?? 0, 0, 'poll does not create an unconditional retry');
        live.head.sha = 'updated-head'; live.mergeable_state = 'blocked'; behind(0);
        await poll();
        // A base move during the updated head's CI does not cause another update yet.
        behind(1); await poll();
        assert.equal(updateCalls().length, 1); assert.equal(redisValues.get(turnKey), '42');
        assert.equal(mergeCalls().length, 0);
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'current-head' }), 'stale-green');
        assert.equal(mergeCalls().length, 0);
        behind(0); live.mergeable_state = 'clean'; green(); await poll();
        assert.equal(mergeCalls().length, 1);
        const merged = mockOctokit.request.mock.calls.find(c => c.arguments[0] === 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge');
        assert.equal((merged?.arguments[1] as { sha: string }).sha, 'updated-head');
    });

    test('#4596 check webhook with other checks still pending uses the same early update and durable retry', async () => {
        const { live, behind } = arrange(); optInEarly();
        live.mergeable_state = 'behind'; behind(2);
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'current-head' }), 'one-green-check');
        assert.equal(updateCalls().length, 1); assert.equal(mergeCalls().length, 0);
        assert.ok(redisSortedSets.get('auto-merge:up-to-date:deferred')?.has('test-owner/test-repo#42'));
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'current-head' }), 'another-green-check');
        assert.equal(updateCalls().length, 1);
    });

    test('#4596 opt-in: a PR that becomes behind during pending CI can update without waiting for green', async () => {
        const { live, behind } = arrange(); optInEarly();
        live.mergeable_state = 'blocked';
        await poll(); assert.equal(updateCalls().length, 0);
        assert.equal(redisValues.get(turnKey), undefined, 'current head does not take a turn');
        live.base.sha = 'moved-base'; behind(1); await poll();
        assert.equal(updateCalls().length, 1); assert.equal(mergeCalls().length, 0);
    });

    test('#4596 defaults off: pending behind PR still waits for old CI when require_up_to_date has no early opt-in', async () => {
        const { live, behind } = arrange(); useUpToDatePolicy();
        live.mergeable_state = 'behind'; behind(1);
        await poll(); assert.equal(updateCalls().length, 0);
        assert.equal(mockEvaluateEarlyBranchUpdate.mock.callCount(), 1);
        assert.equal(mockEvaluatePullRequestAutoMerge.mock.callCount(), 0, 'ordinary policy/diff gate still waits for CI');
    });

    for (const kind of ['failed', 'unavailable', 'active work', 'unknown work', 'review failure'] as const) {
        test(`#4596 opt-in refuses ${kind} without taking a turn`, async () => {
            const fixture = arrange(); optInEarly(); fixture.behind(2);
            if (kind === 'failed') fixture.failed();
            if (kind === 'unavailable') fixture.unavailable();
            if (kind === 'active work') earlyWork = 'active';
            if (kind === 'unknown work') earlyWork = 'unknown';
            if (kind === 'review failure') mockLoadPullRequestScoreHistory.mock.mockImplementation(async () => [{ task_id: 'review', head_sha: 'current-head', score: 1, goal: 8, goal_reached: 0, blocker_count: 1, source: 'review' }] as never);
            await poll(); assert.equal(updateCalls().length, 0); assert.equal(mergeCalls().length, 0);
            assert.equal(redisValues.get(turnKey), undefined);
        });
    }

    test('#4596 opt-in can update before old-head CI has registered', async () => {
        const fixture = arrange(); optInEarly(); fixture.behind(2); fixture.unregistered();
        await poll(); assert.equal(updateCalls().length, 1); assert.equal(mergeCalls().length, 0);
    });

    test('#4596 verified peer identity cannot update but the verified owner can', async t => {
        await setupPrOriginReceipt(t);
        const fixture = arrange(); optInEarly(); fixture.behind(2);
        process.env.PROPR_INSTANCE_ID = 'instance-a';
        await poll(); assert.equal(updateCalls().length, 0); assert.equal(redisValues.get(turnKey), undefined);
        process.env.PROPR_INSTANCE_ID = 'instance-b';
        await poll(); assert.equal(updateCalls().length, 1); assert.equal(redisValues.get(turnKey), '42');
    });

    test('#4596 competing candidate cannot update while another PR holds the update turn', async () => {
        const { live, behind } = arrange(); optInEarly();
        live.mergeable_state = 'behind'; behind(2);
        redisValues.set(turnKey, '41');
        await poll(); assert.equal(updateCalls().length, 0); assert.equal(redisValues.get(turnKey), '41');
        redisValues.delete(turnKey);
        await poll(); assert.equal(updateCalls().length, 1); assert.equal(redisValues.get(turnKey), '42');
    });

    for (const change of ['foreign', 'draft', 'native', 'ultrafix', 'epic-head', 'epic-base', 'dirty', 'unknown', 'no-label', 'retarget', 'head-change', 'base-change', 'cooldown', 'ownership-lost'] as const) {
        test(`#4596 early update rechecks ordinary admission and ownership: ${change}`, async () => {
            let cooldown = false;
            const { live, behind } = arrange(); optInEarly(); behind(2);
            let policyRead = false;
            mockEvaluateEarlyBranchUpdate.mock.mockImplementation(async () => {
                policyRead = true;
                const pullRequest = { headSha: live.head.sha, baseRef: live.base.ref, autoMergeArmed: false };
                if (change === 'retarget') live.base.ref = 'release';
                if (change === 'head-change') live.head.sha = 'changed-head';
                if (change === 'base-change') live.base.sha = 'changed-base';
                if (change === 'cooldown') cooldown = true;
                return { decision: { ...armedDecision, upToDate: { maxBranchUpdatesPerHour: 3, updateBeforeCi: true } }, pullRequest };
            });
            if (change === 'draft') live.draft = true;
            if (change === 'native') live.auto_merge = {};
            if (change === 'ultrafix') live.labels.push({ name: 'ultrafix' });
            if (change === 'epic-head') live.head.ref = '1-epic-a-b-c';
            if (change === 'epic-base') live.base.ref = '1-epic-a-b-c';
            if (change === 'dirty') { live.mergeable = false; live.mergeable_state = 'dirty'; }
            if (change === 'unknown') { live.mergeable = null; live.mergeable_state = 'unknown'; }
            if (change === 'no-label') live.labels = [];
            if (change === 'ownership-lost') {
                // A competing comparison-through-merge owner prevents a PUT.
                redisValues.set(ownershipKey, '41:other-owner');
            }
            await poll(change === 'foreign', () => cooldown);
            assert.equal(updateCalls().length, 0); assert.equal(mergeCalls().length, 0);
            if (['retarget', 'head-change', 'base-change', 'cooldown'].includes(change)) assert.equal(policyRead, true);
            if (change === 'ownership-lost') assert.equal(redisValues.get(ownershipKey), '41:other-owner');
        });
    }

    test('#4596 early update 422 head mismatch leaves turn for retry without conflict resolution', async () => {
        const { live, behind } = arrange(() => { throw Object.assign(new Error('expected head sha does not match'), { status: 422 }); });
        optInEarly(); live.mergeable_state = 'behind'; behind(2);
        mockPolledConflictResolver.mock.resetCalls();
        await poll(); assert.equal(updateCalls().length, 1);
        assert.equal(redisValues.get(turnKey), undefined); assert.equal(mockPolledConflictResolver.mock.callCount(), 0);
        assert.equal(mergeCalls().length, 0);
    });

    test('#4596 early update 422 delegates one positively dirty candidate to the existing resolver', async () => {
        const { live, behind } = arrange(() => {
            live.mergeable = false; live.mergeable_state = 'dirty';
            throw Object.assign(new Error('Merge conflict'), { status: 422 });
        });
        optInEarly(); behind(2);
        mockPolledConflictResolver.mock.resetCalls();
        mockPolledConflictResolver.mock.mockImplementation(async () => ({ outcome: 'queued', reason: 'queued' }));
        await poll(); await poll();
        assert.equal(updateCalls().length, 1); assert.equal(mockPolledConflictResolver.mock.callCount(), 1);
        assert.equal(redisValues.get(turnKey), undefined); assert.equal(mergeCalls().length, 0);
    });

    test('pending CI waits; green CI merges only the freshly read SHA; stale rediscovery adds no merge', async () => {
        const fixture = arrange();
        await poll(); assert.equal(mergeCalls().length, 0);
        fixture.green(); await poll(); await poll(); assert.equal(mergeCalls().length, 1);
    });
    test('overlapping polling and check delivery cannot finalize the same head twice', async () => {
        const { green } = arrange(); green();
        await Promise.all([poll(), handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'current-head' }), 'check')]);
        const merged = mockRecordAutoMergeDecisionEvent.mock.calls.filter(c => c.arguments[0].action === 'merged');
        assert.equal(merged.length, 1);
        assert.equal(mockFindPlanIssueByRepoAndPR.mock.callCount(), 1, 'post-merge work is only done for the accepted exact-head merge');
    });
    for (const mode of ['queued', 'disabled', 'recomputing', 'removed label', 'native arm', 'retarget', 'head moved', 'Ultrafix', 'foreign', 'cooldown'] as const) {
        test(`polling handles a rejected branch update against the live candidate: ${mode}`, async () => {
            let cooldown = false, foreign = false, updates = 0;
            const { live, green, behind } = arrange(() => {
                updates++;
                live.mergeable = mode === 'recomputing' ? null : false;
                live.mergeable_state = mode === 'recomputing' ? 'unknown' : 'dirty';
                if (mode === 'removed label') live.labels = [];
                if (mode === 'native arm') live.auto_merge = {};
                if (mode === 'retarget') live.base.ref = 'release';
                if (mode === 'head moved') live.head.sha = 'new-head';
                if (mode === 'Ultrafix') live.labels.push({ name: 'ultrafix' });
                if (mode === 'cooldown') cooldown = true;
                if (mode === 'foreign') foreign = true;
                throw Object.assign(new Error('Merge conflict'), { status: 422 });
            });
            green(); behind(1); useUpToDatePolicy();
            mockPolledConflictResolver.mock.resetCalls();
            mockPolledConflictResolver.mock.mockImplementation(async () => mode === 'disabled'
                ? { outcome: 'skipped', reason: 'auto_resolve_disabled' } : { outcome: 'queued', reason: 'queued' });
            await poll(() => foreign, () => cooldown);
            // GitHub may report clean again before the same update is rejected a second time.
            if (mode === 'disabled') { live.mergeable = true; live.mergeable_state = 'clean'; await poll(); }
            const eligible = ['queued', 'disabled', 'recomputing'].includes(mode);
            assert.equal(updates, mode === 'disabled' ? 2 : 1);
            assert.equal(mockPolledConflictResolver.mock.callCount(), eligible ? updates : 0);
            assert.deepEqual(mockRecordAutoMergeDecisionEvent.mock.calls.map(c => c.arguments[0].decision.reason),
                eligible ? ['waiting_branch_update_conflict'] : []);
            assert.equal(mockOctokit.request.mock.calls.filter(c => String(c.arguments[0]).startsWith('POST') && String(c.arguments[0]).endsWith('/comments')).length,
                Number(mode === 'disabled'));
            assert.equal(mergeCalls().length, 0);
        });
    }
    test('polling does not use policy from another base branch for the same head', async () => {
        const { live, green } = arrange(); green();
        const policyRefs: unknown[] = [];
        mockEvaluatePullRequestAutoMerge.mock.mockImplementation(async input => {
            live.base.ref = 'release';
            const request = async (route: string, args: Record<string, unknown>) => {
                if (route.includes('/contents/')) {
                    policyRefs.push(args.ref);
                    return { data: { type: 'file', encoding: 'base64', content: Buffer.from('auto_merge: { enabled: true }').toString('base64') } };
                }
                if (route.endsWith('/files')) return { data: [{ filename: 'src/app.ts' }] };
                assert.equal(route, 'GET /repos/{owner}/{repo}/pulls/{pull_number}');
                return { data: { ...live, changed_files: 1, node_id: 'node' } };
            };
            const evaluated = await realPolicyGate.evaluatePullRequestAutoMerge({ ...input, opportunity: 'check_merge' }, { octokit: { request } as never });
            assert.equal(evaluated.decision.arm, true);
            live.base.ref = 'main'; // The final read again matches discovery, not the evaluated policy.
            return evaluated as never;
        });
        await poll();
        assert.deepEqual(policyRefs, ['release']);
        assert.equal(mergeCalls().length, 0);
    });
    test('a native arm that arrives during policy evaluation is left untouched', async () => {
        const { green } = arrange(); green();
        mockEvaluatePullRequestAutoMerge.mock.mockImplementation(async () => ({ decision: armedDecision,
            pullRequest: { headSha: 'current-head', autoMergeArmed: true } }));
        await poll(); assert.equal(mergeCalls().length, 0);
        assert.equal(mockWithdrawNativeAutoMergeForUpToDate.mock.callCount(), 0);
    });
    test('polling waiting on merge ownership creates no durable retry or overwrites a legitimate webhook deferral', async () => {
        const { green } = arrange(); green(); useUpToDatePolicy();
        redisValues.set('auto-merge:up-to-date:merging:test-owner/test-repo', '41:other-token');
        const retries = () => redisSortedSets.get('auto-merge:up-to-date:deferred');
        await poll();
        assert.equal(retries()?.size ?? 0, 0);
        await handleCheckRunEvent(createMockCheckRunPayload({ headSha: 'current-head' }), 'check');
        const existing = retries()?.get('test-owner/test-repo#42');
        assert.ok(existing, 'traditional webhook deferral is unchanged');
        await poll();
        assert.equal(retries()?.get('test-owner/test-repo#42'), existing, 'poll does not alter independent retry entries');
    });
    for (const later of ['monitoring disabled', 'native auto-merge armed'] as const) {
        test(`poll-only branch update cannot enroll an unconditional sweep retry when ${later}`, async () => {
            const { live, green, behind } = arrange(); green(); behind(2); useUpToDatePolicy();
            await poll();
            const updates = () => mockOctokit.request.mock.calls.filter(c => String(c.arguments[0]).includes('/update-branch'));
            assert.equal(updates().length, 1, 'poll can perform the same guarded branch update as before');
            live.head.sha = 'updated-head'; behind(0);
            let stopped = false;
            if (later === 'monitoring disabled') stopped = true;
            else live.auto_merge = {};
            const { sweepAutoMergeCandidates } = await loadSweep();
            mockOctokit.request.mock.resetCalls();
            await sweepAutoMergeCandidates(async () => []);
            assert.equal(mockOctokit.request.mock.callCount(), 0, 'an absent poll does not permit the unconditional sweep to rediscover this candidate');
            assert.equal(redisSortedSets.get('auto-merge:up-to-date:deferred')?.size ?? 0, 0);
            await poll(false, () => stopped);
            assert.equal(mergeCalls().length, 0);
            assert.equal(mockWithdrawNativeAutoMergeForUpToDate.mock.callCount(), 0);
            assert.equal(mockWithdrawNativeAutoMergeIfUpToDateRequired.mock.callCount(), 0);
            // Once normal polling is allowed again, this PR is still retriable without a webhook.
            live.auto_merge = null; stopped = false;
            await poll(false, () => stopped);
            assert.equal(mergeCalls().length, 1);
        });
    }
    for (const change of ['native arm', 'label removed', 'Ultrafix added', 'monitoring disabled'] as const) {
        for (const behind of [false, true]) {
            test(`poll rechecks ${change} after stale policy snapshot before ${behind ? 'branch update' : 'merge'}`, async () => {
                const fixture = arrange(); fixture.green();
                let stopped = false;
                if (behind) { fixture.behind(2); useUpToDatePolicy(); }
                const before = mockEvaluatePullRequestAutoMerge.mock.calls.length;
                // The policy gate can have read a stale snapshot before paginating files.
                mockEvaluatePullRequestAutoMerge.mock.mockImplementation(async () => {
                    if (change === 'native arm') fixture.live.auto_merge = {};
                    if (change === 'label removed') fixture.live.labels = [];
                    if (change === 'Ultrafix added') fixture.live.labels.push({ name: 'ultrafix' });
                    if (change === 'monitoring disabled') stopped = true;
                    return { decision: behind ? { ...armedDecision, upToDate: { maxBranchUpdatesPerHour: 3 } } : armedDecision,
                        pullRequest: { headSha: 'current-head', baseRef: 'main', autoMergeArmed: false } };
                });
                await poll(false, () => stopped);
                assert.equal(mockEvaluatePullRequestAutoMerge.mock.calls.length, before + 1);
                assert.equal(mergeCalls().length, 0);
                assert.equal(mockOctokit.request.mock.calls.some(c => String(c.arguments[0]).includes('/update-branch')), false);
                assert.equal(mockWithdrawNativeAutoMergeForUpToDate.mock.callCount(), 0);
            });
        }
    }
    test('actual policy file pagination observes a newly armed PR, and polling does not write using the stale snapshot', async () => {
        const { live, green } = arrange(); green();
        let filesListed = 0;
        let armedRead = 0;
        // The real policy reader sees the original unarmed snapshot, then a later armed one.
        const request = async (route: string, args: Record<string, unknown> = {}) => {
            if (route.includes('/contents/')) {
                const content = 'auto_merge:\n  protected_paths: ["docs/**"]\n';
                return { data: { type: 'file', encoding: 'base64', content: Buffer.from(content).toString('base64') } };
            }
            if (route.endsWith('/files')) { filesListed++; live.auto_merge = {}; return { data: [{ filename: 'src/app.ts' }] }; }
            if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') {
                if (live.auto_merge) armedRead++;
                return { data: { ...live, changed_files: 1, node_id: 'node' } };
            }
            if (route.includes('check-runs')) return { data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] } };
            if (route.startsWith('PUT')) throw new Error(`unexpected mutation: ${route} ${args.pull_number}`);
            return { data: {} };
        };
        mockOctokit.request.mock.mockImplementation(request);
        mockEvaluatePullRequestAutoMerge.mock.mockImplementation(async input => {
            const result = await realPolicyGate.evaluatePullRequestAutoMerge({ ...input, opportunity: 'check_merge' }, { octokit: { request } as never });
            // Confirm the reproduced race actually passes policy with the older snapshot.
            assert.equal(result.decision.arm, true); assert.equal(result.pullRequest?.autoMergeArmed, false);
            return result as never;
        });
        await poll();
        assert.equal(filesListed, 1); assert.ok(armedRead >= 2, 'file pagination and final admission both saw the new arm');
        assert.equal(mergeCalls().length, 0);
        assert.equal(mockWithdrawNativeAutoMergeForUpToDate.mock.callCount(), 0);
    });
    test('a foreign origin, removed label, active native arm, newly added Ultrafix label or draft does not reach CI or policy', async () => {
        const { live, green } = arrange(); green();
        await poll(true);
        live.labels = []; await poll();
        live.labels = [{ name: 'auto-merge' }]; live.auto_merge = {}; await poll();
        live.auto_merge = null; live.labels.push({ name: 'ultrafix' }); await poll();
        live.labels.pop(); live.draft = true; await poll();
        assert.equal(mergeCalls().length, 0);
        assert.equal(mockEvaluatePullRequestAutoMerge.mock.callCount(), 0);
        assert.equal(mockWithdrawNativeAutoMergeIfUpToDateRequired.mock.callCount(), 0);
        assert.equal(mockOctokit.request.mock.calls.some(c => String(c.arguments[0]).includes('check-runs')), false);
    });
});
