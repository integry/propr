import type { SimpleGit } from 'simple-git';
import { GIT_SHALLOW_CLONE_DEPTH } from './objectRecovery.js';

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

export async function checkoutRequestedBranch(git: SimpleGit, branch: string, alreadyFetched = false): Promise<void> {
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
    if (alreadyFetched && !remotePresent) throw new Error('Fetched default branch ref is missing');
    if (!alreadyFetched && (!mapped || !remotePresent)) await fetchRequestedBranch(git, branch, !remotePresent);
    if (!await refExists(git, localRef)) await git.checkout(['-b', branch, mapped ? '--track' : '--no-track', remoteRef]);
    else await git.checkout([branch, '--']);
    if ((await git.raw(['symbolic-ref', 'HEAD'])).replace(/\r?\n$/, '') !== localRef) throw new Error(`Could not check out requested branch ${branch}`);
}

// The original tracked branch vanished. A newly advertised default is not
// necessarily covered by the clone's fetch mapping or present locally. Use
// the freshly fetched exact ref without adding a permanent refspec; advance
// an existing local branch only by fast-forward, never discard local commits.
export async function checkoutFetchedDefault(git: SimpleGit, branch: string): Promise<void> {
    await checkoutRequestedBranch(git, branch, true);
    const remoteRef = `refs/remotes/origin/${branch}`;
    const expected = (await git.raw(['show-ref', '--verify', '--hash', remoteRef])).trim();
    if ((await git.revparse(['HEAD'])).trim() !== expected) {
        await git.raw(['merge', '--ff-only', '--no-edit', remoteRef]);
        if ((await git.revparse(['HEAD'])).trim() !== expected) throw new Error(`Local default branch ${branch} is not at the advertised upstream revision`);
    }
}
