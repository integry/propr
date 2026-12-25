/**
 * Stage 1b: deterministic raw-tarball artifact primitive, NOT a pnpm store.
 * No tar extraction, package-manager execution, proxy/socket, registry client
 * or runtime launch. A separate trusted registry ingress supplies
 * bounded streams for the exact public package plan. Nothing wires this into
 * the persistent volume manager or provider runtime yet.
 */
import { createHash, type Hash } from 'node:crypto';
import { constants } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { Stats } from 'node:fs';
import { isVerifiedPublicPnpmSeedPlan, type PublicPnpmSeedPackage, type PublicPnpmSeedPlan } from './publicPnpmSeedPlan.js';
import type { DependencySeedArtifact } from './repositoryDependencySeedVolumes.js';

const MAGIC = Buffer.from('PROPR-PNPM-SEED2\n', 'ascii');
export const PUBLIC_PNPM_SEED_FILENAME = 'propr-pnpm-seed-v2.bin';
const MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_TARBALL_BYTES = 32 * 1024 * 1024;
const MAX_CHUNKS = 8192;
const READ_CHUNK_BYTES = 64 * 1024;
const DEADLINE_MS = 180_000;
const SHA256 = /^[a-f0-9]{64}$/;
const createdArtifacts = new WeakMap<DependencySeedArtifact, { filename: string; created: Stats }>();

/** Trusted transport: exact validated public URL, no ambient config,
 * redirects, auth, proxy, app network or unbounded buffering; must obey signal
 * and close/revoke its stream. The primitive itself performs no networking. */
export interface PublicPnpmTarballSource {
    open(entry: PublicPnpmSeedPackage, options: { maxBytes: number; signal: AbortSignal }): Promise<{
        contentLength: number;
        chunks: AsyncIterable<Uint8Array>;
        close(): void | Promise<void>;
    }>;
}
interface ArtifactOptions { maxBytes?: number; signal?: AbortSignal }

class ArtifactError extends Error {
    constructor() { super('Public pnpm seed artifact unavailable'); }
}
function requireArtifact(condition: unknown): asserts condition {
    if (!condition) throw new ArtifactError();
}
function budget(maxBytes = MAX_ARTIFACT_BYTES): number {
    requireArtifact(Number.isSafeInteger(maxBytes) && maxBytes > 0 && maxBytes <= MAX_ARTIFACT_BYTES);
    return maxBytes;
}
function deadline(signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(DEADLINE_MS);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
function u32(number: number): Buffer {
    const value = Buffer.alloc(4);
    value.writeUInt32BE(number);
    return value;
}
function planManifest(plan: PublicPnpmSeedPlan): Buffer {
    requireArtifact(isVerifiedPublicPnpmSeedPlan(plan));
    const payload = Buffer.from(JSON.stringify(plan), 'utf8');
    requireArtifact(payload.length > 0 && payload.length <= MAX_MANIFEST_BYTES);
    return payload;
}

/** Fixed output in an already-created private scratch directory. Never follow
 * a symlink or use a location writable/replaceable by a different UID. */
export async function privatePublicPnpmArtifactDirectory(directory: string): Promise<string> {
    const uid = process.geteuid?.();
    requireArtifact(uid !== undefined && path.isAbsolute(directory));
    const absolute = path.resolve(directory);
    let current = path.parse(absolute).root;
    for (const component of ['', ...absolute.slice(current.length).split(path.sep).filter(Boolean)]) {
        if (component) current = path.join(current, component);
        const info = await fs.lstat(current);
        requireArtifact(info.isDirectory() && !info.isSymbolicLink());
        const privateRoot = current === absolute;
        requireArtifact(privateRoot ? info.uid === uid && !(info.mode & 0o077)
            : (info.uid === 0 || info.uid === uid) && (!(info.mode & 0o022) || !!(info.mode & 0o1000)));
    }
    return absolute;
}

function safeFile(info: Stats, maxBytes: number): boolean {
    return info.isFile() && info.nlink === 1 && info.uid === process.geteuid?.()
        && (info.mode & 0o7777) === 0o600 && Number.isSafeInteger(info.size) && info.size >= 0 && info.size <= maxBytes;
}

/** Race only trusted transport waits with the fixed deadline. On cancellation
 * the transport must also abort its own upstream operation; no result can seal
 * the artifact after this invocation has stopped. */
function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
        void operation.catch(() => undefined);
        return Promise.reject(new ArtifactError());
    }
    return new Promise<T>((resolve, reject) => {
        const aborted = () => reject(new ArtifactError());
        signal.addEventListener('abort', aborted, { once: true });
        operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
        if (signal.aborted) aborted();
    });
}

class SeedWriter {
    readonly digest = createHash('sha256');
    bytes = 0;
    constructor(private readonly handle: FileHandle, readonly limit: number, readonly signal: AbortSignal) {}
    async write(data: Buffer): Promise<void> {
        this.signal.throwIfAborted();
        requireArtifact(data.length <= this.limit - this.bytes);
        let offset = 0;
        while (offset < data.length) {
            this.signal.throwIfAborted();
            const { bytesWritten } = await this.handle.write(data, offset, data.length - offset, null);
            requireArtifact(bytesWritten > 0);
            offset += bytesWritten;
        }
        this.digest.update(data);
        this.bytes += data.length;
    }
}

function expectedHash(entry: PublicPnpmSeedPackage): Buffer {
    return Buffer.from(entry.integrity.slice('sha512-'.length), 'base64');
}
function checkGzipPrefix(prefix: Buffer): void {
    // Opaque compressed bytes, not a claim about archive contents. A future
    // isolated package-manager replay must still safely validate/extract them.
    requireArtifact(prefix.length === 3 && prefix[0] === 0x1f && prefix[1] === 0x8b && prefix[2] === 8);
}

async function writeTarball(writer: SeedWriter, entry: PublicPnpmSeedPackage, source: PublicPnpmTarballSource): Promise<void> {
    const maxBytes = Math.min(MAX_TARBALL_BYTES, writer.limit - writer.bytes - 4);
    requireArtifact(maxBytes >= 3);
    const pending = source.open(entry, { maxBytes, signal: writer.signal });
    let response: Awaited<ReturnType<PublicPnpmTarballSource['open']>>;
    try { response = await abortable(pending, writer.signal); }
    catch (error) {
        // A late successful open must be closed, never written.
        void pending.then(late => late.close()).catch(() => undefined);
        throw error;
    }
    try {
        const size = response.contentLength;
        requireArtifact(Number.isSafeInteger(size) && size >= 3 && size <= maxBytes);
        await writer.write(u32(size));
        const digest = createHash('sha512');
        const iterator = response.chunks[Symbol.asyncIterator]();
        let bytes = 0, chunks = 0;
        let prefix = Buffer.alloc(0);
        for (;;) {
            writer.signal.throwIfAborted();
            const next = await abortable(iterator.next(), writer.signal);
            if (next.done) break;
            requireArtifact(++chunks <= MAX_CHUNKS && next.value instanceof Uint8Array && next.value.byteLength <= size - bytes);
            const chunk = Buffer.from(next.value); // never trust later mutation of source buffers
            bytes += chunk.length;
            if (prefix.length < 3) prefix = Buffer.concat([prefix, chunk.subarray(0, 3 - prefix.length)]);
            digest.update(chunk);
            await writer.write(chunk);
        }
        requireArtifact(bytes === size && digest.digest().equals(expectedHash(entry)));
        checkGzipPrefix(prefix);
    } finally {
        // Closing must not hold the artifact open forever on a failed source.
        await abortable(Promise.resolve().then(() => response.close()), AbortSignal.timeout(5_000));
    }
}

async function removeOwnFile(filename: string, created: Stats): Promise<void> {
    try {
        const current = await fs.lstat(filename);
        if (current.isFile() && !current.isSymbolicLink() && current.dev === created.dev && current.ino === created.ino) await fs.unlink(filename);
    } catch { /* never delete another file or guess which path owns it */ }
}

/**
 * Roll back only a receipt actually issued by this process, and only its
 * original regular inode. A caller cannot supply a path or forge deletion
 * authority from a copied digest/size. Used when a higher-level producer
 * loses cancellation/ownership immediately after the writer returns.
 */
export async function discardCreatedPublicPnpmSeedArtifact(artifact: DependencySeedArtifact): Promise<void> {
    const proof = createdArtifacts.get(artifact);
    if (!proof) return;
    createdArtifacts.delete(artifact);
    await removeOwnFile(proof.filename, proof.created);
}

/**
 * Create a new fixed artifact, bounded before every physical write. Layout:
 * magic, uint32 manifest length, exact canonical plan bytes, then one uint32
 * length and raw verified gzip stream per package in plan order. No partial
 * artifact is returned; an existing or replaced file is never overwritten.
 */
export async function createPublicPnpmSeedArtifact(directory: string, plan: PublicPnpmSeedPlan, source: PublicPnpmTarballSource,
    options: ArtifactOptions = {}): Promise<DependencySeedArtifact> {
    const limit = budget(options.maxBytes), signal = deadline(options.signal);
    const manifest = planManifest(plan);
    requireArtifact(MAGIC.length + 4 + manifest.length <= limit);
    let filename: string | undefined, handle: FileHandle | undefined, created: Stats | undefined;
    try {
        signal.throwIfAborted();
        const root = await privatePublicPnpmArtifactDirectory(directory);
        filename = path.join(root, PUBLIC_PNPM_SEED_FILENAME);
        handle = await fs.open(filename, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        created = await handle.stat();
        await handle.chmod(0o600);
        requireArtifact(safeFile(await handle.stat(), limit));
        const writer = new SeedWriter(handle, limit, signal);
        await writer.write(MAGIC);
        await writer.write(u32(manifest.length));
        await writer.write(manifest);
        for (const entry of plan.packages) await writeTarball(writer, entry, source);
        signal.throwIfAborted();
        const final = await handle.stat();
        requireArtifact(safeFile(final, limit) && final.size === writer.bytes);
        await handle.sync();
        await handle.close();
        handle = undefined;
        const dir = await fs.open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { await dir.sync(); } finally { await dir.close(); }
        signal.throwIfAborted();
        const named = await fs.lstat(filename);
        requireArtifact(safeFile(named, limit) && named.dev === final.dev && named.ino === final.ino && named.size === final.size);
        const attestation = Object.freeze({ digest: writer.digest.digest('hex'), bytes: writer.bytes });
        // Prove actual on-disk bytes, not just intended writes. The verifier
        // uses the same fixed deadline and never extracts archive contents.
        const verified = await verifyPublicPnpmSeedArtifact(root, plan, attestation, { maxBytes: limit, signal });
        signal.throwIfAborted();
        requireArtifact(verified);
        createdArtifacts.set(attestation, { filename, created });
        return attestation;
    } catch {
        await handle?.close().catch(() => undefined);
        if (filename && created) await removeOwnFile(filename, created);
        throw new ArtifactError();
    }
}

class SeedReader {
    readonly digest = createHash('sha256');
    bytes = 0;
    constructor(private readonly handle: FileHandle, private readonly size: number, private readonly signal: AbortSignal) {}
    async read(length: number): Promise<Buffer> {
        this.signal.throwIfAborted();
        requireArtifact(Number.isSafeInteger(length) && length >= 0 && length <= this.size - this.bytes);
        const buffer = Buffer.alloc(length);
        let offset = 0;
        while (offset < length) {
            this.signal.throwIfAborted();
            const { bytesRead } = await this.handle.read(buffer, offset, length - offset, null);
            requireArtifact(bytesRead > 0);
            offset += bytesRead;
        }
        this.bytes += length;
        this.digest.update(buffer);
        return buffer;
    }
}
export type PublicPnpmTarballInspector = (entry: PublicPnpmSeedPackage, verifiedCompressed: Buffer, signal: AbortSignal) => void | Promise<void>;

async function verifyTarball(reader: SeedReader, entry: PublicPnpmSeedPackage, signal: AbortSignal, inspect?: PublicPnpmTarballInspector): Promise<void> {
    const length = (await reader.read(4)).readUInt32BE();
    requireArtifact(length >= 3 && length <= MAX_TARBALL_BYTES);
    const digest: Hash = createHash('sha512');
    // A replay inspector sees only an exact-integrity-matched compressed
    // package (at most MAX_TARBALL_BYTES), never unverified streamed bytes.
    const compressed = inspect ? Buffer.alloc(length) : undefined;
    let remaining = length;
    while (remaining > 0) {
        const bytes = await reader.read(Math.min(READ_CHUNK_BYTES, remaining));
        if (remaining === length) checkGzipPrefix(bytes.subarray(0, 3));
        digest.update(bytes);
        compressed?.set(bytes, length - remaining);
        remaining -= bytes.length;
    }
    requireArtifact(digest.digest().equals(expectedHash(entry)));
    if (inspect && compressed) {
        signal.throwIfAborted();
        await inspect(entry, compressed, signal);
        signal.throwIfAborted();
    }
}

/** Re-read the complete fixed artifact without unpacking it, verifying the
 * attested size/digest, exact expected plan, every package and end of file.
 * Future offline replay must use the same verified immutable artifact. */
export async function verifyPublicPnpmSeedArtifact(directory: string, plan: PublicPnpmSeedPlan, attestation: DependencySeedArtifact,
    options: ArtifactOptions = {}): Promise<boolean> {
    return inspectVerifiedPublicPnpmSeedArtifact(directory, plan, attestation, options);
}

/**
 * Trusted, non-executing replay inspection of exact compressed frames on the
 * same read-only file handle. The observer may only validate/accumulate bounded
 * in-memory facts: do not extract, write, launch or publish before the whole
 * attestation and final file identity/close/cancellation have verified.
 */
export async function inspectVerifiedPublicPnpmSeedArtifact(directory: string, plan: PublicPnpmSeedPlan, attestation: DependencySeedArtifact,
    options: ArtifactOptions & { inspect?: PublicPnpmTarballInspector } = {}): Promise<boolean> {
    try {
        const limit = budget(options.maxBytes), signal = deadline(options.signal);
        const manifest = planManifest(plan);
        const { digest: expectedDigest, bytes: expectedBytes } = attestation;
        const inspect = options.inspect;
        requireArtifact(SHA256.test(expectedDigest) && Number.isSafeInteger(expectedBytes) && expectedBytes > 0 && expectedBytes <= limit);
        const root = await privatePublicPnpmArtifactDirectory(directory);
        const filename = path.join(root, PUBLIC_PNPM_SEED_FILENAME);
        const file = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        let verified = false;
        try {
            const info = await file.stat();
            requireArtifact(safeFile(info, limit) && info.size === expectedBytes);
            const reader = new SeedReader(file, info.size, signal);
            requireArtifact((await reader.read(MAGIC.length)).equals(MAGIC));
            const length = (await reader.read(4)).readUInt32BE();
            requireArtifact(length === manifest.length && (await reader.read(length)).equals(manifest));
            for (const entry of plan.packages) await verifyTarball(reader, entry, signal, inspect);
            const final = await file.stat();
            const named = await fs.lstat(filename);
            signal.throwIfAborted();
            verified = reader.bytes === info.size && safeFile(final, limit) && final.size === info.size
                && final.mtimeMs === info.mtimeMs && final.ctimeMs === info.ctimeMs
                && safeFile(named, limit) && named.dev === final.dev && named.ino === final.ino
                && named.size === final.size && named.mtimeMs === final.mtimeMs && named.ctimeMs === final.ctimeMs
                && reader.digest.digest('hex') === expectedDigest;
        } finally { await file.close(); }
        signal.throwIfAborted(); // cancellation can arrive during the awaited close
        return verified;
    } catch { return false; }
}
