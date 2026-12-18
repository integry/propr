import { readPrOriginRegistry } from '../../intake/prOriginRegistry.js';
import type { PullRequestStatusGitHub, PullRequestStatusPull } from './pullRequestStatusFacts.js';

export async function readPull(github: PullRequestStatusGitHub, repository: string, prNumber: number): Promise<PullRequestStatusPull> {
    const [owner, repo] = repository.split('/');
    return (await github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: prNumber })).data as PullRequestStatusPull;
}

function mergeability(pull: PullRequestStatusPull): boolean | null {
    return typeof pull.mergeable === 'boolean' ? pull.mergeable : null;
}

/**
 * The facts read for `read` still describe `latest`: same state, head, base
 * and mergeability. A push to the base branch changes neither the head nor
 * the state, but can make the pull request conflict: GitHub then reports a
 * different mergeability (or base tip), and a status computed from the old
 * value, such as ready, must not be written.
 */
export function sameStatusSubject(read: PullRequestStatusPull, latest: PullRequestStatusPull): boolean {
    return read.state === latest.state && (read.merged === true) === (latest.merged === true) && read.head.sha === latest.head.sha
        && mergeability(read) === mergeability(latest)
        && read.base?.ref === latest.base?.ref && read.base?.sha === latest.base?.sha;
}

/** Times the facts are read again because the pull request changed (sameStatusSubject) while they were read. */
const MAX_STATUS_READS = 3;

/**
 * The pull request changed on every facts read (sameStatusSubject): the status is
 * left unwritten and the update runs again.
 */
export class PullRequestChangedDuringStatusSyncError extends Error {
    constructor() {
        super('The pull request kept changing while its status was read');
        this.name = 'PullRequestChangedDuringStatusSyncError';
    }
}

/**
 * The status of the pull request and the pull request as GitHub has it after
 * the facts were read. People edit the description without ProPR's body lock,
 * and the facts read takes a while (database, Redis, queue and GitHub checks),
 * so the body read before it may already be stale: the block is applied to
 * the body read after it. A change of state, head, base or mergeability
 * meanwhile reads the facts again. A person can still save, or the base
 * branch move, between this read and the PATCH; GitHub offers no conditional
 * body update, so that window stays.
 */
export async function statusForLatestPull<T extends object>(
    prNumber: number, readPull: () => Promise<PullRequestStatusPull>, desiredStatus: (pull: PullRequestStatusPull) => Promise<T>,
): Promise<(T & { pull: PullRequestStatusPull }) | null> {
    const origin = await readPrOriginRegistry();
    const isForeign = (pull: PullRequestStatusPull) => origin?.(pull.base?.repo, prNumber) === 'foreign';
    let read = await readPull();
    if (isForeign(read)) return null;
    for (let attempt = 1; attempt <= MAX_STATUS_READS; attempt++) {
        const desired = await desiredStatus(read);
        const latest = await readPull();
        if (isForeign(latest)) return null;
        if (sameStatusSubject(read, latest)) return { ...desired, pull: latest };
        read = latest;
    }
    throw new PullRequestChangedDuringStatusSyncError();
}
