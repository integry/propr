/** Digest-only, bounded manifest context. The normal review and worktree diffs
 * remain unchanged; no expanded patch or manifest value is retained. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { ReviewDigestChange, ReviewDependencyScan } from './reviewDigest.js';
import { manifestDependencyAdditions, reviewManifestKind, type ReviewManifestKind } from './reviewManifestDependencies.js';

const execGit = promisify(execFile);
const DEFAULT_LIMITS = { maxManifests: 32, maxFileBytes: 256 * 1024, maxTotalBytes: 2 * 1024 * 1024, timeoutMs: 10_000, requestTimeoutMs: 2_000 };
// More context lines than can possibly fit in the bounded output, including
// blank lines. If this succeeds with one hunk starting at line 1, the entire
// old and new documents are present, rather than a guessed section heading.
const FULL_CONTEXT = '--unified=1000000';
const unavailable = (): ReviewDependencyScan => ({ names: [], incomplete: true });

export interface ReviewDigestSource { worktreePath: string; comparisonRef?: string; commitHash?: string }

type ContextLimits = typeof DEFAULT_LIMITS;
class ContextBudget {
    private remaining: number;
    private readonly deadline: number;
    constructor(private readonly cwd: string, private readonly limits: ContextLimits) {
        this.remaining = limits.maxTotalBytes;
        this.deadline = performance.now() + limits.timeoutMs;
    }
    async git(args: string[]): Promise<string> {
        const maxBuffer = Math.min(this.remaining, this.limits.maxFileBytes);
        const timeout = Math.min(this.deadline - performance.now(), this.limits.requestTimeoutMs);
        if (maxBuffer <= 0 || timeout <= 0) throw new Error('Dependency context budget exhausted');
        try {
            const { stdout } = await execGit('git', ['--no-optional-locks', '--literal-pathspecs', ...args], {
                cwd: this.cwd, encoding: 'utf8', maxBuffer, timeout,
                env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' },
            });
            this.remaining -= Buffer.byteLength(stdout);
            return stdout;
        } catch {
            // A failed bounded command may have consumed its entire allocation.
            this.remaining -= maxBuffer;
            throw new Error('Dependency context unavailable');
        }
    }
    private fits(size: number): boolean {
        return Number.isSafeInteger(size) && size >= 0 && size <= this.limits.maxFileBytes && size <= this.remaining;
    }
    async blobFits(oid: string): Promise<boolean> {
        // An added file has an all-zero object ID for its missing old side.
        if (/^0+$/.test(oid)) return true;
        const size = (await this.git(['cat-file', '-s', oid])).trim();
        return /^\d+$/.test(size) && this.fits(Number(size));
    }
    async worktreeFileFits(relative: string): Promise<boolean> {
        const root = await realpath(this.cwd);
        const file = path.resolve(root, relative);
        const inside = (candidate: string) => {
            const rel = path.relative(root, candidate);
            return Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
        };
        if (!inside(file) || await realpath(file) !== file) return false;
        // Only a regular file at this exact worktree path is eligible.
        const stat = await lstat(file);
        return stat.isFile() && this.fits(stat.size);
    }
}

const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
async function pinnedCommit(ref: string | undefined, budget: ContextBudget): Promise<string> {
    if (!ref) throw new Error('Missing dependency comparison');
    if (FULL_COMMIT.test(ref)) return ref;
    const resolved = (await budget.git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim();
    if (!FULL_COMMIT.test(resolved)) throw new Error('Dependency comparison unavailable');
    return resolved;
}

function patchHeader(diff: string): string { return diff.split(/^@@ /m, 1)[0]; }
function patchIndex(diff: string): RegExpExecArray | null {
    const ids = /^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: [0-7]+)?$/mi.exec(patchHeader(diff));
    // Both patches are requested with --full-index. Never treat a shortened
    // prefix as the identity of a possibly later working-tree document.
    return ids && FULL_COMMIT.test(ids[1]) && FULL_COMMIT.test(ids[2]) ? ids : null;
}
function samePatchIndex(expected: string, actual: string): boolean {
    const before = patchIndex(expected); const after = patchIndex(actual);
    return Boolean(before && after && before[1] === after[1] && before[2] === after[2]);
}

function regularPatch(diff: string): boolean {
    const header = patchHeader(diff);
    const modes = [...header.matchAll(/^(?:old mode|new mode|new file mode|deleted file mode) ([0-7]{6})$/gm)].map(match => match[1]);
    const indexMode = /^index [0-9a-f]+\.\.[0-9a-f]+ ([0-7]{6})$/mi.exec(header)?.[1];
    if (indexMode) modes.push(indexMode);
    return modes.length > 0 && modes.every(mode => mode === '100644' || mode === '100755');
}

function renamePaths(change: ReviewDigestChange, kind: ReviewManifestKind): string[] | null {
    if (change.status !== 'renamed') return [change.path];
    const header = patchHeader(change.diff ?? '');
    const from = /^rename from (.+)$/m.exec(header)?.[1];
    const to = /^rename to (.+)$/m.exec(header)?.[1];
    // Quoted/ambiguous paths cannot safely be guessed. In particular a rename
    // from a different manifest type is not a normal dependency-group move.
    return from && to === change.path && !from.startsWith('"') && !to.startsWith('"') && reviewManifestKind(from) === kind
        ? [from, to] : null;
}

function unchangedRename(diff: string): boolean {
    const header = patchHeader(diff);
    return /^similarity index 100%$/m.test(header) && /^rename from /m.test(header) && /^rename to /m.test(header) && !/^@@ /m.test(diff);
}

function wholeHunkCounts(line: string): { oldCount: number; newCount: number } | null {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: |$)/.exec(line);
    if (!match) return null;
    const oldCount = Number(match[2] ?? 1); const newCount = Number(match[4] ?? 1);
    return Number(match[1]) === (oldCount ? 1 : 0) && Number(match[3]) === (newCount ? 1 : 0) ? { oldCount, newCount } : null;
}

/** Recover both documents only from one complete textual patch. Never parse
 * a truncated or contextless representation as if it were the actual file. */
function completeManifestPatch(diff: string): { before: string; after: string } | null {
    const lines = diff.split('\n');
    if (lines.filter(line => line.startsWith('diff --git ')).length !== 1) return null;
    const hunk = lines.findIndex(line => line.startsWith('@@ '));
    if (hunk === -1) return null;
    const counts = wholeHunkCounts(lines[hunk]);
    if (!counts) return null;
    const oldLines: string[] = []; const newLines: string[] = [];
    for (let index = hunk + 1; index < lines.length; index++) {
        const line = lines[index];
        if (line === '\\ No newline at end of file' || (!line && index === lines.length - 1)) continue;
        const value = line.slice(1);
        switch (line[0]) {
        case ' ': oldLines.push(value); newLines.push(value); break;
        case '-': oldLines.push(value); break;
        case '+': newLines.push(value); break;
        default: return null;
        }
    }
    if (oldLines.length !== counts.oldCount || newLines.length !== counts.newCount) return null;
    return { before: oldLines.join('\n'), after: newLines.join('\n') };
}

async function manifestFits(change: ReviewDigestChange, worktree: boolean, budget: ContextBudget): Promise<boolean> {
    const diff = change.diff ?? '';
    const ids = patchIndex(diff);
    if (!ids || !regularPatch(diff) || !await budget.blobFits(ids[1])) return false;
    return worktree ? budget.worktreeFileFits(change.path) : budget.blobFits(ids[2]);
}

function matchesRenamePaths(diff: string, paths: string[]): boolean {
    const header = patchHeader(diff);
    return /^rename from (.+)$/m.exec(header)?.[1] === paths[0] && /^rename to (.+)$/m.exec(header)?.[1] === paths[1];
}

async function scanManifest(change: ReviewDigestChange, kind: ReviewManifestKind, source: { ref: string; worktree: boolean }, budget: ContextBudget): Promise<ReviewDependencyScan> {
    try {
        const paths = renamePaths(change, kind);
        if (!paths || !change.diff) return unavailable();
        const pureRename = paths.length === 2 && unchangedRename(change.diff);
        if (!pureRename && !await manifestFits(change, source.worktree, budget)) return unavailable();
        const args = ['--no-ext-diff', '--no-textconv', '--no-color', '--full-index', FULL_CONTEXT, paths.length === 2 ? '--find-renames' : '--no-renames'];
        const diff = await budget.git([...(source.worktree ? ['diff'] : ['show', '--format=']), ...args, source.ref, '--', ...paths]);
        if (paths.length === 2 && !matchesRenamePaths(diff, paths)) return unavailable();
        if (pureRename && unchangedRename(diff)) return { names: [] };
        // A worktree or short ref may have moved between the main diff and this
        // local read. Reject a different patch, rather than reporting later edits.
        if (!regularPatch(diff) || !samePatchIndex(change.diff, diff)) return unavailable();
        const manifests = completeManifestPatch(diff);
        return manifests ? { names: manifestDependencyAdditions(kind, manifests.before, manifests.after) } : unavailable();
    } catch {
        // Git errors and parser exceptions can contain raw manifest text. Only
        // a generic incomplete flag enters the digest; never log those errors.
        return unavailable();
    }
}

/** Internal collector. Limits are injectable only for small deterministic
 * fixtures; production callers use the fixed bounded defaults. */
export async function enrichReviewDependencyChanges(
    changes: readonly ReviewDigestChange[], source: ReviewDigestSource, limits: Partial<ContextLimits> = {},
): Promise<ReviewDigestChange[]> {
    const policy = { ...DEFAULT_LIMITS, ...limits };
    const budget = new ContextBudget(source.worktreePath, policy);
    let ref: Promise<string> | undefined;
    let scanned = 0;
    const enriched: ReviewDigestChange[] = [];
    for (const change of changes) {
        const kind = reviewManifestKind(change.path);
        if (!kind || change.status === 'deleted') { enriched.push(change); continue; }
        let dependencyScan = unavailable();
        if (++scanned <= policy.maxManifests) {
            try {
                ref ??= pinnedCommit(source.comparisonRef || source.commitHash, budget);
                dependencyScan = await scanManifest(change, kind, { ref: await ref, worktree: Boolean(source.comparisonRef) }, budget);
            } catch { /* Missing comparison; preserve the risk/diff digest. */ }
        }
        enriched.push({ ...change, dependencyScan });
    }
    return enriched;
}
