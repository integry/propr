import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { localDependencySeedDocker, RepositoryDependencySeedVolumes, type RepositoryDependencySeedScope } from '../src/agents/runtime/repositoryDependencySeedVolumes.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const scope: RepositoryDependencySeedScope = {
    repositoryId: 123, installationId: 88, baseCommit: 'a'.repeat(40), lockDigest: hash('lock'),
    imageDigest: hash('image'), credentialBoundary: hash('credential-boundary'), manager: 'pnpm', managerVersion: '10.12.1',
};
const artifact = { digest: hash('seed'), bytes: 42 };
const days = (days: number) => days * 24 * 60 * 60_000;
type FakeVolume = { Name: string; Driver: string; Scope: string; Labels: Record<string, string>; Options: unknown };

async function fixture(t: { after: (callback: () => Promise<void>) => void }) {
    const controlRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'propr-dependency-seeds-test-'));
    t.after(() => fs.rm(controlRoot, { recursive: true, force: true }));
    const volumes = new Map<string, FakeVolume>();
    const attached = new Set<string>();
    const calls: string[][] = [];
    let daemon = 'test-daemon-one';
    let now = 1_800_000_000_000;
    let fail = false;
    let beforeCommand: ((args: readonly string[]) => void) | undefined;
    const docker = async (args: readonly string[]): Promise<string> => {
        calls.push([...args]);
        beforeCommand?.(args);
        if (fail) throw new Error('inaccessible fake daemon');
        if (args[0] === 'info') return daemon;
        if (args[0] === 'ps') return attached.has(args[3].slice('volume='.length)) ? 'container-id' : '';
        const name = args.at(-1)!;
        if (args[0] !== 'volume') throw new Error('unapproved fake operation');
        if (args[1] === 'create') {
            assert.deepEqual(args.slice(2, 4), ['--driver', 'local']);
            const labels: Record<string, string> = {};
            for (let index = 4; index < args.length - 1; index += 2) {
                assert.equal(args[index], '--label');
                const [key, value] = args[index + 1].split('=');
                labels[key] = value;
            }
            if (!volumes.has(name)) volumes.set(name, { Name: name, Driver: 'local', Scope: 'local', Labels: labels, Options: null });
            return name;
        }
        if (args[1] === 'inspect') {
            const volume = volumes.get(name);
            if (!volume) throw new Error('missing fake volume');
            return JSON.stringify([volume]);
        }
        if (args[1] === 'rm') {
            assert.equal(args.length, 3, 'never force or prune');
            if (attached.has(name)) throw new Error('volume is in use');
            volumes.delete(name);
            return name;
        }
        throw new Error('unexpected Docker command');
    };
    const manager = (instance = 'instance-a') => new RepositoryDependencySeedVolumes(instance, docker, { controlRoot, now: () => now });
    const records = path.join(controlRoot, 'repository-dependency-seeds', hash('instance-a'), 'records');
    return { manager, volumes, attached, calls, records, advance: (delta: number) => { now += delta; }, changeDaemon: () => { daemon = 'test-daemon-two'; },
        fail: () => { fail = true; }, recover: () => { fail = false; }, before: (callback?: (args: readonly string[]) => void) => { beforeCommand = callback; } };
}

test('creates a registered generation and exposes only fixed write and read-only no-copy mount contracts', async t => {
    const f = await fixture(t);
    const manager = f.manager();
    assert.deepEqual(await manager.withSeed(scope, async () => assert.fail('uncreated seed')), { attached: false });
    assert.equal(await manager.prepare(scope, async (mount, limit) => {
        const name = [...f.volumes.keys()][0];
        assert.deepEqual(mount, ['--mount', `type=volume,source=${name},target=/opt/propr/dependency-cache-builder,volume-nocopy`]);
        assert.equal(limit, 512 * 1024 * 1024);
        assert.equal((await fs.readdir(f.records)).length, 1, 'record exists before builder starts');
        return artifact;
    }), true);
    const name = [...f.volumes.keys()][0];
    assert.match(name, /^propr-dependency-seed-[a-f0-9]{16}-[a-f0-9-]{36}$/);
    // A new manager (e.g. worker restart) finds the same durable seed.
    assert.deepEqual(await f.manager().withSeed(scope, async (mount, result) => {
        assert.deepEqual(mount, ['--mount', `type=volume,source=${name},target=/opt/propr/dependency-cache-seed,volume-nocopy,readonly`]);
        assert.deepEqual(result, artifact);
        return 'attached';
    }), { attached: true, value: 'attached' });
    assert.deepEqual(await manager.withSeed(scope, async () => undefined), { attached: true, value: undefined });
    assert.equal(await manager.prepare(scope, async () => assert.fail('no second builder')), false);
    assert.equal(f.volumes.size, 1);
});

test('rejects invalid scope and separates repository, installation, base, lock, image, account, manager, version and instance', async t => {
    const f = await fixture(t);
    const manager = f.manager();
    assert.equal(await manager.prepare(scope, async () => artifact), true);
    for (const alternate of [
        { repositoryId: 124 }, { installationId: 89 }, { baseCommit: 'b'.repeat(40) }, { lockDigest: hash('changed lock') },
        { imageDigest: hash('changed image') }, { credentialBoundary: hash('other account') }, { manager: 'npm' as const }, { managerVersion: '10.13.0' },
        { repositoryId: 0 }, { lockDigest: '../unsafe' }, { managerVersion: '1.2.3,target=/etc' },
    ]) assert.deepEqual(await manager.withSeed({ ...scope, ...alternate }, async () => assert.fail('cross boundary')), { attached: false });
    assert.deepEqual(await f.manager('instance-b').withSeed(scope, async () => assert.fail('cross instance')), { attached: false });
    assert.equal(await manager.prepare({ ...scope, installationId: -1 }, async () => assert.fail('invalid scope')), false);
});

test('unpublished, failed or oversized artifacts cannot be attached; unfinished generations expire', async t => {
    const f = await fixture(t);
    const manager = f.manager();
    assert.equal(await manager.prepare(scope, async () => { throw new Error('builder failed'); }), false);
    assert.deepEqual(await manager.withSeed(scope, async () => assert.fail('unpublished')), { attached: false });
    const scope2 = { ...scope, repositoryId: 125 };
    assert.equal(await manager.prepare(scope2, async (_mount, maxBytes) => ({ ...artifact, bytes: maxBytes + 1 })), false);
    assert.deepEqual(await manager.withSeed(scope2, async () => assert.fail('oversized')), { attached: false });
    assert.equal(await manager.cleanupExpired(), 0);
    f.advance(60 * 60_000);
    assert.equal(await manager.cleanupExpired(), 2);
    assert.equal(f.volumes.size, 0);
});

test('a producer that leaves a container attached is not allowed to publish', async t => {
    const f = await fixture(t);
    const manager = f.manager();
    assert.equal(await manager.prepare(scope, async () => {
        f.attached.add([...f.volumes.keys()][0]);
        return artifact;
    }), false);
    assert.deepEqual(await manager.withSeed(scope, async () => assert.fail('builder still attached')), { attached: false });
    f.advance(days(8));
    assert.equal(await manager.cleanupExpired(), 0);
    f.attached.clear();
    assert.equal(await manager.cleanupExpired(), 1);
});

test('cleanup skips volumes in use, unowned names, option changes, and wrong daemon identities', async t => {
    const f = await fixture(t);
    const manager = f.manager();
    assert.equal(await manager.prepare(scope, async () => artifact), true);
    const name = [...f.volumes.keys()][0];
    const original = f.volumes.get(name)!;
    f.volumes.set('unowned', { ...original, Name: 'unowned' });
    f.advance(days(8));
    f.attached.add(name);
    assert.equal(await manager.cleanupExpired(), 0);
    f.attached.clear();
    original.Options = { type: 'none', o: 'bind', device: '/sensitive' };
    assert.deepEqual(await manager.withSeed(scope, async () => assert.fail('bind option')), { attached: false });
    assert.equal(await manager.cleanupExpired(), 0);
    original.Options = null;
    f.changeDaemon();
    assert.deepEqual(await manager.withSeed(scope, async () => assert.fail('different daemon')), { attached: false });
    assert.equal(await manager.cleanupExpired(), 0);
    assert.equal(f.volumes.size, 2);
    assert.equal(f.calls.filter(args => args[0] === 'volume' && args[1] === 'rm').length, 0);
});

test('foreign or changed labels fail closed, and valid owned idle seed is removed without touching others', async t => {
    const f = await fixture(t);
    const manager = f.manager();
    assert.equal(await manager.prepare(scope, async () => artifact), true);
    const name = [...f.volumes.keys()][0];
    const volume = f.volumes.get(name)!;
    const labels = { ...volume.Labels };
    f.volumes.set('unowned', { ...volume, Name: 'unowned', Labels: labels });
    volume.Labels['propr.dependency-seed.nonce'] = 'mismatched';
    f.advance(days(7));
    assert.deepEqual(await manager.withSeed(scope, async () => assert.fail('mismatch')), { attached: false });
    assert.equal(await manager.cleanupExpired(), 0);
    volume.Labels = labels;
    assert.equal(await manager.cleanupExpired(), 1);
    assert.deepEqual([...f.volumes.keys()], ['unowned']);
    assert.deepEqual(await fs.readdir(f.records), []);
});

test('idle clock is refreshed on reuse; actual attachment exceptions are not silently retried', async t => {
    const f = await fixture(t);
    const manager = f.manager();
    assert.equal(await manager.prepare(scope, async () => artifact), true);
    f.advance(days(6));
    let calls = 0;
    await assert.rejects(manager.withSeed(scope, async () => { calls++; throw new Error('launch failed'); }), /launch failed/);
    assert.equal(calls, 1);
    f.advance(days(2));
    assert.equal(await manager.cleanupExpired(), 0);
    f.advance(days(5));
    assert.equal(await manager.cleanupExpired(), 1);
});

test('concurrent build requests for one scope create one generation and cleanup cannot race attachment', async t => {
    const f = await fixture(t);
    const manager = f.manager();
    let builds = 0;
    const build = async () => { builds++; return artifact; };
    const results = await Promise.all([manager.prepare(scope, build), f.manager().prepare(scope, build)]);
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(builds, 1);
    f.advance(days(8));
    const attached = await manager.withSeed(scope, async () => {
        f.attached.add([...f.volumes.keys()][0]);
        return true;
    });
    assert.deepEqual(attached, { attached: true, value: true });
    f.advance(days(8));
    assert.equal(await f.manager().cleanupExpired(), 0);
    f.attached.clear();
    assert.equal(await manager.cleanupExpired(), 1);
});

test('reservation budget counts unpublished and declared artifacts before creating new volumes', async t => {
    const f = await fixture(t);
    const manager = f.manager();
    // Eight maximum-size reservations reach the 4 GiB budget; a ninth is refused.
    for (let i = 0; i < 8; i++) {
        assert.equal(await manager.prepare({ ...scope, repositoryId: i + 1 }, async (_mount, bytes) => ({ ...artifact, bytes })), true);
    }
    assert.equal(await manager.prepare({ ...scope, repositoryId: 9 }, async () => assert.fail('over budget')), false);
    assert.equal(f.volumes.size, 8);
});

test('unsafe registry entries and unavailable daemon never authorize attachment or deletion', async t => {
    const f = await fixture(t);
    const manager = f.manager();
    assert.equal(await manager.prepare(scope, async () => artifact), true);
    f.advance(days(8));
    f.fail();
    assert.deepEqual(await manager.withSeed(scope, async () => assert.fail('daemon unknown')), { attached: false });
    assert.equal(await manager.cleanupExpired(), 0);
    f.recover();
    const [record] = await fs.readdir(f.records);
    await fs.rename(path.join(f.records, record), path.join(f.records, 'unrecognized'));
    await fs.symlink(path.join(f.records, 'unrecognized'), path.join(f.records, record));
    assert.deepEqual(await manager.withSeed(scope, async () => assert.fail('symlink')), { attached: false });
    assert.equal(await manager.cleanupExpired(), 0);
    assert.equal(f.volumes.size, 1);
});

test('only the standard local Docker endpoint is accepted without invoking a daemon', () => {
    assert.equal(typeof localDependencySeedDocker({}), 'function');
    assert.equal(typeof localDependencySeedDocker({ DOCKER_HOST: 'unix:///var/run/docker.sock' }), 'function');
    for (const env of [{ DOCKER_CONTEXT: 'remote' }, { DOCKER_HOST: 'tcp://127.0.0.1:2376' }, { DOCKER_HOST: 'unix:///other.sock' }]) {
        assert.equal(localDependencySeedDocker(env), null);
    }
});

test('a symlink in the registry path is refused before creating directories through it', async t => {
    const f = await fixture(t);
    const parent = path.dirname(f.records);
    await fs.mkdir(path.dirname(parent), { recursive: true, mode: 0o700 });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'propr-dependency-seeds-outside-'));
    t.after(() => fs.rm(outside, { recursive: true, force: true }));
    await fs.symlink(outside, parent);
    assert.equal(await f.manager().prepare(scope, async () => assert.fail('unsafe root')), false);
    assert.deepEqual(await fs.readdir(outside), []);
    assert.deepEqual(f.calls, []);
});

test('busy build gate results in a miss for a second scope instead of starting another builder', async t => {
    const f = await fixture(t);
    const manager = f.manager();
    let entered!: () => void;
    let release!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const building = manager.prepare(scope, async () => { entered(); await resume; return artifact; });
    await ready;
    try {
        assert.equal(await f.manager().prepare({ ...scope, repositoryId: 99 }, async () => assert.fail('second builder')), false);
        assert.equal(f.volumes.size, 1);
    } finally { release(); }
    assert.equal(await building, true);
});

test('backward wall clock during build cannot publish a malformed idle record', async t => {
    const f = await fixture(t);
    const manager = f.manager();
    assert.equal(await manager.prepare(scope, async () => { f.advance(-60_000); return artifact; }), true);
    assert.deepEqual(await manager.withSeed(scope, async () => 'ok'), { attached: true, value: 'ok' });
});

test('cleanup never reclaims a recorded gate based on an unproven Docker daemon/hostname', async t => {
    const f = await fixture(t);
    const manager = f.manager();
    assert.equal(await manager.prepare(scope, async () => artifact), true);
    f.advance(days(8));
    // A worker with this hostname might be alive on a different daemon. An
    // ambient inspect returning "missing" is not owner-removal proof.
    const gate = path.join(path.dirname(f.records), 'lifecycle', 'gate');
    await fs.mkdir(gate);
    const ownerFile = path.join(gate, 'owner-other-daemon');
    await fs.writeFile(ownerFile, JSON.stringify({
        token: 'other-daemon', takenAt: Date.now() - days(1),
        owner: { host: 'abcdef123456', pid: 123, startedAt: Date.now() - days(1) },
    }));
    // A bounded fake executable ensures even a regression never accesses the
    // actual daemon. It simulates an ambient daemon that cannot see the owner.
    const shim = await fs.mkdtemp(path.join(os.tmpdir(), 'propr-seed-docker-shim-'));
    const called = path.join(shim, 'called');
    await fs.writeFile(path.join(shim, 'docker'), '#!/bin/sh\n: >"$SEED_TEST_DOCKER_CALLED"\necho "no such container" >&2\nexit 1\n', { mode: 0o700 });
    const previousPath = process.env.PATH;
    const previousCalled = process.env.SEED_TEST_DOCKER_CALLED;
    process.env.PATH = shim;
    process.env.SEED_TEST_DOCKER_CALLED = called;
    t.after(async () => {
        if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
        if (previousCalled === undefined) delete process.env.SEED_TEST_DOCKER_CALLED; else process.env.SEED_TEST_DOCKER_CALLED = previousCalled;
        await fs.rm(shim, { recursive: true, force: true });
    });
    const before = f.calls.length;
    assert.equal(await manager.cleanupExpired(), 0);
    assert.equal(f.calls.length, before, 'cleanup never enters an active gate');
    assert.equal(f.volumes.size, 1);
    assert.equal(await fs.readFile(ownerFile, 'utf8').then(JSON.parse).then(record => record.token), 'other-daemon');
    await assert.rejects(fs.stat(called), { code: 'ENOENT' });
});

test('existing group/world-writable registry, root, or lifecycle directories fail closed before Docker operations', async t => {
    const f = await fixture(t);
    const manager = f.manager();
    await fs.mkdir(f.records, { recursive: true, mode: 0o700 });
    // The test-created intermediate parents default to 0755. Set the intended
    // private layout first, then make one directory unsafe at a time.
    const root = path.dirname(f.records);
    await fs.chmod(path.dirname(root), 0o700);
    await fs.chmod(root, 0o700);
    await fs.chmod(f.records, 0o777);
    assert.equal(await manager.prepare(scope, async () => assert.fail('unsafe registry')), false);
    assert.deepEqual(f.calls, []);
    await fs.chmod(f.records, 0o700);
    await fs.chmod(root, 0o775);
    assert.equal(await manager.prepare(scope, async () => assert.fail('unsafe instance root')), false);
    assert.deepEqual(f.calls, []);
    await fs.chmod(root, 0o700);
    const lifecycle = path.join(root, 'lifecycle');
    await fs.mkdir(lifecycle, { recursive: true, mode: 0o700 });
    await fs.chmod(lifecycle, 0o777);
    assert.equal(await manager.prepare(scope, async () => assert.fail('unsafe lifecycle')), false);
    assert.deepEqual(f.calls, []);
    await fs.chmod(lifecycle, 0o700);
    assert.equal(await manager.prepare(scope, async () => artifact), true);
    const [record] = await fs.readdir(f.records);
    const info = await fs.stat(path.join(f.records, record));
    assert.equal(info.uid, process.geteuid?.());
    assert.equal(info.mode & 0o7777, 0o600);
    // Permission change on an existing, structurally valid record revokes
    // its provenance for both read and cleanup, before even asking Docker.
    await fs.chmod(path.join(f.records, record), 0o666);
    const before = f.calls.length;
    f.advance(days(8));
    assert.deepEqual(await manager.withSeed(scope, async () => assert.fail('unsafe owner file')), { attached: false });
    assert.equal(await manager.cleanupExpired(), 0);
    assert.equal(f.calls.length, before);
    assert.equal(f.volumes.size, 1);
});

test('a writable nonsticky ancestor is rejected before creating private registry directories', async t => {
    const f = await fixture(t);
    const controlRoot = path.dirname(path.dirname(path.dirname(f.records)));
    await fs.chmod(controlRoot, 0o777);
    assert.equal(await f.manager().prepare(scope, async () => assert.fail('unsafe ancestor')), false);
    assert.deepEqual(await fs.readdir(controlRoot), []);
    assert.deepEqual(f.calls, []);
});

test('existing symlinked gate is rejected before the storage lifecycle can inspect the target', async t => {
    const f = await fixture(t);
    const manager = f.manager();
    assert.equal(await manager.prepare(scope, async () => artifact), true);
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'propr-dependency-seeds-gate-outside-'));
    t.after(() => fs.rm(outside, { recursive: true, force: true }));
    const gate = path.join(path.dirname(f.records), 'lifecycle', 'gate');
    await fs.symlink(outside, gate);
    const before = f.calls.length;
    f.advance(days(8));
    assert.deepEqual(await manager.withSeed(scope, async () => assert.fail('unsafe gate')), { attached: false });
    assert.equal(await manager.cleanupExpired(), 0);
    assert.deepEqual(await fs.readdir(outside), []);
    assert.equal(f.calls.length, before);
});

for (const malformed of [false, true]) {
    test(`old ${malformed ? 'nonempty malformed' : 'genuinely empty'} seed gate has conservative grace behavior`, async t => {
        const f = await fixture(t);
        const manager = f.manager();
        assert.equal(await manager.prepare(scope, async () => artifact), true);
        f.advance(days(8));
        const gate = path.join(path.dirname(f.records), 'lifecycle', 'gate');
        await fs.mkdir(gate, { mode: 0o700 });
        const record = path.join(gate, 'owner-truncated');
        if (malformed) await fs.writeFile(record, '{"token":', { mode: 0o600 });
        const old = new Date(Date.now() - 20 * 60_000);
        await fs.utimes(gate, old, old);
        assert.equal(await manager.cleanupExpired(), malformed ? 0 : 1);
        assert.equal(f.volumes.size, malformed ? 1 : 0);
        if (malformed) assert.equal(await fs.readFile(record, 'utf8'), '{"token":');
        else await assert.rejects(fs.stat(gate), { code: 'ENOENT' });
    });
}


test('expected daemon mismatch refuses allocation and cancellation during post-builder inspection keeps generation unpublished', async t => {
    const f = await fixture(t), manager = f.manager(), controller = new AbortController();
    assert.equal(await manager.prepare(scope, async () => assert.fail('wrong daemon builder'), { expectedDaemonDigest: hash('other') }), false);
    assert.equal(f.volumes.size, 0);
    assert.equal(await manager.prepare(scope, async (_mount, _cap, identity) => {
        assert.equal(identity.daemonDigest, hash('test-daemon-one'));
        f.before(args => { if (args[0] === 'info') controller.abort(); });
        return artifact;
    }, { signal: controller.signal, expectedDaemonDigest: hash('test-daemon-one') }), false);
    f.before();
    assert.equal(f.volumes.size, 1);
    assert.deepEqual(await manager.withSeed(scope, async () => assert.fail('cancelled seed published')), { attached: false });
    f.advance(days(8)); assert.equal(await manager.cleanupExpired(), 1);
});

test('producer receipt snapshots immutable digest and size before awaited post-builder ownership verification', async t => {
    const f = await fixture(t), manager = f.manager();
    const mutable = { ...artifact };
    assert.equal(await manager.prepare(scope, async () => {
        f.before(args => { if (args[0] === 'info') { mutable.digest = hash('mutated'); mutable.bytes = 500; } });
        return mutable;
    }), true);
    f.before();
    assert.deepEqual(await manager.withSeed(scope, async (_mount, attested) => attested), { attached: true, value: artifact });
});


test('cancellation after durable initial record but before any Docker create removes only its empty reservation', async t => {
    const f = await fixture(t), manager = f.manager(), controller = new AbortController();
    const original = fs.rename;
    fs.rename = async (from, to) => { await original(from, to); if (String(to).startsWith(f.records)) controller.abort(); };
    try {
        assert.equal(await manager.prepare(scope, async () => assert.fail('cancelled before create'), { signal: controller.signal }), false);
    } finally { fs.rename = original; }
    assert.equal(f.volumes.size, 0); assert.deepEqual(await fs.readdir(f.records), []);
    assert.ok(!f.calls.some(args => args[0] === 'volume' && args[1] === 'create'));
});
