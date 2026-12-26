/** Trusted controller-side receiver: independently validate the exact source
 * plan/raw artifact and helper output before making a packed seed eligible for
 * import. No Docker launch, volume write, credentials or runtime activation. */
import { inspectVerifiedPublicPnpmSeedArtifact, privatePublicPnpmArtifactDirectory } from './publicPnpmSeedArtifact.js';
import { inspectPublicPnpmReplayTarball, MAX_PNPM_PACKAGE_ENTRIES, MAX_PNPM_PACKAGE_INFLATED_BYTES, MAX_PNPM_PACKAGE_PATHS } from './publicPnpmReplayArchive.js';
import { isVerifiedNativeReplayContract, PNPM_NATIVE_STORE_MAGIC, PNPM_REPLAY_PROTOCOL, MAX_NATIVE_STORE_RECEIPT_BYTES, type NetworklessPnpmReplayContract } from './publicPnpmSeedReplay.js';
import type { ReplayFileIdentity } from './publicPnpmNativeInput.js';
import { NativeStoreFrameVerifier, MAX_NATIVE_STORE_FILES, type NativeStoreFile } from './publicPnpmNativeStoreSchema.js';
import { ExactNativeInput, requireNative } from './publicPnpmNativeFraming.js';
import { discardNativeSeedBundle, MAX_NATIVE_SEED_BUNDLE_BYTES, writeNativeSeedBundle, readNativeSeedBundle } from './publicPnpmNativeBundleFile.js';
import type { DependencySeedArtifact, RepositoryDependencySeedScope } from './repositoryDependencySeedVolumes.js';

const SHA256 = /^[a-f0-9]{64}$/;
/** Trusted launcher result, never accepted from helper stdout. The future
 * admission controller must prove exact image/executable, daemon, successful
 * exit and actual removal before resolving this result. */
export interface NativeHelperCompletion {
    readonly protocol: typeof PNPM_REPLAY_PROTOCOL;
    readonly image: string;
    readonly executableDigest: string;
    readonly daemonDigest: string;
    readonly containerId: string;
    readonly exitCode: number;
    readonly removed: boolean;
}
export interface ReceivedNativeSeed {
    readonly scope: Readonly<RepositoryDependencySeedScope>;
    readonly rawArtifact: Readonly<DependencySeedArtifact>;
    readonly artifact: Readonly<DependencySeedArtifact>;
    readonly daemonDigest: string;
}
const received = new WeakMap<ReceivedNativeSeed, DependencySeedArtifact>();
export function isReceivedNativeSeed(seed: ReceivedNativeSeed): boolean { return received.has(seed); }
export function readReceivedNativeSeed(seed: ReceivedNativeSeed, signal: AbortSignal): AsyncIterable<Buffer> {
    const proof = received.get(seed);
    requireNative(proof);
    return readNativeSeedBundle(proof, signal);
}
export async function discardReceivedNativeSeed(seed: ReceivedNativeSeed): Promise<void> {
    const proof = received.get(seed);
    if (!proof) return;
    received.delete(seed);
    await discardNativeSeedBundle(proof);
}

/** Re-read authenticated raw v2 artifact under its original brand. Build a
 * fresh expected map using bounded non-extracting per-file SHA512 inspection,
 * never trust the helper receipt for the list of expected files or paths. */
async function expectedStore(contract: NetworklessPnpmReplayContract, rawDirectory: string, signal: AbortSignal): Promise<NativeStoreFrameVerifier> {
    const { plan, artifact } = contract.prepared;
    const packages: Array<{ files: Array<{ path: string; identity: ReplayFileIdentity }>; requiresBuild: boolean }> = [];
    let inflated = 0, entries = 0, paths = 0;
    const verified = await inspectVerifiedPublicPnpmSeedArtifact(rawDirectory, plan, artifact, {
        signal,
        inspect(entry, compressed, currentSignal) {
            const files: Array<{ path: string; identity: ReplayFileIdentity }> = [];
            const inspected = inspectPublicPnpmReplayTarball(compressed, entry, {
                maxInflatedBytes: Math.min(MAX_PNPM_PACKAGE_INFLATED_BYTES, MAX_NATIVE_SEED_BUNDLE_BYTES - inflated),
                maxEntries: Math.min(MAX_PNPM_PACKAGE_ENTRIES, 100_000 - entries),
                maxPaths: Math.min(MAX_PNPM_PACKAGE_PATHS, 100_000 - paths),
                inspectFile(path, mode, size, integrity) { files.push({ path, identity: { bytes: size, integrity, executable: !!(mode & 0o111), archiveMode: mode } }); },
            }, currentSignal);
            inflated += inspected.inflatedBytes; entries += inspected.entries; paths += inspected.paths;
            packages.push({ files, requiresBuild: inspected.requiresBuild });
        },
    });
    signal.throwIfAborted();
    requireNative(verified);
    return new NativeStoreFrameVerifier(plan, packages);
}
function receiptFiles(metadata: Buffer, contract: NetworklessPnpmReplayContract): readonly NativeStoreFile[] {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(metadata)) as { protocol?: unknown; artifact?: Partial<DependencySeedArtifact>; managerVersion?: unknown; files?: unknown };
    const { artifact, plan } = contract.prepared;
    requireNative(value && value.protocol === PNPM_REPLAY_PROTOCOL && value.artifact?.digest === artifact.digest && value.artifact.bytes === artifact.bytes
        && value.managerVersion === plan.managerVersion && Array.isArray(value.files) && value.files.length > 0 && value.files.length <= MAX_NATIVE_STORE_FILES);
    let previous = '';
    const files = value.files.map((file: Partial<NativeStoreFile>) => {
        requireNative(file && typeof file.path === 'string' && file.path.length > 0 && file.path.length <= 512 && file.path > previous
            && typeof file.bytes === 'number' && Number.isSafeInteger(file.bytes) && file.bytes >= 0
            && typeof file.sha256 === 'string' && SHA256.test(file.sha256) && typeof file.mode === 'number' && Number.isSafeInteger(file.mode));
        previous = file.path;
        return Object.freeze({ path: file.path, bytes: file.bytes, mode: file.mode, sha256: file.sha256 });
    });
    // Canonical structure and serialization disallow extras, reordered or
    // duplicate keys; actual member path must also exist in expectedStore.
    const canonical = { protocol: PNPM_REPLAY_PROTOCOL, artifact, managerVersion: plan.managerVersion, files };
    requireNative(Buffer.from(JSON.stringify(canonical)).equals(metadata));
    return Object.freeze(files);
}
function validCompletion(completion: NativeHelperCompletion, contract: NetworklessPnpmReplayContract): boolean {
    return completion.protocol === PNPM_REPLAY_PROTOCOL && completion.image === contract.image && completion.executableDigest === contract.helperExecutableDigest
        && typeof completion.daemonDigest === 'string' && SHA256.test(completion.daemonDigest)
        && typeof completion.containerId === 'string' && SHA256.test(completion.containerId) && completion.exitCode === 0 && completion.removed === true;
}
async function waitCompletion(pending: Promise<NativeHelperCompletion | null>, signal: AbortSignal): Promise<NativeHelperCompletion> {
    signal.throwIfAborted();
    const result = await new Promise<NativeHelperCompletion | null>((resolve, reject) => {
        const abort = () => reject(new Error('Native helper receipt cancelled'));
        signal.addEventListener('abort', abort, { once: true });
        void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
        if (signal.aborted) abort();
    });
    signal.throwIfAborted(); requireNative(result); return result;
}

/** Receive exact native stdout, entire wire <=512 MiB including receipt.
 * Private scratch bundle is never eligible before complete output, source
 * identities and separate trusted helper exit/removal have been verified.
 * All failures are a cache miss; the launcher's own cleanup remains separate. */
export async function receivePublicPnpmNativeSeed(contract: NetworklessPnpmReplayContract, directories: { raw: string; scratch: string },
    helper: { output: AsyncIterable<Uint8Array>; completion: Promise<NativeHelperCompletion> }, options: { signal?: AbortSignal; maxBytes?: number } = {}): Promise<ReceivedNativeSeed | null> {
    const { output, completion } = helper;
    // Attach rejection handler immediately, snapshot primitive trusted result
    // as it arrives, before asynchronous inspection can change caller state.
    const pending = completion.then(result => Object.freeze({ ...result })).catch(() => null);
    const timeout = AbortSignal.timeout(180_000), signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let stored: DependencySeedArtifact | undefined, reader: ExactNativeInput | undefined;
    try {
        requireNative(isVerifiedNativeReplayContract(contract));
        const budget = options.maxBytes ?? MAX_NATIVE_SEED_BUNDLE_BYTES;
        requireNative(Number.isSafeInteger(budget) && budget > 0 && budget <= MAX_NATIVE_SEED_BUNDLE_BYTES);
        const rawDirectory = directories.raw, scratch = await privatePublicPnpmArtifactDirectory(directories.scratch);
        const input = new ExactNativeInput(output, signal); reader = input;
        const verifier = await expectedStore(contract, rawDirectory, signal);
        let count = 0, completed: NativeHelperCompletion | undefined;
        const read = async (size: number) => {
            requireNative(size <= budget - count);
            const bytes = size ? await input.read(size) : Buffer.alloc(0);
            count += bytes.length;
            return bytes;
        };
        async function* frames() {
            const magic = await read(PNPM_NATIVE_STORE_MAGIC.length); requireNative(magic.equals(Buffer.from(PNPM_NATIVE_STORE_MAGIC))); yield magic;
            const size = await read(4); const length = size.readUInt32BE(); requireNative(length > 0 && length <= MAX_NATIVE_STORE_RECEIPT_BYTES); yield size;
            const metadata = await read(length), files = receiptFiles(metadata, contract); yield metadata;
            for (const file of files) {
                signal.throwIfAborted();
                requireNative(file.bytes <= verifier.limitFor(file.path));
                const bytes = await read(file.bytes), verified = verifier.verify(file.path, file.mode, bytes);
                requireNative(verified.sha256 === file.sha256); yield bytes;
            }
            requireNative(verifier.complete() && await input.end());
            completed = await waitCompletion(pending, signal);
            requireNative(validCompletion(completed, contract));
        }
        stored = await writeNativeSeedBundle(scratch, frames(), { budget, signal, mode: 0o400 });
        signal.throwIfAborted(); requireNative(completed);
        const { repositoryId, installationId, baseCommit, lockDigest, imageDigest, credentialBoundary, manager, managerVersion } = contract.prepared.plan;
        const scope = Object.freeze({ repositoryId, installationId, baseCommit, lockDigest, imageDigest, credentialBoundary, manager, managerVersion });
        const result = Object.freeze({ scope, rawArtifact: contract.prepared.artifact, artifact: stored, daemonDigest: completed.daemonDigest });
        received.set(result, stored);
        return result;
    } catch {
        reader?.close();
        if (stored) await discardNativeSeedBundle(stored);
        return null;
    }
}
