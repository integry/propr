import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { readTaskStopRequest } from '../packages/core/src/claude/docker/dockerAbortController.ts';
import { stopTaskExecution, type StopTaskRedisClient } from '../packages/core/src/services/taskCancellation.ts';
import { setRemoteRunStopRedisFactory, watchRemoteRunStops } from '../packages/core/src/agents/runtime/remoteRunStop.ts';
import { registerAgentRuntime, runAgent } from '../packages/core/src/agents/runtime/registry.ts';
import { AgentRunSpecBuilder, agentRunNetwork } from '../packages/core/src/agents/runtime/agentRunSpec.ts';
import { ExecutionAbortedError } from '../packages/core/src/claude/docker/dockerExecutionOwnership.ts';

/**
 * Goal controls (pause, input, model change) and other `worker:abort` stops
 * reach a run on Sprites or Fly Machines through a watcher on the same Redis
 * state the Docker abort checker polls: a goal-boundary stop interrupts the
 * run through its handle without cancelling the task; anything else aborts it.
 */

after(async () => {
    setRemoteRunStopRedisFactory(undefined);
    const { closeConnection } = await import('../packages/core/src/db/connection.ts');
    await closeConnection();
});

/** In-memory Redis shared by the stop route (node-redis shape) and the watcher (ioredis shape). */
class FakeRedis implements StopTaskRedisClient {
    readonly values = new Map<string, string>();
    readonly deleted: string[] = [];
    async get(key: string) { return this.values.get(key) ?? null; }
    async set(key: string, value: string) { this.values.set(key, value); return 'OK'; }
    async rPush() { return 1; }
    async del(key: string) { this.deleted.push(key); this.values.delete(key); return 1; }
    async quit() { return 'OK'; }
    disconnect() {}
}

function runningTask(redis: FakeRedis, taskId: string) {
    redis.values.set(`worker:state:${taskId}`, JSON.stringify({ taskId, state: 'claude_execution', history: [{ state: 'claude_execution', timestamp: new Date().toISOString() }] }));
}

/** The exact stop each goal route issues on a session-resume provider (packages/api/routes/goalRoutes.ts). */
const goalControls = {
    pause: { reason: 'Goal pause requested at the provider boundary.', cancellationReason: 'goal_paused' },
    input: { reason: 'Goal input queued for the next provider boundary.', cancellationReason: 'goal_control_boundary' },
    model: { reason: 'Goal model change requested at the next provider boundary.', cancellationReason: 'goal_control_boundary' },
} as const;

async function issueGoalControl(redis: FakeRedis, taskId: string, control: keyof typeof goalControls) {
    const cancelled: string[] = [];
    await stopTaskExecution(taskId, {
        redisClient: redis, requestedBy: 'alice', exactTaskId: true, ...goalControls[control],
        markCancelled: async id => { cancelled.push(id); },
        getQueue: async () => ({ getJobs: async () => [], getActive: async () => [] }) as never,
    });
    return cancelled;
}

const until = async (condition: () => boolean) => {
    for (let i = 0; i < 200 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(condition());
};

test('goal-boundary markers are boundary stops; cancellation, comment withdrawal and planner aborts are aborts', async () => {
    const redis = new FakeRedis();
    assert.equal(await readTaskStopRequest(redis, 't', 'planner:abort:t'), null);
    redis.values.set('worker:abort:t', JSON.stringify({ reason: 'goal_paused' }));
    assert.equal(await readTaskStopRequest(redis, 't', 'planner:abort:t'), 'boundary');
    redis.values.set('worker:abort:t', JSON.stringify({ reason: 'goal_control_boundary' }));
    assert.equal(await readTaskStopRequest(redis, 't', 'planner:abort:t'), 'boundary');
    redis.values.set('worker:state:t', JSON.stringify({ state: 'cancelled', history: [] }));
    assert.equal(await readTaskStopRequest(redis, 't', 'planner:abort:t'), 'abort', 'a durable cancellation wins over a boundary marker');
    redis.values.delete('worker:state:t');
    redis.values.set('worker:abort:t', JSON.stringify({ reason: 'Comment deleted', commentId: 7 }));
    assert.equal(await readTaskStopRequest(redis, 't', 'planner:abort:t'), 'abort');
    redis.values.set('worker:abort:t', 'not json');
    assert.equal(await readTaskStopRequest(redis, 't', 'planner:abort:t'), 'abort');
    redis.values.delete('worker:abort:t');
    redis.values.set('planner:abort:t', '1');
    assert.equal(await readTaskStopRequest(redis, 't', 'planner:abort:t'), 'abort');
});

for (const control of Object.keys(goalControls) as Array<keyof typeof goalControls>) {
    test(`a goal ${control} interrupts the running remote step through its handle without cancelling the task`, async () => {
        const redis = new FakeRedis();
        const taskId = `goal-task-${control}`;
        runningTask(redis, taskId);
        const interrupts: number[] = [];
        const aborts: Error[] = [];
        const close = watchRemoteRunStops(taskId, { interrupt: () => { interrupts.push(Date.now()); } }, reason => { aborts.push(reason); },
            { redisFactory: () => redis, pollIntervalMs: 5 });
        try {
            const cancelled = await issueGoalControl(redis, taskId, control);
            await until(() => interrupts.length === 1);
            assert.deepEqual(aborts, []);
            assert.deepEqual(cancelled, [], 'the task is not marked cancelled');
            assert.equal(JSON.parse(redis.values.get(`worker:state:${taskId}`)!).state, 'claude_execution');
            await until(() => !redis.values.has(`worker:abort:${taskId}`));
            await new Promise(resolve => setTimeout(resolve, 30));
            assert.equal(interrupts.length, 1, 'the step is interrupted once');
        } finally {
            await close();
        }
    });
}

test('a stop that arrived before the run (or while its sandbox is created) is honoured at the first poll', async () => {
    const redis = new FakeRedis();
    runningTask(redis, 'goal-task-early');
    await issueGoalControl(redis, 'goal-task-early', 'pause');
    let interrupted = 0;
    const close = watchRemoteRunStops('goal-task-early', { interrupt: () => { interrupted++; } }, () => assert.fail('not an abort'),
        { redisFactory: () => redis, pollIntervalMs: 60_000 });
    try {
        await until(() => interrupted === 1);
    } finally {
        await close();
    }
});

test('a withdrawn comment or cancellation aborts the remote run instead of interrupting it', async () => {
    const redis = new FakeRedis();
    redis.values.set('worker:abort:pr-task', JSON.stringify({ reason: 'Comment deleted', commentId: 7 }));
    const aborts: Error[] = [];
    const close = watchRemoteRunStops('pr-task', { interrupt: () => assert.fail('not a goal boundary') }, reason => { aborts.push(reason); },
        { redisFactory: () => redis, pollIntervalMs: 5 });
    try {
        await until(() => aborts.length === 1);
        assert.ok(aborts[0] instanceof ExecutionAbortedError);
        await until(() => !redis.values.has('worker:abort:pr-task'));
    } finally {
        await close();
    }
});

function remoteSpec() {
    return new AgentRunSpecBuilder({
        agentType: 'pi', image: 'propr/agent:test', name: 'pi-goal-step', stdin: true, network: agentRunNetwork('bridge'),
        workspace: { hostPath: '/unused', containerPath: '/home/node/workspace', readOnly: true, mode: 'none' },
    }).command('pi', '--mode', 'json').build();
}

/** A remote runtime stand-in whose run lasts until it is interrupted or aborted. */
function remoteRuntime(events: string[]) {
    return () => ({
        kind: 'remote-stub',
        capabilities: { supportsBindMounts: false, supportsRestrictedNetwork: true, supportsMcpPrivateNetwork: true, reattach: false, supportsRuntimePackages: true },
        start: (spec: ReturnType<typeof remoteSpec>, options: { signal?: AbortSignal }) => {
            const ended = Promise.withResolvers<{ stdout: string; stderr: string; exitCode: number; interrupted?: boolean; messageTimestamps: Map<string, string> }>();
            options.signal?.addEventListener('abort', () => { events.push('aborted'); ended.reject(options.signal!.reason); }, { once: true });
            return {
                spec, wait: () => ended.promise,
                interrupt: () => { events.push('interrupted'); ended.resolve({ stdout: '', stderr: '', exitCode: 143, interrupted: true, messageTimestamps: new Map() }); },
            };
        },
    }) as never;
}

test('runAgent watches a remote run: a goal pause ends it through the handle and returns its result', async () => {
    const redis = new FakeRedis();
    setRemoteRunStopRedisFactory(() => redis);
    const events: string[] = [];
    registerAgentRuntime('remote-stub', remoteRuntime(events));
    runningTask(redis, 'goal-task-run');
    const run = runAgent({ runtime: 'remote-stub' } as never, remoteSpec(), { taskId: 'goal-task-run' });
    await issueGoalControl(redis, 'goal-task-run', 'pause');
    const result = await run;
    assert.equal(result.exitCode, 143);
    assert.equal(result.interrupted, true);
    assert.deepEqual(events, ['interrupted']);
});

test('runAgent aborts a remote run on an ordinary worker:abort stop (comment withdrawal)', async () => {
    const redis = new FakeRedis();
    setRemoteRunStopRedisFactory(() => redis);
    const events: string[] = [];
    registerAgentRuntime('remote-stub', remoteRuntime(events));
    const run = runAgent({ runtime: 'remote-stub' } as never, remoteSpec(), { taskId: 'pr-task-run' });
    redis.values.set('worker:abort:pr-task-run', JSON.stringify({ reason: 'Comment deleted', commentId: 9 }));
    await assert.rejects(run, ExecutionAbortedError);
    assert.deepEqual(events, ['aborted']);
});
