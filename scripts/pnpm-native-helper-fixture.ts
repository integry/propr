/** Test-only synthetic source/transport -> exact prepared raw artifact ->
 * native helper input and output check. No real repository or registry access. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { loadPublicPnpmSeedPlan, type PublicPnpmSeedSource } from '../packages/core/src/agents/runtime/publicPnpmSeedPlan.js';
import { createPublicPnpmSeedArtifact, PUBLIC_PNPM_SEED_FILENAME } from '../packages/core/src/agents/runtime/publicPnpmSeedArtifact.js';
import { preparePublicPnpmReplay, publicPnpmNativeInputHeader, PNPM_REPLAY_PROTOCOL, PNPM_NATIVE_STORE_MAGIC } from '../packages/core/src/agents/runtime/publicPnpmSeedReplay.js';

const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const integrity = (bytes: Buffer) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
const gitBlob = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const version = '10.12.1', base = '1'.repeat(40), tree = '2'.repeat(40);
const parent = 'propr-native-replay-fixture', dependency = '@propr/seed-fixture';
const files = [
    { name: parent, version: '1.0.0', entries: [
        ['package.json', JSON.stringify({ name: parent, version: '1.0.0', dependencies: { [dependency]: '2.0.0' },
            // Should never run. If it did, strict store validation refuses the extra file.
            scripts: { postinstall: `node -e "require('fs').writeFileSync('/scratch/store/lifecycle-script-ran','unexpected')"` } }), 0o644],
        ['index.js', 'module.exports = "parent synthetic seed";\n', 0o644],
    ] as const },
    { name: dependency, version: '2.0.0', entries: [
        ['package.json', JSON.stringify({ name: dependency, version: '2.0.0' }), 0o644],
        ['index.js', 'module.exports = "transitive synthetic seed";\n', 0o644],
        ['bin.sh', '#!/bin/sh\nexit 0\n', 0o755],
    ] as const },
];
function tarEntry(filename: string, value: string, mode: number): Buffer {
    const data = Buffer.from(value), header = Buffer.alloc(512);
    header.write(`package/${filename}`, 0); header.write(mode.toString(8).padStart(7, '0') + '\0', 100);
    header.write('0000000\0', 108); header.write('0000000\0', 116); header.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
    header.write('00000000000\0', 136); header.fill(32, 148, 156); header.write('0', 156); header.write('ustar\0', 257); header.write('00', 263);
    header.write([...header].reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    return Buffer.concat([header, data, Buffer.alloc((512 - data.length % 512) % 512)]);
}
const tarballs = new Map(files.map(entry => [`${entry.name}@${entry.version}`, gzipSync(Buffer.concat([...entry.entries.map(row => tarEntry(row[0], row[1], row[2])), Buffer.alloc(1024)]))]));

export async function syntheticNativeFixturePlan() {
    const manifest = Buffer.from(JSON.stringify({ packageManager: `pnpm@${version}`, dependencies: { [parent]: '1.0.0' } }));
    const lock = Buffer.from(JSON.stringify({ lockfileVersion: '9.0', settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
        importers: { '.': { dependencies: { [parent]: { specifier: '1.0.0', version: '1.0.0' } } } },
        packages: Object.fromEntries([...tarballs].map(([key, bytes]) => [key, { resolution: { integrity: integrity(bytes) } }])),
        snapshots: { [`${parent}@1.0.0`]: { dependencies: { [dependency]: '2.0.0' } }, [`${dependency}@2.0.0`]: {} },
    }));
    const blobs = new Map([[gitBlob(manifest), manifest], [gitBlob(lock), lock]]);
    const entries = [{ path: 'package.json', bytes: manifest }, { path: 'pnpm-lock.yaml', bytes: lock }].map(({ path, bytes }) => ({ path, type: 'blob', mode: '100644', sha: gitBlob(bytes), size: bytes.length }));
    const request = async (route: string, params: Record<string, unknown>) => {
        switch (route) {
            case 'GET /repos/{owner}/{repo}': return { data: { id: 21, full_name: 'owner/repo', private: false, visibility: 'public', fork: false, default_branch: 'main' } };
            case 'GET /repos/{owner}/{repo}/git/ref/{ref}': return { data: { ref: 'refs/heads/main', object: { type: 'commit', sha: base } } };
            case 'GET /repos/{owner}/{repo}/git/commits/{commit_sha}': return { data: { sha: base, tree: { sha: tree } } };
            case 'GET /repos/{owner}/{repo}/git/trees/{tree_sha}': return { data: { sha: tree, truncated: false, tree: entries } };
            case 'GET /repos/{owner}/{repo}/git/blobs/{file_sha}': {
                const bytes = blobs.get(String(params.file_sha)); assert.ok(bytes);
                return { data: { sha: gitBlob(bytes), size: bytes.length, encoding: 'base64', content: bytes.toString('base64') } };
            }
            default: throw new Error('Unexpected synthetic fixture request');
        }
    };
    const result = await loadPublicPnpmSeedPlan({ octokit: { request } as unknown as PublicPnpmSeedSource['octokit'], owner: 'owner', repo: 'repo', repositoryId: 21,
        installationId: 42, expectedDefaultBranch: 'main', expectedBaseCommit: base, imageDigest: hash('synthetic runtime image'), credentialBoundary: hash('synthetic boundary'), managerVersion: version });
    assert.ok(result.eligible);
    return result.plan;
}
async function generate(root: string) {
    const plan = await syntheticNativeFixturePlan();
    const scratch = path.join(root, 'raw'); await mkdir(scratch, { mode: 0o700 });
    const artifact = await createPublicPnpmSeedArtifact(scratch, plan, { async open(entry) {
        const bytes = tarballs.get(`${entry.name}@${entry.version}`); assert.ok(bytes);
        return { contentLength: bytes.length, chunks: (async function* () { yield bytes; })(), close() {} };
    } });
    const prepared = await preparePublicPnpmReplay(scratch, plan, artifact); assert.ok(prepared);
    const header = publicPnpmNativeInputHeader(prepared); assert.ok(header);
    await writeFile(path.join(root, 'input.bin'), Buffer.concat([header, await readFile(path.join(scratch, PUBLIC_PNPM_SEED_FILENAME))]), { mode: 0o600, flag: 'wx' });
    await writeFile(path.join(root, 'expected.json'), JSON.stringify(artifact), { mode: 0o600, flag: 'wx' });
}
async function verify(root: string) {
    const output = await readFile(path.join(root, 'output.bin'));
    assert.ok(output.subarray(0, PNPM_NATIVE_STORE_MAGIC.length).equals(Buffer.from(PNPM_NATIVE_STORE_MAGIC)));
    const length = output.readUInt32BE(PNPM_NATIVE_STORE_MAGIC.length), start = PNPM_NATIVE_STORE_MAGIC.length + 4;
    assert.ok(length > 0 && length < 64 * 1024 && start + length < output.length);
    const receipt = JSON.parse(output.subarray(start, start + length).toString('utf8')) as { protocol: string; artifact: unknown; managerVersion: string; files: Array<{ path: string; bytes: number; mode: number; sha256: string }> };
    assert.equal(receipt.protocol, PNPM_REPLAY_PROTOCOL); assert.equal(receipt.managerVersion, version);
    assert.deepEqual(receipt.artifact, JSON.parse(await readFile(path.join(root, 'expected.json'), 'utf8')));
    let next = start + length;
    const seen = new Map<string, Buffer>();
    for (const file of receipt.files) {
        assert.ok(!seen.has(file.path) && /^v10\/(files|index)\/[a-f0-9]{2}\//.test(file.path));
        const data = output.subarray(next, next + file.bytes); assert.equal(data.length, file.bytes); assert.equal(hash(data), file.sha256);
        seen.set(file.path, data); next += file.bytes;
    }
    assert.equal(next, output.length);
    for (const pkg of files) {
        const tar = tarballs.get(`${pkg.name}@${pkg.version}`)!;
        const digest = createHash('sha512').update(tar).digest('hex').slice(0, 64);
        const index = `v10/index/${digest.slice(0, 2)}/${digest.slice(2)}-${pkg.name.replace('/', '+')}@${pkg.version}.json`;
        assert.ok(seen.has(index));
        for (const [, value, mode] of pkg.entries) {
            const digest = createHash('sha512').update(value).digest('hex');
            const destination = `v10/files/${digest.slice(0, 2)}/${digest.slice(2)}${mode & 0o111 ? '-exec' : ''}`;
            assert.equal(seen.get(destination)?.toString('utf8'), value);
        }
    }
    assert.equal(seen.size, 7, 'exact 2 indexes and 5 regular tarball members; no script sentinel or unrelated data');
    console.log(`Verified complete native store receipt: ${seen.size} files, ${output.length} output bytes; 2 exact synthetic packages including scoped transitive dependency and executable file.`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [mode, root] = process.argv.slice(2);
    assert.ok(root && path.isAbsolute(root));
    assert.ok(mode === 'generate' || mode === 'verify');
    void (mode === 'generate' ? generate(root) : verify(root)).catch(error => { console.error(error); process.exitCode = 1; });
}
