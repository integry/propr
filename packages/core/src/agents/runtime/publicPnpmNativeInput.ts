/** Exact stdin protocol reader for the isolated native helper. Pure fixture
 * tests use private scratch only; no source authority or Docker capability. */
import { createHash } from 'node:crypto';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { PublicPnpmSeedPlan } from './publicPnpmSeedPlan.js';
import { parsePublicPnpmSeedReplayPlan } from './publicPnpmNativePlan.js';
import { inspectPublicPnpmReplayTarball, MAX_PNPM_PACKAGE_ENTRIES, MAX_PNPM_PACKAGE_INFLATED_BYTES, MAX_PNPM_PACKAGE_PATHS } from './publicPnpmReplayArchive.js';
import { PNPM_NATIVE_INPUT_MAGIC, PNPM_REPLAY_PROTOCOL, supportsPinnedPnpmNativeGraph } from './publicPnpmSeedReplay.js';

const MAX_ARTIFACT = 512 * 1024 * 1024;
const MAX_TARBALL = 32 * 1024 * 1024;
const MAX_PLAN = 1024 * 1024;
const MAX_TOTAL_INFLATED = 512 * 1024 * 1024;
const MAX_TOTAL_ENTRIES = 100_000;
const MAX_TOTAL_PATHS = 100_000;
const RAW_MAGIC = Buffer.from('PROPR-PNPM-SEED2\n');

export function requireNative(condition: unknown): asserts condition {
    if (!condition) throw new Error('Unsupported or invalid native pnpm replay');
}
class ExactInput {
    private chunk: Buffer = Buffer.alloc(0);
    private offset = 0;
    private done = false;
    private fetched = 0;
    private readonly iterator: AsyncIterator<Uint8Array>;
    constructor(input: AsyncIterable<Uint8Array>, private readonly signal: AbortSignal) { this.iterator = input[Symbol.asyncIterator](); }
    private async fill(): Promise<boolean> {
        this.signal.throwIfAborted();
        while (this.offset === this.chunk.length && !this.done) {
            const pending = this.iterator.next();
            const next = await new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
                const abort = () => reject(new Error('Native replay input cancelled'));
                this.signal.addEventListener('abort', abort, { once: true });
                void Promise.resolve(pending).then(resolve, reject).finally(() => this.signal.removeEventListener('abort', abort));
                if (this.signal.aborted) abort();
            });
            this.signal.throwIfAborted();
            if (next.done) { this.done = true; break; }
            // stdin is bounded by the worker's fixed-size transport; decline
            // pathological tiny empty chunks or an oversized arbitrary frame.
            requireNative(next.value instanceof Uint8Array && next.value.byteLength <= MAX_TARBALL && ++this.fetched <= 1_000_000);
            this.chunk = Buffer.from(next.value);
            this.offset = 0;
        }
        return this.offset < this.chunk.length;
    }
    async read(size: number): Promise<Buffer> {
        requireNative(Number.isSafeInteger(size) && size > 0 && size <= MAX_TARBALL);
        const bytes = Buffer.allocUnsafe(size);
        let written = 0;
        while (written < size) {
            requireNative(await this.fill());
            const length = Math.min(size - written, this.chunk.length - this.offset);
            this.chunk.copy(bytes, written, this.offset, this.offset + length);
            this.offset += length;
            written += length;
        }
        return bytes;
    }
    async end(): Promise<boolean> { return !await this.fill(); }
}
export interface ReplayFileIdentity { readonly integrity: string; readonly bytes: number; readonly executable: boolean; readonly archiveMode: number }
export interface NativeReplayPackage { readonly pathname: string; readonly filename: string; readonly bytes: number;
    readonly files: readonly Readonly<{ path: string; identity: ReplayFileIdentity }>[] }
export interface NativeReplayInput {
    readonly plan: PublicPnpmSeedPlan;
    readonly artifact: Readonly<{ digest: string; bytes: number }>;
    readonly packages: readonly NativeReplayPackage[];
}

const verifiedInputs = new WeakSet<NativeReplayInput>();
export function isVerifiedNativeReplayInput(input: NativeReplayInput): boolean { return verifiedInputs.has(input); }

/** Read exactly one bounded canonical envelope and v2 raw artifact. Entire
 * outer digest, per-package hash, strict archive inspection and EOF must pass
 * before the helper ever starts its native package manager/loopback listener.
 * On failure remove only the fresh tarball directory made by this invocation.
 */
export async function readPublicPnpmNativeInput(input: AsyncIterable<Uint8Array>, scratch: string, signal: AbortSignal): Promise<NativeReplayInput> {
    const reader = new ExactInput(input, signal);
    requireNative((await reader.read(PNPM_NATIVE_INPUT_MAGIC.length)).equals(Buffer.from(PNPM_NATIVE_INPUT_MAGIC)));
    const length = (await reader.read(4)).readUInt32BE();
    requireNative(length > 0 && length <= 512);
    const envelopeBytes = await reader.read(length);
    const envelope = JSON.parse(envelopeBytes.toString('utf8')) as { protocol?: unknown; artifact?: { digest?: unknown; bytes?: unknown } };
    const digest = envelope.artifact?.digest, bytes = envelope.artifact?.bytes;
    requireNative(envelope.protocol === PNPM_REPLAY_PROTOCOL && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest)
        && typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > RAW_MAGIC.length + 4 && bytes <= MAX_ARTIFACT);
    const artifact = Object.freeze({ digest, bytes });
    requireNative(Buffer.from(JSON.stringify({ protocol: PNPM_REPLAY_PROTOCOL, artifact })).equals(envelopeBytes));
    const hash = createHash('sha256');
    let consumed = 0;
    const raw = async (count: number) => {
        requireNative(count <= bytes - consumed);
        const part = await reader.read(count);
        hash.update(part); consumed += part.length;
        return part;
    };
    requireNative((await raw(RAW_MAGIC.length)).equals(RAW_MAGIC));
    const planLength = (await raw(4)).readUInt32BE();
    requireNative(planLength > 0 && planLength <= MAX_PLAN);
    const plan = parsePublicPnpmSeedReplayPlan(await raw(planLength));
    requireNative(plan);
    // First actual native replay supports complete non-optional graphs. Native
    // conditional packages may legitimately be skipped; do not attest a
    // partial platform-dependent cache until separately accepted.
    requireNative(supportsPinnedPnpmNativeGraph(plan));
    const directory = path.join(scratch, 'tarballs');
    await mkdir(directory, { mode: 0o700 }); // exclusive creation
    try {
        let inflated = 0, entries = 0, paths = 0;
        const packages: NativeReplayPackage[] = [];
        for (const [index, entry] of plan.packages.entries()) {
            const size = (await raw(4)).readUInt32BE();
            requireNative(size > 0 && size <= MAX_TARBALL);
            const tarball = await raw(size);
            requireNative(`sha512-${createHash('sha512').update(tarball).digest('base64')}` === entry.integrity);
            const files = new Map<string, ReplayFileIdentity>();
            const inspected = inspectPublicPnpmReplayTarball(tarball, entry, {
                maxInflatedBytes: Math.min(MAX_PNPM_PACKAGE_INFLATED_BYTES, MAX_TOTAL_INFLATED - inflated),
                maxEntries: Math.min(MAX_PNPM_PACKAGE_ENTRIES, MAX_TOTAL_ENTRIES - entries),
                maxPaths: Math.min(MAX_PNPM_PACKAGE_PATHS, MAX_TOTAL_PATHS - paths),
                inspectFile(relativePath, mode, size, integrity) {
                    requireNative(!files.has(relativePath));
                    files.set(relativePath, Object.freeze({ integrity, bytes: size, executable: !!(mode & 0o111), archiveMode: mode }));
                },
            }, signal);
            inflated += inspected.inflatedBytes; entries += inspected.entries; paths += inspected.paths;
            signal.throwIfAborted();
            const filename = path.join(directory, `${index}.tgz`);
            await writeFile(filename, tarball, { flag: 'wx', mode: 0o600 });
            packages.push(Object.freeze({ pathname: new URL(entry.tarball).pathname, filename, bytes: size, files: Object.freeze([...files].map(([path, identity]) => Object.freeze({ path, identity }))) }));
        }
        requireNative(consumed === bytes && hash.digest('hex') === digest && await reader.end());
        signal.throwIfAborted();
        const verified = Object.freeze({ plan, artifact, packages: Object.freeze(packages) });
        verifiedInputs.add(verified);
        return verified;
    } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
    }
}
