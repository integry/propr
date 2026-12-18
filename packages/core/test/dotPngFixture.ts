import { crc32, deflateSync } from 'node:zlib';
import { Buffer } from 'node:buffer';

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function pngChunk(type: string, data: Buffer = Buffer.alloc(0)): Buffer {
    const bytes = Buffer.alloc(12 + data.length);
    bytes.writeUInt32BE(data.length);
    bytes.write(type, 4, 'ascii');
    data.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
}

export function dotPngFixture(options: {
    width?: number; marker?: string; raster?: Buffer; trailingCompressed?: boolean; extraChunk?: Buffer;
} = {}): Buffer {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(options.width ?? 1);
    header.writeUInt32BE(1, 4);
    header[8] = 8;
    header[9] = 2;
    const idat = deflateSync(options.raster ?? Buffer.from([0, 3, 5, 8]));
    const compressed = options.trailingCompressed ? Buffer.concat([idat, Buffer.from('bad')]) : idat;
    return Buffer.concat([
        signature, pngChunk('IHDR', header),
        ...(options.marker ? [pngChunk('tEXt', Buffer.from(options.marker))] : []),
        ...(options.extraChunk ? [options.extraChunk] : []),
        pngChunk('IDAT', compressed), pngChunk('IEND'),
    ]);
}
