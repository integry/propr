/** Native pnpm10.12.1 store output validation. Only the exact package index
 * records and SHA-512-addressed file bytes of verified tarball members may
 * leave the isolated helper; no home, workspace, metadata cache or links. */
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { isVerifiedNativeReplayInput, requireNative, type NativeReplayInput, type ReplayFileIdentity } from './publicPnpmNativeInput.js';
import { PNPM_REPLAY_PROTOCOL, PNPM_NATIVE_STORE_MAGIC, MAX_NATIVE_STORE_BYTES, MAX_NATIVE_STORE_RECEIPT_BYTES } from './publicPnpmSeedReplay.js';

const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 102_000;

interface NativeStoreFile { readonly path: string; readonly bytes: number; readonly sha256: string; readonly mode: number }
const verifiedReceipts = new WeakMap<NativeStoreReceipt, string>();
export interface NativeStoreReceipt {
    readonly protocol: typeof PNPM_REPLAY_PROTOCOL;
    readonly artifact: NativeReplayInput['artifact'];
    readonly managerVersion: string;
    readonly files: readonly NativeStoreFile[];
}
function hex(integrity: string): string {
    requireNative(/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity));
    return Buffer.from(integrity.slice(7), 'base64').toString('hex');
}
function indexPath(name: string, version: string, integrity: string): string {
    const digest = hex(integrity).slice(0, 64);
    return `v10/index/${digest.slice(0, 2)}/${digest.slice(2)}-${name.replace('/', '+')}@${version}.json`;
}
function contentPath(file: ReplayFileIdentity): string {
    const digest = hex(file.integrity);
    return `v10/files/${digest.slice(0, 2)}/${digest.slice(2)}${file.executable ? '-exec' : ''}`;
}
function plain(value: unknown, fields?: readonly string[]): Record<string, unknown> {
    requireNative(value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype);
    const result = value as Record<string, unknown>;
    requireNative(!fields || Object.keys(result).every(key => fields.includes(key)));
    return result;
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

interface ExpectedIndex { name: string; version: string; files: ReadonlyMap<string, ReplayFileIdentity> }
function validIndexMode(mode: unknown, archiveMode: number): boolean {
    return typeof mode === 'number' && Number.isSafeInteger(mode) && mode >= 0 && mode <= 0o177777
        && !(mode & 0o7000) && ((mode & 0o170000) === 0 || (mode & 0o170000) === 0o100000) && (mode & 0o777) === archiveMode;
}
function validateIndex(data: Buffer, index: ExpectedIndex): void {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    const value = plain(JSON.parse(text), ['name', 'version', 'requiresBuild', 'files']);
    const canonical = JSON.stringify(value);
    requireNative(text === canonical || text === `${canonical}\n`); // no duplicate keys or ambiguous serialization
    requireNative(value.name === index.name && value.version === index.version && (value.requiresBuild === undefined || typeof value.requiresBuild === 'boolean'));
    const files = plain(value.files);
    requireNative(Object.keys(files).length === index.files.size);
    for (const [key, file] of index.files) {
        requireNative(Object.hasOwn(files, key));
        const stored = plain(files[key], ['checkedAt', 'integrity', 'mode', 'size']);
        requireNative(stored.integrity === file.integrity && stored.size === file.bytes && validIndexMode(stored.mode, file.archiveMode)
            && typeof stored.checkedAt === 'number' && Number.isFinite(stored.checkedAt) && stored.checkedAt >= 0);
    }
}

/** Validate every file in the exact pinned native store format, crosscheck
 * each native index+content hash against the independently inspected package
 * members; refuse unexpected metadata, missing members, links or partial
 * graphs. This is intentionally version-specific, not a generic tar exporter.
 */
export async function inspectPublicPnpmNativeStore(root: string, input: NativeReplayInput, signal: AbortSignal): Promise<NativeStoreReceipt> {
    requireNative(isVerifiedNativeReplayInput(input));
    const indexes = new Map<string, ExpectedIndex>();
    const contents = new Map<string, ReplayFileIdentity>();
    for (const [i, entry] of input.plan.packages.entries()) {
        const files = new Map(input.packages[i].files.map(file => [file.path, file.identity]));
        indexes.set(indexPath(entry.name, entry.version, entry.integrity), { name: entry.name, version: entry.version, files });
        for (const file of files.values()) {
            const filename = contentPath(file), existing = contents.get(filename);
            requireNative(!existing || existing.bytes === file.bytes);
            contents.set(filename, file);
        }
    }
    const output: NativeStoreFile[] = [];
    let total = 0, directories = 0;
    const recordFile = async (name: string): Promise<void> => {
        const expected = contents.get(name), index = indexes.get(name);
        requireNative(expected || index);
        const limit = Math.min(MAX_NATIVE_STORE_BYTES - total, expected?.bytes ?? MAX_INDEX_BYTES);
        const { data, mode } = await readFile(root, name, limit);
        if (expected) {
            requireNative(data.length === expected.bytes && !!(mode & 0o111) === expected.executable
                && `sha512-${createHash('sha512').update(data).digest('base64')}` === expected.integrity);
            contents.delete(name);
        } else if (index) {
            validateIndex(data, index);
            indexes.delete(name);
        }
        total += data.length;
        requireNative(total <= MAX_NATIVE_STORE_BYTES);
        output.push(Object.freeze({ path: name, bytes: data.length, mode, sha256: createHash('sha256').update(data).digest('hex') }));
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
            requireNative(record.isFile() && output.length < MAX_FILES);
            await recordFile(name);
        }
    };
    await walk('');
    requireNative(output.length > 0 && contents.size === 0 && indexes.size === 0);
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
