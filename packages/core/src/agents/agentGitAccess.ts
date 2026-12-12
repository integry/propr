import { scopeFromGrant, revokeScopedGitHubToken, type InstallationGrant, type MintedGitHubToken, type ScopeRepository } from '../auth/githubTokenScope.js';
import { recordGitHubTokenScope } from '../auth/githubTokenScopeStore.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getAuthenticatedOctokit, type PaginatedOctokitInstance } from '../auth/githubAuth.js';
import { loadMonitoredReposStrict } from '../config/configManager.js';
import { assertGitHubRepositoryIdentity } from '../git/repositoryPaths.js';
import type { AgentConfig, AgentTaskOptions, AnalyzeOptions } from './types.js';
import { getAgentRuntime } from './runtime/registry.js';

export const AGENT_READ_PERMISSIONS = {
    contents: 'read', issues: 'read', pull_requests: 'read', metadata: 'read',
} as const;
const OPTIONAL_AGENT_READ_PERMISSIONS = ['checks', 'actions', 'statuses'] as const;

export function resolveContextRepositories(repository: string, setting: unknown): string[] | undefined {
    if (setting === undefined || setting === 'all') return undefined;
    if (setting !== 'none' && !Array.isArray(setting)) throw new Error('Context repositories must be all, none, or a list of owner/repository names');
    const repositories = [repository, ...(setting === 'none' ? [] : setting)];
    for (const name of repositories) {
        if (typeof name !== 'string' || name.split('/').length !== 2) throw new Error('Invalid context repository');
        const [owner, repo] = name.split('/');
        assertGitHubRepositoryIdentity(owner, repo);
    }
    return [...new Set(repositories.map(name => name.toLowerCase()))].sort();
}

/**
 * The repositories an agent working on `repository` may read, lowercased, or
 * undefined when its settings allow all of them. Every monitored entry for the
 * repository applies; conflicting branch entries never broaden the policy.
 */
export async function resolveEffectiveContextRepositories(repository: string): Promise<string[] | undefined> {
    const entries = (await loadMonitoredReposStrict()).filter(repo => repo.name.toLowerCase() === repository.toLowerCase());
    const policies = entries.map(entry => resolveContextRepositories(repository, entry.contextRepositories)).filter(value => value !== undefined);
    return policies.length ? policies.reduce((a, b) => a.filter(name => b.includes(name))) : undefined;
}

export function agentOwnsGit(options: Pick<AgentTaskOptions, 'executionMode' | 'environment'>): boolean {
    return options.executionMode === 'goal' && options.environment?.PROPR_GOAL_LAUNCH_STRATEGY === 'orchestrate';
}

/** Git settings every agent run receives: no stored credential helper, `gh` answers GitHub. */
export function agentGitCredentialEnvironment(): Array<{ name: string; value: string }> {
    return [
        { name: 'GIT_OPTIONAL_LOCKS', value: '0' },
        { name: 'GIT_CONFIG_COUNT', value: '2' },
        { name: 'GIT_CONFIG_KEY_0', value: 'credential.helper' },
        { name: 'GIT_CONFIG_VALUE_0', value: '' },
        { name: 'GIT_CONFIG_KEY_1', value: 'credential.https://github.com.helper' },
        { name: 'GIT_CONFIG_VALUE_1', value: '!gh auth git-credential' },
    ];
}

export function buildAgentGitCredentialArgs(): string[] {
    return agentGitCredentialEnvironment().flatMap(({ name, value }) => ['-e', `${name}=${value}`]);
}

export function buildAgentGitMountArgs(worktreePath: string, writable = false, readOnlyWorkspace = false): string[] {
    return [
        ...(!writable && !readOnlyWorkspace ? ['-v', `${path.join(worktreePath, '.git')}:/home/node/workspace/.git:ro`] : []),
        '-v', `/tmp/git-processor:/tmp/git-processor:${writable ? 'rw' : 'ro'}`,
    ];
}

/** Remove credentials left in clone configs by older workers before exposing them. */
async function scrubLegacyCloneCredentials(clonePath: string): Promise<void> {
    const configPath = path.join(clonePath, '.git', 'config');
    let config: string;
    try { config = await fs.readFile(configPath, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const clean = config.replace(/https:\/\/[^\s/@]+:[^\s/@]+@github\.com\//g, 'https://github.com/');
    if (clean !== config) {
        // Wait briefly for concurrent git writers, but never remove their lock.
        // Read again under our own lock so their completed edits are preserved.
        const lockPath = `${configPath}.lock`;
        const lock = await acquireConfigLock(lockPath);
        let published = false;
        try {
            const current = await fs.readFile(configPath, 'utf8');
            await lock.writeFile(current.replace(/https:\/\/[^\s/@]+:[^\s/@]+@github\.com\//g, 'https://github.com/'));
            await lock.chmod(0o644);
            await lock.close();
            await fs.rename(lockPath, configPath);
            published = true;
        } finally {
            await lock.close();
            if (!published) await fs.rm(lockPath, { force: true });
        }
    }
}

async function acquireConfigLock(lockPath: string): Promise<fs.FileHandle> {
    for (let attempt = 0; ; attempt++) {
        try { return await fs.open(lockPath, 'wx', 0o600); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 10) throw error;
            await delay(50);
        }
    }
}

async function visibleClonePaths(root: string, repositories?: string[]): Promise<string[]> {
    let owners;
    try { owners = await fs.readdir(root, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    const paths: string[] = [];
    for (const owner of owners.filter(entry => entry.isDirectory())) {
        for (const repo of await fs.readdir(path.join(root, owner.name), { withFileTypes: true })) {
            if (repo.isDirectory() && (!repositories || repositories.includes(`${owner.name}/${repo.name}`.toLowerCase()))) paths.push(path.join(root, owner.name, repo.name));
        }
    }
    return paths;
}

async function revokeFailedAgentToken(token: string, writable: boolean, repositoryRestricted: boolean): Promise<void> {
    // Octokit refreshes and coalesces unrestricted writes under the worker's
    // installation cache key. Neither a refresh nor a relay response proves
    // exclusive ownership of that token. Leave it to expire instead.
    if (writable && !repositoryRestricted) return;
    await revokeScopedGitHubToken(token).catch(() => undefined);
}

/** The same scoped mint path is used by all adapters and the live boundary test. */
export async function mintAgentGitHubToken(octokit: PaginatedOctokitInstance, writable = false, selected?: ScopeRepository[]): Promise<MintedGitHubToken> {
    // The unscoped worker token reports the installation's actual grants in both
    // own-App and relay mode. It is never passed to a read-only container.
    const granted = !writable ? (await octokit.auth({ type: 'installation' }) as { permissions?: Record<string, string> }).permissions : undefined;
    let requested = { ...AGENT_READ_PERMISSIONS, ...Object.fromEntries(
        OPTIONAL_AGENT_READ_PERMISSIONS.filter(key => ['read', 'write'].includes(granted?.[key] ?? '')).map(key => [key, 'read'])
    ) };
    const repositoryIds = selected?.map(repo => repo.id);
    const optionalRequested = OPTIONAL_AGENT_READ_PERMISSIONS.filter(key => key in requested);
    const mint = () => octokit.auth({
        type: 'installation', refresh: true,
        ...(!writable ? { permissions: requested } : {}),
        ...(repositoryIds ? { repositoryIds } : {}),
    }) as Promise<InstallationGrant>;
    let auth;
    try {
        auth = await mint();
    } catch (error) {
        // Grants may change after discovery (or while the worker token is cached).
        // Retry without optional reads only; never relax repository or required scope.
        if (writable || (error as { status?: number }).status !== 422
            || Object.keys(requested).length === Object.keys(AGENT_READ_PERMISSIONS).length) throw error;
        requested = { ...AGENT_READ_PERMISSIONS };
        auth = await mint();
    }
    try {
        if (!writable && (!auth.permissions || Object.keys(AGENT_READ_PERMISSIONS).some(key => auth.permissions![key] !== 'read') || Object.entries(auth.permissions).some(([key, value]) =>
            !(key in requested) || value !== 'read'))) {
            throw new Error('GitHub auth did not return a read-only agent token; refusing to launch');
        }
        const scope = await scopeFromGrant(auth, 'agent', selected, optionalRequested.filter(key => auth.permissions?.[key] !== 'read'));
        return { token: auth.token, scope };
    } catch (error) {
        await revokeFailedAgentToken(auth.token, writable, Boolean(repositoryIds?.length));
        throw error;
    }
}

/** Fork PR worktrees can link to a clone different from their issue repository. */
async function taskGitMetadataMount(worktreePath: string, clones: string[], writable: boolean): Promise<string[]> {
    let pointer: string;
    try { pointer = await fs.readFile(path.join(worktreePath, '.git'), 'utf8'); }
    catch (error) {
        if (['ENOENT', 'EISDIR'].includes((error as NodeJS.ErrnoException).code || '')) return [];
        throw error;
    }
    const match = /^gitdir: (.+)\s*$/.exec(pointer.trim());
    if (!match) throw new Error('Invalid task worktree git metadata pointer');
    const gitdir = path.resolve(worktreePath, match[1]);
    const common = path.dirname(path.dirname(gitdir));
    const root = path.resolve(process.env.GIT_CLONES_BASE_PATH || '/tmp/git-processor/clones');
    if (!common.startsWith(`${root}/`) || path.basename(common) !== '.git'
        || path.basename(path.dirname(gitdir)) !== 'worktrees') {
        throw new Error('Task git metadata is outside the managed clone directory');
    }
    if (clones.some(clone => common === path.join(clone, '.git'))) return [];
    // Only the task's git data, not an unlisted repository's working copy.
    await scrubLegacyCloneCredentials(path.dirname(common));
    return ['-v', `${common}:${common}:${writable ? 'rw' : 'ro'}`];
}

async function mintForRepositories(repository: string, repositories: string[] | undefined, writable: boolean): Promise<MintedGitHubToken> {
    const octokit = await getAuthenticatedOctokit();
    const resolved = repositories ? await Promise.all(repositories.map(async name => {
        const [owner, repo] = name.split('/');
        try {
            const { data } = await octokit.request('GET /repos/{owner}/{repo}', { owner, repo });
            return { id: data.id, fullName: data.full_name };
        } catch (cause) {
            throw new Error(`Cannot resolve contextRepositories entry "${name}" for ${repository}. Correct or remove the entry in repository settings, and ensure the App installation can access it.`, { cause });
        }
    })) : undefined;
    const selected = resolved && [...new Map(resolved.map(repo => [repo.id, repo])).values()];
    try { return await mintAgentGitHubToken(octokit, writable, selected); }
    catch (cause) {
        if (!repositories) throw cause;
        throw new Error(`Cannot mint agent token for ${repository} with contextRepositories: ${repositories.join(', ')}. Ensure every repository is included in the App installation and required read permissions are granted, or correct repository settings.`, { cause });
    }
}

/** Same read-only mint and policy as a normal task, without launching or touching its workspace. */
export async function mintEffectiveAgentToken(repository: string): Promise<MintedGitHubToken> {
    resolveContextRepositories(repository, 'none'); // Validate identity even for installation-wide configuration.
    return mintForRepositories(repository, await resolveEffectiveContextRepositories(repository), false);
}

/** Called at the adapter boundary, including follow-ups, fixes and native goal resumes. */
export async function prepareAgentGitAccess(options: AgentTaskOptions, readOnlyWorkspace = false): Promise<AgentTaskOptions> {
    // No token is minted and no clone is mounted, whatever the repository settings.
    if (options.repositoryAccess === 'none') return { ...options, githubToken: '', gitMountArgs: [] };
    const writable = agentOwnsGit(options);
    const repository = `${options.issueRef.repoOwner}/${options.issueRef.repoName}`;
    const repositories = await resolveEffectiveContextRepositories(repository);
    const minted = await mintForRepositories(repository, repositories, writable);
    const token = minted.token;
    try {
        await recordGitHubTokenScope(minted.scope, { repository, taskId: options.taskId });
        const root = path.resolve(process.env.GIT_CLONES_BASE_PATH || '/tmp/git-processor/clones');
        // The blanket mount also exposes clones retained at the default location
        // after GIT_CLONES_BASE_PATH changes. Scrub every exposed root before launch.
        const roots = repositories ? [root] : [...new Set([root, '/tmp/git-processor/clones'])];
        const clones = (await Promise.all(roots.map(root => visibleClonePaths(root, repositories)))).flat();
        for (const clone of clones) await scrubLegacyCloneCredentials(clone);
        const taskMetadata = repositories ? await taskGitMetadataMount(options.worktreePath, clones, writable) : [];
        const gitMountArgs = repositories ? [
            ...taskMetadata,
            ...(!writable && !readOnlyWorkspace ? ['-v', `${path.join(options.worktreePath, '.git')}:/home/node/workspace/.git:ro`] : []),
            ...(await Promise.all(clones.map(async clone => {
                try { await fs.access(clone); return ['-v', `${clone}:${clone}:${writable ? 'rw' : 'ro'}`]; }
                catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
            }))).flat(),
        ] : [
            ...buildAgentGitMountArgs(options.worktreePath, writable, readOnlyWorkspace),
            ...clones.filter(clone => !clone.startsWith('/tmp/git-processor/')).flatMap(clone => ['-v', `${clone}:${clone}:${writable ? 'rw' : 'ro'}`]),
        ];
        return { ...options, githubToken: token, gitMountArgs };
    } catch (error) {
        await revokeFailedAgentToken(token, writable, minted.scope.repositorySelection === 'selected');
        throw error;
    }
}

/** Repository inspection stays credential-free; context-free analysis has no repository access. */
export async function prepareAnalysisGitAccess(options: AnalyzeOptions | undefined, worktreePath: string, config?: Pick<AgentConfig, 'runtime'>): Promise<{ githubToken: string; gitMountArgs: string[] }> {
    if (!options?.repository || (options.readOnlyWorkspacePath && options.allowReadOnlyCommands)) {
        return { githubToken: '', gitMountArgs: [] };
    }
    // A repository name can be supplied for attribution even when there is no checkout.
    if (!options.readOnlyWorkspacePath && !getAgentRuntime(config).capabilities.supportsBindMounts) {
        return { githubToken: '', gitMountArgs: [] };
    }
    resolveContextRepositories(options.repository, 'none'); // Validate before interpreting the identity.
    const [repoOwner, repoName] = options.repository.split('/');
    const prepared = await prepareAgentGitAccess({
        worktreePath, prompt: '', githubToken: '', taskId: options.taskId, issueRef: { repoOwner, repoName, number: options.taskNumber ?? 0 },
    }, true);
    return { githubToken: prepared.githubToken, gitMountArgs: prepared.gitMountArgs! };
}
