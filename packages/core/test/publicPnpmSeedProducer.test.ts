import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { stringify } from 'yaml';
import { loadPublicPnpmSeedPlan, type PublicPnpmSeedPlan, type PublicPnpmSeedSource } from '../src/agents/runtime/publicPnpmSeedPlan.js';
import { createPublicPnpmSeedArtifact, verifyPublicPnpmSeedArtifact, PUBLIC_PNPM_SEED_FILENAME, type PublicPnpmTarballSource } from '../src/agents/runtime/publicPnpmSeedArtifact.js';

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
    const maxBytes = Buffer.byteLength('PROPR-PNPM-SEED1\n') + 4 + Buffer.byteLength(JSON.stringify(plan)) + 4 + first.length + 4 + 2;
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
