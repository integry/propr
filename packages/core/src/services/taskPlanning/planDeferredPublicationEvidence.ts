/**
 * Evidence of a deferred publication that was interrupted (its process stopped while the plan was
 * `executing` under the chain's `publishing` step): the GitHub issues it had already created, matched to
 * the plan items they were created for, so a recovery publishes only the items still owed and never
 * creates an item's issue twice.
 *
 * The evidence is the plan's own `plan_issues` rows (recorded right after each issue is created) and the
 * `propr-planned` issues created on GitHub since the publication was claimed (an issue created just before
 * the process stopped, whose row was never recorded). An issue another plan recorded is not this plan's.
 */
import type { Knex } from 'knex';

/** An issue an interrupted publication may have created. */
export interface PublishedIssueEvidence {
    number: number;
    title: string;
    url: string;
    /** True when the plan's own `plan_issues` row records it (it is certainly this plan's). */
    recorded: boolean;
}

/** Reads the evidence of an interrupted publication; throws when it cannot be read completely (nothing is then decided). */
export type DeferredPublicationEvidence = (input: { database: Knex; draftId: string; repository: string; since: string | null }) =>
    Promise<PublishedIssueEvidence[]>;

/** At most this many pages of 100 issues are listed (a publication creates at most 50). */
const MAX_PAGES = 5;

type GitHubIssue = { number?: unknown; title?: unknown; html_url?: unknown; created_at?: unknown; pull_request?: unknown };

/** The default evidence: the plan's rows, and the `propr-planned` issues created on GitHub since the claim. */
export const readPublicationEvidence: DeferredPublicationEvidence = async ({ database, draftId, repository, since }) => {
    const [owner, repo] = repository.split('/');
    if (!owner || !repo) throw new Error(`Invalid repository format: ${repository}`);
    const rows = await database('plan_issues').where({ draft_id: draftId }).select('issue_number') as Array<{ issue_number: number }>;
    const recorded = new Set(rows.map(row => Number(row.issue_number)));
    const { getAuthenticatedOctokit } = await import('../../auth/githubAuth.js');
    const octokit = await getAuthenticatedOctokit();
    const found = new Map<number, PublishedIssueEvidence>();
    const add = (issue: GitHubIssue) => {
        const number = Number(issue.number);
        if (!Number.isInteger(number) || number <= 0 || issue.pull_request) return;
        found.set(number, { number, title: String(issue.title ?? ''), url: String(issue.html_url ?? ''), recorded: recorded.has(number) });
    };
    if (since) {
        const sinceMs = Date.parse(since);
        for (let page = 1; page <= MAX_PAGES; page++) {
            const { data } = await octokit.request('GET /repos/{owner}/{repo}/issues', {
                owner, repo, labels: 'propr-planned', state: 'all', since, per_page: 100, page,
            });
            const issues = Array.isArray(data) ? data as GitHubIssue[] : [];
            for (const issue of issues) {
                if (typeof issue.created_at === 'string' && Date.parse(issue.created_at) >= sinceMs) add(issue);
            }
            if (issues.length < 100) break;
        }
    }
    // A recorded issue is read even when the listing did not return it (its label was removed meanwhile).
    for (const number of recorded) {
        if (found.has(number)) continue;
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo, issue_number: number });
        add({ ...(data as GitHubIssue), number });
    }
    // An issue another plan recorded belongs to that plan.
    const listed = [...found.values()].filter(issue => !issue.recorded).map(issue => issue.number);
    if (listed.length) {
        const others = await database('plan_issues').where({ repository }).whereNot({ draft_id: draftId }).whereIn('issue_number', listed)
            .select('issue_number') as Array<{ issue_number: number }>;
        for (const row of others) found.delete(Number(row.issue_number));
    }
    return [...found.values()].sort((left, right) => left.number - right.number);
};

/** The items an interrupted publication already published, or the issues of this plan it cannot place. */
export type PublicationMatch =
    | { ok: true; adopt: Array<{ index: number; number: number; url: string; title: string }> }
    | { ok: false; unmatched: number[] };

/**
 * Matches the evidence to the plan items by title, in creation order: the publication creates the items'
 * issues in item order, so the lowest-numbered issue with an item's title is that item's (items sharing a
 * title are matched in order). An unrecorded issue matching no item still owed is not this plan's and is
 * ignored; a recorded one (certainly this plan's) that matches none cannot be placed, and nothing is decided.
 */
export function matchPublishedIssues(items: Array<{ title?: unknown; issue_number?: unknown }>, evidence: PublishedIssueEvidence[]): PublicationMatch {
    const taken = new Set<number>();
    const adopt: Array<{ index: number; number: number; url: string; title: string }> = [];
    const unmatched: number[] = [];
    for (const issue of [...evidence].sort((left, right) => left.number - right.number)) {
        const index = items.findIndex((item, position) => !taken.has(position) && String(item.title ?? '') === issue.title);
        if (index < 0) {
            if (issue.recorded) unmatched.push(issue.number);
            continue;
        }
        taken.add(index);
        adopt.push({ index, number: issue.number, url: issue.url, title: issue.title });
    }
    return unmatched.length ? { ok: false, unmatched } : { ok: true, adopt: adopt.sort((left, right) => left.index - right.index) };
}
