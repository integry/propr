import { ensureCommitHistory, fetchWithObjectRecovery, GIT_SHALLOW_CLONE_DEPTH, RepositoryRepairRequiredError } from './objectRecovery.js';
import { RepositoryPreparationBusyError, withRepositoryPreparation } from './repositoryPreparation.js';
import { repositoryStorageLifecycle } from '../storage/lifecycle.js';
import { assertCloneDestinationAbsent, reserveCloneDestination } from './cloneDestination.js';
import { registerRepositoryCache } from '../storage/registry.js';
import { SimpleGit } from 'simple-git';
import type { Knex } from 'knex';
import { reserveWorktreePath, type WorktreeOwnerFence } from './worktreeAttemptAuthority.js';
import fs from 'fs-extra';
import path from 'path';
import { Octokit } from '@octokit/core';
import logger from '../utils/logger.js';
import { handleError } from '../utils/errorHandler.js';
import {
    cleanupWorktree,
    cleanupExpiredWorktrees,
    safePruneWorktrees,
    setupWorktreePermissions,
    addToSafeDirectories,
    getWorktreePath, getWorktreesRoot
} from './worktreeOperations.js';
import {
    addWorktreeWithoutTracking,
    cleanupExistingBranch,
    createWorktreeFromExistingBranch,
} from './worktreeCreation.js';
import { configureGitRemoteAuthentication, configureGitAuthentication, setupAuthenticatedRemote, ensureBranchAndPush, pushBranch, redactAuthenticatedGitUrl } from './repoBranching.js';
import { commitChanges } from './commitOperations.js';
import { detectDefaultBranch, getRepoConfigKey, listRepositoryBranchConfigurations } from './branchConfig.js';
import { ensureSeedCommitIfEmpty, listRemoteRefs } from './seedCommit.js';
import { fetchLatestChanges, FetchLatestChangesOptions, FetchLatestChangesResult } from './fetchOperations.js';
import { createHooklessGit } from './hooklessGit.js';
export { cleanupClosedPullRequestBranch } from './closedPullRequestBranch.js';
import { GitLockRetryOptions, isGitLockContentionError, withGitLockRetry } from './configLock.js';
import {
    assertGitHubRepositoryUrl,
    assertRepositoryClonePath,
    resolveRepositoryClonePath,
    sanitizeGeneratedNameComponent,
} from './repositoryPaths.js';

const CLONES_BASE_PATH = process.env.GIT_CLONES_BASE_PATH || "/tmp/git-processor/clones";

function getRepoPath(owner: string, repoName: string): string {
    return resolveRepositoryClonePath(CLONES_BASE_PATH, owner, repoName);
}

/**
 * Check if a repository has active worktrees that would prevent re-cloning.
 */
async function hasActiveWorktrees(localRepoPath: string): Promise<boolean> {
    const worktreesDir = path.join(localRepoPath, '.git', 'worktrees');
    try {
        if (await fs.pathExists(worktreesDir)) {
            const entries = await fs.readdir(worktreesDir);
            return entries.length > 0;
        }
        return false;
    } catch {
        // If we can't check, assume there might be active worktrees
        return true;
    }
}

export interface EnsureRepoClonedOptions {
    repoUrl: string;
    owner: string;
    repoName: string;
    authToken: string;
    baseBranch?: string;
    /** Bounded backoff while another process holds a lock in the shared clone. */
    lockRetry?: GitLockRetryOptions;
}

export async function ensureRepoCloned(options: EnsureRepoClonedOptions): Promise<string> {
    return repositoryStorageLifecycle.use(async () => {
        const candidate = getRepoPath(options.owner, options.repoName);
        const wasPresent = await fs.lstat(candidate).then(() => true, error => {
            if (error.code === 'ENOENT') return false;
            throw error;
        });
        const directory = await ensureRepoClonedInternal(options);
        // Legacy/user-supplied directories cannot acquire ownership merely by being used.
        if (!wasPresent) {
            try { await registerRepositoryCache(directory, options.owner, options.repoName); }
            catch { logger.warn('Repository cache ownership could not be registered; automatic cleanup will retain it'); }
        }
        return directory;
    });
}

/**
 * Disable global age-only worktree metadata pruning.
 * This prevents race conditions where concurrent operations might cause
 * gc to prune metadata for actively running tasks.
 * Uses --global so it applies to all repos including existing ones.
 */
let gcWorktreePruneConfigured = false;
async function configureGcWorktreePrune(git: SimpleGit): Promise<void> {
    if (gcWorktreePruneConfigured) return;
    try {
        await git.raw(['config', '--global', 'gc.worktreePruneExpire', 'never']);
        gcWorktreePruneConfigured = true;
        logger.info('Disabled automatic worktree metadata pruning');
    } catch (configError) {
        logger.warn({ error: (configError as Error).message }, 'Failed to set gc.worktreePruneExpire');
    }
}

interface UpdateExistingRepoParams {
    localRepoPath: string;
    opts: EnsureRepoClonedOptions;
}

async function updateExistingRepo({ localRepoPath, opts }: UpdateExistingRepoParams): Promise<void> {
    const { repoUrl, owner, repoName, authToken, baseBranch, lockRetry } = opts;
    // Add to safe.directory BEFORE any git operations on this path
    try {
        await createHooklessGit().raw(['config', '--global', '--add', 'safe.directory', localRepoPath]);
    } catch {
        // Non-fatal - continue anyway, the directory might already be safe
    }

    logger.info({ repo: `${owner}/${repoName}`, path: localRepoPath }, 'Repository exists locally. Validating and fetching updates...');

    let refreshed = false;
    try {
        const git = createHooklessGit(localRepoPath);
        await withRepositoryPreparation(git, async () => {
            if (!await git.checkIsRepo()) throw new Error('Directory exists but is not a valid git repository');
            await configureGcWorktreePrune(git);
            await setupAuthenticatedRemote(git, repoUrl, authToken, lockRetry);
            await fetchWithObjectRecovery(git, () => withGitLockRetry('fetching origin', () => git.fetch(['origin', '--prune']), lockRetry),
                baseBranch === 'HEAD' ? undefined : baseBranch, authToken);
            refreshed = true;
            await finishExistingRepoRefresh(git, { localRepoPath, opts });
        });
    } catch (gitError) {
        if (refreshed || gitError instanceof RepositoryRepairRequiredError || gitError instanceof RepositoryPreparationBusyError) throw gitError;
        const errorMessage = redactAuthenticatedGitUrl((gitError as Error).message);
        // Another worker holding a lock in this shared clone says nothing about
        // its health; removing or re-cloning would destroy that worker's state.
        if (isGitLockContentionError(gitError)) {
            const detail = redactAuthenticatedGitUrl(errorMessage);
            logger.error({ repo: `${owner}/${repoName}`, path: localRepoPath, error: detail }, 'Shared repository is locked by another Git process; leaving it untouched.');
            throw new Error(`Repository ${owner}/${repoName} could not be prepared because its shared clone stayed locked by another Git process (not corruption; nothing was removed): ${detail}`);
        }
        if (await hasActiveWorktrees(localRepoPath)) {
            logger.error({ repo: `${owner}/${repoName}`, path: localRepoPath, error: errorMessage }, 'Git repository has issues but has active worktrees - cannot remove and re-clone.');
            throw new Error(`Repository ${owner}/${repoName} is corrupted but has active worktrees: ${errorMessage}`);
        }
        // Authentication/network failures and corrupt state never authorize deletion.
        throw new Error(`Repository ${owner}/${repoName} could not be refreshed; retained for recovery: ${redactAuthenticatedGitUrl(errorMessage)}`);
    }
}

async function finishExistingRepoRefresh(git: SimpleGit, { localRepoPath, opts }: UpdateExistingRepoParams): Promise<void> {
    const { repoUrl, owner, repoName, authToken, baseBranch } = opts;
    // Treat 'HEAD' as unspecified - use default branch detection
    const effectiveBranch = baseBranch && baseBranch !== 'HEAD' ? baseBranch : undefined;
    let targetBranch = effectiveBranch || 'main';
    const wasEmpty = await ensureSeedCommitIfEmpty(git, { localRepoPath, owner, repoName, defaultBranch: targetBranch, authToken, repoUrl });

    if (!wasEmpty) {
        if (!effectiveBranch) targetBranch = await detectDefaultBranch(git, owner, repoName);
        try {
            if (effectiveBranch) await checkoutRequestedBranch(git, effectiveBranch);
            else await git.checkout([targetBranch, '--']);
            logger.info({ repo: `${owner}/${repoName}`, branch: targetBranch, isBaseBranch: !!baseBranch }, 'Checked out target branch');
        } catch (checkoutError) {
            if (effectiveBranch) throw checkoutError;
            logger.warn({ repo: `${owner}/${repoName}`, branch: targetBranch, error: (checkoutError as Error).message }, 'Failed to checkout target branch');
        }
    }
    logger.info({ repo: `${owner}/${repoName}`, path: localRepoPath, wasEmpty }, 'Repository updated successfully');
}

async function cloneNewRepo({ localRepoPath, opts }: UpdateExistingRepoParams): Promise<void> {
    const { repoUrl, owner, repoName, authToken, baseBranch } = opts;
    logger.info({ repo: `${owner}/${repoName}`, path: localRepoPath }, 'Cloning repository...');

    await assertCloneDestinationAbsent(localRepoPath);
    await fs.ensureDir(path.dirname(localRepoPath));

    const cloneOptions: string[] = [];
    if (GIT_SHALLOW_CLONE_DEPTH) cloneOptions.push(`--depth=${GIT_SHALLOW_CLONE_DEPTH}`);
    const effectiveBranch = baseBranch && baseBranch !== 'HEAD' ? baseBranch : undefined;
    // --branch cannot work on a genuinely empty remote. A failed remote probe
    // is not evidence of emptiness, and tags count as existing refs as well.
    if (effectiveBranch) {
        const refs = await listRemoteRefs(repoUrl, authToken);
        if (refs.size) {
            if (!refs.has(`refs/heads/${effectiveBranch}`)) throw new Error(`Remote branch ${effectiveBranch} not found in upstream origin`);
            cloneOptions.push(`--branch=${effectiveBranch}`);
        }
    }

    const cloneGit = createHooklessGit();
    configureGitAuthentication(cloneGit, authToken);
    // The exclusive mkdir is the ownership decision, not an earlier lstat.
    const cleanupFailedClone = await reserveCloneDestination(localRepoPath);
    try {
        await cloneGit.clone(repoUrl, localRepoPath, cloneOptions);
    } catch (error) {
        await cleanupFailedClone();
        throw new Error(redactAuthenticatedGitUrl((error as Error).message));
    }

    const repoGit: SimpleGit = createHooklessGit(localRepoPath);
    configureGitAuthentication(repoGit, authToken);
    await withRepositoryPreparation(repoGit, () => finishNewRepoClone(repoGit, { localRepoPath, opts }));
}

async function fetchRequestedBranch(git: SimpleGit, branch: string, initialFetch: boolean): Promise<void> {
    const source = `refs/heads/${branch}`;
    const refspec = `+${source}:refs/remotes/origin/${branch}`;
    const options = initialFetch && GIT_SHALLOW_CLONE_DEPTH ? [`--depth=${GIT_SHALLOW_CLONE_DEPTH}`] : [];
    // A branch requested once is not a permanent fetch obligation. An exact
    // configured refspec for a later-deleted branch would break ordinary fetches.
    await git.fetch(['origin', ...options, refspec]);
}

async function refExists(git: SimpleGit, ref: string): Promise<boolean> {
    const hash = (await git.raw(['show-ref', '--verify', '--hash', ref]).catch(() => '')).trim();
    return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(hash);
}

async function checkoutRequestedBranch(git: SimpleGit, branch: string): Promise<void> {
    const localRef = `refs/heads/${branch}`;
    const remoteRef = `refs/remotes/origin/${branch}`;
    if (branch.startsWith('-')) throw new Error('Invalid requested branch name');
    await git.raw(['check-ref-format', localRef]);
    // A shallow clone may not track the requested branch. Only trust the
    // ordinary refresh to have updated a ref with a covered mapping. Do not
    // trust an old one-off ref after a rename, deletion, or new upstream tip.
    const { values } = await git.getConfig('remote.origin.fetch');
    const mapped = !values.some(value => value.startsWith('^')) && values.some(value =>
        [`${localRef}:${remoteRef}`, 'refs/heads/*:refs/remotes/origin/*'].includes(value.replace(/^\+/, '')));
    const remotePresent = await refExists(git, remoteRef);
    if (!mapped || !remotePresent) await fetchRequestedBranch(git, branch, !remotePresent);
    if (!await refExists(git, localRef)) await git.checkout(['-b', branch, mapped ? '--track' : '--no-track', remoteRef]);
    else await git.checkout([branch, '--']);
    if ((await git.raw(['symbolic-ref', 'HEAD'])).trim() !== localRef) throw new Error(`Could not check out requested branch ${branch}`);
}

async function finishNewRepoClone(repoGit: SimpleGit, { localRepoPath, opts }: UpdateExistingRepoParams): Promise<void> {
    const { repoUrl, owner, repoName, authToken, baseBranch } = opts;
    await configureGcWorktreePrune(repoGit);
    const effectiveBranch = baseBranch && baseBranch !== 'HEAD' ? baseBranch : undefined;
    let targetBranch = effectiveBranch || 'main';
    // Recheck local and remote refs under the preparation gate: the remote may
    // have acquired history since the earlier clone-options probe.
    const wasEmpty = await ensureSeedCommitIfEmpty(repoGit, { localRepoPath, owner, repoName, defaultBranch: targetBranch, authToken, repoUrl });

    if (!wasEmpty) {
        try {
            await repoGit.raw(['remote', 'set-head', 'origin', '--auto']);
        } catch {
            // Non-fatal
        }
        if (!effectiveBranch) targetBranch = await detectDefaultBranch(repoGit, owner, repoName);
        try {
            if (effectiveBranch) await checkoutRequestedBranch(repoGit, effectiveBranch);
            else await repoGit.checkout([targetBranch, '--']);
            logger.info({ repo: `${owner}/${repoName}`, branch: targetBranch, isBaseBranch: !!effectiveBranch }, 'Checked out target branch after clone');
        } catch (checkoutError) {
            // An empty-remote probe may have raced an initial push. Do not
            // silently return a checkout on the wrong explicit base branch.
            if (effectiveBranch) throw checkoutError;
            logger.warn({ repo: `${owner}/${repoName}`, branch: targetBranch, error: (checkoutError as Error).message }, 'Failed to checkout target branch after clone');
        }
    }
    logger.info({ repo: `${owner}/${repoName}`, path: localRepoPath, shallow: !!GIT_SHALLOW_CLONE_DEPTH, baseBranch: effectiveBranch || 'default', wasEmpty }, 'Repository cloned successfully');
}

async function ensureRepoClonedInternal(opts: EnsureRepoClonedOptions): Promise<string> {
    const { owner, repoName, repoUrl } = opts;
    assertGitHubRepositoryUrl(repoUrl, owner, repoName);
    const localRepoPath = getRepoPath(owner, repoName);

    try {
        if (await fs.pathExists(path.join(localRepoPath, ".git"))) {
            await updateExistingRepo({ localRepoPath, opts });
        } else {
            await cloneNewRepo({ localRepoPath, opts });
        }
        return localRepoPath;
    } catch (error) {
        handleError(error, `Failed to clone/fetch repository ${owner}/${repoName}`);
        throw error;
    }
}

interface IssueInfo {
    issueId: number | string;
    issueTitle: string;
    owner: string;
    repoName: string;
}

interface CreateWorktreeOptions {
    baseBranch?: string | null;
    octokit?: InstanceType<typeof Octokit> | null;
    modelName?: string | null;
    /**
     * Start from this already-resolved commit of `branch` (for example, the commit the
     * repository workflow policy was read from) instead of the branch's latest head.
     * Creation fails when the worktree resolves to another branch or the commit is not on
     * it, so the run never applies policy from one commit to another commit's code.
     */
    startRevision?: { branch: string; revision: string } | null;
    /**
     * Continue this already-pushed work branch (a replacement attempt) instead of
     * creating a new one. Falls back to a fresh branch when it no longer exists.
     */
    reuseBranch?: string | null;
}

export interface WorktreeResult {
    worktreePath: string;
    branchName: string;
}

export type WorktreeInfo = WorktreeResult;

/**
 * Hooks, instructions and validation were read from `startRevision`. Starting anywhere
 * else would apply that policy to code it was not read from, so a base that moved away
 * from it (force-push, a branch that appeared after the policy fell back to the default
 * branch) stops preparation; a retry reads the policy again from the current base.
 */
async function resolveIssueStartPoint(
    git: SimpleGit, issueId: number | string, baseBranch: string, startRevision: CreateWorktreeOptions['startRevision'],
): Promise<string> {
    const branchHead = `origin/${baseBranch}`;
    if (!startRevision) return branchHead;
    const unusable = (reason: string) => new Error(`Cannot start issue ${issueId} from repository workflow revision ${startRevision.revision} `
        + `(read from '${startRevision.branch}'): ${reason}. The base branch changed after the workflow policy was read.`);
    if (startRevision.branch !== baseBranch) throw unusable(`the worktree base branch is '${baseBranch}'`);
    if (!/^[0-9a-f]{40,64}$/i.test(startRevision.revision)) throw unusable('it is not a commit id');
    // `merge-base --is-ancestor` reports "no" only through its exit code, which
    // simple-git does not reject without stderr; compare the merge base instead.
    let onBranch = false;
    try {
        // Pin the fetched head without walking it: the policy commit is the one
        // checked out, and its closure is verified before the branch is created.
        const fetched = (await git.raw(['rev-parse', '--verify', '--end-of-options', branchHead])).trim();
        const provesAncestry = async () => {
            const commit = (await git.revparse([`${startRevision.revision}^{commit}`])).trim();
            return (await git.raw(['merge-base', commit, fetched])).trim() === commit;
        };
        try {
            onBranch = await provesAncestry();
        } catch (error) {
            // Only commits missing from the branch history prevent the proof.
            if (!await ensureCommitHistory(git, fetched, `refs/remotes/${branchHead}`)) throw error;
            onBranch = await provesAncestry();
        }
    } catch (error) {
        if (error instanceof RepositoryRepairRequiredError) throw error;
        logger.warn({ baseBranch, startRevision: startRevision.revision, error: (error as Error).message }, 'Requested start revision could not be resolved');
    }
    if (!onBranch) throw unusable(`it is not on the fetched '${baseBranch}' branch`);
    return startRevision.revision;
}

/**
 * Fetches a previously pushed work branch so a replacement attempt continues it.
 * Returns its remote-tracking start point, or null when it cannot be used.
 */
async function fetchReusableBranch(git: SimpleGit, branch: string): Promise<string | null> {
    try {
        await git.raw(['check-ref-format', '--branch', branch]);
        await configureGitRemoteAuthentication(git);
        await fetchWithObjectRecovery(git, () => git.raw(['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]), branch);
        logger.info({ branch }, 'Continuing the pushed work branch of the replaced attempt');
        return `origin/${branch}`;
    } catch (error) {
        if (error instanceof RepositoryRepairRequiredError) throw error;
        logger.warn({ branch, error: (error as Error).message }, 'Pushed work branch of the replaced attempt is unavailable; starting a fresh branch');
        return null;
    }
}

interface IssueWorktreePlan {
    branchName: string;
    worktreePath: string;
}

/** Internal staged caller must carry the fence of its exact admitted attempt. */
interface IssueWorktreeAuthority {
    database: Knex;
    owner: WorktreeOwnerFence;
}
type ReservedIssueWorktree = { plan: IssueWorktreePlan; authority: IssueWorktreeAuthority };

function planIssueWorktree(issueInfo: IssueInfo, modelName: CreateWorktreeOptions['modelName']): IssueWorktreePlan {
    const { issueId, issueTitle, owner, repoName } = issueInfo;
    const sanitizedTitle = issueTitle.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').substring(0, 25);
    const randomString = Math.random().toString(36).substring(2, 5);
    const now = new Date();
    const shortTimestamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
    const safeModelName = modelName ? sanitizeGeneratedNameComponent(modelName, 'model') : null;
    const branchModelPrefix = safeModelName ? `${safeModelName}-` : '';
    const branchName = `${issueId}/${branchModelPrefix}${sanitizedTitle}-${shortTimestamp}-${randomString}`;
    const modelSuffix = safeModelName ? `-${safeModelName}` : '';
    const worktreeDirName = `issue-${issueId}-${shortTimestamp}${modelSuffix}-${randomString}`;
    return { branchName, worktreePath: getWorktreePath(owner, repoName, worktreeDirName) };
}

export async function createWorktreeForIssue(localRepoPath: string, issueInfo: IssueInfo, options: CreateWorktreeOptions = {}): Promise<WorktreeResult> {
    assertRepositoryClonePath(localRepoPath, CLONES_BASE_PATH, issueInfo.owner, issueInfo.repoName);
    return repositoryStorageLifecycle.use(() => withRepositoryPreparation(createHooklessGit(localRepoPath),
        () => createWorktreeForIssueInternal(localRepoPath, issueInfo, options)));
}

async function reserveIssueDestination({ plan, authority }: ReservedIssueWorktree): Promise<void> {
    if (!await reserveWorktreePath(authority.database, authority.owner, getWorktreesRoot(), plan.worktreePath)) {
        throw new Error('Issue worktree authority reservation refused; checkout was not acquired');
    }
}

/**
 * Staged ordinary-issue creator boundary, deliberately NOT called by the worker yet.
 * No environment switch or implicit fallback: a supplied exact attempt fence must
 * reserve the actual generated path durably before any checkout/clone preparation.
 * Retain its pin on every failure, as no verified runtime/host release exists here.
 * Replacement branches need their own audit; never route them through this boundary.
 */
export async function createReservedWorktreeForIssue(localRepoPath: string, issueInfo: IssueInfo,
    options: CreateWorktreeOptions, authority: IssueWorktreeAuthority): Promise<WorktreeResult> {
    assertRepositoryClonePath(localRepoPath, CLONES_BASE_PATH, issueInfo.owner, issueInfo.repoName);
    if (authority?.owner?.kind !== 'attempt' || options.reuseBranch) {
        throw new Error('Reserved worktree creation requires an ordinary issue attempt');
    }
    const stagedOptions = { ...options, reuseBranch: null };
    const reserved = { plan: planIssueWorktree(issueInfo, stagedOptions.modelName),
        authority: { database: authority.database, owner: { ...authority.owner } } };
    return repositoryStorageLifecycle.use(async () => {
        await reserveIssueDestination(reserved);
        return withRepositoryPreparation(createHooklessGit(localRepoPath), () => createWorktreeForIssueInternal(localRepoPath, issueInfo, stagedOptions, reserved));
    });
}

/** Existing directories, including empty ones, and missing-but-registered paths are never reclaimed here. */
async function assertUnoccupiedIssueDestination(git: SimpleGit, worktreePath: string): Promise<void> {
    try {
        await fs.lstat(worktreePath);
        throw new Error('Reserved issue worktree destination already exists; retained without cleanup');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const listing = await git.raw(['worktree', 'list', '--porcelain', '-z']);
    const foldedPath = worktreePath.toLowerCase();
    if (listing.split('\0').some(entry => entry.startsWith('worktree ') && path.resolve(entry.slice(9)).toLowerCase() === foldedPath)) {
        throw new Error('Reserved issue worktree destination already registered; retained without cleanup');
    }
}

async function acquireReservedIssueDirectory(git: SimpleGit, reserved?: ReservedIssueWorktree): Promise<void> {
    if (!reserved) return;
    // Revalidate the exact fence and canonical path after awaited preparation.
    // Exclusive mkdir refuses a path that appeared since the first check;
    // the empty directory is then attached by Git. Never remove a remnant.
    await reserveIssueDestination(reserved);
    await assertUnoccupiedIssueDestination(git, reserved.plan.worktreePath);
    await fs.mkdir(reserved.plan.worktreePath);
}

async function createWorktreeForIssueInternal(localRepoPath: string, issueInfo: IssueInfo,
    options: CreateWorktreeOptions, reserved?: ReservedIssueWorktree): Promise<WorktreeResult> {
    const { issueId, owner, repoName } = issueInfo;
    const { baseBranch = null, octokit = null, modelName = null, startRevision = null, reuseBranch = null } = options;
    assertRepositoryClonePath(localRepoPath, CLONES_BASE_PATH, owner, repoName);

    const plan = reserved?.plan ?? planIssueWorktree(issueInfo, modelName);
    let { branchName } = plan;
    const { worktreePath } = plan;

    try {
        const git: SimpleGit = createHooklessGit(localRepoPath);

        if (reserved) {
            await assertUnoccupiedIssueDestination(git, worktreePath);
        } else if (await fs.pathExists(worktreePath)) {
            logger.warn({ worktreePath, issueId }, 'Worktree path already exists. Removing existing worktree...');
            await cleanupWorktree(localRepoPath, worktreePath, branchName);
        }

        await fs.ensureDir(path.dirname(worktreePath));

        let resolvedBaseBranch = baseBranch;
        if (!resolvedBaseBranch) {
            resolvedBaseBranch = await detectDefaultBranch(git, owner, repoName, octokit);
            logger.info({ repo: `${owner}/${repoName}`, detectedBranch: resolvedBaseBranch }, 'Auto-detected default branch');
        } else {
            try {
                await git.revparse([`origin/${resolvedBaseBranch}`]);
                logger.info({ repo: `${owner}/${repoName}`, specifiedBranch: resolvedBaseBranch }, 'Using specified base branch');
            } catch (branchError) {
                logger.warn({ repo: `${owner}/${repoName}`, specifiedBranch: resolvedBaseBranch, error: (branchError as Error).message }, 'Specified branch not found, detecting default branch');
                resolvedBaseBranch = await detectDefaultBranch(git, owner, repoName, octokit);
            }
        }

        logger.info({ localRepoPath, worktreePath, branchName, baseBranch: resolvedBaseBranch, issueId }, 'Creating Git worktree...');

        // Worktree registrations are retained: they can protect detached history,
        // including checkouts whose directories are temporarily unavailable.

        const reusedStartPoint = reuseBranch ? await fetchReusableBranch(git, reuseBranch) : null;
        if (reusedStartPoint) {
            branchName = reuseBranch!;
        } else {
            await cleanupExistingBranch(git, branchName);
        }
        // Use explicit refspec to ensure remote tracking ref is updated
        // Simple `git fetch origin <branch>` may only update FETCH_HEAD without
        // updating refs/remotes/origin/<branch> in some git configurations
        try {
            await configureGitRemoteAuthentication(git);
            await fetchWithObjectRecovery(git, () => git.raw(['fetch', 'origin', `+refs/heads/${resolvedBaseBranch}:refs/remotes/origin/${resolvedBaseBranch}`, '--prune']), resolvedBaseBranch);
            logger.debug({ baseBranch: resolvedBaseBranch }, 'Fetched latest changes for base branch with explicit refspec');
        } catch (fetchError) {
            if (fetchError instanceof RepositoryRepairRequiredError) throw fetchError;
            const fetchErrorMessage = (fetchError as Error).message;
            // Check if this is an empty repository error (no branches exist)
            // This shouldn't happen normally since ensureRepoCloned creates seed commits for empty repos
            if (fetchErrorMessage.includes("couldn't find remote ref") || fetchErrorMessage.includes('does not appear to be a git repository')) {
                logger.warn({ repo: `${owner}/${repoName}`, branch: resolvedBaseBranch, error: fetchErrorMessage }, 'Repository appears to be empty - seed commit may have failed');
                throw new Error(`Repository ${owner}/${repoName} appears to be empty or the branch '${resolvedBaseBranch}' does not exist. The system attempted to initialize it but may have failed. Please check if the repository was properly seeded.`);
            }
            throw fetchError;
        }

        const startPoint = reusedStartPoint ?? await resolveIssueStartPoint(git, issueId, resolvedBaseBranch, startRevision);

        await acquireReservedIssueDirectory(git, reserved);
        await addWorktreeWithoutTracking(
            git,
            worktreePath,
            branchName,
            { startPoint, resetBranch: Boolean(reusedStartPoint) },
        );
        await setupWorktreePermissions(worktreePath, branchName, issueId);
        await addToSafeDirectories(git, worktreePath, localRepoPath, { branchName, issueId });

        logger.info({ worktreePath, branchName, issueId }, 'Git worktree created successfully');

        return { worktreePath, branchName };

    } catch (error) {
        handleError(error, `Failed to create worktree for issue ${issueId}`);
        throw error;
    }
}

interface IssueRef {
    repoOwner: string;
    repoName: string;
}

export function getRepoUrl(issue: IssueRef): string {
    return `https://github.com/${issue.repoOwner}/${issue.repoName}.git`;
}

export { cleanupWorktree, cleanupExpiredWorktrees, safePruneWorktrees, createWorktreeFromExistingBranch, ensureBranchAndPush, pushBranch, commitChanges, detectDefaultBranch, getRepoConfigKey, listRepositoryBranchConfigurations };
export { fetchLatestChanges };
export type { FetchLatestChangesOptions, FetchLatestChangesResult };
export type { CommitResult } from './commitOperations.js';
