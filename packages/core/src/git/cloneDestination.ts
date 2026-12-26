import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import type { Stats } from 'node:fs';
import { assertRealDirectory } from '../storage/lifecycle.js';

const uncertain = () => new Error('Existing repository directory has uncertain ownership; retained for recovery');

export async function assertCloneDestinationAbsent(directory: string): Promise<void> {
    try { await fs.lstat(directory); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
    }
    throw uncertain();
}

function sameDirectory(expected: Stats, current: Stats): boolean {
    return current.isDirectory() && expected.dev === current.dev && expected.ino === current.ino;
}

/** Atomically reserve a new destination. Never reuse an arbitrary empty directory. */
export async function reserveCloneDestination(directory: string): Promise<() => Promise<void>> {
    const parent = path.dirname(directory);
    await assertRealDirectory(parent);
    const parentIdentity = await fs.lstat(parent);
    try { await fs.mkdir(directory); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw uncertain();
        throw error;
    }
    const created = await fs.lstat(directory);
    if (!created.isDirectory() || !sameDirectory(parentIdentity, await fs.lstat(parent))) throw uncertain();

    return async () => {
        // Only a failed clone command gets this cleanup. The caller holds the
        // shared repository-storage use claim, excluding managed removals.
        // Without an owner-only writable parent, another UID could replace the
        // name between verification and rmdir; conservatively retain it. Manual
        // writes by the same trusted UID are outside this coordination contract.
        if (process.platform !== 'linux' || parentIdentity.uid !== process.geteuid?.() || (parentIdentity.mode & 0o022)) return;
        try {
            await assertRealDirectory(parent);
            const handle = await fs.open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
            try {
                const pinned = await handle.stat();
                if (!sameDirectory(parentIdentity, pinned) || pinned.uid !== parentIdentity.uid || (pinned.mode & 0o022)) return;
                const target = path.join(`/proc/self/fd/${handle.fd}`, path.basename(directory));
                if (!sameDirectory(created, await fs.lstat(target))) return;
                await fs.rmdir(target);
            } finally { await handle.close(); }
        } catch { /* Missing, replaced, nonempty or inaccessible: leave it alone. */ }
    };
}
