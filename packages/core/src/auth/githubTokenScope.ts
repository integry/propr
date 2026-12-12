import type { PaginatedOctokitInstance } from './githubAuth.js';
import type { GitHubTokenScope } from '@propr/shared';
import { assertGitHubRepositoryIdentity } from '../git/repositoryPaths.js';

export interface MintedGitHubToken { token: string; scope: GitHubTokenScope }
export interface InstallationGrant {
    token: string;
    permissions?: Record<string, string>;
    repositoryIds?: number[];
    expiresAt?: string;
}
export type ScopeRepository = GitHubTokenScope['repositories'][number];

// auth-app coalesces even refresh:true requests in the same process by
// repository/permission scope. Launch failure, diagnostic completion and
// clone cleanup each revoke their own token, so they must never share a mint.
// Serialize only the matching auth calls, not inventory, probes or runs.
const scopedMints = new Map<string, Promise<void>>();
export async function freshScopedGrant(octokit: PaginatedOctokitInstance, scope: {
    repositoryIds?: number[]; permissions?: Record<string, string>;
}): Promise<InstallationGrant> {
    const key = JSON.stringify([scope.repositoryIds?.slice().sort(), Object.entries(scope.permissions ?? {}).sort()]);
    const previous = scopedMints.get(key) ?? Promise.resolve();
    const mint = previous.then(() => octokit.auth({ type: 'installation', refresh: true, ...scope }) as Promise<InstallationGrant>);
    const done = mint.then(() => undefined, () => undefined);
    scopedMints.set(key, done);
    try { return await mint; }
    finally { if (scopedMints.get(key) === done) scopedMints.delete(key); }
}

export async function revokeScopedGitHubToken(token: string): Promise<void> {
    const response = await fetch('https://api.github.com/installation/token', { method: 'DELETE', redirect: 'error',
        signal: AbortSignal.timeout(15_000), headers: { authorization: `Bearer ${token}`, 'User-Agent': 'propr-scoped-token' } });
    if (response.status !== 204 && response.status !== 401) throw new Error(`Token revocation returned HTTP ${response.status}`);
}

function validateRepository(id: unknown, fullName: unknown): ScopeRepository {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || typeof fullName !== 'string'
        || fullName.split('/').length !== 2) throw new Error('GitHub returned an invalid granted repository');
    const [owner, repo] = fullName.split('/');
    assertGitHubRepositoryIdentity(owner, repo);
    return { id, fullName };
}

/** Inventory with the newly minted token, never the worker token. Fixed origin and page numbers:
 * do not forward the credential to a Link header, redirect, or a caller-provided URL. */
async function inventory(token: string): Promise<ScopeRepository[]> {
    const repositories: ScopeRepository[] = [];
    let total: number | undefined;
    for (let page = 1; ; page++) {
        const response = await fetch(`https://api.github.com/installation/repositories?per_page=100&page=${page}`, {
            headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'User-Agent': 'propr-scoped-token' },
            redirect: 'error', signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new Error(`Cannot inspect the granted repository inventory (HTTP ${response.status})`);
        const data = await response.json() as { total_count?: number; repositories?: Array<{ id: number; full_name: string }> };
        if (typeof data.total_count !== 'number' || !Number.isSafeInteger(data.total_count) || data.total_count < 0
            || !Array.isArray(data.repositories) || data.repositories.length > 100 || (total !== undefined && total !== data.total_count)) {
            throw new Error('GitHub returned a changing or invalid granted repository inventory');
        }
        total = data.total_count;
        repositories.push(...data.repositories.map(repo => validateRepository(repo.id, repo.full_name)));
        if (repositories.length === total && new Set(repositories.map(repo => repo.id)).size === total) return repositories;
        if (repositories.length >= total || data.repositories.length < 100) throw new Error('Incomplete granted repository inventory');
    }
}

export async function scopeFromGrant(auth: InstallationGrant, kind: GitHubTokenScope['kind'],
    selected: undefined | readonly ScopeRepository[], droppedOptionalPermissions: string[] = []): Promise<GitHubTokenScope> {
    if (!auth.permissions || Object.entries(auth.permissions).some(([name, level]) =>
        !/^[a-z][a-z0-9_]{0,80}$/.test(name) || !['read', 'write', 'admin', 'none'].includes(level))) {
        throw new Error('GitHub did not attest to valid token permissions');
    }
    const ids = auth.repositoryIds;
    // Octokit and the relay expose IDs from the mint response. Pair them with the
    // names resolved by GitHub; if the mint omitted IDs, attest with the new token.
    let repositories: ScopeRepository[];
    if (selected && ids !== undefined) {
        const accepted = new Set(ids);
        if (ids.length !== selected.length || accepted.size !== selected.length || selected.some(repo => !accepted.has(repo.id))) {
            throw new Error('GitHub granted a different repository scope than requested');
        }
        repositories = selected.map(repo => validateRepository(repo.id, repo.fullName));
    } else {
        repositories = await inventory(auth.token);
        if (selected && (repositories.length !== selected.length || !selected.every(repo => repositories.some(actual => actual.id === repo.id)))) {
            throw new Error('GitHub granted a different repository scope than requested');
        }
    }
    repositories.sort((a, b) => a.id - b.id);
    const { githubInstallationAuthMode } = await import('./githubAuth.js');
    return { kind, authMode: githubInstallationAuthMode, permissions: { ...auth.permissions },
        repositorySelection: selected ? 'selected' : 'installation', repositories, droppedOptionalPermissions,
        expiresAt: auth.expiresAt && Number.isFinite(Date.parse(auth.expiresAt)) ? new Date(auth.expiresAt).toISOString() : null };
}
