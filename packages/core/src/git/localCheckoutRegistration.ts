import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_REGISTRATION_BYTES = 4096;

interface FileIdentity { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }
function sameFile(a: FileIdentity, b: FileIdentity): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** Never follow the final pointer file or read before verifying the open file
 * is the same bounded regular file previously checked at the canonical path. */
async function readRegistrationFile(file: string): Promise<string | null> {
    const before = await fs.lstat(file, { bigint: true });
    if (!before.isFile() || before.size > BigInt(MAX_REGISTRATION_BYTES) || await fs.realpath(file) !== file) return null;
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const opened = await handle.stat({ bigint: true });
        if (!opened.isFile() || !sameFile(before, opened)) return null;
        const buffer = Buffer.alloc(MAX_REGISTRATION_BYTES + 1);
        let offset = 0;
        while (offset < buffer.length) {
            const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
        }
        if (offset > MAX_REGISTRATION_BYTES || BigInt(offset) !== before.size) return null;
        const after = await handle.stat({ bigint: true });
        const named = await fs.lstat(file, { bigint: true });
        if (!named.isFile() || !sameFile(before, after) || !sameFile(before, named) || await fs.realpath(file) !== file) return null;
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset));
    } finally { await handle.close(); }
}

function singlePointer(raw: string | null, prefix = ''): string | null {
    if (raw === null || !raw.startsWith(prefix)) return null;
    const value = raw.slice(prefix.length).replace(/\r?\n$/, '');
    return value.length > 0 && !/[\r\n\0]/.test(value) ? value : null;
}

async function exactDirectory(location: string): Promise<boolean> {
    if (!path.isAbsolute(location) || path.resolve(location) !== location) return false;
    const root = path.parse(location).root;
    let current = root;
    // Refuse aliased ancestors before accessing the next path component.
    for (const component of location.slice(root.length).split(path.sep).filter(Boolean)) {
        current = path.join(current, component);
        if (!(await fs.lstat(current)).isDirectory()) return false;
    }
    return await fs.realpath(location) === location;
}

/**
 * Inspect only the bounded administrative registration at the exact expected
 * clone. The .git pointer, registered admin backpointer and commondir must be
 * reciprocal. No Git discovery/config invocation can follow an unrelated or
 * oversized pointer from the checkout. This is structural registration
 * evidence for the diagnostic, not authorization for cleanup.
 */
export async function boundedLocalCheckoutRegistration(checkout: string, commonDir: string): Promise<{ gitDir: string; commonDir: string } | null> {
    try {
        const administrativeRoot = path.join(commonDir, 'worktrees');
        if (!await exactDirectory(checkout) || !await exactDirectory(commonDir) || !await exactDirectory(administrativeRoot)) return null;
        const marker = path.join(checkout, '.git');
        const pointer = singlePointer(await readRegistrationFile(marker), 'gitdir: ');
        if (!pointer || !path.isAbsolute(pointer) || path.resolve(pointer) !== pointer) return null;
        const gitDir = pointer;
        // Reject unrelated lexical coordinates BEFORE touching their filesystem.
        if (path.dirname(gitDir) !== administrativeRoot || !/^[A-Za-z0-9._-]+$/.test(path.basename(gitDir))
            || !await exactDirectory(gitDir)) return null;
        const backwards = singlePointer(await readRegistrationFile(path.join(gitDir, 'gitdir')));
        const common = singlePointer(await readRegistrationFile(path.join(gitDir, 'commondir')));
        // Git's ordinary absolute reciprocal pointers and exact ../.. common
        // directory are the supported forms. Normalizing a raw path through a
        // nonexistent directory (or an alias) would not establish reachability.
        if (backwards !== marker || common !== '../..' && common !== commonDir) return null;
        // A registered ordinary linked checkout has these administrative files;
        // the index may change during execution, so never read its contents or
        // include its inode in the storage identity.
        for (const name of ['HEAD', 'index']) {
            const file = path.join(gitDir, name);
            if (!(await fs.lstat(file)).isFile() || await fs.realpath(file) !== file) return null;
        }
        return { gitDir, commonDir };
    } catch { return null; }
}
