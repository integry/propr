import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { Redis } from 'ioredis';
import RedisMock from 'ioredis-mock';
import { spritePoolKey, spriteTaskPoolSizeKey } from '@propr/shared';
import { resolveAgentContainerResources } from '../packages/core/src/agents/agentContainerResources.js';
import { effectiveAgentRunnerLimit } from '../packages/core/src/agents/runtime/agentRunnerLimits.js';
import { DockerCapacityProbe, dockerCapacityFromResources } from '../packages/core/src/agents/runtime/dockerCapacity.js';
import { DockerRuntime } from '../packages/core/src/agents/runtime/dockerRuntime.js';
import { FlyMachinesRuntime } from '../packages/core/src/agents/runtime/flyMachinesRuntime.js';
import { SpritesRuntime } from '../packages/core/src/agents/runtime/spritesRuntime.js';
import { SpriteInventory } from '../packages/core/src/agents/runtime/sprites/spritesInventory.js';
import { FlyMachineSlot, confirmFlyMachineHandoff, flyMachineNameGone, retainedMachineChecks, type FlyMachineUsage } from '../packages/core/src/agents/runtime/fly/capacity.js';
import type { MachinesApi } from '../packages/core/src/agents/runtime/fly/api.js';
import { agentRunners, effectiveAdmissionRunnerRef, effectiveAgentRunnerLimitOf } from '../packages/core/src/agents/runtime/registry.js';
import { setAgentRunnerDefinitions } from '../packages/core/src/agents/runtime/runtimeSelection.js';
import { admitAgentExecution, agentAdmissionKeys, type AdmissionRunnerHooks, type AgentExecutionHold } from '../packages/core/src/agents/agentRunAdmission.js';
import { AgentRunnerAtLimitError, AgentRunnerUsage, AgentRunnerUsageLostError, type AgentRunnerUsageGone } from '../packages/core/src/agents/agentRunnerUsage.js';
import { flyRuntimeAdmission } from '../packages/core/src/agents/runtime/fly/flyAdmission.js';
import { FlyRunnerCapacity } from '../packages/core/src/agents/runtime/fly/flyRunnerCapacity.js';
import { startFlyLogin } from '../packages/core/src/agents/runtime/fly/flyLogin.js';
import { buildLayer, DEFAULT_FLY_PACKAGE_IMAGE_TIMINGS } from '../packages/core/src/agents/runtime/fly/imageBuilder.js';
import { createWithinMachineLimit } from '../packages/core/src/agents/runtime/fly/machineLimit.js';
import type { FlyConfig } from '../packages/core/src/agents/runtime/fly/config.js';
import type { AgentAdmissionNesting } from '../packages/core/src/agents/agentRunNesting.js';
import { FakeSpriteOrganization } from './helpers/fakeSprites.ts';

const GIB = 1024 ** 3;
const binary = process.env.PROPR_TEST_REDIS_SERVER || 'redis-server';
const available = spawnSync(binary, ['--version']).status === 0;
const integration = { skip: !available && 'redis-server required', timeout: 60_000 };
let redis: Redis;
let server: ChildProcess | undefined;
const data = mkdtempSync(path.join(tmpdir(), 'runner-limits-'));
const previous = { ...process.env };

before(async () => {
    if (!available) return;
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    server = spawn(binary, ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
    redis = new Redis({ host: '127.0.0.1', port, retryStrategy: () => 20 });
    redis.on('error', () => {});
    await redis.ping();
});

after(() => {
    redis?.disconnect();
    server?.kill('SIGTERM');
    rmSync(data, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
});

test('the effective limit is the lower of the inferred and the operator limit; neither means unlimited', () => {
    assert.equal(effectiveAgentRunnerLimit(4, 2), 2);
    assert.equal(effectiveAgentRunnerLimit(2, 4), 2);
    assert.equal(effectiveAgentRunnerLimit(null, 3), 3);
    assert.equal(effectiveAgentRunnerLimit(5, undefined), 5);
    assert.equal(effectiveAgentRunnerLimit(null, undefined), undefined);
    assert.equal(effectiveAgentRunnerLimit(0, 2), 0);
});

test('Docker infers its limit from the CPUs and memory docker info reports, divided by the per-run limits', () => {
    const env = { AGENT_CONTAINER_CPU_LIMIT: '2', AGENT_CONTAINER_MEMORY_LIMIT: '4g' };
    // CPU-bound: 8 CPUs / 2 = 4, 64 GiB / 4 GiB = 16.
    const cpuBound = dockerCapacityFromResources({ cpus: 8, memoryBytes: 64 * GIB }, env);
    assert.equal(cpuBound.limit, 4);
    assert.match(cpuBound.source, /docker info: 8 CPUs \/ 2 per run \(AGENT_CONTAINER_CPU_LIMIT\) = 4/);
    assert.match(cpuBound.source, /64 GiB \/ 4g per run \(AGENT_CONTAINER_MEMORY_LIMIT\) = 16/);
    // Memory-bound, as on a Docker Desktop VM with little memory assigned: 16 CPUs, 7.7 GiB / 4 GiB = 1.
    assert.equal(dockerCapacityFromResources({ cpus: 16, memoryBytes: 7.7 * GIB }, env).limit, 1);
    // Fractional CPU limits divide exactly; a daemon smaller than one run still holds one.
    assert.equal(dockerCapacityFromResources({ cpus: 8, memoryBytes: 64 * GIB }, { AGENT_CONTAINER_CPU_LIMIT: '0.1', AGENT_CONTAINER_MEMORY_LIMIT: '512m' }).limit, 80);
    assert.equal(dockerCapacityFromResources({ cpus: 1, memoryBytes: 2 * GIB }, env).limit, 1);
    // Without AGENT_CONTAINER_CPU_LIMIT the per-run default is the launch default, min(4, the worker's CPUs).
    assert.equal(dockerCapacityFromResources({ cpus: 12, memoryBytes: 64 * GIB }, {}, 12).limit, 3);
});

test('without AGENT_CONTAINER_CPU_LIMIT Docker divides by the quota launch applies, taken from the worker CPUs, not the daemon CPUs', () => {
    // A worker restricted to two CPUs launches containers with --cpus 2, so an
    // eight-CPU daemon with memory for four runs holds four, not two.
    const launched = resolveAgentContainerResources({}, 2);
    assert.equal(launched.cpus, '2');
    const capacity = dockerCapacityFromResources({ cpus: 8, memoryBytes: 24 * GIB }, {}, 2);
    assert.equal(capacity.limit, 4);
    assert.match(capacity.source, /8 CPUs \/ 2 per run \(AGENT_CONTAINER_CPU_LIMIT\) = 4/);
    // A worker with more CPUs than the daemon still uses the launch default (capped at four).
    assert.equal(dockerCapacityFromResources({ cpus: 2, memoryBytes: 64 * GIB }, {}, 16).limit, 1);
    // With no override, the divisor is whatever launch resolves on this machine.
    const here = resolveAgentContainerResources({});
    assert.equal(dockerCapacityFromResources({ cpus: 64, memoryBytes: 1024 * GIB }, {}).limit, Math.floor(64 / Number(here.cpus)));
});

test('the Docker runner reads docker info once, caches it, refreshes it on a timer and keeps the last reading on failure', async () => {
    let reads = 0;
    let fail = false;
    let cpus = 8;
    const probe = new DockerCapacityProbe({ AGENT_CONTAINER_CPU_LIMIT: '2', AGENT_CONTAINER_MEMORY_LIMIT: '1g' }, async () => {
        reads++;
        if (fail) throw new Error('daemon unreachable');
        return { cpus, memoryBytes: 64 * GIB };
    }, 20);
    const runtime = new DockerRuntime(undefined, process.env, probe);
    try {
        assert.equal((await runtime.capacity()).limit, 4);
        assert.equal((await runtime.capacity()).limit, 4);
        assert.equal(reads, 1, 'cached between refreshes');
        cpus = 4;
        const end = Date.now() + 5000;
        while ((await runtime.capacity()).limit !== 2) { assert.ok(Date.now() < end, 'refreshed on the timer'); await delay(10); }
        fail = true;
        const failedAt = reads;
        while (reads < failedAt + 2) await delay(10);
        assert.equal((await runtime.capacity()).limit, 2, 'a failed refresh keeps the last reading');
    } finally { await runtime.close(); }
    const unreachable = new DockerCapacityProbe({}, async () => { throw new Error('no daemon'); });
    const capacity = await unreachable.capacity();
    unreachable.close();
    assert.equal(capacity.limit, null);
    assert.match(capacity.source, /docker info unavailable: no daemon/);
});

test('Fly Machines infers its limit from PROPR_FLY_MACHINES_MAX and is unlimited without it', async () => {
    const base = { PROPR_FLY_API_TOKEN: 'token', PROPR_FLY_APP: 'agents', PROPR_FLY_IMAGE: 'registry.fly.io/agents:latest' };
    const unlimited = await new FlyMachinesRuntime({} as MachinesApi, base, async () => []).capacity();
    assert.deepEqual(unlimited, { limit: null, source: 'unlimited: PROPR_FLY_MACHINES_MAX is not set' });
    const capped = await new FlyMachinesRuntime({} as MachinesApi, { ...base, PROPR_FLY_MACHINES_MAX: '3' }, async () => []).capacity();
    assert.deepEqual(capped, { limit: 3, source: 'PROPR_FLY_MACHINES_MAX (3)' });
});

test('Sprites infers its limit from the task pool size: the Redis override within the token maximum, else PROPR_SPRITES_MAX', async () => {
    // Without a token (or before the pool is reachable): the environment's pool size.
    assert.equal((await new SpritesRuntime(undefined, { PROPR_SPRITES_MAX: '4', PROPR_SPRITES_TOKEN_MAX: '10' }).capacity()).limit, 4);
    assert.equal((await new SpritesRuntime(undefined, { PROPR_SPRITES_MAX: '9', PROPR_SPRITES_TOKEN_MAX: '5' }).capacity()).limit, 4, 'the token maximum less the login Sprite');

    const store = new RedisMock();
    const env = { PROPR_SPRITES_MAX: '2', PROPR_SPRITES_TOKEN_MAX: '6', DATA_DIR: data, PROPR_INSTANCE_ID: 'limits' };
    const inventory = await SpriteInventory.open(new FakeSpriteOrganization(), env, store as never);
    try {
        assert.deepEqual(await inventory.capacity(), { limit: 2, source: 'task pool size 2 (PROPR_SPRITES_MAX or the default)', used: 0 });
        await store.set(spriteTaskPoolSizeKey(spritePoolKey('limits')), '3');
        const raised = await inventory.capacity();
        assert.equal(raised.limit, 3);
        assert.match(raised.source, /task pool size 3 \(Settings\)/);
        await store.set(spriteTaskPoolSizeKey(spritePoolKey('limits')), '20');
        const capped = await inventory.capacity();
        assert.equal(capped.limit, 5);
        assert.match(capped.source, /capped at 5 by PROPR_SPRITES_TOKEN_MAX 6/);
    } finally { await inventory.close(); store.disconnect(); }
});

test('PROPR_FLY_MACHINES_MAX seeds the built-in Fly runner\'s operator limit; the effective limit takes the lower', async () => {
    const saved = process.env.PROPR_FLY_MACHINES_MAX;
    process.env.PROPR_FLY_MACHINES_MAX = '5';
    try {
        assert.equal(agentRunners().find(runner => runner.id === 'fly-machines')?.limit, 5);
        assert.equal(agentRunners().find(runner => runner.id === 'docker')?.limit, undefined);
        const inferred = (limit: number | null) => ({ capacity: async () => ({ limit, source: 'test' }) });
        assert.equal(await effectiveAgentRunnerLimitOf({ id: 'docker' }, inferred(6)), 6);
        assert.equal(await effectiveAgentRunnerLimitOf({ id: 'docker', limit: 2 }, inferred(6)), 6, 'the runner\'s current definition is read, not a stale copy');
        setAgentRunnerDefinitions([{ id: 'gpu', kind: 'docker', settings: {}, enabled: true, limit: 2 }]);
        assert.equal(await effectiveAgentRunnerLimitOf({ id: 'gpu' }, inferred(6)), 2);
        assert.equal(await effectiveAgentRunnerLimitOf({ id: 'gpu' }, inferred(1)), 1);
        assert.equal(await effectiveAgentRunnerLimitOf({ id: 'gpu' }, inferred(null)), 2);
        // An operator change applies to the next acquire of a reference already handed out.
        const ref = effectiveAdmissionRunnerRef({ id: 'gpu', limit: 2 }, inferred(6));
        assert.equal(await ref.refreshLimit!(), 2);
        setAgentRunnerDefinitions([{ id: 'gpu', kind: 'docker', settings: {}, enabled: true, limit: 1 }]);
        assert.equal(await ref.refreshLimit!(), 1);
    } finally {
        setAgentRunnerDefinitions([]);
        if (saved === undefined) delete process.env.PROPR_FLY_MACHINES_MAX; else process.env.PROPR_FLY_MACHINES_MAX = saved;
    }
});

test('an admitted Fly run\'s Machine is charged to its holder; a Machine kept past the run takes a usage entry first', async () => {
    const taken: Array<{ name: string; force?: boolean }> = [];
    const released: string[] = [];
    const usage: FlyMachineUsage = {
        async take(name, { force }) { taken.push({ name, force }); return () => { released.push(name); }; },
    };
    let gone = false;
    const api = { gone: async () => gone, destroy: async () => {}, find: async () => undefined } as unknown as MachinesApi;
    const config = { app: 'agents', maxMachines: 1, credentialRetention: 0, usage };
    const slot = new FlyMachineSlot(api, config, 'propr-run', { run: 'run', holder: true });
    await slot.acquire(AbortSignal.timeout(1000));
    assert.deepEqual(taken, [], 'the admission holder is the slot');
    await slot.releaseUndeleted('machine-1');
    assert.deepEqual(taken, [{ name: 'propr-run', force: true }], 'counted before the holder is released');
    gone = true;
    const end = Date.now() + 5000;
    while (!released.length) { assert.ok(Date.now() < end); await delay(10); }
    assert.deepEqual(released, ['propr-run'], 'freed once Fly confirms the Machine gone');

    // A run that never created a Machine leaves nothing behind.
    const unused = new FlyMachineSlot(api, config, 'propr-unused', { run: 'unused', holder: true });
    await unused.acquire(AbortSignal.timeout(1000));
    await unused.releaseUndeleted(undefined);
    assert.equal(taken.length, 1);

    // Build Machines of an admitted run never wait; others take a gated entry.
    const build = new FlyMachineSlot(api, config, 'propr-build-1', { run: 'propr-build-1', force: true });
    await build.acquire(AbortSignal.timeout(1000));
    const login = new FlyMachineSlot(api, config, 'propr-login-1', { run: 'agent-login' });
    await login.acquire(AbortSignal.timeout(1000));
    assert.deepEqual(taken.slice(1), [{ name: 'propr-build-1', force: true }, { name: 'propr-login-1', force: false }]);
});

test('a kept Fly Machine whose usage entry could not be recorded keeps its holder charged until the entry is recorded', async () => {
    let outage = true;
    const taken: string[] = [];
    const released: string[] = [];
    const usage: FlyMachineUsage = {
        async take(name) {
            if (outage) throw new Error('Redis connection lost');
            taken.push(name);
            return () => { released.push(name); };
        },
    };
    let gone = false;
    let destroyFails = true;
    const api = {
        gone: async () => gone, find: async () => undefined,
        destroy: async () => { if (destroyFails) throw new Error('Fly API unavailable'); },
    } as unknown as MachinesApi;
    const config = { app: 'agents', maxMachines: 1, credentialRetention: 0, usage };
    const admission = flyRuntimeAdmission(() => api, () => 'agents');

    // Kept for recovery, its registration fails: cleanup still settles, but the handoff stays pending.
    const kept = new FlyMachineSlot(api, config, 'propr-kept-run', { run: 'kept', holder: true });
    await kept.acquire(AbortSignal.timeout(1000));
    await kept.releaseUndeleted('machine-1');
    assert.deepEqual(taken, []);
    // Redis is back by settlement: the handoff is retried before the holder is released.
    outage = false;
    await admission.confirmExecutionGone!('propr-kept-run');
    assert.deepEqual(taken, ['propr-kept-run'], 'counted by its own entry before the holder goes');
    await confirmFlyMachineHandoff('propr-kept-run');
    assert.deepEqual(taken, ['propr-kept-run'], 'retried once');
    gone = true;
    const end = Date.now() + 5000;
    while (!released.length) { assert.ok(Date.now() < end); await delay(10); }
    assert.deepEqual(released, ['propr-kept-run'], 'freed once Fly confirms the Machine gone');

    // Still unreachable at settlement: the holder must not be released (settlement abandons it to recovery).
    outage = true;
    const stranded = new FlyMachineSlot(api, config, 'propr-stranded-run', { run: 'stranded', holder: true });
    await stranded.acquire(AbortSignal.timeout(1000));
    await stranded.releaseUndeleted('machine-2');
    await assert.rejects(admission.confirmExecutionGone!('propr-stranded-run'), /stays charged/);

    // A failed deletion whose registration fails is retried the same way at settlement.
    gone = false;
    const deleting = new FlyMachineSlot(api, config, 'propr-deleting-run', { run: 'deleting', holder: true });
    await deleting.acquire(AbortSignal.timeout(1000));
    await assert.rejects(deleting.destroy('machine-3'), /Fly API unavailable/);
    outage = false;
    await admission.confirmExecutionGone!('propr-deleting-run');
    assert.deepEqual(taken, ['propr-kept-run', 'propr-deleting-run']);
    // The background deletion that then succeeds frees the entry.
    destroyFails = false;
    await deleting.destroy('machine-3');
    assert.deepEqual(released, ['propr-kept-run', 'propr-deleting-run']);

    // A Machine deleted before settlement leaves no pending handoff.
    outage = true;
    destroyFails = true;
    const recovered = new FlyMachineSlot(api, config, 'propr-recovered-run', { run: 'recovered', holder: true });
    await recovered.acquire(AbortSignal.timeout(1000));
    await assert.rejects(recovered.destroy('machine-4'));
    destroyFails = false;
    await recovered.destroy('machine-4');
    await admission.confirmExecutionGone!('propr-recovered-run');
});

/** A runner whose executions are removed at once. */
function hooks(identity: string): AdmissionRunnerHooks {
    return { identity: async () => identity, assertEmpty: async () => {}, remove: async () => {} };
}

async function admit(instance: string, runner: { id: string; refreshLimit: () => number | undefined }, options: { signal?: AbortSignal; onWaiting?: (reason: string) => void; nesting?: AgentAdmissionNesting } = {}) {
    return admitAgentExecution({ config: { instance, limit: 10 }, runner, hooks: hooks(`${runner.id}:identity`), client: redis, pollMs: 10, ownRemoval: 'caller', nesting: {}, ...options });
}

test('lowering a runner limit below its running count stops no run and admits none until the count is under it', integration, async () => {
    let limit = 2;
    const runner = { id: 'fly-machines', refreshLimit: () => limit };
    const first = (await admit('lowered', runner))!;
    const second = (await admit('lowered', runner))!;
    await first.attach('propr-00000000-0000-0000-0000-000000000001');
    await second.attach('propr-00000000-0000-0000-0000-000000000002');
    limit = 1;
    const reasons: string[] = [];
    let admitted: AgentExecutionHold | null | undefined;
    const third = admit('lowered', runner, { onWaiting: reason => reasons.push(reason) }).then(hold => { admitted = hold; return hold; });
    const end = Date.now() + 5000;
    while (!reasons.length) { assert.ok(Date.now() < end, 'the third run waits'); await delay(10); }
    assert.deepEqual(reasons, ['runner_limit']);
    // Running work is never stopped: both holders stay live and renew.
    await first.confirmHeld();
    await second.confirmHeld();
    assert.equal(first.signal.aborted || second.signal.aborted, false);
    await first.finish();
    await delay(200);
    assert.equal(admitted, undefined, 'one run left is not under a limit of one');
    await second.finish();
    const hold = await third;
    assert.ok(hold);
    await hold.finish();
});

test('a raised limit admits a waiter on its next acquire, without a drain', integration, async () => {
    let limit = 1;
    const runner = { id: 'sprites', refreshLimit: () => limit };
    const first = (await admit('raised', runner))!;
    const reasons: string[] = [];
    const second = admit('raised', runner, { onWaiting: reason => reasons.push(reason) });
    const end = Date.now() + 5000;
    while (!reasons.length) { assert.ok(Date.now() < end); await delay(10); }
    limit = 2;
    const hold = (await second)!;
    await hold.finish();
    await first.finish();
});

test('the Fly Machines limit is shared through the ledger: build and kept Machines of any worker count against it', integration, async t => {
    const instance = 'fly-shared';
    let limit = 2;
    const runner = { id: 'fly-machines', refreshLimit: () => limit };
    // Two workers, each with its own usage set client and view of the limit.
    const workerA = new AgentRunnerUsage({ instance, runner: 'fly-machines', limit: () => limit, client: redis, pollMs: 10 });
    const cancelLogin = new AbortController();
    let loginAttempts = 0;
    const workerB = new AgentRunnerUsage({ instance, runner: 'fly-machines', client: redis, pollMs: 10, limit: () => {
        if (++loginAttempts === 2) cancelLogin.abort(new Error('login cancelled'));
        return limit;
    } });
    const cancelWait = new AbortController();
    let waiting: Promise<AgentExecutionHold | null> | undefined;
    let run: AgentExecutionHold | null = null;
    try {
        // Worker A has a build Machine running and an agent run admitted: the runner is full for worker B.
        const build = await workerA.take('propr-build-1');
        run = await admit(instance, runner);
        assert.ok(run);
        assert.equal(await workerB.count(), 1);
        const firstRefusal = Promise.withResolvers<string>();
        const retried = Promise.withResolvers<void>();
        let remainingPolls = 0;
        let lastReason: string | undefined;
        waiting = admit(instance, { ...runner, refreshLimit: () => {
            if (remainingPolls > 0 && --remainingPolls === 0) retried.resolve();
            return limit;
        } }, { signal: AbortSignal.any([cancelWait.signal, t.signal]), onWaiting: reason => {
            lastReason = reason;
            firstRefusal.resolve(reason);
        } });
        const admitted = waiting.then(() => 'admitted' as const);
        assert.equal(await Promise.race([firstRefusal.promise, admitted]), 'runner_limit');
        // A login Machine also gets refused: only a second take attempt triggers the cancellation.
        await assert.rejects(workerB.take('propr-login-1', { signal: AbortSignal.any([cancelLogin.signal, t.signal]) }), /login cancelled/);
        // The admitted run settles, but its Machine is kept for recovery: it counts until it is gone.
        const kept = await workerA.take('propr-run-1', { force: true });
        await run.finish();
        // finish() fences then releases its holder. A poll between the two may correctly report
        // "recovering". Two new limit reads prove that a complete post-finish acquire was refused.
        remainingPolls = 2;
        assert.notEqual(await Promise.race([retried.promise, admitted]), 'admitted', 'the build and kept Machine still fill the runner');
        assert.equal(lastReason, 'runner_limit');
        assert.equal(await workerB.count(), 2);
        build();
        const next = await waiting;
        assert.ok(next);
        kept();
        await next.finish();
        // A forced entry never waits, even over the limit.
        limit = 0;
        (await workerB.take('propr-build-2', { force: true }))();
    } finally {
        cancelWait.abort();
        await waiting?.then(hold => hold?.finish(), () => {});
        await run?.finish();
        workerA.close();
        workerB.close();
    }
    assert.equal(await redis.hlen(agentAdmissionKeys(instance)[0]), 0);
});

test('a usage entry whose worker stopped keeps counting until another worker adopts it and Fly confirms its Machine gone', integration, async () => {
    const instance = 'fly-adopted';
    const runner = { id: 'fly-machines', refreshLimit: () => 1 };
    // Worker A keeps a Machine past its run for recovery, then stops (its renewals end with it).
    const workerA = new AgentRunnerUsage({ instance, runner: 'fly-machines', limit: () => 1, client: redis, leaseMs: 200, pollMs: 10 });
    await workerA.take('propr-kept', { force: true });
    workerA.close();
    await delay(400);
    // Its lease has expired, but the Machine may still exist: the entry still fills the runner.
    const workerB = new AgentRunnerUsage({ instance, runner: 'fly-machines', limit: () => 1, client: redis, leaseMs: 200, pollMs: 10 });
    try {
        assert.equal(await workerB.count(), 1);
        const reasons: string[] = [];
        let admitted: AgentExecutionHold | null | undefined;
        const waiting = admit(instance, runner, { onWaiting: reason => reasons.push(reason) }).then(hold => { admitted = hold; return hold; });
        const end = Date.now() + 5000;
        while (!reasons.length) { assert.ok(Date.now() < end); await delay(10); }
        assert.deepEqual(reasons, ['runner_limit']);
        // Worker B adopts the entry and renews it while Fly still reports the Machine.
        let gone = false;
        const checked: string[] = [];
        workerB.reconcileWith(async name => { checked.push(name); return gone; }, 50);
        while (!checked.length) { assert.ok(Date.now() < end); await delay(10); }
        await delay(400);
        assert.equal(admitted, undefined, 'an adopted entry counts for as long as its Machine exists');
        assert.equal(await workerB.count(), 1);
        assert.deepEqual(await redis.zrangebyscore(`${agentAdmissionKeys(instance)[0].replace(/:holders$/, '')}:usage:fly-machines`, '-inf', Date.now() - 1000), [], 'renewed by its adopter');
        // Fly confirms it gone: the adopter frees it and the waiting run is admitted.
        gone = true;
        const hold = (await waiting)!;
        assert.equal(await workerB.count(), 0);
        await hold.finish();
    } finally {
        workerB.close();
    }
});

test('an adopted Fly Machine counts as gone only once Fly reports it destroyed, or none is found after the lost-create window', async () => {
    const window = retainedMachineChecks.lostCreateWindowMs;
    let found: string | undefined = 'machine-1';
    let destroyed = false;
    const api = { find: async () => found, gone: async () => destroyed } as Pick<MachinesApi, 'find' | 'gone'>;
    assert.equal(await flyMachineNameGone(api, 'propr-kept', Date.now()), false);
    destroyed = true;
    assert.equal(await flyMachineNameGone(api, 'propr-kept', Date.now()), true);
    found = undefined;
    assert.equal(await flyMachineNameGone(api, 'propr-kept', Date.now()), false, 'a create still in flight may not be listed yet');
    assert.equal(await flyMachineNameGone(api, 'propr-kept', Date.now() - window), true);
    const failing = { find: async () => { throw new Error('Fly unavailable'); }, gone: async () => true } as Pick<MachinesApi, 'find' | 'gone'>;
    await assert.rejects(flyMachineNameGone(failing, 'propr-kept', 0), /Fly unavailable/, 'a failed lookup is no evidence of absence');
});

test('a nested Fly run charged under its parent\'s runner slot takes its own Machine capacity, refused at once when the runner is full', integration, async () => {
    const instance = 'fly-nested';
    let limit = 1;
    const runner = { id: 'fly-machines', refreshLimit: () => limit };
    const usage = new AgentRunnerUsage({ instance, runner: 'fly-machines', limit: () => limit, client: redis, pollMs: 10 });
    const api = { gone: async () => true, destroy: async () => {}, find: async () => undefined } as unknown as MachinesApi;
    const config = { app: 'agents', maxMachines: 1, credentialRetention: 0, usage };
    try {
        const parent = (await admit(instance, runner, { nesting: { register: 'goal:parent' } }))!;
        assert.equal(parent.runnerShared, false);
        // Same runner: admitted under the parent's slot, without the runner limit.
        const child = (await admit(instance, runner, { nesting: { parent: 'goal:parent' } }))!;
        assert.equal(child.runnerShared, true);
        // Another runner's child is charged to that runner's own limit, not shared.
        const other = (await admit(instance, { id: 'sprites', refreshLimit: () => 5 }, { nesting: { parent: 'goal:parent' } }))!;
        assert.equal(other.runnerShared, false);
        await other.finish();
        // The parent's Machine fills the runner: the child's Machine is refused, not created and not queued behind its parent.
        const slot = new FlyMachineSlot(api, config, 'propr-child', { run: 'child', holder: !child.runnerShared, refuse: child.runnerShared });
        await assert.rejects(slot.acquire(AbortSignal.timeout(5000)), AgentRunnerAtLimitError);
        assert.equal(await usage.count(), 0);
        // With room, the child's Machine is counted beside its parent's holder, so the next top-level run waits.
        limit = 2;
        await slot.acquire(AbortSignal.timeout(5000));
        assert.equal(await usage.count(), 1);
        const reasons: string[] = [];
        const cancel = new AbortController();
        const waiting = admit(instance, runner, { signal: cancel.signal, onWaiting: reason => reasons.push(reason) });
        const end = Date.now() + 5000;
        while (!reasons.length) { assert.ok(Date.now() < end); await delay(10); }
        assert.deepEqual(reasons, ['runner_limit']);
        cancel.abort(new Error('cancelled'));
        await assert.rejects(waiting);
        await slot.destroy('machine-child');
        while (await usage.count()) { assert.ok(Date.now() < end + 5000); await delay(10); }
        await child.finish();
        await parent.finish();
    } finally {
        usage.close();
    }
});

test('a usage entry is adopted and freed only by a worker of the Fly app its Machine lives in', integration, async () => {
    const instance = 'fly-scoped';
    // Worker A keeps a Machine of app A, then stops.
    const workerA = new AgentRunnerUsage({ instance, runner: 'fly-machines', limit: () => 1, scope: () => 'app-a', client: redis, leaseMs: 200, pollMs: 10 });
    await workerA.take('propr-kept', { force: true });
    workerA.close();
    await delay(400);
    // Worker B, misconfigured with app B under the same runner, finds nothing of that name in its own app.
    let appB = 'app-b';
    const workerB = new AgentRunnerUsage({ instance, runner: 'fly-machines', limit: () => 1, scope: () => appB, client: redis, leaseMs: 200, pollMs: 10 });
    const checkedB: string[] = [];
    try {
        workerB.reconcileWith(async name => { checkedB.push(name); return true; }, 50);
        await delay(400);
        assert.deepEqual(checkedB, [], 'never adopted, never checked through another app');
        assert.equal(await workerB.count(), 1, 'still counted: absence in app B proves nothing about app A');
        // A worker of app A adopts it; the check is asked about app A.
        const workerC = new AgentRunnerUsage({ instance, runner: 'fly-machines', limit: () => 1, scope: () => 'app-a', client: redis, leaseMs: 200, pollMs: 10 });
        const checkedC: Array<[string, string]> = [];
        let gone = false;
        try {
            workerC.reconcileWith(async (name, _at, scope) => { checkedC.push([name, scope]); return gone; }, 50);
            const end = Date.now() + 5000;
            while (!checkedC.length) { assert.ok(Date.now() < end); await delay(10); }
            assert.deepEqual(checkedC[0], ['propr-kept', 'app-a']);
        } finally { workerC.close(); }
        // Worker C stops while Fly still reports the Machine; worker B is reconfigured to serve app A.
        appB = 'app-a';
        await delay(400);
        // Worker B now adopts the entry and frees it once Fly (in app A) confirms it gone.
        const end = Date.now() + 5000;
        while (await workerB.count()) { assert.ok(Date.now() < end, 'freed by a worker of its own app'); await delay(10); }
        assert.deepEqual(checkedB, ['propr-kept']);
    } finally { workerB.close(); }
});

test('an adopter serving another Fly app lets the entry go rather than checking it there', integration, async () => {
    const instance = 'fly-rescoped';
    const owner = new AgentRunnerUsage({ instance, runner: 'fly-machines', limit: () => 1, scope: () => 'app-a', client: redis, leaseMs: 200, pollMs: 10 });
    await owner.take('propr-kept', { force: true });
    owner.close();
    await delay(400);
    let app = 'app-a';
    const checked: string[] = [];
    const adopter = new AgentRunnerUsage({ instance, runner: 'fly-machines', limit: () => 1, scope: () => app, client: redis, leaseMs: 200, pollMs: 10 });
    try {
        adopter.reconcileWith(async name => { checked.push(name); return false; }, 50);
        const end = Date.now() + 5000;
        while (!checked.length) { assert.ok(Date.now() < end); await delay(10); }
        app = 'app-b';
        const seen = checked.length;
        await delay(400);
        assert.ok(checked.length <= seen + 1, 'no longer checked once this worker serves another app');
        assert.equal(await adopter.count(), 1);
    } finally { adopter.close(); }
});

test('the Fly reconciler searches only the entry\'s own app', async () => {
    let reconcile: AgentRunnerUsageGone | undefined;
    const ledger = { take: async () => Object.assign(() => {}, { confirm: async () => {} }), reconcileWith: (gone: AgentRunnerUsageGone) => { reconcile = gone; } };
    const env = { PROPR_FLY_API_TOKEN: 'token', PROPR_FLY_APP: 'app-b', PROPR_FLY_IMAGE: 'registry.fly.io/agents:latest' };
    const finds: string[] = [];
    const api = { find: async (name: string) => { finds.push(name); return undefined; }, gone: async () => true };
    const capacity = new FlyRunnerCapacity(env, { id: 'fly-machines' }, ledger, () => api);
    capacity.usage();
    assert.ok(reconcile);
    await assert.rejects(reconcile('propr-kept', 0, 'app-a'), /Fly app app-a, not app-b/);
    assert.deepEqual(finds, [], 'absence in app B is never looked up for an app A Machine');
    assert.equal(await reconcile('propr-kept', 0, 'app-b'), true);
    assert.deepEqual(finds, ['propr-kept']);
});

test('a worker that stalled past its usage lease cannot renew, confirm or remove the entry another worker took over', integration, async () => {
    const instance = 'fly-fenced';
    // Renewal runs every second at the earliest: a 200 ms lease lapses first, as if worker A were suspended.
    const workerA = new AgentRunnerUsage({ instance, runner: 'fly-machines', limit: () => 1, scope: () => 'agents', client: redis, leaseMs: 200, pollMs: 10 });
    const workerB = new AgentRunnerUsage({ instance, runner: 'fly-machines', limit: () => 1, scope: () => 'agents', client: redis, leaseMs: 200, pollMs: 10 });
    try {
        const login = await workerA.take('propr-login-1');
        await login.confirm();
        await delay(300);
        // Worker B adopts the expired entry and keeps it while Fly still may create the Machine.
        let gone = false;
        workerB.reconcileWith(async () => gone, 50);
        await delay(200);
        assert.equal(await workerB.count(), 1);
        // Worker A resumes: its reservation is no longer its own, so it creates nothing.
        await assert.rejects(login.confirm(), AgentRunnerUsageLostError);
        login();
        assert.equal(await workerB.count(), 1, 'the stale owner\'s release does not free the adopter\'s entry');
        // Fly confirms nothing exists: the adopter frees it; the stale owner's renewal never brings it back.
        gone = true;
        const end = Date.now() + 5000;
        while (await workerB.count()) { assert.ok(Date.now() < end); await delay(10); }
        const other = await workerB.take('propr-login-2');
        await delay(1300);
        assert.equal(await workerB.count(), 1, 'only the new reservation counts: no renewal recreated the old one');
        other();
    } finally {
        workerA.close();
        workerB.close();
    }
});

test('a removed usage entry is not recreated by its owner\'s renewal, and its owner cannot confirm it', integration, async () => {
    const instance = 'fly-removed';
    const usage = new AgentRunnerUsage({ instance, runner: 'fly-machines', limit: () => 1, scope: () => 'agents', client: redis, leaseMs: 3000, pollMs: 10 });
    try {
        const entry = await usage.take('propr-build-1');
        await redis.eval(`redis.call('ZREM', KEYS[1], ARGV[1]); redis.call('HDEL', KEYS[2], ARGV[1])`, 2,
            `${agentAdmissionKeys(instance)[0].replace(/:holders$/, '')}:usage:fly-machines`,
            `${agentAdmissionKeys(instance)[0].replace(/:holders$/, '')}:usage:fly-machines:owners`, 'propr-build-1');
        await assert.rejects(entry.confirm(), AgentRunnerUsageLostError);
        await delay(1200);
        assert.equal(await usage.count(), 0);
        entry();
    } finally { usage.close(); }
});

/** A usage set whose reservations this worker has lost: `confirm` rejects as after another worker's takeover. */
function lostUsage(taken: string[] = []): FlyMachineUsage {
    return {
        async take(name) {
            taken.push(name);
            return Object.assign(() => {}, { confirm: async () => { throw new AgentRunnerUsageLostError('fly-machines', name); } });
        },
    };
}

test('a login or build Machine is not created once its capacity slot was lost', async () => {
    const created: string[] = [];
    const api = { create: async (launch: { name: string }) => { created.push(launch.name); return 'm-1'; }, find: async () => undefined, gone: async () => true,
        destroy: async () => {}, exec: async () => ({ stdout: '', exit_code: 0 }) } as unknown as MachinesApi;
    const config: FlyConfig = { token: 'token', app: 'agents', image: 'registry.fly.io/agents:latest', bootTimeout: 2000, credentialRetention: 1,
        maxMachines: undefined, region: undefined, guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 1024 }, usage: lostUsage() };
    await assert.rejects(startFlyLogin(api, config, { agentType: 'claude', command: ['claude', 'auth', 'login'], directories: ['/home/node/.claude'],
        signal: new AbortController().signal }), AgentRunnerUsageLostError);
    await assert.rejects(buildLayer({ options: { api, config, packages: ['jq'], signal: new AbortController().signal, run: 'run' },
        timings: DEFAULT_FLY_PACKAGE_IMAGE_TIMINGS, baseImage: 'registry.fly.io/agents:latest', target: '/tmp/unused-layer' }), AgentRunnerUsageLostError);
    assert.deepEqual(created, [], 'no create request is sent under a lost slot');
    // Each retried create confirms again: a slot lost while Fly refused for its machine limit sends nothing more.
    await assert.rejects(createWithinMachineLimit(api, { name: 'propr-x' } as never, { context: {}, beforeCreate: async () => {
        throw new AgentRunnerUsageLostError('fly-machines', 'propr-x');
    } }), AgentRunnerUsageLostError);
    assert.deepEqual(created, []);
});

test('a Machine kept past its run is counted while the runner is unlimited, so a limit set later counts it', integration, async () => {
    const instance = 'fly-unlimited';
    let limit: number | undefined;
    const runner = { id: 'fly-machines', refreshLimit: () => limit };
    const usage = new AgentRunnerUsage({ instance, runner: 'fly-machines', limit: () => limit, scope: () => 'agents', client: redis, pollMs: 10 });
    const api = { gone: async () => false, destroy: async () => {}, find: async () => undefined } as unknown as MachinesApi;
    const config = { app: 'agents', maxMachines: undefined, credentialRetention: 0, usage };
    try {
        // An admitted run with no limit at all keeps its Machine for recovery, as does a login Machine.
        const run = (await admit(instance, runner))!;
        const slot = new FlyMachineSlot(api, config, 'propr-run', { run: 'run', holder: true });
        await slot.acquire(AbortSignal.timeout(1000));
        await slot.releaseUndeleted('machine-1');
        await run.finish();
        const login = new FlyMachineSlot(api, config, 'propr-login-1', { run: 'agent-login' });
        await login.acquire(AbortSignal.timeout(1000));
        await login.releaseUndeleted('machine-2');
        assert.equal(await usage.count(), 2, 'both counted although no limit applied');
        // The operator sets a limit of two while both Machines remain: the next run waits.
        limit = 2;
        const reasons: string[] = [];
        const cancel = new AbortController();
        const waiting = admit(instance, runner, { signal: cancel.signal, onWaiting: reason => reasons.push(reason) });
        const end = Date.now() + 5000;
        while (!reasons.length) { assert.ok(Date.now() < end); await delay(10); }
        assert.deepEqual(reasons, ['runner_limit']);
        cancel.abort(new Error('cancelled'));
        await assert.rejects(waiting);
    } finally { usage.close(); }
});
