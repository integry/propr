import { describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Job } from 'bullmq';
import type { AgentRunLiveness, CommentJobData, ProviderAgentRuntime } from '@propr/core';

let exactLiveness: 'running' | 'stopped' | 'not_found' | 'unavailable' = 'not_found';
let legacyLiveness: 'running' | 'not_found' | 'unavailable' = 'not_found';
const exactLivenessByTask = new Map<string, typeof exactLiveness>();
const queueAdd = mock.fn(async (_name: string, _data: CommentJobData, _options: { delay: number }) => ({ id: 'replacement-task-2' }));
const inspectLegacy = mock.fn(async () => legacyLiveness);

await mock.module('@propr/core', {
    namedExports: {
        getAgentRuntime: () => ({ kind: 'docker' }),
        inspectTaskContainerLivenessForTask: mock.fn(async (taskId: string) => {
            const liveness = exactLivenessByTask.get(taskId) ?? exactLiveness;
            return {
            liveness,
            container: liveness === 'running' || liveness === 'stopped'
                ? { id: 'container-1', name: 'codex-task-old' }
                : null,
            };
        }),
        inspectLegacyDockerContainerLivenessForTask: inspectLegacy,
        issueQueue: { add: queueAdd },
        TaskStates: { PENDING: 'pending', PROCESSING: 'processing', CANCELLED: 'cancelled' },
        getPendingPrCommentsKey: (owner: string, repo: string, pr: number) => `pending-pr-comments:${owner}:${repo}:${pr}`,
    },
});

const {
    inspectPRCommentContainerCollision,
    isContainerCollisionCancellation,
    evaluatePRCommentPreExecutionRecovery,
    handlePRCommentLockContention,
    predecessorWaitDelay,
    prLockWaitDelay,
    schedulePRCommentRecovery,
} = await import('../src/jobs/prCommentCollisionRecovery.js');
const { DelayedError } = await import('bullmq');

describe('PR comment container collision recovery', () => {
    test('continues past stopped containers but defers live and unavailable inspection', async () => {
        inspectLegacy.mock.resetCalls();
        exactLiveness = 'stopped';
        legacyLiveness = 'not_found';
        assert.equal(await inspectPRCommentContainerCollision(['attempt-1']), null);
        assert.equal(inspectLegacy.mock.callCount(), 1);

        exactLiveness = 'running';
        const running = await inspectPRCommentContainerCollision(['attempt-1']);
        assert.equal(running?.inspection.liveness, 'running');
        assert.equal(running?.source, 'exact-label');

        exactLiveness = 'unavailable';
        const unavailable = await inspectPRCommentContainerCollision(['attempt-1']);
        assert.equal(unavailable?.inspection.liveness, 'unavailable');
        assert.equal(inspectLegacy.mock.callCount(), 1);
    });

    test('still checks legacy Docker names when the exact label is missing', async () => {
        exactLiveness = 'not_found';
        try {
            for (const liveness of ['running', 'unavailable'] as const) {
                legacyLiveness = liveness;
                const collision = await inspectPRCommentContainerCollision(['attempt-1']);
                assert.equal(collision?.source, 'legacy-name');
                assert.equal(collision?.inspection.liveness, liveness);
            }
        } finally {
            legacyLiveness = 'not_found';
        }
    });

    test('keeps an unknown runtime lookup failure recoverable', async () => {
        const collision = await inspectPRCommentContainerCollision(['attempt-1'], async () => {
            throw new Error('runtime service temporarily unavailable');
        });
        assert.deepEqual(collision, { taskId: 'attempt-1', inspection: { liveness: 'unavailable', container: null }, source: 'runtime' });
    });

    test('does not probe the instance default when launch execution must use durable evidence', async () => {
        inspectLegacy.mock.resetCalls();
        exactLiveness = 'unavailable';
        try {
            assert.equal(await inspectPRCommentContainerCollision(['attempt-1'], async () => null), null);
            assert.equal(inspectLegacy.mock.callCount(), 0);
        } finally {
            exactLiveness = 'not_found';
        }
    });

    test('treats a thrown remote probe as unavailable', async () => {
        const runtime = { kind: 'fly-machines', async inspectTaskLiveness() { throw new Error('API unavailable'); } };
        const collision = await inspectPRCommentContainerCollision(['attempt-1'], async () => runtime as unknown as ProviderAgentRuntime);
        assert.equal(collision?.inspection.liveness, 'unavailable');
        assert.equal(collision?.runtime, 'fly-machines');
    });

    test('continues when remote executions have stopped, are missing, or cannot be probed by the runtime', async () => {
        queueAdd.mock.resetCalls();
        for (const liveness of ['stopped', 'not_found', undefined] as const) {
            const runtime = { kind: 'sprites', inspectTaskLiveness: liveness && (async () => liveness) };
            const updateData = mock.fn(async (_data: CommentJobData) => {});
            const decision = await evaluatePRCommentPreExecutionRecovery({
                job: { data: { remoteLivenessUnavailableAttempts: 2 }, updateData } as never,
                taskId: 'attempt-1',
                stateManager: { getTaskState: async () => null } as never,
                redisClient: {} as never,
                pickedUpComments: [],
                correlatedLogger: { warn: mock.fn() } as never,
                getRuntime: async () => runtime as unknown as ProviderAgentRuntime,
            });
            assert.equal(decision.result, undefined);
            assert.deepEqual(updateData.mock.calls[0].arguments, [{}]);
        }
        assert.equal(queueAdd.mock.callCount(), 0);
    });

    test('a running remote ancestor takes precedence over an unavailable probe and resets the retry count', async () => {
        queueAdd.mock.resetCalls();
        const runtime = {
            kind: 'fly-machines',
            async inspectTaskLiveness(taskId: string): Promise<AgentRunLiveness> {
                return taskId === 'attempt-1' ? 'running' : 'unavailable';
            },
        };
        const decision = await evaluatePRCommentPreExecutionRecovery({
            job: { name: 'processPullRequestComment', data: { containerCollisionTaskIds: ['attempt-1'], remoteLivenessUnavailableAttempts: 3 } } as never,
            taskId: 'attempt-2',
            stateManager: { createTaskStateIfAbsent: async () => null, getTaskState: async () => null } as never,
            redisClient: {} as never,
            pickedUpComments: [],
            correlatedLogger: { info: mock.fn(), warn: mock.fn() } as never,
            getRuntime: async () => runtime as unknown as ProviderAgentRuntime,
        });

        assert.equal(decision.result?.reason, 'agent_container_already_running');
        const [, data, options] = queueAdd.mock.calls[0].arguments;
        assert.equal(data.containerCollisionTaskId, 'attempt-1');
        assert.equal(data.remoteLivenessUnavailableAttempts, undefined);
        assert.equal(options.delay, 60_000);
    });

    test('distinguishes collision cancellation from user cancellation', () => {
        const state = (reason: string) => ({
            state: 'cancelled',
            history: [{ state: 'cancelled', reason }],
        });
        assert.equal(isContainerCollisionCancellation(state('agent_container_already_running') as never), true);
        assert.equal(isContainerCollisionCancellation(state('Task cancelled by user') as never), false);
    });

    test('latest explicit user cancellation overrides a retained collision lastError', () => {
        const state = {
            state: 'cancelled',
            history: [
                { state: 'cancelled', reason: 'agent_container_already_running' },
                { state: 'cancelled', reason: 'Task cancelled by user' },
            ],
            lastError: { message: 'agent_container_already_running' },
        };

        assert.equal(isContainerCollisionCancellation(state as never), false);
    });

    test('restores the claim, delays a fenced replacement, and preserves cancellation ownership', async () => {
        queueAdd.mock.resetCalls();
        const pending = new Map<string, string[]>();
        const redis = {
            async lrange(key: string) { return [...(pending.get(key) ?? [])]; },
            async lpush(key: string, ...values: string[]) {
                const list = pending.get(key) ?? [];
                for (const value of values) list.unshift(value);
                pending.set(key, list);
                return list.length;
            },
            async expire() { return 1; },
        };
        const states = new Map<string, { state: string }>([['cancelled-task-1', { state: 'cancelled' }]]);
        const created: string[] = [];
        const metadataUpdates: Array<{ taskId: string; state: string; metadata: Record<string, unknown> }> = [];
        const stateManager = {
            async getTaskState(taskId: string) { return states.get(taskId) ?? null; },
            async createTaskStateIfAbsent(taskId: string) {
                const existing = states.get(taskId);
                if (existing) return existing;
                created.push(taskId);
                const state = { state: 'pending' };
                states.set(taskId, state);
                return state;
            },
            async updateHistoryMetadata(taskId: string, state: string, metadata: Record<string, unknown>) {
                metadataUpdates.push({ taskId, state, metadata });
            },
        };
        const logger = { info: mock.fn(), warn: mock.fn() };
        const comment = { id: 2228, body: 'preserve me', author: 'alice', type: 'issue' as const };
        const job = {
            id: 'cancelled-task-1',
            name: 'processPullRequestComment',
            data: {
                pullRequestNumber: 42,
                repoOwner: 'acme',
                repoName: 'web',
                correlationId: 'correlation-1',
                comments: [],
            },
        } as Job;

        const replacementTaskId = await schedulePRCommentRecovery({
            job: job as never,
            taskId: 'cancelled-task-1',
            stateManager: stateManager as never,
            redisClient: redis as never,
            pickedUpComments: [comment],
            delay: 60000,
            reason: 'agent_container_already_running',
            correlatedLogger: logger as never,
            containerCollisionTaskId: 'cancelled-task-1',
        });

        assert.equal(replacementTaskId, 'replacement-task-2');
        assert.equal(queueAdd.mock.calls[0].arguments[2]?.delay, 60000);
        assert.equal(queueAdd.mock.calls[0].arguments[1].containerCollisionTaskId, 'cancelled-task-1');
        assert.deepStrictEqual(
            (pending.get('pending-pr-comments:acme:web:42') ?? []).map(value => JSON.parse(value).id),
            [2228],
        );
        assert.deepStrictEqual(created, ['replacement-task-2']);
        assert.equal(states.get('cancelled-task-1')?.state, 'cancelled', 'the terminal attempt is never reopened');
        const originalUpdate = metadataUpdates.find(update => update.taskId === 'cancelled-task-1');
        assert.equal(originalUpdate?.state, 'cancelled');
        assert.equal(
            originalUpdate?.metadata.replacementTaskId,
            'replacement-task-2',
        );
    });

    test('does not rewind a replacement that starts during recovery-link bookkeeping', async () => {
        queueAdd.mock.resetCalls();
        const replacementState = { state: 'pending' };
        const stateUpdates: string[] = [];
        const metadataUpdates: Array<{ taskId: string; state: string }> = [];
        const stateManager = {
            async getTaskState(taskId: string) {
                return taskId === 'replacement-task-2' ? null : { state: 'cancelled' };
            },
            async createTaskStateIfAbsent() {
                replacementState.state = 'processing';
                return replacementState;
            },
            async updateTaskState(_taskId: string, state: string) { stateUpdates.push(state); },
            async updateHistoryMetadata(taskId: string, state: string) {
                metadataUpdates.push({ taskId, state });
            },
        };
        const job = {
            id: 'attempt-a',
            name: 'processPullRequestComment',
            data: { pullRequestNumber: 42, repoOwner: 'acme', repoName: 'web', correlationId: 'correlation-1' },
        } as Job;

        await schedulePRCommentRecovery({
            job: job as never,
            taskId: 'attempt-a',
            stateManager: stateManager as never,
            redisClient: {} as never,
            pickedUpComments: [],
            delay: 1000,
            reason: 'pr_locked_by_other_job',
            correlatedLogger: { info: mock.fn(), warn: mock.fn() } as never,
        });

        assert.deepStrictEqual(stateUpdates, []);
        assert.deepStrictEqual(metadataUpdates[0], { taskId: 'replacement-task-2', state: 'processing' });
        assert.equal(replacementState.state, 'processing');
    });

    test('Docker inspection failures still defer and preserve both collision ancestors', async () => {
        queueAdd.mock.resetCalls();
        exactLiveness = 'not_found';
        exactLivenessByTask.clear();
        exactLivenessByTask.set('attempt-b', 'unavailable');
        const states = new Map<string, { state: string }>();
        const stateManager = {
            async getTaskState(taskId: string) { return states.get(taskId) ?? null; },
            async createTaskStateIfAbsent(taskId: string) {
                const state = states.get(taskId) ?? { state: 'pending' };
                states.set(taskId, state);
                return state;
            },
            async updateHistoryMetadata() {},
        };
        const job = {
            id: 'attempt-b',
            name: 'processPullRequestComment',
            data: {
                pullRequestNumber: 42,
                repoOwner: 'acme',
                repoName: 'web',
                correlationId: 'correlation-1',
                prProcessingLockToken: 'lease-b',
                containerCollisionTaskIds: ['attempt-a'],
                remoteLivenessUnavailableAttempts: 3,
            },
        } as Job;

        const decision = await evaluatePRCommentPreExecutionRecovery({
            job: job as never,
            taskId: 'attempt-b',
            stateManager: stateManager as never,
            redisClient: {} as never,
            pickedUpComments: [],
            correlatedLogger: { info: mock.fn(), warn: mock.fn() } as never,
        });

        assert.equal(decision.result?.reason, 'agent_container_already_running');
        const queuedData = queueAdd.mock.calls[0].arguments[1];
        assert.deepStrictEqual(queuedData.containerCollisionTaskIds, ['attempt-a', 'attempt-b']);
        assert.equal(queuedData.prProcessingLockToken, undefined);
        assert.equal(queuedData.remoteLivenessUnavailableAttempts, undefined);
        exactLivenessByTask.clear();
    });

    test('lock contention preserves a latest user cancellation and its claimed comments', async () => {
        queueAdd.mock.resetCalls();
        const restored: string[] = [];
        const state = {
            state: 'cancelled',
            history: [{ state: 'cancelled', reason: 'Task cancelled by user' }],
            lastError: { message: 'agent_container_already_running' },
        };
        const comment = { id: 900, body: 'keep this', author: 'alice', type: 'issue' as const };
        const decision = await handlePRCommentLockContention({
            job: {
                id: 'cancelled-task',
                data: { pullRequestNumber: 42, repoOwner: 'acme', repoName: 'web' },
            } as never,
            taskId: 'cancelled-task',
            stateManager: { getTaskState: async () => state } as never,
            redisClient: {
                async lrange() { return []; },
                async lpush(_key: string, ...values: string[]) { restored.push(...values); return values.length; },
                async expire() { return 1; },
            } as never,
            pickedUpComments: [comment],
            correlatedLogger: { info: mock.fn() } as never,
        });

        assert.equal(decision.reason, 'task_already_cancelled');
        assert.deepStrictEqual(restored.map(value => JSON.parse(value).id), [900]);
        assert.equal(queueAdd.mock.callCount(), 0);
    });
});

describe('PR comment lock contention', () => {
    function waitingJob(data: Record<string, unknown> = {}) {
        const job = {
            id: 'waiting-task',
            token: 'worker-token',
            data: { pullRequestNumber: 42, repoOwner: 'acme', repoName: 'web', prProcessingLockToken: 'lease-c', ...data },
            updateData: mock.fn(async (next: Record<string, unknown>) => { job.data = next as typeof job.data; }),
            moveToDelayed: mock.fn(async (_timestamp: number, _token: string) => {}),
        };
        return job;
    }
    const restoringRedis = (restored: string[]) => ({
        async lrange() { return []; },
        async lpush(_key: string, ...values: string[]) { restored.push(...values); return values.length; },
        async expire() { return 1; },
    });

    test('a staged primary retains its exact job and never creates an ordinary replacement without a token', async () => {
        queueAdd.mock.resetCalls();
        const job = waitingJob({ branchName: 'ci', comments: [], automaticCiCooldown: {
            role: 'primary', generation: 'gen', primaryJobId: 'waiting-task', fallbackJobId: 'fallback',
            expectedHeadSha: 'a'.repeat(40), route: { branchName: 'ci' },
        } });
        const params = { job: job as never, taskId: job.id, stateManager: { getTaskState: async () => null } as never,
            redisClient: restoringRedis([]) as never, pickedUpComments: [], correlatedLogger: { info: mock.fn() } as never };
        await assert.rejects(handlePRCommentLockContention(params), DelayedError);
        assert.equal(job.moveToDelayed.mock.callCount(), 1);
        assert.equal((job.data as Partial<CommentJobData>).automaticCiCooldown?.primaryJobId, job.id);
        await assert.rejects(handlePRCommentLockContention({ ...params, job: { ...job, token: undefined } as never }),
            /requires the original active queue delivery/);
        assert.equal(queueAdd.mock.callCount(), 0);
    });

    test('backs off from 10 seconds to a 2 minute ceiling', () => {
        assert.deepStrictEqual([0, 1, 2, 3, 4, 5, 20].map(prLockWaitDelay), [10_000, 20_000, 40_000, 80_000, 120_000, 120_000, 120_000]);
    });

    test('a blocked predecessor backs off from 1 minute to a 15 minute ceiling', () => {
        assert.deepStrictEqual([0, 1, 2, 3, 4, 40].map(predecessorWaitDelay), [60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
    });

    test('waits in place as the same job instead of leaving a cancelled task per retry', async () => {
        queueAdd.mock.resetCalls();
        const restored: string[] = [];
        const job = waitingJob({ prLockWaitAttempts: 2 });
        const comment = { id: 901, body: 'still wanted', author: 'alice', type: 'issue' as const };
        const before = Date.now();

        await assert.rejects(handlePRCommentLockContention({
            job: job as never,
            taskId: 'waiting-task',
            stateManager: { getTaskState: async () => ({ state: 'pending', history: [] }) } as never,
            redisClient: restoringRedis(restored) as never,
            pickedUpComments: [comment],
            correlatedLogger: { info: mock.fn() } as never,
        }), (error: unknown) => error instanceof DelayedError);

        assert.equal(queueAdd.mock.callCount(), 0, 'no replacement job, so no extra task');
        assert.deepStrictEqual(restored.map(value => JSON.parse(value).id), [901]);
        assert.equal(job.data.prLockWaitAttempts, 3);
        assert.equal(job.data.prProcessingLockToken, 'lease-c', 'the job keeps its own lease identity');
        const [timestamp, token] = job.moveToDelayed.mock.calls[0].arguments;
        assert.equal(token, 'worker-token');
        assert.ok(timestamp >= before + 40_000 && timestamp <= Date.now() + 40_000);
    });

    test('a job cancelled by the user while waiting stops instead of waiting again', async () => {
        const job = waitingJob();
        const decision = await handlePRCommentLockContention({
            job: job as never,
            taskId: 'waiting-task',
            stateManager: { getTaskState: async () => ({ state: 'cancelled', history: [{ state: 'cancelled', reason: 'Cancelled by user' }] }) } as never,
            redisClient: restoringRedis([]) as never,
            pickedUpComments: [],
            correlatedLogger: { info: mock.fn() } as never,
        });
        assert.equal(decision.reason, 'task_already_cancelled');
        assert.equal(job.moveToDelayed.mock.callCount(), 0);
    });

    test('a replacement job starts its own backoff from the beginning', async () => {
        queueAdd.mock.resetCalls();
        await schedulePRCommentRecovery({
            job: { name: 'processPullRequestComment', data: { pullRequestNumber: 42, repoOwner: 'acme', repoName: 'web', prLockWaitAttempts: 6, predecessorWaitAttempts: 4, prProcessingLockToken: 'old' } } as never,
            taskId: 'task-1',
            stateManager: { createTaskStateIfAbsent: async () => null, getTaskState: async () => null, updateHistoryMetadata: async () => {} } as never,
            redisClient: restoringRedis([]) as never,
            pickedUpComments: [],
            delay: 1000,
            reason: 'agent_container_already_running',
            correlatedLogger: { info: mock.fn(), warn: mock.fn() } as never,
        });
        const [, data] = queueAdd.mock.calls[0].arguments as unknown as [string, Record<string, unknown>];
        assert.equal(data.prLockWaitAttempts, undefined);
        assert.equal(data.predecessorWaitAttempts, undefined);
        assert.equal(data.prProcessingLockToken, undefined);
    });
});

