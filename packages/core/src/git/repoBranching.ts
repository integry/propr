import { SimpleGit } from 'simple-git';
import logger from '../utils/logger.js';
import { handleError } from '../utils/errorHandler.js';
import { withRetry, retryConfigs } from '../utils/retryHandler.js';
import { getAuthenticatedOctokit, getGitHubInstallationToken } from '../auth/githubAuth.js';
import { createHooklessGit } from './hooklessGit.js';
import { redactAuthenticatedGitUrl } from './redactGitUrl.js';
import { GitLockContentionError, GitLockRetryOptions, serializeSharedConfigWrite, withGitLockRetry } from './configLock.js';

export { redactAuthenticatedGitUrl };

interface InstallationAuth {
    token: string;
}

// simple-git guards every GIT_* variable and these non-prefixed ones. Any of
// them in an explicit `.env()` that is not allowed by createHooklessGit fails
// the command, so none of them may be inherited from the worker process.
const GUARDED_NON_GIT_ENVIRONMENT = new Set(['editor', 'pager', 'prefix', 'ssh_askpass', 'visual']);

function isGuardedGitEnvironmentKey(key: string): boolean {
    const normalized = key.toLowerCase().trim();
    return normalized.startsWith('git_') || GUARDED_NON_GIT_ENVIRONMENT.has(normalized);
}

/** Keep worker write credentials out of every filesystem visible to agents. */
export function configureGitAuthentication(git: SimpleGit, authToken: string): void {
    // Worker git commands are non-interactive and must not inherit pager,
    // editor, credential, config or SSH overrides from the worker environment.
    // In particular, npm scripts inject EDITOR even when the shell leaves it unset.
    const environment = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !isGuardedGitEnvironmentKey(key)),
    );

    git.env({
        ...environment,
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'credential.helper',
        GIT_CONFIG_VALUE_0: '',
        GIT_CONFIG_KEY_1: 'http.https://github.com/.extraheader',
        GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${authToken}`).toString('base64')}`,
    });
}

export async function configureGitRemoteAuthentication(git: SimpleGit, token?: string, remoteName = 'origin'): Promise<void> {
    if (token) { configureGitAuthentication(git, token); return; }
    const remoteUrl = remoteName.startsWith('https://')
        ? remoteName : (await git.getConfig(`remote.${remoteName}.url`)).value;
    // A legacy URL can be scrubbed after getConfig returns. Authenticate it too
    // so this command never depends on credentials remaining in shared config.
    if (remoteUrl && /^https:\/\/(?:[^/]+@)?github\.com\//.test(remoteUrl)) {
        configureGitAuthentication(git, await getGitHubInstallationToken());
    }
}

async function originUrlIsCurrent(git: SimpleGit, repoUrl: string): Promise<boolean> {
    const { values } = await git.getConfig('remote.origin.url');
    return values.length === 1 && values[0] === repoUrl;
}

/**
 * Authenticate this command through its own environment and make sure the
 * shared clone's origin is the clean repository URL. The shared config is only
 * written when it differs (for example, a legacy credential-bearing URL that
 * must be scrubbed), so parallel workers preparing the same clone do not
 * contend on `.git/config.lock` for a no-op rewrite.
 */
export async function setupAuthenticatedRemote(git: SimpleGit, repoUrl: string, authToken: string, lockRetry?: GitLockRetryOptions): Promise<void> {
    configureGitAuthentication(git, authToken);
    try {
        if (await originUrlIsCurrent(git, repoUrl)) return;
        await serializeSharedConfigWrite(git, () => withGitLockRetry('updating remote.origin.url', async () => {
            // Another worker may have written the same URL while this one waited.
            if (await originUrlIsCurrent(git, repoUrl)) return;
            await git.remote(['set-url', 'origin', repoUrl]);
        }, lockRetry));
    } catch (error) {
        if (error instanceof GitLockContentionError) throw error;
        throw new Error(redactAuthenticatedGitUrl((error as Error).message));
    }
}

interface EnsureBranchAndPushOptions {
    repoUrl?: string;
    authToken?: string;
    tokenRefreshFn?: () => Promise<string>;
    correlationId?: string;
}

export async function ensureBranchAndPush(worktreePath: string, branchName: string, baseBranch: string, options: EnsureBranchAndPushOptions = {}): Promise<void> {
    const { repoUrl, authToken, tokenRefreshFn, correlationId } = options;

    const pushOperation = async (currentToken: string | undefined): Promise<void> => {
        const git: SimpleGit = createHooklessGit(worktreePath);

        if (repoUrl && currentToken) await setupAuthenticatedRemote(git, repoUrl, currentToken);
        else await configureGitRemoteAuthentication(git, currentToken);

        logger.info({ worktreePath, branchName, baseBranch }, 'Ensuring branch is properly set up and pushed...');

        const currentBranch = await git.revparse(['--abbrev-ref', 'HEAD']);
        const actualBranch = currentBranch.trim();

        if (actualBranch !== branchName) {
            logger.warn({ worktreePath, currentBranch: actualBranch, expectedBranch: branchName }, 'Branch mismatch detected, attempting to checkout correct branch');

            const branches = await git.branchLocal();
            logger.debug({ worktreePath, branchName, branchExists: branches.all.includes(branchName), localBranches: branches.all, currentBranch: branches.current }, 'Checking local branches before checkout');

            await git.checkout(branchName);

            const newBranch = await git.revparse(['--abbrev-ref', 'HEAD']);
            const checkedOutBranch = newBranch.trim();
            logger.info({ worktreePath, previousBranch: actualBranch, newBranch: checkedOutBranch, expectedBranch: branchName, checkoutSuccess: checkedOutBranch === branchName }, 'Branch checkout completed');

            if (checkedOutBranch !== branchName) {
                throw new Error(`Failed to checkout branch '${branchName}', still on '${checkedOutBranch}'`);
            }
        }

        try {
            const diffResult = await git.raw(['diff', '--name-only', `origin/${baseBranch}...HEAD`]);
            if (!diffResult.trim()) {
                logger.warn({ branchName, baseBranch }, 'No changes detected between branch and base');
            } else {
                const changedFiles = diffResult.trim().split('\n').filter((f: string) => f);
                logger.info({ branchName, baseBranch, changedFiles: changedFiles.length }, 'Changes detected, proceeding with push');
            }
        } catch (diffError) {
            logger.debug({ error: (diffError as Error).message }, 'Could not check diff, proceeding anyway');
        }

        // Every ProPR push names its remote and branch explicitly. Avoid
        // writing branch tracking state into the shared clone config, where
        // parallel worktrees would contend on `.git/config.lock`.
        await git.push(['origin', branchName]);
        logger.info({ branchName, baseBranch, worktreePath }, 'Branch successfully pushed to remote');
    };

    try {
        let currentToken = authToken;

        await withRetry(
            async () => {
                try {
                    await pushOperation(currentToken);
                } catch (error) {
                    if (tokenRefreshFn && isAuthenticationError(error)) {
                        logger.info({ correlationId, worktreePath, branchName }, 'Authentication error detected, attempting to refresh token');

                        try {
                            const refreshedToken = await tokenRefreshFn();
                            if (refreshedToken && refreshedToken !== currentToken) {
                                currentToken = refreshedToken;
                                logger.info({ correlationId }, 'Token refreshed successfully, retrying push');
                            }
                        } catch (refreshError) {
                            logger.error({ correlationId, error: (refreshError as Error).message }, 'Failed to refresh token');
                        }
                    }
                    throw error;
                }
            },
            { ...retryConfigs.gitPush, correlationId },
            `Git push for branch ${branchName}`
        );

    } catch (error) {
        logger.error({ error: (error as Error).message, branchName, baseBranch, worktreePath }, 'Failed to ensure branch and push');
        throw error;
    }
}

export interface PushBranchOptions {
    repoUrl?: string;
    authToken?: string;
    remote?: string;
    rebaseOnNonFastForward?: boolean;
}

export interface PushBranchResult {
    rebased: boolean;
    commitHash?: string;
}

function isAuthenticationError(error: unknown): boolean {
    const message = (error as Error).message || '';
    return /Authentication failed|Invalid username or token|could not read (?:Username|Password) for ['"]https:\/\/github\.com(?:\/|['"])/i.test(message);
}

function isNonFastForwardPushError(error: unknown): boolean {
    const message = (error as Error).message || '';
    return message.includes('[rejected] (fetch first)')
        || message.includes('non-fast-forward')
        || message.includes('Updates were rejected because the remote contains work that you do not');
}

async function getHeadCommitHash(git: SimpleGit): Promise<string | undefined> {
    try {
        return (await git.revparse(['HEAD'])).trim();
    } catch {
        return undefined;
    }
}

export async function pushBranch(worktreePath: string, branchName: string, options: PushBranchOptions = {}): Promise<PushBranchResult> {
    const { repoUrl, authToken, remote = 'origin', rebaseOnNonFastForward = false } = options;

    const git = createHooklessGit(worktreePath);

    const performPush = async (token: string | undefined): Promise<void> => {
        if (repoUrl && token) await setupAuthenticatedRemote(git, repoUrl, token);
        else await configureGitRemoteAuthentication(git, token, remote);

        try {
            const currentBranch = await git.revparse(['--abbrev-ref', 'HEAD']);
            logger.debug({ worktreePath, currentBranch: currentBranch.trim(), expectedBranch: branchName }, 'Current branch in worktree');

            if (currentBranch.trim() !== branchName) {
                logger.warn({ worktreePath, currentBranch: currentBranch.trim(), expectedBranch: branchName }, 'Branch mismatch detected, attempting to checkout correct branch');

                const branches = await git.branchLocal();
                logger.debug({ worktreePath, branchName, branchExists: branches.all.includes(branchName), localBranches: branches.all, currentBranch: branches.current }, 'Checking local branches before checkout');

                await git.checkout(branchName);

                const newBranch = await git.revparse(['--abbrev-ref', 'HEAD']);
                logger.info({ worktreePath, previousBranch: currentBranch.trim(), newBranch: newBranch.trim(), expectedBranch: branchName, checkoutSuccess: newBranch.trim() === branchName }, 'Branch checkout completed');
            }
        } catch (branchCheckError) {
            logger.warn({ error: (branchCheckError as Error).message }, 'Failed to verify current branch, proceeding with push anyway');
        }

        await git.push([remote, branchName]);
    };

    const rebaseOntoRemoteAndPush = async (token: string | undefined, originalError: unknown): Promise<PushBranchResult> => {
        logger.info({ worktreePath, branchName, remote }, 'Push rejected because remote branch advanced; rebasing local work onto latest remote head');

        try {
            await git.raw(['fetch', remote, `+refs/heads/${branchName}:refs/remotes/${remote}/${branchName}`]);
            await git.raw(['rebase', `${remote}/${branchName}`]);
        } catch (rebaseError) {
            try {
                await git.raw(['rebase', '--abort']);
            } catch {
                // Ignore abort failures; the rebase error below is the actionable failure.
            }
            const originalMessage = redactAuthenticatedGitUrl((originalError as Error).message || '');
            const rebaseMessage = redactAuthenticatedGitUrl((rebaseError as Error).message || '');
            throw new Error(`Push was rejected because ${remote}/${branchName} advanced, and automatic rebase failed.\n\nOriginal push error:\n${originalMessage}\n\nRebase error:\n${rebaseMessage}`);
        }

        await performPush(token);
        const commitHash = await getHeadCommitHash(git);
        logger.info({ worktreePath, branchName, remote, commitHash }, 'Branch pushed to remote successfully after rebase');
        return { rebased: true, commitHash };
    };

    const performPushWithRebaseFallback = async (token: string | undefined): Promise<PushBranchResult | undefined> => {
        try {
            await performPush(token);
            return undefined;
        } catch (pushError) {
            if (isNonFastForwardPushError(pushError) && rebaseOnNonFastForward) {
                return await rebaseOntoRemoteAndPush(token, pushError);
            }
            throw pushError;
        }
    };

    try {
        await performPush(authToken);
        logger.info({ worktreePath, branchName, remote }, 'Branch pushed to remote successfully');
        return { rebased: false, commitHash: await getHeadCommitHash(git) };
    } catch (error) {
        if (isNonFastForwardPushError(error) && rebaseOnNonFastForward) {
            try {
                return await rebaseOntoRemoteAndPush(authToken, error);
            } catch (retryError) {
                handleError(retryError, `Failed to push branch ${branchName} from worktree ${worktreePath} after rebase`);
                throw retryError;
            }
        }

        if (isAuthenticationError(error)) {
            logger.info({ worktreePath, branchName }, 'Authentication error detected, attempting to refresh token');
            try {
                const freshOctokit = await getAuthenticatedOctokit();
                const freshAuth = await (freshOctokit as unknown as { auth: (opts: { type: string; refresh: boolean }) => Promise<InstallationAuth> }).auth({ type: "installation", refresh: true });
                const rebasedResult = await performPushWithRebaseFallback(freshAuth.token);
                if (rebasedResult) return rebasedResult;
                logger.info({ worktreePath, branchName, remote }, 'Branch pushed to remote successfully after token refresh');
                return { rebased: false, commitHash: await getHeadCommitHash(git) };
            } catch (retryError) {
                handleError(retryError, `Failed to push branch ${branchName} from worktree ${worktreePath} after token refresh`);
                throw retryError;
            }
        } else {
            handleError(error, `Failed to push branch ${branchName} from worktree ${worktreePath}`);
            throw error;
        }
    }
}

export interface PinnedMergePushOptions {
    expectedRemoteHead: string;
    mergeHead: string;
    repoUrl?: string;
    authToken?: string;
    remote?: string;
    /** Optional caller ownership check after local validation and auth, before Git sends. */
    beforePush?: () => Promise<void>;
}

/**
 * Publish a previously verified merge only if the remote still has the exact
 * parent that was reviewed. A plain push would accept a rewound ancestor.
 * The explicit lease below is just an atomic comparison: the exact source SHA
 * must be a strict descendant of the leased destination, so this path cannot
 * perform a non-fast-forward update or create a missing branch.
 */
export async function pushPinnedMergeHead(
    worktreePath: string,
    branchName: string,
    options: PinnedMergePushOptions,
): Promise<PushBranchResult> {
    const { expectedRemoteHead, mergeHead, repoUrl, authToken, remote = 'origin', beforePush } = options;
    const commit = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
    if (!commit.test(expectedRemoteHead) || !commit.test(mergeHead) || mergeHead === expectedRemoteHead) {
        throw new Error('Invalid pinned merge publication.');
    }
    const git = createHooklessGit(worktreePath);
    const ref = `refs/heads/${branchName}`;
    await git.raw(['check-ref-format', ref]);
    const head = await git.revparse(['HEAD']);
    // Read literal object parents; replacement refs or local history grafts
    // must not turn a non-fast-forward into an apparently eligible update.
    const raw = await git.raw(['--no-replace-objects', 'cat-file', 'commit', mergeHead]);
    const headers = raw.split('\n\n', 1)[0].split('\n');
    const parents = headers.filter(line => line.startsWith('parent ')).map(line => line.slice(7));
    if (head.trim() !== mergeHead || parents.length !== 2 || !parents.includes(expectedRemoteHead)) {
        throw new Error('Pinned merge publication would not fast-forward the expected branch.');
    }
    return sendPinnedHead(git, ref, { expectedRemoteHead, mergeHead, repoUrl, authToken, remote, beforePush });
}

/** Publish a single follow-up commit only while its sole original parent is the remote head. */
export async function pushPinnedFollowupHead(worktreePath: string, branchName: string, options: PinnedMergePushOptions): Promise<PushBranchResult> {
    const { expectedRemoteHead, mergeHead } = options;
    const commit = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
    if (!commit.test(expectedRemoteHead) || !commit.test(mergeHead) || mergeHead === expectedRemoteHead) {
        throw new Error('Invalid pinned follow-up publication.');
    }
    const git = createHooklessGit(worktreePath);
    const ref = `refs/heads/${branchName}`;
    await git.raw(['check-ref-format', ref]);
    const raw = await git.raw(['--no-replace-objects', 'cat-file', 'commit', mergeHead]);
    const parents = raw.split('\n\n', 1)[0].split('\n').filter(line => line.startsWith('parent '));
    if ((await git.revparse(['HEAD'])).trim() !== mergeHead || parents.length !== 1 || parents[0] !== `parent ${expectedRemoteHead}`) {
        throw new Error('Pinned follow-up publication would not fast-forward the expected branch.');
    }
    return sendPinnedHead(git, ref, options);
}

async function sendPinnedHead(git: SimpleGit, ref: string, options: PinnedMergePushOptions): Promise<PushBranchResult> {
    const { expectedRemoteHead, mergeHead, repoUrl, authToken, remote = 'origin', beforePush } = options;
    if (repoUrl && authToken) await setupAuthenticatedRemote(git, repoUrl, authToken);
    else await configureGitRemoteAuthentication(git, authToken, remote);
    // Caller authority and the remote lease protect different things; the
    // authority read is not atomic with the remote receive-pack transaction.
    if (beforePush) await beforePush();
    // Compare under receive-pack, using an immutable source SHA, not a local ref.
    await git.raw(['push', '--no-follow-tags', `--force-with-lease=${ref}:${expectedRemoteHead}`, '--', remote, `${mergeHead}:${ref}`]);
    return { rebased: false, commitHash: mergeHead };
}
