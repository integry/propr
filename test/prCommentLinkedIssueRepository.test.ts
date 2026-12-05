import assert from 'node:assert/strict';
import { describe, mock, test } from 'node:test';

await mock.module('@propr/core', {
    namedExports: {
        logger: { info: () => undefined, warn: () => undefined },
        TaskStates: {},
        getExecutionLogDirectory: () => "/tmp/unused-linked-issue-test-logs",
        db: () => undefined,
        filterCommentByAuthor: () => true,
    },
});await mock.module('../src/jobs/prCompletionComment.js', { namedExports: { buildCompletionComment: async () => '' } });

const { fetchLinkedIssueContext, COMMENT_MAX_LENGTH, REVIEW_ISSUE_BODY_MAX_LENGTH } = await import('../src/jobs/prCommentJobHelpers.ts');

const logger = { info: () => undefined, warn: () => undefined } as never;
const repoContext = { repoOwner: 'integry', repoName: 'propr', pullRequestNumber: 34 };

function octokit(nodes: unknown[] | Error) {
    return {
        graphql: async () => {
            if (nodes instanceof Error) throw nodes;
            return { repository: { pullRequest: { closingIssuesReferences: { nodes } } } };
        },
        request: async () => ({ data: { title: 'Issue', body: '', labels: [], user: { login: 'someone' } } }),
    } as never;
}

describe('the linked issue keeps its repository', () => {
    test('a closing reference to another repository keeps that repository', async () => {
        const result = await fetchLinkedIssueContext(octokit([
            { number: 77, repository: { name: 'tracker', owner: { login: 'acme' } } },
        ]), { data: { body: '', user: { login: 'bot' } } }, repoContext, { correlationId: 'c', correlatedLogger: logger });
        assert.deepEqual(result.linkedIssue, { owner: 'acme', repo: 'tracker', number: 77 });
    });

    test('a local closing reference is the pull request\'s repository', async () => {
        const result = await fetchLinkedIssueContext(octokit([
            { number: 12, repository: { name: 'propr', owner: { login: 'integry' } } },
        ]), { data: { body: '', user: { login: 'bot' } } }, repoContext, { correlationId: 'c', correlatedLogger: logger });
        assert.deepEqual(result.linkedIssue, { owner: 'integry', repo: 'propr', number: 12 });
    });

    test('the body fallback after a GraphQL failure is local', async () => {
        const result = await fetchLinkedIssueContext(octokit(new Error('graphql down')),
            { data: { body: 'Closes #12', user: { login: 'bot' } } }, repoContext, { correlationId: 'c', correlatedLogger: logger });
        assert.deepEqual(result.linkedIssue, { owner: 'integry', repo: 'propr', number: 12 });
    });

    test('no linked issue resolves none', async () => {
        const result = await fetchLinkedIssueContext(octokit([]),
            { data: { body: '', user: { login: 'bot' } } }, repoContext, { correlationId: 'c', correlatedLogger: logger });
        assert.equal(result.linkedIssue, null);
    });
});

describe('the linked issue body in the objective', () => {
    function bodyOctokit(body: string, comment: string) {
        return {
            graphql: async () => ({ repository: { pullRequest: { closingIssuesReferences: { nodes: [{ number: 12 }] } } } }),
            request: async (endpoint: string) => endpoint.endsWith('/comments')
                ? { data: [{ user: { login: 'someone' }, body: comment }] }
                : { data: { title: 'Issue', body, labels: [], user: { login: 'someone' } } },
        } as never;
    }
    const prData = { data: { body: '', user: { login: 'bot' } } };
    const review = { correlationId: 'c', correlatedLogger: logger, forReview: true };

    test('a 5,000-character body appears in full in the review objective', async () => {
        const body = `${'b'.repeat(4_999)}E`;
        const result = await fetchLinkedIssueContext(bodyOctokit(body, 'short'), prData, repoContext, review);
        assert.ok(result.context.includes(`**Body:**\n${body}\n---`));
        assert.ok(!result.context.includes('(comment truncated)'));
    });

    test('a body over the review cap is cut at the cap with the truncation marker', async () => {
        const body = `${'b'.repeat(REVIEW_ISSUE_BODY_MAX_LENGTH)}OVER`;
        const result = await fetchLinkedIssueContext(bodyOctokit(body, 'short'), prData, repoContext, review);
        assert.ok(result.context.includes(`**Body:**\n${'b'.repeat(REVIEW_ISSUE_BODY_MAX_LENGTH)}... (comment truncated)\n---`));
        assert.ok(!result.context.includes('OVER'));
    });

    test('issue comments keep the comment cap in the review objective', async () => {
        const result = await fetchLinkedIssueContext(bodyOctokit('short', 'c'.repeat(COMMENT_MAX_LENGTH + 10)), prData, repoContext, review);
        assert.ok(result.context.includes(`${'c'.repeat(COMMENT_MAX_LENGTH)}... (comment truncated)`));
        assert.ok(!result.context.includes('c'.repeat(COMMENT_MAX_LENGTH + 1)));
    });

    test('without the review cap (the fix job) the body keeps the comment cap', async () => {
        const result = await fetchLinkedIssueContext(bodyOctokit('b'.repeat(5_000), 'short'), prData, repoContext, { correlationId: 'c', correlatedLogger: logger });
        assert.ok(result.context.includes(`**Body:**\n${'b'.repeat(COMMENT_MAX_LENGTH)}... (comment truncated)\n---`));
    });
});

describe('the linked issue acceptance criteria', () => {
    function issueOctokit(bodies: Record<number, string>, numbers: number[]) {
        return {
            graphql: async () => ({ repository: { pullRequest: { closingIssuesReferences: { nodes: numbers.map(number => ({ number })) } } } }),
            request: async (endpoint: string, options: { issue_number: number }) => endpoint.endsWith('/comments')
                ? { data: [] }
                : { data: { title: `Issue ${options.issue_number}`, body: bodies[options.issue_number] ?? '', labels: [], user: { login: 'someone' } } },
        } as never;
    }

    test('come from one linked issue\'s full body with plain ids, beyond the truncated objective', async () => {
        const body = `${'Context. '.repeat(200)}\n\n## Acceptance criteria\n\n- [ ] Parses the list\n- [ ] Shows the checklist\n`;
        const result = await fetchLinkedIssueContext(issueOctokit({ 12: body }, [12]),
            { data: { body: '', user: { login: 'bot' } } }, repoContext, { correlationId: 'c', correlatedLogger: logger });
        assert.ok(!result.context.includes('Parses the list'), 'the objective copy of the body is truncated');
        assert.deepEqual(result.acceptanceCriteria, [{ id: 'AC1', text: 'Parses the list' }, { id: 'AC2', text: 'Shows the checklist' }]);
        assert.deepEqual(result.acceptanceCriteriaOmittedIssues, []);
    });

    test('come from every linked issue in link order, with issue-prefixed ids', async () => {
        const result = await fetchLinkedIssueContext(issueOctokit({
            12: '## Acceptance criteria\n- first a\n- first b', 13: 'No criteria.', 14: '## Acceptance criteria\n- third a', 15: '## Acceptance criteria\n- fourth a',
        }, [12, 13, 14, 15]), { data: { body: '', user: { login: 'bot' } } }, repoContext, { correlationId: 'c', correlatedLogger: logger });
        assert.deepEqual(result.acceptanceCriteria, [
            { id: '#12-AC1', text: 'first a' }, { id: '#12-AC2', text: 'first b' }, { id: '#14-AC1', text: 'third a' }, { id: '#15-AC1', text: 'fourth a' },
        ]);
    });

    test('are empty when the issue has no Acceptance criteria heading', async () => {
        const result = await fetchLinkedIssueContext(issueOctokit({ 12: 'Just fix it.' }, [12]),
            { data: { body: '', user: { login: 'bot' } } }, repoContext, { correlationId: 'c', correlatedLogger: logger });
        assert.deepEqual(result.acceptanceCriteria, []);
    });
});
