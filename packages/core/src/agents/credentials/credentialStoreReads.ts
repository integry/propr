import fs from 'node:fs';
import path from 'node:path';

export class CredentialBrokerError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'CredentialBrokerError';
    }
}

const READ_CHUNK_BYTES = 64 * 1024;

function assertRelative(relative: string): void {
    if (!relative || path.posix.isAbsolute(relative) || relative.split('/').some(part => !part || part === '.' || part === '..')) {
        throw new CredentialBrokerError(`Invalid credential path: ${relative}`);
    }
}

/** `root` resolved, with a trailing separator, for containment checks. */
function containmentPrefix(root: string): string {
    const resolved = path.resolve(root);
    return resolved.endsWith(path.sep) ? resolved : resolved + path.sep;
}

/**
 * `lstat` of `root/relative` refusing symlinked components below the root,
 * so a link planted in the store cannot redirect a read or a write-back.
 */
export function lstatInside(root: string, relative: string): fs.Stats | 'symlink' | undefined {
    assertRelative(relative);
    const prefix = containmentPrefix(root);
    const parts = relative.split('/');
    for (let index = 0; index < parts.length; index++) {
        // Resolved and checked against the root before every filesystem call,
        // on top of `assertRelative`, so no component can step outside it.
        const current = path.resolve(prefix, parts.slice(0, index + 1).join('/'));
        if (!current.startsWith(prefix)) throw new CredentialBrokerError(`Invalid credential path: ${relative}`);
        let stat: fs.Stats;
        try { stat = fs.lstatSync(current); } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
            throw error;
        }
        if (stat.isSymbolicLink()) return 'symlink';
        if (index < parts.length - 1 && !stat.isDirectory()) return undefined;
        if (index === parts.length - 1) return stat;
    }
    return undefined;
}

export interface BoundedFileRead {
    content: Buffer;
    /** `fstat` of the descriptor that was read. */
    stat: fs.Stats;
}

/**
 * Read the regular file `root/relative` without allocating more than
 * `maxBytes` (plus one read chunk): the size is checked before reading and
 * the read stops past the limit, so a file that grows meanwhile is still
 * refused. Returns `undefined` when the path is missing, a symlink (in any
 * component) or not a regular file, and `'oversized'` past the limit.
 */
export function readRegularFileInside(root: string, relative: string, maxBytes: number): BoundedFileRead | 'oversized' | undefined {
    const linkStat = lstatInside(root, relative);
    if (!linkStat || linkStat === 'symlink' || !linkStat.isFile()) return undefined;
    if (linkStat.size > maxBytes) return 'oversized';
    const prefix = containmentPrefix(root);
    const target = path.resolve(prefix, relative);
    if (!target.startsWith(prefix)) throw new CredentialBrokerError(`Invalid credential path: ${relative}`);
    let fd: number;
    try {
        // O_NONBLOCK: a FIFO swapped in after the lstat must not block the open.
        fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') return undefined;
        throw error;
    }
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) return undefined;
        if (stat.size > maxBytes) return 'oversized';
        const chunks: Buffer[] = [];
        let total = 0;
        for (;;) {
            const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, maxBytes + 1 - total));
            const read = fs.readSync(fd, chunk, 0, chunk.length, null);
            if (read === 0) break;
            total += read;
            if (total > maxBytes) return 'oversized';
            chunks.push(read === chunk.length ? chunk : chunk.subarray(0, read));
        }
        return { content: Buffer.concat(chunks, total), stat };
    } finally {
        fs.closeSync(fd);
    }
}
