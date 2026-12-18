import { constants } from 'node:fs';
import { lstat, mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32, inflateSync } from 'node:zlib';
import { DOT_PREVIEW_PNG_MAX_BASE64_LENGTH, DOT_PREVIEW_PNG_MAX_BYTES, VISUAL_PREVIEW_DIRECTORY, type DotPreviewImage } from '@propr/shared';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_MAX_DIMENSION = 1920;
const PNG_MAX_PIXELS = 1920 * 1080;
const PNG_MAX_CHUNKS = 128;
const UNSUPPORTED_PNG_CHUNKS = new Set(['acTL', 'fcTL', 'fdAT', 'tRNS']);

function invalid(): never {
    throw new TypeError('Invalid Dot preview PNG; use a bounded, static RGB or RGBA screenshot.');
}

function rowByteWidth(header: Buffer): number {
    if (header.length !== 13) invalid();
    const width = header.readUInt32BE();
    const height = header.readUInt32BE(4);
    if (!width || !height || width > PNG_MAX_DIMENSION || height > PNG_MAX_DIMENSION || width * height > PNG_MAX_PIXELS ||
        header[8] !== 8 || ![2, 6].includes(header[9]) || header[10] !== 0 || header[11] !== 0 || header[12] !== 0) invalid();
    return width * (header[9] === 6 ? 4 : 3) + 1;
}

function checkRaster(header: Buffer, blocks: Buffer[]): void {
    const stride = rowByteWidth(header);
    const expected = header.readUInt32BE(4) * stride;
    const compressed = Buffer.concat(blocks);
    // Exact decoded size prevents decompression bombs and guards invalid scanlines.
    const decoded = inflateSync(compressed, { maxOutputLength: expected, info: true }) as unknown as {
        buffer: Buffer; engine: { bytesWritten: number };
    };
    if (decoded.buffer.length !== expected || decoded.engine.bytesWritten !== compressed.length) invalid();
    for (let offset = 0; offset < expected; offset += stride) {
        if (decoded.buffer[offset] > 4) invalid();
    }
}

function sanitizePng(value: Buffer): Buffer {
    if (!value.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) invalid();
    const keep: Buffer[] = [PNG_SIGNATURE];
    const blocks: Buffer[] = [];
    let header: Buffer | undefined;
    let pastData = false;
    let offset = PNG_SIGNATURE.length;
    for (let count = 0; count < PNG_MAX_CHUNKS && value.length - offset >= 12; count++) {
        const length = value.readUInt32BE(offset);
        const end = offset + 12 + length;
        if (end > value.length) invalid();
        const type = value.toString('latin1', offset + 4, offset + 8);
        if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) || UNSUPPORTED_PNG_CHUNKS.has(type) ||
            crc32(value.subarray(offset + 4, end - 4)) !== value.readUInt32BE(end - 4)) invalid();
        const data = value.subarray(offset + 8, end - 4);
        const chunk = value.subarray(offset, end);
        if (!header) {
            if (type !== 'IHDR') invalid();
            rowByteWidth(data);
            header = data;
            keep.push(chunk);
        } else if (type === 'IDAT') {
            if (pastData) invalid();
            blocks.push(data);
            keep.push(chunk);
        } else if (type === 'IEND') {
            if (data.length || end !== value.length || !blocks.length) invalid();
            checkRaster(header, blocks);
            return Buffer.concat([...keep, chunk]);
        } else {
            // Do not store or publish ancillary chunks (including EXIF, ICC, or text).
            // Unknown critical chunks and palette-based images are outside this first slice.
            if (type[0] !== type[0].toLowerCase()) invalid();
            if (blocks.length) pastData = true;
        }
        offset = end;
    }
    return invalid();
}

export function sanitizeDotPreviewPng(value: unknown): DotPreviewImage {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1 || !Object.hasOwn(value, 'pngBase64')) invalid();
    const encoded = (value as DotPreviewImage).pngBase64;
    if (typeof encoded !== 'string' || encoded.length > DOT_PREVIEW_PNG_MAX_BASE64_LENGTH ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) invalid();
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length > DOT_PREVIEW_PNG_MAX_BYTES || bytes.toString('base64') !== encoded) invalid();
    try { return { pngBase64: sanitizePng(bytes).toString('base64') }; }
    catch { return invalid(); }
}

async function ensureLocalDirectory(path: string): Promise<void> {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    // Never use a repository-supplied symlink, including one at .propr itself.
    if (!(await lstat(path)).isDirectory()) throw new Error('Dot preview directory is not an ordinary directory.');
}

/** After a successful patch, make only the fixed transient output available to the standard collector. */
export async function stageDotPreviewPng(worktreePath: string, preview: DotPreviewImage): Promise<void> {
    const image = sanitizeDotPreviewPng(preview);
    // Dot does not share the server worktree; both directories are inside its exclusive checkout.
    let directory = worktreePath;
    for (const part of VISUAL_PREVIEW_DIRECTORY.split('/')) {
        directory = join(directory, part);
        await ensureLocalDirectory(directory);
    }
    const filename = join(directory, 'dot-worker.png');
    const handle = await open(filename, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
        try { await handle.writeFile(Buffer.from(image.pngBase64, 'base64')); }
        finally { await handle.close(); }
    } catch (error) {
        await rm(filename, { force: true });
        throw error;
    }
}
