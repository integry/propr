import type { MintedGitHubToken } from '../../packages/core/src/auth/githubTokenScope.js';

export function mintedCloneToken(token: string): MintedGitHubToken {
    return { token, scope: { kind: 'clone-transport', authMode: 'app', permissions: { contents: 'write', metadata: 'read' },
        repositorySelection: 'selected', repositories: [{ id: 1, fullName: 'owner/repo' }], droppedOptionalPermissions: [], expiresAt: null } };
}
