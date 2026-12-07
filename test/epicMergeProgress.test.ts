import { after, describe, test } from 'node:test';
import assert from 'node:assert';
import { closeConnection } from '../packages/core/src/db/connection.js';
import { PlanIssueStatus, type PlanIssue } from '../packages/core/src/config/planIssueManager.js';
import {
    EPIC_COMPLETE_MARKER,
    EPIC_FINAL_MERGE_MARKER,
    EPIC_PROGRESS_MARKER,
    buildEpicProgressComment,
    buildEpicCompleteComment,
    extractEpicProgressActivityLines,
    renderEpicProgressActivity,
    replaceEpicProgressActivityLines,
    buildEpicFinalMergeComment,
    computeEpicMergeProgress,
    epicChildBranchIssue,
    isEpicMergeComplete,
    updateEpicMergeProgress,
    type EpicMergeProgressRequest,
} from '../packages/core/src/webhook/epicMergeProgress.js';
import { EPIC_PROGRESS_COMMENT_MAX_LENGTH, fitEpicProgressActivityLines } from '../packages/core/src/webhook/epicProgressActivity.js';

after(async () => {
    await closeConnection();
});

function planIssue(issueNumber: number, status: PlanIssueStatus, prNumber: number | null = null): PlanIssue {
    return {
        id: issueNumber,
        draft_id: 'draft-1',
        repository: 'integry/propr',
        issue_number: issueNumber,
        pr_number: prNumber,
        status,
        agent_alias: null,
        model_name: null,
        followup_count: 0,
        task_id: null,
        run_ultrafix: null,
        ultrafix_goal: null,
        ultrafix_max_cycles: null,
        created_at: '',
        updated_at: '',
    };
}

interface FakeComment { id: number; body: string; user: { login: string } }

type FakePull = Record<string, unknown> & { number: number };

/**
 * One epic PR as GitHub reports it. The epic's GET only carries a merge
 * boundary once `epicMerged` is set, as a real unmerged PR has `merged_at: null`;
 * individual child reads answer from the child list unless `childReads`
 * overrides them, which models a list that lags the merge.
 */
function createOctokit(pulls: FakePull[], initialComments: FakeComment[] = []) {
    const comments = [...initialComments];
    const calls: Array<{ route: string; parameters: Record<string, unknown> }> = [];
    let nextId = 1000;
    const octokit = {
        epicMerged: false,
        mergedAt: '2026-10-10T20:00:00Z',
        /** The epic's merge commit; squash and rebase merges make it unrelated to the branch history. */
        mergeCommitSha: null as string | null,
        /** The epic PR's head as preserved after its merge. */
        headSha: null as string | null,
        base: 'main' as string | undefined,
        history: [] as unknown[],
        childReads: {} as Record<number, Record<string, unknown>>,
        /** `ahead_by` per compared `{epic head}...{child merge commit}` pair. */
        containment: {} as Record<string, number>,
        calls,
        comments,
        async paginate(route: string, parameters: Record<string, unknown>) {
            calls.push({ route, parameters });
            if (route === 'GET /repos/{owner}/{repo}/pulls') return parameters.head ? octokit.history : pulls;
            if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments') return comments.map(c => ({ ...c }));
            throw new Error(`Unexpected paginate ${route}`);
        },
        async request(route: string, parameters: Record<string, unknown>) {
            calls.push({ route, parameters });
            if (route === 'GET /repos/{owner}/{repo}') return { data: { default_branch: 'main' } };
            if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') {
                const number = parameters.pull_number as number;
                const child = octokit.childReads[number] ?? pulls.find(pr => pr.number === number);
                if (child) return { data: { base: { ref: baseRequest.epicBranch }, ...child } };
                return { data: {
                    merged: octokit.epicMerged, merged_at: octokit.epicMerged ? octokit.mergedAt : null,
                    merge_commit_sha: octokit.mergeCommitSha, head: { sha: octokit.headSha }, base: { ref: octokit.base },
                } };
            }
            if (route === 'GET /repos/{owner}/{repo}/compare/{basehead}') {
                const aheadBy = octokit.containment[parameters.basehead as string];
                if (aheadBy === undefined) throw new Error(`Unexpected compare ${parameters.basehead}`);
                return { data: { ahead_by: aheadBy } };
            }
            if (route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments') {
                comments.push({ id: nextId++, body: parameters.body as string, user: { login: 'propr-dev[bot]' } });
                return { data: {} };
            }
            if (route === 'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}') {
                const comment = comments.find(c => c.id === parameters.comment_id);
                assert.ok(comment, 'patched comment must exist');
                comment.body = parameters.body as string;
                return { data: {} };
            }
            throw new Error(`Unexpected request ${route}`);
        },
    };
    return octokit;
}

const childReadsOf = (octokit: { calls: Array<{ route: string; parameters: Record<string, unknown> }> }, number: number) =>
    octokit.calls.filter(c => c.route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}' && c.parameters.pull_number === number).length;

const baseRequest: EpicMergeProgressRequest = {
    owner: 'integry',
    repo: 'propr',
    epicBranch: '100-epic-big-plan-abc',
    epicPrNumber: 500,
    mergedChildPrNumber: 201,
    planName: 'Big Plan',
};

describe('computeEpicMergeProgress', () => {
    test('uses plan issues as the expected total', () => {
        const progress = computeEpicMergeProgress(
            [{ number: 201, merged: true, abandoned: false }],
            201,
            [
                planIssue(100, PlanIssueStatus.MERGED, 201),
                planIssue(101, PlanIssueStatus.UNDER_REVIEW, 202),
                planIssue(102, PlanIssueStatus.PENDING),
            ],
        );
        assert.deepStrictEqual(progress, { merged: 1, total: 3, excluded: 0, mergedPullRequests: [201] });
        assert.strictEqual(isEpicMergeComplete(progress), false);
    });

    test('counts the triggering PR as merged even when plan status lags', () => {
        const progress = computeEpicMergeProgress([], 202, [
            planIssue(100, PlanIssueStatus.MERGED, 201),
            planIssue(101, PlanIssueStatus.UNDER_REVIEW, 202),
        ]);
        assert.strictEqual(progress.merged, 2);
        assert.strictEqual(isEpicMergeComplete(progress), true);
    });

    test('excludes plan issues closed without a merge from the total', () => {
        const progress = computeEpicMergeProgress([], 201, [
            planIssue(100, PlanIssueStatus.MERGED, 201),
            planIssue(101, PlanIssueStatus.CLOSED, 202),
        ]);
        assert.deepStrictEqual({ merged: progress.merged, total: progress.total, excluded: progress.excluded }, { merged: 1, total: 1, excluded: 1 });
        assert.strictEqual(isEpicMergeComplete(progress), true);
    });

    test('a pull request into the epic branch without a plan issue changes neither count', () => {
        // #3563: a human CI pull request (#203, merged) and an open one (#202) are not plan issues.
        const progress = computeEpicMergeProgress([
            { number: 201, merged: true, abandoned: false, headRef: '100/claude-first' },
            { number: 202, merged: false, abandoned: false, open: true, headRef: 'fix-flaky-test' },
            { number: 203, merged: true, abandoned: false, headRef: 'ci-cache' },
        ], 201, [planIssue(100, PlanIssueStatus.MERGED, 201), planIssue(101, PlanIssueStatus.PENDING)]);
        assert.deepStrictEqual(progress, { merged: 1, total: 2, excluded: 0, mergedPullRequests: [201, 203] });
        assert.strictEqual(isEpicMergeComplete(progress), false);
        const done = computeEpicMergeProgress([
            { number: 201, merged: true, abandoned: false },
            { number: 202, merged: false, abandoned: false, open: true, headRef: 'fix-flaky-test' },
        ], 201, [planIssue(100, PlanIssueStatus.MERGED, 201)]);
        assert.deepStrictEqual({ merged: done.merged, total: done.total }, { merged: 1, total: 1 });
        assert.strictEqual(isEpicMergeComplete(done), true, 'an open human PR does not hold the epic back');
    });

    test('two pull requests for one plan issue count it once', () => {
        // #3587 and #3588 were both open for one issue; the issue is still one of the epic's issues.
        const issues = [planIssue(100, PlanIssueStatus.MERGED, 201), planIssue(101, PlanIssueStatus.UNDER_REVIEW, 202)];
        const open = computeEpicMergeProgress([
            { number: 201, merged: true, abandoned: false, headRef: '100/claude-first' },
            { number: 202, merged: false, abandoned: false, open: true, headRef: '101/claude-second' },
            { number: 203, merged: false, abandoned: false, open: true, headRef: '101/codex-second' },
        ], null, issues);
        assert.deepStrictEqual({ merged: open.merged, total: open.total }, { merged: 1, total: 2 });
        // The PR merged is not the one the issue links: it still merges the issue, once.
        const merged = computeEpicMergeProgress([
            { number: 201, merged: true, abandoned: false, headRef: '100/claude-first' },
            { number: 202, merged: false, abandoned: true, headRef: '101/claude-second' },
            { number: 203, merged: true, abandoned: false, headRef: '101-codex-second' },
        ], 203, issues);
        assert.deepStrictEqual(merged, { merged: 2, total: 2, excluded: 0, mergedPullRequests: [201, 203] });
        assert.strictEqual(isEpicMergeComplete(merged), true);
    });

    test('an epic branch merged into another is not a PR for the issue its name starts with', () => {
        const progress = computeEpicMergeProgress([
            { number: 300, merged: true, abandoned: false, headRef: '101-epic-other-plan-abc' },
        ], null, [planIssue(100, PlanIssueStatus.MERGED, 201), planIssue(101, PlanIssueStatus.PENDING)]);
        assert.deepStrictEqual({ merged: progress.merged, total: progress.total }, { merged: 1, total: 2 });
    });

    test('an issue branch that only starts like an epic branch is still a PR for its issue', () => {
        // `101-epic-progress-count-plan` is not an epic branch (`{id}-epic-{word}-{word}-{rand}`): it is #101's.
        assert.strictEqual(epicChildBranchIssue('101-epic-progress-count-plan'), 101);
        assert.strictEqual(epicChildBranchIssue('101-epic-other-plan-abc'), null);
        // #101 is closed after its linked PR #202 was abandoned; the alternate #203 from its branch merged.
        const progress = computeEpicMergeProgress([
            { number: 202, merged: false, abandoned: true, headRef: '101/claude-second' },
            { number: 203, merged: true, abandoned: false, headRef: '101-epic-progress-count-plan' },
        ], 203, [planIssue(100, PlanIssueStatus.MERGED, 201), planIssue(101, PlanIssueStatus.CLOSED, 202)]);
        assert.deepStrictEqual({ merged: progress.merged, total: progress.total, excluded: progress.excluded }, { merged: 2, total: 2, excluded: 0 });
    });

    test('a plan whose issues were all filtered out still counts issues, not the PRs into the branch', () => {
        const progress = computeEpicMergeProgress([
            { number: 204, merged: true, abandoned: false, headRef: 'fix-ci-cache' },
        ], 204, []);
        assert.deepStrictEqual(progress, { merged: 0, total: 0, excluded: 0, mergedPullRequests: [204] });
    });

    test('a closed issue whose alternate PR merged after its linked PR was abandoned counts as merged', () => {
        const progress = computeEpicMergeProgress([
            { number: 202, merged: false, abandoned: true, headRef: '101/claude-second' },
            { number: 203, merged: true, abandoned: false, headRef: '101/codex-second' },
        ], 203, [planIssue(100, PlanIssueStatus.MERGED, 201), planIssue(101, PlanIssueStatus.CLOSED, 202)]);
        assert.deepStrictEqual({ merged: progress.merged, total: progress.total, excluded: progress.excluded }, { merged: 2, total: 2, excluded: 0 });
    });

    test('an issue closed as not planned leaves the total', () => {
        const issues = [planIssue(100, PlanIssueStatus.MERGED, 201), planIssue(101, PlanIssueStatus.UNDER_REVIEW, 202), planIssue(102, PlanIssueStatus.PENDING)];
        const before = computeEpicMergeProgress([{ number: 201, merged: true, abandoned: false }], null, issues);
        assert.deepStrictEqual({ merged: before.merged, total: before.total }, { merged: 1, total: 3 });
        const after = computeEpicMergeProgress([{ number: 201, merged: true, abandoned: false }], null,
            [issues[0], issues[1], planIssue(102, PlanIssueStatus.CLOSED)]);
        assert.deepStrictEqual({ merged: after.merged, total: after.total, excluded: after.excluded }, { merged: 1, total: 2, excluded: 1 });
    });

    test('counts a planned issue once when its PR is also a listed child', () => {
        const progress = computeEpicMergeProgress([
            { number: 201, merged: true, abandoned: false },
            { number: 202, merged: false, abandoned: false },
            { number: 203, merged: false, abandoned: true },
        ], 201, [
            planIssue(100, PlanIssueStatus.MERGED, 201),
            planIssue(101, PlanIssueStatus.UNDER_REVIEW, 202),
            planIssue(102, PlanIssueStatus.PROCESSING, 203),
        ]);
        // #203 was abandoned, but its planned issue is still open work.
        assert.deepStrictEqual({ merged: progress.merged, total: progress.total }, { merged: 1, total: 3 });
    });

    test('falls back to child PRs without plan details, ignoring abandoned ones', () => {
        const progress = computeEpicMergeProgress([
            { number: 201, merged: true, abandoned: false },
            { number: 202, merged: false, abandoned: false },
            { number: 203, merged: false, abandoned: true },
        ], 201);
        assert.deepStrictEqual(progress, { merged: 1, total: 2, excluded: 0, mergedPullRequests: [201], unit: 'pullRequests' });
    });
});

describe('buildEpicProgressComment', () => {
    test('renders the x of y status with the tracking marker', () => {
        const body = buildEpicProgressComment({ merged: 2, total: 4, excluded: 0, mergedPullRequests: [201, 202] }, 'Big Plan');
        assert.match(body, /\*\*2 of 4 issues merged\*\*/);
        assert.match(body, /50%/);
        assert.match(body, /#201, #202/);
        assert.ok(body.includes(EPIC_PROGRESS_MARKER));
    });

    test('lists what is in progress and up next below the merged child PRs, omitting empty lines', () => {
        const progress = { merged: 5, total: 7, excluded: 0, mergedPullRequests: [3490, 3504, 3507, 3515, 3518] };
        const activity = renderEpicProgressActivity({
            inProgress: [{ prNumber: 3523, issueNumber: 3475, title: 'Let an automation run when a plan issue is blocked', state: 'review 6/10, Ultrafix cycle 5 of 10' }],
            upNext: [],
        });
        assert.deepEqual(activity, [
            'In progress: #3523 (issue #3475, Let an automation run when a plan issue is blocked) - review 6/10, Ultrafix cycle 5 of 10',
            'Up next: none',
        ]);
        const body = buildEpicProgressComment(progress, 'Big Plan', undefined, activity);
        assert.match(body, /Merged child PRs: #3490, #3504, #3507, #3515, #3518\n\nIn progress: #3523 .*\n\nUp next: none\n/);
        assert.deepEqual(extractEpicProgressActivityLines(body), activity);
        assert.deepEqual(renderEpicProgressActivity({ inProgress: [], upNext: [] }), []);
        assert.deepEqual(renderEpicProgressActivity({ inProgress: [], upNext: [{ issueNumber: 7, title: 'x\n<!-- y -->' }] }), ['Up next: #7 (x y)'],
            'nothing in progress: no In progress line; titles stay on one line');
        assert.doesNotMatch(buildEpicProgressComment(progress, 'Big Plan', 'main', activity), /In progress|Up next/, 'a merged epic lists no activity');
    });

    test('an epic with more activity than a GitHub comment holds lists what fits and counts the rest', () => {
        // 900 open children with the longest titles the lines keep: the activity alone is twice GitHub's comment limit.
        const progress = { merged: 5, total: 1005, excluded: 0, mergedPullRequests: [1, 2, 3, 4, 5] };
        const activity = renderEpicProgressActivity(largeActivity(900, 100));
        assert.ok(activity.join('\n').length > 2 * EPIC_PROGRESS_COMMENT_MAX_LENGTH, 'the unbounded activity does not fit a comment');
        const body = buildEpicProgressComment(progress, 'Big Plan', undefined, activity);
        assert.ok(body.length <= EPIC_PROGRESS_COMMENT_MAX_LENGTH, `${body.length} characters is more than GitHub accepts`);
        assert.match(body, /\*\*5 of 1005 issues merged\*\* ⏳/);
        assert.match(body, /Merged child PRs: #1, #2, #3, #4, #5\n\nIn progress: #10000 \(issue #5000, T+\); #10001 .*; and \d+ more\n\nUp next: #7000 \(T+\); .*#7099 \(T+\)\n/,
            'the In progress line lists leading entries and counts the rest; the shorter Up next line is complete');
        assert.ok(body.includes(EPIC_PROGRESS_MARKER));
        const lines = extractEpicProgressActivityLines(body);
        assert.equal(lines.length, 2);
        const listed = lines[0].match(/#1\d{4} \(issue/g)?.length ?? 0;
        const omitted = Number(/; and (\d+) more$/.exec(lines[0])?.[1]);
        assert.equal(listed + omitted, 900, 'every child is either listed or counted');
        assert.ok(body.length > EPIC_PROGRESS_COMMENT_MAX_LENGTH - lines[0].length / listed - 3, 'the budget is used up to the next entry');
        // The lines written are what both writers read back: writing them again changes nothing.
        assert.equal(buildEpicProgressComment(progress, 'Big Plan', undefined, lines), body, 'the merge progress update keeps the fitted lines as they are');
        assert.equal(buildEpicProgressComment(progress, 'Big Plan', undefined, activity), body);
        assert.equal(replaceEpicProgressActivityLines(body, activity), body, 'the status pass writes the same comment from the full activity');
        assert.equal(replaceEpicProgressActivityLines(buildEpicProgressComment(progress, 'Big Plan'), activity), body, 'and inserts the same lines into a comment without any');
    });

    test('fitting activity lines gives the In progress line what the Up next line leaves, and drops a line only when not even its count fits', () => {
        const lines = ['In progress: #1 (a); #2 (b); #3 (c)', 'Up next: #4 (d); #5 (e)'];
        assert.deepEqual(fitEpicProgressActivityLines(lines, 100), lines, 'within the budget the lines are untouched');
        assert.deepEqual(fitEpicProgressActivityLines(lines, 60), ['In progress: #1 (a); and 2 more', 'Up next: #4 (d); #5 (e)']);
        assert.deepEqual(fitEpicProgressActivityLines(lines, 54), ['In progress: and 3 more', 'Up next: #4 (d); #5 (e)']);
        assert.deepEqual(fitEpicProgressActivityLines(lines, 46), ['Up next: #4 (d); #5 (e)'], 'a line whose count does not fit its share is left out');
        assert.deepEqual(fitEpicProgressActivityLines(['In progress: #1 (a); and 7 more', 'Up next: none'], 44), ['In progress: and 8 more', 'Up next: none'],
            'entries already counted stay counted');
        assert.deepEqual(fitEpicProgressActivityLines([], 0), []);
        assert.deepEqual(renderEpicProgressActivity({ inProgress: [{ prNumber: 1, issueNumber: null, title: 'a; b', state: 'x; y' }], upNext: [] }),
            ['In progress: #1 (a, b) - x, y', 'Up next: none'], 'titles keep no entry separator, so a line splits into its entries again');
    });
});

/** `children` open children and `upNext` planned issues, each with the longest title the activity lines keep. */
function largeActivity(children: number, upNext: number) {
    const title = 'T'.repeat(120);
    return {
        inProgress: Array.from({ length: children }, (_, i) => ({ prNumber: 10000 + i, issueNumber: 5000 + i, title, state: null })),
        upNext: Array.from({ length: upNext }, (_, i) => ({ issueNumber: 7000 + i, title })),
    };
}

describe('updateEpicMergeProgress', () => {
    test('creates the tracking comment on the first child merge', async () => {
        const octokit = createOctokit([
            { number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z' },
            { number: 202, state: 'open', merged_at: null },
        ]);
        const result = await updateEpicMergeProgress(baseRequest, 'test', { getOctokit: async () => octokit });

        assert.strictEqual(result.trackingComment, 'created');
        assert.strictEqual(result.completionPosted, false);
        assert.strictEqual(octokit.comments.length, 1);
        assert.match(octokit.comments[0].body, /1 of 2 pull requests merged/);
        const listPulls = octokit.calls.find(call => call.route === 'GET /repos/{owner}/{repo}/pulls');
        assert.strictEqual(listPulls?.parameters.base, baseRequest.epicBranch);
        assert.strictEqual(listPulls?.parameters.state, 'all');
    });

    test('updates the tracking comment in place and confirms when the final child merges', async () => {
        const pulls = [
            { number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z' },
            { number: 202, state: 'open', merged_at: null },
        ];
        const octokit = createOctokit(pulls, [
            { id: 1, body: 'unrelated human comment', user: { login: 'someone' } },
        ]);
        await updateEpicMergeProgress(baseRequest, 'test', { getOctokit: async () => octokit });

        pulls[1] = { number: 202, state: 'closed', merged_at: '2026-10-09T01:00:00Z' };
        const result = await updateEpicMergeProgress({ ...baseRequest, mergedChildPrNumber: 202 }, 'test', { getOctokit: async () => octokit });

        assert.strictEqual(result.trackingComment, 'updated');
        assert.strictEqual(result.completionPosted, true);
        const tracking = octokit.comments.filter(c => c.body.includes(EPIC_PROGRESS_MARKER));
        assert.strictEqual(tracking.length, 1);
        assert.match(tracking[0].body, /2 of 2 pull requests merged/);
        const completion = octokit.comments.filter(c => c.body.includes(EPIC_COMPLETE_MARKER));
        assert.strictEqual(completion.length, 1);
        assert.match(completion[0].body, /Epic ready for final merge: Big Plan/);
        assert.match(completion[0].body, /All 2 child pull requests have been merged/);
    });

    test('a child merge keeps the activity lines the status sync wrote', async () => {
        const activity = ['In progress: #202 (issue #12, Second) - ready to merge', 'Up next: #13 (Third)'];
        const pulls = [
            { number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z' },
            { number: 202, state: 'open', merged_at: null },
        ];
        const existing = buildEpicProgressComment({ merged: 0, total: 2, excluded: 0, mergedPullRequests: [] }, 'Big Plan', undefined, activity);
        const octokit = createOctokit(pulls, [{ id: 7, body: existing, user: { login: 'propr-dev[bot]' } }]);
        const result = await updateEpicMergeProgress(baseRequest, 'test', { getOctokit: async () => octokit });
        assert.strictEqual(result.trackingComment, 'updated');
        const tracking = octokit.comments.find(c => c.body.includes(EPIC_PROGRESS_MARKER))!;
        assert.equal(tracking.body, buildEpicProgressComment({ merged: 1, total: 2, excluded: 0, mergedPullRequests: [201], unit: 'pullRequests' }, 'Big Plan', undefined, activity));
    });

    test('a child merge that grows a full progress comment past the limit counts one more entry instead of failing', async () => {
        // The comment the status pass filled to the limit, with a plan name chosen so that only a few characters remain.
        const activity = renderEpicProgressActivity(largeActivity(900, 100));
        const before = { merged: 0, total: 902, excluded: 0, mergedPullRequests: [] };
        const slack = EPIC_PROGRESS_COMMENT_MAX_LENGTH - buildEpicProgressComment(before, 'Big Plan', undefined, activity).length;
        const planName = `Big Plan${'x'.repeat(Math.max(0, slack - 5))}`;
        const existing = buildEpicProgressComment(before, planName, undefined, activity);
        assert.ok(EPIC_PROGRESS_COMMENT_MAX_LENGTH - existing.length < 'Merged child PRs: #201'.length, 'the merged list to come does not fit as is');
        const omittedOf = (body: string) => Number(/; and (\d+) more$/m.exec(body)?.[1]);
        const pulls = [
            { number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z' },
            { number: 202, state: 'open', merged_at: null },
        ];
        const octokit = createOctokit(pulls, [{ id: 7, body: existing, user: { login: 'propr-dev[bot]' } }]);
        const result = await updateEpicMergeProgress({ ...baseRequest, planName }, 'test', { getOctokit: async () => octokit });
        assert.strictEqual(result.trackingComment, 'updated');
        const tracking = octokit.comments.find(c => c.body.includes(EPIC_PROGRESS_MARKER))!;
        assert.ok(tracking.body.length <= EPIC_PROGRESS_COMMENT_MAX_LENGTH, `${tracking.body.length} characters is more than GitHub accepts`);
        assert.match(tracking.body, /\*\*1 of 2 pull requests merged\*\*/);
        assert.match(tracking.body, /Merged child PRs: #201\n\nIn progress: #10000 /);
        assert.equal(omittedOf(tracking.body), omittedOf(existing) + 1, 'one entry gave way to the merged child PR');
        assert.deepEqual(extractEpicProgressActivityLines(tracking.body)[1], extractEpicProgressActivityLines(existing)[1], 'the Up next line is kept whole');
    });

    test('does not repost the confirmation or edit an unchanged tracking comment on redelivery', async () => {
        const octokit = createOctokit([{ number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z' }]);
        const first = await updateEpicMergeProgress(baseRequest, 'test', { getOctokit: async () => octokit });
        const second = await updateEpicMergeProgress(baseRequest, 'test', { getOctokit: async () => octokit });

        assert.strictEqual(first.completionPosted, true);
        assert.strictEqual(second.trackingComment, 'unchanged');
        assert.strictEqual(second.completionPosted, false);
        assert.strictEqual(octokit.comments.length, 2);
    });

    test('a child PR outside the plan changes no count: the progress and ready comments agree', async () => {
        const octokit = createOctokit([
            { number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z', head: { ref: '100/claude-first' } },
            { number: 202, state: 'open', merged_at: null, head: { ref: 'human-ci-fix' } },
            { number: 203, state: 'closed', merged_at: '2026-10-09T00:30:00Z', head: { ref: 'human-test-fix' } },
        ]);
        const result = await updateEpicMergeProgress(
            { ...baseRequest, planIssues: [planIssue(100, PlanIssueStatus.MERGED, 201), planIssue(101, PlanIssueStatus.MERGED, 204)] },
            'test',
            { getOctokit: async () => octokit },
        );
        assert.deepStrictEqual({ merged: result.progress.merged, total: result.progress.total }, { merged: 2, total: 2 });
        assert.strictEqual(result.completionPosted, true);
        const progress = octokit.comments.find(c => c.body.includes(EPIC_PROGRESS_MARKER))!;
        const ready = octokit.comments.find(c => c.body.includes(EPIC_COMPLETE_MARKER))!;
        assert.match(progress.body, /\*\*2 of 2 issues merged\*\* ✅/);
        assert.match(ready.body, /\*\*2 of 2 issues merged\*\*/);
        assert.match(ready.body, /All 2 issues have been merged into this epic branch/);
        assert.match(progress.body, /Merged child PRs: #201, #203/, 'the human PR is still listed as merged');
    });

    test('writes nothing once ownership of the epic is lost after the reads', async () => {
        const octokit = createOctokit([{ number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z' }]);
        let checks = 0;
        await assert.rejects(updateEpicMergeProgress(baseRequest, 'test', {
            getOctokit: async () => octokit,
            assertOwned: async () => {
                checks++;
                // All reads have completed before ownership is checked.
                assert.strictEqual(octokit.calls.length, 4);
                throw new Error('lease lost');
            },
        }), /lease lost/);
        assert.strictEqual(checks, 1);
        assert.strictEqual(octokit.comments.length, 0);
    });

    test('checks ownership before each comment write', async () => {
        const octokit = createOctokit([{ number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z' }]);
        let checks = 0;
        await assert.rejects(updateEpicMergeProgress(baseRequest, 'test', {
            getOctokit: async () => octokit,
            assertOwned: async () => {
                if (++checks === 2) throw new Error('lease lost');
            },
        }), /lease lost/);
        // The tracking comment was written; the completion notice was not.
        assert.strictEqual(octokit.comments.length, 1);
        assert.ok(octokit.comments[0].body.includes(EPIC_PROGRESS_MARKER));
    });

    test('ignores marker comments not authored by the bot', async () => {
        const octokit = createOctokit(
            [{ number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z' }, { number: 202, state: 'open', merged_at: null }],
            [{ id: 7, body: `copied ${EPIC_PROGRESS_MARKER}`, user: { login: 'someone' } }],
        );
        const result = await updateEpicMergeProgress(baseRequest, 'test', { getOctokit: async () => octokit });
        assert.strictEqual(result.trackingComment, 'created');
        assert.strictEqual(octokit.comments.find(c => c.id === 7)?.body, `copied ${EPIC_PROGRESS_MARKER}`);
    });
});

test('confirms the aggregate merge once, independently of the child readiness notice', async () => {
    const octokit = createOctokit([{ number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z' }]);
    const dependencies = { getOctokit: async () => octokit };
    await updateEpicMergeProgress(baseRequest, 'test', dependencies);
    assert.ok(!octokit.comments.some(c => c.body.includes(EPIC_FINAL_MERGE_MARKER)));
    octokit.epicMerged = true;
    const finalRequest = { ...baseRequest, mergedChildPrNumber: null };
    const result = await updateEpicMergeProgress(finalRequest, 'test', dependencies);
    assert.strictEqual(result.completionPosted, true);
    assert.strictEqual(result.progress.total, 1, 'the aggregate PR is not a child');
    const final = octokit.comments.find(c => c.body.includes(EPIC_FINAL_MERGE_MARKER))!;
    assert.match(final.body, /Epic PR #500 has been merged into main/);
    assert.match(final.body, /All planned epic work is now merged/);
    assert.strictEqual((await updateEpicMergeProgress(finalRequest, 'test', dependencies)).completionPosted, false);
    // An older child delivery must not regress the final tracking state.
    assert.strictEqual((await updateEpicMergeProgress(baseRequest, 'test', dependencies)).trackingComment, 'unchanged');
    assert.strictEqual(octokit.comments.filter(c => c.body.includes(EPIC_FINAL_MERGE_MARKER)).length, 1);
});

test('a delayed child update discovers the aggregate merge and posts final confirmation', async () => {
    const octokit = createOctokit([{ number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z' }]);
    octokit.epicMerged = true;
    await updateEpicMergeProgress(baseRequest, 'test', { getOctokit: async () => octokit });
    assert.ok(octokit.comments.some(c => c.body.includes(EPIC_FINAL_MERGE_MARKER)));
    assert.ok(!octokit.comments.some(c => c.body.includes(EPIC_COMPLETE_MARKER)));
});

test('an early aggregate merge does not claim unfinished planned work is complete', async () => {
    const octokit = createOctokit([]);
    octokit.epicMerged = true;
    await updateEpicMergeProgress({
        ...baseRequest, mergedChildPrNumber: null,
        planIssues: [planIssue(100, PlanIssueStatus.PENDING)],
    }, 'test', { getOctokit: async () => octokit });
    const final = octokit.comments.find(c => c.body.includes(EPIC_FINAL_MERGE_MARKER))!;
    assert.match(final.body, /0 of 1 issue merged/);
    assert.ok(!final.body.includes('All planned epic work is now merged'));
});

test('final merge builder preserves counts, optional plan title and completion wording', () => {
    for (const total of [0, 1, 2]) {
        const progress = { merged: total, total, excluded: 0, mergedPullRequests: [] };
        const body = buildEpicFinalMergeComment(progress, { epicPrNumber: 501, baseBranch: 'trunk' });
        assert.match(body, /### ✅ Epic merged\n/);
        assert.match(body, /Epic PR #501 has been merged into trunk/);
        if (total > 0) assert.ok(body.includes(`**${total} of ${total} issue${total === 1 ? '' : 's'} merged**`));
        else {
            assert.ok(body.includes('No child PRs or planned issues were tracked for this epic.'));
            assert.ok(!body.includes(' of 0 '));
        }
        assert.equal(body.includes('All planned epic work is now merged.'), total > 0);
        assert.ok(body.includes(EPIC_FINAL_MERGE_MARKER));
        if (total > 0) assert.ok(buildEpicCompleteComment(progress).includes(
            total === 1 ? 'All 1 issue has' : 'All 2 issues have'));
        if (total > 0) assert.ok(buildEpicCompleteComment({ ...progress, unit: 'pullRequests' }).includes(
            total === 1 ? 'All 1 child pull request has' : 'All 2 child pull requests have'));
    }
    const incomplete = buildEpicFinalMergeComment(
        { merged: 1, total: 2, excluded: 0, mergedPullRequests: [201] },
        { epicPrNumber: 501, baseBranch: 'main', planName: 'Big Plan' },
    );
    assert.match(incomplete, /Epic merged: Big Plan/);
    assert.ok(!incomplete.includes('All planned epic work'));
});

test('final marker still reads the aggregate membership boundary', async () => {
    const octokit = createOctokit([{ number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z' }]);
    octokit.epicMerged = true;
    await updateEpicMergeProgress({ ...baseRequest, mergedChildPrNumber: null }, 'test', { getOctokit: async () => octokit });
    octokit.calls.length = 0;
    const result = await updateEpicMergeProgress(baseRequest, 'test', { getOctokit: async () => octokit });
    assert.equal(result.trackingComment, 'unchanged');
    assert.ok(octokit.calls.some(c => c.route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}'));
});

test('a human final marker cannot suppress the PR read or readiness', async () => {
    const octokit = createOctokit([], [{
        id: 1, user: { login: 'someone' },
        body: 'Epic PR #500 has been merged into main.\n' + EPIC_FINAL_MERGE_MARKER,
    }]);
    octokit.childReads[201] = { merged_at: '2026-10-09T00:00:00Z' };
    await updateEpicMergeProgress(baseRequest, 'test', { getOctokit: async () => octokit });
    assert.ok(octokit.calls.some(c => c.route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}'));
    assert.ok(octokit.comments.some(c => c.body.includes(EPIC_COMPLETE_MARKER)));
});

for (const mergedChildPrNumber of [201, 202, null]) {
    test(`successor excludes shipped children and plan placeholders (trigger ${mergedChildPrNumber})`, async () => {
        const octokit = createOctokit([
            { number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z' },
            { number: 202, state: 'closed', merged_at: '2026-10-09T02:00:00Z' },
            { number: 203, state: 'open', merged_at: null },
        ]);
        octokit.history = [
            { number: 500, merged_at: '2026-10-09T01:00:00Z' },
            { number: 499, merged_at: 'invalid' },
            { number: 501, merged_at: '2026-10-09T03:00:00Z' },
            { number: 502, merged_at: '2026-10-09T04:00:00Z' },
        ];
        octokit.epicMerged = mergedChildPrNumber === null;
        const result = await updateEpicMergeProgress({
            ...baseRequest, epicPrNumber: 501, mergedChildPrNumber,
            planIssues: [
                planIssue(100, PlanIssueStatus.MERGED, 201),
                planIssue(101, PlanIssueStatus.MERGED, 202),
                planIssue(102, PlanIssueStatus.UNDER_REVIEW, 203),
                planIssue(103, PlanIssueStatus.PENDING),
            ],
        }, 'test', { getOctokit: async () => octokit });
        assert.deepEqual(result.progress, { merged: 1, total: 3, excluded: 0, mergedPullRequests: [202] });
        assert.ok(!octokit.comments.some(c => c.body.includes(EPIC_COMPLETE_MARKER)));
        assert.ok(!octokit.comments.some(c => c.body.includes('All planned epic work')));
    });
}

for (const mergedChildPrNumber of [204, null]) {
    test(`a successor whose plan issues all shipped through its predecessor does not count a human PR (trigger ${mergedChildPrNumber})`, async () => {
        const octokit = createOctokit([
            { number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z', head: { ref: '100/claude-first' } },
            { number: 202, state: 'closed', merged_at: '2026-10-09T00:30:00Z', head: { ref: '101/claude-second' } },
            { number: 204, state: 'closed', merged_at: '2026-10-09T02:00:00Z', head: { ref: 'fix-ci-cache' } },
        ]);
        octokit.history = [{ number: 500, merged_at: '2026-10-09T01:00:00Z' }];
        octokit.epicMerged = mergedChildPrNumber === null;
        const result = await updateEpicMergeProgress({
            ...baseRequest, epicPrNumber: 501, mergedChildPrNumber,
            planIssues: [planIssue(100, PlanIssueStatus.MERGED, 201), planIssue(101, PlanIssueStatus.MERGED, 202)],
        }, 'test', { getOctokit: async () => octokit });
        assert.deepEqual(result.progress, { merged: 0, total: 0, excluded: 0, mergedPullRequests: [204] });
        assert.ok(!octokit.comments.some(c => c.body.includes('pull request')));
        assert.ok(!octokit.comments.some(c => c.body.includes(EPIC_COMPLETE_MARKER)));
    });
}

for (const mergedChildPrNumber of [205, null]) {
    test(`a successor drops an issue whose alternate PR shipped through its predecessor while its linked PR is open (trigger ${mergedChildPrNumber})`, async () => {
        // Issue #101 still links open #202, but alternate #203 from its branch merged before predecessor #500.
        const octokit = createOctokit([
            { number: 202, state: 'open', merged_at: null, head: { ref: '101/claude-second' } },
            { number: 203, state: 'closed', merged_at: '2026-10-09T00:30:00Z', head: { ref: '101/codex-second' } },
            { number: 204, state: 'closed', merged_at: '2026-10-09T01:30:00Z', head: { ref: 'fix-ci-cache' } },
            { number: 205, state: 'closed', merged_at: '2026-10-09T02:00:00Z', head: { ref: '102/claude-third' } },
        ]);
        octokit.history = [{ number: 500, merged_at: '2026-10-09T01:00:00Z' }];
        octokit.epicMerged = mergedChildPrNumber === null;
        const result = await updateEpicMergeProgress({
            ...baseRequest, epicPrNumber: 501, mergedChildPrNumber,
            planIssues: [planIssue(101, PlanIssueStatus.UNDER_REVIEW, 202), planIssue(102, PlanIssueStatus.MERGED, 205)],
        }, 'test', { getOctokit: async () => octokit });
        assert.deepEqual(result.progress, { merged: 1, total: 1, excluded: 0, mergedPullRequests: [204, 205] });
        if (mergedChildPrNumber !== null) assert.ok(octokit.comments.some(c => c.body.includes(EPIC_COMPLETE_MARKER)));
        else assert.ok(octokit.comments.some(c => c.body.includes('All planned epic work')));
    });
}

test('successor readiness counts only its children, retaining a same-second child the predecessor head excludes', async () => {
    const octokit = createOctokit([
        { number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z' },
        { number: 202, state: 'closed', merged_at: '2026-10-09T01:00:00Z', merge_commit_sha: 'c2' },
    ]);
    octokit.history = [{ number: 500, merged_at: '2026-10-09T01:00:00Z', head: { sha: 'p1' } }];
    octokit.containment['p1...c2'] = 1;
    await updateEpicMergeProgress({ ...baseRequest, epicPrNumber: 501, mergedChildPrNumber: 202 },
        'test', { getOctokit: async () => octokit });
    assert.ok(octokit.comments.some(c => c.body.includes('All 1 child pull request has been merged')));
});

test('a same-second predecessor child without inclusion evidence keeps the obligation instead of being counted', async () => {
    const octokit = createOctokit([{ number: 202, state: 'closed', merged_at: '2026-10-09T01:00:00Z' }]);
    octokit.history = [{ number: 500, merged_at: '2026-10-09T01:00:00Z', head: { sha: 'p1' } }];
    await assert.rejects(updateEpicMergeProgress({ ...baseRequest, epicPrNumber: 501, mergedChildPrNumber: 202 },
        'test', { getOctokit: async () => octokit }), /could not be resolved/);
    assert.equal(octokit.comments.length, 0);
});

test('failed predecessor reads write no comments and propagate for durable retry', async () => {
    const octokit = createOctokit([]);
    octokit.childReads[201] = { merged_at: '2026-10-09T00:00:00Z' };
    const paginate = octokit.paginate;
    octokit.paginate = async (route, parameters) => {
        if (parameters.head) throw new Error('history unavailable');
        return paginate(route, parameters);
    };
    await assert.rejects(updateEpicMergeProgress(baseRequest, 'test', { getOctokit: async () => octokit }), /history unavailable/);
    assert.equal(octokit.comments.length, 0);
});

for (const trigger of [null, 201]) {
    test(`final counts stay within the aggregate boundary (trigger ${trigger})`, async () => {
        const octokit = createOctokit([
            { number: 201, state: 'closed', merged_at: '2026-10-10T19:00:00Z' },
            { number: 202, state: 'closed', merged_at: '2026-10-10T21:00:00Z' },
            { number: 203, state: 'closed', merged_at: '2026-10-10T20:00:00Z', merge_commit_sha: 'c3' },
        ]);
        octokit.epicMerged = true;
        octokit.headSha = 'h1';
        // #203 merged into the epic branch after the epic's head was merged.
        octokit.containment['h1...c3'] = 1;
        const result = await updateEpicMergeProgress({ ...baseRequest, mergedChildPrNumber: trigger,
            planIssues: [201, 202, 203, 204].map(n => planIssue(n, PlanIssueStatus.MERGED, n)),
        }, 'test', { getOctokit: async () => octokit });
        assert.deepEqual(result.progress, { merged: 1, total: 4, excluded: 0, mergedPullRequests: [201] });
        const final = octokit.comments.find(c => c.body.includes(EPIC_FINAL_MERGE_MARKER))!;
        assert.match(final.body, /1 of 4 issues merged/);
        assert.ok(!final.body.includes('All planned epic work'));
    });
}

test('late child evidence edits the final confirmation in place and leaves identical redelivery alone', async () => {
    const pulls = [{ number: 201, state: 'closed', merged_at: '2026-10-10T19:00:00Z' }];
    const octokit = createOctokit(pulls);
    octokit.epicMerged = true;
    const request = { ...baseRequest, mergedChildPrNumber: null,
        planIssues: [planIssue(100, PlanIssueStatus.MERGED, 201), planIssue(101, PlanIssueStatus.MERGED, 202)] };
    // #202 is recorded as merged, but GitHub does not confirm its merge yet.
    octokit.childReads[202] = { state: 'open', merged_at: null };
    const dependencies = { getOctokit: async () => octokit };
    await updateEpicMergeProgress(request, 'test', dependencies);
    const final = octokit.comments.find(c => c.body.includes(EPIC_FINAL_MERGE_MARKER))!;
    assert.match(final.body, /1 of 2 issue/);
    delete octokit.childReads[202];
    pulls.push({ number: 202, state: 'closed', merged_at: '2026-10-10T19:30:00Z' });
    const late = { ...request, mergedChildPrNumber: 202 };
    const result = await updateEpicMergeProgress(late, 'test', dependencies);
    assert.equal(result.completionPosted, false);
    assert.match(final.body, /2 of 2 issue/);
    assert.match(final.body, /All planned epic work/);
    assert.equal(octokit.comments.filter(c => c.body.includes(EPIC_FINAL_MERGE_MARKER)).length, 1);
    octokit.calls.length = 0;
    await updateEpicMergeProgress(late, 'test', dependencies);
    assert.ok(!octokit.calls.some(c => /^(PATCH|POST)/.test(c.route)));
});

test('final confirmation edits check ownership separately from tracking edits', async () => {
    const octokit = createOctokit([{ number: 201, state: 'closed', merged_at: '2026-10-10T19:00:00Z' }], [
        { id: 1, body: `old final\n${EPIC_FINAL_MERGE_MARKER}`, user: { login: 'propr-dev[bot]' } },
    ]);
    octokit.epicMerged = true;
    let writes = 0;
    await assert.rejects(updateEpicMergeProgress({ ...baseRequest, mergedChildPrNumber: null }, 'test', {
        getOctokit: async () => octokit,
        assertOwned: async () => { if (++writes === 2) throw new Error('lease lost'); },
    }), /lease lost/);
    assert.equal(octokit.comments[0].body, `old final\n${EPIC_FINAL_MERGE_MARKER}`);
});

test('unknown aggregate base skips history instead of querying the display fallback', async () => {
    const octokit = createOctokit([]);
    octokit.epicMerged = true;
    octokit.base = undefined;
    await updateEpicMergeProgress({ ...baseRequest, mergedChildPrNumber: null }, 'test', { getOctokit: async () => octokit });
    assert.ok(!octokit.calls.some(c => c.parameters.head));
    assert.ok(octokit.comments.some(c => c.body.includes('merged into the target branch')));
});

test('missing aggregate boundary retains the obligation by failing before writes', async () => {
    const octokit = createOctokit([]);
    octokit.epicMerged = true;
    octokit.mergedAt = 'invalid';
    await assert.rejects(updateEpicMergeProgress({ ...baseRequest, mergedChildPrNumber: null }, 'test', {
        getOctokit: async () => octokit,
    }), /boundary unavailable/);
    assert.equal(octokit.comments.length, 0);
});

test('a merged destination changed since handler validation cannot post completion', async () => {
    const octokit = createOctokit([]);
    octokit.epicMerged = true;
    octokit.base = 'release/next';
    await assert.rejects(updateEpicMergeProgress(baseRequest, 'test', { getOctokit: async () => octokit }), /default branch/);
    assert.equal(octokit.comments.length, 0);
});

test('a delayed child update of an epic merged into its plan base branch posts final confirmation', async () => {
    const octokit = createOctokit([{ number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z' }]);
    octokit.epicMerged = true;
    octokit.base = 'release/next';
    await updateEpicMergeProgress({ ...baseRequest, planBaseBranch: 'release/next' }, 'test', { getOctokit: async () => octokit });
    assert.ok(octokit.comments.some(c => c.body.includes(EPIC_FINAL_MERGE_MARKER)));
});

test('merged candidate order follows merge time and reads the child only once', async () => {
    const { findEpicPRNumber } = await import('../packages/core/src/webhook/epicMergeEvidence.js');
    let childReads = 0;
    const octokit = {
        async paginate() { return [
            { number: 502, state: 'closed', merged_at: '2026-10-10T22:00:00Z', base: { ref: 'trunk' } },
            { number: 501, state: 'closed', merged_at: '2026-10-10T21:00:00Z', base: { ref: 'trunk' } },
            { number: 499, state: 'closed', merged_at: '2026-10-10T18:00:00Z', base: { ref: 'trunk' } },
            { number: 498, state: 'closed', merged_at: '2026-10-10T19:30:00Z', base: { ref: 'release/next' } },
            { number: 500, state: 'closed', merged_at: '2026-10-10T20:00:00Z', base: { ref: 'trunk' } },
        ]; },
        async request(route: string) {
            if (route === 'GET /repos/{owner}/{repo}') return { data: { default_branch: 'trunk' } };
            childReads++;
            return { data: { merged_at: '2026-10-10T19:00:00Z' } };
        },
    };
    assert.equal(await findEpicPRNumber(octokit as never, baseRequest), 500);
    assert.equal(childReads, 1);
});

test('an older-numbered aggregate merged later cannot erase outstanding work from a final report', async () => {
    const octokit = createOctokit([
        { number: 201, state: 'closed', merged_at: '2026-10-10T19:00:00Z' },
        { number: 202, state: 'closed', merged_at: '2026-10-10T21:00:00Z' },
    ]);
    octokit.history = [{ number: 499, merged_at: '2026-10-10T22:00:00Z' }];
    octokit.epicMerged = true;
    const result = await updateEpicMergeProgress({ ...baseRequest, mergedChildPrNumber: null }, 'test', {
        getOctokit: async () => octokit,
    });
    assert.deepEqual(result.progress, { merged: 1, total: 2, excluded: 0, mergedPullRequests: [201], unit: 'pullRequests' });
});

test('a delayed child missing from the list uses its timestamp for final counts', async () => {
    const octokit = createOctokit([]);
    octokit.epicMerged = true;
    octokit.childReads[201] = { merged_at: '2026-10-10T19:00:00Z' };
    const result = await updateEpicMergeProgress(baseRequest, 'test', { getOctokit: async () => octokit });
    assert.deepEqual(result.progress, { merged: 1, total: 1, excluded: 0, mergedPullRequests: [201], unit: 'pullRequests' });
});

for (const trigger of [null, 201]) {
    test(`a stale unmerged child row is reconciled before the final count (trigger ${trigger})`, async () => {
        // The list still shows #201's pre-merge row after it merged; the plan
        // (and, for a delayed delivery, the webhook) already know it merged.
        const octokit = createOctokit([{ number: 201, state: 'open', merged_at: null }]);
        octokit.epicMerged = true;
        octokit.childReads[201] = { state: 'closed', merged_at: '2026-10-10T19:00:00Z' };
        const result = await updateEpicMergeProgress({
            ...baseRequest, mergedChildPrNumber: trigger, planIssues: [planIssue(100, PlanIssueStatus.MERGED, 201)],
        }, 'test', { getOctokit: async () => octokit });
        assert.deepEqual(result.progress, { merged: 1, total: 1, excluded: 0, mergedPullRequests: [201] });
        assert.equal(childReadsOf(octokit, 201), 1);
        const final = octokit.comments.find(c => c.body.includes(EPIC_FINAL_MERGE_MARKER))!;
        assert.match(final.body, /1 of 1 issue merged/);
        assert.match(final.body, /All planned epic work is now merged/);
    });
}

test('an aggregate delivery reads a merged plan PR missing from the list and applies the boundary', async () => {
    const octokit = createOctokit([{ number: 201, state: 'closed', merged_at: '2026-10-10T19:00:00Z' }]);
    octokit.epicMerged = true;
    octokit.childReads[202] = { state: 'closed', merged_at: '2026-10-10T19:30:00Z' };
    octokit.childReads[203] = { state: 'closed', merged_at: '2026-10-10T21:00:00Z' };
    const result = await updateEpicMergeProgress({
        ...baseRequest, mergedChildPrNumber: null,
        planIssues: [planIssue(100, PlanIssueStatus.MERGED, 201), planIssue(101, PlanIssueStatus.MERGED, 202), planIssue(102, PlanIssueStatus.MERGED, 203)],
    }, 'test', { getOctokit: async () => octokit });
    // #203 merged after the epic and stays outstanding; a fresh row needs no read.
    assert.deepEqual(result.progress, { merged: 2, total: 3, excluded: 0, mergedPullRequests: [201, 202] });
    assert.equal(childReadsOf(octokit, 201), 0);
    assert.match(octokit.comments.find(c => c.body.includes(EPIC_FINAL_MERGE_MARKER))!.body, /2 of 3 issues merged/);
});

test('a merged plan PR targeting another base stays outstanding in the final report', async () => {
    const octokit = createOctokit([{ number: 201, state: 'closed', merged_at: '2026-10-10T19:00:00Z' }]);
    octokit.epicMerged = true;
    octokit.childReads[202] = { state: 'closed', merged_at: '2026-10-10T19:30:00Z', base: { ref: 'main' } };
    const result = await updateEpicMergeProgress({
        ...baseRequest, mergedChildPrNumber: null,
        planIssues: [planIssue(100, PlanIssueStatus.MERGED, 201), planIssue(101, PlanIssueStatus.MERGED, 202)],
    }, 'test', { getOctokit: async () => octokit });
    assert.deepEqual(result.progress, { merged: 1, total: 2, excluded: 0, mergedPullRequests: [201] });
    assert.ok(!octokit.comments.some(c => c.body.includes('All planned epic work')));
});

for (const trigger of [null, 201]) {
    test(`unreadable child evidence writes nothing and propagates for retry (trigger ${trigger})`, async () => {
        const octokit = createOctokit([{ number: 201, state: 'open', merged_at: null }]);
        octokit.epicMerged = true;
        const request = octokit.request;
        octokit.request = async (route, parameters) => {
            if (parameters.pull_number === 201) throw new Error('child unavailable');
            return request(route, parameters);
        };
        await assert.rejects(updateEpicMergeProgress({
            ...baseRequest, mergedChildPrNumber: trigger, planIssues: [planIssue(100, PlanIssueStatus.MERGED, 201)],
        }, 'test', { getOctokit: async () => octokit }), /child unavailable/);
        assert.equal(octokit.comments.length, 0);
    });
}

for (const epicMerged of [false, true]) {
    test(`a triggering child whose merge GitHub cannot confirm keeps the obligation (epic merged: ${epicMerged})`, async () => {
        const octokit = createOctokit([{ number: 201, state: 'open', merged_at: null }]);
        octokit.epicMerged = epicMerged;
        await assert.rejects(updateEpicMergeProgress(baseRequest, 'test', { getOctokit: async () => octokit }), /#201 could not be confirmed/);
        assert.equal(octokit.comments.length, 0);
    });
}

test('a stale triggering row on an open epic recovers its timestamp for the shipped check', async () => {
    // #201 merged before predecessor #500 merged, so the successor must not count it.
    const octokit = createOctokit([{ number: 201, state: 'open', merged_at: null }, { number: 202, state: 'closed', merged_at: '2026-10-09T02:00:00Z' }]);
    octokit.history = [{ number: 500, merged_at: '2026-10-09T01:00:00Z' }];
    octokit.childReads[201] = { state: 'closed', merged_at: '2026-10-09T00:00:00Z' };
    const result = await updateEpicMergeProgress({ ...baseRequest, epicPrNumber: 501 }, 'test', { getOctokit: async () => octokit });
    assert.deepEqual(result.progress, { merged: 1, total: 1, excluded: 0, mergedPullRequests: [202], unit: 'pullRequests' });
});

// The epic's merge commit per merge method: only a merge commit keeps the child's commit as an ancestor.
const EPIC_MERGE_COMMITS = { merge: 'e1', squash: 'squashed-e1', rebase: 'rebased-e1' } as const;

for (const [method, mergeCommitSha] of Object.entries(EPIC_MERGE_COMMITS)) {
    test(`a child merged in the epic's second is included when the epic's pre-merge head contains it (${method} merge)`, async () => {
        const octokit = createOctokit([{ number: 201, state: 'closed', merged_at: '2026-10-10T20:00:00Z', merge_commit_sha: 'c1' }]);
        octokit.epicMerged = true;
        octokit.mergeCommitSha = mergeCommitSha;
        octokit.headSha = 'h1';
        octokit.containment['h1...c1'] = 0;
        const result = await updateEpicMergeProgress({ ...baseRequest, mergedChildPrNumber: null }, 'test', { getOctokit: async () => octokit });
        assert.deepEqual(result.progress, { merged: 1, total: 1, excluded: 0, mergedPullRequests: [201], unit: 'pullRequests' });
        const final = octokit.comments.find(c => c.body.includes(EPIC_FINAL_MERGE_MARKER))!;
        assert.match(final.body, /1 of 1 pull request merged/);
        assert.match(final.body, /All planned epic work is now merged/);
        const compares = octokit.calls.filter(c => c.route === 'GET /repos/{owner}/{repo}/compare/{basehead}');
        assert.ok(compares.length > 0);
        assert.ok(compares.every(c => c.parameters.basehead === 'h1...c1'), 'the rewritten merge commit is never the comparison base');
    });

    test(`a child merged into the epic branch in the epic's second after its head is excluded (${method} merge)`, async () => {
        const octokit = createOctokit([{ number: 201, state: 'closed', merged_at: '2026-10-10T20:00:00Z', merge_commit_sha: 'c1' }]);
        octokit.epicMerged = true;
        octokit.mergeCommitSha = mergeCommitSha;
        octokit.headSha = 'h1';
        octokit.containment['h1...c1'] = 1;
        const result = await updateEpicMergeProgress({ ...baseRequest, mergedChildPrNumber: null }, 'test', { getOctokit: async () => octokit });
        assert.deepEqual(result.progress, { merged: 0, total: 1, excluded: 0, mergedPullRequests: [], unit: 'pullRequests' });
        const final = octokit.comments.find(c => c.body.includes(EPIC_FINAL_MERGE_MARKER))!;
        assert.match(final.body, /0 of 1 pull request merged/);
        assert.ok(!final.body.includes('All planned epic work'));
    });
}

test('a same-second plan issue proven included keeps its merged status in the final report', async () => {
    const octokit = createOctokit([{ number: 201, state: 'closed', merged_at: '2026-10-10T20:00:00Z', merge_commit_sha: 'c1' }]);
    octokit.epicMerged = true;
    octokit.mergeCommitSha = 'squashed-e1';
    octokit.headSha = 'h1';
    octokit.containment['h1...c1'] = 0;
    const result = await updateEpicMergeProgress({
        ...baseRequest, mergedChildPrNumber: 201,
        planIssues: [planIssue(100, PlanIssueStatus.MERGED, 201), planIssue(101, PlanIssueStatus.MERGED, 202)],
    }, 'test', { getOctokit: async () => octokit });
    assert.deepEqual(result.progress, { merged: 1, total: 2, excluded: 0, mergedPullRequests: [201] });
});

for (const detail of ['the comparison returns 404', 'the epic head is unknown', 'the child merge commit is unknown'] as const) {
    test(`same-second inclusion is unresolved, not exclusion, when ${detail}`, async () => {
        const childMergeCommitSha = detail === 'the child merge commit is unknown' ? null : 'c1';
        const octokit = createOctokit([{ number: 201, state: 'closed', merged_at: '2026-10-10T20:00:00Z', merge_commit_sha: childMergeCommitSha }]);
        octokit.epicMerged = true;
        octokit.headSha = detail === 'the epic head is unknown' ? null : 'h1';
        if (detail === 'the comparison returns 404') {
            const request = octokit.request;
            octokit.request = async (route, parameters) => {
                if (route === 'GET /repos/{owner}/{repo}/compare/{basehead}') throw Object.assign(new Error('compare failed'), { status: 404 });
                return request(route, parameters);
            };
        }
        await assert.rejects(updateEpicMergeProgress({ ...baseRequest, mergedChildPrNumber: null }, 'test', { getOctokit: async () => octokit }), /could not be resolved/);
        assert.equal(octokit.comments.length, 0);
    });
}

test('same-second containment propagates other comparison failures', async () => {
    const octokit = createOctokit([{ number: 201, state: 'closed', merged_at: '2026-10-10T20:00:00Z', merge_commit_sha: 'c1' }]);
    octokit.epicMerged = true;
    octokit.headSha = 'h1';
    const request = octokit.request;
    octokit.request = async (route, parameters) => {
        if (route === 'GET /repos/{owner}/{repo}/compare/{basehead}') throw Object.assign(new Error('compare failed'), { status: 500 });
        return request(route, parameters);
    };
    await assert.rejects(updateEpicMergeProgress({ ...baseRequest, mergedChildPrNumber: null }, 'test', { getOctokit: async () => octokit }), /compare failed/);
    assert.equal(octokit.comments.length, 0);
});

test('a child merged in the predecessor\'s second is shipped once the predecessor head contains it, with no empty tracking comment', async () => {
    const octokit = createOctokit([
        { number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z' },
        { number: 202, state: 'closed', merged_at: '2026-10-09T01:00:00Z', merge_commit_sha: 'c2' },
    ]);
    octokit.history = [{ number: 500, merged_at: '2026-10-09T01:00:00Z', merge_commit_sha: 'squashed-p1', head: { sha: 'p1' } }];
    octokit.containment['p1...c2'] = 0;
    const result = await updateEpicMergeProgress({ ...baseRequest, epicPrNumber: 501, mergedChildPrNumber: 202 },
        'test', { getOctokit: async () => octokit });
    assert.deepEqual(result.progress, { merged: 0, total: 0, excluded: 0, mergedPullRequests: [], unit: 'pullRequests' });
    assert.equal(result.trackingComment, 'skipped');
    assert.deepEqual(octokit.comments, []);
});

test('an existing tracking comment is still updated when nothing remains to track', async () => {
    const octokit = createOctokit([], [{ id: 1, body: `stale\n${EPIC_PROGRESS_MARKER}`, user: { login: 'propr-dev[bot]' } }]);
    octokit.childReads[201] = { merged_at: '2026-10-09T00:00:00Z' };
    octokit.history = [{ number: 500, merged_at: '2026-10-09T01:00:00Z' }];
    const result = await updateEpicMergeProgress({ ...baseRequest, epicPrNumber: 501 }, 'test', { getOctokit: async () => octokit });
    assert.equal(result.trackingComment, 'updated');
    assert.match(octokit.comments[0].body, /0 of 0 pull requests merged/);
});

test('planned issues closed without a merge are still reported when no PR is counted', async () => {
    const octokit = createOctokit([]);
    octokit.childReads[201] = { merged_at: '2026-10-09T00:00:00Z' };
    octokit.history = [{ number: 500, merged_at: '2026-10-09T01:00:00Z' }];
    const result = await updateEpicMergeProgress({ ...baseRequest, epicPrNumber: 501, planIssues: [planIssue(100, PlanIssueStatus.CLOSED, 202)] },
        'test', { getOctokit: async () => octokit });
    assert.equal(result.trackingComment, 'created');
    assert.match(octokit.comments[0].body, /1 planned issue was closed without a merge/);
});

test('the merged-into line of the tracking comment precedes its marker', async () => {
    const octokit = createOctokit([{ number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z' }]);
    octokit.epicMerged = true;
    await updateEpicMergeProgress({ ...baseRequest, mergedChildPrNumber: null }, 'test', { getOctokit: async () => octokit });
    const tracking = octokit.comments.find(c => c.body.includes(EPIC_PROGRESS_MARKER))!;
    assert.ok(tracking.body.endsWith(EPIC_PROGRESS_MARKER));
    assert.match(tracking.body, /✅ This epic PR has been merged into main\.\n\n---/);
    assert.equal(tracking.body, buildEpicProgressComment(
        { merged: 1, total: 1, excluded: 0, mergedPullRequests: [201], unit: 'pullRequests' }, 'Big Plan', 'main'));
});

test('canCarryChild settles equal merge timestamps against the epic head and reuses given evidence', async () => {
    const { canCarryChild } = await import('../packages/core/src/webhook/epicMergeEvidence.js');
    const routes: string[] = [];
    const octokit = {
        async request(route: string, parameters: Record<string, unknown>) {
            routes.push(route);
            if (route === 'GET /repos/{owner}/{repo}/compare/{basehead}') return { data: { ahead_by: parameters.basehead === 'h1...c1' ? 0 : 1 } };
            throw new Error(`Unexpected ${route}`);
        },
    } as never;
    const epic = { state: 'closed', merged_at: '2026-10-10T20:00:00Z', base: { ref: 'main' }, merge_commit_sha: 'squashed-e1', head: { sha: 'h1' } };
    const evidence = { defaultBranch: 'main', childMergedAt: '2026-10-10T20:00:00Z', childMergeCommitSha: 'c1' };
    assert.equal(await canCarryChild(octokit, baseRequest, epic, evidence), true);
    assert.equal(await canCarryChild(octokit, baseRequest, epic, async () => ({ ...evidence, childMergeCommitSha: 'c2' })), false);
    await assert.rejects(canCarryChild(octokit, baseRequest, epic, { ...evidence, childMergeCommitSha: null }), /could not be resolved/);
    await assert.rejects(canCarryChild(octokit, baseRequest, { ...epic, head: null }, evidence), /could not be resolved/);
    assert.deepEqual(routes, ['GET /repos/{owner}/{repo}/compare/{basehead}', 'GET /repos/{owner}/{repo}/compare/{basehead}']);
});

test('a merged epic reads as merged in its progress comment: no progress bar, percentage or pending mark', () => {
    // #3456 ended as `3 out of 4 PRs merged ⏳ 75%` above `✅ This epic PR has been merged into main.`
    const partial = buildEpicProgressComment({ merged: 3, total: 4, excluded: 0, mergedPullRequests: [201, 202, 203] }, 'Big Plan', 'main');
    assert.match(partial, /^\*\*3 of 4 issues merged\*\*$/m);
    assert.match(partial, /_1 issue was not merged into this epic branch before the epic PR merged\._/);
    assert.doesNotMatch(partial, /%|⏳|[█░]/);
    assert.match(partial, /✅ This epic PR has been merged into main\./);
    const complete = buildEpicProgressComment({ merged: 3, total: 3, excluded: 1, mergedPullRequests: [201, 202, 203] }, 'Big Plan', 'main');
    assert.match(complete, /^\*\*3 of 3 issues merged\*\* ✅$/m);
    assert.doesNotMatch(complete, /%|⏳|not merged into this epic branch/);
    assert.match(buildEpicProgressComment({ merged: 3, total: 4, excluded: 0, mergedPullRequests: [] }, 'Big Plan'), /\*\*3 of 4 issues merged\*\* ⏳\n\n`[█░]{10}` 75%/,
        'an open epic keeps its bar');
});

test('the final report of a merged epic counts plan issues only, as the open epic did', async () => {
    const octokit = createOctokit([
        { number: 201, state: 'closed', merged_at: '2026-10-09T00:00:00Z', head: { ref: '100/claude-first' } },
        { number: 202, state: 'closed', merged_at: '2026-10-09T01:00:00Z', head: { ref: '101/claude-second' } },
        { number: 203, state: 'closed', merged_at: '2026-10-09T02:00:00Z', head: { ref: 'human-test-fix' } },
    ]);
    octokit.epicMerged = true;
    const result = await updateEpicMergeProgress({
        ...baseRequest, mergedChildPrNumber: null,
        planIssues: [planIssue(100, PlanIssueStatus.MERGED, 201), planIssue(101, PlanIssueStatus.MERGED, 202), planIssue(102, PlanIssueStatus.CLOSED)],
    }, 'test', { getOctokit: async () => octokit });
    assert.deepEqual(result.progress, { merged: 2, total: 2, excluded: 1, mergedPullRequests: [201, 202, 203] });
    const tracking = octokit.comments.find(c => c.body.includes(EPIC_PROGRESS_MARKER))!;
    const final = octokit.comments.find(c => c.body.includes(EPIC_FINAL_MERGE_MARKER))!;
    assert.match(tracking.body, /\*\*2 of 2 issues merged\*\* ✅/);
    assert.doesNotMatch(tracking.body, /%|⏳/);
    assert.match(final.body, /\*\*2 of 2 issues merged\*\* into main/);
    assert.match(final.body, /All planned epic work is now merged\./);
});
