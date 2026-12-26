import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const consumer = createRequire(import.meta.url)('../../../scripts/propr-pnpm-seed-consumer.cjs');
const readonlyMount = consumer.hasReadonlySeedMount as (mountInfo: string) => boolean;
const restore = consumer.restoreNativePnpmSeed as (options: {
    seedRoot: string; cacheRoot: string; digest: string; bytes: number; seedOwner: number;
}) => Promise<string>;
const hash = (data: Buffer, algorithm = 'sha256') => createHash(algorithm).update(data).digest('hex');
const magic = Buffer.from('PROPR-PNPM-NATIVE-STORE1\n');
const data = Buffer.from('{"name":"synthetic","version":"1.0.0"}');
const member = { checkedAt: 1, integrity: `sha512-${createHash('sha512').update(data).digest('base64')}`, mode: 0o644, size: data.length };
const contentHash = hash(data, 'sha512');
const contentPath = `v10/files/${contentHash.slice(0, 2)}/${contentHash.slice(2)}`;
const indexPath = `v10/index/aa/${'a'.repeat(62)}-synthetic@1.0.0.json`;
function makeBundle(options: { content?: Buffer; memberPath?: string; omitIndex?: boolean; contentPath?: string; extraByte?: boolean } = {}) {
    const content = options.content ?? data;
    const index = Buffer.from(JSON.stringify({ name: 'synthetic', version: '1.0.0', requiresBuild: false, files: { [options.memberPath ?? 'package.json']: member } }));
    const entries = [{ path: options.contentPath ?? contentPath, data: content }, ...options.omitIndex ? [] : [{ path: indexPath, data: index }]];
    const receipt = Buffer.from(JSON.stringify({ protocol: 'propr-pnpm-native-replay-v1', artifact: { digest: '0'.repeat(64), bytes: 42 }, managerVersion: '10.12.1',
        files: entries.map(entry => ({ path: entry.path, bytes: entry.data.length, mode: 0o444, sha256: hash(entry.data) })) }));
    const length = Buffer.alloc(4); length.writeUInt32BE(receipt.length);
    return Buffer.concat([magic, length, receipt, ...entries.map(entry => entry.data), ...options.extraByte ? [Buffer.from('x')] : []]);
}
async function fixture(bytes: Buffer, run: (options: Parameters<typeof restore>[0], filename: string) => Promise<void>) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'propr-native-consumer-'));
    const seedRoot = path.join(root, 'seed'), cacheRoot = path.join(root, 'cache'), filename = path.join(seedRoot, 'propr-pnpm-native-store-v1.bin');
    try {
        await fs.mkdir(seedRoot, { mode: 0o700 }); await fs.mkdir(cacheRoot, { mode: 0o700 });
        await fs.writeFile(filename, bytes, { mode: 0o444, flag: 'wx' });
        await run({ seedRoot, cacheRoot, digest: hash(bytes), bytes: bytes.length, seedOwner: process.geteuid!() }, filename);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
}

test('native seed restore publishes only complete verified pnpm store, preserves original sealed input and refuses overwrite', async () => {
    const bytes = makeBundle();
    await fixture(bytes, async (options, filename) => {
        const store = await restore(options);
        assert.equal(store, path.join(options.cacheRoot, 'pnpm-store'));
        assert.deepEqual(await fs.readFile(path.join(store, contentPath)), data);
        assert.equal((await fs.stat(path.join(store, contentPath))).mode & 0o777, 0o444);
        assert.deepEqual(await fs.readdir(options.cacheRoot), ['pnpm-store']);
        await assert.rejects(restore(options)); assert.deepEqual(await fs.readFile(filename), bytes);
        assert.deepEqual(await fs.readFile(path.join(store, contentPath)), data);
    });
});
for (const [label, bytes] of [
    ['content mismatch despite rehashed receipt and outer digest', makeBundle({ content: Buffer.from('incorrect') })],
    ['traversal in content frame', makeBundle({ contentPath: '../untrusted' })],
    ['traversal in index member', makeBundle({ memberPath: '../package.json' })],
    ['missing index', makeBundle({ omitIndex: true })],
    ['extra terminal byte', makeBundle({ extraByte: true })],
    ['truncated frame', makeBundle().subarray(0, -1)],
] as const) test(`native seed consumer declines ${label} with no partial store`, async () => {
    await fixture(bytes, async options => { await assert.rejects(restore(options)); assert.deepEqual(await fs.readdir(options.cacheRoot), []); });
});
test('native seed consumer declines wrong digest, writable input, symlink, hardlink and existing store', async () => {
    await fixture(makeBundle(), async (options, filename) => {
        await assert.rejects(restore({ ...options, digest: '0'.repeat(64) }));
        await fs.chmod(filename, 0o644); await assert.rejects(restore(options)); await fs.chmod(filename, 0o444);
        const moved = filename + '-moved'; await fs.rename(filename, moved); await fs.symlink(moved, filename); await assert.rejects(restore(options));
        await fs.unlink(filename); await fs.link(moved, filename); await assert.rejects(restore(options)); await fs.unlink(moved);
        const store = path.join(options.cacheRoot, 'pnpm-store'); await fs.mkdir(store); await fs.writeFile(path.join(store, 'untouched'), 'existing');
        await assert.rejects(restore(options)); assert.equal(await fs.readFile(path.join(store, 'untouched'), 'utf8'), 'existing');
    });
});


test('native consumer mountinfo check accepts only one unambiguous read-only mount at the fixed path', () => {
    const root = '/opt/propr/dependency-cache-seed';
    const ro = `31 25 0:27 / ${root} ro,nosuid,nodev - ext4 /dev/mock rw`;
    const rw = `32 31 0:28 / ${root} rw,nosuid,nodev - ext4 /dev/mock rw`;
    assert.equal(readonlyMount(ro), true); // Shape only, not named-volume provenance.
    assert.equal(readonlyMount(rw), false);
    assert.equal(readonlyMount(`${ro}\n${rw}`), false);
    assert.equal(readonlyMount(`${ro}\n${ro}`), false);
    assert.equal(readonlyMount(ro.replace('ro,nosuid', 'ro,rw,nosuid')), false);
    assert.equal(readonlyMount(ro.replace(root, root + '-other')), false);
});
