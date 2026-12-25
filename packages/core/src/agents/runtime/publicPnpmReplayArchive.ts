/**
 * Bounded, non-extracting inspection of one SHA-512-verified npm tarball.
 * Strict USTAR subset only: regular files/directories under package/, no
 * PAX/GNU sparse/long-name extensions, links, special files or unsafe paths.
 * The pinned package manager must still run in a bounded networkless helper;
 * this preflight is not a native store or extraction authorization.
 */
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { isPair, isScalar, parseDocument, visit } from 'yaml';
import type { PublicPnpmSeedPackage } from './publicPnpmSeedPlan.js';

const TAR_BLOCK = 512;
const MAX_COMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_PNPM_PACKAGE_INFLATED_BYTES = 64 * 1024 * 1024;
export const MAX_PNPM_PACKAGE_ENTRIES = 10_000;
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_PATH_COMPONENTS = 32;
export const MAX_PNPM_PACKAGE_PATHS = 50_000;

class ReplayArchiveError extends Error {
    constructor() { super('Unsupported or oversized pnpm replay archive'); }
}
function requireArchive(condition: unknown): asserts condition {
    if (!condition) throw new ReplayArchiveError();
}

export interface PublicPnpmArchiveInspection {
    inflatedBytes: number;
    fileBytes: number;
    entries: number;
    files: number;
    paths: number; // includes every implicit parent directory
    requiresBuild: boolean; // exact pinned pnpm 10.12.1 manifest/member predicate
}
interface ArchiveLimits { maxInflatedBytes: number; maxEntries: number; maxPaths: number;
    inspectFile?: (relativePath: string, mode: number, size: number, integrity: string) => void }

function field(buffer: Buffer): string {
    const end = buffer.indexOf(0);
    if (end >= 0) requireArchive(buffer.subarray(end).every(byte => byte === 0));
    // USTAR fields are literal byte strings, not BOM-marked text documents.
    // Preserve a leading BOM rather than silently aliasing a different path,
    // and decline BOM-containing fields instead of passing ambiguous names.
    const literal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(end < 0 ? buffer : buffer.subarray(0, end));
    requireArchive(!literal.includes('\uFEFF'));
    return literal;
}

/** Only traditional unsigned, bounded octal fields; no GNU base-256 numeric forms. */
function octal(buffer: Buffer): number {
    let start = 0, end = buffer.length;
    while (start < end && buffer[start] === 32) start++;
    while (end > start && (buffer[end - 1] === 0 || buffer[end - 1] === 32)) end--;
    requireArchive(end > start && buffer.subarray(start, end).every(byte => byte >= 48 && byte <= 55));
    const value = Number.parseInt(buffer.subarray(start, end).toString('ascii'), 8);
    requireArchive(Number.isSafeInteger(value) && value >= 0);
    return value;
}

function safePath(header: Buffer, directory: boolean): string {
    const name = field(header.subarray(0, 100)), prefix = field(header.subarray(345, 500));
    let full = prefix ? `${prefix}/${name}` : name;
    if (directory && full.endsWith('/')) full = full.slice(0, -1);
    const parts = full.split('/');
    requireArchive(full.length > 0 && Buffer.byteLength(full) <= 255
        && parts.length <= MAX_PATH_COMPONENTS && parts[0] === 'package' && (directory || parts.length > 1)
        && parts.every(part => part && part !== '.' && part !== '..' && Buffer.byteLength(part) <= 255
            && [...part].every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127 && char !== '\\' && char !== ':')));
    return full;
}

interface ArchiveEntry { pathname: string; directory: boolean; size: number; mode: number }
function parseHeader(header: Buffer): ArchiveEntry {
    requireArchive(header.subarray(257, 263).equals(Buffer.from('ustar\0')) && header.subarray(263, 265).equals(Buffer.from('00')));
    let checksum = 0;
    for (let index = 0; index < TAR_BLOCK; index++) checksum += index >= 148 && index < 156 ? 32 : header[index];
    requireArchive(octal(header.subarray(148, 156)) === checksum);
    const type = header[156];
    requireArchive(type === 0 || type === 48 || type === 53);
    const mode = octal(header.subarray(100, 108));
    requireArchive(field(header.subarray(157, 257)) === '' && mode <= 0o777);
    // Regular files/directories cannot declare a device or private tar extension.
    for (const device of [header.subarray(329, 337), header.subarray(337, 345)]) {
        if (device.some(byte => byte !== 0 && byte !== 32)) requireArchive(octal(device) === 0);
    }
    requireArchive(header.subarray(500, 512).every(byte => byte === 0));
    // Reject malformed numeric encodings even for attributes not extracted.
    octal(header.subarray(108, 116)); octal(header.subarray(116, 124)); octal(header.subarray(136, 148));
    const size = octal(header.subarray(124, 136)), directory = type === 53;
    requireArchive(!directory || size === 0);
    return { pathname: safePath(header, directory), directory, size, mode };
}

type EntryKind = 'implicit' | 'directory' | 'file';
/** Refuse duplicates, directory/file collisions and alternate spelling of a
 * path component (including case/Unicode aliases), with bounded map growth. */
function registerPath(paths: Map<string, { spelling: string; kind: EntryKind }>, entry: ArchiveEntry, maxPaths: number): void {
    const components = entry.pathname.split('/');
    for (let size = 1; size <= components.length; size++) {
        const spelling = components.slice(0, size).join('/');
        const folded = spelling.normalize('NFC').toLowerCase();
        const existing = paths.get(folded);
        const leaf = size === components.length;
        if (existing) {
            requireArchive(existing.spelling === spelling && existing.kind !== 'file');
            if (leaf) requireArchive(existing.kind === 'implicit' && entry.directory);
        } else requireArchive(paths.size < maxPaths);
        if (!existing || leaf) paths.set(folded, { spelling, kind: leaf ? (entry.directory ? 'directory' : 'file') : 'implicit' });
    }
}

/** Package identity and the pinned worker's lifecycle-script predicate are
 * checked from strict JSON. Script text is never returned or executed. */
function verifyPackageManifest(bytes: Buffer, entry: PublicPnpmSeedPackage): boolean {
    requireArchive(bytes.length > 0 && bytes.length <= MAX_MANIFEST_BYTES);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parsed: unknown = JSON.parse(text);
    const document = parseDocument(text, { schema: 'json', uniqueKeys: true, strict: true });
    requireArchive(!document.errors.length && !document.warnings.length);
    let count = 0;
    visit(document, (_key, node, path) => {
        requireArchive(++count <= 20_000 && path.length <= 24);
        if (isPair(node)) requireArchive(isScalar(node.key) && typeof node.key.value === 'string'
            && !['__proto__', 'constructor', 'prototype', '<<'].includes(node.key.value));
    });
    const data = parsed as { name?: unknown; version?: unknown; scripts?: unknown } | null;
    requireArchive(!!data && data.name === entry.name && data.version === entry.version);
    // pnpm10.12.1 worker's pkgRequiresBuild uses truthiness of lifecycle
    // strings. Non-string script values or a non-object scripts field are
    // outside this strict supported subset; don't guess normalization.
    if (data.scripts === undefined || data.scripts === null) return false;
    requireArchive(typeof data.scripts === 'object' && !Array.isArray(data.scripts) && Object.getPrototypeOf(data.scripts) === Object.prototype);
    const scripts = data.scripts as Record<string, unknown>;
    requireArchive(Object.values(scripts).every(script => typeof script === 'string'));
    return ['preinstall', 'install', 'postinstall'].some(name => Object.hasOwn(scripts, name) && !!scripts[name]);
}

/** Inspect with an actual zlib maxOutputLength supplied *before* inflate.
 * Compressed frame is already capped and integrity-verified by the artifact
 * reader. At most one bounded decompressed buffer is alive at a time; no files
 * are extracted here. */
export function inspectPublicPnpmReplayTarball(compressed: Buffer, entry: PublicPnpmSeedPackage, limits: ArchiveLimits,
    signal: AbortSignal): PublicPnpmArchiveInspection {
    signal.throwIfAborted();
    requireArchive(compressed.length > 0 && compressed.length <= MAX_COMPRESSED_BYTES
        && Number.isSafeInteger(limits.maxInflatedBytes) && limits.maxInflatedBytes >= 1024 && limits.maxInflatedBytes <= MAX_PNPM_PACKAGE_INFLATED_BYTES
        && Number.isSafeInteger(limits.maxEntries) && limits.maxEntries > 0 && limits.maxEntries <= MAX_PNPM_PACKAGE_ENTRIES
        && Number.isSafeInteger(limits.maxPaths) && limits.maxPaths > 0 && limits.maxPaths <= MAX_PNPM_PACKAGE_PATHS);
    let archive: Buffer;
    try { archive = gunzipSync(compressed, { maxOutputLength: limits.maxInflatedBytes }); }
    catch { throw new ReplayArchiveError(); }
    signal.throwIfAborted();
    requireArchive(archive.length <= limits.maxInflatedBytes && archive.length % TAR_BLOCK === 0);
    return inspectUstar(archive, entry, limits, signal);
}

function inspectUstar(archive: Buffer, entry: PublicPnpmSeedPackage, limits: ArchiveLimits, signal: AbortSignal): PublicPnpmArchiveInspection {
    const paths = new Map<string, { spelling: string; kind: EntryKind }>();
    let offset = 0, entries = 0, files = 0, fileBytes = 0, foundManifest = false, ended = false, requiresBuild = false;
    while (offset + TAR_BLOCK <= archive.length) {
        signal.throwIfAborted();
        const header = archive.subarray(offset, offset + TAR_BLOCK);
        offset += TAR_BLOCK;
        if (header.every(byte => byte === 0)) {
            requireArchive(archive.length - offset >= TAR_BLOCK && archive.subarray(offset).every(byte => byte === 0));
            ended = true;
            break;
        }
        requireArchive(++entries <= limits.maxEntries);
        const current = parseHeader(header);
        registerPath(paths, current, limits.maxPaths);
        const paddingLength = Math.ceil(current.size / TAR_BLOCK) * TAR_BLOCK;
        requireArchive(paddingLength <= archive.length - offset);
        if (!current.directory) {
            files++;
            fileBytes += current.size;
            // Only indexed regular members count, not the directory alone.
            if (current.pathname === 'package/binding.gyp' || current.pathname.startsWith('package/.hooks/')) requiresBuild = true;
            if (limits.inspectFile) limits.inspectFile(current.pathname.slice('package/'.length), current.mode, current.size,
                `sha512-${createHash('sha512').update(archive.subarray(offset, offset + current.size)).digest('base64')}`);
            if (current.pathname === 'package/package.json') {
                requireArchive(!foundManifest);
                const manifestRequiresBuild = verifyPackageManifest(archive.subarray(offset, offset + current.size), entry);
                requiresBuild = requiresBuild || manifestRequiresBuild;
                foundManifest = true;
            }
        }
        requireArchive(archive.subarray(offset + current.size, offset + paddingLength).every(byte => byte === 0));
        offset += paddingLength;
    }
    requireArchive(ended && foundManifest && files > 0);
    signal.throwIfAborted();
    return { inflatedBytes: archive.length, fileBytes, entries, files, paths: paths.size, requiresBuild };
}
