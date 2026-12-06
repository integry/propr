import { describe, test, mock } from 'node:test';
import assert from 'node:assert/strict';

let previousReview: { headSha: string; mergedIssues: number[] | null } | null = null;

await mock.module('@propr/core', {
    namedExports: {
        calculateCostWithCachePricing: mock.fn(),
        getAuthenticatedOctokit: mock.fn(),
        getDetailedUsageStats: mock.fn(),
        getModelPricing: mock.fn(),
        getOpenRouterId: mock.fn(),
        getNonBlockingChecksForRepository: mock.fn(async () => []),
        isNonBlockingCheck: mock.fn(() => false),
        db: {},
        findPreviousReview: mock.fn(async () => previousReview),
    },
});
await mock.module('../src/jobs/prCommentJobHelpers.js', {
    namedExports: {
        buildCommentHistory: mock.fn(() => ''),
        fetchLinkedIssueContext: mock.fn(async () => ({})),
    },
});
await mock.module('../src/jobs/prCommentJobUtils.js', {
    namedExports: {
        fetchAllComments: mock.fn(async () => []),
        fetchPRFileContents: mock.fn(async () => new Map()),
        fetchPRFiles: mock.fn(async () => [
            { filename: 'src/config.ts', status: 'modified', additions: 1, deletions: 0, patch: '+safe change' },
            { filename: 'src/huge.ts', status: 'modified', additions: 9000, deletions: 0 },
        ]),
        formatFileContents: mock.fn(() => ''),
    },
});

const {
    fetchReviewContext,
    resolveReviewDiffIoGuard,
    resolveReviewerBudget,
    DEFAULT_REVIEW_DIFF_IO_GUARD_CHARS,
} = await import('../src/jobs/reviewContextHelpers.js');

describe('per-reviewer review context budget', () => {
    const automatic = { percent: 100, legacyMaxContextTokens: 0 };

    test('fits each routed reviewer to its own capacity', () => {
        const large = resolveReviewerBudget({ agentType: 'claude', model: 'claude-opus-5-5' }, automatic);
        const small = resolveReviewerBudget({ agentType: 'codex', model: 'gpt-6-astra' }, automatic);

        assert.equal(large.capacity.contextWindow, 1000000);
        assert.equal(small.capacity.contextWindow, 272000);
        assert.equal(large.ceiling.ceiling, large.capacity.safeInputTokens);
        assert.equal(small.ceiling.ceiling, small.capacity.safeInputTokens);
        assert.ok(large.ceiling.ceiling > small.ceiling.ceiling, 'a smaller reviewer must not narrow a larger one');
    });

    test('keeps a retained legacy cap effective across model changes', () => {
        const settings = { percent: 100, legacyMaxContextTokens: 120000 };
        for (const route of [
            { agentType: 'claude', model: 'claude-opus-5-5' },
            { agentType: 'codex', model: 'gpt-6-astra' },
            { agentType: 'claude', model: 'claude-haiku-4-5-20251001' },
        ]) {
            const { ceiling } = resolveReviewerBudget(route, settings);
            assert.equal(ceiling.ceiling, 120000);
            assert.equal(ceiling.limitedBy, 'legacy-cap');
        }
    });

    test('lets a lower percentage narrow a legacy cap but never raise it', () => {
        const { capacity, ceiling } = resolveReviewerBudget(
            { agentType: 'codex', model: 'gpt-6-astra' },
            { percent: 10, legacyMaxContextTokens: 120000 },
        );
        assert.equal(ceiling.ceiling, Math.floor(capacity.safeInputTokens * 0.1));
        assert.equal(ceiling.limitedBy, 'percentage');
    });
});

describe('review diff I/O guard', () => {
    test('uses a bounded default independent of model capacity', () => {
        assert.deepEqual(resolveReviewDiffIoGuard({}), { maxChars: DEFAULT_REVIEW_DIFF_IO_GUARD_CHARS, source: 'default' });
    });

    test('keeps an explicitly configured advanced limit as the I/O guard', () => {
        assert.deepEqual(resolveReviewDiffIoGuard({ PR_REVIEW_DIFF_MAX_CHARS: '250000' }), { maxChars: 250000, source: 'PR_REVIEW_DIFF_MAX_CHARS' });
        assert.equal(resolveReviewDiffIoGuard({ PR_REVIEW_DIFF_MAX_CHARS: '5' }).maxChars, 100000);
    });
});

test('review context pins file content to the reviewed SHA and rejects head movement', async () => {
    const { fetchPRFileContents } = await import('../src/jobs/prCommentJobUtils.js');
    let head = 'a'.repeat(40);
    const octokit = { paginate: async () => [], request: async () => ({ data: { head: { sha: head } } }) };
    const data = { data: { head: { ref: 'feature', sha: head }, body: '', labels: [], user: { login: 'fixture' }, title: 'Fixture' } };
    const params = { repoOwner: 'acme', repoName: 'repo', pullRequestNumber: 42, correlationId: 'fixture', correlatedLogger: { info() {}, warn() {} } };
    const context = await fetchReviewContext(octokit as never, data, params as never);
    // The shared diff is untrimmed: budgeting happens per reviewer, and a
    // missing GitHub patch stays distinct from any later budget omission.
    assert.deepEqual(context.preparedDiff.files.map(file => file.filename), ['src/config.ts']);
    assert.deepEqual(context.preparedDiff.missingPatchFiles, ['src/huge.ts']);
    assert.deepEqual(context.preparedDiff.ioGuardOmittedFiles, []);
    const calls = (fetchPRFileContents as unknown as { mock: { calls: Array<{ arguments: Array<{ prHeadRef: string }> }> } }).mock.calls;
    assert.equal(calls.at(-1)!.arguments[0].prHeadRef, head);
    head = 'b'.repeat(40);
    await assert.rejects(fetchReviewContext(octokit as never, data, params as never), /head changed/);
});

test('review context carries the changes since the previous review of any pull request', async () => {
    const head = 'c'.repeat(40);
    const previous = 'd'.repeat(40);
    const base = 'b'.repeat(40);
    const compareCalls: Array<Record<string, unknown>> = [];
    let compare: { status: string; files?: unknown[] } | Error = {
        status: 'ahead',
        files: [
            { filename: 'src/config.ts', status: 'modified', additions: 1, deletions: 0, patch: '+safe change' },
            { filename: 'src/merged-from-base.ts', status: 'modified', additions: 1, deletions: 0, patch: '+upstream' },
        ],
    };
    const octokit = {
        paginate: async () => [],
        request: async (route: string, params: Record<string, unknown>) => {
            if (route.includes('/compare/')) {
                // Merge base lookups of each head against the base branch: no base merged in between.
                if (String(params.basehead).startsWith(`${base}...`)) return { data: { status: 'ahead', merge_base_commit: { sha: 'e'.repeat(40) } } };
                compareCalls.push(params);
                if (compare instanceof Error) throw compare;
                return { data: compare };
            }
            return { data: { head: { sha: head } } };
        },
    };
    // A non-epic branch: the previous review head is looked up all the same.
    const data = { data: { head: { ref: 'feature/fix', sha: head }, base: { sha: base }, body: '', labels: [], user: { login: 'fixture' }, title: 'Fixture' } };
    const params = { repoOwner: 'acme', repoName: 'repo', pullRequestNumber: 42, correlationId: 'fixture', correlatedLogger: { info() {}, warn() {}, debug() {} } };

    previousReview = null;
    const first = await fetchReviewContext(octokit as never, data, params as never);
    assert.equal(first.changesSinceReview, null, 'a first review has no section');
    assert.equal(first.preparedDiff.recentFiles, undefined, 'a first review has no recently changed files');

    previousReview = { headSha: head, mergedIssues: null };
    assert.equal((await fetchReviewContext(octokit as never, data, params as never)).changesSinceReview, null, 'an unchanged head has no section');
    assert.equal(compareCalls.length, 0);

    previousReview = { headSha: previous, mergedIssues: null };
    const withChanges = await fetchReviewContext(octokit as never, data, params as never);
    const changes = withChanges.changesSinceReview;
    // A trimmed full diff keeps the files changed since the previous review first, epic or not.
    assert.deepEqual([...withChanges.preparedDiff.recentFiles!], ['src/config.ts']);
    assert.deepEqual([...withChanges.prepareDiff(new Set(['src/huge.ts'])).preparedDiff.recentFiles!], ['src/config.ts']);
    assert.equal(compareCalls.at(-1)!.basehead, `${previous}...${head}`);
    assert.equal(changes?.status, 'changes');
    if (changes?.status === 'changes') assert.deepEqual(changes.preparedDiff.files.map(file => file.filename), ['src/config.ts']);

    compare = Object.assign(new Error('Not Found'), { status: 404 });
    const unreachable = await fetchReviewContext(octokit as never, data, params as never);
    assert.equal(unreachable.changesSinceReview?.status, 'unavailable', 'a force push never fails the review');
    previousReview = null;
});
