import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

export function worktreeRevision(cwd: string): string {
    return git(cwd, ['rev-parse', '--verify', 'HEAD']).trim();
}

function git(cwd: string, args: string[], input?: string): string {
    const env = { ...process.env };
    // Do not honor a caller's repo/index overrides; ProPR supplied the isolated cwd.
    for (const key of Object.keys(env)) {
        if (/^GIT_/.test(key)) delete env[key];
    }
    return execFileSync('git', ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
        cwd, env, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 15_000, maxBuffer: 1024 * 1024,
    });
}

export function assertCleanDotWorktree(cwd: string): void {
    if (git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])) {
        throw new Error('Dot requires a clean ProPR worktree; use a local agent to resolve an in-progress merge.');
    }
}

function patchPaths(cwd: string, patch: string): string[] {
    const parsed = git(cwd, ['apply', '--numstat', '-z', '-'], patch);
    const entries = parsed.split('\0');
    entries.pop();
    const seen = new Set<string>();
    for (const entry of entries) {
        const match = /^\d+\t\d+\t([^\r\n\t]+)$/.exec(entry);
        if (!match) throw new Error('Dot returned a patch with unsupported file changes.');
        const name = match[1];
        const segments = name.split('/');
        if (segments.some(part => !part || part === '.' || part === '..' || /[\\:]/.test(part) || [...part].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) ||
            segments.some(part => part.toLowerCase() === '.git' || /^\.env(?:$|\.(?!example$))/i.test(part)) ||
            /^\.github\/(?:workflows|actions)(?:\/|$)/i.test(name) || /^\.(?:gitmodules$|propr(?:\/|$))/i.test(name)) {
            throw new Error('Dot returned a patch outside the permitted worktree paths.');
        }
        let current = cwd;
        for (const part of segments) {
            current = join(current, part);
            if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
                throw new Error('Dot patches cannot traverse symbolic links.');
            }
        }
        seen.add(name);
    }
    if (!seen.size || seen.size > 200) throw new Error('Dot returned an empty or oversized file list.');
    return [...seen];
}

export function applyDotWorktreePatch(cwd: string, sha: string, patch: string): string[] {
    if (!patch || Buffer.byteLength(patch) > 160 * 1024 || patch.includes('\0')) {
        throw new Error('Dot returned an empty or oversized patch.');
    }
    if (worktreeRevision(cwd) !== sha) throw new Error('The ProPR worktree changed while Dot was working.');
    assertCleanDotWorktree(cwd);
    try {
        const summary = git(cwd, ['apply', '--summary', '-'], patch);
        if (summary.split('\n').some(line => line && !/^ (?:create|delete) mode 100(?:644|755) /.test(line))) {
            throw new Error('Dot returned a patch with unsupported metadata.');
        }
        const paths = patchPaths(cwd, patch);
        git(cwd, ['apply', '--check', '--whitespace=nowarn', '-'], patch);
        git(cwd, ['apply', '--whitespace=nowarn', '-'], patch);
        return paths;
    } catch {
        // Git errors may echo a returned hunk or private file name.
        throw new Error('Dot returned a patch ProPR could not safely apply.');
    }
}
