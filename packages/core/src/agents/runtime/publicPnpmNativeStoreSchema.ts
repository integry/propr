/** Exact pinned pnpm v10 store schema. Both the native helper and independent
 * controller receiver verify expected paths against raw tarball file identities.
 * Pure validation only; no source or volume authority. */
import { createHash } from 'node:crypto';
import { requireNative } from './publicPnpmNativeFraming.js';
import type { ReplayFileIdentity } from './publicPnpmNativeInput.js';
import type { PublicPnpmSeedPlan } from './publicPnpmSeedPlan.js';
export const MAX_NATIVE_INDEX_BYTES = 8 * 1024 * 1024;
export const MAX_NATIVE_STORE_FILES = 102_000;
export interface NativeStoreFile { readonly path: string; readonly bytes: number; readonly sha256: string; readonly mode: number }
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
interface ExpectedIndex { name: string; version: string; requiresBuild: boolean; files: ReadonlyMap<string, ReplayFileIdentity> }
interface ExpectedPackageMembers { readonly requiresBuild: boolean; readonly files: readonly Readonly<{ path: string; identity: ReplayFileIdentity }>[] }
function validIndexMode(mode: unknown, archiveMode: number): boolean {
    return typeof mode === 'number' && Number.isSafeInteger(mode) && mode >= 0 && mode <= 0o177777
        && !(mode & 0o7000) && ((mode & 0o170000) === 0 || (mode & 0o170000) === 0o100000) && (mode & 0o777) === archiveMode;
}
// Pinned fresh native store uses Date.now() when writing each CAFS file.
// Local helper and independent receiver each allow at most 180s. Tolerate
// one second wall-clock adjustment (same local daemon/host) but refuse
// stale, fractional or implausibly future timestamps.
const CHECKED_AT_CLOCK_SKEW_MS = 1_000;
const CHECKED_AT_MAX_AGE_MS = 2 * 180_000 + CHECKED_AT_CLOCK_SKEW_MS;
function validCheckedAt(value: unknown, now: number): boolean {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
        && value >= now - CHECKED_AT_MAX_AGE_MS && value <= now + CHECKED_AT_CLOCK_SKEW_MS;
}
function validateIndex(data: Buffer, index: ExpectedIndex): void {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    const value = plain(JSON.parse(text), ['name', 'version', 'requiresBuild', 'files']);
    const canonical = JSON.stringify(value);
    requireNative(text === canonical || text === `${canonical}\n`); // no duplicate keys or ambiguous serialization
    requireNative(value.name === index.name && value.version === index.version && value.requiresBuild === index.requiresBuild);
    const files = plain(value.files);
    requireNative(Object.keys(files).length === index.files.size);
    const now = Date.now();
    for (const [key, file] of index.files) {
        requireNative(Object.hasOwn(files, key));
        const stored = plain(files[key], ['checkedAt', 'integrity', 'mode', 'size']);
        requireNative(stored.integrity === file.integrity && stored.size === file.bytes && validIndexMode(stored.mode, file.archiveMode)
            && validCheckedAt(stored.checkedAt, now));
    }
}


export class NativeStoreFrameVerifier {
    private readonly indexes = new Map<string, ExpectedIndex>();
    private readonly contents = new Map<string, ReplayFileIdentity>();
    private seen = 0;
    constructor(plan: PublicPnpmSeedPlan, packageMembers: readonly ExpectedPackageMembers[]) {
        requireNative(packageMembers.length === plan.packages.length);
        for (const [i, entry] of plan.packages.entries()) {
            const expected = packageMembers[i];
            const files = new Map(expected.files.map(file => [file.path, file.identity]));
            requireNative(files.size === expected.files.length && files.size > 0 && typeof expected.requiresBuild === 'boolean');
            const key = indexPath(entry.name, entry.version, entry.integrity);
            requireNative(!this.indexes.has(key));
            this.indexes.set(key, { name: entry.name, version: entry.version, requiresBuild: expected.requiresBuild, files });
            for (const file of files.values()) {
                const filename = contentPath(file), existing = this.contents.get(filename);
                requireNative(!existing || existing.bytes === file.bytes);
                this.contents.set(filename, file);
            }
        }
        requireNative(this.indexes.size + this.contents.size <= MAX_NATIVE_STORE_FILES);
    }
    limitFor(name: string): number {
        const expected = this.contents.get(name), index = this.indexes.get(name);
        requireNative(expected || index);
        return expected?.bytes ?? MAX_NATIVE_INDEX_BYTES;
    }
    verify(name: string, mode: number, data: Buffer): NativeStoreFile {
        const expected = this.contents.get(name), index = this.indexes.get(name);
        requireNative((expected || index) && Number.isSafeInteger(mode) && mode >= 0 && mode <= 0o777 && !(mode & 0o022) && (mode & 0o400));
        if (expected) {
            requireNative(data.length === expected.bytes && !!(mode & 0o111) === expected.executable
                && `sha512-${createHash('sha512').update(data).digest('base64')}` === expected.integrity);
            this.contents.delete(name);
        } else if (index) {
            requireNative(!(mode & 0o111) && data.length <= MAX_NATIVE_INDEX_BYTES);
            validateIndex(data, index);
            this.indexes.delete(name);
        }
        requireNative(++this.seen <= MAX_NATIVE_STORE_FILES);
        return Object.freeze({ path: name, bytes: data.length, mode, sha256: createHash('sha256').update(data).digest('hex') });
    }
    complete(): boolean { return this.seen > 0 && this.contents.size === 0 && this.indexes.size === 0; }
}
