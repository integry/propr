/** Native pnpm10.12.1 store output validation. Only the exact package index
 * records and SHA-512-addressed file bytes of verified tarball members may
 * leave the isolated helper; no home, workspace, metadata cache or links. */
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { isVerifiedNativeReplayInput, requireNative, type NativeReplayInput } from './publicPnpmNativeInput.js';
import { PNPM_REPLAY_PROTOCOL, PNPM_NATIVE_STORE_MAGIC, MAX_NATIVE_STORE_BYTES, MAX_NATIVE_STORE_RECEIPT_BYTES } from './publicPnpmSeedReplay.js';

import { NativeStoreFrameVerifier, MAX_NATIVE_STORE_FILES, type NativeStoreFile } from './publicPnpmNativeStoreSchema.js';
const verifiedReceipts = new WeakMap<NativeStoreReceipt, string>();
export interface NativeStoreReceipt {
    readonly protocol: typeof PNPM_REPLAY_PROTOCOL;
    readonly artifact: NativeReplayInput['artifact'];
    readonly managerVersion: string;
    readonly files: readonly NativeStoreFile[];
}
async function readFile(root: string, relative: string, max: number): Promise<{ data: Buffer; mode: number }> {
    const filename = path.join(root, relative);
    const before = await lstat(filename);
    function valid(info: Stats) {
        return info.isFile() && info.nlink === 1 && info.uid === process.geteuid?.() && !(info.mode & 0o7022)
            && Number.isSafeInteger(info.size) && info.size >= 0 && info.size <= max && info.dev === before.dev && info.ino === before.ino && info.size === before.size;
    }
    requireNative(valid(before));
    const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        requireNative(valid(await handle.stat()));
        const data = Buffer.allocUnsafe(before.size);
        let count = 0;
        while (count < data.length) {
            const { bytesRead } = await handle.read(data, count, data.length - count, count);
            requireNative(bytesRead > 0);
            count += bytesRead;
        }
        requireNative(valid(await handle.stat()));
        return { data, mode: before.mode & 0o777 };
    } finally { await handle.close(); }
}

/** Validate every file in the exact pinned native store format, crosscheck
 * each native index+content hash against the independently inspected package
 * members; refuse unexpected metadata, missing members, links or partial
 * graphs. This is intentionally version-specific, not a generic tar exporter.
 */
export async function inspectPublicPnpmNativeStore(root: string, input: NativeReplayInput, signal: AbortSignal): Promise<NativeStoreReceipt> {
    requireNative(isVerifiedNativeReplayInput(input));
    const verifier = new NativeStoreFrameVerifier(input.plan, input.packages.map(pkg => pkg.files));
    const output: NativeStoreFile[] = [];
    let total = 0, directories = 0;
    const recordFile = async (name: string): Promise<void> => {
        const limit = Math.min(MAX_NATIVE_STORE_BYTES - total, verifier.limitFor(name));
        const { data, mode } = await readFile(root, name, limit);
        output.push(verifier.verify(name, mode, data));
        total += data.length;
        requireNative(total <= MAX_NATIVE_STORE_BYTES);
    };
    const walk = async (relative: string): Promise<void> => {
        signal.throwIfAborted();
        const dir = await lstat(path.join(root, relative));
        requireNative(dir.isDirectory() && !dir.isSymbolicLink() && dir.uid === process.geteuid?.() && !(dir.mode & 0o7022) && ++directories <= 1024);
        const records = (await readdir(path.join(root, relative), { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        for (const record of records) {
            signal.throwIfAborted();
            const name = relative ? `${relative}/${record.name}` : record.name;
            if (record.isDirectory()) {
                requireNative(name === 'v10' || /^v10\/(files|index)(\/[a-f0-9]{2})?$/.test(name));
                await walk(name);
                continue;
            }
            requireNative(record.isFile() && output.length < MAX_NATIVE_STORE_FILES);
            await recordFile(name);
        }
    };
    await walk('');
    requireNative(verifier.complete());
    signal.throwIfAborted();
    const receipt = Object.freeze({ protocol: PNPM_REPLAY_PROTOCOL, artifact: input.artifact, managerVersion: input.plan.managerVersion, files: Object.freeze(output) });
    verifiedReceipts.set(receipt, root);
    return receipt;
}

/** Binary output frame: fixed magic, uint32 canonical receipt byte length,
 * canonical receipt JSON, then exact regular file bytes in receipt order.
 * Receiver must verify all file SHA256s, length and successful exit/removal
 * before importing anything. No importer or volume write is provided here.
 */
export async function emitPublicPnpmNativeStore(root: string, receipt: NativeStoreReceipt, sink: Writable, signal: AbortSignal): Promise<void> {
    requireNative(verifiedReceipts.get(receipt) === root);
    const manifest = Buffer.from(JSON.stringify(receipt));
    requireNative(manifest.length > 0 && manifest.length <= MAX_NATIVE_STORE_RECEIPT_BYTES);
    const size = Buffer.alloc(4); size.writeUInt32BE(manifest.length);
    const write = async (bytes: Buffer) => {
        signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => sink.write(bytes, error => error ? reject(error) : resolve()));
    };
    await write(Buffer.from(PNPM_NATIVE_STORE_MAGIC));
    await write(size);
    await write(manifest);
    let total = 0;
    for (const file of receipt.files) {
        requireNative(file.bytes <= MAX_NATIVE_STORE_BYTES - total);
        const { data, mode } = await readFile(root, file.path, file.bytes);
        requireNative(data.length === file.bytes && mode === file.mode && createHash('sha256').update(data).digest('hex') === file.sha256);
        total += data.length;
        await write(data);
    }
    signal.throwIfAborted();
}
