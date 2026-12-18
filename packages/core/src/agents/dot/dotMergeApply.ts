import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, openSync, readSync, realpathSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { DotMergeCarrier } from './dotMergeSnapshot.js';
import { validateDotMergeResolutions } from './dotMergeSnapshot.js';

function refused(): never {
    throw new Error('ProPR could not safely apply the Dot conflict resolutions.');
}

function openExistingFile(root: string, path: string, baseline: string): number {
    const target = join(root, path);
    if (realpathSync(target) !== target) refused();
    const fd = openSync(target, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const info = fstatSync(fd);
        const entry = lstatSync(target);
        const bytes = Buffer.byteLength(baseline);
        if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o111) !== 0 || info.size !== bytes ||
            info.dev !== entry.dev || info.ino !== entry.ino) refused();
        const observed = Buffer.alloc(bytes + 1);
        if (readSync(fd, observed, 0, observed.length, 0) !== bytes || !Buffer.from(baseline).equals(observed.subarray(0, bytes))) refused();
        return fd;
    } catch (error) {
        closeSync(fd);
        throw error;
    }
}

/** ProPR-owned writes only. A refusal throws into performConflictResolution's rollback, before commit or push. */
export function applyDotMergeResolutions(worktreePath: string, carrier: DotMergeCarrier, response: unknown): string[] {
    const opened: { fd: number; contents: Buffer }[] = [];
    try {
        const edits = validateDotMergeResolutions(worktreePath, carrier, response);
        const baseline = new Map(carrier.snapshot.files.map(file => [file.path, file.marked]));
        const root = realpathSync(worktreePath);
        // Preflight every exact existing regular file before mutating any of them.
        for (const edit of edits) {
            opened.push({ fd: openExistingFile(root, edit.path, baseline.get(edit.path)!), contents: Buffer.from(edit.text) });
        }
        // Reconfirm the same HEAD and clean temporary carrier after opening the handles.
        validateDotMergeResolutions(worktreePath, carrier, response);
        for (const { fd, contents } of opened) {
            // Write the exact new bytes then shrink away any remaining old suffix.
            writeFully(fd, contents);
            ftruncateSync(fd, contents.length);
        }
        return edits.map(edit => edit.path);
    } catch { return refused(); }
    finally { for (const { fd } of opened) closeSync(fd); }
}

function writeFully(fd: number, contents: Buffer) {
    // Use fixed offsets: the descriptor was read during preflight.
    let at = 0;
    while (at < contents.length) {
        const n = writeSync(fd, contents, at, contents.length - at, at);
        if (n <= 0) refused();
        at += n;
    }
}
