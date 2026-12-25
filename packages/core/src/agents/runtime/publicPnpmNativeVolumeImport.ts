/** Worker-owned integration of verified receiver bundle with Stage 1a's exact
 * managed-volume reservation. Actual admitted launcher remains separately
 * injected and must enforce its immutable image/daemon/resource/cleanup proof. */
import { isReceivedNativeSeed, readReceivedNativeSeed, type ReceivedNativeSeed } from './publicPnpmNativeReceiver.js';
import { NATIVE_SEED_IMPORT_PROTOCOL, NATIVE_SEED_IMPORTER_PATH, nativeSeedImportHeader } from './publicPnpmNativeImporter.js';
import { MAX_NATIVE_SEED_BUNDLE_BYTES } from './publicPnpmNativeBundleFile.js';
import { requireNative } from './publicPnpmNativeFraming.js';
import { RepositoryDependencySeedVolumes, type DependencySeedVolumeMount, type DependencySeedArtifact } from './repositoryDependencySeedVolumes.js';
const SHA256 = /^[a-f0-9]{64}$/;
const OWNED_MOUNT = /^type=volume,source=propr-dependency-seed-[a-f0-9]{16}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12},target=\/opt\/propr\/dependency-cache-builder,volume-nocopy$/;
export interface NativeImporterPin {
    readonly protocol: typeof NATIVE_SEED_IMPORT_PROTOCOL;
    readonly imageDigest: string;
    readonly executableDigest: string;
}
export interface InspectedNativeImporter extends NativeImporterPin {
    readonly localCached: true;
    readonly nativeImportAcceptanceVerified: true;
    readonly strictResourceLimitsSupported: true;
}
export interface NativeImporterLaunch {
    readonly image: string;
    readonly executableDigest: string;
    readonly daemonDigest: string;
    readonly createOptions: readonly string[];
    readonly entrypointArgs: readonly string[];
    readonly mount: DependencySeedVolumeMount;
    readonly maxBytes: number;
    readonly expectedArtifact: Readonly<DependencySeedArtifact>;
    readonly timeoutMs: number;
    readonly requiresPhysicalAdmission: true;
    readonly noOtherMounts: true;
    readonly mustRemoveBeforeReturn: true;
}
const verifiedImporterLaunches = new WeakSet<NativeImporterLaunch>();
export function isVerifiedNativeImporterLaunch(launch: NativeImporterLaunch): boolean { return verifiedImporterLaunches.has(launch); }
export interface NativeImporterCompletion {
    readonly image: string;
    readonly executableDigest: string;
    readonly daemonDigest: string;
    readonly containerId: string;
    readonly exitCode: number;
    readonly removed: boolean;
    readonly stdout: Buffer;
}
/** Trusted actual launcher. Before create it must prove exact daemon/pin,
 * physical admission, actual exact owned mount and no other mounts/creds;
 * on any failure/cancel terminate/remove exact container before resolving.
 * Stdout actual receipt is capped <=512 bytes, never accepted as exit proof. */
export type AdmittedNativeImporter = (launch: NativeImporterLaunch, stdin: AsyncIterable<Uint8Array>, signal: AbortSignal) => Promise<NativeImporterCompletion>;
function matchesPin(expected: NativeImporterPin, observed: InspectedNativeImporter): boolean {
    return expected.protocol === NATIVE_SEED_IMPORT_PROTOCOL && typeof expected.imageDigest === 'string' && SHA256.test(expected.imageDigest)
        && typeof expected.executableDigest === 'string' && SHA256.test(expected.executableDigest)
        && observed.protocol === expected.protocol && observed.imageDigest === expected.imageDigest && observed.executableDigest === expected.executableDigest
        && observed.localCached === true && observed.nativeImportAcceptanceVerified === true && observed.strictResourceLimitsSupported === true;
}
function makeLaunch(seed: ReceivedNativeSeed, context: { mount: DependencySeedVolumeMount; maxBytes: number; daemonDigest: string }, pin: NativeImporterPin): NativeImporterLaunch {
    const { mount, maxBytes, daemonDigest } = context;
    requireNative(mount.length === 2 && mount[0] === '--mount' && OWNED_MOUNT.test(mount[1]) && daemonDigest === seed.daemonDigest
        && maxBytes > 0 && maxBytes <= MAX_NATIVE_SEED_BUNDLE_BYTES && seed.artifact.bytes <= maxBytes);
    // Root inside a capless/read-only isolated importer only because a fresh
    // Docker local volume with volume-nocopy is root-owned. The importer merely
    // writes/reads one fixed opaque file; no package manager or repo code runs.
    const launch = Object.freeze({ image: `sha256:${pin.imageDigest}`, executableDigest: pin.executableDigest, daemonDigest,
        createOptions: Object.freeze(['--pull=never', '--interactive', '--network', 'none', '--read-only', '--user', '0:0', '--cap-drop', 'ALL',
            '--security-opt', 'no-new-privileges', '--pids-limit', '32', '--memory', '256m', '--memory-swap', '256m', '--cpus', '1',
            '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=8m,mode=1777', '--entrypoint', '/usr/bin/env']),
        entrypointArgs: Object.freeze(['-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'HOME=/nonexistent', 'LANG=C.UTF-8', NATIVE_SEED_IMPORTER_PATH, `--protocol=${NATIVE_SEED_IMPORT_PROTOCOL}`]),
        mount, maxBytes, expectedArtifact: seed.artifact, timeoutMs: 180_000, requiresPhysicalAdmission: true, noOtherMounts: true, mustRemoveBeforeReturn: true } as const);
    verifiedImporterLaunches.add(launch);
    return launch;
}
/** Capture the bounded trusted launcher result before the next await. The
 * stream cleanup may yield to caller code that still holds mutable buffers. */
function snapshotCompletion(result: NativeImporterCompletion): NativeImporterCompletion {
    const { image, executableDigest, daemonDigest, containerId, exitCode, removed, stdout } = result;
    requireNative(Buffer.isBuffer(stdout) && stdout.length > 0 && stdout.length <= 512);
    return Object.freeze({ image, executableDigest, daemonDigest, containerId, exitCode, removed, stdout: Buffer.from(stdout) });
}
function verifyCompletion(result: NativeImporterCompletion, launch: NativeImporterLaunch): DependencySeedArtifact {
    const { image, executableDigest, daemonDigest, containerId, exitCode, removed, stdout } = result;
    requireNative(image === launch.image && executableDigest === launch.executableDigest && daemonDigest === launch.daemonDigest && typeof containerId === 'string' && SHA256.test(containerId)
        && exitCode === 0 && removed === true && Buffer.isBuffer(stdout) && stdout.length > 0 && stdout.length <= 512);
    const expected = Buffer.from(JSON.stringify({ protocol: NATIVE_SEED_IMPORT_PROTOCOL, artifact: launch.expectedArtifact }) + '\n');
    requireNative(stdout.equals(expected));
    return launch.expectedArtifact;
}

/** Exact receiver/daemon/scope -> one Stage1a reservation. No arbitrary mount
 * or source path supplied by a caller. The callback has no seed publication
 * authority; only exact confirmed completion and Stage1a's post-builder
 * daemon/ownership/unused checks can commit the verified artifact receipt. */
export async function prepareReceivedNativeSeedVolume(volumes: RepositoryDependencySeedVolumes, seed: ReceivedNativeSeed,
    helper: { expected: NativeImporterPin; observed: InspectedNativeImporter; run: AdmittedNativeImporter }, signal?: AbortSignal): Promise<boolean> {
    if (!isReceivedNativeSeed(seed) || signal?.aborted) return false;
    const expected = Object.freeze({ ...helper.expected }), observed = Object.freeze({ ...helper.observed }), run = helper.run;
    if (!matchesPin(expected, observed) || typeof run !== 'function') return false;
    const timeout = AbortSignal.timeout(180_000), combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    return volumes.prepare(seed.scope, async (mount, budget, identity) => {
        combined.throwIfAborted();
        requireNative(isReceivedNativeSeed(seed));
        const launch = makeLaunch(seed, { mount, maxBytes: budget, daemonDigest: identity.daemonDigest }, expected);
        let consumed = false;
        async function* input() {
            yield nativeSeedImportHeader(seed.artifact, budget);
            yield* readReceivedNativeSeed(seed, combined);
            combined.throwIfAborted(); consumed = true;
        }
        const stream = input();
        let outcome: NativeImporterCompletion;
        try { outcome = snapshotCompletion(await run(launch, stream, combined)); }
        finally { await stream.return(undefined); }
        combined.throwIfAborted();
        requireNative(consumed && isReceivedNativeSeed(seed));
        return verifyCompletion(outcome, launch);
    }, { signal: combined, expectedDaemonDigest: seed.daemonDigest });
}
