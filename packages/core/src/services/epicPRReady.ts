/**
 * Marks a pull request ready for review. GitHub exposes this only through GraphQL
 * (`markPullRequestReadyForReview`, keyed by the pull request node id). It needs no
 * branch protection or paid feature, so it works on a free account's private repository.
 */
export interface ReadyForReviewOctokit {
  graphql?<T = unknown>(query: string, variables?: Record<string, unknown>): Promise<T>;
}

export interface ReadyForReviewPullRequest {
  number: number;
  node_id?: string | null;
  draft?: boolean | null;
}

export type MarkReadyOutcome = 'marked_ready' | 'already_ready';

const MARK_READY_MUTATION = `
  mutation MarkPullRequestReadyForReview($pullRequestId: ID!) {
    markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) {
      pullRequest { isDraft }
    }
  }
`;

/** Safe to repeat: a pull request that is not a draft is left alone. Throws when GitHub refuses. */
export async function markPullRequestReadyForReview(
  octokit: ReadyForReviewOctokit,
  pullRequest: ReadyForReviewPullRequest
): Promise<MarkReadyOutcome> {
  if (pullRequest.draft !== true) return 'already_ready';
  if (!pullRequest.node_id) throw new Error(`Pull request #${pullRequest.number} has no node id`);
  if (!octokit.graphql) throw new Error('GraphQL client unavailable');
  await octokit.graphql(MARK_READY_MUTATION, { pullRequestId: pullRequest.node_id });
  return 'marked_ready';
}
