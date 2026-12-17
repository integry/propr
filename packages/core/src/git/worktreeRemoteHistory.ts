import type { SimpleGit } from 'simple-git';

/**
 * Prove the exact local tip was previously recorded for this remote branch.
 * Reflog display lists each entry's new value, not the old value that
 * preceded its first entry (for example if logging was enabled after clone).
 * Resolve that predecessor by ordinal so Git handles its own ref storage.
 */
export async function wasPreviousRemoteTip(git: SimpleGit, branchName: string, localTip: string, target: string): Promise<boolean> {
    const remoteRef = `refs/remotes/origin/${branchName}`;
    try {
        const tips = (await git.raw(['reflog', 'show', '--format=%H', remoteRef])).trim().split('\n');
        if (tips[0] !== target) return false; // Missing history or a different remote head.
        if (tips.includes(localTip)) return true;
        const oldestPreviousTip = await git.raw([
            'rev-parse', '--verify', '--quiet', '--end-of-options', `${remoteRef}@{${tips.length}}^{commit}`,
        ]);
        return oldestPreviousTip.trim() === localTip;
    } catch {
        return false; // An unreadable or expired reflog never authorizes alignment.
    }
}
