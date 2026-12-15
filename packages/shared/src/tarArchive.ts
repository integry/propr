/**
 * Minimal ustar reader and writer for container file transfer (`docker cp`
 * and the Docker archive API both speak tar). Byte arrays only, so it has no
 * Node dependency.
 */

const TAR_BLOCK = 512;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Largest file the runtime file API returns (a result bundle of a large change). */
export const DOCKER_CONTAINER_FILE_LIMIT_BYTES = 512 * 1024 * 1024;

export interface TarFileEntry {
    /** Path inside the archive, without a leading slash. */
    path: string;
    data: Uint8Array;
    /** Permission bits, e.g. `0o444`. */
    mode: number;
    uid?: number;
    gid?: number;
    /** Modification time in seconds since the epoch. */
    mtime?: number;
    /** A directory entry (no data) rather than a regular file. */
    directory?: boolean;
}

function tarString(header: Uint8Array, offset: number, length: number): string {
    const field = header.subarray(offset, offset + length);
    const end = field.indexOf(0);
    return decoder.decode(field.subarray(0, end < 0 ? field.length : end));
}

function tarSize(header: Uint8Array): number {
    // GNU base-256 encoding for sizes beyond the octal field.
    if (header[124] & 0x80) {
        let size = 0;
        for (let index = 125; index < 136; index++) size = size * 256 + header[index];
        return size;
    }
    const octal = tarString(header, 124, 12).trim();
    return octal ? parseInt(octal, 8) : 0;
}

export interface TarExtractedFile {
    path: string;
    data: Uint8Array;
    mode: number;
    uid: number;
    gid: number;
}

/** Every regular file in a tar archive, in archive order. PAX and GNU long names are honoured. */
export function extractTarFiles(archive: Uint8Array): TarExtractedFile[] {
    const files: TarExtractedFile[] = [];
    let offset = 0;
    let longName: string | undefined;
    while (offset + TAR_BLOCK <= archive.length) {
        const header = archive.subarray(offset, offset + TAR_BLOCK);
        if (header.every(byte => byte === 0)) break;
        const size = tarSize(header);
        if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid tar entry size');
        const type = String.fromCharCode(header[156] || 0x30);
        const start = offset + TAR_BLOCK;
        if (start + size > archive.length) throw new Error('Truncated tar archive');
        const body = archive.subarray(start, start + size);
        offset = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
        if (type === 'L') { longName = tarString(body, 0, body.length); continue; }
        if (type === 'x') {
            const path = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(decoder.decode(body))?.[1];
            if (path) longName = path;
            continue;
        }
        const prefix = tarString(header, 345, 155);
        const name = longName ?? (prefix ? `${prefix}/${tarString(header, 0, 100)}` : tarString(header, 0, 100));
        longName = undefined;
        if (type !== '0' && type !== '\0') continue;
        files.push({
            path: name,
            data: body.slice(),
            mode: parseInt(tarString(header, 100, 8).trim() || '0', 8),
            uid: parseInt(tarString(header, 108, 8).trim() || '0', 8),
            gid: parseInt(tarString(header, 116, 8).trim() || '0', 8),
        });
    }
    return files;
}

/**
 * The first regular file in a tar stream (`docker cp <container>:<file> -`
 * writes exactly one), or null when the archive holds none.
 */
export function extractSingleFileFromTar(archive: Uint8Array): Uint8Array | null {
    let offset = 0;
    while (offset + TAR_BLOCK <= archive.length) {
        const header = archive.subarray(offset, offset + TAR_BLOCK);
        if (header.every(byte => byte === 0)) return null;
        const size = tarSize(header);
        if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid tar entry size');
        const type = String.fromCharCode(header[156] || 0x30);
        const start = offset + TAR_BLOCK;
        if (start + size > archive.length) throw new Error('Truncated tar archive');
        if (type === '0' || type === '\0') return archive.slice(start, start + size);
        offset = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
    }
    return null;
}

function writeString(header: Uint8Array, offset: number, length: number, value: string): void {
    const bytes = encoder.encode(value);
    if (bytes.length > length) throw new Error(`Tar header field too long: ${value}`);
    header.set(bytes, offset);
}

function writeOctal(header: Uint8Array, offset: number, length: number, value: number): void {
    writeString(header, offset, length, value.toString(8).padStart(length - 1, '0'));
}

/** Splits a path into the ustar `prefix` and `name` fields. */
function splitTarPath(path: string): { prefix: string; name: string } {
    if (encoder.encode(path).length <= 100) return { prefix: '', name: path };
    for (let index = path.indexOf('/'); index > 0; index = path.indexOf('/', index + 1)) {
        const prefix = path.slice(0, index);
        const name = path.slice(index + 1);
        if (encoder.encode(prefix).length <= 155 && encoder.encode(name).length <= 100) return { prefix, name };
    }
    throw new Error(`Path too long for a tar archive: ${path}`);
}

function normalizeTarPath(path: string): string {
    const parts = path.split('/').filter(part => part && part !== '.');
    if (parts.length === 0 || parts.some(part => part === '..')) throw new Error(`Invalid archive path: ${path}`);
    return parts.join('/');
}

/**
 * A ustar archive of regular files (and, where asked, directories) with the
 * given modes and owners. An extractor creates missing parents itself, owned by
 * the extracting user; a directory entry sets a parent's owner and mode, and
 * also replaces those of a directory that already exists, so callers add one
 * only for a directory they own.
 */
export function createTarArchive(entries: readonly TarFileEntry[]): Uint8Array {
    const blocks: Uint8Array[] = [];
    let total = 0;
    for (const entry of entries) {
        const { prefix, name } = splitTarPath(normalizeTarPath(entry.path));
        const header = new Uint8Array(TAR_BLOCK);
        writeString(header, 0, 100, name);
        writeOctal(header, 100, 8, entry.mode & 0o7777);
        writeOctal(header, 108, 8, entry.uid ?? 0);
        writeOctal(header, 116, 8, entry.gid ?? 0);
        const size = entry.directory ? 0 : entry.data.length;
        writeOctal(header, 124, 12, size);
        writeOctal(header, 136, 12, Math.floor(entry.mtime ?? 0));
        header.fill(0x20, 148, 156);
        header[156] = entry.directory ? 0x35 : 0x30;
        writeString(header, 257, 6, 'ustar');
        writeString(header, 263, 2, '00');
        writeString(header, 265, 32, entry.uid ? '' : 'root');
        writeString(header, 297, 32, entry.gid ? '' : 'root');
        writeString(header, 345, 155, prefix);
        let checksum = 0;
        for (const byte of header) checksum += byte;
        writeString(header, 148, 8, `${checksum.toString(8).padStart(6, '0')}\0 `);
        const padded = new Uint8Array(Math.ceil(size / TAR_BLOCK) * TAR_BLOCK);
        if (!entry.directory) padded.set(entry.data);
        blocks.push(header, padded);
        total += header.length + padded.length;
    }
    const archive = new Uint8Array(total + 2 * TAR_BLOCK);
    let offset = 0;
    for (const block of blocks) { archive.set(block, offset); offset += block.length; }
    return archive;
}
