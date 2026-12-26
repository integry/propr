/** Fixed trusted, credential-free importer protocol. Receives the complete
 * controller-attested native seed as an opaque single file; never extracts or
 * runs package data and never controls a Docker daemon. */
import { readdir } from 'node:fs/promises';
import { ExactNativeInput, requireNative } from './publicPnpmNativeFraming.js';
import { MAX_NATIVE_SEED_BUNDLE_BYTES, writeNativeSeedBundle, discardNativeSeedBundle } from './publicPnpmNativeBundleFile.js';
import { PNPM_NATIVE_STORE_MAGIC } from './publicPnpmSeedReplay.js';
import type { DependencySeedArtifact } from './repositoryDependencySeedVolumes.js';

export const NATIVE_SEED_IMPORT_PROTOCOL = 'propr-pnpm-native-import-v1';
export const NATIVE_SEED_IMPORT_MAGIC = 'PROPR-PNPM-NATIVE-IMPORT1\n';
export const NATIVE_SEED_IMPORTER_PATH = '/opt/propr/pnpm-seed-import/bin/import-seed';
export const NATIVE_SEED_IMPORT_TARGET = '/opt/propr/dependency-cache-builder';
const SHA256 = /^[a-f0-9]{64}$/;
export interface NativeImportReceipt { readonly protocol: typeof NATIVE_SEED_IMPORT_PROTOCOL; readonly artifact: Readonly<DependencySeedArtifact> }

/** The trusted receiver supplies exact artifact digest/bytes and manager cap.
 * These claims are not inferred from arbitrary file paths or Docker labels. */
export function nativeSeedImportHeader(artifact: DependencySeedArtifact, budget: number): Buffer {
    const metadata = Buffer.from(JSON.stringify({ protocol: NATIVE_SEED_IMPORT_PROTOCOL, artifact: { digest: artifact.digest, bytes: artifact.bytes }, budget }));
    const length = Buffer.alloc(4); length.writeUInt32BE(metadata.length);
    return Buffer.concat([Buffer.from(NATIVE_SEED_IMPORT_MAGIC), length, metadata]);
}
function validArtifact(artifact: Partial<DependencySeedArtifact> | undefined, budget: number): artifact is DependencySeedArtifact {
    return !!artifact && typeof artifact.digest === 'string' && SHA256.test(artifact.digest) && typeof artifact.bytes === 'number'
        && Number.isSafeInteger(artifact.bytes) && artifact.bytes > PNPM_NATIVE_STORE_MAGIC.length && artifact.bytes <= budget;
}
/** Test fixtures pass only a fresh isolated local directory. Production CLI
 * supplies the exact fixed owned volume mount after verifying its sandbox. */
export async function importNativeSeedStream(input: AsyncIterable<Uint8Array>, root: string, signal: AbortSignal): Promise<NativeImportReceipt> {
    const reader = new ExactNativeInput(input, signal);
    requireNative((await reader.read(NATIVE_SEED_IMPORT_MAGIC.length)).equals(Buffer.from(NATIVE_SEED_IMPORT_MAGIC)));
    const length = (await reader.read(4)).readUInt32BE();
    requireNative(length > 0 && length <= 512);
    const bytes = await reader.read(length);
    const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)) as { protocol?: unknown; artifact?: Partial<DependencySeedArtifact>; budget?: unknown };
    const budget = raw.budget;
    requireNative(raw.protocol === NATIVE_SEED_IMPORT_PROTOCOL && typeof budget === 'number' && Number.isSafeInteger(budget)
        && budget > 0 && budget <= MAX_NATIVE_SEED_BUNDLE_BYTES && validArtifact(raw.artifact, budget));
    const artifact = Object.freeze({ digest: raw.artifact.digest, bytes: raw.artifact.bytes });
    requireNative(Buffer.from(JSON.stringify({ protocol: NATIVE_SEED_IMPORT_PROTOCOL, artifact, budget })).equals(bytes));
    // Fresh named volume only; neither reuse stale partial content nor delete
    // anything which the current invocation did not create.
    requireNative((await readdir(root)).length === 0);
    async function* content() {
        const magic = await reader.read(PNPM_NATIVE_STORE_MAGIC.length);
        requireNative(magic.equals(Buffer.from(PNPM_NATIVE_STORE_MAGIC))); yield magic;
        let remaining = artifact.bytes - magic.length;
        while (remaining > 0) {
            signal.throwIfAborted();
            const part = await reader.read(Math.min(64 * 1024, remaining)); remaining -= part.length; yield part;
        }
        requireNative(await reader.end());
    }
    const imported = await writeNativeSeedBundle(root, content(), { budget, signal, expected: artifact, mode: 0o444 });
    // The writer verified exact stored bytes and final file identity via
    // independent readback. The launcher must still prove exit+removal.
    if (signal.aborted) { await discardNativeSeedBundle(imported); signal.throwIfAborted(); }
    return Object.freeze({ protocol: NATIVE_SEED_IMPORT_PROTOCOL, artifact: imported });
}
