import type { createWorktreeForIssue, DurableIssueWorktreeAuthority, WorktreeInfo } from '@propr/core';

/** No queue data or configuration can choose this path. Only an admitted staged lifecycle carries the handle. */
export async function createIssueRunWorktree(localRepoPath: string, issueInfo: Parameters<typeof createWorktreeForIssue>[1],
    options: Parameters<typeof createWorktreeForIssue>[2], authority?: DurableIssueWorktreeAuthority): Promise<WorktreeInfo> {
    if (!authority) return (await import('@propr/core')).createWorktreeForIssue(localRepoPath, issueInfo, options);
    if (typeof authority.verifyAdmission !== 'function') throw new Error('Missing durable issue worktree admission verifier');
    const { createReservedWorktreeForIssue } = await import('@propr/core');
    return createReservedWorktreeForIssue(localRepoPath, issueInfo, options ?? {}, authority);
}

export async function assertStagedIssueAuthority(authority?: DurableIssueWorktreeAuthority): Promise<void> {
    if (authority && typeof authority.verifyAdmission !== 'function') throw new Error('Missing durable issue worktree admission verifier');
    if (authority) await (await import('@propr/core')).assertDurableIssueWorktreeAuthority(authority);
}

/** The normal path calls the operation directly; only a staged owner adds an admission check. */
export function withStagedIssueAuthority<T>(authority: DurableIssueWorktreeAuthority | undefined, operation: () => Promise<T>): Promise<T> {
    return authority ? assertStagedIssueAuthority(authority).then(operation) : operation();
}
