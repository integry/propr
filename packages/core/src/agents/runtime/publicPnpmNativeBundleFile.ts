/** Exclusive, bounded single-file native store bundle persistence. No unpacking,
 * arbitrary input path or file trees. Callers must authorize the private scratch
 * or exact newly owned mounted volume before entering this primitive. */
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { requireNative } from './publicPnpmNativeFraming.js';
import type { DependencySeedArtifact } from './repositoryDependencySeedVolumes.js';

export const NATIVE_SEED_BUNDLE_FILENAME = 'propr-pnpm-native-store-v1.bin';
// Includes magic, receipt and every native file byte, not only payload bytes.
export const MAX_NATIVE_SEED_BUNDLE_BYTES = 512 * 1024 * 1024;
const READ_BYTES = 64 * 1024;
const proofs = new WeakMap<DependencySeedArtifact, { filename: string; created: Stats; sealed: Stats; maxBytes: number; mode: number }>();
function sameInode(a: Stats, b: Stats): boolean { return a.dev === b.dev && a.ino === b.ino; }
function sameFile(a: Stats, b: Stats): boolean {
    return sameInode(a, b) && a.size === b.size && a.mode === b.mode && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function validFile(stat: Stats, budget: number, mode: number): boolean {
    return stat.isFile() && stat.nlink === 1 && stat.uid === process.geteuid?.() && (stat.mode & 0o7777) === mode
        && Number.isSafeInteger(stat.size) && stat.size >= 0 && stat.size <= budget && Number.isSafeInteger(stat.blocks) && stat.blocks >= 0 && stat.blocks * 512 <= budget;
}
function validDirectory(stat: Stats): boolean {
    return stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.geteuid?.() && !(stat.mode & 0o022);
}
async function removeOwn(filename: string, identity: Stats, sealed: boolean): Promise<void> {
    try {
        const current = await fs.lstat(filename);
        if (current.isFile() && !current.isSymbolicLink() && (sealed ? sameFile(current, identity) : sameInode(current, identity))) await fs.unlink(filename);
    } catch { /* never infer authority to remove a changed path */ }
}
export async function discardNativeSeedBundle(artifact: DependencySeedArtifact): Promise<void> {
    const proof = proofs.get(artifact);
    if (!proof) return;
    proofs.delete(artifact);
    await removeOwn(proof.filename, proof.sealed, true);
}

/** Internal exact readback stream. No caller path; only previously created
 * single-file receipt. Verify inode, mode, size and digest through the final
 * close before allowing the reader to complete. */
export async function* readNativeSeedBundle(artifact: DependencySeedArtifact, signal: AbortSignal): AsyncGenerator<Buffer> {
    const proof = proofs.get(artifact);
    requireNative(proof);
    const handle = await fs.open(proof.filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const initial = await handle.stat();
        requireNative(validFile(initial, proof.maxBytes, proof.mode) && sameFile(initial, proof.sealed));
        const hash = createHash('sha256');
        let position = 0;
        while (position < artifact.bytes) {
            signal.throwIfAborted();
            const bytes = Buffer.alloc(Math.min(READ_BYTES, artifact.bytes - position));
            const { bytesRead } = await handle.read(bytes, 0, bytes.length, position);
            requireNative(bytesRead > 0);
            const actual = bytes.subarray(0, bytesRead);
            hash.update(actual); position += actual.length;
            yield actual;
        }
        const named = await fs.lstat(proof.filename), final = await handle.stat();
        requireNative(validFile(named, proof.maxBytes, proof.mode) && sameFile(named, initial) && sameFile(final, initial)
            && position === artifact.bytes && hash.digest('hex') === artifact.digest);
    } finally { await handle.close(); }
    signal.throwIfAborted();
}

class BundleWriter {
    private bytes = 0;
    private readonly hash = createHash('sha256');
    constructor(private readonly handle: FileHandle, private readonly budget: number, private readonly block: number, private readonly signal: AbortSignal) {}
    async write(chunk: Uint8Array): Promise<void> {
        this.signal.throwIfAborted();
        requireNative(chunk instanceof Uint8Array && chunk.byteLength <= 64 * 1024 * 1024 && chunk.byteLength <= this.budget - this.bytes);
        // Bound both logical size and conservatively block-rounded file data
        // before any write; actual allocated blocks also checked after sync.
        requireNative(Math.ceil((this.bytes + chunk.byteLength) / this.block) * this.block <= this.budget);
        const data = Buffer.from(chunk);
        let cursor = 0;
        while (cursor < data.length) {
            this.signal.throwIfAborted();
            const { bytesWritten } = await this.handle.write(data, cursor, data.length - cursor, null);
            requireNative(bytesWritten > 0); cursor += bytesWritten;
        }
        this.bytes += data.length;
        this.hash.update(data);
    }
    finish(): DependencySeedArtifact { requireNative(this.bytes > 0); return Object.freeze({ digest: this.hash.digest('hex'), bytes: this.bytes }); }
}

/** Write one fresh fixed bundle (scratch mode0400, managed volume mode0444).
 * Always re-read exact bytes after fsync and final chmod. Failure removes only
 * the exclusively created inode; pre-existing/replaced paths are never used.
 * The future admitted runtime must separately reserve disk/capacity; filesystem
 * metadata/journal overhead is not a Docker quota. */
interface BundleWriteOptions { budget: number; signal: AbortSignal; mode: 0o400 | 0o444; expected?: DependencySeedArtifact }
function checkedWriteOptions(root: string, options: BundleWriteOptions): BundleWriteOptions {
    const snapshot = { ...options, expected: options.expected && Object.freeze({ ...options.expected }) };
    requireNative(Number.isSafeInteger(snapshot.budget) && snapshot.budget > 0 && snapshot.budget <= MAX_NATIVE_SEED_BUNDLE_BYTES && path.isAbsolute(root)
        && (snapshot.mode === 0o400 || snapshot.mode === 0o444));
    return snapshot;
}
export async function writeNativeSeedBundle(root: string, chunks: AsyncIterable<Uint8Array>, options: BundleWriteOptions): Promise<DependencySeedArtifact> {
    const { budget, signal, mode, expected } = checkedWriteOptions(root, options);
    const directory = await fs.lstat(root);
    requireNative(validDirectory(directory));
    const filename = path.join(root, NATIVE_SEED_BUNDLE_FILENAME);
    let handle: FileHandle | undefined, created: Stats | undefined, sealed: Stats | undefined, receipt: DependencySeedArtifact | undefined;
    try {
        signal.throwIfAborted();
        handle = await fs.open(filename, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        created = await handle.stat();
        await handle.chmod(0o600);
        requireNative(validFile(await handle.stat(), budget, 0o600) && Number.isSafeInteger(created.blksize) && created.blksize >= 512);
        const writer = new BundleWriter(handle, budget, created.blksize, signal);
        let count = 0;
        for await (const chunk of chunks) {
            requireNative(++count <= 1_000_000);
            await writer.write(chunk);
        }
        signal.throwIfAborted();
        receipt = writer.finish();
        requireNative(!expected || receipt.digest === expected.digest && receipt.bytes === expected.bytes);
        await handle.chmod(mode); await handle.sync();
        sealed = await handle.stat();
        requireNative(validFile(sealed, budget, mode) && sameInode(sealed, created) && sealed.size === receipt.bytes);
        await handle.close(); handle = undefined;
        const dirHandle = await fs.open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { requireNative(sameInode(directory, await dirHandle.stat())); await dirHandle.sync(); }
        finally { await dirHandle.close(); }
        requireNative(sameFile(sealed, await fs.lstat(filename)) && sameInode(directory, await fs.lstat(root)));
        signal.throwIfAborted();
        proofs.set(receipt, { filename, created, sealed, maxBytes: budget, mode });
        // No success based only on what was sent to write().
        let readback = 0;
        for await (const chunk of readNativeSeedBundle(receipt, signal)) readback += chunk.length;
        requireNative(readback === receipt.bytes);
        signal.throwIfAborted();
        return receipt;
    } catch (error) {
        if (receipt) proofs.delete(receipt);
        // If still open, the handle pins its inode against reuse. After close,
        // require the exact sealed stat, not merely a recyclable inode number.
        if (sealed) await removeOwn(filename, sealed, true);
        else if (created && handle) await removeOwn(filename, created, false);
        await handle?.close().catch(() => undefined);
        throw error;
    }
}
