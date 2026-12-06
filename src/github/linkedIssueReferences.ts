import type { LinkedIssueReference } from './prAutoAssignment.js';

const LINKED_ISSUE_REFERENCE = /(?:closes|fixes|resolves|addresses)\s+#(\d+)/gi;

/** Issue numbers a pull request body links with `Closes #n` and its synonyms, in order and without repeats. */
export function parseLinkedIssueNumbers(body: string | null | undefined): number[] {
    return Array.from(body?.matchAll(LINKED_ISSUE_REFERENCE) ?? [])
        .map(match => parseInt(match[1], 10))
        .filter((issueNumber, index, all) => Number.isFinite(issueNumber) && all.indexOf(issueNumber) === index);
}

interface LinkedIssueLookupLogger {
    info: (fields: Record<string, unknown>, message: string) => void;
    warn: (fields: Record<string, unknown>, message: string) => void;
}

interface ClosingIssuesResponse {
    repository: {
        pullRequest: {
            closingIssuesReferences: {
                nodes: Array<{ number: number; repository?: { name?: string; owner?: { login?: string } } }>;
            };
        };
    };
}

const CLOSING_ISSUES_QUERY = `
    query($owner: String!, $repo: String!, $prNumber: Int!) {
        repository(owner: $owner, name: $repo) {
            pullRequest(number: $prNumber) {
                closingIssuesReferences(first: 20) {
                    nodes {
                        number
                        repository { name owner { login } }
                    }
                }
            }
        }
    }
`;

/**
 * The issues a pull request links, in link order and without repeats: its GraphQL
 * closing references, with the first one's repository, or, when that query fails,
 * the local `Closes #n` references in its body (without a repository).
 */
export async function resolveLinkedIssues(
    octokit: { graphql: <T = unknown>(query: string, variables?: Record<string, unknown>) => Promise<T> },
    prBody: string | null | undefined,
    repoContext: { repoOwner: string; repoName: string; pullRequestNumber: number },
    logger: LinkedIssueLookupLogger,
): Promise<{ linkedIssueNumbers: number[]; linkedIssue: LinkedIssueReference | null }> {
    const { repoOwner, repoName, pullRequestNumber } = repoContext;
    try {
        const response = await octokit.graphql<ClosingIssuesResponse>(CLOSING_ISSUES_QUERY, { owner: repoOwner, repo: repoName, prNumber: pullRequestNumber });
        const linkedIssues = response.repository.pullRequest.closingIssuesReferences.nodes;
        if (linkedIssues.length === 0) return { linkedIssueNumbers: [], linkedIssue: null };
        const [{ number, repository }] = linkedIssues;
        const linkedIssueNumbers = linkedIssues
            .map(issue => issue.number)
            .filter((issueNumber, index, all) => all.indexOf(issueNumber) === index);
        logger.info({ pullRequestNumber, linkedIssueNumbers }, 'Found linked issues via GraphQL');
        return { linkedIssueNumbers, linkedIssue: { owner: repository?.owner?.login ?? repoOwner, repo: repository?.name ?? repoName, number } };
    } catch (graphqlError) {
        logger.warn({ pullRequestNumber, error: (graphqlError as Error).message }, 'GraphQL query for linked issues failed, falling back to regex');
        const linkedIssueNumbers = parseLinkedIssueNumbers(prBody);
        if (linkedIssueNumbers.length > 0) {
            logger.info({ pullRequestNumber, linkedIssueNumbers }, 'Found linked issues via regex fallback');
        }
        return { linkedIssueNumbers, linkedIssue: null };
    }
}
