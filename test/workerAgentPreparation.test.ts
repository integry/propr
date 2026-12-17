import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { DelayedError } from 'bullmq';
import type { AgentRegistryOperationalStatus } from '../packages/core/src/agents/agentRegistryTypes.js';

let ready = false;
let builtImage: string | undefined;
let failure: AgentRegistryOperationalStatus['unifiedAgentImage'];
const ensureBundle = mock.fn(async (_versions: unknown, contentHash: string) => {
    builtImage = contentHash;
    return { success: true, error: undefined as string | undefined };
});
const recover = mock.fn(async () => {});
const refresh = mock.fn(async (_options?: { afterConfigWrite?: boolean; runtimeOnly?: boolean }) => {
    initialized = true;
    ready = builtImage === 'required';
});
const inspect = mock.fn(async () => {});
const loadRunnerDefinitions = mock.fn(async () => {});
let initialized = false;
let resumePoll: (() => void) | undefined;
const prepare = mock.fn(async () => { initialized = true; });
const errors = mock.fn((_details: unknown, _message: string) => {});
const registry = {
    setImagePreparationOwner: mock.fn(),
    prepareImagesAndRefresh: prepare,
    recoverImagesAndRefresh: recover,
    refresh,
    inspectAgentImageAvailability: inspect,
    isInitialized: () => initialized,
    getOperationalStatus: () => ({
        unifiedAgentImage: ready
            ? { status: 'ready' }
            : failure,
    }),
    getAllAgents: () => [],
};

await mock.module('@propr/core', {
    namedExports: {
        AgentRegistry: { getInstance: () => registry },
        ensureAgentBundleImage: ensureBundle,
        loadAgentRunnerDefinitions: loadRunnerDefinitions,
        logger: { info: () => {}, error: errors },
        revalidateAgentRunAdmissionPolicy: () => {},
    },
});
await mock.module('node:timers/promises', {
    namedExports: {
        // Honours `signal` like the real timer, so shutdown can end the wait.
        setTimeout: async (_ms: number, _value: unknown, options?: { signal?: AbortSignal }) => new Promise<void>((resolve, reject) => {
            resumePoll = resolve;
            options?.signal?.addEventListener('abort', () => reject(options.signal!.reason), { once: true });
        }),
    },
});
const { prepareAgentRegistryAtStartup, processAgentImagePreparationJob, refreshAgentRegistryForConfigUpdate, startAgentImageWatchdog } = await import('../src/workerAgentPreparation.js');

beforeEach(() => {
    ready = false;
    initialized = false;
    builtImage = undefined;
    failure = { status: 'unavailable', error: 'ENOSPC', retryCount: 1, circuitBreakerOpen: true, operatorActionRequired: true };
    for (const fn of [prepare, recover, refresh, ensureBundle, inspect, loadRunnerDefinitions, errors]) fn.mock.resetCalls();
});

test('runtime preference event refreshes the registry without requesting image preparation', async () => {
    await refreshAgentRegistryForConfigUpdate('agent_runtime_update');
    assert.deepEqual(refresh.mock.calls[0].arguments, [{ afterConfigWrite: true, runtimeOnly: true }]);
    assert.equal(loadRunnerDefinitions.mock.callCount(), 1);
    assert.equal(prepare.mock.callCount(), 0);
    assert.equal(ensureBundle.mock.callCount(), 0);
    assert.equal(recover.mock.callCount(), 0);
    assert.equal(errors.mock.callCount(), 0, 'unrelated unavailable image does not fail a runtime-only update');
});

test('shutdown aborts the startup wait for an agent image that never becomes ready', async () => {
    prepare.mock.mockImplementation(async () => { initialized = true; });
    const abort = new AbortController();
    const startup = prepareAgentRegistryAtStartup({ signal: abort.signal });
    await new Promise<void>(resolve => setImmediate(resolve));
    resumePoll!();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.strictEqual(inspect.mock.callCount(), 1, 'still polling for readiness');
    abort.abort(new Error('all-in-one shutdown'));
    await assert.rejects(startup, /all-in-one shutdown/);

    // An already-aborted signal does not start preparation at all.
    prepare.mock.resetCalls();
    await assert.rejects(prepareAgentRegistryAtStartup({ signal: abort.signal }), /all-in-one shutdown/);
    assert.strictEqual(prepare.mock.callCount(), 0);
});

for (const throws of [false, true]) {
    test(`startup remains alive without task capacity after preparation failure (throws=${throws})`, async () => {
        ready = false;
        initialized = false;
        prepare.mock.resetCalls();
        prepare.mock.mockImplementation(async () => {
            if (throws) throw new Error('ENOSPC');
            initialized = true;
        });
        let taskCapacityStarted = false;
        const startup = prepareAgentRegistryAtStartup().then(() => { taskCapacityStarted = true; });
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.strictEqual(taskCapacityStarted, false);
        assert.strictEqual(prepare.mock.callCount(), 1);

        // The startup gate yields while the independent preparation consumer
        // serves requests. Status polling runs the throttled inspect-only
        // availability check and must never start more builds.
        resumePoll!();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.strictEqual(taskCapacityStarted, false);
        assert.strictEqual(prepare.mock.callCount(), 1);
        assert.strictEqual(inspect.mock.callCount(), 1);

        // The preparation processor remains usable while startup is waiting
        // and returns the underlying error to the requesting API registry.
        const request = { data: { imageTag: 'propr/agent:missing' } };
        await assert.rejects(processAgentImagePreparationJob(request as never), /ENOSPC/);
        assert.strictEqual(taskCapacityStarted, false);
        assert.strictEqual(prepare.mock.callCount(), 1, 'automatic request must use guarded recovery');

        // Building a different bundle cannot release startup. Only inspection
        // after an explicit build of the required bundle establishes readiness.
        const explicit = { data: { imageTag: 'propr/agent:other', versions: { claude: '1' }, contentHash: 'other' } };
        await processAgentImagePreparationJob(explicit as never);
        resumePoll!();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.strictEqual(taskCapacityStarted, false);
        explicit.data.contentHash = 'required';
        explicit.data.imageTag = 'propr/agent:required';
        await processAgentImagePreparationJob(explicit as never);
        assert.strictEqual(refresh.mock.callCount(), 2);
        assert.strictEqual(prepare.mock.callCount(), 1);
        resumePoll!();
        await startup;
        assert.strictEqual(taskCapacityStarted, true);
        assert.strictEqual(registry.setImagePreparationOwner.mock.calls.at(-1)?.arguments[0], true);
    });
}

test('automatic jobs defer to the owner deadline and retry through guarded recovery', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
    failure = { status: 'unavailable', error: 'temporary failure', retryCount: 2, nextRetryAt: new Date(11_000).toISOString() };
    const job = {
        data: { imageTag: 'propr/agent:required' },
        token: 'lock-token',
        moveToDelayed: mock.fn(async (_deadline: number, _token?: string) => {}),
    };
    await assert.rejects(processAgentImagePreparationJob(job as never), DelayedError);
    assert.deepStrictEqual(job.moveToDelayed.mock.calls[0].arguments, [11_000, 'lock-token']);
    assert.strictEqual(recover.mock.callCount(), 0);
    assert.strictEqual(prepare.mock.callCount(), 0);
    t.mock.timers.tick(10_000);
    await assert.rejects(processAgentImagePreparationJob(job as never), /temporary failure/);
    assert.strictEqual(recover.mock.callCount(), 1);
    assert.strictEqual(prepare.mock.callCount(), 0);
});

for (const error of ['ENOSPC', 'temporary download failure']) {
    test(`requeued automatic jobs propagate the recorded open-circuit error: ${error}`, async () => {
        failure = { status: 'unavailable', error, circuitBreakerOpen: true, retryCount: error === 'ENOSPC' ? 1 : 5 };
        const job = { data: { imageTag: 'propr/agent:required' } };
        for (let request = 0; request < 3; request += 1) {
            await assert.rejects(processAgentImagePreparationJob(job as never), { message: error });
        }
        assert.strictEqual(recover.mock.callCount(), 3);
        assert.strictEqual(prepare.mock.callCount(), 0);
        assert.strictEqual(ensureBundle.mock.callCount(), 0);
    });
}

test('failed explicit builds preserve the build error without refreshing readiness', async () => {
    ensureBundle.mock.mockImplementationOnce(async () => ({ success: false, error: 'explicit build failed' }));
    const job = { data: { imageTag: 'propr/agent:required', versions: { claude: '1' }, contentHash: 'required' } };
    await assert.rejects(processAgentImagePreparationJob(job as never), /explicit build failed/);
    assert.strictEqual(refresh.mock.callCount(), 0);
    assert.strictEqual(ready, false);
});

test('image watchdog periodically re-checks images and skips overlapping checks', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    let finish!: () => void;
    const ensureInitialized = mock.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const watchdog = startAgentImageWatchdog({ ensureInitialized }, 1_000);
    try {
        t.mock.timers.tick(1_000);
        t.mock.timers.tick(1_000);
        assert.equal(ensureInitialized.mock.callCount(), 1);
        finish();
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(1_000);
        assert.equal(ensureInitialized.mock.callCount(), 2);
        finish();
        await new Promise(resolve => setImmediate(resolve));
    } finally {
        watchdog.close();
    }
    t.mock.timers.tick(5_000);
    assert.equal(ensureInitialized.mock.callCount(), 2);
});
