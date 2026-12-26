/**
 * Native replay preparation only. A trusted source plan and complete raw
 * artifact are inspected without extracting package files or invoking pnpm.
 * The separately attested helper and admitted local runtime will consume the
 * prepared protocol. No actual launch/volume/settings integration exists yet.
 */
import { stringify } from 'yaml';
import { isVerifiedPublicPnpmSeedPlan, type PublicPnpmSeedPlan } from './publicPnpmSeedPlan.js';
import { inspectVerifiedPublicPnpmSeedArtifact } from './publicPnpmSeedArtifact.js';
import { inspectPublicPnpmReplayTarball, MAX_PNPM_PACKAGE_INFLATED_BYTES, MAX_PNPM_PACKAGE_ENTRIES, MAX_PNPM_PACKAGE_PATHS } from './publicPnpmReplayArchive.js';
import type { DependencySeedArtifact } from './repositoryDependencySeedVolumes.js';

const LOOPBACK_REGISTRY = 'http://127.0.0.1:17381';
const MAX_TOTAL_INFLATED_BYTES = 512 * 1024 * 1024;
const MAX_TOTAL_ENTRIES = 100_000;
const MAX_TOTAL_PATHS = 100_000; // including implicit parents; reserve helper inode headroom
export const MAX_NATIVE_STORE_BYTES = 512 * 1024 * 1024;
export const MAX_NATIVE_STORE_RECEIPT_BYTES = 32 * 1024 * 1024;
export const PNPM_NATIVE_STORE_MAGIC = 'PROPR-PNPM-NATIVE-STORE1\n';
export const PNPM_NATIVE_TOOL_VERSION = '10.12.1';
export const PNPM_NATIVE_TOOL_INTEGRITY = 'sha512-8N2oWA8O6UgcXHmh2Se5Fk8sR46QmSrSaLuyRlpzaYQ5HWMz0sMnkTV4soBK8zR0ylVLopwEqLEwYKcXZ1rjrA==';
const MAX_BLUEPRINT_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 180_000;
const SHA256 = /^[a-f0-9]{64}$/;
export const PNPM_REPLAY_PROTOCOL = 'propr-pnpm-native-replay-v1';
export const PNPM_REPLAY_HELPER_PATH = '/opt/propr/pnpm-replay/bin/replay';
export const PNPM_REPLAY_SEED_TARGET = '/opt/propr/dependency-cache-builder';

export interface PreparedPublicPnpmReplay {
    readonly protocol: typeof PNPM_REPLAY_PROTOCOL;
    readonly plan: PublicPnpmSeedPlan;
    readonly artifact: Readonly<DependencySeedArtifact>;
    readonly manifestJson: string;
    readonly lockYaml: string;
    readonly loopbackRegistry: string;
    readonly inflatedBytes: number;
    readonly fileBytes: number;
    readonly entries: number;
    readonly files: number;
    readonly paths: number;
}
interface ReplayPreparationOptions { maxInflatedBytes?: number; maxEntries?: number; maxPaths?: number; signal?: AbortSignal }
const preparedReplays = new WeakSet<PreparedPublicPnpmReplay>();
function bound(value: number | undefined, maximum: number): number {
    const actual = value ?? maximum;
    if (!Number.isSafeInteger(actual) || actual <= 0 || actual > maximum) throw new Error('Unsupported pnpm replay budget');
    return actual;
}

export function makePublicPnpmReplayBlueprint(plan: PublicPnpmSeedPlan, loopback = true): { manifestJson: string; lockYaml: string } {
    const manifest: Record<string, unknown> = {
        name: 'propr-public-pnpm-replay', version: '1.0.0', private: true, packageManager: `pnpm@${plan.managerVersion}`,
    };
    const importer: Record<string, Record<string, { specifier: string; version: string }>> = Object.create(null);
    const packages: Record<string, unknown> = Object.create(null);
    const snapshots: Record<string, unknown> = Object.create(null);
    for (const root of plan.graph.roots) {
        const declared = (manifest[root.field] ??= Object.create(null)) as Record<string, string>;
        declared[root.name] = root.specifier;
        (importer[root.field] ??= Object.create(null))[root.name] = { specifier: root.specifier, version: root.version };
    }
    for (const entry of plan.packages) {
        // Canonical source plan was verified against the official path.
        // Rewrite only the origin to a fixed loopback listener controlled by
        // the networkless helper. Incoming traffic has no upstream.
        const pathname = new URL(entry.tarball).pathname;
        packages[`${entry.name}@${entry.version}`] = { resolution: { integrity: entry.integrity, ...(loopback ? { tarball: `${LOOPBACK_REGISTRY}${pathname}` } : {}) }, ...entry.metadata };
    }
    for (const snapshot of plan.graph.snapshots) {
        const value: Record<string, unknown> = {};
        for (const edge of snapshot.references) ((value[edge.field] ??= Object.create(null)) as Record<string, string>)[edge.name] = edge.version;
        if (snapshot.optional !== undefined) value.optional = snapshot.optional;
        snapshots[snapshot.key] = value;
    }
    // A JSON representation of this supported v9 schema also worked in the
    // isolated pinned native acceptance. YAML is emitted for ordinary use.
    const manifestJson = JSON.stringify(manifest) + '\n';
    const lockYaml = stringify({ lockfileVersion: '9.0', settings: plan.graph.settings, importers: { '.': importer }, packages, snapshots });
    if (Buffer.byteLength(manifestJson) + Buffer.byteLength(lockYaml) > MAX_BLUEPRINT_BYTES) throw new Error('Unsupported pnpm replay blueprint');
    return { manifestJson, lockYaml };
}

/** Verify and inspect the same raw artifact, no decompression to disk. Decline
 * if any compressed package, path, metadata, size, count or outer attestation
 * is unsupported. Only a complete successful pass brands the result. */
export async function preparePublicPnpmReplay(directory: string, plan: PublicPnpmSeedPlan, attestation: DependencySeedArtifact,
    options: ReplayPreparationOptions = {}): Promise<PreparedPublicPnpmReplay | null> {
    try {
        if (!isVerifiedPublicPnpmSeedPlan(plan)) return null;
        const maxInflated = bound(options.maxInflatedBytes, MAX_TOTAL_INFLATED_BYTES), maxEntries = bound(options.maxEntries, MAX_TOTAL_ENTRIES);
        const maxPaths = bound(options.maxPaths, MAX_TOTAL_PATHS);
        const artifact = Object.freeze({ digest: attestation.digest, bytes: attestation.bytes });
        const timeout = AbortSignal.timeout(TIMEOUT_MS);
        const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
        let inflatedBytes = 0, fileBytes = 0, entries = 0, files = 0, paths = 0;
        const verified = await inspectVerifiedPublicPnpmSeedArtifact(directory, plan, artifact, {
            signal,
            inspect(entry, compressed, currentSignal) {
                const result = inspectPublicPnpmReplayTarball(compressed, entry, {
                    maxInflatedBytes: Math.min(MAX_PNPM_PACKAGE_INFLATED_BYTES, maxInflated - inflatedBytes),
                    maxEntries: Math.min(MAX_PNPM_PACKAGE_ENTRIES, maxEntries - entries),
                    maxPaths: Math.min(MAX_PNPM_PACKAGE_PATHS, maxPaths - paths),
                }, currentSignal);
                inflatedBytes += result.inflatedBytes;
                fileBytes += result.fileBytes;
                entries += result.entries;
                files += result.files;
                paths += result.paths;
            },
        });
        if (!verified || signal.aborted) return null;
        const blueprint = makePublicPnpmReplayBlueprint(plan);
        signal.throwIfAborted();
        const prepared = Object.freeze({ protocol: PNPM_REPLAY_PROTOCOL, plan, artifact, ...blueprint,
            loopbackRegistry: LOOPBACK_REGISTRY, inflatedBytes, fileBytes, entries, files, paths });
        preparedReplays.add(prepared);
        return prepared;
    } catch { return null; }
}

export const PNPM_NATIVE_INPUT_MAGIC = 'PROPR-PNPM-NATIVE-INPUT1\n';
/** The future admitted launcher sends this small fixed envelope followed by
 * the exact v2 artifact bytes. No repository command, config or path is sent.
 * Helper independently checks the entire artifact and its serialized plan. */
export function publicPnpmNativeInputHeader(prepared: PreparedPublicPnpmReplay): Buffer | null {
    if (!preparedReplays.has(prepared)) return null;
    const metadata = Buffer.from(JSON.stringify({ protocol: PNPM_REPLAY_PROTOCOL, artifact: prepared.artifact }));
    const size = Buffer.alloc(4);
    size.writeUInt32BE(metadata.length);
    return Buffer.concat([Buffer.from(PNPM_NATIVE_INPUT_MAGIC), size, metadata]);
}

/** Future worker/release-owned pin, NOT repository input or a mutable tag.
 * The expected pin and inspected local helper must both attest the exact same
 * dedicated helper image/executable/tool and supported target runtime image.
 * No release pin, attestation or admission caller exists yet. */
export interface TrustedPnpmReplayHelperPin {
    readonly protocol: typeof PNPM_REPLAY_PROTOCOL;
    readonly helperImageDigest: string;
    readonly helperExecutableDigest: string;
    readonly toolIntegrity: string;
    readonly managerVersion: string;
    readonly runtimeImageDigest: string;
}
export interface InspectedPnpmReplayHelper extends TrustedPnpmReplayHelperPin {
    /** Worker-trusted local helper inventory; never trust labels or a repo-supplied claim as inspection. */
    readonly localCached: true;
    readonly nativeReplayAcceptanceVerified: true;
    readonly strictResourceLimitsSupported: true;
}

const verifiedNativeContracts = new WeakSet<NetworklessPnpmReplayContract>();
export function isVerifiedNativeReplayContract(contract: NetworklessPnpmReplayContract): boolean { return verifiedNativeContracts.has(contract); }

export interface NetworklessPnpmReplayContract {
    readonly protocol: typeof PNPM_REPLAY_PROTOCOL;
    readonly image: string;
    readonly helperExecutableDigest: string;
    readonly fixedCreateOptions: readonly string[];
    readonly fixedEntrypointArgs: readonly string[];
    readonly seedTarget: typeof PNPM_REPLAY_SEED_TARGET;
    /** Future trusted receiver/importer, never a helper mount. */
    readonly requiresVerifiedManagedVolume: true;
    readonly noHelperMounts: true;
    readonly maxOutputBytes: number;
    readonly requiresPhysicalAdmission: true;
    readonly timeoutMs: number;
    readonly maxNativeStoreBytes: number;
    readonly prepared: PreparedPublicPnpmReplay;
}

/** Native implementation initially proves only the exact pinned non-optional,
 * platform-independent graph. Decline unsupported conditional packages before
 * launching rather than publishing a partial store. */
export function supportsPinnedPnpmNativeGraph(plan: PublicPnpmSeedPlan): boolean {
    return plan.managerVersion === PNPM_NATIVE_TOOL_VERSION
        && plan.graph.roots.every(root => root.field !== 'optionalDependencies')
        && plan.graph.snapshots.every(snapshot => !snapshot.optional && snapshot.references.every(edge => edge.field !== 'optionalDependencies'))
        && plan.packages.every(entry => !entry.metadata.optional && !entry.metadata.os && !entry.metadata.cpu && !entry.metadata.libc);
}

function validReleasePin(expected: TrustedPnpmReplayHelperPin, prepared: PreparedPublicPnpmReplay): boolean {
    return expected.protocol === PNPM_REPLAY_PROTOCOL
        && typeof expected.helperImageDigest === 'string' && SHA256.test(expected.helperImageDigest)
        && typeof expected.helperExecutableDigest === 'string' && SHA256.test(expected.helperExecutableDigest)
        && expected.toolIntegrity === PNPM_NATIVE_TOOL_INTEGRITY && expected.managerVersion === PNPM_NATIVE_TOOL_VERSION
        && expected.managerVersion === prepared.plan.managerVersion
        && expected.runtimeImageDigest === prepared.plan.imageDigest;
}
function matchesInspection(expected: TrustedPnpmReplayHelperPin, observed: InspectedPnpmReplayHelper): boolean {
    return observed.protocol === expected.protocol && observed.localCached === true
        && observed.nativeReplayAcceptanceVerified === true && observed.strictResourceLimitsSupported === true
        && (['helperImageDigest', 'helperExecutableDigest', 'toolIntegrity', 'managerVersion', 'runtimeImageDigest'] as const)
            .every(field => observed[field] === expected[field]);
}

/**
 * A constrained, incomplete launch contract, not a generic Docker command or
 * proof that any image/tool is safe. Fail closed unless a release-owned pin
 * is matched by trusted worker inspection and tested compatibility. Future
 * launcher must independently revalidate the pin/daemon, use physical
 * admission, confirm the downstream Stage 1a owned volume for trusted import, verify the
 * artifact stream inside the helper, enforce actual storage limits and await
 * container removal. No production launcher can call this yet.
 */
export function networklessPnpmReplayContract(prepared: PreparedPublicPnpmReplay, expected?: TrustedPnpmReplayHelperPin,
    observed?: InspectedPnpmReplayHelper): NetworklessPnpmReplayContract | null {
    if (!preparedReplays.has(prepared) || !expected || !observed || !supportsPinnedPnpmNativeGraph(prepared.plan)) return null;
    // A pin comes from a worker-owned reviewed release, not task input.
    // Snapshot primitives before comparing/rendering; no mutable tag or
    // repo-provided executable/command is accepted.
    expected = Object.freeze({ ...expected });
    observed = Object.freeze({ ...observed });
    if (!validReleasePin(expected, prepared) || !matchesInspection(expected, observed)) return null;
    // No complete argv, user-supplied command, mount argument, environment
    // inheritance or tag. The actual helper writes only private tmpfs;
    // the future trusted receiver imports the exact output only after exit
    // and cleanup, into its separately verified Stage 1a managed seed.
    const fixedCreateOptions = Object.freeze([
        '--pull=never', '--interactive', '--network', 'none', '--read-only', '--user', '1000:1000',
        '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '64',
        '--memory', '1536m', '--memory-swap', '1536m', '--cpus', '1',
        '--tmpfs', '/scratch:rw,nosuid,nodev,noexec,size=1024m,nr_inodes=150000,uid=1000,gid=1000,mode=0700',
        '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=16m,mode=1777',
        '--entrypoint', '/usr/bin/env',
    ]);
    const fixedEntrypointArgs = Object.freeze([
        '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'HOME=/scratch/home', 'USER=node', 'LOGNAME=node', 'LANG=C.UTF-8', 'CI=true',
        'COREPACK_ENABLE_NETWORK=0', 'NPM_CONFIG_USERCONFIG=/dev/null', 'NPM_CONFIG_GLOBALCONFIG=/dev/null',
        'npm_config_ignore_scripts=true', 'npm_config_manage_package_manager_versions=false', 'npm_config_update_notifier=false',
        'npm_config_audit=false', 'npm_config_fund=false', 'npm_config_verify_store_integrity=true', 'npm_config_fetch_retries=0',
        'npm_config_fetch_timeout=10000', `npm_config_registry=${LOOPBACK_REGISTRY}`,
        PNPM_REPLAY_HELPER_PATH, `--protocol=${PNPM_REPLAY_PROTOCOL}`,
    ]);
    const contract = Object.freeze({ protocol: PNPM_REPLAY_PROTOCOL, image: `sha256:${expected.helperImageDigest}`, helperExecutableDigest: expected.helperExecutableDigest, fixedCreateOptions, fixedEntrypointArgs,
        seedTarget: PNPM_REPLAY_SEED_TARGET, requiresVerifiedManagedVolume: true, noHelperMounts: true, requiresPhysicalAdmission: true,
        timeoutMs: TIMEOUT_MS, maxNativeStoreBytes: MAX_NATIVE_STORE_BYTES,
        maxOutputBytes: MAX_NATIVE_STORE_BYTES + MAX_NATIVE_STORE_RECEIPT_BYTES + PNPM_NATIVE_STORE_MAGIC.length + 4, prepared } as const);
    verifiedNativeContracts.add(contract);
    return contract;
}
