/** Explicit test-only trusted fixture launcher. Never used by a production
 * worker. Operates only on fresh Stage1a named volume(s) in this fixture's
 * private registry, exact cached images, and harmless synthetic bytes. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile, readdir, unlink } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { syntheticNativeFixturePlan } from './pnpm-native-helper-fixture.js';
import { networklessPnpmReplayContract, preparePublicPnpmReplay, PNPM_NATIVE_TOOL_INTEGRITY, PNPM_REPLAY_PROTOCOL } from '../packages/core/src/agents/runtime/publicPnpmSeedReplay.js';
import { receivePublicPnpmNativeSeed, discardReceivedNativeSeed } from '../packages/core/src/agents/runtime/publicPnpmNativeReceiver.js';
import { NATIVE_SEED_IMPORTER_PATH, NATIVE_SEED_IMPORT_PROTOCOL } from '../packages/core/src/agents/runtime/publicPnpmNativeImporter.js';
import { prepareReceivedNativeSeedVolume } from '../packages/core/src/agents/runtime/publicPnpmNativeVolumeImport.js';
import { RepositoryDependencySeedVolumes } from '../packages/core/src/agents/runtime/repositoryDependencySeedVolumes.js';

const exec = promisify(execFile), hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const [root, dockerBin, config, helperImage, helperDigest, helperContainer, daemonDigest, importerImage, importerDigest] = process.argv.slice(2);
assert.ok(process.env.PROPR_PNPM_NATIVE_VOLUME_ACCEPTANCE === '1' && [root, dockerBin, config].every(value => value && path.isAbsolute(value)));
for (const digest of [helperDigest, helperContainer, daemonDigest, importerDigest]) assert.match(digest, /^[a-f0-9]{64}$/);
for (const image of [helperImage, importerImage]) assert.match(image, /^sha256:[a-f0-9]{64}$/);
const env = { PATH: '/usr/bin:/bin', HOME: config, DOCKER_CONFIG: config };
async function docker(args: readonly string[]): Promise<string> {
    const result = await exec(dockerBin, ['--host', 'unix:///var/run/docker.sock', ...args], { env, timeout: 15_000, maxBuffer: 128 * 1024 });
    return result.stdout.trim();
}
async function assertDaemon() { assert.equal(hash(await docker(['info', '--format', '{{.ID}}'])), daemonDigest); }
async function removeExact(id: string) {
    assert.match(id, /^[a-f0-9]{64}$/);
    assert.equal(await docker(['rm', '-f', id]), id);
    await assertDaemon(); assert.equal(await docker(['ps', '-aq', '--filter', `id=${id}`]), '');
}
async function collectSmall(stdin: AsyncIterable<Uint8Array>): Promise<Buffer> {
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of stdin) { bytes += chunk.length; assert.ok(bytes <= 64 * 1024); chunks.push(Buffer.from(chunk)); }
    return Buffer.concat(chunks);
}
function startFixture(id: string, input: Buffer, signal: AbortSignal): Promise<{ exitCode: number; stdout: Buffer }> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const child = spawn(dockerBin, ['--host', 'unix:///var/run/docker.sock', 'start', '-a', '-i', id], { env, stdio: ['pipe', 'pipe', 'pipe'] });
        const chunks: Buffer[] = []; let stdout = 0, stderr = 0, failed = false;
        const abort = () => { failed = true; child.kill('SIGKILL'); };
        const timer = setTimeout(abort, 60_000);
        signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
        child.stdin.on('error', abort);
        child.stdout.on('data', (data: Buffer) => { stdout += data.length; if (stdout > 512) abort(); else chunks.push(Buffer.from(data)); });
        child.stderr.on('data', (data: Buffer) => { stderr += data.length; if (stderr > 4096) abort(); });
        const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
        child.once('error', error => { finish(); reject(error); });
        child.once('close', code => { finish(); if (failed || signal.aborted || code === null) reject(new Error('Fixture launch failed')); else resolve({ exitCode: code, stdout: Buffer.concat(chunks) }); });
        child.stdin.end(input);
    });
}
/** Prove actual provider-independent create boundary, not just argv. Only one
 * exact local volume mount with required readonly/nocopy settings is allowed. */
async function inspectMount(id: string, image: string, volume: string, target: string, readonly: boolean, uid: string) {
    const [c] = JSON.parse(await docker(['inspect', id]));
    assert.equal(c.Id, id); assert.equal(c.Image, image); assert.equal(c.Config.User, uid);
    const h = c.HostConfig;
    assert.equal(h.NetworkMode, 'none'); assert.equal(h.ReadonlyRootfs, true); assert.equal(h.Privileged, false);
    assert.deepEqual(h.CapDrop, ['ALL']); assert.deepEqual(h.SecurityOpt, ['no-new-privileges']);
    assert.ok(!h.Binds?.length && !h.VolumesFrom?.length && !h.Devices?.length && !h.DeviceRequests?.length);
    assert.equal(h.Memory, 256 * 1024 * 1024); assert.equal(h.MemorySwap, h.Memory); assert.equal(h.NanoCpus, 1000000000); assert.equal(h.PidsLimit, 32);
    assert.deepEqual(h.Tmpfs, { '/tmp': 'rw,nosuid,nodev,noexec,size=8m,mode=1777' });
    assert.equal(h.Mounts.length, 1);
    const mount = h.Mounts[0]; assert.equal(mount.Type, 'volume'); assert.equal(mount.Source, volume); assert.equal(mount.Target, target);
    assert.equal(!!mount.ReadOnly, readonly); assert.equal(mount.VolumeOptions?.NoCopy, true);
    assert.equal(c.Mounts.length, 1); const actual = c.Mounts[0];
    assert.equal(actual.Type, 'volume'); assert.equal(actual.Name, volume); assert.equal(actual.Destination, target); assert.equal(actual.RW, !readonly); assert.equal(actual.Driver, 'local');
}
function ownedVolume(args: readonly string[]): string {
    assert.equal(args[0], '--mount');
    const match = /^type=volume,source=(propr-dependency-seed-[a-f0-9]{16}-[a-f0-9-]{36}),target=\/opt\/propr\/dependency-cache-(?:builder|seed),volume-nocopy(?:,readonly)?$/.exec(args[1]);
    assert.ok(match); return match[1];
}
async function main() {
    await assertDaemon(); assert.equal(await docker(['ps', '-aq', '--filter', `id=${helperContainer}`]), '');
    assert.equal(await docker(['image', 'inspect', '--format', '{{.Id}}', importerImage]), importerImage);
    const plan = await syntheticNativeFixturePlan(), artifact = JSON.parse(await readFile(path.join(root, 'expected.json'), 'utf8'));
    const raw = path.join(root, 'raw'), scratch = path.join(root, 'receiver'), registry = path.join(root, 'volume-registry');
    await mkdir(scratch, { mode: 0o700 }); await mkdir(registry, { mode: 0o700 });
    const prepared = await preparePublicPnpmReplay(raw, plan, artifact); assert.ok(prepared);
    const helperPin = { protocol: PNPM_REPLAY_PROTOCOL, helperImageDigest: helperImage.slice(7), helperExecutableDigest: helperDigest,
        toolIntegrity: PNPM_NATIVE_TOOL_INTEGRITY, managerVersion: plan.managerVersion, runtimeImageDigest: plan.imageDigest } as const;
    const contract = networklessPnpmReplayContract(prepared, helperPin, { ...helperPin, localCached: true, nativeReplayAcceptanceVerified: true, strictResourceLimitsSupported: true });
    assert.ok(contract);
    const seed = await receivePublicPnpmNativeSeed(contract, { raw, scratch }, { output: createReadStream(path.join(root, 'output.bin')), completion: Promise.resolve({
        protocol: PNPM_REPLAY_PROTOCOL, image: helperImage, executableDigest: helperDigest, daemonDigest, containerId: helperContainer, exitCode: 0, removed: true,
    }) });
    assert.ok(seed); const output = await readFile(path.join(root, 'output.bin')); assert.deepEqual(seed.artifact, { digest: hash(output), bytes: output.length });
    let now = Date.now(), owned: string | undefined;
    const instance = `synthetic-native-volume-${randomUUID()}`;
    const volumes = new RepositoryDependencySeedVolumes(instance, docker, { controlRoot: registry, now: () => now });
    const recoveryMarker = path.join(root, 'retain-fixture-registry');
    await writeFile(recoveryMarker, 'Verify exact managed volume cleanup before discarding private registry', { mode: 0o600, flag: 'wx' });
    const pin = { protocol: NATIVE_SEED_IMPORT_PROTOCOL, imageDigest: importerImage.slice(7), executableDigest: importerDigest } as const;
    try {
        const success = await prepareReceivedNativeSeedVolume(volumes, seed, { expected: pin, observed: { ...pin, localCached: true, nativeImportAcceptanceVerified: true, strictResourceLimitsSupported: true },
            async run(launch, stdin, signal) {
                await assertDaemon(); assert.equal(launch.daemonDigest, daemonDigest); assert.equal(launch.image, importerImage);
                owned = ownedVolume(launch.mount);
                const input = await collectSmall(stdin);
                const id = await docker(['create', ...launch.createOptions, ...launch.mount, launch.image, ...launch.entrypointArgs]);
                assert.match(id, /^[a-f0-9]{64}$/);
                let result: Awaited<ReturnType<typeof startFixture>>;
                try {
                    await inspectMount(id, importerImage, owned, '/opt/propr/dependency-cache-builder', false, '0:0');
                    const copy = path.join(root, 'checked-importer');
                    await docker(['cp', `${id}:${NATIVE_SEED_IMPORTER_PATH}`, copy]); assert.equal(hash(await readFile(copy)), importerDigest);
                    result = await startFixture(id, input, signal); assert.equal(await docker(['inspect', '--format', '{{.State.ExitCode}}', id]), String(result.exitCode));
                } finally { await removeExact(id); }
                return { ...result, image: launch.image, executableDigest: launch.executableDigest, daemonDigest, containerId: id, removed: true };
            },
        });
        assert.equal(success, true); assert.ok(owned);
        const result = await volumes.withSeed(seed.scope, async (mount, attestation) => {
            assert.equal(ownedVolume(mount), owned); assert.deepEqual(attestation, seed.artifact);
            // Nonroot read-only fixture reads only the single packed bundle,
            // never extracts or executes imported package contents.
            const code = `const fs=require('node:fs'),c=require('node:crypto'),d='/opt/propr/dependency-cache-seed',n='propr-pnpm-native-store-v1.bin';if(JSON.stringify(fs.readdirSync(d))!==JSON.stringify([n]))process.exit(1);const s=fs.statSync(d+'/'+n),b=fs.readFileSync(d+'/'+n);if((s.mode&511)!==292)process.exit(1);process.stdout.write(JSON.stringify({digest:c.createHash('sha256').update(b).digest('hex'),bytes:b.length}));`;
            const id = await docker(['create', '--pull=never', '--interactive', '--network', 'none', '--read-only', '--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
                '--pids-limit', '32', '--memory', '256m', '--memory-swap', '256m', '--cpus', '1', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=8m,mode=1777',
                ...mount, '--entrypoint', '/usr/bin/env', importerImage, '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', '/usr/local/bin/node', '-e', code]);
            assert.match(id, /^[a-f0-9]{64}$/);
            try {
                await inspectMount(id, importerImage, owned!, '/opt/propr/dependency-cache-seed', true, '1000:1000');
                const check = await startFixture(id, Buffer.alloc(0), new AbortController().signal);
                assert.equal(check.exitCode, 0); assert.deepEqual(JSON.parse(check.stdout.toString('utf8')), seed.artifact); return true;
            } finally { await removeExact(id); }
        });
        assert.deepEqual(result, { attached: true, value: true });
        console.log(`Verified actual managed seed volume and nonroot read-only reattach: ${seed.artifact.bytes} complete packed bytes, exact SHA256.`);
    } finally {
        await discardReceivedNativeSeed(seed);
        now += 8 * 24 * 60 * 60_000;
        try {
            const removed = await volumes.cleanupExpired();
            const records = path.join(registry, 'repository-dependency-seeds', hash(instance), 'records');
            const remaining = await readdir(records).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; });
            assert.equal(remaining.length, 0, 'unreleased registered fixture authority');
            if (owned) {
                assert.equal(removed, 1);
                assert.ok(!(await docker(['volume', 'ls', '-q', '--filter', `name=${owned}`])).split('\n').includes(owned));
                console.log('Exact lifecycle-owned fixture volume removed through registered cleanup.');
            }
            await unlink(recoveryMarker);
        } catch { throw new Error('Exact owned fixture volume cleanup failed; private registry retained.'); }
    }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
