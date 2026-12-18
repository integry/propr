import { test, mock, describe, beforeEach } from 'node:test';
import assert from 'node:assert';
import { sanitizeAgentReport } from '../packages/core/src/agents/agentReportSanitizer.js';
import type { MergeConflictJobData } from '../packages/core/src/queue/taskQueue.types.js';
import { DotMergePublicationRefusedError } from '../src/jobs/dotMergePublicationError.js';
import * as pushSalvageExports from '../packages/core/src/git/pushSalvage.js';

// --- Mock Setup ---
const VERIFIED_TARGET_SHA = 'a'.repeat(40);
const manualDotRoute = { label: 'llm-dot-astra', agentAlias: 'dot', agentId: 'fixture-dot-id', model: 'dot-gpt-6.3-astra' };
const VERIFY_DOT_ROUTE_FAILURE = 'The selected Dot model changed.';
let mockPullRequestLabels: string[] = [];
let mockDotAgentId = manualDotRoute.agentId;
const liveTargetBase = { ref: 'main', sha: VERIFIED_TARGET_SHA, repo: { full_name: 'test-owner/test-repo' } };
let mockPullRequestBase: typeof liveTargetBase | undefined = liveTargetBase;

function defaultOctokitRequest(route: string) {
    if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') {
        return {
            data: {
                head: mockPullRequestHead,
                base: mockPullRequestBase,
                state: 'open',
                labels: mockPullRequestLabels.map(name => ({ name })),
                title: 'Contribution',
                body: 'PR body',
                user: { login: 'contributor' },
            },
        };
    }
    return { data: { id: 100, html_url: 'https://github.com/test' } };
}

const mockOctokit = {
    request: mock.fn(async (route: string, ..._args: unknown[]) => defaultOctokitRequest(route)),
    auth: mock.fn(async () => ({ token: 'mock-github-token' })),
};

const mockStateManager = {
    createTaskStateIfAbsent: mock.fn(async () => {}),
    updateTaskState: mock.fn(async () => {}),
    getTaskState: mock.fn(async () => null),
    updateHistoryMetadata: mock.fn(async () => {}),
    getTaskKey: mock.fn(() => 'task:test'),
};

// Mock ioredis
const mockRedisStore = new Map<string, string>();
const mockRedisClient = {
    set: mock.fn(async (_key: string, _value: string, ..._args: unknown[]) => {
        mockRedisStore.set(_key, _value);
        return 'OK';
    }),
    get: mock.fn(async (key: string) => mockRedisStore.get(key) ?? null),
    del: mock.fn(async (key: string) => { mockRedisStore.delete(key); }),
    setex: mock.fn(async (key: string, _ttl: number, value: string) => { mockRedisStore.set(key, value); }),
    eval: mock.fn(async (_script: string, _count: number, key: string, token: string, ttl?: number) => {
        if (mockRedisStore.get(key) !== token) return 0;
        if (ttl === undefined) await mockRedisClient.del(key);
        return 1;
    }),
    on: mock.fn(),
    quit: mock.fn(async () => {}),
};

await mock.module('ioredis', {
    namedExports: {
        Redis: function Redis() {
            return mockRedisClient;
        }
    }
});

// Mock bullmq
const mockQueueAdd = mock.fn(async () => {});
await mock.module('bullmq', {
    namedExports: {
        Queue: function Queue() {
            return { add: mockQueueAdd, close: mock.fn(), on: mock.fn() };
        },
        Worker: function Worker() {
            return { on: mock.fn(), close: mock.fn() };
        },
        Job: class {},
        DelayedError: class DelayedError extends Error {},
        UnrecoverableError: class UnrecoverableError extends Error {},
    }
});

// Mock simple-git
await mock.module('simple-git', {
    namedExports: {
        simpleGit: mock.fn(() => ({
            raw: mock.fn(async () => ''),
            status: mock.fn(async () => ({ conflicted: [], files: [] })),
            add: mock.fn(async () => {}),
            commit: mock.fn(async () => ({ commit: 'abc123' })),
            push: mock.fn(async () => {}),
        })),
        SimpleGit: class {}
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
        default: {
            info: mock.fn(),
            warn: mock.fn(),
            error: mock.fn(),
            debug: mock.fn(),
            withCorrelation: mock.fn(() => mockLoggerInstance),
        },
    }
});

// Track merge result to control flow
let mockMergeResult: {
    outcome: 'clean' | 'conflicts' | 'failed';
    baseCommit?: string;
    conflictedFiles?: string[];
    error?: string;
} = { outcome: 'clean', baseCommit: 'base-sha-456' };
const mockMergeBaseIntoBranch = mock.fn(async () => mockMergeResult);
const mockCommitChanges = mock.fn(async () => ({ commitHash: 'abc1234567890', commitMessage: 'test commit' }));
const mockPushBranch = mock.fn(async () => ({ commitHash: 'abc1234567890', rebased: false }));
const mockAssertCommitIsAncestor = mock.fn(async () => {});
const mockStageChanges = mock.fn(async () => {});
const mockEnsureRepoCloned = mock.fn(async (_options?: Record<string, unknown>) => '/tmp/repos/test');
const mockCreateWorktreeFromExistingBranch = mock.fn(async (..._args: unknown[]) => ({ worktreePath: '/tmp/worktrees/test', branchName: 'feature-branch' }));

// The live PR head decides which repository merge work is prepared in and pushed to.
let mockPullRequestHead: {
    ref: string;
    sha: string;
    repo: { name: string; full_name: string; owner: { login: string } } | null;
} = {
    ref: 'feature-branch',
    sha: 'head-sha-123',
    repo: { name: 'test-repo', full_name: 'test-owner/test-repo', owner: { login: 'test-owner' } },
};
let mockGitRawImplementation: (args: string[]) => Promise<string> = async (args: string[]) =>
    args[0] === 'merge-base' ? args[1] : '';
const mockGitRaw = mock.fn(async (args: string[]) => mockGitRawImplementation(args));
const mockCleanupWorktree = mock.fn(async () => {});
const mockEnsureGitRepository = mock.fn(async () => {});
const mockGetRepoUrl = mock.fn(() => 'https://github.com/test-owner/test-repo.git');

// Mock agent
const mockAgentResult = {
    success: true,
    modelUsed: 'claude-sonnet-4-20250514',
    executionTimeMs: 30000,
    sessionId: 'session-123',
    conversationId: 'conv-123',
    summary: 'Resolved merge conflicts',
    rawOutput: '',
    logs: [],
    modifiedFiles: ['src/index.ts'],
    conversationLog: [],
};

const mockAgent = {
    config: { alias: 'claude', type: 'claude', enabled: true, defaultModel: 'claude-sonnet-4-20250514', dockerImage: 'test' },
    executeTask: mock.fn(async () => mockAgentResult),
};
const mockDotAgent = {
    config: { id: manualDotRoute.agentId, alias: 'dot', type: 'dot', enabled: true, defaultModel: manualDotRoute.model },
    executeTask: mock.fn(async (_options: unknown) => ({ ...mockAgentResult, modelUsed: manualDotRoute.model })),
};
let mockPreparePinnedPush: (() => void) | undefined;
const mockPinnedPush = mock.fn(async (_worktreePath: string, _expectedHead: string, _candidateHead: string) => ({ commitHash: 'abc1234567890' }));
const mockConfiguredAgent = {
    config: { alias: 'codex', type: 'codex', enabled: true, defaultModel: 'gpt-5.5', dockerImage: 'test' },
    executeTask: mock.fn(async () => ({ ...mockAgentResult, modelUsed: 'gpt-5.5' })),
};
let mockSettings: Record<string, unknown> = {};

const mockRegistry = {
    ensureInitialized: mock.fn(async () => {}),
    getDefaultAgent: mock.fn(() => mockAgent),
    getAgentByAlias: mock.fn((alias: string) => alias === 'codex' ? mockConfiguredAgent : mockAgent),
    getAllAgents: mock.fn(() => [mockAgent, mockConfiguredAgent]),
};

// Mirrors packages/core/src/git/conflictResolution.ts on top of the git mocks above;
// the real contract is covered against real repositories in
// packages/core/test/conflictResolution.test.ts.
async function fakePerformConflictResolution(options: {
    worktreePath: string;
    baseBranch: string;
    branchName: string;
    merge?: Record<string, unknown>;
    onMerged?: (context: Record<string, unknown>) => Promise<void>;
    resolveConflicts: (context: Record<string, unknown>) => Promise<unknown>;
    commitMessage: string | ((context: Record<string, unknown>) => string);
    author?: unknown;
    push: (context: Record<string, unknown>) => Promise<{ commitHash?: string } | void>;
}) {
    const merge = await mockMergeBaseIntoBranch(options.worktreePath, options.baseBranch, options.merge ?? {}) as typeof mockMergeResult;
    if (merge.outcome === 'failed') throw new Error(`Merge failed: ${merge.error}`);
    if (!merge.baseCommit) throw new Error(`Merge did not identify the fetched base commit for ${options.baseBranch}`);
    const conflictedFiles = merge.conflictedFiles ?? [];
    const context = { worktreePath: options.worktreePath, conflictedFiles, baseCommit: merge.baseCommit, previousHeadSha: 'head-sha-123' };
    await options.onMerged?.(context);
    const resolverResult = await options.resolveConflicts(context);
    await mockStageChanges('.');
    const message = typeof options.commitMessage === 'function'
        ? options.commitMessage({ conflictedFiles, wasCleanMerge: conflictedFiles.length === 0, resolverResult })
        : options.commitMessage;
    const commit = await mockCommitChanges(options.worktreePath, message, options.author) as { commitHash?: string } | null;
    await mockAssertCommitIsAncestor(options.worktreePath, merge.baseCommit);
    const headSha = commit?.commitHash ?? 'head-sha-123';
    const pushed = await options.push({ worktreePath: options.worktreePath, branchName: options.branchName, headSha });
    return {
        status: conflictedFiles.length > 0 ? 'resolved' : 'clean',
        previousHeadSha: 'head-sha-123',
        headSha: (pushed && pushed.commitHash) || headSha,
        baseCommit: merge.baseCommit,
        conflictedFiles,
        resolverResult,
    };
}

// Mock @propr/core
await mock.module('@propr/core', {
    namedExports: {
        ...pushSalvageExports,
        logger: {
            info: mock.fn(),
            warn: mock.fn(),
            error: mock.fn(),
            debug: mock.fn(),
            withCorrelation: mock.fn(() => mockLoggerInstance),
        },
        getAuthenticatedOctokit: mock.fn(async () => mockOctokit),
        withRetry: mock.fn(async (fn: () => Promise<unknown>) => fn()),
        retryConfigs: { githubApi: {} },
        getStateManager: mock.fn(() => mockStateManager),
        TaskStates: { PROCESSING: 'processing', CLAUDE_EXECUTION: 'claude_execution', COMPLETED: 'completed', FAILED: 'failed', CANCELLED: 'cancelled' },
        ensureRepoCloned: mockEnsureRepoCloned,
        createWorktreeFromExistingBranch: mockCreateWorktreeFromExistingBranch,
        getRepoUrl: mockGetRepoUrl,
        commitChanges: mockCommitChanges,
        createHooklessGit: mock.fn(() => ({ add: mockStageChanges, raw: mockGitRaw })),
        pushBranch: mockPushBranch,
        assertCommitIsAncestor: mockAssertCommitIsAncestor,
        mergeBaseIntoBranch: mockMergeBaseIntoBranch,
        performConflictResolution: fakePerformConflictResolution,
        ensureGitRepository: mockEnsureGitRepository,
        createLogFiles: mock.fn(async () => {}),
        UsageLimitError: class UsageLimitError extends Error { name = 'UsageLimitError'; },
        AgentRegistry: { getInstance: mock.fn(() => mockRegistry) },
        applyRunSummarySelection: mock.fn(async (agentResult: unknown) => agentResult),
        resolveConfiguredModel: mock.fn(async (model: string) => model),
        resolveLlmLabel: mock.fn(async (label: string) => ({ agentAlias: 'claude', model: label })),
        recordLLMMetrics: mock.fn(async () => {}),
        issueQueue: { add: mockQueueAdd },
        getDefaultModel: mock.fn(() => 'claude-sonnet-4-20250514'),
        normalizeLabelNames: (labels: Array<{ name: string }>) => labels.map(({ name }) => name),
        resolveManualDotMergeRoute: async (labels: string[]) => labels.includes(manualDotRoute.label)
            ? { route: manualDotRoute, agent: mockDotAgent } : undefined,
        revalidateManualDotMergeRoute: async (labels: string[], route: typeof manualDotRoute) => {
            if (!labels.includes('AI') || !labels.includes(route.label) || route.agentId !== mockDotAgentId) {
                throw new Error(VERIFY_DOT_ROUTE_FAILURE);
            }
            return { route, agent: mockDotAgent };
        },
        captureDotMergeSnapshot: mock.fn(() => ({ snapshotId: 'safe-snapshot' })),
        bindDotMergeCarrier: mock.fn((_path: string, snapshot: unknown) => ({ snapshot })),
        getModelName: mock.fn((model: string) => model),
        NoDefaultModelConfiguredError: class NoDefaultModelConfiguredError extends Error { name = 'NoDefaultModelConfiguredError'; },
        loadSettings: mock.fn(async () => mockSettings),
        loadSummarizationSettings: mock.fn(async () => ({ agent_alias: '' })),
        runLightweightLLMAnalysis: mock.fn(async () => 'Resolve merge conflicts'),
        db: Object.assign(mock.fn(() => ({ where: mock.fn(() => ({ update: mock.fn(async () => {}) })) })), {
            migrate: { latest: mock.fn(async () => {}) }
        }),
        cleanupWorktree: mockCleanupWorktree,
        sanitizeAgentReport,
        generateCorrelationId: mock.fn(() => 'test-correlation-id'),
        AI_COMMIT_AUTHOR: { name: 'ProPR AI', email: 'ai@propr.dev' },
    }
});

// Merge jobs are outside repository workflow policy and must never acquire slots.
await mock.module('../src/jobs/repositoryWorkflow.js', {
    namedExports: {
        runRepositoryWorkflow: async () => assert.fail('merge job entered repository workflow execution'),
        withRepositoryWorkflowAdmission: async () => assert.fail('merge job entered repository workflow admission'),
    },
});

// Mock helpers
await mock.module('../src/jobs/prCommentJobHelpers.js', {
    namedExports: {
        createSessionIdCallbackForPR: mock.fn(() => async () => {}),
        createContainerIdCallbackForPR: mock.fn(() => async () => {}),
    }
});

await mock.module('../src/jobs/prCommentJobUtils.js', {
    namedExports: {
        fetchAllComments: mock.fn(async () => []),
        toClaudeResult: mock.fn((r: unknown) => r),
        agentResultToClaudeResponse: mock.fn((r: Record<string, unknown>) => ({
            success: r.success,
            model: r.modelUsed,
            executionTime: r.executionTimeMs,
            sessionId: r.sessionId,
            conversationId: r.conversationId,
            summary: r.summary,
            error: r.error,
            finalResult: r.summary ? { type: 'result', result: r.summary } : null,
            conversationLog: r.conversationLog,
            tokenUsage: r.tokenUsage,
            logs: r.logs,
            rawOutput: r.rawOutput,
        })),
    }
});

function isMockPublicationPermissionDenied(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /write access to repository not granted|resource not accessible by integration|refusing to allow a GitHub App to create or update workflow .+ without [`'"]?workflows[`'"]? permission/i.test(message);
}

class MockPullRequestPublication {
    target: { repoOwner: string; repoName: string; branchName: string; isFork: boolean };
    status = '';

    constructor(
        private readonly _octokit: unknown,
        private readonly ref: { repoOwner: string; repoName: string; pullRequestNumber: number },
        private readonly source: { head: typeof mockPullRequestHead },
    ) {
        const [fullNameOwner, fullNameRepo] = source.head.repo?.full_name.split('/', 2) ?? [];
        this.target = {
            repoOwner: source.head.repo?.owner.login || fullNameOwner,
            repoName: source.head.repo?.name || fullNameRepo,
            branchName: source.head.ref,
            isFork: source.head.repo?.owner.login !== ref.repoOwner || source.head.repo?.name !== ref.repoName,
        };
    }

    get isOriginalSameRepository() { return !this.target.isFork; }
    get originalHeadSha() { return this.source.head.sha; }

    async pushPinnedDotMerge(worktreePath: string, expectedHead: string, candidateHead: string, beforePush?: () => Promise<void>) {
        mockPreparePinnedPush?.();
        try {
            await beforePush?.();
        } catch {
            throw new DotMergePublicationRefusedError();
        }
        return mockPinnedPush(worktreePath, expectedHead, candidateHead);
    }

    private async createWorktree(worktreeDirName: string) {
        const localRepoPath = await mockEnsureRepoCloned({
            owner: this.target.repoOwner,
            repoName: this.target.repoName,
            authToken: 'mock-github-token',
        });
        const worktreeInfo = await mockCreateWorktreeFromExistingBranch(localRepoPath, this.target.branchName, {
            worktreeDirName,
            owner: this.target.repoOwner,
            repoName: this.target.repoName,
        });
        const mergeBase = await mockGitRaw(['merge-base', this.source.head.sha, 'HEAD']);
        if (mergeBase.trim() !== this.source.head.sha.toLowerCase()) {
            await mockCleanupWorktree(localRepoPath, worktreeInfo.worktreePath, worktreeInfo.branchName);
            throw new Error(`Prepared ${this.target.repoOwner}/${this.target.repoName} branch ${this.target.branchName} does not contain the pull request head ${this.source.head.sha}`);
        }
        return { localRepoPath, worktreeInfo };
    }

    private adoptContinuation() {
        this.target = {
            repoOwner: this.ref.repoOwner,
            repoName: this.ref.repoName,
            branchName: `propr/continuation-pr-${this.ref.pullRequestNumber}`,
            isFork: false,
        };
        this.status = `Implementation destination: [continuation PR #100](https://github.com/${this.ref.repoOwner}/${this.ref.repoName}/pull/100).`;
    }

    async prepare(worktreeDirName: string, { originalDirectOnly = false } = {}) {
        if (originalDirectOnly && this.target.isFork) throw new Error('Expected original same-repository worktree');
        let prepared = await this.createWorktree(worktreeDirName);
        if (!this.target.isFork) return prepared;
        try {
            await mockGitRaw(['push', '--dry-run', '--porcelain', 'mock-fork-url', `HEAD:refs/heads/${this.target.branchName}`]);
            return prepared;
        } catch (error) {
            if (!isMockPublicationPermissionDenied(error)) throw error;
            await mockCleanupWorktree(prepared.localRepoPath, prepared.worktreeInfo.worktreePath, prepared.worktreeInfo.branchName);
            this.adoptContinuation();
            prepared = await this.createWorktree(worktreeDirName);
            return prepared;
        }
    }

    async push(worktreePath: string) {
        const push = () => mockPushBranch(worktreePath, this.target.branchName, {
            repoUrl: `https://github.com/${this.target.repoOwner}/${this.target.repoName}.git`,
            authToken: 'mock-github-token',
            rebaseOnNonFastForward: false,
        });
        try {
            return await push();
        } catch (error) {
            if (!this.target.isFork || !isMockPublicationPermissionDenied(error)) throw error;
            this.adoptContinuation();
            return push();
        }
    }
}

const ciSuspensionEvents: string[] = [];
const mockSuspendValidation = mock.fn(async (_params: unknown, _deps: unknown) => {
    ciSuspensionEvents.push('suspend');
    return { suspended: true, reason: 'suspended', cancelledRunIds: [] };
});
const mockReleaseSuspensions = mock.fn(async (_params: unknown, _deps: unknown) => {
    ciSuspensionEvents.push('release');
    return [];
});
await mock.module('../src/jobs/followupCiSuspension.js', {
    namedExports: {
        suspendObsoleteValidationForImplementation: mockSuspendValidation,
        releaseFollowupCiSuspensionsForTask: mockReleaseSuspensions,
    },
});

await mock.module('../src/jobs/prPublication.js', {
    namedExports: { PullRequestPublication: MockPullRequestPublication },
});

// The real module imports network-policy exports that the @propr/core mock above omits.
await mock.module('../src/jobs/networkEgress.js', {
    namedExports: {
        runWithNetworkPolicy: async (_options: unknown, execute: () => Promise<unknown>) => execute(),
    },
});

// The real capacity check is covered by agentCapacityDeferral.test.ts; here only the job's path.
let mockCapacityRefusal: Error | null = null;
const mockCapacityChecks: unknown[] = [];
await mock.module('../src/jobs/mergeConflictCapacity.js', {
    namedExports: {
        checkMergeConflictAgentCapacity: async (job: { data: Record<string, unknown> }, options: unknown) => {
            mockCapacityChecks.push(options);
            if (mockCapacityRefusal) {
                job.data = { ...job.data, agentCapacityDeferrals: 1, agentCapacityRetryAt: Date.now() + 10_000 };
                throw mockCapacityRefusal;
            }
            return undefined;
        },
    },
});

// Import the module under test
const { processMergeConflictJob } = await import('../src/jobs/processMergeConflictJob.js');

function createMockJob(overrides: Partial<{
    pullRequestNumber: number;
    headBranch: string;
    baseBranch: string;
    commandCommentId: number;
    headSha: string;
}> = {}) {
    return {
        id: 'test-job-123',
        name: 'processMergeConflict',
        data: {
            pullRequestNumber: overrides.pullRequestNumber ?? 42,
            repoOwner: 'test-owner',
            repoName: 'test-repo',
            headBranch: overrides.headBranch ?? 'feature-branch',
            baseBranch: overrides.baseBranch ?? 'main',
            headSha: overrides.headSha ?? 'head-sha-123',
            baseSha: 'base-sha-456',
            triggerSource: 'push' as const,
            correlationId: 'test-corr-123',
            systemGenerated: true as const,
            ...(overrides.commandCommentId === undefined ? {} : { commandCommentId: overrides.commandCommentId }),
        },
    } as never;
}

function createManualDotJob() {
    const job = createMockJob() as { data: MergeConflictJobData };
    job.data.triggerSource = 'comment';
    job.data.commandCommentId = 22;
    job.data.baseSha = VERIFIED_TARGET_SHA;
    job.data.manualDotRoute = manualDotRoute;
    mockPullRequestLabels = ['AI', manualDotRoute.label];
    mockMergeResult = { outcome: 'conflicts', baseCommit: VERIFIED_TARGET_SHA, conflictedFiles: ['src/index.ts'] };
    return job;
}

function resetAllMocks() {
    mockOctokit.request.mock.resetCalls();
    mockOctokit.auth.mock.resetCalls();
    mockPullRequestBase = liveTargetBase;
    mockPullRequestLabels = [];
    mockDotAgentId = manualDotRoute.agentId;
    mockDotAgent.executeTask.mock.resetCalls();
    mockDotAgent.executeTask.mock.mockImplementation(async () => ({ ...mockAgentResult, modelUsed: manualDotRoute.model }));
    mockPinnedPush.mock.resetCalls();
    mockPreparePinnedPush = undefined;
    mockCapacityChecks.length = 0;
    mockStateManager.createTaskStateIfAbsent.mock.resetCalls();
    mockStateManager.updateTaskState.mock.resetCalls();
    mockMergeBaseIntoBranch.mock.resetCalls();
    mockCommitChanges.mock.resetCalls();
    mockPushBranch.mock.resetCalls();
    mockPushBranch.mock.mockImplementation(async () => ({ commitHash: 'abc1234567890', rebased: false }));
    mockAssertCommitIsAncestor.mock.resetCalls();
    mockStageChanges.mock.resetCalls();
    mockAgent.executeTask.mock.resetCalls();
    mockConfiguredAgent.executeTask.mock.resetCalls();
    mockCleanupWorktree.mock.resetCalls();
    mockEnsureRepoCloned.mock.resetCalls();
    mockCreateWorktreeFromExistingBranch.mock.resetCalls();
    mockGitRaw.mock.resetCalls();
    mockGitRawImplementation = async (args: string[]) => (args[0] === 'merge-base' ? args[1] : '');
    mockPullRequestHead = {
        ref: 'feature-branch',
        sha: 'head-sha-123',
        repo: { name: 'test-repo', full_name: 'test-owner/test-repo', owner: { login: 'test-owner' } },
    };
    mockRedisStore.clear();
    mockSettings = {};
    mockSuspendValidation.mock.resetCalls();
    mockReleaseSuspensions.mock.resetCalls();
    ciSuspensionEvents.length = 0;
}

describe('processMergeConflictJob', () => {
    beforeEach(() => {
        resetAllMocks();
        // Default: clean merge
        mockMergeResult = { outcome: 'clean', baseCommit: VERIFIED_TARGET_SHA };
        mockMergeBaseIntoBranch.mock.mockImplementation(async () => mockMergeResult);
        mockStateManager.getTaskState.mock.mockImplementation(async () => null);
        mockOctokit.request.mock.mockImplementation(async (route: string) => defaultOctokitRequest(route));
    });

    test('manual Dot uses the same account for capacity, an exact conflict snapshot, execution and pinned publication', async () => {
        const job = createManualDotJob();
        const result = await processMergeConflictJob(job as never);
        assert.equal(result.status, 'complete');
        assert.equal(mockAgent.executeTask.mock.callCount(), 0, 'do not use the Claude default');
        assert.equal(mockConfiguredAgent.executeTask.mock.callCount(), 0);
        assert.deepEqual((mockCapacityChecks[0] as { manualDotRequest: unknown }).manualDotRequest, {
            agentAlias: manualDotRoute.agentAlias, model: manualDotRoute.model,
        });
        const [run] = mockDotAgent.executeTask.mock.calls[0].arguments as [{
            githubToken: string; model: string; dotMergeCarrier: { snapshot: unknown };
        }];
        assert.equal(run.githubToken, '', 'give Dot only the conflict snapshot');
        assert.equal(run.model, manualDotRoute.model);
        assert.deepEqual(run.dotMergeCarrier.snapshot, { snapshotId: 'safe-snapshot' });
        assert.equal(mockPushBranch.mock.callCount(), 0, 'no unpinned publication');
        assert.equal(mockPinnedPush.mock.calls[0].arguments[1], job.data.headSha);
    });

    test('manual Dot rejects a changed live label, head/base, or account before capacity', async () => {
        const job = createManualDotJob();
        for (const mutation of [
            () => { mockPullRequestLabels = ['AI']; },
            () => { mockPullRequestBase = { ...liveTargetBase, sha: 'b'.repeat(40) }; },
            () => { mockDotAgentId = 'replacement-account'; },
            () => { mockPullRequestHead = { ...mockPullRequestHead, sha: 'moved-head' }; },
        ]) {
            resetAllMocks();
            createManualDotJob();
            mutation();
            await assert.rejects(processMergeConflictJob(job as never), /selected Dot model changed|original open, same-repository/);
            assert.equal(mockCapacityChecks.length, 0);
            assert.equal(mockDotAgent.executeTask.mock.callCount(), 0);
            assert.equal(mockAgent.executeTask.mock.callCount(), 0);
            assert.equal(mockPinnedPush.mock.callCount(), 0);
        }
    });

    test('a queued manual command without a Dot pin refuses a newly selected Dot label instead of using the default', async () => {
        const job = createManualDotJob();
        delete job.data.manualDotRoute;
        await assert.rejects(processMergeConflictJob(job as never), /not queued with the selected Dot account/);
        assert.equal(mockAgent.executeTask.mock.callCount(), 0);
        assert.equal(mockDotAgent.executeTask.mock.callCount(), 0);
        assert.equal(mockPushBranch.mock.callCount(), 0);
        assert.equal(mockPinnedPush.mock.callCount(), 0);
    });

    test('a manual non-Dot command and an automatic Dot-labeled update still use the instance default', async () => {
        for (const triggerSource of ['comment', 'push'] as const) {
            resetAllMocks();
            const job = createMockJob() as { data: MergeConflictJobData };
            job.data.triggerSource = triggerSource;
            mockPullRequestLabels = ['AI', triggerSource === 'push' ? manualDotRoute.label : 'llm-claude-opus55'];
            const result = await processMergeConflictJob(job as never);
            assert.equal(result.status, 'complete');
            assert.equal(mockAgent.executeTask.mock.callCount(), 1);
            assert.equal(mockDotAgent.executeTask.mock.callCount(), 0);
        }
    });

    test('a deferred manual Dot job rejects a stale account on retry without reallocating capacity', async () => {
        const { DelayedError } = await import('bullmq');
        const job = Object.assign(createManualDotJob(), { token: 'lock-token', moveToDelayed: async () => {} });
        mockCapacityRefusal = Object.assign(new Error('Waiting for Dot capacity'), { name: 'AgentCapacityError', aliases: ['dot'] });
        try {
            await assert.rejects(processMergeConflictJob(job as never), DelayedError);
        } finally {
            mockCapacityRefusal = null;
        }
        assert.deepEqual(job.data.manualDotRoute, manualDotRoute);
        assert.equal(mockCapacityChecks.length, 1);
        assert.equal(mockAgent.executeTask.mock.callCount(), 0);
        assert.equal(mockDotAgent.executeTask.mock.callCount(), 0);
        mockDotAgentId = 'replacement-account';
        await assert.rejects(processMergeConflictJob(job as never), /selected Dot model changed/);
        assert.equal(mockCapacityChecks.length, 1, 'stale delivery did not take another capacity slot');
    });

    test('manual Dot rechecks the account immediately before sending the prepared snapshot', async () => {
        const job = createManualDotJob();
        mockMergeBaseIntoBranch.mock.mockImplementation(async () => {
            mockDotAgentId = 'replacement-account';
            return mockMergeResult;
        });
        await assert.rejects(processMergeConflictJob(job as never), /selected Dot model changed/);
        assert.equal(mockDotAgent.executeTask.mock.callCount(), 0);
        assert.equal(mockAgent.executeTask.mock.callCount(), 0);
        assert.equal(mockPinnedPush.mock.callCount(), 0);
    });

    test('manual Dot rechecks the selected label at the pinned pre-send guard', async () => {
        const job = createManualDotJob();
        // Simulate a relabel while publication prepares authenticated Git, after the agent returned.
        mockPreparePinnedPush = () => { mockPullRequestLabels = ['AI']; };
        await assert.rejects(processMergeConflictJob(job as never), DotMergePublicationRefusedError);
        assert.equal(mockDotAgent.executeTask.mock.callCount(), 1);
        assert.equal(mockPinnedPush.mock.callCount(), 0);
        assert.equal(mockPushBranch.mock.callCount(), 0);
    });

    test('manual Dot refuses a different fetched base before admitting a conflict snapshot', async () => {
        const job = createManualDotJob();
        mockMergeResult = { ...mockMergeResult, baseCommit: 'b'.repeat(40) };
        await assert.rejects(processMergeConflictJob(job as never), /base moved before Dot/);
        assert.equal(mockDotAgent.executeTask.mock.callCount(), 0);
        assert.equal(mockPinnedPush.mock.callCount(), 0);
    });

    test('a saturated default agent defers before the starting comment and releases the PR lock', async () => {
        const { DelayedError } = await import('bullmq');
        const job = createMockJob() as unknown as { data: Record<string, unknown>; token?: string; moveToDelayed: (until: number) => Promise<void> };
        let delayedUntil = 0;
        job.token = 'lock-token';
        job.moveToDelayed = async (until: number) => { delayedUntil = until; };
        mockCapacityRefusal = Object.assign(new Error('Waiting for agent capacity'), { name: 'AgentCapacityError', aliases: ['claude'] });
        try {
            await assert.rejects(processMergeConflictJob(job as never), DelayedError);
        } finally { mockCapacityRefusal = null; }
        assert.equal(delayedUntil, job.data.agentCapacityRetryAt, 'delayed until the persisted retry time');
        assert.equal(mockAgent.executeTask.mock.callCount(), 0);
        assert.ok(!mockOctokit.request.mock.calls.some((c: { arguments: [string] }) => c.arguments[0] === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments'), 'no starting comment');
        assert.equal(mockRedisStore.get('lock:pr:test-owner:test-repo:42'), undefined, 'the PR lock is not held while waiting');
        assert.equal(mockCapacityChecks.length > 0, true);
    });

    for (const state of ['completed', 'failed', 'cancelled']) {
        test(`merge execution stays outside workflow admission with a ${state} task record`, async () => {
            mockStateManager.getTaskState.mock.mockImplementation(async () => ({ state }) as never);
            const result = await processMergeConflictJob(createMockJob());
            assert.equal(result.status, 'complete');
            assert.equal(mockAgent.executeTask.mock.callCount(), 1);
        });
    }

    test('clean merge: commits and pushes after agent verification', async () => {
        const job = createMockJob();
        const result = await processMergeConflictJob(job);

        assert.strictEqual(result.status, 'complete');
        assert.strictEqual((result as Record<string, unknown>).mergeType, 'clean');

        // Clean merges still run through the agent path for verification and summary generation.
        assert.strictEqual(mockAgent.executeTask.mock.callCount(), 1);
        const { prompt } = mockAgent.executeTask.mock.calls[0].arguments[0] as { prompt: string };
        assert.ok(prompt.includes(`Verified pull request target commit: \`${VERIFIED_TARGET_SHA}\``));
        assert.match(prompt, /Run the repository's lint and type checks/);

        // Verify commit and push were called
        assert.strictEqual(mockCommitChanges.mock.callCount(), 1);
        assert.strictEqual(mockAssertCommitIsAncestor.mock.callCount(), 1);
        assert.strictEqual(mockAssertCommitIsAncestor.mock.calls[0].arguments[1], VERIFIED_TARGET_SHA);
        assert.strictEqual(mockPushBranch.mock.callCount(), 1);

        // Verify starting comment was posted and then updated
        const requestCalls = mockOctokit.request.mock.calls;
        assert.ok(requestCalls.length >= 2); // POST starting comment + PATCH completion
        const postCall = requestCalls.find((c: { arguments: [string, Record<string, unknown>] }) =>
            c.arguments[0] === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments'
        );
        assert.ok(postCall, 'Expected starting work comment to be posted');

        const patchCall = requestCalls.find((c: { arguments: [string, Record<string, unknown>] }) =>
            c.arguments[0] === 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}'
        );
        assert.ok(patchCall, 'Expected completion comment to be updated');
        const patchBody = patchCall.arguments[1].body as string;
        assert.ok(patchBody.includes('Auto-merged'), 'Expected clean merge message');

        // Verify state was set to COMPLETED
        const completedCalls = mockStateManager.updateTaskState.mock.calls.filter(
            (c: { arguments: [string, string] }) => c.arguments[1] === 'completed'
        );
        assert.ok(completedCalls.length >= 1, 'Expected task state to be set to COMPLETED');
    });

    for (const [scenario, target, fetched] of [
        ['a moved fetch', liveTargetBase, 'b'.repeat(40)],
        ['a different repository', { ...liveTargetBase, repo: { full_name: 'fork/test-repo' } }, VERIFIED_TARGET_SHA],
        ['a retargeted pull request', { ...liveTargetBase, ref: 'other' }, VERIFIED_TARGET_SHA],
        ['no live base evidence', undefined, VERIFIED_TARGET_SHA],
        ['a malformed live base SHA', { ...liveTargetBase, sha: 'not-a-commit' }, VERIFIED_TARGET_SHA],
    ] as const) {
        test(`does not offer executable checks with ${scenario}`, async () => {
            mockPullRequestBase = target;
            mockMergeResult = { outcome: 'clean', baseCommit: fetched };

            const result = await processMergeConflictJob(createMockJob());
            assert.strictEqual(result.status, 'complete');
            const { prompt } = mockAgent.executeTask.mock.calls[0].arguments[0] as { prompt: string };
            assert.match(prompt, /Do not execute repository lint or type-check commands/);
            assert.doesNotMatch(prompt, /Verified pull request target commit/);
        });
    }

    test('suspends obsolete PR validation once the destination is prepared, and releases it after the merge', async () => {
        mockMergeBaseIntoBranch.mock.mockImplementation(async () => { ciSuspensionEvents.push('merge'); return mockMergeResult; });
        mockRedisClient.del.mock.mockImplementation(async (key: string) => { ciSuspensionEvents.push('unlock'); mockRedisStore.delete(key); });
        try {
            const result = await processMergeConflictJob(createMockJob());

            assert.strictEqual(result.status, 'complete');
            assert.strictEqual(mockSuspendValidation.mock.callCount(), 1);
            const [params] = mockSuspendValidation.mock.calls[0].arguments as [Record<string, unknown>];
            assert.deepStrictEqual(params.ref, { repoOwner: 'test-owner', repoName: 'test-repo', pullRequestNumber: 42 });
            assert.strictEqual(params.taskId, 'test-job-123');
            assert.strictEqual(mockReleaseSuspensions.mock.callCount(), 1);
            assert.deepStrictEqual(mockReleaseSuspensions.mock.calls[0].arguments[0], { taskId: 'test-job-123' });
            // The release restores CI before the PR lock lets the next job cancel it again.
            assert.deepStrictEqual(ciSuspensionEvents, ['suspend', 'merge', 'release', 'unlock']);
        } finally {
            mockRedisClient.del.mock.mockImplementation(async (key: string) => { mockRedisStore.delete(key); });
        }
    });

    test('releases the CI suspension when the merge fails', async () => {
        mockMergeBaseIntoBranch.mock.mockImplementation(async () => { throw new Error('merge exploded'); });

        await assert.rejects(() => processMergeConflictJob(createMockJob()), /merge exploded/);

        assert.strictEqual(mockSuspendValidation.mock.callCount(), 1);
        assert.strictEqual(mockReleaseSuspensions.mock.callCount(), 1);
    });

    test('conflict merge: invokes agent and pushes resolved conflicts', async () => {
        mockMergeResult = { outcome: 'conflicts', baseCommit: VERIFIED_TARGET_SHA, conflictedFiles: ['src/index.ts', 'src/app.ts'] };
        mockMergeBaseIntoBranch.mock.mockImplementation(async () => mockMergeResult);

        const job = createMockJob();
        const result = await processMergeConflictJob(job);

        assert.strictEqual(result.status, 'complete');
        assert.strictEqual((result as Record<string, unknown>).mergeType, 'conflict_resolved');

        // Verify agent WAS called
        assert.strictEqual(mockAgent.executeTask.mock.callCount(), 1);

        // Verify the prompt includes conflict info
        const executeCall = mockAgent.executeTask.mock.calls[0];
        const executeOptions = executeCall.arguments[0] as { prompt: string; environment?: Record<string, string> };
        const prompt = executeOptions.prompt;
        assert.ok(prompt.includes('src/index.ts'), 'Prompt should include conflicted files');
        assert.ok(prompt.includes('src/app.ts'), 'Prompt should include conflicted files');
        assert.ok(prompt.includes('main'), 'Prompt should include base branch');
        assert.ok(prompt.includes(`Verified pull request target commit: \`${VERIFIED_TARGET_SHA}\``));
        assert.match(prompt, /Run the repository's lint and type checks/);

        // Verify commit and push were called
        assert.strictEqual(mockCommitChanges.mock.callCount(), 1);
        assert.strictEqual(mockPushBranch.mock.callCount(), 1);

        // Verify completion comment mentions conflicts resolved
        const patchCall = mockOctokit.request.mock.calls.find(
            (c: { arguments: [string, Record<string, unknown>] }) =>
                c.arguments[0] === 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}'
        );
        assert.ok(patchCall);
        const body = patchCall.arguments[1].body as string;
        assert.ok(body.includes('Resolved merge conflicts'));
    });

    test('does not push or report success when the fetched base is not incorporated', async () => {
        mockAssertCommitIsAncestor.mock.mockImplementationOnce(async () => {
            throw new Error('Requested base commit base-sha-456 is not incorporated into HEAD');
        });

        await assert.rejects(
            async () => processMergeConflictJob(createMockJob()),
            /base-sha-456 is not incorporated into HEAD/
        );

        assert.strictEqual(mockPushBranch.mock.callCount(), 0);
        const completedCalls = mockStateManager.updateTaskState.mock.calls.filter(
            (c: { arguments: [string, string] }) => c.arguments[1] === 'completed'
        );
        assert.strictEqual(completedCalls.length, 0);

        const successComment = mockOctokit.request.mock.calls.find(
            (c: { arguments: [string, Record<string, unknown>] }) =>
                c.arguments[0] === 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}' &&
                (c.arguments[1].body as string).includes('Auto-merged')
        );
        assert.strictEqual(successComment, undefined);
    });

    test('conflict merge: preserves title metadata in completion history', async () => {
        mockMergeResult = { outcome: 'conflicts', baseCommit: 'base-sha-456', conflictedFiles: ['src/index.ts'] };
        mockMergeBaseIntoBranch.mock.mockImplementation(async () => mockMergeResult);
        mockStateManager.getTaskState.mock.mockImplementation(async () => ({
            issueRef: {
                title: 'Merge PR #42: Resolve auth conflict',
                subtitle: 'Resolve src/index.ts conflict',
                issueNumber: 1478,
            },
            history: [{
                state: 'claude_execution',
                timestamp: '2026-05-29T00:00:00.000Z',
                reason: 'agent completed',
                metadata: {
                    sessionId: 'session-123',
                    conversationId: 'conv-123',
                    model: 'claude-sonnet-4-20250514',
                },
            }],
        }));

        await processMergeConflictJob(createMockJob());

        const completedCall = mockStateManager.updateTaskState.mock.calls.find(
            (c: { arguments: [string, string] }) => c.arguments[1] === 'completed'
        );
        assert.ok(completedCall, 'Expected completed state update');
        const metadata = completedCall.arguments[2].historyMetadata as Record<string, unknown>;
        assert.strictEqual(metadata.commandMode, 'merge');
        assert.strictEqual(metadata.title, 'Merge PR #42: Resolve auth conflict');
        assert.strictEqual(metadata.subtitle, 'Resolve src/index.ts conflict');
        assert.strictEqual(metadata.issueNumber, 1478);
        assert.strictEqual(metadata.sessionId, 'session-123');
        assert.strictEqual(metadata.conversationId, 'conv-123');
        assert.strictEqual(metadata.commitHash, 'abc1234567890');
        assert.strictEqual(
            metadata.notificationRecap,
            'Merged main into feature-branch and resolved conflicts in 1 file. Resolved merge conflicts'
        );
    });

    test('records the model from configured default agent in initial task state', async () => {
        mockSettings = { default_agent_alias: 'codex' };
        mockMergeResult = { outcome: 'conflicts', baseCommit: 'base-sha-456', conflictedFiles: ['src/index.ts'] };
        mockMergeBaseIntoBranch.mock.mockImplementation(async () => mockMergeResult);

        await processMergeConflictJob(createMockJob());

        const createCall = mockStateManager.createTaskStateIfAbsent.mock.calls[0];
        assert.strictEqual(createCall.arguments[1].modelName, 'gpt-5.5');
        assert.strictEqual(mockConfiguredAgent.executeTask.mock.callCount(), 1);
    });

    test('records the /merge command comment on the initial task state', async () => {
        await processMergeConflictJob(createMockJob({ commandCommentId: 9001 }));
        assert.strictEqual(mockStateManager.createTaskStateIfAbsent.mock.calls[0].arguments[1].commandCommentId, 9001);
    });

    test('failed merge: reports error and sets FAILED state', async () => {
        mockMergeResult = { outcome: 'failed', error: 'fatal: not a git repository' };
        mockMergeBaseIntoBranch.mock.mockImplementation(async () => mockMergeResult);

        const job = createMockJob();

        await assert.rejects(
            async () => processMergeConflictJob(job),
            (err: Error) => {
                assert.ok(err.message.includes('Merge failed'));
                return true;
            }
        );

        // Verify agent was NOT called
        assert.strictEqual(mockAgent.executeTask.mock.callCount(), 0);

        // Verify state was set to FAILED
        const failedCalls = mockStateManager.updateTaskState.mock.calls.filter(
            (c: { arguments: [string, string] }) => c.arguments[1] === 'failed'
        );
        assert.ok(failedCalls.length >= 1, 'Expected task state to be set to FAILED');

        // Verify error comment was posted
        const patchCall = mockOctokit.request.mock.calls.find(
            (c: { arguments: [string, Record<string, unknown>] }) =>
                c.arguments[0] === 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}'
        );
        assert.ok(patchCall);
        const body = patchCall.arguments[1].body as string;
        assert.ok(body.includes('Failed to resolve merge conflicts'));
        assert.ok(body.includes('not a git repository'));
    });

    function fakeCommentThread() {
        const comments: Array<{ id: number; body: string; user: { type: string; login: string } }> = [];
        let nextId = 500;
        mockOctokit.request.mock.mockImplementation(async (route: string, ...args: unknown[]) => {
            const params = (args[0] ?? {}) as { body?: string; comment_id?: number };
            if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments') return { data: comments.map(comment => ({ ...comment })) };
            if (route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments') {
                const comment = { id: nextId++, body: params.body!, user: { type: 'Bot', login: 'propr-dev[bot]' } };
                comments.push(comment);
                return { data: comment };
            }
            if (route === 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}') {
                comments.find(comment => comment.id === params.comment_id)!.body = params.body!;
                return { data: {} };
            }
            if (route === 'DELETE /repos/{owner}/{repo}/issues/comments/{comment_id}') {
                comments.splice(comments.findIndex(comment => comment.id === params.comment_id), 1);
                return { data: {} };
            }
            return defaultOctokitRequest(route);
        });
        return comments;
    }

    test('repeated identical failure on the same head updates one report', async () => {
        mockMergeResult = { outcome: 'failed', error: 'fatal: not a git repository' };
        mockMergeBaseIntoBranch.mock.mockImplementation(async () => mockMergeResult);
        const comments = fakeCommentThread();
        try {
            for (let attempt = 0; attempt < 3; attempt++) {
                await assert.rejects(processMergeConflictJob(createMockJob()), /Merge failed/);
            }
            assert.equal(comments.length, 1, 'one report remains; later attempts removed their starting comments');
            assert.match(comments[0].body, /Failed to resolve merge conflicts/);
            assert.match(comments[0].body, /Reported 3 times; last at/);
            assert.match(comments[0].body, /<!-- propr:notice kind="merge-conflict-failed" key="[0-9a-f]{16}" count="3" -->/);
        } finally {
            mockOctokit.request.mock.mockImplementation(async (route: string) => defaultOctokitRequest(route));
        }
    });

    test('failure reports group by the live head the job processed, not the queued one', async () => {
        mockMergeResult = { outcome: 'failed', error: 'fatal: not a git repository' };
        mockMergeBaseIntoBranch.mock.mockImplementation(async () => mockMergeResult);
        const comments = fakeCommentThread();
        try {
            // Queued for an older head; the PR has since moved to head-sha-123, which is what gets processed.
            await assert.rejects(processMergeConflictJob(createMockJob({ headSha: 'stale-queued-sha' })), /Merge failed/);
            // A job queued for the live head fails identically on it: the same report.
            await assert.rejects(processMergeConflictJob(createMockJob()), /Merge failed/);
            assert.equal(comments.length, 1, 'both failures on the processed head share one report');
            assert.match(comments[0].body, /Reported 2 times; last at/);

            // The PR moves on while a job still carries the previous head: a new head is a separate report.
            mockPullRequestHead = { ...mockPullRequestHead, sha: 'head-sha-789' };
            await assert.rejects(processMergeConflictJob(createMockJob()), /Merge failed/);
            assert.equal(comments.length, 2, 'a failure on a different processed head is reported separately');
            assert.match(comments[0].body, /count="2" -->/, 'the earlier head\'s report is not overwritten');
            assert.match(comments[1].body, /Failed to resolve merge conflicts/);
            assert.doesNotMatch(comments[1].body, /Reported \d+ times/);
        } finally {
            mockOctokit.request.mock.mockImplementation(async (route: string) => defaultOctokitRequest(route));
        }
    });

    test('agent failure: keeps stderr/log details out of public errors', async () => {
        mockMergeResult = { outcome: 'conflicts', baseCommit: 'base-sha-456', conflictedFiles: ['.propr/setup.sh'] };
        mockMergeBaseIntoBranch.mock.mockImplementation(async () => mockMergeResult);
        mockAgent.executeTask.mock.mockImplementationOnce(async () => ({
            ...mockAgentResult,
            success: false,
            error: '',
            logs: 'Running ProPR repo setup hook\n.propr/setup.sh: line 1: <<<<<<< HEAD',
        }));

        const job = createMockJob();

        await assert.rejects(
            async () => processMergeConflictJob(job),
            /detailed output is available in restricted logs/
        );

        const patchCall = mockOctokit.request.mock.calls.find(
            (c: { arguments: [string, Record<string, unknown>] }) =>
                c.arguments[0] === 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}' &&
                (c.arguments[1].body as string).includes('Failed to resolve merge conflicts')
        );
        assert.ok(patchCall);
        const body = patchCall.arguments[1].body as string;
        assert.ok(body.includes('detailed output is available in restricted logs'));
        assert.ok(!body.includes('setup.sh: line 1'));
        assert.ok(!body.includes('Unknown error'));
    });

    test('reschedules if PR is locked by another job', async () => {
        // Pre-lock the PR with a different correlation ID
        mockRedisStore.set('lock:pr:test-owner:test-repo:42', 'other-correlation-id');
        mockRedisClient.set.mock.mockImplementation(async (_key: string, _value: string, ..._args: unknown[]) => {
            // NX fails because key exists
            return null;
        });

        const job = createMockJob();
        const result = await processMergeConflictJob(job);

        assert.strictEqual(result.status, 'rescheduled');
        assert.strictEqual((result as Record<string, unknown>).reason, 'pr_locked_by_other_job');

        // Reset the mock
        mockRedisClient.set.mock.mockImplementation(async (key: string, value: string) => {
            mockRedisStore.set(key, value);
            return 'OK';
        });
    });

    test('posts system-triggered starting comment', async () => {
        const job = createMockJob();
        await processMergeConflictJob(job);

        const postCalls = mockOctokit.request.mock.calls.filter(
            (c: { arguments: [string, Record<string, unknown>] }) =>
                c.arguments[0] === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments'
        );
        assert.ok(postCalls.length >= 1);
        const body = postCalls[0].arguments[1].body as string;
        assert.ok(body.includes('Auto-resolving merge conflicts'));
        assert.ok(body.includes('system-triggered'));
    });

    test('renews the PR lock through slow worktree cleanup and releases it afterwards', async t => {
        t.mock.timers.enable({ apis: ['setInterval'] });
        const job = createMockJob();
        let lockHeldDuringCleanup: boolean | undefined;
        mockCleanupWorktree.mock.mockImplementation(async () => {
            lockHeldDuringCleanup = mockRedisStore.has('lock:pr:test-owner:test-repo:42');
            const before = mockRedisClient.eval.mock.callCount();
            t.mock.timers.tick(30_000);
            await Promise.resolve();
            assert.equal(mockRedisClient.eval.mock.callCount(), before + 1, 'renewal stays active during deletion');
            assert.equal(mockRedisClient.eval.mock.calls.at(-1)!.arguments[4], 3600);
        });
        try {
            await processMergeConflictJob(job);
        } finally {
            mockCleanupWorktree.mock.mockImplementation(async () => {});
        }

        // The worktree holds the PR branch; the next job may only get the lock once it is gone.
        assert.strictEqual(lockHeldDuringCleanup, true);

        // Lock should be released
        assert.ok(!mockRedisStore.has('lock:pr:test-owner:test-repo:42'));

        // Worktree should be cleaned up
        assert.strictEqual(mockCleanupWorktree.mock.callCount(), 1);
        assert.strictEqual(mockCleanupWorktree.mock.calls[0].arguments[3].success, true);
    });

    test('fork head: prepares, merges and pushes in the contributor repository', async () => {
        mockPullRequestHead = {
            ref: 'feature-branch',
            sha: 'fork-head-sha',
            repo: { name: 'test-repo', full_name: 'contributor/test-repo', owner: { login: 'contributor' } },
        };

        const result = await processMergeConflictJob(createMockJob());

        assert.strictEqual(result.status, 'complete');
        // The clone and worktree come from the fork, never from the base repository.
        assert.strictEqual(mockEnsureRepoCloned.mock.calls[0].arguments[0].owner, 'contributor');
        assert.strictEqual(mockEnsureRepoCloned.mock.calls[0].arguments[0].repoName, 'test-repo');
        assert.deepStrictEqual(mockCreateWorktreeFromExistingBranch.mock.calls[0].arguments[2], {
            worktreeDirName: mockCreateWorktreeFromExistingBranch.mock.calls[0].arguments[2].worktreeDirName,
            owner: 'contributor',
            repoName: 'test-repo',
        });
        // The base branch is fetched from the base repository, not from the fork's origin.
        const mergeOptions = mockMergeBaseIntoBranch.mock.calls[0].arguments[2] as { baseRepoUrl?: string; authToken?: string };
        assert.strictEqual(mergeOptions.baseRepoUrl, 'https://github.com/test-owner/test-repo.git');
        assert.strictEqual(mergeOptions.authToken, 'mock-github-token');
        assert.strictEqual(mockPushBranch.mock.callCount(), 1);
        // A merge commit cannot be replayed by rebase, so a diverged head must fail loudly.
        assert.strictEqual(mockPushBranch.mock.calls[0].arguments[2].rebaseOnNonFastForward, false);
    });

    test('same-repository head: keeps fetching the base branch from origin', async () => {
        await processMergeConflictJob(createMockJob());

        assert.deepStrictEqual(mockMergeBaseIntoBranch.mock.calls[0].arguments[2], {});
        assert.strictEqual(mockEnsureRepoCloned.mock.calls[0].arguments[0].owner, 'test-owner');
    });

    test('fails without running the agent when the prepared branch lacks the PR head', async () => {
        mockPullRequestHead = {
            ref: 'feature-branch',
            sha: 'fork-head-sha',
            repo: { name: 'test-repo', full_name: 'contributor/test-repo', owner: { login: 'contributor' } },
        };
        // A same-named branch in an unrelated repository does not contain the PR head.
        mockGitRawImplementation = async (args: string[]) => (args[0] === 'merge-base' ? 'unrelated-sha' : '');

        await assert.rejects(
            async () => processMergeConflictJob(createMockJob()),
            /does not contain the pull request head fork-head-sha/
        );

        assert.strictEqual(mockAgent.executeTask.mock.callCount(), 0);
        assert.strictEqual(mockMergeBaseIntoBranch.mock.callCount(), 0);
        assert.strictEqual(mockPushBranch.mock.callCount(), 0);
    });

    test('preflight permission denial adopts a self-owned continuation before the agent runs', async () => {
        mockPullRequestHead = {
            ref: 'feature-branch',
            sha: 'fork-head-sha',
            repo: { name: 'test-repo', full_name: 'contributor/test-repo', owner: { login: 'contributor' } },
        };
        mockGitRawImplementation = async (args: string[]) => {
            if (args[0] === 'merge-base') return args[1];
            if (args[0] === 'push') throw new Error('remote: Write access to repository not granted.');
            return '';
        };

        const result = await processMergeConflictJob(createMockJob());

        assert.strictEqual(result.status, 'complete');
        assert.strictEqual(mockAgent.executeTask.mock.callCount(), 1);
        assert.strictEqual(mockPushBranch.mock.callCount(), 1);
        assert.strictEqual(mockPushBranch.mock.calls[0].arguments[1], 'propr/continuation-pr-42');
        const completionComment = mockOctokit.request.mock.calls.find(
            (c: { arguments: [string, Record<string, unknown>] }) =>
                c.arguments[0] === 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}' &&
                (c.arguments[1].body as string).includes('continuation PR #100')
        );
        assert.ok(completionComment, 'Expected the successful continuation destination to be reported on the PR');
    });

    test('workflow-permission rejection on final fork push preserves the resolved merge in a continuation', async () => {
        mockPullRequestHead = {
            ref: 'feature-branch',
            sha: 'fork-head-sha',
            repo: { name: 'test-repo', full_name: 'contributor/test-repo', owner: { login: 'contributor' } },
        };
        mockMergeResult = { outcome: 'conflicts', baseCommit: 'base-sha-456', conflictedFiles: ['src/index.ts'] };
        mockMergeBaseIntoBranch.mock.mockImplementation(async () => mockMergeResult);
        mockPushBranch.mock.mockImplementationOnce(async () => {
            throw new Error("remote: refusing to allow a GitHub App to create or update workflow `.github/workflows/pr-build-check.yml` without `workflows` permission");
        });

        const result = await processMergeConflictJob(createMockJob());

        assert.strictEqual(result.status, 'complete');
        assert.strictEqual(mockAgent.executeTask.mock.callCount(), 1, 'the resolved merge must not be regenerated');
        assert.strictEqual(mockCommitChanges.mock.callCount(), 1, 'the resolved merge must be committed once');
        assert.strictEqual(mockPushBranch.mock.callCount(), 2);
        assert.strictEqual(mockPushBranch.mock.calls[0].arguments[1], 'feature-branch');
        assert.strictEqual(mockPushBranch.mock.calls[1].arguments[1], 'propr/continuation-pr-42');
        const completionComment = mockOctokit.request.mock.calls.find(
            (c: { arguments: [string, Record<string, unknown>] }) =>
                c.arguments[0] === 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}' &&
                (c.arguments[1].body as string).includes('continuation PR #100')
        );
        assert.ok(completionComment);
    });

    test('fails when the head repository has been deleted', async () => {
        mockPullRequestHead = { ref: 'feature-branch', sha: 'fork-head-sha', repo: null };

        await assert.rejects(
            async () => processMergeConflictJob(createMockJob()),
            /head repository is unavailable or has been deleted/
        );

        assert.strictEqual(mockEnsureRepoCloned.mock.callCount(), 0);
        assert.strictEqual(mockAgent.executeTask.mock.callCount(), 0);
    });

    test('failed merge: marks cleanup as unsuccessful', async () => {
        mockMergeResult = { outcome: 'failed', error: 'fatal: merge failed' };
        mockMergeBaseIntoBranch.mock.mockImplementation(async () => mockMergeResult);

        await assert.rejects(async () => processMergeConflictJob(createMockJob()));

        assert.strictEqual(mockCleanupWorktree.mock.callCount(), 1);
        assert.strictEqual(mockCleanupWorktree.mock.calls[0].arguments[3].success, false);
    });
});
