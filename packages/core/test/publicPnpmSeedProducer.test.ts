import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import https from 'node:https';
import type { ClientRequest, IncomingMessage, IncomingHttpHeaders } from 'node:http';
import { rootCertificates, type PeerCertificate } from 'node:tls';
import { parse, stringify } from 'yaml';
import { loadPublicPnpmSeedPlan, isVerifiedPublicPnpmSeedPlan, type PublicPnpmSeedPlan, type PublicPnpmSeedSource } from '../src/agents/runtime/publicPnpmSeedPlan.js';
import { createPublicPnpmSeedArtifact, discardCreatedPublicPnpmSeedArtifact, verifyPublicPnpmSeedArtifact, PUBLIC_PNPM_SEED_FILENAME, type PublicPnpmTarballSource } from '../src/agents/runtime/publicPnpmSeedArtifact.js';
import { producePublicPnpmRegistrySeedArtifact, type PublicPnpmRegistryTransportDependencies } from '../src/agents/runtime/publicPnpmRegistryTransport.js';
import { preparePublicPnpmReplay, publicPnpmNativeInputHeader, networklessPnpmReplayContract, PNPM_NATIVE_INPUT_MAGIC, PNPM_NATIVE_STORE_MAGIC, PNPM_REPLAY_PROTOCOL, PNPM_REPLAY_HELPER_PATH, PNPM_REPLAY_SEED_TARGET, type TrustedPnpmReplayHelperPin, type InspectedPnpmReplayHelper } from '../src/agents/runtime/publicPnpmSeedReplay.js';

import { parsePublicPnpmSeedReplayPlan } from '../src/agents/runtime/publicPnpmNativePlan.js';
import { readPublicPnpmNativeInput, type NativeReplayInput } from '../src/agents/runtime/publicPnpmNativeInput.js';
import { inspectPublicPnpmNativeStore, emitPublicPnpmNativeStore } from '../src/agents/runtime/publicPnpmNativeStore.js';
import { receivePublicPnpmNativeSeed, discardReceivedNativeSeed, readReceivedNativeSeed, type NativeHelperCompletion } from '../src/agents/runtime/publicPnpmNativeReceiver.js';
import { importNativeSeedStream, nativeSeedImportHeader, NATIVE_SEED_IMPORT_PROTOCOL } from '../src/agents/runtime/publicPnpmNativeImporter.js';
import { NATIVE_SEED_BUNDLE_FILENAME, MAX_NATIVE_SEED_BUNDLE_BYTES } from '../src/agents/runtime/publicPnpmNativeBundleFile.js';
import { prepareReceivedNativeSeedVolume } from '../src/agents/runtime/publicPnpmNativeVolumeImport.js';
import { RepositoryDependencySeedVolumes } from '../src/agents/runtime/repositoryDependencySeedVolumes.js';

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const integrity = (value: Buffer) => 'sha512-' + createHash('sha512').update(value).digest('base64');
const gitBlob = (value: Buffer) => createHash('sha1').update(`blob ${value.length}\0`).update(value).digest('hex');
const base = '1'.repeat(40);
const treeId = '2'.repeat(40);
const version = '10.12.1';
const privateMarker = 'synthetic-script-must-not-be-in-seed';

function tinyTarball(name: string, version: string): Buffer {
    // Real tiny tar.gz fixture, generated locally. Never unpack or execute it.
    const entry = Buffer.from(JSON.stringify({ name, version, scripts: { postinstall: 'not executed' } }));
    const header = Buffer.alloc(512);
    header.write('package/package.json', 0);
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(entry.length.toString(8).padStart(11, '0') + '\0', 124);
    header.write('00000000000\0', 136);
    header.fill(32, 148, 156);
    header.write('0', 156);
    header.write('ustar\0', 257);
    header.write('00', 263);
    header.write([...header].reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    return gzipSync(Buffer.concat([header, entry, Buffer.alloc((512 - entry.length % 512) % 512), Buffer.alloc(1024)]));
}
const tarballs = new Map([
    ['a@1.2.3', tinyTarball('a', '1.2.3')],
    ['@scope/b@2.1.0', tinyTarball('@scope/b', '2.1.0')],
]);
const url = (name: string, version: string) => `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`;
function lockFixture() {
    return {
        lockfileVersion: '9.0',
        settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
        importers: { '.': { dependencies: { a: { specifier: '^1.2.0', version: '1.2.3' } } } },
        packages: {
            'a@1.2.3': { resolution: { integrity: integrity(tarballs.get('a@1.2.3')!), tarball: url('a', '1.2.3') } },
            '@scope/b@2.1.0': { resolution: { integrity: integrity(tarballs.get('@scope/b@2.1.0')!), tarball: url('@scope/b', '2.1.0') }, hasBin: true },
        },
        snapshots: { 'a@1.2.3': { dependencies: { '@scope/b': '2.1.0' } }, '@scope/b@2.1.0': {} },
    };
}
function manifestFixture() {
    return { name: 'public-fixture', version: '1.0.0', packageManager: `pnpm@${version}`, dependencies: { a: '^1.2.0' },
        scripts: { test: privateMarker } };
}
type Repo = { id: number; full_name: string; private: boolean; visibility: string; fork: boolean; default_branch: string };
type TreeEntry = { path: string; type: string; mode: string; sha: string; size: number };
interface FakeOptions {
    repo?: Partial<Repo>;
    repoAfter?: Partial<Repo>;
    commit?: string;
    commitAfter?: string;
    headRef?: string;
    headType?: string;
    manifest?: string;
    lock?: string;
    tree?: (entries: TreeEntry[]) => void;
    truncated?: boolean;
    blob?: (entry: { content: string; sha: string; encoding: string; size: number }) => void;
}
function fixture(options: FakeOptions = {}) {
    const calls: Array<{ route: string; params: Record<string, unknown> }> = [];
    let repoReads = 0, headReads = 0;
    const repository: Repo = { id: 21, full_name: 'owner/repo', private: false, visibility: 'public', fork: false, default_branch: 'main', ...options.repo };
    const manifestBytes = Buffer.from(options.manifest ?? JSON.stringify(manifestFixture()));
    const lockBytes = Buffer.from(options.lock ?? stringify(lockFixture()));
    const blobs = new Map([
        [gitBlob(manifestBytes), manifestBytes], [gitBlob(lockBytes), lockBytes],
    ]);
    const entries: TreeEntry[] = [
        { path: 'package.json', type: 'blob', mode: '100644', sha: gitBlob(manifestBytes), size: manifestBytes.length },
        { path: 'pnpm-lock.yaml', type: 'blob', mode: '100644', sha: gitBlob(lockBytes), size: lockBytes.length },
    ];
    options.tree?.(entries);
    const request = async (route: string, params: Record<string, unknown>) => {
        calls.push({ route, params });
        assert.equal(params.owner, 'owner'); assert.equal(params.repo, 'repo');
        assert.ok((params.request as { signal: AbortSignal }).signal instanceof AbortSignal);
        if (route === 'GET /repos/{owner}/{repo}') return { data: { ...repository, ...(repoReads++ ? options.repoAfter : {}) } };
        if (route === 'GET /repos/{owner}/{repo}/git/ref/{ref}') {
            assert.equal(params.ref, 'heads/main');
            return { data: { ref: options.headRef ?? 'refs/heads/main', object: { type: options.headType ?? 'commit', sha: (headReads++ ? options.commitAfter : options.commit) ?? options.commit ?? base } } };
        }
        if (route === 'GET /repos/{owner}/{repo}/git/commits/{commit_sha}') {
            assert.equal(params.commit_sha, base);
            return { data: { sha: base, tree: { sha: treeId } } };
        }
        if (route === 'GET /repos/{owner}/{repo}/git/trees/{tree_sha}') {
            assert.equal(params.tree_sha, treeId);
            assert.equal(Object.hasOwn(params, 'recursive'), false);
            return { data: { sha: treeId, truncated: options.truncated ?? false, tree: entries } };
        }
        if (route === 'GET /repos/{owner}/{repo}/git/blobs/{file_sha}') {
            const bytes = blobs.get(String(params.file_sha))!;
            assert.ok(bytes, 'only exact regular blob reads');
            const blob = { content: bytes.toString('base64').match(/.{1,60}/g)!.join('\n'), sha: gitBlob(bytes), encoding: 'base64', size: bytes.length };
            options.blob?.(blob);
            return { data: blob };
        }
        assert.fail(`unexpected fake API operation ${route}`);
    };
    const source: PublicPnpmSeedSource = { octokit: { request } as unknown as PublicPnpmSeedSource['octokit'], owner: 'owner', repo: 'repo',
        repositoryId: 21, installationId: 42, expectedDefaultBranch: 'main', expectedBaseCommit: base, managerVersion: version,
        imageDigest: hash('pinned-image'), credentialBoundary: hash('credential-boundary') };
    return { source, calls, lockBytes, manifestBytes };
}

async function verifiedPlan(options: FakeOptions = {}, sourceUpdates: Partial<PublicPnpmSeedSource> = {}): Promise<PublicPnpmSeedPlan> {
    const f = fixture(options);
    const result = await loadPublicPnpmSeedPlan({ ...f.source, ...sourceUpdates });
    assert.equal(result.eligible, true, JSON.stringify(result));
    if (!result.eligible) throw new Error('test plan not eligible');
    return result.plan;
}
async function refused(options: FakeOptions = {}, sourceUpdates: Partial<PublicPnpmSeedSource> = {}) {
    const f = fixture(options);
    assert.equal((await loadPublicPnpmSeedPlan({ ...f.source, ...sourceUpdates })).eligible, false);
    return f.calls;
}
async function scratch(t: { after: (callback: () => Promise<void>) => void }): Promise<string> {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'propr-pnpm-artifact-test-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    return directory;
}
function fakeTarballSource(options: { split?: number; wrong?: boolean; length?: number; extra?: boolean; closeError?: boolean } = {}) {
    const calls: Array<{ name: string; version: string; integrity: string; tarball: string }> = [];
    let closed = 0;
    const source: PublicPnpmTarballSource = {
        async open(entry, { maxBytes, signal }) {
            assert.ok(signal instanceof AbortSignal);
            const bytes = Buffer.from(tarballs.get(`${entry.name}@${entry.version}`)!);
            assert.ok(bytes.length <= maxBytes);
            calls.push(entry);
            if (options.wrong) bytes[bytes.length - 1] ^= 0x80;
            const size = options.length ?? bytes.length;
            return { contentLength: size, chunks: (async function* () {
                const step = options.split ?? bytes.length;
                for (let offset = 0; offset < bytes.length; offset += step) yield bytes.subarray(offset, Math.min(offset + step, bytes.length));
                if (options.extra) yield Buffer.from('extra');
            })(), close() { closed++; if (options.closeError) throw new Error('synthetic close error'); } };
        },
    };
    return { source, calls, closed: () => closed };
}

test('reads exact authenticated public default commit/root blobs and compiles complete immutable canonical package plan', async () => {
    const f = fixture();
    const result = await loadPublicPnpmSeedPlan(f.source);
    assert.equal(result.eligible, true, JSON.stringify(result));
    if (!result.eligible) return;
    assert.deepEqual(f.calls.map(call => call.route), [
        'GET /repos/{owner}/{repo}', 'GET /repos/{owner}/{repo}/git/ref/{ref}', 'GET /repos/{owner}/{repo}/git/commits/{commit_sha}', 'GET /repos/{owner}/{repo}/git/trees/{tree_sha}',
        'GET /repos/{owner}/{repo}/git/blobs/{file_sha}', 'GET /repos/{owner}/{repo}/git/blobs/{file_sha}',
        'GET /repos/{owner}/{repo}', 'GET /repos/{owner}/{repo}/git/ref/{ref}',
    ]);
    assert.deepEqual(result.plan.packages.map(entry => entry.name), ['@scope/b', 'a']);
    assert.equal(result.plan.baseCommit, base);
    assert.equal(result.plan.repositoryId, 21);
    assert.equal(result.plan.installationId, 42);
    assert.equal(result.plan.manager, 'pnpm');
    assert.equal(result.plan.imageDigest, f.source.imageDigest);
    assert.equal(result.plan.credentialBoundary, f.source.credentialBoundary);
    assert.match(result.plan.lockDigest, /^[a-f0-9]{64}$/);
    assert.ok(Object.isFrozen(result.plan) && Object.isFrozen(result.plan.packages) && result.plan.packages.every(Object.isFrozen));
    assert.equal(JSON.stringify(result.plan).includes(privateMarker), false);
    const altered = await verifiedPlan({ manifest: JSON.stringify({ ...manifestFixture(), scripts: { test: 'changed script' } }) });
    assert.notEqual(altered.lockDigest, result.plan.lockDigest, 'exact manifest bytes are part of identity even though scripts are excluded');
});

test('public immutable source boundary rejects private/internal/fork/transferred/base-mismatched repo before reading blobs', async () => {
    for (const repo of [{ private: true }, { visibility: 'internal' }, { fork: true }, { id: 22 }, { full_name: 'other/repo' }, { default_branch: 'feature' }]) {
        assert.equal((await refused({ repo })).length, 1);
    }
    assert.equal((await refused({ commit: '3'.repeat(40) })).length, 2);
    assert.equal((await refused({ headRef: 'refs/tags/main' })).length, 2);
    assert.equal((await refused({ headType: 'tag' })).length, 2);
    assert.equal((await refused({}, { expectedBaseCommit: '../branch' })).length, 0);
    assert.equal((await refused({}, { installationId: 0 })).length, 0);
    assert.equal((await refused({}, { imageDigest: 'mutable-tag' })).length, 0);
    assert.equal((await refused({}, { credentialBoundary: 'credential-text' })).length, 0);
});

test('nonregular, symlink, ambiguous, oversized or config-bearing Git trees are refused before blob reads', async () => {
    for (const tree of [
        (entries: TreeEntry[]) => { entries[1].mode = '120000'; },
        (entries: TreeEntry[]) => { entries[1].type = 'commit'; },
        (entries: TreeEntry[]) => { entries[1].size = 4 * 1024 * 1024 + 1; },
        (entries: TreeEntry[]) => { entries[0].size = 128 * 1024 + 1; },
        (entries: TreeEntry[]) => { entries.push({ ...entries[0] }); },
        (entries: TreeEntry[]) => { entries.push({ ...entries[0], path: '.npmrc' }); },
        (entries: TreeEntry[]) => { entries.push({ ...entries[0], path: 'pnpm-workspace.yaml' }); },
        (entries: TreeEntry[]) => { entries.push({ ...entries[0], path: '.pnpmfile.cjs' }); },
    ]) assert.equal((await refused({ tree })).length, 4);
    assert.equal((await refused({ truncated: true })).length, 4);
});

test('blob response is bound to the exact Git object ID, size and strict base64', async () => {
    for (const blob of [
        (entry: { content: string }) => { entry.content = 'not-base64'; },
        (entry: { encoding: string }) => { entry.encoding = 'utf8'; },
        (entry: { size: number }) => { entry.size++; },
        (entry: { sha: string }) => { entry.sha = '9'.repeat(40); },
        (entry: { content: string }) => { entry.content = entry.content.replace(/^[a-zA-Z0-9]/, char => char === 'A' ? 'B' : 'A'); },
    ]) assert.equal((await refused({ blob })).length, 5);
});

test('unsupported lock source, integrity, alias, workspace, git, peer and private origin fail closed', async () => {
    const mutations = [
        (lock: ReturnType<typeof lockFixture>) => { lock.lockfileVersion = '6.0'; },
        (lock: ReturnType<typeof lockFixture>) => { lock.packages['a@1.2.3'].resolution.tarball = 'https://private.example/a.tgz'; },
        (lock: ReturnType<typeof lockFixture>) => { lock.packages['a@1.2.3'].resolution.tarball = url('a', '1.2.3') + '?token=private'; },
        (lock: ReturnType<typeof lockFixture>) => { lock.packages['a@1.2.3'].resolution.tarball = 'https://registry.npmjs.org@private.example/a.tgz'; },
        (lock: ReturnType<typeof lockFixture>) => { lock.packages['a@1.2.3'].resolution.tarball = url('other', '1.2.3'); },
        (lock: ReturnType<typeof lockFixture>) => { lock.packages['a@1.2.3'].resolution.integrity = 'sha1-' + 'A'.repeat(28); },
        (lock: ReturnType<typeof lockFixture>) => { delete (lock.packages['a@1.2.3'].resolution as Partial<typeof lock.packages['a@1.2.3']['resolution']>).integrity; },
        (lock: ReturnType<typeof lockFixture>) => { lock.importers['.'].dependencies.a.version = 'file:../other'; },
        (lock: ReturnType<typeof lockFixture>) => { lock.importers['.'].dependencies.a.version = 'workspace:*'; },
        (lock: ReturnType<typeof lockFixture>) => { lock.importers['.'].dependencies.a.version = '1.2.3(peer@1.2.3)'; },
        (lock: ReturnType<typeof lockFixture>) => { (lock as unknown as Record<string, unknown>).patchedDependencies = { a: 'patch' }; },
        (lock: ReturnType<typeof lockFixture>) => { (lock.packages['a@1.2.3'] as unknown as Record<string, unknown>).peerDependencies = { b: '1' }; },
    ];
    for (const change of mutations) {
        const lock = lockFixture(); change(lock);
        await refused({ lock: stringify(lock) });
    }
});

test('lock and manifest must agree and every package must be reachable through the complete snapshot closure', async () => {
    for (const manifest of [
        { ...manifestFixture(), packageManager: 'pnpm@9.0.0' },
        { ...manifestFixture(), dependencies: { a: '^2.0.0' } },
        { ...manifestFixture(), dependencies: { a: '^1.2.0', extra: '1.0.0' } },
        { ...manifestFixture(), pnpm: { overrides: { a: '1.0.0' } } },
        { ...manifestFixture(), workspaces: ['packages/*'] },
    ]) await refused({ manifest: JSON.stringify(manifest) });
    const unreachable = lockFixture();
    unreachable.snapshots['a@1.2.3'].dependencies = {} as typeof unreachable.snapshots['a@1.2.3']['dependencies'];
    await refused({ lock: stringify(unreachable) });
    const wrongRef = lockFixture();
    wrongRef.snapshots['a@1.2.3'].dependencies['@scope/b'] = '2.1.1';
    await refused({ lock: stringify(wrongRef) });
    const invalidRange = lockFixture();
    invalidRange.importers['.'].dependencies.a.specifier = '^2.0.0';
    await refused({ lock: stringify(invalidRange), manifest: JSON.stringify({ ...manifestFixture(), dependencies: { a: '^2.0.0' } }) });
});

test('ambiguous YAML anchors/tags/duplicates and duplicate JSON keys are rejected', async () => {
    const lock = stringify(lockFixture());
    for (const malformed of [
        lock + "\nlockfileVersion: '9.0'\n",
        lock.replace('lockfileVersion:', 'lockfileVersion: &version').replace("lockfileVersion: &version '9.0'", "lockfileVersion: &version '9.0'"),
        lock.replace('lockfileVersion:', 'lockfileVersion: !!str'),
        lock.replace('autoInstallPeers: true', 'autoInstallPeers: &shared true').replace('excludeLinksFromLockfile: false', 'excludeLinksFromLockfile: *shared'),
    ]) await refused({ lock: malformed });
    await refused({ manifest: JSON.stringify(manifestFixture()).replace('"name":"public-fixture"', '"name":"first","name":"public-fixture"') });
});

test('creates deterministic bounded opaque tarball artifact and independently verifies exact bytes without extraction', async t => {
    const plan = await verifiedPlan();
    const first = await scratch(t), second = await scratch(t);
    const a = fakeTarballSource({ split: 1 }), b = fakeTarballSource();
    const one = await createPublicPnpmSeedArtifact(first, plan, a.source);
    const two = await createPublicPnpmSeedArtifact(second, plan, b.source);
    assert.deepEqual(one, two, 'source chunk boundaries never alter artifact identity');
    assert.deepEqual(a.calls.map(call => call.name), ['@scope/b', 'a']);
    assert.equal(a.closed(), 2);
    const bytes = await fs.readFile(path.join(first, PUBLIC_PNPM_SEED_FILENAME));
    assert.equal(one.bytes, bytes.length);
    assert.equal(one.digest, hash(bytes));
    assert.equal(bytes.includes(Buffer.from(privateMarker)), false);
    assert.deepEqual(await fs.readdir(first), [PUBLIC_PNPM_SEED_FILENAME]);
    assert.equal(await verifyPublicPnpmSeedArtifact(first, plan, one), true);
    assert.equal((await fs.stat(path.join(first, PUBLIC_PNPM_SEED_FILENAME))).mode & 0o7777, 0o600);
    const anotherScope = await verifiedPlan({}, { credentialBoundary: hash('another-identity') });
    assert.equal(await verifyPublicPnpmSeedArtifact(first, anotherScope, one), false);
});

test('wrong hash, over/under-length, transport close failure or total budget miss never publish and remove only owned partial artifact', async t => {
    const plan = await verifiedPlan();
    for (const options of [{ wrong: true }, { extra: true }, { length: 3 }, { closeError: true }]) {
        const root = await scratch(t), fake = fakeTarballSource(options);
        await assert.rejects(createPublicPnpmSeedArtifact(root, plan, fake.source), /seed artifact unavailable/);
        assert.deepEqual(await fs.readdir(root), []);
        assert.equal(fake.closed(), 1);
    }
    const root = await scratch(t);
    let writes = 0;
    const source: PublicPnpmTarballSource = { async open(_entry, { maxBytes }) {
        return { contentLength: maxBytes + 1, chunks: (async function* () { writes++; yield Buffer.from('should not read'); })(), close() {} };
    } };
    await assert.rejects(createPublicPnpmSeedArtifact(root, plan, source, { maxBytes: 4096 }), /seed artifact unavailable/);
    assert.equal(writes, 0);
    assert.deepEqual(await fs.readdir(root), []);
});

test('tampering, trailing bytes, missing/truncated frames and unsafe file modes fail verification', async t => {
    const plan = await verifiedPlan();
    const root = await scratch(t);
    const receipt = await createPublicPnpmSeedArtifact(root, plan, fakeTarballSource().source);
    const file = path.join(root, PUBLIC_PNPM_SEED_FILENAME);
    const original = await fs.readFile(file);
    const altered = Buffer.from(original); altered[altered.length - 1] ^= 1;
    await fs.writeFile(file, altered);
    assert.equal(await verifyPublicPnpmSeedArtifact(root, plan, { digest: hash(altered), bytes: altered.length }), false, 'even a matching outer digest cannot replace package integrity');
    await fs.writeFile(file, Buffer.concat([original, Buffer.from('tail')]));
    assert.equal(await verifyPublicPnpmSeedArtifact(root, plan, { digest: hash(await fs.readFile(file)), bytes: original.length + 4 }), false);
    await fs.writeFile(file, original.subarray(0, original.length - 1));
    assert.equal(await verifyPublicPnpmSeedArtifact(root, plan, receipt), false);
    await fs.writeFile(file, original);
    await fs.chmod(file, 0o666);
    assert.equal(await verifyPublicPnpmSeedArtifact(root, plan, receipt), false);
    await fs.chmod(file, 0o600);
    assert.equal(await verifyPublicPnpmSeedArtifact(root, plan, receipt), true);
});

test('forged/unverified plan, unsafe directory and existing destination never start source or overwrite a file', async t => {
    const plan = await verifiedPlan();
    const root = await scratch(t), fake = fakeTarballSource();
    await assert.rejects(createPublicPnpmSeedArtifact(root, { ...plan }, fake.source), /seed artifact unavailable/);
    assert.equal(fake.calls.length, 0);
    const filename = path.join(root, PUBLIC_PNPM_SEED_FILENAME);
    await fs.writeFile(filename, 'foreign sentinel', { mode: 0o600 });
    await assert.rejects(createPublicPnpmSeedArtifact(root, plan, fake.source), /seed artifact unavailable/);
    assert.equal(await fs.readFile(filename, 'utf8'), 'foreign sentinel');
    await fs.chmod(root, 0o777);
    await assert.rejects(createPublicPnpmSeedArtifact(root, plan, fake.source), /seed artifact unavailable/);
    await fs.chmod(root, 0o700);
    assert.equal(fake.calls.length, 0);
});

test('cancellation closes source and discards partial artifact', async t => {
    const plan = await verifiedPlan();
    const root = await scratch(t);
    const controller = new AbortController();
    let closed = 0;
    const source: PublicPnpmTarballSource = {
        async open(entry) {
            const bytes = tarballs.get(`${entry.name}@${entry.version}`)!;
            return { contentLength: bytes.length, chunks: (async function* () { yield bytes.subarray(0, 3); controller.abort(); yield bytes.subarray(3); })(), close() { closed++; } };
        },
    };
    await assert.rejects(createPublicPnpmSeedArtifact(root, plan, source, { signal: controller.signal }), /seed artifact unavailable/);
    assert.equal(closed, 1);
    assert.deepEqual(await fs.readdir(root), []);
});

test('standard public pnpm v9 integrity-only lock derives only canonical public npm tarballs and still requires exact content hashes', async t => {
    const lock = lockFixture();
    for (const entry of Object.values(lock.packages)) delete (entry.resolution as Partial<typeof entry.resolution>).tarball;
    const plan = await verifiedPlan({ lock: stringify(lock) });
    assert.deepEqual(plan.packages.map(entry => entry.tarball), [url('@scope/b', '2.1.0'), url('a', '1.2.3')]);
    const good = await scratch(t);
    const receipt = await createPublicPnpmSeedArtifact(good, plan, fakeTarballSource().source);
    assert.equal(await verifyPublicPnpmSeedArtifact(good, plan, receipt), true);
    const wrong = await scratch(t);
    await assert.rejects(createPublicPnpmSeedArtifact(wrong, plan, fakeTarballSource({ wrong: true }).source), /seed artifact unavailable/);
    assert.deepEqual(await fs.readdir(wrong), []);
    // This same normal lock is not permission to send identifiers from an
    // unverified source or one with an alternate registry config.
    assert.equal((await refused({ lock: stringify(lock), repo: { private: true } })).length, 1);
    assert.equal((await refused({ lock: stringify(lock), tree: entries => entries.push({ ...entries[0], path: '.npmrc' }) })).length, 4);
});

test('public source identity/visibility/default head are rechecked after exact blobs before issuing a plan', async () => {
    assert.equal((await refused({ repoAfter: { id: 22 } })).length, 7);
    assert.equal((await refused({ repoAfter: { private: true, visibility: 'private' } })).length, 7);
    assert.equal((await refused({ repoAfter: { default_branch: 'different' } })).length, 7);
    assert.equal((await refused({ commitAfter: '3'.repeat(40) })).length, 8);
});

test('aggregate budget stops before requesting another package and never leaves partial output', async t => {
    const plan = await verifiedPlan();
    const root = await scratch(t);
    const first = tarballs.get('@scope/b@2.1.0')!;
    const maxBytes = Buffer.byteLength('PROPR-PNPM-SEED2\n') + 4 + Buffer.byteLength(JSON.stringify(plan)) + 4 + first.length + 4 + 2;
    const fake = fakeTarballSource();
    await assert.rejects(createPublicPnpmSeedArtifact(root, plan, fake.source, { maxBytes }), /seed artifact unavailable/);
    assert.deepEqual(fake.calls.map(call => call.name), ['@scope/b']);
    assert.equal(fake.closed(), 1);
    assert.deepEqual(await fs.readdir(root), []);
});

test('unsafe scratch symlinks, destination symlinks and hardlinked seed files fail closed', async t => {
    const plan = await verifiedPlan();
    const root = await scratch(t), other = await scratch(t), fake = fakeTarballSource();
    const symlink = path.join(root, 'symlink');
    await fs.symlink(other, symlink);
    await assert.rejects(createPublicPnpmSeedArtifact(symlink, plan, fake.source), /seed artifact unavailable/);
    assert.deepEqual(await fs.readdir(other), []);
    const filename = path.join(root, PUBLIC_PNPM_SEED_FILENAME), sentinel = path.join(other, 'sentinel');
    await fs.writeFile(sentinel, 'sentinel', { mode: 0o600 });
    await fs.symlink(sentinel, filename);
    await assert.rejects(createPublicPnpmSeedArtifact(root, plan, fake.source), /seed artifact unavailable/);
    assert.equal(await fs.readFile(sentinel, 'utf8'), 'sentinel');
    assert.equal(fake.calls.length, 0);
    await fs.unlink(filename);
    const receipt = await createPublicPnpmSeedArtifact(root, plan, fake.source);
    await fs.link(filename, path.join(root, 'hardlink'));
    assert.equal(await verifyPublicPnpmSeedArtifact(root, plan, receipt), false);
});

test('late source open after cancellation is closed without publishing or writing package bytes', async t => {
    const plan = await verifiedPlan(), root = await scratch(t);
    const controller = new AbortController();
    let entered!: () => void, finishOpen!: (response: Awaited<ReturnType<PublicPnpmTarballSource['open']>>) => void, closed!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const waiting = new Promise<Awaited<ReturnType<PublicPnpmTarballSource['open']>>>(resolve => { finishOpen = resolve; });
    const finished = new Promise<void>(resolve => { closed = resolve; });
    const source: PublicPnpmTarballSource = { open() { entered(); return waiting; } };
    const creation = createPublicPnpmSeedArtifact(root, plan, source, { signal: controller.signal });
    await ready;
    controller.abort();
    await assert.rejects(creation, /seed artifact unavailable/);
    finishOpen({ contentLength: 4, chunks: (async function* () { assert.fail('late source must never read'); })(), close: closed });
    await finished;
    assert.deepEqual(await fs.readdir(root), []);
});

test('mutating caller identity during an awaited repository read cannot authorize a different immutable repository', async () => {
    const f = fixture({ repo: { id: 22 } });
    const request = f.source.octokit.request;
    f.source.octokit = { request: async (...args: Parameters<typeof request>) => {
        const response = await request(...args);
        f.source.repositoryId = 22;
        return response;
    } } as PublicPnpmSeedSource['octokit'];
    assert.equal((await loadPublicPnpmSeedPlan(f.source)).eligible, false);
    assert.equal(f.calls.length, 1, 'no blobs from mismatched identity are requested');
});

test('both public rechecks and the emitted immutable scope use the original fields and captured request method', async () => {
    const f = fixture();
    const expected = { ...f.source };
    const request = f.source.octokit.request;
    let changed = false;
    f.source.octokit = { request: async (...args: Parameters<typeof request>) => {
        const response = await request(...args);
        if (!changed) {
            changed = true;
            f.source.repositoryId = 22;
            f.source.installationId = 99;
            f.source.expectedBaseCommit = '9'.repeat(40);
            f.source.expectedDefaultBranch = 'changed';
            f.source.owner = 'changed';
            f.source.repo = 'changed';
            f.source.imageDigest = hash('changed image');
            f.source.credentialBoundary = hash('changed boundary');
            f.source.managerVersion = '1.0.0';
            f.source.octokit.request = (() => assert.fail('must retain captured client method')) as typeof request;
        }
        return response;
    } } as PublicPnpmSeedSource['octokit'];
    const result = await loadPublicPnpmSeedPlan(f.source);
    assert.equal(result.eligible, true, JSON.stringify(result));
    if (!result.eligible) return;
    assert.equal(result.plan.repositoryId, expected.repositoryId);
    assert.equal(result.plan.installationId, expected.installationId);
    assert.equal(result.plan.baseCommit, expected.expectedBaseCommit);
    assert.equal(result.plan.managerVersion, expected.managerVersion);
    assert.equal(result.plan.imageDigest, expected.imageDigest);
    assert.equal(result.plan.credentialBoundary, expected.credentialBoundary);
    assert.equal(f.calls.length, 8);
});

for (const creator of [true, false]) {
    test(`cancellation during the final verification handle close cannot ${creator ? 'publish an artifact' : 'verify an existing artifact'}`, async t => {
        const { constants } = await import('node:fs');
        const { mock } = await import('node:test');
        const plan = await verifiedPlan(), root = await scratch(t);
        const previous = creator ? undefined : await createPublicPnpmSeedArtifact(root, plan, fakeTarballSource().source);
        const controller = new AbortController();
        const original = fs.open;
        let cancelled = false;
        const shim = mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
            const handle = await original(...args);
            if (args[0] === path.join(root, PUBLIC_PNPM_SEED_FILENAME) && args[1] === (constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)) {
                const close = handle.close.bind(handle);
                handle.close = async () => { await close(); cancelled = true; controller.abort(); };
            }
            return handle;
        });
        t.after(() => shim.mock.restore());
        if (creator) {
            await assert.rejects(createPublicPnpmSeedArtifact(root, plan, fakeTarballSource().source, { signal: controller.signal }), /seed artifact unavailable/);
            assert.deepEqual(await fs.readdir(root), []);
        } else {
            assert.equal(await verifyPublicPnpmSeedArtifact(root, plan, previous!, { signal: controller.signal }), false);
            assert.deepEqual(await fs.readdir(root), [PUBLIC_PNPM_SEED_FILENAME], 'verifier never removes an existing artifact');
        }
        assert.equal(cancelled, true);
    });
}

interface FakeRegistryOptions {
    addresses?: Array<{ address: string; family: number }>;
    status?: number;
    headers?: IncomingHttpHeaders;
    rawHeaders?: string[];
    body?: (bytes: Buffer) => Buffer[];
    complete?: boolean;
    hangRequest?: boolean;
    hangBody?: boolean;
    resolve?: () => Promise<Array<{ address: string; family: number }>>;
    requestError?: boolean;
    responseError?: boolean;
}
interface FakeRegistryCall {
    options: https.RequestOptions;
    requestDestroyed: boolean;
    responseDestroyed: boolean;
    agentDestroyed: number;
    chunksRead: number;
}
function fakeRegistry(options: FakeRegistryOptions = {}) {
    const lookups: string[] = [];
    const calls: FakeRegistryCall[] = [];
    const dependencies: PublicPnpmRegistryTransportDependencies = {
        resolve(host) {
            lookups.push(host);
            assert.equal(host, 'registry.npmjs.org');
            return options.resolve ? options.resolve() : Promise.resolve(options.addresses ?? [{ address: '8.8.8.8', family: 4 }]);
        },
        request(requestOptions, onResponse) {
            const record: FakeRegistryCall = { options: requestOptions, requestDestroyed: false, responseDestroyed: false, agentDestroyed: 0, chunksRead: 0 };
            calls.push(record);
            assert.ok(requestOptions.agent instanceof https.Agent);
            const agent = requestOptions.agent, originalDestroy = agent.destroy.bind(agent);
            agent.destroy = () => { record.agentDestroyed++; originalDestroy(); };
            let response: IncomingMessage | undefined;
            const emitter = new EventEmitter() as EventEmitter & { end(): void; destroy(): void };
            emitter.destroy = () => { record.requestDestroyed = true; response?.destroy(); };
            emitter.end = () => {
                if (options.hangRequest) return;
                queueMicrotask(() => {
                    if (record.requestDestroyed) return;
                    if (options.requestError) { emitter.emit('error', new Error('synthetic request error containing private marker')); return; }
                    const pathname = String(requestOptions.path);
                    const selected = [...tarballs].find(([key]) => {
                        const at = key.lastIndexOf('@');
                        return new URL(url(key.slice(0, at), key.slice(at + 1))).pathname === pathname;
                    });
                    assert.ok(selected, 'fixed official canonical path selected');
                    const bytes = Buffer.from(selected[1]);
                    const headers: IncomingHttpHeaders = options.headers ?? { 'content-length': String(bytes.length) };
                    const stream = options.hangBody ? new Readable({ read() {} }) : Readable.from((async function* () {
                        for (const chunk of options.body ? options.body(bytes) : [bytes.subarray(0, 3), bytes.subarray(3)]) {
                            record.chunksRead++;
                            yield chunk;
                        }
                    })());
                    response = stream as unknown as IncomingMessage;
                    response.statusCode = options.status ?? 200;
                    response.headers = headers;
                    response.rawHeaders = options.rawHeaders ?? Object.entries(headers).flatMap(([name, value]) => value === undefined ? [] : Array.isArray(value) ? value.flatMap(item => [name, item]) : [name, value]);
                    response.complete = false;
                    response.on('end', () => { response!.complete = options.complete ?? true; });
                    response.on('close', () => { record.responseDestroyed = true; });
                    onResponse(response);
                    if (options.responseError) queueMicrotask(() => response?.destroy(new Error('synthetic response error containing private marker')));
                });
            };
            return emitter as unknown as ClientRequest;
        },
    };
    return { dependencies, lookups, calls };
}

test('actual registry producer revalidates the public plan, dials pinned public IPs, verifies TLS identity and creates a real verified artifact', async t => {
    const f = fixture();
    const expected = await loadPublicPnpmSeedPlan(f.source);
    assert.ok(expected.eligible);
    const root = await scratch(t);
    const fake = fakeRegistry();
    // An environmental proxy/registry setting cannot affect the actual dial
    // options or the explicit per-request agent. No real network is invoked.
    const env = { HTTPS_PROXY: process.env.HTTPS_PROXY, HTTP_PROXY: process.env.HTTP_PROXY, NPM_CONFIG_REGISTRY: process.env.NPM_CONFIG_REGISTRY };
    process.env.HTTPS_PROXY = 'http://127.0.0.1:1234';
    process.env.HTTP_PROXY = 'http://127.0.0.1:1234';
    process.env.NPM_CONFIG_REGISTRY = 'https://private.example';
    try {
        const result = await producePublicPnpmRegistrySeedArtifact(root, f.source, { expectedPlan: expected.plan }, fake.dependencies);
        assert.equal(result.produced, true, JSON.stringify(result));
        if (!result.produced) return;
        assert.deepEqual(result.plan, expected.plan);
        assert.equal(await verifyPublicPnpmSeedArtifact(root, result.plan, result.artifact), true);
        assert.equal(f.calls.length, 16, 'fresh exact GitHub visibility/base checks before ingress');
        assert.deepEqual(fake.lookups, ['registry.npmjs.org', 'registry.npmjs.org']);
        assert.deepEqual(fake.calls.map(call => call.options.path), ['/@scope/b/-/b-2.1.0.tgz', '/a/-/a-1.2.3.tgz']);
        for (const { options, requestDestroyed, agentDestroyed, responseDestroyed } of fake.calls) {
            assert.equal(options.protocol, 'https:');
            assert.equal(options.hostname, '8.8.8.8');
            assert.equal(options.family, 4);
            assert.equal(options.port, 443);
            assert.equal(options.method, 'GET');
            assert.equal(options.servername, 'registry.npmjs.org');
            assert.equal(options.rejectUnauthorized, true);
            assert.equal(options.minVersion, 'TLSv1.2');
            assert.deepEqual(options.ca, [...rootCertificates]);
            assert.equal(options.auth, undefined);
            assert.equal(options.insecureHTTPParser, false);
            assert.deepEqual(options.headers, { Host: 'registry.npmjs.org', Accept: 'application/octet-stream',
                'Accept-Encoding': 'identity', 'User-Agent': 'ProPR public dependency seed', Connection: 'close' });
            assert.ok(options.agent instanceof https.Agent);
            assert.notEqual(options.agent, https.globalAgent);
            assert.deepEqual((options.agent as unknown as { options: { proxyEnv: Record<string, string> } }).options.proxyEnv, {});
            const certificate = (name: string) => ({ subjectaltname: `DNS:${name}`, subject: { CN: name } } as PeerCertificate);
            assert.equal(options.checkServerIdentity?.('not-the-registry', certificate('registry.npmjs.org')), undefined);
            assert.ok(options.checkServerIdentity?.('evil.example', certificate('evil.example')) instanceof Error);
            assert.equal(requestDestroyed, true);
            assert.equal(responseDestroyed, true);
            assert.equal(agentDestroyed, 1);
        }
    } finally {
        for (const [key, value] of Object.entries(env)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
});

test('producer never looks up registry for private, unsupported, forged, or changed expected plan', async t => {
    const fake = fakeRegistry(), root = await scratch(t);
    for (const config of [{ repo: { private: true, visibility: 'private' } }, { repo: { fork: true } },
        { tree: (entries: TreeEntry[]) => { entries.push({ ...entries[0], path: '.npmrc' }); } }]) {
        const result = await producePublicPnpmRegistrySeedArtifact(root, fixture(config).source, {}, fake.dependencies);
        assert.equal(result.produced, false);
    }
    const plan = await verifiedPlan();
    assert.deepEqual(await producePublicPnpmRegistrySeedArtifact(root, fixture().source, { expectedPlan: { ...plan } }, fake.dependencies),
        { produced: false, reason: 'plan-changed' });
    const another = fixture();
    another.source.credentialBoundary = hash('different credential boundary');
    assert.deepEqual(await producePublicPnpmRegistrySeedArtifact(root, another.source, { expectedPlan: plan }, fake.dependencies),
        { produced: false, reason: 'plan-changed' });
    assert.deepEqual(fake.lookups, []);
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(await fs.readdir(root), []);
});

test('public DNS vetting rejects every unsafe/mixed/ambiguous answer before any dial', async t => {
    for (const addresses of [
        [], [{ address: '127.0.0.1', family: 4 }], [{ address: '10.0.0.1', family: 4 }], [{ address: '169.254.169.254', family: 4 }],
        [{ address: '168.63.129.16', family: 4 }], [{ address: '198.18.0.1', family: 4 }], [{ address: '192.0.2.1', family: 4 }],
        [{ address: '::ffff:8.8.8.8', family: 6 }], [{ address: '64:ff9b::0808:0808', family: 6 }],
        [{ address: '2001:db8::1', family: 6 }], [{ address: 'fc00::1', family: 6 }],
        [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }],
        [{ address: '8.8.8.8', family: 6 }], [{ address: 'invalid', family: 4 }],
        Array.from({ length: 17 }, () => ({ address: '8.8.8.8', family: 4 })),
    ]) {
        const root = await scratch(t), fake = fakeRegistry({ addresses });
        const result = await producePublicPnpmRegistrySeedArtifact(root, fixture().source, {}, fake.dependencies);
        assert.deepEqual(result, { produced: false, reason: 'artifact-unavailable' });
        assert.deepEqual(fake.lookups, ['registry.npmjs.org']);
        assert.deepEqual(fake.calls, [], 'invalid DNS does not dial');
        assert.deepEqual(await fs.readdir(root), []);
    }
});

test('public IPv6 is pinned directly, never re-resolved by a request or replaced by another DNS result', async t => {
    const root = await scratch(t);
    const fake = fakeRegistry({ addresses: [{ address: '2606:4700:4700::1111', family: 6 }, { address: '8.8.8.8', family: 4 }] });
    const result = await producePublicPnpmRegistrySeedArtifact(root, fixture().source, {}, fake.dependencies);
    assert.equal(result.produced, true);
    for (const { options } of fake.calls) {
        assert.equal(options.hostname, '2606:4700:4700::1111');
        assert.equal(options.family, 6);
        assert.equal(options.servername, 'registry.npmjs.org');
    }
});

test('redirect, unauthorized, compression, ambiguous headers or oversized/unknown bodies fail before any body read or follow-up request', async t => {
    const size = String(tarballs.get('@scope/b@2.1.0')!.length);
    const cases: FakeRegistryOptions[] = [
        { status: 301, headers: { location: 'http://127.0.0.1/sensitive', 'content-length': size } },
        { status: 302, headers: { location: 'https://another.example/redirect', 'content-length': size } },
        { status: 401 }, { status: 404 }, { status: 206 },
        { headers: { 'content-length': size, 'content-encoding': 'gzip' } },
        { headers: { 'content-length': size, 'content-encoding': ['identity', 'gzip'] } },
        { headers: { 'content-length': size, 'transfer-encoding': 'chunked' } },
        { headers: {} }, { headers: { 'content-length': '0' } },
        { headers: { 'content-length': '5, 6' } }, { headers: { 'content-length': String(32 * 1024 * 1024 + 1) } },
        { headers: { 'content-length': size }, rawHeaders: ['Content-Length', size, 'Content-Length', size] },
        { headers: { 'content-length': size }, rawHeaders: ['Content-Length', size, 'Content-Encoding', 'gzip'] },
    ];
    for (const fault of cases) {
        const root = await scratch(t), fake = fakeRegistry(fault);
        assert.deepEqual(await producePublicPnpmRegistrySeedArtifact(root, fixture().source, {}, fake.dependencies),
            { produced: false, reason: 'artifact-unavailable' });
        assert.deepEqual(fake.lookups, ['registry.npmjs.org']);
        assert.equal(fake.calls.length, 1);
        assert.equal(fake.calls[0].chunksRead, 0);
        assert.equal(fake.calls[0].requestDestroyed, true);
        assert.equal(fake.calls[0].agentDestroyed, 1);
        assert.deepEqual(await fs.readdir(root), []);
    }
});

test('stream truncation, overrun, wrong integrity, incomplete parser and socket errors fail generically and clean partial artifacts', async t => {
    const cases: FakeRegistryOptions[] = [
        { body: bytes => [bytes.subarray(0, bytes.length - 1)] },
        { body: bytes => [bytes, Buffer.from('overrun-secret-marker')] },
        { body: bytes => { const changed = Buffer.from(bytes); changed[changed.length - 1] ^= 1; return [changed]; } },
        { complete: false },
        { requestError: true },
        { responseError: true },
    ];
    for (const fault of cases) {
        const root = await scratch(t), fake = fakeRegistry(fault);
        assert.deepEqual(await producePublicPnpmRegistrySeedArtifact(root, fixture().source, {}, fake.dependencies),
            { produced: false, reason: 'artifact-unavailable' });
        assert.equal(fake.calls.length, 1);
        assert.equal(fake.calls[0].requestDestroyed, true);
        assert.equal(fake.calls[0].agentDestroyed, 1);
        assert.deepEqual(await fs.readdir(root), []);
    }
});

test('request deadlines include DNS, response headers, and body stream; no late request begins after DNS cancellation', async t => {
    let finishDns!: (addresses: Array<{ address: string; family: number }>) => void;
    const pendingDns = new Promise<Array<{ address: string; family: number }>>(resolve => { finishDns = resolve; });
    const root = await scratch(t), fake = fakeRegistry({ resolve: () => pendingDns });
    assert.deepEqual(await producePublicPnpmRegistrySeedArtifact(root, fixture().source, { requestTimeoutMs: 20 }, fake.dependencies),
        { produced: false, reason: 'artifact-unavailable' });
    finishDns([{ address: '8.8.8.8', family: 4 }]);
    await Promise.resolve();
    assert.equal(fake.calls.length, 0);
    assert.deepEqual(await fs.readdir(root), []);
    for (const fault of [{ hangRequest: true }, { hangBody: true }]) {
        const target = await scratch(t), hung = fakeRegistry(fault);
        assert.deepEqual(await producePublicPnpmRegistrySeedArtifact(target, fixture().source, { requestTimeoutMs: 30 }, hung.dependencies),
            { produced: false, reason: 'artifact-unavailable' });
        assert.equal(hung.calls.length, 1);
        assert.equal(hung.calls[0].requestDestroyed, true);
        assert.equal(hung.calls[0].agentDestroyed, 1);
        assert.deepEqual(await fs.readdir(target), []);
    }
});

test('caller cancellation while DNS or body is pending aborts transport and removes only its incomplete artifact', async t => {
    const controller = new AbortController();
    let entered!: () => void, finish!: (addresses: Array<{ address: string; family: number }>) => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<Array<{ address: string; family: number }>>(resolve => { finish = resolve; });
    const root = await scratch(t), fake = fakeRegistry({ resolve: () => { entered(); return wait; } });
    const pending = producePublicPnpmRegistrySeedArtifact(root, fixture().source, { signal: controller.signal }, fake.dependencies);
    await ready;
    controller.abort();
    assert.deepEqual(await pending, { produced: false, reason: 'artifact-unavailable' });
    finish([{ address: '8.8.8.8', family: 4 }]);
    assert.equal(fake.calls.length, 0);
    assert.deepEqual(await fs.readdir(root), []);
    const bodyController = new AbortController(), bodyRoot = await scratch(t), hung = fakeRegistry({ hangBody: true });
    const request = hung.dependencies.request;
    hung.dependencies.request = (opts, response) => request(opts, incoming => {
        response(incoming); setTimeout(() => bodyController.abort(), 5);
    });
    assert.deepEqual(await producePublicPnpmRegistrySeedArtifact(bodyRoot, fixture().source, { signal: bodyController.signal }, hung.dependencies),
        { produced: false, reason: 'artifact-unavailable' });
    assert.equal(hung.calls[0].requestDestroyed, true);
    assert.equal(hung.calls[0].agentDestroyed, 1);
    assert.deepEqual(await fs.readdir(bodyRoot), []);
});

test('aggregate producer budget prevents starting later tarballs and writer-owned rollback cannot remove another file', async t => {
    const plan = await verifiedPlan(), root = await scratch(t), fake = fakeRegistry();
    const first = tarballs.get('@scope/b@2.1.0')!;
    const maxBytes = Buffer.byteLength('PROPR-PNPM-SEED2\n') + 4 + Buffer.byteLength(JSON.stringify(plan)) + 4 + first.length + 4 + 2;
    assert.deepEqual(await producePublicPnpmRegistrySeedArtifact(root, fixture().source, { expectedPlan: plan, maxBytes }, fake.dependencies),
        { produced: false, reason: 'artifact-unavailable' });
    assert.equal(fake.calls.length, 1);
    assert.deepEqual(await fs.readdir(root), []);
    const result = await producePublicPnpmRegistrySeedArtifact(root, fixture().source, {}, fakeRegistry().dependencies);
    assert.ok(result.produced);
    const filename = path.join(root, PUBLIC_PNPM_SEED_FILENAME);
    await discardCreatedPublicPnpmSeedArtifact({ ...result.artifact });
    assert.equal(await fs.stat(filename).then(stat => stat.isFile()), true, 'copied receipt has no deletion authority');
    const original = path.join(root, 'retained-original');
    await fs.rename(filename, original);
    await fs.writeFile(filename, 'foreign sentinel', { mode: 0o600 });
    await discardCreatedPublicPnpmSeedArtifact(result.artifact);
    assert.equal(await fs.readFile(filename, 'utf8'), 'foreign sentinel');
    assert.equal(await fs.stat(original).then(stat => stat.isFile()), true);
    const ownRoot = await scratch(t);
    const own = await producePublicPnpmRegistrySeedArtifact(ownRoot, fixture().source, {}, fakeRegistry().dependencies);
    assert.ok(own.produced);
    await discardCreatedPublicPnpmSeedArtifact(own.artifact);
    assert.deepEqual(await fs.readdir(ownRoot), []);
});

test('DNS address values are snapshotted for the vetted dial, not re-read from mutable resolver properties', async t => {
    const root = await scratch(t);
    const fake = fakeRegistry({
        resolve: async () => {
            let reads = 0;
            return [{ get address() { return reads++ === 0 ? '8.8.8.8' : '127.0.0.1'; }, family: 4 }];
        },
    });
    const result = await producePublicPnpmRegistrySeedArtifact(root, fixture().source, {}, fake.dependencies);
    assert.ok(result.produced);
    assert.ok(fake.calls.every(call => call.options.hostname === '8.8.8.8'));
});

test('v2 graph and replay blueprint retain validated root/snapshot edges and only safe declarative package metadata', async t => {
    const plan = await verifiedPlan();
    assert.equal(plan.format, 'propr-public-pnpm-tarballs-v2');
    assert.ok(Object.isFrozen(plan.graph) && Object.isFrozen(plan.graph.roots) && Object.isFrozen(plan.graph.snapshots));
    assert.deepEqual(plan.graph.roots, [{ field: 'dependencies', name: 'a', specifier: '^1.2.0', version: '1.2.3' }]);
    assert.deepEqual(plan.graph.snapshots, [
        { key: '@scope/b@2.1.0', references: [] },
        { key: 'a@1.2.3', references: [{ field: 'dependencies', name: '@scope/b', version: '2.1.0' }] },
    ]);
    const root = await scratch(t);
    const artifact = await createPublicPnpmSeedArtifact(root, plan, fakeTarballSource().source);
    const prepared = await preparePublicPnpmReplay(root, plan, artifact);
    assert.ok(prepared);
    assert.deepEqual(JSON.parse(prepared.manifestJson), { name: 'propr-public-pnpm-replay', version: '1.0.0', private: true, packageManager: `pnpm@${version}`, dependencies: { a: '^1.2.0' } });
    const lock = parse(prepared.lockYaml);
    assert.deepEqual(lock, {
        lockfileVersion: '9.0',
        settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
        importers: { '.': { dependencies: { a: { specifier: '^1.2.0', version: '1.2.3' } } } },
        packages: {
            '@scope/b@2.1.0': { hasBin: true, resolution: {
                integrity: integrity(tarballs.get('@scope/b@2.1.0')!),
                tarball: 'http://127.0.0.1:17381/@scope/b/-/b-2.1.0.tgz',
            } },
            'a@1.2.3': { resolution: {
                integrity: integrity(tarballs.get('a@1.2.3')!),
                tarball: 'http://127.0.0.1:17381/a/-/a-1.2.3.tgz',
            } },
        },
        snapshots: { '@scope/b@2.1.0': {}, 'a@1.2.3': { dependencies: { '@scope/b': '2.1.0' } } },
    });
    for (const key of ['@scope/b@2.1.0', 'a@1.2.3'] as const) {
        assert.equal(new URL(lock.packages[key].resolution.tarball).origin, 'http://127.0.0.1:17381');
    }
    assert.equal(prepared.manifestJson.includes(privateMarker), false);
    assert.equal(prepared.entries, 2);
    assert.equal(prepared.files, 2);
    assert.equal(prepared.paths, 4, 'implicit package directories count toward bounds');
    assert.ok(prepared.inflatedBytes >= prepared.fileBytes && prepared.fileBytes > 0);
    assert.ok(Object.isFrozen(prepared) && Object.isFrozen(prepared.artifact));
    assert.deepEqual(await fs.readdir(root), [PUBLIC_PNPM_SEED_FILENAME], 'preparation never extracts package files');
    assert.equal(await preparePublicPnpmReplay(root, plan, artifact, { maxInflatedBytes: prepared.inflatedBytes - 1 }), null);
    assert.equal(await preparePublicPnpmReplay(root, plan, artifact, { maxEntries: 1 }), null);
    assert.equal(await preparePublicPnpmReplay(root, plan, artifact, { maxPaths: 3 }), null);
    assert.ok(await preparePublicPnpmReplay(root, plan, artifact, { maxInflatedBytes: prepared.inflatedBytes, maxEntries: 2 }));
});

test('unsupported package/platform/build metadata fails closed before replay planning and freeform deprecation text is never forwarded', async () => {
    for (const metadata of [{ engines: { node: 'file:../../private' } }, { cpu: ['../../bad'] }, { optional: 'true' }, { requiresBuild: 1 }, { libc: ['x', '!../'] }]) {
        const lock = lockFixture();
        Object.assign(lock.packages['a@1.2.3'], metadata);
        await refused({ lock: stringify(lock) });
    }
    const invalidSnapshot = lockFixture();
    Object.assign(invalidSnapshot.snapshots['a@1.2.3'], { optional: 'true' });
    await refused({ lock: stringify(invalidSnapshot) });
    const lock = lockFixture();
    Object.assign(lock.packages['a@1.2.3'], { deprecated: 'not forwarded arbitrary message', engines: { node: '>=18.0.0' }, cpu: ['x64', '!arm'], requiresBuild: true });
    const plan = await verifiedPlan({ lock: stringify(lock) });
    const entry = plan.packages.find(pkg => pkg.name === 'a')!;
    assert.deepEqual(entry.metadata, { engines: { node: '>=18.0.0' }, cpu: ['x64', '!arm'], requiresBuild: true });
    assert.ok(Object.isFrozen(entry.metadata) && Object.isFrozen(entry.metadata.engines) && Object.isFrozen(entry.metadata.cpu));
    assert.equal(JSON.stringify(plan).includes('not forwarded'), false);
});

function rawTarEntry(name: string, value: string | Buffer, options: { type?: string; link?: string; prefix?: string; mode?: number; paddedByte?: number } = {}): Buffer {
    const body = Buffer.from(value);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write((options.mode ?? 0o644).toString(8).padStart(7, '0') + '\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
    header.write('00000000000\0', 136);
    header.fill(32, 148, 156);
    header.write(options.type ?? '0', 156);
    if (options.link) header.write(options.link, 157, 100);
    header.write('ustar\0', 257);
    header.write('00', 263);
    if (options.prefix) header.write(options.prefix, 345, 155);
    header.write([...header].reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    return Buffer.concat([header, body, Buffer.alloc((512 - body.length % 512) % 512, options.paddedByte ?? 0)]);
}
const packageA = rawTarEntry('package/package.json', '{"name":"a","version":"1.2.3"}');
function rawArchive(...entries: Buffer[]): Buffer {
    return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}
async function replayArchiveFixture(t: { after: (callback: () => Promise<void>) => void }, bytes: Buffer) {
    const lock = lockFixture();
    lock.packages['a@1.2.3'].resolution.integrity = integrity(bytes);
    const plan = await verifiedPlan({ lock: stringify(lock) });
    const directory = await scratch(t);
    const fallback = fakeTarballSource();
    const source: PublicPnpmTarballSource = {
        async open(entry, options) {
            if (entry.name !== 'a') return fallback.source.open(entry, options);
            assert.ok(bytes.length <= options.maxBytes);
            return { contentLength: bytes.length, chunks: (async function* () { yield bytes; })(), close() {} };
        },
    };
    const artifact = await createPublicPnpmSeedArtifact(directory, plan, source);
    return { directory, plan, artifact };
}

test('replay rejects verified but unsafe tar paths, symlinks, hardlinks, special/PAX/GNU types, duplicates, collisions and unsafe modes', async t => {
    const cases = [
        rawTarEntry('package/../escape', 'x'),
        rawTarEntry('/root/escape', 'x'),
        rawTarEntry('other/escape', 'x'),
        rawTarEntry('package/\\escape', 'x'),
        rawTarEntry('package/link', '', { type: '2', link: '/root' }),
        rawTarEntry('package/link', '', { type: '1', link: 'package/package.json' }),
        ...['3', '4', '6', 'x', 'g', 'L', 'K', 'S'].map(type => rawTarEntry('package/special', '', { type })),
        rawTarEntry('package/package.json', 'duplicate'),
        rawTarEntry('package/PACKAGE.JSON', 'case collision'),
        rawTarEntry('package/setuid', 'x', { mode: 0o4755 }),
    ];
    for (const extra of cases) {
        const f = await replayArchiveFixture(t, rawArchive(packageA, extra));
        assert.equal(await preparePublicPnpmReplay(f.directory, f.plan, f.artifact), null);
        assert.deepEqual(await fs.readdir(f.directory), [PUBLIC_PNPM_SEED_FILENAME]);
    }
    for (const pair of [
        [rawTarEntry('package/file', 'x'), rawTarEntry('package/file/child', 'x')],
        [rawTarEntry('package/file/child', 'x'), rawTarEntry('package/file', 'x')],
        [rawTarEntry('package/Foo/a', 'x'), rawTarEntry('package/foo/b', 'x')],
    ]) {
        const f = await replayArchiveFixture(t, rawArchive(packageA, ...pair));
        assert.equal(await preparePublicPnpmReplay(f.directory, f.plan, f.artifact), null);
    }
});

test('strict replay tar framing, checksum, padding, gzip output cap and exact package manifest identity are verified', async t => {
    const corrupted = Buffer.from(packageA);
    corrupted[0] ^= 1;
    const cases = [
        rawArchive(corrupted),
        rawArchive(rawTarEntry('package/package.json', '{"name":"other","version":"1.2.3"}')),
        rawArchive(rawTarEntry('package/package.json', '{"name":"a","version":"2.0.0"}')),
        rawArchive(rawTarEntry('package/package.json', '{"name":"first","name":"a","version":"1.2.3"}')),
        rawArchive(rawTarEntry('package/index.js', 'no manifest')),
        rawArchive(packageA, rawTarEntry('package/padding', 'x', { paddedByte: 1 })),
        gzipSync(Buffer.concat([packageA, Buffer.alloc(512)])),
        gzipSync(Buffer.concat([packageA, Buffer.alloc(1024), packageA, Buffer.alloc(1024)])),
        gzipSync(Buffer.concat([packageA, Buffer.alloc(1025)])),
    ];
    for (const bytes of cases) {
        const f = await replayArchiveFixture(t, bytes);
        assert.equal(await preparePublicPnpmReplay(f.directory, f.plan, f.artifact), null);
    }
    const heavy = await replayArchiveFixture(t, rawArchive(packageA, rawTarEntry('package/big', Buffer.alloc(256 * 1024))));
    assert.equal(await preparePublicPnpmReplay(heavy.directory, heavy.plan, heavy.artifact, { maxInflatedBytes: 32 * 1024 }), null);
});

test('USTAR literal name, prefix and link fields cannot conceal BOMs or alias the canonical manifest', async t => {
    const manifest = '{"name":"a","version":"1.2.3"}';
    const split = await replayArchiveFixture(t, rawArchive(rawTarEntry('package.json', manifest, { prefix: 'package' })));
    assert.ok(await preparePublicPnpmReplay(split.directory, split.plan, split.artifact), 'ordinary split USTAR path is valid');
    for (const entry of [
        rawTarEntry('\uFEFFpackage/package.json', manifest),
        rawTarEntry('package.json', manifest, { prefix: '\uFEFFpackage' }),
        rawTarEntry('\uFEFFpackage.json', manifest, { prefix: 'package' }),
        rawTarEntry('package/package.json', manifest, { link: '\uFEFF' }),
    ]) {
        const fixture = await replayArchiveFixture(t, rawArchive(entry));
        assert.equal(await preparePublicPnpmReplay(fixture.directory, fixture.plan, fixture.artifact), null);
        assert.deepEqual(await fs.readdir(fixture.directory), [PUBLIC_PNPM_SEED_FILENAME]);
    }
});

test('safe package directories and regular descendants are inspected but never extracted', async t => {
    const f = await replayArchiveFixture(t, rawArchive(rawTarEntry('package/', '', { type: '5' }), packageA,
        rawTarEntry('package/dist/', '', { type: '5' }), rawTarEntry('package/dist/index.js', 'safe synthetic code')));
    const prepared = await preparePublicPnpmReplay(f.directory, f.plan, f.artifact);
    assert.ok(prepared);
    assert.equal(prepared.entries, 5);
    assert.equal(prepared.files, 3);
    assert.equal(prepared.paths, 6);
    assert.deepEqual(await fs.readdir(f.directory), [PUBLIC_PNPM_SEED_FILENAME]);
});

test('tampered or forged replay artifacts never acquire preparation/launch authority; cancellation retains original raw artifact only', async t => {
    const plan = await verifiedPlan();
    const root = await scratch(t);
    const artifact = await createPublicPnpmSeedArtifact(root, plan, fakeTarballSource().source);
    assert.equal(await preparePublicPnpmReplay(root, { ...plan }, artifact), null);
    assert.equal(await preparePublicPnpmReplay(root, plan, { ...artifact, digest: hash('other') }), null);
    const controller = new AbortController();
    controller.abort();
    assert.equal(await preparePublicPnpmReplay(root, plan, artifact, { signal: controller.signal }), null);
    assert.deepEqual(await fs.readdir(root), [PUBLIC_PNPM_SEED_FILENAME]);
    const file = path.join(root, PUBLIC_PNPM_SEED_FILENAME), bytes = await fs.readFile(file);
    const tampered = Buffer.from(bytes);
    tampered[tampered.length - 1] ^= 1;
    await fs.writeFile(file, tampered);
    assert.equal(await preparePublicPnpmReplay(root, plan, { digest: hash(tampered), bytes: tampered.length }), null);
});

test('networkless launch contract requires the exact trusted local helper/target/tool pin and acceptance, refuses arbitrary runtime/command or forged preparation', async t => {
    const plan = await verifiedPlan();
    const root = await scratch(t);
    const artifact = await createPublicPnpmSeedArtifact(root, plan, fakeTarballSource().source);
    const prepared = await preparePublicPnpmReplay(root, plan, artifact);
    assert.ok(prepared);
    const pin: TrustedPnpmReplayHelperPin = { protocol: PNPM_REPLAY_PROTOCOL, helperImageDigest: hash('synthetic pinned helper'),
        helperExecutableDigest: hash('synthetic reviewed helper executable'), toolIntegrity: 'sha512-8N2oWA8O6UgcXHmh2Se5Fk8sR46QmSrSaLuyRlpzaYQ5HWMz0sMnkTV4soBK8zR0ylVLopwEqLEwYKcXZ1rjrA==',
        managerVersion: version, runtimeImageDigest: plan.imageDigest };
    const observed: InspectedPnpmReplayHelper = { ...pin, localCached: true, nativeReplayAcceptanceVerified: true, strictResourceLimitsSupported: true };
    assert.equal(networklessPnpmReplayContract(prepared), null);
    assert.equal(networklessPnpmReplayContract(prepared, pin), null);
    assert.equal(networklessPnpmReplayContract({ ...prepared }, pin, observed), null);
    for (const change of [{ helperImageDigest: hash('different') }, { helperExecutableDigest: hash('different') }, { managerVersion: '10.12.2' },
        { runtimeImageDigest: hash('different') }, { toolIntegrity: integrity(Buffer.from('different')) }]) {
        assert.equal(networklessPnpmReplayContract(prepared, pin, { ...observed, ...change }), null);
    }
    for (const field of ['localCached', 'nativeReplayAcceptanceVerified', 'strictResourceLimitsSupported'] as const) {
        assert.equal(networklessPnpmReplayContract(prepared, pin, { ...observed, [field]: false } as unknown as InspectedPnpmReplayHelper), null);
    }
    const contract = networklessPnpmReplayContract(prepared, pin, observed);
    assert.ok(contract);
    assert.ok(contract.noHelperMounts && contract.maxOutputBytes > contract.maxNativeStoreBytes);
    const wrongPin = { ...pin, toolIntegrity: integrity(Buffer.from('different actual tool')) };
    assert.equal(networklessPnpmReplayContract(prepared, wrongPin, { ...observed, ...wrongPin }), null);
    assert.equal(contract.image, `sha256:${pin.helperImageDigest}`);
    const args = contract.fixedCreateOptions;
    assert.equal(args[args.indexOf('--network') + 1], 'none');
    assert.equal(args[args.indexOf('--user') + 1], '1000:1000');
    assert.equal(args[args.indexOf('--cap-drop') + 1], 'ALL');
    assert.ok(args.includes('--read-only') && args.includes('--pull=never') && args.includes('no-new-privileges'));
    assert.ok(!args.includes('--mount') && !args.includes('-v') && !args.includes('--privileged') && !args.includes('-e'));
    assert.equal(contract.fixedEntrypointArgs[0], '-i');
    assert.equal(contract.fixedEntrypointArgs.at(-2), PNPM_REPLAY_HELPER_PATH);
    assert.ok(contract.fixedEntrypointArgs.includes('npm_config_ignore_scripts=true'));
    assert.equal(contract.seedTarget, PNPM_REPLAY_SEED_TARGET);
    assert.equal(contract.requiresVerifiedManagedVolume, true);
    assert.equal(contract.requiresPhysicalAdmission, true);
    assert.equal(contract.maxNativeStoreBytes, 512 * 1024 * 1024);
    assert.ok(Object.isFrozen(contract) && Object.isFrozen(contract.fixedCreateOptions));
});

test('regular USTAR entries cannot hide device numbers or private extension bytes behind a valid checksum', async t => {
    const rewritten = (offset: number, bytes: Buffer) => {
        const entry = Buffer.from(packageA);
        bytes.copy(entry, offset);
        entry.fill(32, 148, 156);
        entry.write([...entry.subarray(0, 512)].reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
        return entry;
    };
    for (const entry of [rewritten(329, Buffer.from('0000001\0')), rewritten(500, Buffer.from('X'))]) {
        const f = await replayArchiveFixture(t, rawArchive(entry));
        assert.equal(await preparePublicPnpmReplay(f.directory, f.plan, f.artifact), null);
    }
});


function framedNativeInput(raw: Buffer, artifact = { digest: hash(raw), bytes: raw.length }): Buffer {
    const envelope = Buffer.from(JSON.stringify({ protocol: PNPM_REPLAY_PROTOCOL, artifact }));
    const size = Buffer.alloc(4); size.writeUInt32BE(envelope.length);
    return Buffer.concat([Buffer.from(PNPM_NATIVE_INPUT_MAGIC), size, envelope, raw]);
}
async function nativeInputFixture(t: { after: (callback: () => Promise<void>) => void }) {
    const plan = await verifiedPlan(), root = await scratch(t);
    const artifact = await createPublicPnpmSeedArtifact(root, plan, fakeTarballSource().source);
    const prepared = await preparePublicPnpmReplay(root, plan, artifact); assert.ok(prepared);
    const header = publicPnpmNativeInputHeader(prepared); assert.ok(header);
    assert.equal(publicPnpmNativeInputHeader({ ...prepared }), null);
    const raw = await fs.readFile(path.join(root, PUBLIC_PNPM_SEED_FILENAME));
    const framed = Buffer.concat([header, raw]);
    assert.ok(framed.equals(framedNativeInput(raw)));
    return { plan, root, raw, framed, artifact, prepared };
}

test('helper canonical serialized plan validates exact supported graph but never grants authenticated source brand', async () => {
    const original = await verifiedPlan();
    const raw = Buffer.from(JSON.stringify(original));
    const parsed = parsePublicPnpmSeedReplayPlan(raw); assert.ok(parsed);
    assert.deepEqual(parsed, original);
    assert.equal(isVerifiedPublicPnpmSeedPlan(parsed), false);
    assert.ok(Object.isFrozen(parsed) && Object.isFrozen(parsed.graph) && Object.isFrozen(parsed.packages[0].metadata));
    const bad = [
        { ...original, packages: original.packages.slice().reverse() },
        { ...original, packages: original.packages.map((pkg, i) => i ? pkg : { ...pkg, tarball: 'https://other.invalid/pkg.tgz' }) },
        { ...original, graph: { ...original.graph, snapshots: original.graph.snapshots.map(snapshot => ({ ...snapshot, references: [] })) } },
        { ...original, graph: { ...original.graph, roots: [...original.graph.roots, original.graph.roots[0]] } },
        { ...original, graph: { ...original.graph, roots: original.graph.roots.map(root => ({ ...root, specifier: 'file:/tmp/x' })) } },
        { ...original, extra: true },
    ];
    for (const mutated of bad) assert.equal(parsePublicPnpmSeedReplayPlan(Buffer.from(JSON.stringify(mutated))), null);
    assert.equal(parsePublicPnpmSeedReplayPlan(Buffer.from(raw.toString().replace('"repositoryId":21', '"repositoryId":99,"repositoryId":21'))), null);
    assert.equal(parsePublicPnpmSeedReplayPlan(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw])), null);
});

test('native stdin revalidates exact outer digest, frames, tar contents, pinned plan and terminal EOF before publishing immutable file identities', async t => {
    const f = await nativeInputFixture(t);
    const root = await scratch(t);
    async function* split(input: Buffer) { for (let offset = 0; offset < input.length; offset += 17) yield input.subarray(offset, offset + 17); }
    const result = await readPublicPnpmNativeInput(split(f.framed), root, new AbortController().signal);
    assert.deepEqual(result.artifact, f.artifact);
    assert.deepEqual(result.plan, f.plan);
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.packages) && Object.isFrozen(result.packages[0].files) && Object.isFrozen(result.packages[0].files[0].identity));
    assert.equal(result.packages.length, 2);
    for (const [i, pkg] of result.packages.entries()) {
        const source = f.plan.packages[i];
        assert.equal(pkg.pathname, new URL(source.tarball).pathname);
        assert.equal(integrity(await fs.readFile(pkg.filename)), source.integrity);
        assert.equal(pkg.files[0].path, 'package.json');
        assert.equal(pkg.files[0].identity.archiveMode, 0o644);
    }
    const badFrame = Buffer.from(f.raw); badFrame[badFrame.length - 1] ^= 1;
    for (const frame of [f.framed.subarray(0, -1), Buffer.concat([f.framed, Buffer.from('extra')]),
        framedNativeInput(f.raw, { digest: hash('wrong'), bytes: f.raw.length }), framedNativeInput(badFrame),
        framedNativeInput(f.raw, { digest: hash(f.raw), bytes: f.raw.length - 1 })]) {
        const rejected = await scratch(t);
        await assert.rejects(readPublicPnpmNativeInput(split(frame), rejected, new AbortController().signal));
        assert.deepEqual(await fs.readdir(rejected), []);
    }
});

test('native stdin declines optional graph and cancellation while awaiting a frame without leaving scratch files', async t => {
    const lock = lockFixture();
    Object.assign(lock.packages['@scope/b@2.1.0'], { optional: true });
    const plan = await verifiedPlan({ lock: stringify(lock) }), rawRoot = await scratch(t), root = await scratch(t);
    const artifact = await createPublicPnpmSeedArtifact(rawRoot, plan, fakeTarballSource().source);
    const framed = framedNativeInput(await fs.readFile(path.join(rawRoot, PUBLIC_PNPM_SEED_FILENAME)), artifact);
    await assert.rejects(readPublicPnpmNativeInput(Readable.from([framed]), root, new AbortController().signal));
    assert.deepEqual(await fs.readdir(root), []);
    const controller = new AbortController();
    const pending = readPublicPnpmNativeInput({ async *[Symbol.asyncIterator]() { await new Promise(() => {}); } }, root, controller.signal);
    controller.abort();
    await assert.rejects(pending);
    assert.deepEqual(await fs.readdir(root), []);
});

async function mockNativeStore(t: { after: (callback: () => Promise<void>) => void }) {
    const fixture = await nativeInputFixture(t), temp = await scratch(t);
    const input = await readPublicPnpmNativeInput(Readable.from([fixture.framed]), temp, new AbortController().signal);
    const store = await scratch(t);
    const contentNames: string[] = [], indexNames: string[] = [];
    const put = async (relative: string, value: string | Buffer) => {
        const filename = path.join(store, relative); await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
        await fs.writeFile(filename, value, { flag: 'wx', mode: 0o600 });
        return filename;
    };
    for (const [i, pkg] of input.plan.packages.entries()) {
        const file = input.packages[i].files[0].identity;
        const val = JSON.stringify({ name: pkg.name, version: pkg.version, scripts: { postinstall: 'not executed' } });
        assert.equal(integrity(Buffer.from(val)), file.integrity);
        const digest = Buffer.from(file.integrity.slice(7), 'base64').toString('hex');
        contentNames.push(await put(`v10/files/${digest.slice(0, 2)}/${digest.slice(2)}`, val));
        const archive = Buffer.from(pkg.integrity.slice(7), 'base64').toString('hex').slice(0, 64);
        indexNames.push(await put(`v10/index/${archive.slice(0, 2)}/${archive.slice(2)}-${pkg.name.replace('/', '+')}@${pkg.version}.json`,
            JSON.stringify({ name: pkg.name, version: pkg.version, requiresBuild: true, files: { 'package.json': { checkedAt: Date.now(), integrity: file.integrity, mode: 0o644, size: file.bytes } } })));
    }
    return { input, store, contentNames, indexNames, fixture };
}

test('native store emits only verified exact package member and index bytes, with bounded receipt and no forged output authority', async t => {
    const f = await mockNativeStore(t), signal = new AbortController().signal;
    const receipt = await inspectPublicPnpmNativeStore(f.store, f.input, signal);
    assert.equal(receipt.files.length, 4);
    const output: Buffer[] = [];
    const sink = new Writable({ write(chunk: Buffer, _encoding, done) { output.push(Buffer.from(chunk)); done(); } });
    await assert.rejects(emitPublicPnpmNativeStore(f.store, { ...receipt }, sink, signal));
    assert.equal(output.length, 0);
    await emitPublicPnpmNativeStore(f.store, receipt, sink, signal);
    const all = Buffer.concat(output), start = PNPM_NATIVE_STORE_MAGIC.length + 4;
    assert.ok(all.subarray(0, PNPM_NATIVE_STORE_MAGIC.length).equals(Buffer.from(PNPM_NATIVE_STORE_MAGIC)));
    const length = all.readUInt32BE(PNPM_NATIVE_STORE_MAGIC.length);
    assert.deepEqual(JSON.parse(all.subarray(start, start + length).toString('utf8')), receipt);
    let next = start + length;
    for (const file of receipt.files) {
        const bytes = all.subarray(next, next + file.bytes); assert.equal(hash(bytes), file.sha256); next += file.bytes;
    }
    assert.equal(next, all.length);
    await assert.rejects(inspectPublicPnpmNativeStore(f.store, { ...f.input } as NativeReplayInput, signal));
});

test('native store rejects changed, incomplete, unreferenced and linked data plus altered index metadata', async t => {
    const f = await mockNativeStore(t), signal = new AbortController().signal;
    const original = await fs.readFile(f.contentNames[0]);
    await fs.writeFile(f.contentNames[0], Buffer.alloc(original.length));
    await assert.rejects(inspectPublicPnpmNativeStore(f.store, f.input, signal));
    await fs.writeFile(f.contentNames[0], original);
    const index = await fs.readFile(f.indexNames[0]);
    const value = JSON.parse(index.toString('utf8'));
    value.files['package.json'].mode = 0o4644;
    await fs.writeFile(f.indexNames[0], JSON.stringify(value));
    await assert.rejects(inspectPublicPnpmNativeStore(f.store, f.input, signal));
    await fs.writeFile(f.indexNames[0], index.toString('utf8').replace('"requiresBuild":true', '"requiresBuild":false,"requiresBuild":true'));
    await assert.rejects(inspectPublicPnpmNativeStore(f.store, f.input, signal));
    await fs.writeFile(f.indexNames[0], index);
    const unrelated = path.join(f.store, 'unrelated'); await fs.writeFile(unrelated, 'private home marker');
    await assert.rejects(inspectPublicPnpmNativeStore(f.store, f.input, signal)); await fs.unlink(unrelated);
    await fs.unlink(f.contentNames[0]);
    await assert.rejects(inspectPublicPnpmNativeStore(f.store, f.input, signal));
    await fs.symlink(f.contentNames[1], f.contentNames[0]);
    await assert.rejects(inspectPublicPnpmNativeStore(f.store, f.input, signal));
    await fs.unlink(f.contentNames[0]); await fs.writeFile(f.contentNames[0], original, { mode: 0o600 });
    const receipt = await inspectPublicPnpmNativeStore(f.store, f.input, signal);
    await fs.writeFile(f.contentNames[0], Buffer.alloc(original.length));
    const sink = new Writable({ write(_bytes, _encoding, done) { done(); } });
    await assert.rejects(emitPublicPnpmNativeStore(f.store, receipt, sink, signal));
});


async function receiverFixture(t: { after: (callback: () => Promise<void>) => void }) {
    const f = await mockNativeStore(t), signal = new AbortController().signal;
    const receipt = await inspectPublicPnpmNativeStore(f.store, f.input, signal);
    const chunks: Buffer[] = [];
    await emitPublicPnpmNativeStore(f.store, receipt, new Writable({ write(bytes: Buffer, _encoding, done) { chunks.push(Buffer.from(bytes)); done(); } }), signal);
    const output = Buffer.concat(chunks);
    const pin: TrustedPnpmReplayHelperPin = { protocol: PNPM_REPLAY_PROTOCOL, helperImageDigest: hash('exact synthetic helper image'), helperExecutableDigest: hash('exact helper'),
        toolIntegrity: 'sha512-8N2oWA8O6UgcXHmh2Se5Fk8sR46QmSrSaLuyRlpzaYQ5HWMz0sMnkTV4soBK8zR0ylVLopwEqLEwYKcXZ1rjrA==', managerVersion: version, runtimeImageDigest: f.fixture.plan.imageDigest };
    const contract = networklessPnpmReplayContract(f.fixture.prepared, pin, { ...pin, localCached: true, nativeReplayAcceptanceVerified: true, strictResourceLimitsSupported: true });
    assert.ok(contract);
    const completion: NativeHelperCompletion = { protocol: PNPM_REPLAY_PROTOCOL, image: contract.image, executableDigest: contract.helperExecutableDigest,
        containerId: hash('native helper container'), daemonDigest: hash('fake-seed-daemon'), exitCode: 0, removed: true };
    const receive = (scratch: string, wire = output, done = completion, options = {}) => receivePublicPnpmNativeSeed(contract, { raw: f.fixture.root, scratch }, { output: Readable.from([wire]), completion: Promise.resolve(done) }, options);
    return { contract, completion, output, receive, raw: f.fixture.root };
}
function changeNativeOutput(output: Buffer, change: (receipt: { protocol: string; artifact: { digest: string; bytes: number }; managerVersion: string; files: Array<{ path: string; bytes: number; sha256: string; mode: number }> }, frames: Buffer[]) => void): Buffer {
    const start = PNPM_NATIVE_STORE_MAGIC.length + 4, length = output.readUInt32BE(PNPM_NATIVE_STORE_MAGIC.length);
    const receipt = JSON.parse(output.subarray(start, start + length).toString('utf8'));
    let next = start + length;
    const frames = receipt.files.map((file: { bytes: number }) => { const data = Buffer.from(output.subarray(next, next + file.bytes)); next += file.bytes; return data; });
    change(receipt, frames);
    const header = Buffer.from(JSON.stringify(receipt)), size = Buffer.alloc(4); size.writeUInt32BE(header.length);
    return Buffer.concat([Buffer.from(PNPM_NATIVE_STORE_MAGIC), size, header, ...frames]);
}
async function collect(input: AsyncIterable<Uint8Array>): Promise<Buffer> {
    const result: Buffer[] = [];
    for await (const bytes of input) result.push(Buffer.from(bytes));
    return Buffer.concat(result);
}

test('controller receiver independently attests exact complete helper output and source scope; private one-file bundle has verified bytes', async t => {
    const f = await receiverFixture(t), temp = await scratch(t);
    const seed = await f.receive(temp); assert.ok(seed);
    assert.equal(seed.artifact.digest, hash(f.output)); assert.equal(seed.artifact.bytes, f.output.length);
    assert.deepEqual(seed.rawArtifact, f.contract.prepared.artifact);
    assert.equal(seed.scope.repositoryId, f.contract.prepared.plan.repositoryId); assert.equal(seed.scope.credentialBoundary, f.contract.prepared.plan.credentialBoundary);
    assert.equal(seed.daemonDigest, f.completion.daemonDigest);
    assert.deepEqual(await fs.readdir(temp), [NATIVE_SEED_BUNDLE_FILENAME]);
    assert.equal((await fs.stat(path.join(temp, NATIVE_SEED_BUNDLE_FILENAME))).mode & 0o777, 0o400);
    assert.deepEqual(await collect(readReceivedNativeSeed(seed, new AbortController().signal)), f.output);
    assert.throws(() => readReceivedNativeSeed({ ...seed }, new AbortController().signal));
    await discardReceivedNativeSeed(seed); assert.deepEqual(await fs.readdir(temp), []);
    assert.throws(() => readReceivedNativeSeed(seed, new AbortController().signal));
});

test('controller independently rejects forged archive identities even if helper repairs per-file SHA256, changed index/path, incomplete/extra frames or unsuccessful cleanup', async t => {
    const f = await receiverFixture(t);
    const contentChanged = changeNativeOutput(f.output, (receipt, frames) => {
        const i = receipt.files.findIndex(file => file.path.startsWith('v10/files/'));
        frames[i][0] ^= 1; receipt.files[i].sha256 = hash(frames[i]); // self-consistent malicious helper, wrong raw member SHA512
    });
    const indexChanged = changeNativeOutput(f.output, (receipt, frames) => {
        const i = receipt.files.findIndex(file => file.path.startsWith('v10/index/'));
        const index = JSON.parse(frames[i].toString('utf8')); index.files['package.json'].mode = 0o4644;
        frames[i] = Buffer.from(JSON.stringify(index)); receipt.files[i].bytes = frames[i].length; receipt.files[i].sha256 = hash(frames[i]);
    });
    const bad = [contentChanged, indexChanged, f.output.subarray(0, -1), Buffer.concat([f.output, Buffer.from('extra')]),
        changeNativeOutput(f.output, receipt => { receipt.artifact.digest = hash('wrong raw artifact'); }),
        changeNativeOutput(f.output, receipt => { receipt.files[0].path = '../other'; }),
        changeNativeOutput(f.output, receipt => { receipt.files[1].path = receipt.files[0].path; }),
        changeNativeOutput(f.output, receipt => { receipt.files[0].mode = 0o4777; }),
        changeNativeOutput(f.output, (receipt, frames) => { receipt.files.pop(); frames.pop(); })];
    for (const wire of bad) {
        const temp = await scratch(t); assert.equal(await f.receive(temp, wire), null); assert.deepEqual(await fs.readdir(temp), []);
    }
    for (const done of [{ ...f.completion, exitCode: 1 }, { ...f.completion, removed: false }, { ...f.completion, image: `sha256:${hash('different image')}` }]) {
        const temp = await scratch(t); assert.equal(await f.receive(temp, f.output, done), null); assert.deepEqual(await fs.readdir(temp), []);
    }
    const temp = await scratch(t); assert.equal(await f.receive(temp, f.output, f.completion, { maxBytes: f.output.length - 1 }), null);
    assert.deepEqual(await fs.readdir(temp), []);
    assert.equal(await receivePublicPnpmNativeSeed({ ...f.contract }, { raw: f.raw, scratch: temp }, { output: Readable.from([f.output]), completion: Promise.resolve(f.completion) }), null);
});

test('receiver cancellation waiting on trusted helper cleanup and preexisting destination preserve only owned state', async t => {
    const f = await receiverFixture(t), temp = await scratch(t);
    const controller = new AbortController();
    async function* output() { yield f.output; setTimeout(() => controller.abort(), 20); }
    const pending = receivePublicPnpmNativeSeed(f.contract, { raw: f.raw, scratch: temp }, { output: output(), completion: new Promise(() => {}) }, { signal: controller.signal });
    assert.equal(await pending, null); assert.deepEqual(await fs.readdir(temp), []);
    const existing = path.join(temp, NATIVE_SEED_BUNDLE_FILENAME); await fs.writeFile(existing, 'original', { flag: 'wx', mode: 0o600 });
    assert.equal(await f.receive(temp), null); assert.equal(await fs.readFile(existing, 'utf8'), 'original');
});

test('trusted importer persists only the exact opaque verified bundle; trailing/truncated/mismatched bytes never leave a file', async t => {
    const f = await receiverFixture(t), temp = await scratch(t), volume = await scratch(t);
    const seed = await f.receive(temp); assert.ok(seed);
    const signal = new AbortController().signal;
    const header = nativeSeedImportHeader(seed.artifact, MAX_NATIVE_SEED_BUNDLE_BYTES);
    const receipt = await importNativeSeedStream(Readable.from([header, f.output]), volume, signal);
    assert.deepEqual(receipt, { protocol: NATIVE_SEED_IMPORT_PROTOCOL, artifact: seed.artifact });
    const file = path.join(volume, NATIVE_SEED_BUNDLE_FILENAME);
    assert.equal((await fs.stat(file)).mode & 0o777, 0o444);
    assert.deepEqual(await fs.readFile(file), f.output);
    assert.equal((await fs.readdir(volume)).length, 1);
    const tampered = Buffer.from(f.output); tampered[tampered.length - 1] ^= 1;
    for (const invalid of [f.output.subarray(0, -1), tampered, Buffer.concat([f.output, Buffer.from('extra')])]) {
        const rejected = await scratch(t); await assert.rejects(importNativeSeedStream(Readable.from([header, invalid]), rejected, signal)); assert.deepEqual(await fs.readdir(rejected), []);
    }
    await assert.rejects(importNativeSeedStream(Readable.from([header, f.output]), volume, signal));
    assert.deepEqual(await fs.readFile(file), f.output);
});

async function managerFixture(t: { after: (callback: () => Promise<void>) => void }, daemon = 'fake-seed-daemon') {
    const controlRoot = await scratch(t), records = new Map<string, { Name: string; Driver: string; Scope: string; Labels: Record<string, string>; Options: null }>();
    let now = 1_800_000_000_000;
    const docker = async (args: readonly string[]) => {
        if (args[0] === 'info') return daemon;
        if (args[0] === 'ps') return '';
        const name = args.at(-1)!;
        assert.equal(args[0], 'volume');
        if (args[1] === 'create') {
            const labels: Record<string, string> = {};
            for (let i = 4; i < args.length - 1; i += 2) { assert.equal(args[i], '--label'); const [key, value] = args[i + 1].split('='); labels[key] = value; }
            records.set(name, { Name: name, Driver: 'local', Scope: 'local', Labels: labels, Options: null }); return name;
        }
        if (args[1] === 'inspect') { const record = records.get(name); assert.ok(record); return JSON.stringify([record]); }
        if (args[1] === 'rm') { assert.equal(args.length, 3); records.delete(name); return name; }
        throw new Error('unexpected fixture operation');
    };
    return { manager: new RepositoryDependencySeedVolumes('receiver-import-fixture', docker, { controlRoot, now: () => now }), records, advance: () => { now += 8 * 24 * 60 * 60_000; } };
}
const importPin = { protocol: NATIVE_SEED_IMPORT_PROTOCOL, imageDigest: hash('fixture importer image'), executableDigest: hash('fixture importer executable') } as const;
const importInspection = { ...importPin, localCached: true, nativeImportAcceptanceVerified: true, strictResourceLimitsSupported: true } as const;

test('verified receiver imports through exact lifecycle-owned mount and registers only after returned checked import receipt', async t => {
    const f = await receiverFixture(t), temp = await scratch(t), volume = await scratch(t), managed = await managerFixture(t);
    const seed = await f.receive(temp); assert.ok(seed);
    const success = await prepareReceivedNativeSeedVolume(managed.manager, seed, { expected: importPin, observed: importInspection,
        async run(launch, input, signal) {
            const name = [...managed.records.keys()][0];
            assert.deepEqual(launch.mount, ['--mount', `type=volume,source=${name},target=/opt/propr/dependency-cache-builder,volume-nocopy`]);
            assert.ok(launch.createOptions.includes('none') && launch.createOptions.includes('--read-only') && !launch.createOptions.includes('--privileged') && !launch.createOptions.includes('--mount'));
            assert.equal(launch.daemonDigest, seed.daemonDigest);
            const receipt = await importNativeSeedStream(input, volume, signal);
            return { image: launch.image, executableDigest: launch.executableDigest, daemonDigest: launch.daemonDigest, containerId: hash('fixture importer container'),
                exitCode: 0, removed: true, stdout: Buffer.from(JSON.stringify(receipt) + '\n') };
        },
    });
    assert.equal(success, true); assert.equal(managed.records.size, 1);
    assert.deepEqual(await managed.manager.withSeed(seed.scope, async (mount, artifact) => {
        assert.ok(mount[1].endsWith('volume-nocopy,readonly')); assert.deepEqual(artifact, seed.artifact);
        assert.deepEqual(await fs.readFile(path.join(volume, NATIVE_SEED_BUNDLE_FILENAME)), f.output); return true;
    }), { attached: true, value: true });
    managed.advance(); assert.equal(await managed.manager.cleanupExpired(), 1); assert.equal(managed.records.size, 0);
});

test('lifecycle refuses wrong daemon before allocation, importer that skips stream or removal, and cancellation before publication', async t => {
    const f = await receiverFixture(t), temp = await scratch(t);
    const seed = await f.receive(temp); assert.ok(seed);
    const different = await managerFixture(t, 'different-daemon');
    assert.equal(await prepareReceivedNativeSeedVolume(different.manager, seed, { expected: importPin, observed: importInspection, async run() { assert.fail('wrong daemon must never allocate or launch'); } }), false);
    assert.equal(different.records.size, 0);
    for (const kind of ['skip stream', 'not removed', 'bad receipt', 'cancel'] as const) {
        const managed = await managerFixture(t), volume = await scratch(t), controller = new AbortController();
        const result = await prepareReceivedNativeSeedVolume(managed.manager, seed, { expected: importPin, observed: importInspection,
            async run(launch, input, signal) {
                const receipt = kind === 'skip stream' ? { protocol: NATIVE_SEED_IMPORT_PROTOCOL, artifact: launch.expectedArtifact } : await importNativeSeedStream(input, volume, signal);
                if (kind === 'cancel') controller.abort();
                return { image: launch.image, executableDigest: launch.executableDigest, daemonDigest: launch.daemonDigest, containerId: hash('fixture importer'), exitCode: 0,
                    removed: kind !== 'not removed', stdout: Buffer.from(JSON.stringify(kind === 'bad receipt' ? { ...receipt, artifact: { ...receipt.artifact, bytes: 42 } } : receipt) + '\n') };
            },
        }, controller.signal);
        assert.equal(result, false); assert.deepEqual(await managed.manager.withSeed(seed.scope, async () => assert.fail('unpublished')), { attached: false });
        assert.equal(managed.records.size, 1);
    }
});

test('changed receiver file cannot be streamed into a managed import or publish a replacement bundle', async t => {
    const f = await receiverFixture(t), temp = await scratch(t), volume = await scratch(t), managed = await managerFixture(t);
    const seed = await f.receive(temp); assert.ok(seed);
    const fixed = path.join(temp, NATIVE_SEED_BUNDLE_FILENAME); await fs.unlink(fixed); await fs.writeFile(fixed, 'replacement', { mode: 0o400 });
    assert.equal(await prepareReceivedNativeSeedVolume(managed.manager, seed, { expected: importPin, observed: importInspection,
        async run(_launch, input, signal) { await importNativeSeedStream(input, volume, signal); assert.fail('replacement must fail'); },
    }), false);
    assert.deepEqual(await managed.manager.withSeed(seed.scope, async () => assert.fail('replacement published')), { attached: false });
    assert.deepEqual(await fs.readdir(volume), []);
    await discardReceivedNativeSeed(seed); assert.equal(await fs.readFile(fixed, 'utf8'), 'replacement');
});


test('pinned pnpm requiresBuild is derived from strict manifest lifecycle strings and indexed regular hook/binding members only', async t => {
    const manifest = (scripts?: unknown) => JSON.stringify({ name: 'a', version: '1.2.3', ...(scripts === undefined ? {} : { scripts }) });
    const examples: Array<{ manifest: string; extras?: Buffer[]; expected: boolean }> = [
        { manifest: manifest(), expected: false },
        { manifest: manifest(null), expected: false },
        { manifest: manifest({ preinstall: '', install: '', postinstall: '', test: 'ordinary test' }), expected: false },
        { manifest: manifest({ preinstall: 'harmless fixture' }), expected: true },
        { manifest: manifest({ install: ' ' }), expected: true },
        { manifest: manifest({ postinstall: 'harmless fixture' }), expected: true },
        { manifest: manifest(), extras: [rawTarEntry('package/binding.gyp', '{}')], expected: true },
        { manifest: manifest(), extras: [rawTarEntry('package/.hooks/run', 'harmless fixture')], expected: true },
        { manifest: manifest(), extras: [rawTarEntry('package/.hooks/', '', { type: '5' }), rawTarEntry('package/nested/binding.gyp', '{}')], expected: false },
    ];
    for (const example of examples) {
        const f = await replayArchiveFixture(t, rawArchive(rawTarEntry('package/package.json', example.manifest), ...(example.extras ?? [])));
        assert.ok(await preparePublicPnpmReplay(f.directory, f.plan, f.artifact));
        const raw = await fs.readFile(path.join(f.directory, PUBLIC_PNPM_SEED_FILENAME));
        const input = await readPublicPnpmNativeInput(Readable.from([framedNativeInput(raw, f.artifact)]), await scratch(t), new AbortController().signal);
        assert.equal(input.packages[input.plan.packages.findIndex(pkg => pkg.name === 'a')].requiresBuild, example.expected);
    }
    for (const scripts of [[], 'script', true, { postinstall: 42 }, { preinstall: ['command'] }, { test: null }]) {
        const f = await replayArchiveFixture(t, rawArchive(rawTarEntry('package/package.json', manifest(scripts))));
        assert.equal(await preparePublicPnpmReplay(f.directory, f.plan, f.artifact), null, 'nonstandard script shape must decline');
    }
});

test('independent receiver refuses false/missing requiresBuild and implausible checkedAt even with repaired helper SHA256 receipt', async t => {
    const f = await receiverFixture(t);
    for (const mutate of [
        (index: Record<string, unknown>) => { index.requiresBuild = false; },
        (index: Record<string, unknown>) => { delete index.requiresBuild; },
        ...[0, Date.now() - 3_600_000, Date.now() + 3_600_000, Date.now() + 0.5].map(checkedAt => (index: Record<string, unknown>) => {
            (index.files as Record<string, { checkedAt: number }>)['package.json'].checkedAt = checkedAt;
        }),
    ]) {
        const wire = changeNativeOutput(f.output, (receipt, frames) => {
            const i = receipt.files.findIndex(file => file.path.startsWith('v10/index/'));
            const index = JSON.parse(frames[i].toString('utf8')); assert.equal(index.requiresBuild, true);
            mutate(index); frames[i] = Buffer.from(JSON.stringify(index)); receipt.files[i].bytes = frames[i].length; receipt.files[i].sha256 = hash(frames[i]);
        });
        const temp = await scratch(t); assert.equal(await f.receive(temp, wire), null); assert.deepEqual(await fs.readdir(temp), []);
    }
});

test('bounded importer result is snapshotted before awaiting stream cleanup; late stdout/exit mutation cannot authorize or revoke it', async t => {
    const f = await receiverFixture(t), temp = await scratch(t), seed = await f.receive(temp); assert.ok(seed);
    for (const valid of [true, false]) {
        const managed = await managerFixture(t), volume = await scratch(t);
        let mutated = false;
        const result = await prepareReceivedNativeSeedVolume(managed.manager, seed, { expected: importPin, observed: importInspection,
            async run(launch, input, signal) {
                const receipt = await importNativeSeedStream(input, volume, signal);
                const good = Buffer.from(JSON.stringify(receipt) + '\n');
                const stdout = Buffer.from(good); if (!valid) stdout[0] ^= 1;
                const outcome = { image: launch.image, executableDigest: launch.executableDigest, daemonDigest: launch.daemonDigest, containerId: hash('fixture importer'),
                    exitCode: valid ? 0 : 1, removed: valid, stdout };
                queueMicrotask(() => queueMicrotask(() => { // after the run result, during awaited cleanup
                    mutated = true; outcome.exitCode = valid ? 1 : 0; outcome.removed = !valid;
                    if (valid) stdout[0] ^= 1; else good.copy(stdout);
                }));
                return outcome;
            },
        });
        assert.equal(mutated, true); assert.equal(result, valid);
        assert.equal((await managed.manager.withSeed(seed.scope, async () => true)).attached, valid);
    }
});
