import { pullRequestHeadRepository, type PullRequestHead } from './prGitTarget.js';

export class AutomaticCiHeadChanged extends Error {
    constructor() {
        super('This CI batch was superseded by a change to the pull request head.');
    }
}

export function matchesAutomaticCiHead(
    pr: { state?: string; head?: PullRequestHead; base?: { ref?: string } },
    pin: { repoOwner: string; repoName: string; headSha: string; headRef: string | null; baseRef: string | null },
): boolean {
    const repository = pullRequestHeadRepository(pr.head?.repo);
    return pr.state === 'open' && pr.head?.sha === pin.headSha && pr.head.ref === pin.headRef
        && pr.base?.ref === pin.baseRef && repository?.repoOwner.toLowerCase() === pin.repoOwner.toLowerCase()
        && repository.repoName.toLowerCase() === pin.repoName.toLowerCase();
}
