import type { Logger } from 'pino';
import {
    configureGitAuthentication, createHooklessGit, db, ensureRepoCloned, getRepoUrl, latestReviewRound,
    loadPullRequestScoreHistory, type EpicReviewContext, type ReviewScoreRow,
} from '@propr/core';
import { type EpicCoverage, type IssueLanding, type PassingIssueReview, proveEpicCoverage } from './epicCoverageGit.js';
import type { EpicSeamsGitHub } from './epicReviewSeams.js';
import { mapWithConcurrency } from './epicReviewText.js';

export function passingReviewAtHead(pr: number, head: string, scores: readonly ReviewScoreRow[]): PassingIssueReview | undefined {
    const round = latestReviewRound(scores.filter(row => row.head_sha === head));
    if (!round || round.blockerCount !== 0 || !round.rows.every(row => {
        // Old manual scores have no stored proof of a complete passing review.
        const goal = row.verified_complete_goal ?? (row.goal_reached === 1 || row.goal_reached === true ? row.goal : null);
        return Number.isInteger(goal) && goal! >= 1 && goal! <= 10 && row.score >= goal! && !row.epic_partial &&
            row.goal_reached !== false && row.goal_reached !== 0;
    })) return;
    return { pr, head, task: round.rows[round.rows.length - 1].task_id };
}

interface CoverageRequest {
    github: EpicSeamsGitHub; owner: string; repo: string; base: string; changed: readonly string[];
    githubToken: string; logger: Pick<Logger, 'warn'>;
}

async function prepareObjects(ref: CoverageRequest, heads: readonly string[]) {
    const repoUrl = getRepoUrl({ repoOwner: ref.owner, repoName: ref.repo });
    const dir = await ensureRepoCloned({ repoUrl, owner: ref.owner, repoName: ref.repo, authToken: ref.githubToken });
    const git = createHooklessGit(dir);
    configureGitAuthentication(git, ref.githubToken);
    // Squashed issue heads need not be reachable from any branch. Fetch by immutable SHA only;
    // do not move a local ref or check out these original heads.
    for (const sha of new Set(heads)) {
        if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid immutable review head');
        try { await git.raw(['cat-file', '-e', `${sha}^{commit}`]); }
        catch { await git.fetch(['--no-tags', '--no-write-fetch-head', 'origin', sha]); }
    }
    return dir;
}

const sources = { prepareObjects, scores: (repository: string, pr: number) => loadPullRequestScoreHistory(db, repository, pr) };

export async function collectEpicSubReviewCoverage(context: EpicReviewContext, ref: CoverageRequest, deps = sources): Promise<EpicCoverage | undefined> {
    if (!context.complete || !context.headSha || !ref.changed.length) return;
    const merged = context.issues.filter(issue => issue.progress === 'merged');
    if (!merged.length || merged.some(issue => !issue.prNumber)) return;
    try {
        const repository = `${ref.owner}/${ref.repo}`;
        const pulls = await mapWithConcurrency(merged, 4, async issue => {
            const number = issue.prNumber!;
            const { data } = await ref.github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
                owner: ref.owner, repo: ref.repo, pull_number: number,
            });
            const p = data as { merged?: boolean; merge_commit_sha?: string; head?: { sha?: string }; base?: { ref?: string; repo?: { full_name?: string } } };
            if (p.merged !== true || !p.head?.sha || !p.merge_commit_sha || p.base?.ref !== context.epicBranch ||
                p.base.repo?.full_name?.toLowerCase() !== repository.toLowerCase()) return undefined;
            const review = passingReviewAtHead(number, p.head.sha, await deps.scores(repository, number));
            return { head: p.head.sha, landed: p.merge_commit_sha, review } satisfies IssueLanding;
        });
        if (!pulls.some(p => p?.review)) return;
        const dir = await deps.prepareObjects(ref, [ref.base, context.headSha, ...pulls.flatMap(p => p?.review ? [p.head] : [])]);
        return await proveEpicCoverage(dir, { base: ref.base, head: context.headSha, changed: ref.changed, landings: pulls.filter(p => p !== undefined), verifyInventory: true });
    } catch (error) {
        ref.logger.warn({ epic: context.prNumber, error: (error as Error).name }, 'Could not prove epic sub-PR review coverage; retaining ordinary partial review rules');
        return;
    }
}
