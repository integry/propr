import assert from 'node:assert/strict';
import { admissionConfigurationIdentity } from '../packages/core/src/agents/agentRunAdmissionConfigState.js';
import { after, before, test, mock } from 'node:test';
import childProcess from 'node:child_process';
import { promisify } from 'node:util';
import { syncBuiltinESMExports } from 'node:module';
import { spawn, spawnSync, fork, type ChildProcess } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rename, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { Redis } from 'ioredis';
import { agentAdmissionKeys, agentAdmissionMetrics, agentAdmissionRunnersKey, prepareAdmittedAgent, resolveAgentRunAdmission, type AdmissionDocker, type AdmissionRunnerHooks } from '../packages/core/src/agents/agentRunAdmission.js';

const binary = process.env.PROPR_TEST_REDIS_SERVER || 'redis-server';
const available = spawnSync(binary, ['--version']).status === 0;
let root: string, redis: Redis, server: ChildProcess;
const children: ChildProcess[] = [];
const previous = { ...process.env };
async function until(check: () => Promise<boolean>, timeout = 15_000) {
    const end = Date.now() + timeout;
    while (!await check()) { if (Date.now() > end) assert.fail('Timed out'); await delay(20); }
}
async function writeRecord(directory: string, record: { id: string }) {
    const target = path.join(directory, `${record.id}.json`);
    await writeFile(target + '.tmp', JSON.stringify(record));
    await rename(target + '.tmp', target);
}
async function readRecords(directory: string) {
    const values = await Promise.all((await readdir(directory)).filter(f => f.endsWith('.json')).map(async file => {
        try { return JSON.parse(await readFile(path.join(directory, file), 'utf8')); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    }));
    return values.filter(Boolean);
}
before(async () => {
    if (!available) return;
    root = await mkdtemp(path.join(tmpdir(), 'agent-admission-'));
    const portServer = createServer();
    await new Promise<void>(resolve => portServer.listen(0, '127.0.0.1', resolve));
    const port = (portServer.address() as { port: number }).port;
    await new Promise<void>(resolve => portServer.close(() => resolve()));
    server = spawn(binary, ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
    redis = new Redis({ host: '127.0.0.1', port, retryStrategy: () => 20 });
    redis.on('error', () => {});
    await redis.ping();
    const bin = path.join(root, 'bin'); await mkdir(bin);
    await writeFile(path.join(bin, 'docker'), `#!${process.execPath}\n${await readFile('test/fixtures/agent-admission/docker.mjs', 'utf8')}`);
    await chmod(path.join(bin, 'docker'), 0o755);
    // The executor's legacy teardown uses an absolute Docker path. Route it
    // through this simulator too: no test may contact a real Docker daemon.
    const execFile = childProcess.execFile;
    const executable = (file: string) => file === '/usr/bin/docker' ? 'docker' : file;
    const replacement = Object.assign((file: string, ...args: unknown[]) =>
        Reflect.apply(execFile, childProcess, [executable(file), ...args]), {
        [promisify.custom]: (file: string, ...args: unknown[]) =>
            Reflect.apply(promisify(execFile), childProcess, [executable(file), ...args]),
    });
    mock.method(childProcess, 'execFile', replacement);
    syncBuiltinESMExports();
    Object.assign(process.env, { REDIS_HOST: '127.0.0.1', REDIS_PORT: String(port), PATH: `${bin}:${process.env.PATH}`, PROPR_DEMO_MODE: 'true' });
});
after(async () => {
    mock.restoreAll();
    syncBuiltinESMExports();
    for (const child of children) child.kill('SIGKILL');
    redis?.disconnect(); server?.kill('SIGTERM');
    // The Docker executor's import graph opens the database pool; its reaper
    // interval would otherwise keep this file alive until the unit timeout.
    if (available) await (await import('../packages/core/src/db/connection.js')).closeConnection();
    if (root) await rm(root, { force: true, recursive: true });
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
});
const integration = { skip: !available && 'redis-server required', timeout: 90_000 };

test('Hosted entitlement is authoritative; self-hosted keeps existing behavior unless opted in', () => {
    assert.equal(resolveAgentRunAdmission({ WORKER_CONCURRENCY: '2', CONFIG_REPO: 'a/b' }), null);
    for (const limit of [2, 6, 12]) {
        assert.deepEqual(resolveAgentRunAdmission({ PROPR_FLEET_CONTROL_SECRET: 'configured', PROPR_INSTANCE_ID: 'fleet', WORKER_CONCURRENCY: String(limit), CONFIG_REPO: 'a/b', PROPR_AGENT_RUN_LIMIT: '100' }), { instance: 'fleet', limit });
    }
    for (const value of [undefined, '', 'bad', '2workers', '0', '-1', '3', '6.5']) {
        assert.throws(() => resolveAgentRunAdmission({ PROPR_FLEET_CONTROL_SECRET: 'configured', PROPR_INSTANCE_ID: 'fleet', WORKER_CONCURRENCY: value }));
    }
    for (const generation of ['', '-1', '1.5', 'NaN', '9007199254740992']) {
        assert.throws(() => resolveAgentRunAdmission({ PROPR_AGENT_RUN_LIMIT: '2', PROPR_INSTANCE_ID: 'self', PROPR_AGENT_RUN_GENERATION: generation }), /GENERATION/);
    }
    assert.deepEqual(resolveAgentRunAdmission({ PROPR_FLEET_CONTROL_SECRET: 'configured', PROPR_INSTANCE_ID: 'fleet', WORKER_CONCURRENCY: '6', PROPR_AGENT_RUN_GENERATION: '1' }), { instance: 'fleet', limit: 6, generation: 1 });
    assert.throws(() => resolveAgentRunAdmission({ PROPR_AGENT_RUN_LIMIT: '2' }), /INSTANCE_ID/);
    assert.deepEqual(resolveAgentRunAdmission({ PROPR_AGENT_RUN_LIMIT: '1', PROPR_INSTANCE_ID: 'self' }), { instance: 'self', limit: 1 });
});

function lifecycle() {
    let count = 0;
    const alive = new Set<string>();
    const removed: string[] = [];
    const runtime: AdmissionDocker = {
        daemon: async () => 'test',
        assertEmpty: async () => {},
        create: async () => { const id = `container-${++count}`; alive.add(id); return id; },
        remove: async id => { alive.delete(id); removed.push(id); },
    };
    return { runtime, alive, removed };
}

test('Redis contention, waiting cancellation, renewal, ownership fencing and instance isolation', integration, async () => {
    const { runtime, alive } = lifecycle();
    const options = { client: redis, docker: runtime, config: { instance: 'unit-contention', limit: 2 }, leaseMs: 300, pollMs: 10 };
    const first = await prepareAdmittedAgent(['run', 'agent'], options);
    const second = await prepareAdmittedAgent(['run', 'agent'], options);
    assert.equal(alive.size, 2);
    const abort = new AbortController();
    const waiter = prepareAdmittedAgent(['run', 'agent'], { ...options, signal: abort.signal });
    const rejected = assert.rejects(waiter, /cancel/);
    await until(async () => (await agentAdmissionMetrics(redis, options.config.instance)).waiting === 1);
    await delay(400); // Multiple renewals; holders must not expire into reusable slots.
    assert.equal(alive.size, 2);
    abort.abort(new Error('cancel')); await rejected;
    assert.equal((await agentAdmissionMetrics(redis, options.config.instance)).waiting, 0);
    await first!.finish();
    const third = await prepareAdmittedAgent(['run', 'agent'], options);
    await first!.finish(); // stale/repeated release cannot release the replacement.
    assert.equal((await agentAdmissionMetrics(redis, options.config.instance)).running, 2);
    const isolated = await prepareAdmittedAgent(['run', 'agent'], { ...options, config: { instance: 'other-instance', limit: 1 } });
    await isolated!.finish(); await second!.finish(); await third!.finish();
    assert.equal(alive.size, 0);
});

test('expired holder is removed before reuse; failed removal retains capacity; stale attach cannot start', integration, async () => {
    const { runtime, alive, removed } = lifecycle();
    const config = { instance: 'crash', limit: 1 };
    const [key] = agentAdmissionKeys(config.instance);
    alive.add('crashed');
    await redis.set(agentAdmissionKeys(config.instance)[1], admissionConfigurationIdentity({ limit: 1 }));
    await redis.hset(agentAdmissionRunnersKey(config.instance), 'docker', 'test');
    await redis.hset(key, 'dead-owner', JSON.stringify({ state: 'running', deadline: 0, id: 'crashed' }));
    const failing = { ...runtime, remove: async () => { throw new Error('Docker unavailable'); } };
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: failing, config }), /Docker unavailable/);
    assert.equal(await redis.hlen(key), 1);
    const admitted = await prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: runtime, config });
    assert.equal(removed[0], 'crashed');
    assert.equal(await redis.hexists(key, 'dead-owner'), 0);
    await admitted!.finish();

    let created!: () => void, resume!: () => void;
    const arrived = new Promise<void>(resolve => { created = resolve; });
    const pause = new Promise<void>(resolve => { resume = resolve; });
    const lateCreate = { ...runtime, create: async () => { const id = await runtime.create([]); created(); await pause; return id; } };
    const stale = prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: lateCreate, config, leaseMs: 60_000 });
    const staleRejected = assert.rejects(stale, /lost before container start/);
    await arrived;
    const [[token, record]] = Object.entries(await redis.hgetall(key));
    await redis.hset(key, token, JSON.stringify({ ...JSON.parse(record), deadline: 0 }));
    const replacement = await prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: runtime, config });
    resume(); await staleRejected;
    assert.equal(await redis.hlen(key), 1, 'stale release does not touch replacement');
    await replacement!.finish(); assert.equal(alive.size, 0);
});

test('renewal loss stops physical container and fails closed when Redis is unavailable', integration, async () => {
    const { runtime, alive } = lifecycle();
    const config = { instance: 'loss', limit: 1 };
    const connection = new Redis({ host: '127.0.0.1', port: Number(process.env.REDIS_PORT), retryStrategy: () => null });
    const admitted = await prepareAdmittedAgent(['run', 'agent'], { client: connection, docker: runtime, config, leaseMs: 120 });
    connection.disconnect();
    await until(async () => admitted!.signal.aborted && alive.size === 0);
    await assert.rejects(admitted!.finish());
    assert.equal(await redis.hlen(agentAdmissionKeys(config.instance)[0]), 1, 'failure cannot silently free a slot');
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], { client: connection, docker: runtime, config }));
    await delay(150);
    const replacement = await prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: runtime, config });
    await replacement!.finish();
});

for (const limit of [2, 6, 12]) test(`physical Docker wrappers saturate ${limit} across processes and standard/native entrypoints`, integration, async () => {
    const directory = path.join(root, `docker-${limit}`); await mkdir(directory);
    const instance = `wrappers-${limit}`;
    const env = { ...process.env, PROPR_INSTANCE_ID: instance, PROPR_FLEET_CONTROL_SECRET: 'test-only-activation', WORKER_CONCURRENCY: String(limit), PROPR_TEST_ADMISSION_DOCKER: directory };
    const records = () => readRecords(directory);
    const startWorker = (kind: string) => {
        const child = fork(path.resolve('test/fixtures/agent-admission/worker.ts'), [kind], { env, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
        let stderr = ''; child.stderr?.on('data', chunk => { stderr += chunk; });
        const done = new Promise<void>((resolve, reject) => {
            child.on('message', message => { if (typeof message === 'object') reject(new Error(JSON.stringify(message))); });
            child.on('exit', code => code === 0 ? resolve() : reject(new Error(`fixture exit ${code}: ${stderr}`)));
        });
        void done.catch(() => {});
        children.push(child); return { child, done };
    };
    // Main tasks, planner/chat, indexing/relevance and background analysis all
    // converge on executeDockerCommand; native goal sessions use the second wrapper.
    const workers = Array.from({ length: limit }, (_, i) => startWorker(i % 3 === 0 ? 'native' : 'standard'));
    await until(async () => (await records()).filter(r => r.state === 'running').length === limit, 40_000);
    const waiter = startWorker('standard');
    await until(async () => (await agentAdmissionMetrics(redis, instance)).waiting === 1, 40_000);
    assert.equal((await records()).length, limit, 'N+1 cannot even create its container');
    const first = (await records())[0]; first.stop = true;
    await writeRecord(directory, first);
    await until(async () => (await readFile(path.join(directory, 'starts'), 'utf8')).trim().split('\n').length === limit + 1);
    assert.equal((await records()).filter(r => r.state === 'running').length, limit);
    for (const record of await records()) { record.stop = true; await writeRecord(directory, record); }
    await Promise.all([...workers, waiter].map(w => w.done));
    await until(async () => await redis.hlen(agentAdmissionKeys(instance)[0]) === 0);
});

test('release waits for confirmed physical exit, including cancellation cleanup', integration, async () => {
    const { runtime } = lifecycle();
    let removing!: () => void, allowRemoval!: () => void;
    const reached = new Promise<void>(resolve => { removing = resolve; });
    const paused = new Promise<void>(resolve => { allowRemoval = resolve; });
    let stopBlocked = true;
    const guarded = { ...runtime, remove: async (id: string) => { if (stopBlocked) { removing(); await paused; } await runtime.remove(id); } };
    const config = { instance: 'exit-confirmation', limit: 1 };
    const holder = await prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: guarded, config });
    const releasing = holder!.finish(); await reached;
    let started = false;
    const waiter = prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: guarded, config, pollMs: 10 }).then(value => { started = true; return value; });
    await delay(100); assert.equal(started, false);
    stopBlocked = false; allowRemoval(); await releasing;
    await (await waiter)!.finish();
});

test('physical wrappers handle waiting/running cancellation, fallback and holder process crash', integration, async () => {
    const directory = path.join(root, 'docker-lifecycle'); await mkdir(directory);
    const instance = 'wrapper-lifecycle';
    const env = { ...process.env, PROPR_INSTANCE_ID: instance, PROPR_AGENT_RUN_LIMIT: '1', PROPR_TEST_ADMISSION_DOCKER: directory };
    delete env.PROPR_FLEET_CONTROL_SECRET;
    const records = () => readRecords(directory);
    const launch = (kind = 'standard') => {
        const child = fork(path.resolve('test/fixtures/agent-admission/worker.ts'), [kind], { env, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        const messages: unknown[] = []; child.on('message', m => messages.push(m));
        const exit = new Promise<void>(resolve => child.once('exit', () => resolve()));
        children.push(child); return { child, messages, exit };
    };
    const holder = launch();
    await until(async () => (await records()).some(r => r.state === 'running'));
    const waiter = launch();
    await until(async () => (await agentAdmissionMetrics(redis, instance)).waiting === 1);
    waiter.child.send('cancel'); await waiter.exit;
    assert.match(JSON.stringify(waiter.messages), /cancel/);
    assert.equal((await records()).length, 1);
    holder.child.send('cancel'); await holder.exit;
    assert.match(JSON.stringify(holder.messages), /cancel/);
    assert.equal((await records()).length, 0);
    assert.equal(await redis.hlen(agentAdmissionKeys(instance)[0]), 0);

    const fallback = launch('fallback');
    for (let attempt = 0; attempt < 2; attempt++) {
        await until(async () => (await records()).some(r => r.state === 'running'));
        const [record] = await records(); record.stop = true;
        await writeRecord(directory, record);
        await until(async () => !(await records()).some(r => r.id === record.id));
    }
    await fallback.exit; assert.deepEqual(fallback.messages, ['done']);
    assert.equal(await redis.hlen(agentAdmissionKeys(instance)[0]), 0);

    const crashed = launch();
    await until(async () => (await records()).some(r => r.state === 'running'));
    const [old] = await records();
    crashed.child.kill('SIGKILL'); await crashed.exit;
    assert.equal((await records()).length, 1, 'Docker work survives its owner');
    const key = agentAdmissionKeys(instance)[0];
    const [[token, value]] = Object.entries(await redis.hgetall(key));
    // Advance only the persisted deadline to avoid a 30-second test sleep.
    await redis.hset(key, token, JSON.stringify({ ...JSON.parse(value), deadline: 0 }));
    const recovery = launch();
    await until(async () => (await records()).some(r => r.id !== old.id && r.state === 'running'));
    assert.equal((await records()).some(r => r.id === old.id), false);
    recovery.child.send('cancel'); await recovery.exit;
    assert.equal(await redis.hlen(key), 0);
});

test('conflicting entitlement/daemon configuration and Redis state loss fail closed', integration, async () => {
    const { runtime, alive } = lifecycle();
    const config = { instance: 'configuration-conflict', limit: 2 };
    const holder = await prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: runtime, config });
    const [[owner, record]] = Object.entries(await redis.hgetall(agentAdmissionKeys(config.instance)[0]));
    await redis.hset(agentAdmissionKeys(config.instance)[0], owner, JSON.stringify({ ...JSON.parse(record), deadline: 0 }));
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: runtime, config: { ...config, limit: 12 } }), /mismatch/);
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: { ...runtime, daemon: async () => 'other-daemon' }, config }), /mismatch/);
    assert.equal(alive.size, 1, 'mismatched processes cannot reap even expired holders');
    await holder!.finish();
    await redis.del(...agentAdmissionKeys(config.instance));
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: { ...runtime, assertEmpty: async () => { throw new Error('surviving Docker work'); } }, config }), /surviving Docker/);
});

test('protocol upgrade refuses legacy holders and requires a coordinated empty reset', integration, async () => {
    const { runtime, removed } = lifecycle();
    const config = { instance: 'protocol-upgrade', limit: 1, generation: 1 };
    const [holders, configKey] = agentAdmissionKeys(config.instance);
    const legacyIdentity = JSON.stringify({ limit: 1, daemon: 'test' });
    await redis.set(configKey, legacyIdentity);
    await redis.hset(holders, 'legacy-owner', JSON.stringify({ state: 'running', deadline: 0, id: 'legacy-container' }));
    const options = { client: redis, docker: runtime, config };
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], options), /mismatch/);
    assert.deepEqual(removed, [], 'new recovery must not touch legacy holders');
    assert.equal(await redis.hlen(holders), 1);
    // Simulate the old fleet completing its drain before all processes stop.
    await redis.hdel(holders, 'legacy-owner');
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], options), /mismatch/, 'an empty hash alone does not authorize protocol switching');
    assert.equal(await redis.get(configKey), legacyIdentity);
    // Operator resets only after the fleet is stopped and physical emptiness
    // is confirmed. Initialization also checks Docker before storing identity.
    await redis.del(configKey);
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], { ...options, docker: { ...runtime, assertEmpty: async () => { throw new Error('surviving Docker work'); } } }), /surviving Docker/);
    assert.equal(await redis.get(configKey), null);
    await (await prepareAdmittedAgent(['run', 'agent'], options))!.finish();
});

test('durable worker/planner cancellation is checked while waiting, without consuming its marker', integration, async () => {
    const { runWithPlannerAbortContext, buildPlannerAbortSignalKey } = await import('../packages/core/src/claude/docker/dockerAbortController.js');
    const { runtime } = lifecycle();
    const config = { instance: 'durable-cancel', limit: 1 };
    const options = { client: redis, docker: runtime, config, pollMs: 10 };
    const holder = await prepareAdmittedAgent(['run', 'agent'], options);
    for (const kind of ['worker', 'planner']) {
        const key = kind === 'worker' ? 'worker:abort:waiting-task' : buildPlannerAbortSignalKey('draft', 'run');
        const waiting = runWithPlannerAbortContext('draft', 'run', () => prepareAdmittedAgent(['run', 'agent'], { ...options, taskId: 'waiting-task' }));
        const rejected = assert.rejects(waiting, /aborted/);
        await until(async () => (await agentAdmissionMetrics(redis, config.instance)).waiting === 1);
        await redis.set(key, '1'); await rejected;
        assert.equal(await redis.get(key), '1'); await redis.del(key);
    }
    await holder!.finish();
});

test('Docker create errors cannot expose credential-bearing arguments', integration, async () => {
    const directory = path.join(root, 'docker-create-failure'); await mkdir(directory);
    process.env.PROPR_TEST_ADMISSION_DOCKER = directory;
    const config = { instance: 'create-failure', limit: 1 };
    await assert.rejects(prepareAdmittedAgent(['run', '-e', 'GITHUB_TOKEN=fixture-secret-value', 'fixture-fail-create'], { client: redis, config }), error => {
        assert.match(String(error), /could not create/);
        assert.ok(!String(error).includes('fixture-secret-value'));
        assert.equal((error as Error).cause, undefined);
        return true;
    });
    assert.equal(await redis.hlen(agentAdmissionKeys(config.instance)[0]), 0);
    delete process.env.PROPR_TEST_ADMISSION_DOCKER;
});

for (const [from, to] of [[2, 6], [6, 2]]) test(`generation transition ${from} -> ${to} drains and rejects stale launchers`, integration, async () => {
    const { runtime, alive } = lifecycle();
    const instance = `resize-${from}-${to}`;
    const oldConfig = { instance, limit: from };
    const nextConfig = { instance, limit: to, generation: 1 };
    const options = { client: redis, docker: runtime, leaseMs: 60_000 };
    // Generation-zero records under the same protocol migrate without operator Redis edits.
    const completed = await prepareAdmittedAgent(['run', 'agent'], { ...options, config: oldConfig });
    await completed!.finish();
    const next = await prepareAdmittedAgent(['run', 'agent'], { ...options, config: nextConfig });
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], { ...options, config: oldConfig }), /mismatch/);
    await next!.finish();
    // A repeated tier must never make the old generation valid again (ABA).
    const currentConfig = { instance, limit: from, generation: 2 };
    const active = await prepareAdmittedAgent(['run', 'agent'], { ...options, config: currentConfig });
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], { ...options, config: oldConfig }), /mismatch/, 'returning to the same tier does not revive generation zero');
    let created!: () => void, resume!: () => void;
    const reached = new Promise<void>(resolve => { created = resolve; });
    const paused = new Promise<void>(resolve => { resume = resolve; });
    const suspended = prepareAdmittedAgent(['run', 'agent'], { ...options, config: currentConfig, docker: { ...runtime, create: async (...args) => {
        const id = await runtime.create(...args); created(); await paused; return id;
    } } });
    const rejected = assert.rejects(suspended, /lost before container start/);
    await reached;
    let blockRemoval = true;
    const guarded = { ...runtime, remove: async (id: string) => { if (blockRemoval) throw new Error('removal blocked'); await runtime.remove(id); } };
    const latest = { instance, limit: to, generation: 3 };
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], { ...options, docker: guarded, config: latest }), /removal blocked/);
    assert.ok(Object.values(await redis.hgetall(agentAdmissionKeys(instance)[0])).some(value => JSON.parse(value).id === active!.id), 'failed removal retains the physical holder');
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], { ...options, config: currentConfig }), /mismatch/);
    blockRemoval = false;
    const replacement = await prepareAdmittedAgent(['run', 'agent'], { ...options, config: latest });
    resume(); await rejected;
    await active!.finish();
    assert.equal(alive.size, 1, 'stale cleanup cannot remove the replacement');
    const holders = [replacement!];
    for (let i = 1; i < to; i++) holders.push((await prepareAdmittedAgent(['run', 'agent'], { ...options, config: latest }))!);
    const controller = new AbortController();
    const waiter = prepareAdmittedAgent(['run', 'agent'], { ...options, config: latest, signal: controller.signal, pollMs: 10 });
    const cancelled = assert.rejects(waiter);
    await until(async () => (await agentAdmissionMetrics(redis, instance)).waiting === 1);
    assert.equal(alive.size, to, 'new entitlement is enforced after the drain');
    controller.abort(); await cancelled;
    await Promise.all(holders.map(holder => holder.finish()));
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], { ...options, config: oldConfig }), /mismatch/);
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], { ...options, config: nextConfig }), /mismatch/, 'same limit with a retired generation stays rejected');
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], { ...options, config: latest, docker: { ...runtime, daemon: async () => 'different' } }), /mismatch/);
});

test('caller Docker host/context and PATH apply to identity, create, start, readback and removal', integration, async () => {
    const directory = path.join(root, 'docker-context'); await mkdir(directory);
    const env = { ...process.env, PROPR_INSTANCE_ID: 'docker-context', PROPR_FLEET_CONTROL_SECRET: 'fixture', WORKER_CONCURRENCY: '2',
        PATH: '/fixture-parent-path-must-not-be-used', DOCKER_HOST: 'invalid-parent-host', DOCKER_CONTEXT: 'invalid-parent-context',
        PROPR_TEST_EXTRA_ENV: JSON.stringify({ PATH: process.env.PATH, DOCKER_HOST: 'fixture-host', DOCKER_CONTEXT: 'fixture-context',
            PROPR_TEST_ADMISSION_DOCKER: directory, PROPR_TEST_EXPECT_HOST: 'fixture-host', PROPR_TEST_EXPECT_CONTEXT: 'fixture-context' }) };
    const child = fork(path.resolve('test/fixtures/agent-admission/worker.ts'), ['standard'], { env, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    children.push(child);
    let error: unknown;
    child.on('message', message => { if (typeof message === 'object') error = message; });
    const done = new Promise<void>(resolve => child.once('exit', () => resolve()));
    await until(async () => { if (error) assert.fail(JSON.stringify(error)); return (await readdir(directory)).some(f => f.endsWith('.json')); }, 40_000);
    await until(async () => { try { return (await readFile(path.join(directory, 'starts'), 'utf8')).length > 0; } catch { return false; } });
    child.send('cancel'); await done;
    const commands = (await readFile(path.join(directory, 'commands'), 'utf8')).trim().split('\n');
    for (const command of ['info', 'create', 'start', 'ps', 'rm']) assert.ok(commands.includes(command), command);
    assert.equal(await redis.hlen(agentAdmissionKeys('docker-context')[0]), 0);
    assert.equal((await readdir(directory)).filter(f => f.endsWith('.json')).length, 0);
});

test('caller deadline expires in a saturated physical queue without task ownership or a late launch', integration, async () => {
    const { executeDockerCommand } = await import('../packages/core/src/claude/docker/dockerExecutor.js');
    const directory = path.join(root, 'deadline-queue'); await mkdir(directory);
    const saved = { ...process.env };
    const instance = 'deadline-queue';
    Object.assign(process.env, { PROPR_INSTANCE_ID: instance, PROPR_FLEET_CONTROL_SECRET: 'fixture', WORKER_CONCURRENCY: '2', PROPR_TEST_ADMISSION_DOCKER: directory });
    const { runtime } = lifecycle();
    const holders = await Promise.all(Array.from({ length: 2 }, () => prepareAdmittedAgent(['run', 'agent'], {
        client: redis, docker: { ...runtime, daemon: async () => 'test-daemon' }, config: { instance, limit: 2 }, leaseMs: 150,
    })));
    // The request deliberately has no signal or execution ownership.
    let settled = false;
    const started = Date.now();
    const request = executeDockerCommand('docker', ['run', '--rm', 'fixture-agent'], { timeout: 300 })
        .then(value => { settled = true; return value; }, error => { settled = true; throw error; });
    const rejected = assert.rejects(request, /Command timed out after 300ms/);
    try {
        await until(async () => (await agentAdmissionMetrics(redis, instance)).waiting === 1);
        await delay(600);
        assert.equal(settled, true, 'caller deadline must include the capacity wait');
        await rejected;
        assert.ok(Date.now() - started < 1500);
        assert.equal((await agentAdmissionMetrics(redis, instance)).waiting, 0);
        assert.equal((await agentAdmissionMetrics(redis, instance)).running, 2);
    } finally {
        await Promise.all(holders.map(holder => holder!.finish()));
        // On the unfixed implementation, release lets the abandoned request run
        // and eventually timeout, so the regression test cannot hang the suite.
        await rejected;
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
    }
    await delay(350);
    const commands = (await readFile(path.join(directory, 'commands'), 'utf8')).trim().split('\n');
    assert.ok(!commands.includes('create') && !commands.includes('start'), 'expired helpers never launch after capacity returns');
});

for (const mode of ['cancel', 'ownership', 'cancel-string', 'ownership-string', 'preserve']) test(`physical queue honors ${mode} within the caller budget`, integration, async () => {
    const { executeDockerCommand, runWithExecutionAbortSignal } = await import('../packages/core/src/claude/docker/dockerExecutor.js');
    const instance = `deadline-${mode}`;
    const directory = path.join(root, instance); await mkdir(directory);
    const saved = { ...process.env };
    Object.assign(process.env, { PROPR_INSTANCE_ID: instance, PROPR_FLEET_CONTROL_SECRET: 'fixture', WORKER_CONCURRENCY: '2', PROPR_TEST_ADMISSION_DOCKER: directory });
    const { runtime } = lifecycle();
    const holders = await Promise.all(Array.from({ length: 2 }, () => prepareAdmittedAgent(['run', 'agent'], {
        client: redis, docker: { ...runtime, daemon: async () => 'test-daemon' }, config: { instance, limit: 2 }, leaseMs: 150,
    })));
    const controller = new AbortController();
    const cancellation = mode.endsWith('-string') ? 'helper cancelled' : new Error('helper cancelled');
    const timeout = mode === 'preserve' ? 300 : 2000;
    const run = () => executeDockerCommand('docker', ['run', '--rm', 'fixture-agent'], {
        timeout, preserveOutputOnTimeout: true,
        // A local signal must not hide inherited ownership cancellation.
        signal: mode.startsWith('cancel') ? controller.signal : mode.startsWith('ownership') ? new AbortController().signal : undefined,
    });
    const request = mode.startsWith('ownership') ? runWithExecutionAbortSignal(controller.signal, run) : run();
    const result = mode !== 'preserve'
        ? assert.rejects(request, error => typeof cancellation === 'string' ? (error as Error).name === 'ExecutionAbortedError' : error === cancellation)
        : request.then(value => {
            assert.equal(value.timedOut, true);
            assert.equal(value.timeoutMs, timeout);
            assert.match(value.stderr, new RegExp(`timed out after ${timeout}ms`));
        });
    try {
        await until(async () => (await agentAdmissionMetrics(redis, instance)).waiting === 1);
        if (mode !== 'preserve') controller.abort(cancellation);
        await result;
        assert.equal((await agentAdmissionMetrics(redis, instance)).waiting, 0);
    } finally {
        await Promise.all(holders.map(holder => holder!.finish()));
        await result;
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
    }
    await delay(300);
    assert.equal((await readRecords(directory)).length, 0);
    const commands = (await readFile(path.join(directory, 'commands'), 'utf8')).trim().split('\n');
    assert.ok(!commands.includes('create') && !commands.includes('start'));
});

for (const cancel of [false, true]) test(`caller ${cancel ? 'cancellation' : 'deadline'} during create removes the ID without starting it`, integration, async () => {
    const { executeDockerCommand } = await import('../packages/core/src/claude/docker/dockerExecutor.js');
    const instance = `create-deadline-${cancel}`;
    const directory = path.join(root, instance); await mkdir(directory);
    const saved = { ...process.env };
    Object.assign(process.env, { PROPR_INSTANCE_ID: instance, PROPR_FLEET_CONTROL_SECRET: 'fixture', WORKER_CONCURRENCY: '2', PROPR_TEST_ADMISSION_DOCKER: directory });
    const controller = new AbortController();
    const request = executeDockerCommand('docker', ['run', '--rm', 'fixture-slow-create'], {
        timeout: cancel ? 5000 : 300, signal: controller.signal,
    });
    const rejected = assert.rejects(request, cancel ? /cancel during create/ : /timed out after 300ms/);
    try {
        await until(async () => (await readRecords(directory)).length === 1);
        if (cancel) controller.abort(new Error('cancel during create'));
        else await delay(320);
        assert.equal(await redis.hlen(agentAdmissionKeys(instance)[0]), 1, 'retain capacity while create is still settling');
        await writeFile(path.join(directory, 'release-create'), '');
        await rejected;
        const commands = (await readFile(path.join(directory, 'commands'), 'utf8')).trim().split('\n');
        assert.ok(commands.includes('create') && commands.includes('rm'));
        assert.ok(!commands.includes('start'));
        assert.equal((await readRecords(directory)).length, 0);
        assert.equal(await redis.hlen(agentAdmissionKeys(instance)[0]), 0);
    } finally {
        await writeFile(path.join(directory, 'release-create'), '');
        await rejected;
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
    }
});

test('execFile fixture preserves unrelated commands and promisified stdout/stderr', integration, async () => {
    const result = await promisify(childProcess.execFile)(process.execPath, ['-e', 'process.stdout.write("out"); process.stderr.write("err")']);
    assert.equal(result.stdout, 'out');
    assert.equal(result.stderr, 'err');
});

test('deadline checkpoints normalize non-Error cancellation and retain Error identity', async () => {
    const { createExecutionDeadline } = await import('../packages/core/src/claude/docker/dockerExecutionDeadline.js');
    for (const reason of ['cancelled', new Error('cancelled')]) {
        const controller = new AbortController();
        const { deadline } = createExecutionDeadline(60_000, controller.signal);
        try {
            controller.abort(reason);
            assert.throws(() => deadline.remaining(), error => typeof reason === 'string'
                ? (error as Error).name === 'ExecutionAbortedError' : error === reason);
        } finally { deadline.stop(); }
    }
});

for (const createElapsed of [0, 5000]) test(`saturated workflow transfers remaining budget across a ${createElapsed}ms create`, integration, async (t) => {
    const { executeDockerCommand } = await import('../packages/core/src/claude/docker/dockerExecutor.js');
    const { executeWithRepositoryWorkflow, repositoryWorkflowExecution } = await import('../packages/core/src/workflow/workflowExecution.js');
    const instance = `workflow-budget-${createElapsed}`;
    const directory = path.join(root, instance); await mkdir(directory);
    const transportBudget = 40_000 - createElapsed;
    const saved = { ...process.env };
    Object.assign(process.env, { PROPR_INSTANCE_ID: instance, PROPR_FLEET_CONTROL_SECRET: 'fixture', WORKER_CONCURRENCY: '2', PROPR_TEST_ADMISSION_DOCKER: directory });
    const { runtime } = lifecycle();
    const holders = await Promise.all(Array.from({ length: 2 }, () => prepareAdmittedAgent(['run', 'agent'], {
        client: redis, docker: { ...runtime, daemon: async () => 'test-daemon' }, config: { instance, limit: 2 },
    })));
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const timers: number[] = [];
    let expireExecution: (() => void) | undefined;
    let output: import('../packages/core/src/claude/docker/dockerExecutor.js').ExecutionResult | undefined;
    const schedule = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        if (ms !== undefined) timers.push(ms);
        if (ms === transportBudget) expireExecution = () => callback(...args);
        return schedule(callback, ms, ...args);
    });
    const controller = new AbortController();
    const cancellation = new Error('workflow complete');
    const request = executeWithRepositoryWorkflow({ revision: 'base', fileRevision: 'blob', baseBranch: 'main', config: { validation: ['npm test'] }, timeoutMs: 1000, maxParallelTasks: 2 }, async () => {
        const { marker } = repositoryWorkflowExecution.getStore()!;
        output = await executeDockerCommand('docker', ['run', '--rm', 'fixture-slow-create', '-lc', `script ${marker}`], { timeout: 60_000, signal: controller.signal, preserveOutputOnTimeout: true });
        return { success: true, logs: '', modifiedFiles: [], modelUsed: 'fixture', executionTimeMs: 0 };
    });
    // Observe failures immediately; finally still cancels and drains a failed assertion.
    void request.catch(() => undefined);
    try {
        await until(async () => (await agentAdmissionMetrics(redis, instance)).waiting === 1);
        now = 20_000; // Capacity wait consumes one third of the caller budget.
        await holders[0]!.finish();
        await until(async () => (await readRecords(directory)).length === 1);
        const [created] = await readRecords(directory);
        assert.deepEqual(created.args.filter((arg: string) => arg.startsWith('PROPR_EXECUTION_TIMEOUT_MS=')), ['PROPR_EXECUTION_TIMEOUT_MS=40000']);
        now = 20_000 + createElapsed; // Bounded create also consumes budget before attach/start.
        await writeFile(path.join(directory, 'release-create'), '');
        await until(async () => (await readRecords(directory)).some(record => record.state === 'running'));
        assert.ok(timers.includes(transportBudget), 'subprocess timer receives only the post-create remainder');
        if (createElapsed) assert.ok(!timers.includes(40_000), 'create budget must not reset the subprocess timer');
        assert.ok(expireExecution);
        expireExecution();
        await request;
        assert.equal(output?.timedOut, true);
        assert.equal(output?.timeoutMs, 60_000, 'report the original caller limit');
        assert.match(output?.stdout ?? '', /fixture partial output/, 'preserve output buffered before timeout');
        assert.match(output?.stderr ?? '', /timed out after 60000ms/);
        assert.equal((await readRecords(directory)).length, 0);
    } finally {
        controller.abort(cancellation);
        await writeFile(path.join(directory, 'release-create'), '');
        await Promise.all(holders.map(holder => holder!.finish()));
        await request.catch(() => undefined);
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
    }
});

// ---------------------------------------------------------------------------
// One ledger for every runner: a simulated second runner beside Docker.

/** A non-Docker runner (Sprites, Fly Machines): its own identity and removal hook; executions are handles it tracks. */
function remoteRunner(identity = 'remote-account') {
    const alive = new Set<string>();
    const removed: string[] = [];
    let blocked: Error | undefined;
    const hooks = {
        identity: async () => identity,
        assertEmpty: async () => { if (alive.size) throw new Error('surviving remote work'); },
        remove: async (handle: string) => { if (blocked) throw blocked; alive.delete(handle); removed.push(handle); },
    };
    return { hooks, alive, removed, block(error?: Error) { blocked = error; } };
}

async function admitRemote(runner: { id: string; limit?: number }, hooks: AdmissionRunnerHooks, options: Record<string, unknown>) {
    const { admitAgentExecution } = await import('../packages/core/src/agents/agentRunAdmission.js');
    return admitAgentExecution({ client: redis, runner, hooks, ownRemoval: 'caller', ...options } as Parameters<typeof admitAgentExecution>[0]);
}

test('remote teardown reports release only for a holder the ledger actually released', integration, async () => {
    const { settleDispatchedRun } = await import('../packages/core/src/agents/runtime/settleDispatchedRun.js');
    const remote = remoteRunner('remote:teardown');
    const handle = 'private-test-handle';
    for (const [outcome, expectedHolders] of [['confirmed', 0], ['lease_elapsed', 1], ['unconfirmed', 1]] as const) {
        const config = { instance: 'runner-teardown-' + outcome, limit: 1 };
        const hold = await admitRemote({ id: 'my-runner' }, remote.hooks, { config });
        assert.ok(hold);
        await hold.attach(handle);
        const entries: unknown[] = [];
        await settleDispatchedRun({ kind: 'remote', admission: {
            boundary: 'dispatch', ...remote.hooks, removeExecution: remote.hooks.remove,
            confirmExecutionGone: async h => {
                assert.equal(h, handle);
                if (outcome === 'unconfirmed') throw new Error('ordinary disconnect');
                if (outcome === 'lease_elapsed') return 'lease_elapsed';
            },
        } }, hold, { run: 'attempt-two', taskId: 'task-id', record: async (task, reason, entry) => {
            assert.equal(task, 'task-id'); assert.ok(!reason.includes(handle));
            entries.push(entry);
        } });
        assert.deepEqual(entries, [{ event: 'agent.runner.teardown', runner: 'my-runner', run: 'attempt-two', outcome,
            ...(outcome === 'confirmed' && { slotReleased: true }) }]);
        assert.equal(await redis.hlen(agentAdmissionKeys(config.instance)[0]), expectedHolders);
    }
});

test('provider teardown records a ledger release even if the machine only reports lease expiry', integration, async () => {
    const { ProviderRunnerRuntime, PLUGIN_PROVIDER_AGENT_RUNTIME } = await import('../packages/core/src/runners/providers/runnerProviderRuntime.js');
    const { RemoteRunnerRuntime } = await import('../packages/core/src/agents/runtime/remoteRunnerRuntime.js');
    const { admissionHooksOf } = await import('../packages/core/src/agents/runtime/agentRunPlacementLaunch.js');
    const { settleDispatchedRun } = await import('../packages/core/src/agents/runtime/settleDispatchedRun.js');
    const { AgentRunSpecBuilder, agentRunNetwork } = await import('../packages/core/src/agents/runtime/agentRunSpec.js');
    type Deps = ConstructorParameters<typeof ProviderRunnerRuntime>[1];
    const spec = new AgentRunSpecBuilder({
        agentType: 'codex', image: 'propr/agent:test', name: 'provider-attempt', stdin: true, network: agentRunNetwork('bridge'),
        workspace: { hostPath: '/tmp/w', containerPath: '/home/node/workspace', readOnly: false },
    }).workspaceMount().command('codex', 'exec').build();
    const runner = { id: 'my-managed-runner', kind: PLUGIN_PROVIDER_AGENT_RUNTIME, enabled: true, settings: {} } as const;
    const handle = 'private-test-handle';
    for (const [outcome, released] of [['lease_elapsed', true], ['unconfirmed', false]] as const) {
        const config = { instance: 'provider-teardown-' + outcome, limit: 1 };
        const calls: string[] = [];
        const runtime = new ProviderRunnerRuntime(runner, {
            controller: async () => ({
                acquire: async () => ({ machine: { runnerId: 'pm-fixture' }, claimId: 'mock-claim', waitedMs: 0 }),
                release: async () => {},
            } as unknown as Awaited<ReturnType<Deps['controller']>>),
            provider: () => undefined,
            timeline: async () => {},
            machineRuntime: machineRunner => ({
                kind: 'remote',
                capabilities: RemoteRunnerRuntime.capabilities,
                admission: {
                    boundary: 'dispatch', ...remoteRunner('remote:physical-fixture').hooks,
                    removeExecution: async () => { assert.fail('known handle must use the machine confirmation hook'); },
                    confirmExecutionGone: async id => {
                        calls.push(machineRunner); assert.equal(id, handle);
                        if (outcome === 'unconfirmed') throw new Error('ordinary disconnect');
                        return 'lease_elapsed';
                    },
                },
                start(runSpec, options) {
                    const result = async () => {
                        assert.ok(options?.executionAdmission);
                        await options.executionAdmission.attach(handle);
                        return { stdout: '', stderr: '', exitCode: 0, messageTimestamps: new Map<string, string>() };
                    };
                    return {
                        spec: runSpec, stdout: new PassThrough().end(), stderr: new PassThrough().end(),
                        wait: result, stop: async () => {}, inspect: async () => ({ liveness: 'stopped', name: runSpec.name, diagnostics: [] }), isAlive: async () => false,
                    };
                },
            }),
        });
        const hold = await admitRemote({ id: runner.id }, admissionHooksOf(runtime.admission), { config });
        assert.ok(hold);
        assert.equal(await redis.hget(agentAdmissionRunnersKey(config.instance), runner.id), `provider:${runner.id}`);
        await runtime.start(spec, { taskId: 'task-id', executionAdmission: {
            runner: hold.runner, runnerShared: hold.runnerShared, signal: hold.signal,
            attach: id => hold.attach(id), confirmHeld: () => hold.confirmHeld(),
        } }).wait();
        assert.equal(await redis.hlen(agentAdmissionKeys(config.instance)[0]), 1);
        const entries: unknown[] = [];
        await settleDispatchedRun(runtime, hold, { run: spec.name, taskId: 'task-id', record: async (task, reason, entry) => {
            assert.equal(task, 'task-id');
            assert.equal(reason, released ? 'Runner lease elapsed; removal not confirmed; admission holder released' : 'Runner execution removal not confirmed');
            entries.push(entry);
        } });
        assert.deepEqual(calls, ['pm-fixture']);
        assert.deepEqual(entries, [{ event: 'agent.runner.teardown', runner: runner.id, run: spec.name, outcome, ...(released && { slotReleased: true }) }]);
        assert.equal(await redis.hlen(agentAdmissionKeys(config.instance)[0]), released ? 0 : 1);
    }
});

test('a nested runner teardown records child release even if draining parent cleanup fails', integration, async () => {
    const { settleDispatchedRun } = await import('../packages/core/src/agents/runtime/settleDispatchedRun.js');
    const config = { instance: 'runner-teardown-parent-drain', limit: 1 };
    const runner = { id: 'my-runner' };
    const remote = remoteRunner('remote:teardown-parent-drain');
    const removalAttempts: string[] = [];
    const hooks = { ...remote.hooks, remove: async (id: string) => {
        removalAttempts.push(id);
        throw new Error('ordinary parent cleanup failure');
    } };
    const scope = 'goal:parent-teardown-fixture';
    const parent = await admitRemote(runner, hooks, { config, nesting: { register: scope } });
    assert.ok(parent);
    await parent.attach('parent-private-handle');
    const child = await admitRemote(runner, hooks, { config, nesting: { parent: scope } });
    assert.ok(child);
    await child.attach('child-private-handle');
    const [key] = agentAdmissionKeys(config.instance);
    await parent.finish(true);
    assert.equal(JSON.parse((await redis.hget(key, parent.token))!).state, 'draining');
    assert.equal(await redis.hexists(key, child.token), 1);

    const events: unknown[] = [];
    await settleDispatchedRun({ kind: 'remote', admission: {
        boundary: 'dispatch', ...hooks, removeExecution: hooks.remove,
        confirmExecutionGone: async id => { assert.equal(id, 'child-private-handle'); },
    } }, child, { run: 'child-attempt', taskId: 'task-id', record: async (_task, _reason, entry) => { events.push(entry); } });

    assert.deepEqual(removalAttempts, ['parent-private-handle']);
    assert.equal(await redis.hexists(key, child.token), 0);
    assert.equal(JSON.parse((await redis.hget(key, parent.token))!).state, 'recovering');
    assert.deepEqual(events, [{ event: 'agent.runner.teardown', runner: runner.id, run: 'child-attempt', outcome: 'confirmed', slotReleased: true }]);
});

function waitingFor(start: (signal: AbortSignal, onWaiting: (reason: string) => void) => Promise<unknown>) {
    const controller = new AbortController();
    const reasons: string[] = [];
    let first!: (reason: string) => void;
    const reason = new Promise<string>(resolve => { first = resolve; });
    const admission = start(controller.signal, value => { reasons.push(value); first(value); });
    void admission.catch(() => undefined);
    return { reason, reasons, admission, cancel: () => controller.abort(new Error('waiter cancelled')) };
}

test('the global limit bounds Docker and a second runner together; every holder records its runner', integration, async () => {
    const { runtime } = lifecycle();
    const remote = remoteRunner();
    const config = { instance: 'runners-global', limit: 2 };
    const docker = await prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: runtime, config });
    const sprite = await admitRemote({ id: 'sprites' }, remote.hooks, { config });
    await sprite!.attach('sprite-a:/opt/propr/inbox/run-1.json'); remote.alive.add(sprite!.handle!);
    const records = Object.values(await redis.hgetall(agentAdmissionKeys(config.instance)[0])).map(value => JSON.parse(value));
    assert.deepEqual(records.map(record => [record.runner, record.id]).sort(), [['docker', docker!.id], ['sprites', 'sprite-a:/opt/propr/inbox/run-1.json']]);
    const metrics = await agentAdmissionMetrics(redis, config.instance);
    assert.deepEqual(metrics.runners, { docker: { holders: 1, waiting: 0 }, sprites: { holders: 1, waiting: 0 } });

    // A third run on either runner waits for the one global limit.
    const onDocker = waitingFor((signal, onWaiting) => prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: runtime, config, signal, onWaiting, pollMs: 10 }));
    const onSprites = waitingFor((signal, onWaiting) => admitRemote({ id: 'sprites' }, remote.hooks, { config, signal, onWaiting, pollMs: 10 }));
    assert.equal(await onDocker.reason, 'global_limit');
    assert.equal(await onSprites.reason, 'global_limit');
    await until(async () => (await agentAdmissionMetrics(redis, config.instance)).waiting === 2);
    assert.deepEqual((await agentAdmissionMetrics(redis, config.instance)).runners, { docker: { holders: 1, waiting: 1 }, sprites: { holders: 1, waiting: 1 } });
    onSprites.cancel(); await assert.rejects(onSprites.admission);

    // Releasing the Sprites run frees the global slot for the Docker waiter.
    remote.alive.clear();
    await sprite!.finish();
    assert.deepEqual(remote.removed, [], 'a caller-confirmed execution is not removed again by the ledger');
    const admitted = await onDocker.admission as Awaited<ReturnType<typeof prepareAdmittedAgent>>;
    await admitted!.finish(); await docker!.finish();
    assert.equal(await redis.hlen(agentAdmissionKeys(config.instance)[0]), 0);
});

test('a per-runner limit is enforced in the same acquire and reports runner_limit; other runners still admit', integration, async () => {
    const { runtime } = lifecycle();
    const remote = remoteRunner();
    const config = { instance: 'runners-limit', limit: 3 };
    const fly = { id: 'fly-machines', limit: 1 };
    const first = await admitRemote(fly, remote.hooks, { config });
    await first!.attach('propr-00000000-0000-0000-0000-000000000001');
    const second = waitingFor((signal, onWaiting) => admitRemote(fly, remote.hooks, { config, signal, onWaiting, pollMs: 10 }));
    assert.equal(await second.reason, 'runner_limit');
    const { readAgentRunAdmissionSnapshot } = await import('../packages/core/src/agents/agentRunAdmissionSnapshot.js');
    const report = await readAgentRunAdmissionSnapshot({ client: redis, config, env: {}, runnerLimits: { 'fly-machines': 1 } });
    const flyReport = report.runners.find(entry => entry.runner === 'fly-machines')!;
    assert.equal(flyReport.limit, 1);
    assert.equal(flyReport.inUse, 1);
    assert.equal(flyReport.holders.running, 1);
    assert.equal(flyReport.waiting.runnerLimit, 1);
    assert.equal(report.global!.waiting.runnerLimit, 1);
    // The global limit has room: a Docker run is admitted while Fly waits on its own limit.
    const docker = await prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: runtime, config });
    assert.deepEqual(await (await import('../packages/core/src/agents/agentRunAdmission.js')).agentAdmissionRunnerHolders(redis, config.instance), { 'fly-machines': 1, docker: 1 });
    await first!.finish();
    const admitted = await second.admission as AgentExecutionHoldLike;
    assert.deepEqual(second.reasons, ['runner_limit']);
    await admitted.finish(); await docker!.finish();
});
type AgentExecutionHoldLike = { finish(): Promise<void>; attach(handle: string): Promise<void>; handle?: string };

test('recovery removes an expired holder through its own runner\'s hook before the capacity is reused', integration, async () => {
    const { runtime, removed: dockerRemoved } = lifecycle();
    const remote = remoteRunner();
    const config = { instance: 'runners-recovery', limit: 1 };
    const crashed = await admitRemote({ id: 'sprites' }, remote.hooks, { config, leaseMs: 60_000 });
    await crashed!.attach('sprite-b:/opt/propr/inbox/run-2.json'); remote.alive.add('sprite-b:/opt/propr/inbox/run-2.json');
    crashed!.abandon(); // The owner process is gone: its holder is never released by it.
    const [key] = agentAdmissionKeys(config.instance);
    const [[token, value]] = Object.entries(await redis.hgetall(key));
    await redis.hset(key, token, JSON.stringify({ ...JSON.parse(value), deadline: 0 }));

    // A process that cannot reach the Sprites runner leaves the holder charged: the waiter waits on recovery.
    const unreachable = waitingFor((signal, onWaiting) => prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: runtime, config, signal, onWaiting, pollMs: 10, runners: () => undefined }));
    assert.equal(await unreachable.reason, 'recovering');
    unreachable.cancel(); await assert.rejects(unreachable.admission);
    assert.equal(remote.alive.size, 1);

    // A failing removal on that runner retains the capacity, and never calls Docker for it.
    remote.block(new Error('Sprites API unavailable'));
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: runtime, config, runners: id => id === 'sprites' ? remote.hooks : undefined }), /Sprites API unavailable/);
    assert.equal(await redis.hlen(key), 1);
    // Another account's hooks are not trusted to confirm absence on this runner.
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: runtime, config, runners: () => remoteRunner('other-account').hooks }), /runner identity mismatch for runner sprites/);
    remote.block();
    const replacement = await prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: runtime, config, runners: id => id === 'sprites' ? remote.hooks : undefined });
    assert.deepEqual(remote.removed, ['sprite-b:/opt/propr/inbox/run-2.json'], 'removed through the Sprites hook');
    assert.equal(remote.alive.size, 0);
    assert.ok(!dockerRemoved.includes('sprite-b:/opt/propr/inbox/run-2.json'), 'never through Docker');
    await replacement!.finish();
});

test('an already recovering revoked remote holder stays charged but healthy capacity still admits', integration, async () => {
    const { fenceAgentRunnerHolders } = await import('../packages/core/src/agents/agentRunAdmissionRunnerFence.js');
    const remote = remoteRunner('remote:dead-machine');
    const alternate = remoteRunner('remote:healthy-machine');
    const config = { instance: 'revoked-orphan-capacity', limit: 3, aliasLimits: { reviewer: 1 } };
    const first = (await admitRemote({ id: 'dead-main' }, remote.hooks, { config, agentAlias: 'reviewer', leaseMs: 60_000 }))!;
    await first.attach('synthetic-orphan');
    remote.alive.add('synthetic-orphan');
    first.abandon();
    remote.block(new Error('offline synthetic fixture'));
    const [key, configKey, , parents] = agentAdmissionKeys(config.instance);
    const [[token, raw]] = Object.entries(await redis.hgetall(key));
    await redis.hset(key, token, JSON.stringify({ ...JSON.parse(raw), deadline: 0 }));
    const runners = (id: string) => id.startsWith('dead-') ? remote.hooks : undefined;
    await assert.rejects(admitRemote({ id: 'healthy' }, alternate.hooks, { config, agentAlias: 'other', runners }), /offline synthetic fixture/);
    await fenceAgentRunnerHolders('dead-machine', { enrolled: true, client: redis, config });
    assert.equal(JSON.parse((await redis.hget(key, token))!).revokedIdentity, 'remote:dead-machine');

    const deniedAlias = waitingFor((signal, onWaiting) => admitRemote({ id: 'healthy' }, alternate.hooks,
        { config, agentAlias: 'reviewer', signal, onWaiting, pollMs: 10, runners }));
    assert.equal(await deniedAlias.reason, 'alias_limit', 'the original alias stays charged on a different physical runner');
    deniedAlias.cancel(); await assert.rejects(deniedAlias.admission, /cancelled/);
    const deniedPhysical = waitingFor((signal, onWaiting) => admitRemote({ id: 'dead-secondary' }, remote.hooks,
        { config, agentAlias: 'other', signal, onWaiting, pollMs: 10, runners }));
    assert.equal(await deniedPhysical.reason, 'recovering', 'a second definition cannot put work on the same machine');
    deniedPhysical.cancel(); await assert.rejects(deniedPhysical.admission, /cancelled/);

    const healthy = (await admitRemote({ id: 'dead-secondary' }, remote.hooks, { config, agentAlias: 'other', runners,
        candidates: [
            { runner: { id: 'dead-secondary' }, hooks: remote.hooks },
            { runner: { id: 'healthy' }, hooks: alternate.hooks },
        ],
    }))!;
    assert.equal(healthy.runner, 'healthy', 'placement skips the unregistered alias of the revoked runner');
    assert.equal((await agentAdmissionMetrics(redis, config.instance)).recovering, 1);
    assert.ok(remote.alive.has('synthetic-orphan'), 'no expiry, revocation, or attempt on another runner removed the orphan');
    assert.deepEqual(remote.removed, []);
    const { ADMISSION_SCRIPT } = await import('../packages/core/src/agents/agentRunAdmissionScript.js');
    assert.equal(await redis.eval(ADMISSION_SCRIPT, 4, key, configKey, parents, agentAdmissionRunnersKey(config.instance), 'release', token), 0);
    assert.equal(await redis.hlen(key), 2, 'a bare release cannot clear a quarantined holder');
    await healthy.finish();
});

test('a live owner lease estimate cannot release before revocation, and confirmed reconnect can recover', integration, async () => {
    const remote = remoteRunner('remote:disconnected');
    const other = remoteRunner('remote:healthy-peer');
    const config = { instance: 'ordinary-remote-no-proof', limit: 2 };
    const run = (await admitRemote({ id: 'disconnected' }, remote.hooks, { config }))!;
    await run.attach('synthetic-still-running');
    remote.alive.add('synthetic-still-running');
    let attempted = 0;
    let unreachable = true;
    const remoteHooks = { ...remote.hooks, remove: async (handle: string) => {
        attempted++;
        if (unreachable) throw new Error('offline synthetic fixture');
        await remote.hooks.remove(handle);
    } };
    const [key] = agentAdmissionKeys(config.instance);
    // DB revocation (if any) has not yet reached Redis. The attached physical
    // charge must survive this ordinary lease completion regardless.
    await run.finish(false);
    const retained = JSON.parse((await redis.hget(key, run.token))!);
    assert.equal(retained.unconfirmedIdentity, 'remote:disconnected');
    assert.equal(retained.revokedIdentity, undefined);
    const runners = (id: string) => id === 'disconnected' ? remoteHooks : undefined;
    const healthy = (await admitRemote({ id: 'healthy-peer' }, other.hooks, { config, runners }))!;
    assert.equal(attempted, 0, 'work with healthy spare capacity is never queued behind an offline RPC');
    assert.equal((await agentAdmissionMetrics(redis, config.instance)).recovering, 1);
    assert.ok(remote.alive.has('synthetic-still-running'), 'an unreachable runner is not physically cleaned up by an estimate');

    const needed = waitingFor((signal, onWaiting) => admitRemote({ id: 'healthy-peer' }, other.hooks,
        { config, runners, signal, onWaiting, pollMs: 10 }));
    assert.equal(await needed.reason, 'global_limit');
    await until(async () => attempted > 0);
    assert.ok(await redis.hget(key, run.token), 'a failed cleanup probe retains the charge');
    unreachable = false;
    const afterReconnect = await needed.admission as AgentExecutionHoldLike;
    assert.deepEqual(remote.removed, ['synthetic-still-running'], 'a confirmed remove can reclaim the transient hold');
    assert.equal(await redis.hget(key, run.token), null);
    await healthy.finish();
    await afterReconnect.finish();
});

test('a late isolated probe error does not fail a waiter after another worker confirms removal', integration, async () => {
    const remote = remoteRunner('remote:dead-rpc');
    const other = remoteRunner('remote:healthy-rpc');
    const config = { instance: 'ordinary-remote-concurrent-proof', limit: 1 };
    const orphan = (await admitRemote({ id: 'dead-rpc' }, remote.hooks, { config }))!;
    await orphan.attach('synthetic-concurrent-cleanup');
    remote.alive.add('synthetic-concurrent-cleanup');
    await orphan.finish(false);

    let started!: () => void;
    let lostReply!: () => void;
    const slowStarted = new Promise<void>(resolve => { started = resolve; });
    const resumeSlow = new Promise<void>(resolve => { lostReply = resolve; });
    const slowHooks = { ...remote.hooks, remove: async () => {
        started();
        await resumeSlow;
        throw new Error('synthetic late transport failure');
    } };
    const slow = waitingFor((signal, onWaiting) => admitRemote({ id: 'healthy-rpc' }, other.hooks,
        { config, signal, onWaiting, pollMs: 10, runners: () => slowHooks }));
    assert.equal(await slow.reason, 'global_limit');
    await slowStarted;
    try {
        const confirmed = (await admitRemote({ id: 'healthy-rpc' }, other.hooks,
            { config, pollMs: 10, runners: () => remote.hooks }))!;
        assert.deepEqual(remote.removed, ['synthetic-concurrent-cleanup']);
        assert.equal(await redis.hget(agentAdmissionKeys(config.instance)[0], orphan.token), null);
        await confirmed.finish();
    } finally { lostReply(); }
    const admitted = await slow.admission as AgentExecutionHoldLike;
    await admitted.finish();
});

test('revoked work occupying the full global limit is not treated as spare capacity', integration, async () => {
    const { fenceAgentRunnerHolders } = await import('../packages/core/src/agents/agentRunAdmissionRunnerFence.js');
    const remote = remoteRunner('remote:dead-full');
    const healthy = remoteRunner('remote:healthy-full');
    const config = { instance: 'revoked-orphan-full', limit: 1 };
    const active = (await admitRemote({ id: 'dead-full' }, remote.hooks, { config }))!;
    await active.attach('synthetic-full-orphan');
    await fenceAgentRunnerHolders('dead-full', { enrolled: true, client: redis, config });
    await active.finish(false); // The live owner has an ordinary lease estimate, not proof.
    const waiting = waitingFor((signal, onWaiting) => admitRemote({ id: 'healthy-full' }, healthy.hooks, { config, signal, onWaiting, pollMs: 10 }));
    assert.equal(await waiting.reason, 'global_limit');
    waiting.cancel(); await assert.rejects(waiting.admission, /cancelled/);
    assert.equal((await agentAdmissionMetrics(redis, config.instance)).recovering, 1);
});

test('a generation drain or nested revocation retains the strict recovery barrier', integration, async () => {
    const { fenceAgentRunnerHolders } = await import('../packages/core/src/agents/agentRunAdmissionRunnerFence.js');
    for (const withChild of [false, true]) {
        const remote = remoteRunner('remote:dead-barrier');
        const healthy = remoteRunner('remote:healthy-barrier');
        const config = { instance: `revoked-barrier-${withChild}`, limit: 3, generation: 1 };
        const parent = (await admitRemote({ id: 'dead-barrier' }, remote.hooks,
            { config, nesting: withChild ? { register: 'goal:revoked-parent' } : undefined }))!;
        await parent.attach('synthetic-parent');
        if (withChild) {
            const child = (await admitRemote({ id: 'dead-barrier' }, remote.hooks, { config, nesting: { parent: 'goal:revoked-parent' } }))!;
            await child.attach('synthetic-child');
            child.abandon();
        }
        parent.abandon();
        await fenceAgentRunnerHolders('dead-barrier', { enrolled: true, client: redis, config });
        const [key] = agentAdmissionKeys(config.instance);
        const snapshot = Object.values(await redis.hgetall(key)).map(value => JSON.parse(value));
        assert.equal(snapshot.some(record => record.revokedIdentity), !withChild, 'only a standalone execution is quarantined');
        const nextConfig = withChild ? config : { ...config, generation: 2 };
        const waiting = waitingFor((signal, onWaiting) => admitRemote({ id: 'healthy-barrier' }, healthy.hooks,
            { config: nextConfig, signal, onWaiting, pollMs: 10 }));
        assert.equal(await waiting.reason, 'recovering');
        waiting.cancel(); await assert.rejects(waiting.admission, /cancelled/);
        await fenceAgentRunnerHolders('dead-barrier', { enrolled: true, client: redis, config: nextConfig });
        const again = waitingFor((signal, onWaiting) => admitRemote({ id: 'healthy-barrier' }, healthy.hooks,
            { config: nextConfig, signal, onWaiting, pollMs: 10 }));
        assert.equal(await again.reason, 'recovering', 'a renewed revocation cannot lift that barrier');
        again.cancel(); await assert.rejects(again.admission, /cancelled/);
    }
});

test('a holder recovered while its start was pending (no execution found) refuses that late start', integration, async () => {
    const remote = remoteRunner();
    const config = { instance: 'runners-late-start', limit: 1 };
    // The owner attached its Fly launch name, but its create is still in flight: nothing exists to find.
    const suspended = await admitRemote({ id: 'fly-machines' }, remote.hooks, { config, leaseMs: 60_000 });
    await suspended!.attach('propr-00000000-0000-4000-8000-000000000001');
    await suspended!.confirmHeld(); // A live holder confirms (and renews).
    const [key] = agentAdmissionKeys(config.instance);
    const [[token, value]] = Object.entries(await redis.hgetall(key));
    await redis.hset(key, token, JSON.stringify({ ...JSON.parse(value), deadline: 0 })); // Suspended past its lease.
    // Recovery finds no execution, so it releases the holder and admits a replacement.
    const replacement = await admitRemote({ id: 'fly-machines' }, remote.hooks, { config });
    assert.deepEqual(remote.removed, ['propr-00000000-0000-4000-8000-000000000001']);
    // The resumed owner's create then completes: its fence refuses the start, and its signal stops the run.
    await assert.rejects(suspended!.confirmHeld(), /Agent admission lost before the execution started/);
    assert.equal(suspended!.signal.aborted, true);
    assert.equal(await redis.hlen(key), 1, 'only the replacement is charged');
    suspended!.abandon();
    await replacement!.finish();
});

test('two Docker-backed runners on different daemons share the ledger without a daemon conflict', integration, async () => {
    const east = lifecycle(), west = lifecycle();
    const config = { instance: 'runners-two-daemons', limit: 2 };
    const onEast = await prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: { ...east.runtime, daemon: async () => 'daemon-east' }, config, runner: { id: 'docker' } });
    const onWest = await prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: { ...west.runtime, daemon: async () => 'daemon-west' }, config, runner: { id: 'docker-west' } });
    assert.ok(onEast && onWest);
    assert.deepEqual(await redis.hgetall(agentAdmissionRunnersKey(config.instance)), { docker: 'daemon-east', 'docker-west': 'daemon-west' });
    // A runner whose daemon changed while registered is still refused until drained.
    await assert.rejects(prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: { ...west.runtime, daemon: async () => 'daemon-moved' }, config, runner: { id: 'docker-west' } }), /runner identity mismatch for runner docker-west/);
    await onEast.finish(); await onWest.finish();
    assert.equal(east.alive.size + west.alive.size, 0);
});

test('workers on the nested-v1, runners-v1 and runners-v2 admission protocols refuse to share a ledger', integration, async () => {
    const { runtime, removed } = lifecycle();
    const { admissionConfigurationIdentity, admissionConfigurationState, ADMISSION_PROTOCOL } = await import('../packages/core/src/agents/agentRunAdmissionConfigState.js');
    // runners-v2 counts the runner's usage set (Fly build and retained Machines), which a runners-v1
    // acquire ignores: the two must never admit against the same ledger.
    assert.equal(ADMISSION_PROTOCOL, 'runners-v2');
    const config = { instance: 'runners-protocol', limit: 1 };
    const [holders, configKey] = agentAdmissionKeys(config.instance);
    const older = {
        'nested-v1': (generation: number) => JSON.stringify({ limit: 1, daemon: 'propr-agent-admission/nested-v1/test', ...(generation ? { generation } : {}) }),
        'runners-v1': (generation: number) => JSON.stringify({ limit: 1, daemon: 'propr-agent-admission/runners-v1/ledger', ...(generation ? { generation } : {}) }),
    };
    // The comparisons both older protocols make before touching holders
    // (acquire: the whole identity; recovery: the daemon field, even across a generation bump).
    const olderChecks = `local config = redis.call('GET', KEYS[1])
if ARGV[1] == 'acquire' and config ~= ARGV[2] then return 'refused' end
if ARGV[1] == 'expired' and config ~= ARGV[2] and cjson.decode(config).daemon ~= cjson.decode(ARGV[2]).daemon then return 'refused' end
return 'accepted'`;
    for (const [protocol, identity] of Object.entries(older)) {
        // New workers meet a ledger initialized by older workers: refused, even with a higher generation, before touching holders.
        await redis.del(holders, configKey);
        await redis.set(configKey, identity(0));
        await redis.hset(holders, `${protocol}-owner`, JSON.stringify({ state: 'running', deadline: 0, id: 'old-execution', runner: 'docker' }));
        for (const next of [config, { ...config, generation: 1 }]) await assert.rejects(prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: runtime, config: next }), /mismatch/, protocol);
        assert.deepEqual(removed, [], protocol);
        assert.ok(await redis.hget(holders, `${protocol}-owner`), protocol);
        assert.equal(admissionConfigurationState(identity(0), { limit: 1, generation: 0 }, 1).status, 'mismatch', protocol);
        // Older workers meet a ledger initialized by runners-v2 workers: both their checks refuse.
        await redis.set(configKey, admissionConfigurationIdentity({ limit: 1 }));
        for (const generation of [0, 5]) {
            for (const op of ['acquire', 'expired']) assert.equal(await redis.eval(olderChecks, 1, configKey, op, identity(generation)), 'refused', `${protocol} ${op} at generation ${generation}`);
        }
    }
    await redis.del(holders, configKey);
});

test('runAgent takes the holder for a dispatch-boundary runtime; it attaches before starting and releases after the runner confirms', integration, async () => {
    const { registerAgentRuntime, runAgent } = await import('../packages/core/src/agents/runtime/registry.js');
    const { AgentRunSpecBuilder, agentRunNetwork } = await import('../packages/core/src/agents/runtime/agentRunSpec.js');
    const instance = 'runners-dispatch';
    const saved = { ...process.env };
    Object.assign(process.env, { PROPR_INSTANCE_ID: instance, PROPR_AGENT_RUN_LIMIT: '1' });
    delete process.env.PROPR_FLEET_CONTROL_SECRET;
    const events: string[] = [];
    let finishRun!: () => void;
    const remote = remoteRunner();
    const spec = new AgentRunSpecBuilder({
        agentType: 'claude', image: 'propr/agent:test', name: 'claude-dispatch-admission', stdin: true, network: agentRunNetwork('bridge'),
        workspace: { hostPath: '/tmp/w', containerPath: '/home/node/workspace', readOnly: false },
    }).workspaceMount().command('claude', '-p', '-').build();
    const ok = { stdout: '', stderr: '', exitCode: 0, messageTimestamps: new Map() };
    registerAgentRuntime('remote-sim', () => ({
        kind: 'remote-sim',
        capabilities: { supportsBindMounts: true, supportsRestrictedNetwork: true, supportsMcpPrivateNetwork: true, reattach: false, supportsRuntimePackages: true },
        admission: {
            boundary: 'dispatch', identity: remote.hooks.identity, assertEmpty: remote.hooks.assertEmpty,
            removeExecution: remote.hooks.remove,
            confirmExecutionGone: async (handle: string) => { events.push(`confirm ${handle}`); },
        },
        start: (runSpec: typeof spec, options: { executionAdmission?: { runner: string; attach(handle: string): Promise<void> } }) => {
            const result = (async () => {
                assert.equal(options.executionAdmission?.runner, 'remote-sim');
                await options.executionAdmission!.attach('remote-execution-1');
                events.push('started');
                await new Promise<void>(resolve => { finishRun = resolve; });
                events.push('settled');
                return ok;
            })();
            return { spec: runSpec, wait: () => result };
        },
    }) as never);
    const { runtime } = lifecycle();
    const config = { instance, limit: 1 };
    try {
        const run = runAgent({ runtime: 'remote-sim' } as never, spec, { agentAlias: 'local' });
        const [key] = agentAdmissionKeys(instance);
        await until(async () => events.includes('started'));
        const [record] = Object.values(await redis.hgetall(key)).map(value => JSON.parse(value));
        assert.deepEqual([record.runner, record.id, record.alias, record.state], ['remote-sim', 'remote-execution-1', 'local', 'running']);
        // The one global limit holds a Docker launch back while the remote run holds the slot.
        const docker = waitingFor((signal, onWaiting) => prepareAdmittedAgent(['run', 'agent'], { client: redis, docker: runtime, config, signal, onWaiting, pollMs: 10 }));
        assert.equal(await docker.reason, 'global_limit');
        finishRun();
        await run;
        assert.deepEqual(events, ['started', 'settled', 'confirm remote-execution-1'], 'confirmed gone before the slot is released');
        const admitted = await docker.admission as Awaited<ReturnType<typeof prepareAdmittedAgent>>;
        await admitted!.finish();

        // A runtime that offers no admission hooks cannot run while admission is enabled.
        registerAgentRuntime('unbounded', () => ({ kind: 'unbounded', capabilities: { supportsBindMounts: true, supportsRestrictedNetwork: true, supportsMcpPrivateNetwork: true, reattach: false, supportsRuntimePackages: true },
            start: () => { throw new Error('must not start'); } }) as never);
        await assert.rejects(runAgent({ runtime: 'unbounded' } as never, spec, {}), /offers no admission hooks/);
    } finally {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
    }
});

test('review analysis retries the same alias acquire past its deadline, then enforces the remaining runtime once', integration, async () => {
    const { executeDockerCommand } = await import('../packages/core/src/claude/docker/dockerExecutor.js');
    const { runReviewAnalysis } = await import('../src/jobs/agentCapacityDeferral.js');
    const instance = 'review-alias-race';
    const directory = path.join(root, instance); await mkdir(directory);
    const saved = { ...process.env };
    Object.assign(process.env, {
        PROPR_INSTANCE_ID: instance, PROPR_AGENT_RUN_LIMIT: '3', PROPR_AGENT_RUN_ALIAS_LIMITS: 'reviewer=1',
        PROPR_TEST_ADMISSION_DOCKER: directory,
    });
    const { runtime } = lifecycle();
    const holder = await prepareAdmittedAgent(['run', 'agent'], {
        agentAlias: 'reviewer', client: redis, docker: { ...runtime, daemon: async () => 'test-daemon' }, config: resolveAgentRunAdmission()!,
    });
    let calls = 0;
    const request = runReviewAnalysis(() => {
        calls++;
        return executeDockerCommand('docker', ['run', '--rm', 'fixture-agent'], { agentAlias: 'reviewer', timeout: 1000, preserveOutputOnTimeout: true, signal: AbortSignal.timeout(15_000) });
    });
    const settled = request.then(value => ({ value }), error => ({ error }));
    try {
        await until(async () => (await agentAdmissionMetrics(redis, instance)).waiting === 1);
        await delay(1250);
        assert.equal((await agentAdmissionMetrics(redis, instance)).waiting, 1);
        assert.equal((await readRecords(directory)).length, 0);
        await holder!.finish();
        const result = await settled;
        if ('error' in result) throw result.error;
        assert.equal(result.value.timedOut, true, 'the simulator runs until stopped; the execution timer must resume');
        assert.equal(calls, 1);
        assert.equal((await readFile(path.join(directory, 'starts'), 'utf8')).trim().split('\n').length, 1);
        assert.equal(await redis.hlen(agentAdmissionKeys(instance)[0]), 0);
    } finally {
        await holder!.finish();
        await settled;
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
    }
});

test('review/scout alias waits preserve remaining budget, owner cancellation and global/recovery deadlines', async t => {
    const { createExecutionDeadline } = await import('../packages/core/src/claude/docker/dockerExecutionDeadline.js');
    const { runWithAgentCapacityContext, aliasCapacityWait } = await import('../packages/core/src/agents/agentCapacity.js');
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const owner = new AbortController();
    const { deadline, executionSignal } = createExecutionDeadline(30_000, undefined, owner.signal);
    try {
        await runWithAgentCapacityContext({ reviewAnalysis: true }, async () => {
            const wait = aliasCapacityWait('local', '1', { setAliasWaiting: deadline.setAliasWaiting });
            now += 5_000;
            wait.observe(3);
            now += 60_000;
            wait.observe(3);
            now += 60_000;
            wait.observe(2); // global limit
            assert.equal(deadline.remaining(), 25_000);
            now += 2_000;
            wait.observe(0); // recovery
            now += 2_000;
            assert.equal(deadline.remaining(), 21_000);
            wait.observe(3);
            const reason = new Error('ownership lost');
            owner.abort(reason);
            await assert.rejects(wait.pause(10_000, executionSignal), error => (error as Error).cause === reason);
            assert.throws(() => deadline.remaining(), error => error === reason);
        });
    } finally { deadline.stop(); }
});

test('a review pays for orphan recovery between an alias refusal and the next acquire', async t => {
    const { runWithAgentCapacityContext } = await import('../packages/core/src/agents/agentCapacity.js');
    const { createExecutionDeadline } = await import('../packages/core/src/claude/docker/dockerExecutionDeadline.js');
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const { deadline, executionSignal, timeoutError } = createExecutionDeadline(10_000);
    const events: string[] = [];
    let acquires = 0;
    const client = {
        zadd: async () => 1, zrem: async () => 1,
        hgetall: async () => ({ docker: await lifecycle().runtime.daemon() }),
        eval: async (_script: string, keys: number, ...args: string[]) => {
            if (keys !== 5) return 1;
            const operation = args[keys];
            events.push(operation);
            if (operation === 'acquire') {
                assert.ok(++acquires <= 2, 'must stop polling once cleanup consumes the budget');
                return acquires === 1 ? 3 : 2;
            }
            if (operation === 'expired') return acquires === 1 ? ['orphan', 'container-id', 'docker'] : [];
            return 1;
        },
    };
    try {
        await assert.rejects(runWithAgentCapacityContext({ reviewAnalysis: true }, () => prepareAdmittedAgent(['run', 'agent'], {
            client: client as never, agentAlias: 'reviewer', config: { instance: 'review-orphan', limit: 3, aliasLimits: { reviewer: 1 } },
            docker: { ...lifecycle().runtime, remove: async id => { events.push('remove:' + id); now += 40_000; } },
            signal: executionSignal, timeoutReason: timeoutError, setAliasWaiting: deadline.setAliasWaiting, pollMs: 1,
        })), error => error === timeoutError);
        assert.deepEqual(events, ['expired', 'acquire', 'expired', 'remove:container-id', 'release', 'acquire']);
    } finally { deadline.stop(); }
});
