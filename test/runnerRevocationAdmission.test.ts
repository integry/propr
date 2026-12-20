/**
 * Revoking a runner fences its holders in the agent-run admission ledger
 * (#4081), over a real Redis: a spawned `redis-server` when available
 * (PROPR_TEST_REDIS_SERVER), otherwise REDIS_HOST / REDIS_PORT. With
 * PROPR_REQUIRE_REDIS_INTEGRATION=1, as CI sets, an unavailable Redis fails the
 * suite instead of skipping it.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Redis } from 'ioredis';
import {
    admitAgentExecution, agentAdmissionKeys, prepareAdmittedAgent, type AdmissionRunnerHooks, type AdmissionConfig, type AdmissionDocker,
} from '../packages/core/src/agents/agentRunAdmission.js';
import { countRevokedRunnerHolders, fenceAgentRunnerHolders, releaseRevokedRunnerHolders } from '../packages/core/src/agents/agentRunAdmissionRunnerFence.js';
import { agentAdmissionRunnersKey } from '../packages/core/src/agents/agentRunAdmissionLedger.js';

const required = process.env.PROPR_REQUIRE_REDIS_INTEGRATION === '1';
const binary = process.env.PROPR_TEST_REDIS_SERVER || 'redis-server';
const run = randomUUID().slice(0, 8);
let redis: Redis | undefined, server: ChildProcess | undefined;
const previous = { ...process.env };

async function freePort(): Promise<number> {
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as { port: number };
    await new Promise<void>(resolve => probe.close(() => resolve()));
    return port;
}
async function connect(host: string, port: number, attempts: number): Promise<Redis | undefined> {
    for (let attempt = 0; attempt < attempts; attempt++) {
        const client = new Redis({ host, port, lazyConnect: true, retryStrategy: () => null, maxRetriesPerRequest: 1 });
        client.on('error', () => {});
        try { await client.connect(); await client.ping(); return client; }
        catch { client.disconnect(); await delay(100); }
    }
    return undefined;
}
async function startRedis(): Promise<{ host: string; port: number } | undefined> {
    if (spawnSync(binary, ['--version']).status === 0) {
        const port = await freePort();
        server = spawn(binary, ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
        redis = await connect('127.0.0.1', port, 50);
        if (redis) return { host: '127.0.0.1', port };
    }
    if (process.env.REDIS_HOST || process.env.REDIS_PORT) {
        const host = process.env.REDIS_HOST || '127.0.0.1', port = Number(process.env.REDIS_PORT || 6379);
        redis = await connect(host, port, 3);
        if (redis) return { host, port };
    }
    return undefined;
}

const endpoint = await startRedis();
const unavailable = endpoint ? undefined : `no ${binary} binary and no reachable REDIS_HOST/REDIS_PORT`;
const instances: string[] = [];
const instance = (name: string) => { const id = `runner-fence-${run}-${name}`; instances.push(id); return id; };

before(() => {
    if (!endpoint && required) throw new Error(`Redis integration tests are required (PROPR_REQUIRE_REDIS_INTEGRATION=1) but ${unavailable}`);
    if (endpoint) Object.assign(process.env, { REDIS_HOST: endpoint.host, REDIS_PORT: String(endpoint.port), PROPR_DEMO_MODE: 'true' });
});
after(async () => {
    if (redis) {
        for (const name of instances) await redis.del(...agentAdmissionKeys(name));
        redis.disconnect();
    }
    server?.kill('SIGTERM');
    await (await import('../packages/core/src/db/connection.js')).closeConnection();
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
});
const integration = () => ({ skip: unavailable ? `Redis required: ${unavailable}` : false, timeout: 60_000 });

function lifecycle() {
    let count = 0;
    const alive = new Set<string>();
    const runtime: AdmissionDocker = {
        daemon: async () => 'test', assertEmpty: async () => {},
        create: async () => { const id = `container-${++count}`; alive.add(id); return id; },
        remove: async id => { alive.delete(id); },
    };
    return { runtime, alive };
}
type Holder = { token: string; state: string; id?: string; runner?: string };
async function holders(name: string): Promise<Holder[]> {
    return Object.entries(await redis!.hgetall(agentAdmissionKeys(name)[0])).map(([token, value]) => ({ token, ...JSON.parse(value) }));
}
async function until(check: () => boolean | Promise<boolean>, timeout = 15_000) {
    const end = Date.now() + timeout;
    while (!await check()) { if (Date.now() > end) assert.fail('Timed out'); await delay(20); }
}

test('revoking a runner fences its holders in the admission ledger and leaves other runners alone', integration(), async () => {
    const config: AdmissionConfig = { instance: instance('fence'), limit: 4 };
    const { runtime, alive } = lifecycle();
    const options = { client: redis!, config, docker: runtime, leaseMs: 300, pollMs: 10 };
    const revoked = await prepareAdmittedAgent(['run', 'agent'], { ...options, runnerId: 'remote-a' });
    const other = await prepareAdmittedAgent(['run', 'agent'], { ...options, runnerId: 'remote-b' });
    assert.ok(revoked && other);
    assert.deepEqual((await holders(config.instance)).map(holder => holder.runner).sort(), ['remote-a', 'remote-b']);

    assert.equal(await fenceAgentRunnerHolders('remote-a', { client: redis!, config }), 1);
    const records = await holders(config.instance);
    assert.equal(records.find(holder => holder.runner === 'remote-a')?.state, 'recovering');
    assert.equal(records.find(holder => holder.runner === 'remote-b')?.state, 'running');

    // The fenced owner loses its lease at its next renew and stops its execution.
    await until(() => revoked.signal.aborted);
    assert.match(String(revoked.signal.reason), /ownership lost/);
    await until(() => !alive.has(revoked.id));
    assert.equal(other.signal.aborted, false);
    assert.ok(alive.has(other.id));

    // Fencing again finds nothing new; capacity returns only through recovery.
    assert.equal(await fenceAgentRunnerHolders('remote-a', { client: redis!, config }), 0);
    await revoked.finish();
    await other.finish();
    assert.deepEqual(await holders(config.instance), []);
});

test("an operator's release frees a revoked machine's quarantined slots, nested ones first, and nothing else", integration(), async () => {
    const config: AdmissionConfig = { instance: instance('release'), limit: 4 };
    const [holdersKey] = agentAdmissionKeys(config.instance);
    // As revocation leaves them: the machine's runs fenced (`recovering`) and quarantined, and
    // a nested execution charged under the parent. A revoked runner can never confirm removal.
    await redis!.hset(agentAdmissionRunnersKey(config.instance), 'laptop', 'remote:laptop-machine', 'server', 'remote:server-machine');
    const record = (fields: Record<string, unknown>) => JSON.stringify({ deadline: 1, admitted: 1, generation: 0, alias: 'opencode', ...fields });
    await redis!.hset(holdersKey,
        'parent', record({ state: 'recovering', runner: 'laptop', id: 'run-1', revokedIdentity: 'remote:laptop-machine' }),
        'child', record({ state: 'recovering', runner: 'laptop', id: 'run-2', parent: 'parent', depth: 1 }),
        'other', record({ state: 'recovering', runner: 'server', id: 'run-3' }),
        'live', record({ state: 'running', runner: 'server', id: 'run-4' }));
    const woken: string[] = [];
    assert.equal(await countRevokedRunnerHolders('laptop-machine', { client: redis!, config }), 2);
    const released = await releaseRevokedRunnerHolders('laptop-machine', { client: redis!, config, wake: async alias => { woken.push(alias); } });
    assert.equal(released, 2);
    assert.deepEqual((await holders(config.instance)).map(holder => holder.token).sort(), ['live', 'other']);
    assert.deepEqual(woken, ['opencode']);
    // Repeating finds nothing; another machine's holders are untouched.
    assert.equal(await releaseRevokedRunnerHolders('laptop-machine', { client: redis!, config, wake: async () => {} }), 0);
    assert.equal(await releaseRevokedRunnerHolders('nobody', { client: redis!, config, wake: async () => {} }), 0);
    assert.equal(await countRevokedRunnerHolders('laptop-machine', { client: redis!, config }), 0);
    assert.deepEqual((await holders(config.instance)).map(holder => holder.token).sort(), ['live', 'other']);
});

// Unlike the record-shape test above, neither the runner row nor the holder is seeded.
// The production service fences a real admission, and the next admission must actually start.
test('admin confirmation lets a waiting healthy runner take the last slot after a busy machine is revoked', integration(), async t => {
    const { RemoteRunnerService } = await import('../packages/core/src/runners/remoteRunnerService.js');
    const { admin, environment, openRunnerFixture, runnerKeys } = await import('../packages/api/test/runnerTestHelpers.js');
    const { database } = await openRunnerFixture(Date.now);
    t.after(() => database.destroy());
    const config: AdmissionConfig = { instance: instance('last-slot'), limit: 1 };
    const ledger = { client: redis!, config };
    const service = new RemoteRunnerService({
        database, environment,
        fenceHolders: id => fenceAgentRunnerHolders(id, { ...ledger, enrolled: true }),
        releaseHolders: id => releaseRevokedRunnerHolders(id, ledger),
    });
    const enrolled = 'portable';
    const { enrolment } = await service.createRunner(admin, { name: 'Portable', id: enrolled });
    await service.enrol({ token: enrolment.token, publicKey: runnerKeys().publicKey });
    const hooks = (machine: string): AdmissionRunnerHooks => ({
        identity: async () => `remote:${machine}`, assertEmpty: async () => {},
        remove: async () => { throw new Error('Unconfirmed remote removal'); },
    });
    const occupying = await admitAgentExecution({ ...ledger, runner: { id: 'preferred' }, hooks: hooks(enrolled), ownRemoval: 'caller' });
    assert.ok(occupying);
    t.after(() => occupying.abandon());
    // A real, harmless local process represents execution on the disconnected machine.
    // The operator must stop it before confirming, independently of the holder's renewal.
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { env: {}, stdio: 'ignore' });
    const exited = once(child, 'exit');
    t.after(async () => { child.kill(); await exited; });
    await once(child, 'spawn');
    await occupying.attach(String(child.pid));
    const { fencedHolders, runner } = await service.revokeRunner(admin, enrolled);
    assert.equal(runner.state, 'revoked');
    assert.equal(fencedHolders, 1);
    // Loss of contact is not confirmation of teardown.
    occupying.abandon();
    const waiting: string[] = [];
    const stop = new AbortController();
    const next = admitAgentExecution({ ...ledger, runner: { id: 'healthy' }, hooks: hooks('server'), ownRemoval: 'caller',
        runners: async () => undefined, pollMs: 10, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)]), onWaiting: reason => waiting.push(reason) });
    void next.catch(() => undefined);
    t.after(async () => { stop.abort(); const hold = await next.catch(() => null); await hold?.finish(true); });
    await until(() => waiting.length > 0);
    assert.deepEqual((await holders(config.instance)).map(h => [h.runner, h.state]), [['preferred', 'recovering']]);

    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    child.kill();
    await exited;
    // The operator has now confirmed the old execution is gone on the machine.
    assert.equal((await service.releaseRevokedRunnerRuns(admin, enrolled)).releasedHolders, 1);
    const admitted = await next;
    assert.ok(admitted);
    await admitted.attach('next-run');
    await admitted.confirmHeld();
    assert.deepEqual((await holders(config.instance)).map(h => [h.runner, h.state, h.id]), [['healthy', 'running', 'next-run']]);
    assert.equal((await service.releaseRevokedRunnerRuns(admin, enrolled)).releasedHolders, 0);
    await admitted.finish(true);
    assert.deepEqual(await holders(config.instance), []);
});

test('releasing is a no-op when agent-run admission is not configured', async () => {
    assert.equal(await releaseRevokedRunnerHolders('laptop', { config: null }), 0);
    await assert.rejects(releaseRevokedRunnerHolders(' ', { config: null }), /runner id is required/);
});

test('fencing is a no-op when agent-run admission is not configured', async () => {
    assert.equal(await fenceAgentRunnerHolders('remote-a', { config: null }), 0);
    await assert.rejects(fenceAgentRunnerHolders(' ', { config: null }), /runner id is required/);
});
