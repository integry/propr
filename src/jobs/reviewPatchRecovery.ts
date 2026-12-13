import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { getAuthenticatedOctokit } from '@propr/core';
import { isBinaryFile } from '@propr/shared';
import { patchPriority, type PRFile } from './prDiffFormatting.js';

interface RecoveryContext {
    octokit: Pick<Awaited<ReturnType<typeof getAuthenticatedOctokit>>, 'request'>;
    owner: string;
    repo: string;
    headSha?: string;
    baseSha?: string;
    maxChars: number;
}

const MIB = 1024 * 1024;
const MAX_FILES = 8;
const SHA = /^[a-f0-9]{40}$/;

interface TreeEntry { path: string; type: string; sha: string }

/**
 * All reads use the review's existing GitHub installation, never a URL from a
 * PR. Cap the *stream*, not just the decoded result: blobs can reach 100 MB.
 * The request, byte and time limits are shared across this whole review.
 */
function githubReader({ octokit, owner, repo, baseSha, headSha }: RecoveryContext) {
    const signal = AbortSignal.timeout(20_000);
    let bytesLeft = 32 * MIB;
    let requestsLeft = 32;
    async function read(route: string, args: Record<string, unknown>, limit: number): Promise<Buffer> {
        signal.throwIfAborted();
        if (--requestsLeft < 0 || bytesLeft <= 0) throw new Error('Review recovery budget exhausted');
        const { data } = await octokit.request(route, {
            owner, repo, ...args, request: { signal, parseSuccessResponseBody: false },
        });
        const chunks: Uint8Array[] = [];
        for await (const chunk of data as AsyncIterable<Uint8Array>) {
            bytesLeft -= chunk.byteLength;
            limit -= chunk.byteLength;
            if (limit < 0 || bytesLeft < 0) throw new Error('Review recovery response too large');
            chunks.push(chunk);
        }
        return Buffer.concat(chunks);
    }

    async function blob(sha: string): Promise<Buffer> {
        if (!SHA.test(sha)) throw new Error('Missing blob id');
        const bytes = await read('GET /repos/{owner}/{repo}/git/blobs/{file_sha}', {
            file_sha: sha, headers: { accept: 'application/vnd.github.raw+json' },
        }, 4 * MIB);
        const id = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
        if (id !== sha || bytes.includes(0) || !isUtf8(bytes)) throw new Error('Incomplete or non-text blob');
        return bytes;
    }

    // GitHub shows a three-dot PR diff. The base branch may have advanced,
    // so comparing to its tip can silently invent or drop changes.
    async function mergeBaseTree(): Promise<string> {
        const response = await read('GET /repos/{owner}/{repo}/compare/{basehead}', {
            basehead: `${baseSha}...${headSha}`, page: 1, per_page: 1,
        }, 12 * MIB);
        return JSON.parse(response.toString()).merge_base_commit.commit.tree.sha;
    }

    let root: Promise<string> | undefined;
    const trees = new Map<string, TreeEntry[]>();
    async function tree(sha: string): Promise<TreeEntry[]> {
        if (!SHA.test(sha)) throw new Error('Missing tree id');
        const cached = trees.get(sha);
        if (cached) return cached;
        const response = await read('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', { tree_sha: sha }, 2 * MIB);
        const result = JSON.parse(response.toString());
        if (result.sha !== sha || result.truncated !== false) throw new Error('Incomplete tree');
        trees.set(sha, result.tree);
        return result.tree;
    }

    // Walk immutable tree entries instead of /contents: the latter can follow
    // a symlink and return the target's text rather than the changed blob.
    async function before(path: string): Promise<Buffer> {
        let sha = await (root ??= mergeBaseTree());
        const parts = path.split('/');
        for (const [i, name] of parts.entries()) {
            const entry = (await tree(sha)).find(item => item.path === name);
            if (entry?.type !== (i === parts.length - 1 ? 'blob' : 'tree')) throw new Error('Missing old path');
            sha = entry.sha;
        }
        return blob(sha);
    }

    return { before, blob, signal };
}

async function gitPatch(before: Buffer, after: Buffer, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const dir = await mkdtemp(join(tmpdir(), 'propr-review-'));
    try {
        // Only fixed private filenames, never a checkout or PR-supplied path.
        await writeFile(join(dir, 'before'), before, { mode: 0o600 });
        await writeFile(join(dir, 'after'), after, { mode: 0o600 });
        const diff = await new Promise<string>((resolve, reject) => {
            execFile('git', ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--', 'before', 'after'], {
                cwd: dir, timeout: 3000, signal, maxBuffer: 8 * MIB, encoding: 'utf8',
                env: {
                    PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
                    GIT_ATTR_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: tmpdir(),
                },
            }, (error, stdout) => {
                // --no-index returns 1 for differences. Never use partial stdout
                // after a timeout, output cap, or Git failure.
                if (error?.code === 1 && !error.killed) resolve(stdout);
                else reject(new Error('Could not reconstruct review patch'));
            });
        });
        const start = diff.indexOf('\n@@ ');
        if (start < 0) throw new Error('Missing diff hunks');
        return diff.slice(start + 1, -1);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

async function recover(file: PRFile, github: ReturnType<typeof githubReader>): Promise<string | undefined> {
    if (!file.sha || !SHA.test(file.sha)) return;
    const empty = Buffer.alloc(0);
    const changed = await github.blob(file.sha);
    let before: Buffer;
    switch (file.status) {
        case 'added': before = empty; break;
        case 'removed': before = changed; break;
        case 'modified': before = await github.before(file.filename); break;
        case 'renamed':
            if (!file.previous_filename) return;
            before = await github.before(file.previous_filename);
            break;
        default: return;
    }
    const patch = await gitPatch(before, file.status === 'removed' ? empty : changed, github.signal);
    // Git counts LF-delimited lines. Don't count CR or Unicode separators in
    // the middle of a line, and avoid allocating one match per changed line.
    let additions = 0;
    let deletions = 0;
    for (let i = patch.indexOf('\n'); i !== -1; i = patch.indexOf('\n', i + 1)) {
        if (patch[i + 1] === '+') additions++;
        if (patch[i + 1] === '-') deletions++;
    }
    if (additions === file.additions && deletions === file.deletions) return patch;
}

/** Never grant coverage for a placeholder, partial read or unverified diff. */
export async function recoverReviewPatches(files: PRFile[], context: RecoveryContext): Promise<PRFile[]> {
    if (!SHA.test(context.headSha ?? '') || !SHA.test(context.baseSha ?? '')) return files;
    const missing = files.filter(file => !file.patch && file.additions + file.deletions > 0 && !isBinaryFile(file.filename))
        .sort((a, b) => patchPriority(a) - patchPriority(b));
    if (!missing.length) return files;
    const github = githubReader(context);
    const patches = new Map<PRFile, string>();
    let remaining = context.maxChars;
    for (const file of missing.slice(0, MAX_FILES)) {
        if (github.signal.aborted || remaining <= 0) break;
        try {
            const patch = await recover(file, github);
            if (!patch || patch.length > remaining) continue;
            patches.set(file, patch);
            remaining -= patch.length;
        } catch {
            // Keep the original omission. Neither Git errors nor GitHub
            // request errors (which may contain file content) belong in logs.
        }
    }
    return files.map(file => patches.has(file) ? { ...file, patch: patches.get(file) } : file);
}
