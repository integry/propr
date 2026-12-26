import { SimpleGit } from 'simple-git';
import fs from 'fs-extra';
import path from 'path';
import logger from '../utils/logger.js';
import { configureGitAuthentication, setupAuthenticatedRemote, redactAuthenticatedGitUrl } from './repoBranching.js';
import { AI_COMMIT_AUTHOR } from './commitOperations.js';
import { createHooklessGit } from './hooklessGit.js';

export interface SeedCommitOptions {
    localRepoPath: string;
    owner: string;
    repoName: string;
    defaultBranch: string;
    authToken: string;
    repoUrl: string;
}

const DEFAULT_README = (repoName: string) => `# ${repoName}

Welcome to ${repoName}! This repository was initialized automatically.

## Getting Started

Add your project files and documentation here.
`;

const DEFAULT_GITIGNORE = `# Dependencies
node_modules/
vendor/

# Build outputs
dist/
build/
*.log

# Environment files
.env
.env.local

# IDE
.idea/
.vscode/
*.swp
*.swo

# OS
.DS_Store
Thumbs.db
`;

/**
 * Return true only when the local repository provably has at least one commit
 * reachable from any ref. A thrown git error is NOT treated as "empty": it is
 * propagated so that a transient failure (e.g. lock contention in the shared
 * clone) can never be mistaken for an empty repo and trigger a destructive
 * seed commit. See the mcptest 22cb898 incident.
 */
async function localRepoHasCommits(git: SimpleGit): Promise<boolean> {
    const revList = await git.raw(['rev-list', '-n', '1', '--all']);
    return revList.trim().length > 0;
}

/** List all advertised refs with the existing authenticated Git transport. */
export async function listRemoteRefs(repoUrl: string, authToken: string): Promise<Set<string>> {
    const git = createHooklessGit();
    configureGitAuthentication(git, authToken);
    try {
        // Only Git's record delimiters are removable; Unicode whitespace may
        // be part of a valid advertised ref (including the last ref in output).
        const output = (await git.raw(['ls-remote', repoUrl])).replace(/\r?\n$/, '');
        const refs = new Set<string>();
        if (output) for (const line of output.split(/\r?\n/)) {
            const [hash, ref, extra] = line.split('\t');
            if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(hash) || !ref || extra !== undefined ||
                [...ref].some(char => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127 || char === '\uFFFD')) {
                throw new Error('Invalid remote reference listing');
            }
            refs.add(ref);
        }
        return refs;
    } catch (error) {
        throw new Error(redactAuthenticatedGitUrl((error as Error).message));
    }
}

/** A successful listing with no refs is required before seeding. Tags count too. */
async function remoteHasAnyRefs(repoUrl: string, authToken: string): Promise<boolean> {
    return (await listRemoteRefs(repoUrl, authToken)).size > 0;
}

/**
 * Return true when HEAD resolves to an existing commit. Used as a final guard:
 * we must never seed on top of real history.
 */
async function headPointsAtCommit(git: SimpleGit): Promise<boolean> {
    const head = await git.raw(['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => '');
    return head.trim().length > 0;
}

/**
 * Check if a repository is empty (has no commits) and create a seed commit if needed.
 * This allows the system to work with newly created empty repositories.
 */
export async function ensureSeedCommitIfEmpty(
    git: SimpleGit,
    options: SeedCommitOptions
): Promise<boolean> {
    const { localRepoPath, owner, repoName, defaultBranch, authToken, repoUrl } = options;
    const mutationGit = createHooklessGit(localRepoPath);
    try {
        if (await localRepoHasCommits(git)) {
            return false;
        }

        // The local clone looks empty, but a transient/partial local state can
        // present as empty while the remote actually has history. Never perform
        // the destructive seed unless the remote is confirmed empty too.
        if (await remoteHasAnyRefs(repoUrl, authToken)) {
            logger.warn({ repo: `${owner}/${repoName}` }, 'Local clone appears empty but remote has refs; skipping seed commit to avoid overwriting existing history');
            return false;
        }

        // Final safety net: if HEAD already resolves to a commit, the repo is not
        // empty regardless of what the checks above concluded. Refuse to seed.
        if (await headPointsAtCommit(git)) {
            logger.warn({ repo: `${owner}/${repoName}` }, 'HEAD resolves to an existing commit; refusing to create a seed commit on top of existing history');
            return false;
        }

        logger.info({ repo: `${owner}/${repoName}` }, 'Empty repository detected, creating seed commit...');

        const readmePath = path.join(localRepoPath, 'README.md');
        await fs.writeFile(readmePath, DEFAULT_README(repoName));

        const gitignorePath = path.join(localRepoPath, '.gitignore');
        await fs.writeFile(gitignorePath, DEFAULT_GITIGNORE);

        await mutationGit.addConfig('user.email', AI_COMMIT_AUTHOR.email);
        await mutationGit.addConfig('user.name', AI_COMMIT_AUTHOR.name);

        await mutationGit.checkoutLocalBranch(defaultBranch);
        await mutationGit.add([readmePath, gitignorePath]);
        await mutationGit.commit('Initial commit\n\nRepository initialized by ProPR to enable AI-assisted development.');

        await setupAuthenticatedRemote(mutationGit, repoUrl, authToken);
        // A shallow clone of a ref-less remote has no fetch refspec yet. Set
        // the seeded branch's tracking mapping so later worktrees can use origin/<branch>.
        if (!(await mutationGit.getConfig('remote.origin.fetch')).values.length) {
            await mutationGit.addConfig('remote.origin.fetch', `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`);
        }
        await mutationGit.push(['--set-upstream', 'origin', defaultBranch]);

        logger.info({ repo: `${owner}/${repoName}`, branch: defaultBranch }, 'Seed commit created and pushed successfully');
        return true;
    } catch (error) {
        logger.error({ repo: `${owner}/${repoName}`, error: (error as Error).message }, 'Failed to create seed commit');
        throw new Error(`Failed to initialize empty repository ${owner}/${repoName}: ${(error as Error).message}`);
    }
}
