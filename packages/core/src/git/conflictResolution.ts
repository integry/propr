import { createReadStream, promises as fsp } from 'fs';
import { randomUUID } from 'crypto';
import { StringDecoder } from 'string_decoder';
import path from 'path';
import { GENERATED_PROPR_RUNTIME_PATHS, isGeneratedRuntimePath } from '@propr/shared';
import logger from '../utils/logger.js';
import { createHooklessGit } from './hooklessGit.js';
import { AI_COMMIT_AUTHOR, commitChanges } from './commitOperations.js';
import { assertCommitIsAncestor, mergeBaseIntoBranch, type MergeBaseIntoBranchOptions } from './mergeOperations.js';
import { pushBranch, type PushBranchOptions } from './repoBranching.js';

const CONFLICT_MARKER_PATTERN = /^(<<<<<<<|=======|>>>>>>>)($|\s)/;
// Git's binary heuristic: a NUL byte in the first 8000 bytes; git writes no markers into binary files.
const BINARY_SNIFF_BYTES = 8000;

export interface ConflictResolverContext {
    worktreePath: string;
    /** Files git left with conflict markers; empty for a clean merge. */
    conflictedFiles: string[];
    baseCommit: string;
    previousHeadSha: string;
}

export interface ConflictResolutionOptions<R> {
    worktreePath: string;
    baseBranch: string;
    /** Remote branch that receives the resolved head. */
    branchName: string;
    /** When set, the worktree HEAD must be exactly this commit before merging. */
    expectedHeadSha?: string;
    merge?: MergeBaseIntoBranchOptions;
    /**
     * Edits the conflicted files in place. Must not commit; throwing aborts the resolution.
     * On conflicts the worktree is clean: HEAD is a temporary single-parent commit on
     * the PR head holding the conflicted tree (markers included), so the resolver can
     * run through any workspace transport, including clone. The pushed result is
     * still a two-parent merge of the previous head and the base.
     */
    resolveConflicts: (context: ConflictResolverContext) => Promise<R>;
    /** Also run the resolver after a clean merge (e.g. an agent verifying the merged tree). */
    resolveCleanMerges?: boolean;
    /** Runs after the local merge, before the resolver (e.g. to describe the conflicts). */
    onMerged?: (context: ConflictResolverContext) => Promise<void>;
    commitMessage: string | ((context: { conflictedFiles: string[]; wasCleanMerge: boolean; resolverResult?: R }) => string);
    author?: { name: string; email: string };
    /** Publishes HEAD; defaults to `pushBranch` without rebasing (a rebase would drop the merge commit). */
    push?: (context: { worktreePath: string; branchName: string; headSha: string }) => Promise<{ commitHash?: string } | void>;
    pushOptions?: PushBranchOptions;
}

interface OutcomeBase {
    previousHeadSha: string;
    baseCommit: string;
    conflictedFiles: string[];
}

export type ConflictResolutionOutcome<R> =
    | (OutcomeBase & { status: 'resolved' | 'clean'; headSha: string; resolverResult?: R })
    | (OutcomeBase & { status: 'up_to_date'; headSha: string })
    | (OutcomeBase & { status: 'unresolved'; remainingMarkers: string[]; resolverResult?: R })
    | { status: 'head_moved'; previousHeadSha: string; expectedHeadSha: string };

/**
 * Streams one file line by line, so files of any size are verified. Returns
 * null when the file is gone (deleting a conflicted file is a valid resolution)
 * or binary.
 */
async function scanFileForConflictMarkers(filePath: string, file: string): Promise<string[] | null> {
    const markers: string[] = [];
    const decoder = new StringDecoder('utf8');
    let pending = '';
    let lineNumber = 0;
    let sniffed = 0;
    const scanLine = (line: string) => {
        lineNumber += 1;
        if (CONFLICT_MARKER_PATTERN.test(line)) markers.push(`${file}:${lineNumber}:${line}`);
    };
    try {
        for await (const chunk of createReadStream(filePath) as AsyncIterable<Buffer>) {
            if (sniffed < BINARY_SNIFF_BYTES) {
                if (chunk.subarray(0, BINARY_SNIFF_BYTES - sniffed).includes(0)) return null;
                sniffed += chunk.length;
            }
            const lines = (pending + decoder.write(chunk)).split(/\r?\n/);
            pending = lines.pop() ?? '';
            lines.forEach(scanLine);
        }
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return null;
        throw error; // Unverifiable content must not be published.
    }
    pending += decoder.end();
    if (pending.endsWith('\r')) pending = pending.slice(0, -1);
    scanLine(pending);
    return markers;
}

/** Lists `file:line:marker` entries for conflict markers left in the given files. */
export async function findConflictMarkers(worktreePath: string, files: readonly string[]): Promise<string[]> {
    const markers: string[] = [];
    for (const file of new Set(files)) {
        markers.push(...(await scanFileForConflictMarkers(path.join(worktreePath, file), file) ?? []));
    }
    return markers;
}

async function revParse(worktreePath: string, ref: string): Promise<string | null> {
    try {
        return (await createHooklessGit(worktreePath).raw(['rev-parse', '--verify', ref])).trim() || null;
    } catch {
        return null;
    }
}

/**
 * Leaves the worktree at the pre-merge head with no merge in progress.
 * `restoreTrackedTree` forces a hard reset even when HEAD and MERGE_HEAD already
 * look pre-merge: once the temporary-commit flow has started, a failure after
 * {@link commitResolvedMerge}'s soft reset leaves HEAD at the previous head with
 * merge changes staged and resolver edits in the worktree.
 */
async function abortLocalMerge(worktreePath: string, previousHeadSha: string, options: { restoreTrackedTree?: boolean } = {}): Promise<void> {
    const git = createHooklessGit(worktreePath);
    try {
        if (await revParse(worktreePath, 'MERGE_HEAD')) await git.raw(['merge', '--abort']);
    } catch (error) {
        logger.warn({ worktreePath, error: (error as Error).message }, 'git merge --abort failed; resetting instead');
    }
    try {
        if (options.restoreTrackedTree || await revParse(worktreePath, 'HEAD') !== previousHeadSha || await revParse(worktreePath, 'MERGE_HEAD')) {
            await git.raw(['reset', '--hard', previousHeadSha]);
        }
    } catch (error) {
        logger.warn({ worktreePath, error: (error as Error).message }, 'Failed to reset worktree after aborted conflict resolution');
    }
}

/** Local files moved out of the worktree while the conflicted tree is committed and resolved. */
interface RelocatedLocalFiles { stashDir: string; files: string[] }

interface StatusEntry { x: string; y: string; file: string }

/** Parses `git status --porcelain=v1 -z` (untracked files listed individually, ignored files omitted). */
async function readWorktreeStatus(worktreePath: string, pathspecs: readonly string[] = []): Promise<StatusEntry[]> {
    const status = await createHooklessGit(worktreePath).raw(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...pathspecs]);
    const fields = status.split('\0');
    const entries: StatusEntry[] = [];
    for (let i = 0; i < fields.length; i++) {
        const entry = fields[i];
        if (entry.length < 4) continue;
        const [x, y, file] = [entry[0], entry[1], entry.slice(3)];
        if (x === 'R' || x === 'C') i++; // the next field is the rename source
        entries.push({ x, y, file });
    }
    return entries;
}

/**
 * Local work present before the merge, outside generated runtime output. The
 * commit-first flow records the whole worktree in a temporary commit and a
 * failed resolution hard-resets to the previous head, which would delete or
 * revert this work, so it is moved aside (untracked files) or refused (tracked
 * changes) before the conflicted tree is committed.
 */
interface PreMergeLocalWork { untracked: Set<string>; trackedChanges: string[] }

async function readPreMergeLocalWork(worktreePath: string): Promise<PreMergeLocalWork> {
    const untracked = new Set<string>();
    const trackedChanges: string[] = [];
    for (const { x, y, file } of await readWorktreeStatus(worktreePath)) {
        if (isGeneratedRuntimePath(file)) continue; // relocated on its own terms
        if (x === '?' && y === '?') untracked.add(file);
        else trackedChanges.push(file);
    }
    return { untracked, trackedChanges };
}

/**
 * Moves local files that must not enter the temporary conflict commit out of
 * the worktree into its git directory, so that commit cannot carry them to a
 * remote, a failed resolution's hard reset cannot delete them, and the worktree
 * is still clean for the clone workspace transport:
 * - unpublishable ProPR runtime output (untracked or locally modified files
 *   under {@link GENERATED_PROPR_RUNTIME_PATHS});
 * - untracked files that were already present before the merge (local work the
 *   merge left alone; files git itself writes during the merge are not moved).
 * Ignored files are not staged and do not dirty the worktree, so they stay.
 * Unmerged entries are part of the merge and stay too.
 */
async function relocateLocalFiles(worktreePath: string, preMergeUntracked: ReadonlySet<string>): Promise<RelocatedLocalFiles | null> {
    const git = createHooklessGit(worktreePath);
    const files: string[] = [];
    for (const { x, y, file } of await readWorktreeStatus(worktreePath)) {
        const unmerged = x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');
        if (unmerged) continue;
        const untracked = x === '?' && y === '?';
        if (isGeneratedRuntimePath(file)) {
            if (untracked || y === 'M' || y === 'T') files.push(file);
        } else if (untracked && preMergeUntracked.has(file)) {
            files.push(file);
        }
    }
    if (files.length === 0) return null;
    const gitDir = (await git.raw(['rev-parse', '--absolute-git-dir'])).trim();
    const stashDir = path.join(gitDir, 'propr-relocated-local-files', randomUUID());
    const moved: string[] = [];
    try {
        for (const file of files) {
            const target = path.join(stashDir, file);
            await fsp.mkdir(path.dirname(target), { recursive: true });
            await fsp.rename(path.join(worktreePath, file), target);
            moved.push(file);
        }
    } catch (error) {
        await restoreLocalFiles(worktreePath, { stashDir, files: moved });
        throw new Error(`Could not move local files out of the worktree before committing the conflicted tree: ${(error as Error).message}`);
    }
    logger.info({ worktreePath, files: moved.length, stashDir }, 'Moved local files out of the worktree for conflict resolution');
    return { stashDir, files: moved };
}

/** Puts relocated local files back; on failure they stay in the git directory for recovery. */
async function restoreLocalFiles(worktreePath: string, relocated: RelocatedLocalFiles): Promise<void> {
    let failed = 0;
    for (const file of relocated.files) {
        try {
            const destination = path.join(worktreePath, file);
            await fsp.mkdir(path.dirname(destination), { recursive: true });
            await fsp.rename(path.join(relocated.stashDir, file), destination);
        } catch (error) {
            failed++;
            logger.warn({ worktreePath, file, stashDir: relocated.stashDir, error: (error as Error).message }, 'Could not restore relocated local file');
        }
    }
    if (failed === 0) await fsp.rm(relocated.stashDir, { recursive: true, force: true }).catch(() => undefined);
}

/** `git commit -m`'s default whitespace cleanup, which `commit-tree` does not apply. */
function cleanupCommitMessage(message: string): string {
    const lines = message.split('\n').map(line => line.trimEnd());
    const kept = lines.filter((line, index) => line !== '' || (index > 0 && lines[index - 1] !== ''));
    while (kept[0] === '') kept.shift();
    while (kept.length && kept[kept.length - 1] === '') kept.pop();
    return kept.join('\n');
}

async function setCommitIdentity(worktreePath: string, author: { name: string; email: string }): Promise<void> {
    const git = createHooklessGit(worktreePath);
    await git.raw(['config', 'user.name', author.name]);
    await git.raw(['config', 'user.email', author.email]);
}

/**
 * Commit-first: records the conflicted tree, markers included, as a temporary
 * single-parent commit on the PR head and ends the in-progress merge, so the
 * resolver gets a clean worktree whose HEAD carries the conflicts. A clean
 * worktree is what the clone workspace transport needs (Sprites, Fly Machines),
 * and a bind-mounted resolver sees the same files. The temporary commit never
 * reaches the PR branch: {@link commitResolvedMerge} replaces it.
 */
async function commitConflictedTree(worktreePath: string, context: ConflictResolverContext, author: { name: string; email: string }): Promise<string> {
    const git = createHooklessGit(worktreePath);
    await setCommitIdentity(worktreePath, author);
    // Staging a conflicted path records its marker content and clears its unmerged entries.
    await git.raw(['add', '-A', '--', '.']);
    // Generated runtime output is never publishable, and this commit is published
    // to the remote by the clone transport; keep anything left there at HEAD.
    for (const generatedPath of GENERATED_PROPR_RUNTIME_PATHS) {
        try { await git.raw(['reset', '--quiet', 'HEAD', '--', generatedPath]); } catch { /* path was not staged */ }
    }
    const tree = (await git.raw(['write-tree'])).trim();
    const message = `Unresolved merge of ${context.baseCommit} (temporary, never pushed)\n\nConflicted files:\n${context.conflictedFiles.map(file => `- ${file}`).join('\n')}`;
    const conflictCommit = (await git.raw(['commit-tree', tree, '-p', context.previousHeadSha, '-m', message])).trim();
    // Moves the branch to the temporary commit and ends the merge (MERGE_HEAD goes).
    await git.raw(['reset', '--quiet', '--hard', conflictCommit]);
    if (await revParse(worktreePath, 'MERGE_HEAD')) throw new Error('Merge is still in progress after recording the conflicted tree');
    return conflictCommit;
}

/**
 * Rebuilds the real merge from the resolved working tree: a two-parent commit
 * (previous PR head, base commit) whose tree is the resolver's result, made
 * with `commit-tree` so no hooks run. The branch then points at it.
 */
async function commitResolvedMerge(worktreePath: string, context: ConflictResolverContext, message: string, author: { name: string; email: string }): Promise<string> {
    const git = createHooklessGit(worktreePath);
    await setCommitIdentity(worktreePath, author);
    // Drop the temporary commit from the branch, keeping the resolved working tree.
    await git.raw(['reset', '--quiet', '--soft', context.previousHeadSha]);
    await git.raw(['add', '-A', '--', '.']);
    for (const generatedPath of GENERATED_PROPR_RUNTIME_PATHS) {
        try { await git.raw(['reset', '--quiet', 'HEAD', '--', generatedPath]); } catch { /* path was not staged */ }
    }
    const unmerged = (await git.raw(['ls-files', '--unmerged'])).trim();
    if (unmerged) throw new Error('Cannot commit the merge with unresolved index entries');
    const tree = (await git.raw(['write-tree'])).trim();
    const mergeCommit = (await git.raw(['commit-tree', tree, '-p', context.previousHeadSha, '-p', context.baseCommit, '-m', cleanupCommitMessage(message)])).trim();
    await git.raw(['reset', '--quiet', '--soft', mergeCommit]);
    logger.info({ worktreePath, mergeCommit, previousHeadSha: context.previousHeadSha, baseCommit: context.baseCommit }, 'Rebuilt the merge commit from the resolved tree');
    return mergeCommit;
}

/** Local half of the contract: resolve, verify markers, commit the merge. Never pushes. */
async function resolveAndCommit<R>(
    options: ConflictResolutionOptions<R>,
    context: ConflictResolverContext,
    relocation: { output: RelocatedLocalFiles | null; enteredTemporaryCommitFlow: boolean },
    preMergeLocalWork: PreMergeLocalWork
): Promise<{ status: 'up_to_date'; resolverResult?: R } | { status: 'unresolved'; remainingMarkers: string[]; resolverResult?: R } | { status: 'committed'; resolverResult?: R }> {
    const { worktreePath, conflictedFiles, baseCommit, previousHeadSha } = context;
    const wasCleanMerge = conflictedFiles.length === 0;
    const author = options.author ?? AI_COMMIT_AUTHOR;
    await options.onMerged?.(context);

    let resolverResult: R | undefined;
    if (wasCleanMerge && !options.resolveCleanMerges) {
        if (await revParse(worktreePath, 'HEAD') === previousHeadSha) return { status: 'up_to_date' };
    } else {
        // A clean merge is already committed by git, so its worktree is clean;
        // conflicts are committed first so any workspace transport can carry them.
        if (!wasCleanMerge) {
            if (preMergeLocalWork.trackedChanges.length > 0) {
                // `git merge --abort` (on the way out) keeps these changes; a rollback of the temporary commit would not.
                throw new Error(`Cannot resolve conflicts: the worktree has uncommitted changes to tracked files (${preMergeLocalWork.trackedChanges.slice(0, 5).join(', ')}${preMergeLocalWork.trackedChanges.length > 5 ? ', ...' : ''}); commit or discard them first`);
            }
            relocation.output = await relocateLocalFiles(worktreePath, preMergeLocalWork.untracked);
            // From here on, rollback must restore the previous head's tree and index outright:
            // no pre-existing tracked edits remain to lose (refused above), and HEAD alone
            // does not show whether merge changes are still staged.
            relocation.enteredTemporaryCommitFlow = true;
            await commitConflictedTree(worktreePath, context, author);
        }
        resolverResult = await options.resolveConflicts(context);
    }

    const remainingMarkers = await findConflictMarkers(worktreePath, conflictedFiles);
    if (remainingMarkers.length > 0) {
        logger.error({ worktreePath, remainingMarkers: remainingMarkers.length, firstFewMarkers: remainingMarkers.slice(0, 5) }, 'Conflict markers still present after resolution');
        return { status: 'unresolved', remainingMarkers, resolverResult };
    }

    const message = typeof options.commitMessage === 'function'
        ? options.commitMessage({ conflictedFiles, wasCleanMerge, resolverResult })
        : options.commitMessage;
    if (wasCleanMerge) {
        // Git's own merge commit stands; the resolver's edits (if any) follow it.
        await commitChanges(worktreePath, message, author, { issueTitle: 'Resolve merge conflicts' });
    } else {
        await commitResolvedMerge(worktreePath, context, message, author);
    }
    if (await revParse(worktreePath, 'MERGE_HEAD')) throw new Error('Merge is still in progress after committing the resolution');
    await assertCommitIsAncestor(worktreePath, baseCommit);
    return { status: 'committed', resolverResult };
}

/**
 * Git-level conflict resolution contract:
 * verify the expected head, merge the base, call the resolver only when there is
 * something to resolve, verify no conflict markers remain, create the merge commit
 * (hooks disabled), check the base is incorporated and push. Any failure before
 * the push aborts the local merge and leaves the remote head untouched.
 */
export async function performConflictResolution<R = unknown>(options: ConflictResolutionOptions<R>): Promise<ConflictResolutionOutcome<R>> {
    const { worktreePath, baseBranch, branchName } = options;
    const previousHeadSha = await revParse(worktreePath, 'HEAD');
    if (!previousHeadSha) throw new Error(`Cannot resolve conflicts: ${worktreePath} has no HEAD commit`);
    if (options.expectedHeadSha && previousHeadSha !== options.expectedHeadSha) {
        logger.warn({ worktreePath, expectedHeadSha: options.expectedHeadSha, previousHeadSha }, 'Conflict resolution skipped: worktree head is not the expected pull request head');
        return { status: 'head_moved', previousHeadSha, expectedHeadSha: options.expectedHeadSha };
    }

    const preMergeLocalWork = await readPreMergeLocalWork(worktreePath);
    const mergeResult = await mergeBaseIntoBranch(worktreePath, baseBranch, options.merge ?? {});
    if (mergeResult.outcome === 'failed') throw new Error(`Merge failed: ${mergeResult.error}`);
    if (!mergeResult.baseCommit) throw new Error(`Merge did not identify the fetched base commit for ${baseBranch}`);
    const baseCommit = mergeResult.baseCommit;
    const conflictedFiles = mergeResult.conflictedFiles ?? [];
    const context: ConflictResolverContext = { worktreePath, conflictedFiles, baseCommit, previousHeadSha };

    let local: Awaited<ReturnType<typeof resolveAndCommit<R>>>;
    const relocation: { output: RelocatedLocalFiles | null; enteredTemporaryCommitFlow: boolean } = { output: null, enteredTemporaryCommitFlow: false };
    try {
        try {
            local = await resolveAndCommit(options, context, relocation, preMergeLocalWork);
        } catch (error) {
            await abortLocalMerge(worktreePath, previousHeadSha, { restoreTrackedTree: relocation.enteredTemporaryCommitFlow });
            throw error;
        }
        if (local.status === 'unresolved') await abortLocalMerge(worktreePath, previousHeadSha, { restoreTrackedTree: relocation.enteredTemporaryCommitFlow });
    } finally {
        // After any abort's hard reset, so restored local files are not overwritten or deleted.
        if (relocation.output) await restoreLocalFiles(worktreePath, relocation.output);
    }
    if (local.status === 'up_to_date') {
        return { status: 'up_to_date', previousHeadSha, headSha: previousHeadSha, baseCommit, conflictedFiles };
    }
    const { resolverResult } = local;
    if (local.status === 'unresolved') {
        return { status: 'unresolved', previousHeadSha, baseCommit, conflictedFiles, remainingMarkers: local.remainingMarkers, resolverResult };
    }

    const headSha = await revParse(worktreePath, 'HEAD');
    if (!headSha) throw new Error('Conflict resolution produced no HEAD commit');
    const pushed = options.push
        ? await options.push({ worktreePath, branchName, headSha })
        : await pushBranch(worktreePath, branchName, { rebaseOnNonFastForward: false, ...options.pushOptions });
    const publishedHead = (pushed && pushed.commitHash) || headSha;

    logger.info({ worktreePath, branchName, baseBranch, previousHeadSha, headSha: publishedHead, conflictedFiles }, 'Conflict resolution pushed');
    return {
        status: conflictedFiles.length === 0 ? 'clean' : 'resolved',
        previousHeadSha,
        headSha: publishedHead,
        baseCommit,
        conflictedFiles,
        resolverResult,
    };
}
