import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, realpath, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { storageControlRoot } from '../../storage/lifecycle.js';
import { inspectDotGitCheckout } from './dotCheckoutArchive.js';

const MANIFEST_BYTES = 2_048;
const MAX_MANIFEST_AGE_MS = 60 * 60 * 1000;
const ASSIGNMENT = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const REPOSITORY = /^[a-z0-9-]+\/(?!\.{1,2}$)[a-z0-9_.-]+$/;
const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

export interface DotCheckoutPin { id: string; repository: string; baseSha: string; expiresAt: number }
interface Manifest extends DotCheckoutPin { worktree: string }

function validPin(value: DotCheckoutPin): boolean {
    return ASSIGNMENT.test(value.id) && REPOSITORY.test(value.repository) && SHA.test(value.baseSha) &&
        Number.isSafeInteger(value.expiresAt);
}

function childPath(root: string, value: string): string {
    const child = resolve(root, value);
    const rel = relative(root, child);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new Error('Dot checkout is outside the managed root.');
    }
    return child;
}

/** Private metadata shared by the ProPR task worker and API, never MCP output. */
export class DotCheckoutStore {
    constructor(private readonly root = join(storageControlRoot(), 'dot-checkouts'),
        private readonly worktrees = process.env.GIT_WORKTREES_BASE_PATH || '/tmp/git-processor/worktrees',
        private readonly clones = process.env.GIT_CLONES_BASE_PATH || '/tmp/git-processor/clones') {}

    async publish(pin: DotCheckoutPin, worktree: string, signal: AbortSignal): Promise<boolean> {
        const now = Date.now();
        if (!validPin(pin) || pin.expiresAt <= now || pin.expiresAt > now + MAX_MANIFEST_AGE_MS) return false;
        const exact = await this.resolveWorktree(pin, worktree, signal);
        const dir = await this.privateRoot();
        if (!await this.prune(dir, now)) return false;
        // The entire manifest is prepared before enqueue. 'wx' prevents replacement.
        const content = JSON.stringify({ ...pin, worktree: exact } satisfies Manifest);
        if (Buffer.byteLength(content) > MANIFEST_BYTES) return false;
        await writeFile(join(dir, `${pin.id}.json`), content, { flag: 'wx', mode: 0o600 });
        return true;
    }

    async worktree(pin: DotCheckoutPin, signal: AbortSignal): Promise<string | null> {
        if (!validPin(pin) || pin.expiresAt <= Date.now()) return null;
        const dir = await this.privateRoot(false);
        const manifest = await open(join(dir, `${pin.id}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const stat = await manifest.stat();
            if (!stat.isFile() || stat.size > MANIFEST_BYTES || (stat.mode & 0o077)) return null;
            const data = JSON.parse(await manifest.readFile('utf8')) as Manifest;
            if (data.id !== pin.id || data.baseSha !== pin.baseSha || data.repository !== pin.repository ||
                data.expiresAt !== pin.expiresAt || typeof data.worktree !== 'string') return null;
            return await this.resolveWorktree(pin, data.worktree, signal);
        } finally { await manifest.close(); }
    }

    async remove(id: string): Promise<void> {
        if (!ASSIGNMENT.test(id)) return;
        try { await unlink(join(await this.privateRoot(false), `${id}.json`)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }

    private async resolveWorktree(pin: DotCheckoutPin, worktree: string, signal: AbortSignal): Promise<string> {
        const root = await realpath(this.worktrees);
        const candidate = await realpath(worktree);
        childPath(root, candidate);
        const rel = relative(root, candidate).split(sep);
        if (rel.length !== 3 || `${rel[0]}/${rel[1]}`.toLowerCase() !== pin.repository) {
            throw new Error('Dot checkout is not the assigned repository.');
        }
        const { sha, common } = await inspectDotGitCheckout(candidate, signal);
        const clones = await realpath(this.clones);
        const clone = await realpath(common);
        childPath(clones, clone);
        const coords = relative(clones, clone).split(sep);
        if (coords.length !== 3 || coords[2] !== '.git' || `${coords[0]}/${coords[1]}`.toLowerCase() !== pin.repository || sha !== pin.baseSha) {
            throw new Error('Dot checkout is not the pinned assignment.');
        }
        return candidate;
    }

    private async privateRoot(create = true): Promise<string> {
        if (create) await mkdir(this.root, { recursive: true, mode: 0o700 });
        const existing = await lstat(this.root);
        if (!existing.isDirectory() || (existing.mode & 0o077)) throw new Error('Dot checkout metadata storage is not private.');
        // Allow a trusted configured data mount, but not a symbolic child dir.
        return await realpath(this.root);
    }

    private async prune(dir: string, now: number): Promise<boolean> {
        let active = 0;
        for await (const entry of await opendir(dir)) {
            if (!entry.isFile() || !ASSIGNMENT.test(entry.name.slice(0, -5)) || !entry.name.endsWith('.json')) continue;
            const file = join(dir, entry.name);
            const stat = await lstat(file).catch(() => undefined);
            if (!stat) continue;
            // Trust no file contents to decide whether it can be removed. IDs are never reused.
            if (stat.mtimeMs + MAX_MANIFEST_AGE_MS < now) await unlink(file).catch(() => undefined);
            else if (++active >= 128) return false;
        }
        return true;
    }
}
