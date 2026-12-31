import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';

// Every GitHub read must go through the injected client; the App default is never reached.
const actualGithubAuth = await import('../src/auth/githubAuth.js');
await mock.module('../src/auth/githubAuth.js', { namedExports: { ...actualGithubAuth, getAuthenticatedOctokit: async () => { throw new Error('use the injected client'); } } });

const { evaluatePullRequestReadiness, PullRequestReadinessUnavailableError } = await import('../src/webhook/pullRequestReadiness.js');
const { NO_CI_GRACE_MS } = await import('../src/webhook/checkRunHelpers.js');
const { closeConnection } = await import('../src/db/connection.js');
after(closeConnection);
type Deps = import('../src/webhook/pullRequestReadiness.js').PullRequestReadinessDeps;
type ScoreFact = import('../src/webhook/pullRequestReadiness.js').ReviewScoreFact;

const HEAD = 'a'.repeat(40);
const OLD_HEAD = 'b'.repeat(40);
const NOW = Date.parse('2026-11-12T12:00:00.000Z');

interface Fixture {
    pr: Record<string, unknown>;
    checkRuns: Array<{ name: string; status: string; conclusion: string | null }>;
    status: { state: string; total_count: number; statuses: Array<{ context: string; state: string }> };
    commits?: Record<string, unknown>;
    checkRunsError?: boolean;
    reviews: Array<{ state: string; user: { login: string } }>;
    reviewsError?: boolean;
    reviewDecision: string | null;
    issueLabels: Record<number, string[]>;
    issueError?: boolean;
    /** PR fields every read after the first one returns, as if another actor pushed meanwhile. */
    prAfterFirstRead?: Record<string, unknown>;
    workflow?: string;
    files: Array<{ filename: string }>;
}

function fixture(overrides: Partial<Fixture> & { pr?: Record<string, unknown> } = {}): Fixture {
    const { pr, ...rest } = overrides;
    return {
        checkRuns: [{ name: 'test', status: 'completed', conclusion: 'success' }],
        status: { state: 'success', total_count: 0, statuses: [] },
        reviews: [{ state: 'APPROVED', user: { login: 'maintainer' } }],
        reviewDecision: 'APPROVED',
        issueLabels: {},
        files: [{ filename: 'src/app.ts' }],
        ...rest,
        pr: {
            number: 7, node_id: 'PR_7', state: 'open', merged: false, merged_at: null, draft: false, body: '',
            head: { sha: HEAD, ref: 'feature' }, base: { ref: 'main', repo: { name: 'app', owner: { login: 'acme' } } }, labels: [], mergeable: true, mergeable_state: 'clean',
            changed_files: 1, auto_merge: null, ...pr,
        },
    };
}

/** A GitHub fake that answers only reads and records every call, so a write would be visible. */
function fakeGitHub(state: Fixture) {
    const calls: string[] = [];
    const octokit = {
        async request(route: string, params: Record<string, unknown> = {}) {
            const prReads = calls.filter(call => call === 'GET /repos/{owner}/{repo}/pulls/{pull_number}').length;
            calls.push(route);
            switch (route) {
                case 'GET /repos/{owner}/{repo}/pulls/{pull_number}':
                    return { data: prReads > 0 && state.prAfterFirstRead ? { ...state.pr, ...state.prAfterFirstRead } : state.pr };
                case 'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews': {
                    if (state.reviewsError) throw Object.assign(new Error('reviews down'), { status: 502 });
                    const perPage = Number(params.per_page ?? 30);
                    const page = Number(params.page ?? 1);
                    return { data: state.reviews.slice((page - 1) * perPage, page * perPage) };
                }
                case 'GET /repos/{owner}/{repo}/commits/{ref}/check-runs':
                    if (state.checkRunsError) throw Object.assign(new Error('checks down'), { status: 502 });
                    return { data: { check_runs: state.checkRuns } };
                case 'GET /repos/{owner}/{repo}/commits/{ref}': return { data: state.commits?.[String(params.ref)] };
                case 'GET /repos/{owner}/{repo}/commits/{ref}/status': return { data: state.status };
                case 'GET /repos/{owner}/{repo}/issues/{issue_number}':
                    if (state.issueError) throw Object.assign(new Error('issues down'), { status: 502 });
                    return { data: { labels: (state.issueLabels[Number(params.issue_number)] ?? []).map(name => ({ name })) } };
                case 'GET /repos/{owner}/{repo}/contents/{path}':
                    if (state.workflow === undefined) throw Object.assign(new Error('Not Found'), { status: 404 });
                    return { data: { type: 'file', encoding: 'base64', size: state.workflow.length, content: Buffer.from(state.workflow).toString('base64') } };
                case 'GET /repos/{owner}/{repo}/pulls/{pull_number}/files': return { data: Number(params.page) === 1 ? state.files : [] };
                default: throw new Error(`unexpected GitHub call ${route}`);
            }
        },
        async graphql<T>(query: string): Promise<T> {
            calls.push(`graphql ${query.trim().split(/[({]/)[0]}`);
            return { repository: { pullRequest: { reviewDecision: state.reviewDecision } } } as T;
        },
    };
    return { octokit, calls };
}

/** A Redis stand-in that refuses writes; the head-observation key is only ever read. */
function observationStore(values: Record<string, string> = {}) {
    const writes: string[] = [];
    const store = {
        async get(key: string) { return values[key] ?? null; },
        async set(key: string) { writes.push(`set ${key}`); return 'OK'; },
        async del(key: string) { writes.push(`del ${key}`); return 1; },
    };
    return { store, writes };
}

const score = (overrides: Partial<ScoreFact> = {}): ScoreFact => ({
    task_id: 'review-1', score: 9, goal: null, goal_reached: null, blocker_count: 0, head_sha: HEAD, ...overrides,
});

async function evaluate(state: Fixture, deps: Partial<Deps> = {}, spelling: [owner: string, repo: string] = ['acme', 'app']) {
    const github = fakeGitHub(state);
    const observations = observationStore();
    const result = await evaluatePullRequestReadiness(spelling[0], spelling[1], 7, {
        octokit: github.octokit,
        observations: observations.store,
        loadCleanBranchDispatch: async () => false,
        loadReviewScores: async () => [score()],
        loadNonBlockingChecks: async () => [],
        loadUltrafixState: async () => null,
        loadActiveWork: async () => ({ activeTasks: [], queuedJobs: [] }),
        loadRatingGoal: async () => 8,
        now: () => NOW,
        ...deps,
    });
    return { result, github, observations };
}

const gateOf = (result: { gates: Array<{ gate: string; status: string; reason: string }> }, name: string) => {
    const found = result.gates.find(item => item.gate === name);
    assert.ok(found, `gate ${name} is reported`);
    return found;
};

test('a green, clean, approved PR reviewed at goal on its head with no active work is ready', async () => {
    const { result } = await evaluate(fixture());
    assert.equal(result.verdict, 'ready');
    assert.deepEqual(result.blockingReasons, []);
    assert.deepEqual(result.waitingReasons, []);
    assert.deepEqual(result.gates.map(item => item.gate),
        ['open', 'not_draft', 'checks', 'mergeable', 'human_review', 'ai_review', 'ultrafix', 'active_work', 'policy']);
    assert.deepEqual(result.review, { score: 9, goal: 8, goalReached: true, reviewedHead: HEAD, matchesCurrentHead: true });
    assert.deepEqual(result.checks, { reason: 'checks_passing', blockingFailed: [], blockingPending: [], nonBlockingCount: 0 });
    assert.deepEqual(result.ultrafix, { active: false, completionStatus: null, labelPresent: false });
    assert.deepEqual(result.autoMerge, { eligible: 'ineligible', reason: 'no_auto_merge_label', policy: null });
    assert.equal(gateOf(result, 'policy').status, 'not_applicable');
    assert.equal(gateOf(result, 'policy').reason, 'auto_merge_not_requested');
    assert.equal(gateOf(result, 'ultrafix').reason, 'ultrafix_not_requested');
    assert.equal(gateOf(result, 'human_review').reason, 'approved');
    assert.equal(result.evaluatedAt, new Date(NOW).toISOString());
    assert.equal(result.head, HEAD);
    assert.equal(result.base, 'main');
});

test('the read performs no GitHub write, no Redis write and never updates the branch or merges', async () => {
    // Auto-merge requested, so the policy (contents, files) is read too; no CI, so the observation key is consulted.
    const { result, github, observations } = await evaluate(fixture({
        pr: { labels: [{ name: 'auto-merge' }], mergeable_state: 'behind', auto_merge: { enabled_by: { login: 'propr[bot]' } } },
        checkRuns: [],
        workflow: 'auto_merge:\n  require_up_to_date: true\n',
    }));
    assert.equal(result.checks.reason, 'waiting_for_ci');
    assert.ok(github.calls.length > 0);
    for (const call of github.calls) assert.match(call, /^(GET |graphql query)/, `${call} is a read`);
    assert.ok(!github.calls.some(call => /merge|update-branch/.test(call) && !call.startsWith('GET ')), 'no merge or branch update');
    assert.ok(github.calls.includes('GET /repos/{owner}/{repo}/contents/{path}'), 'the policy was read');
    assert.deepEqual(observations.writes, [], 'the head-observation key is never written or cleared');
});

test('the read leaves the head-observation key alone even when the head has CI', async () => {
    const key = 'auto-merge:head-observed:acme:app:7';
    const { store, writes } = observationStore({ [key]: JSON.stringify({ sha: HEAD, observedAt: NOW - 1_000 }) });
    const { result } = await evaluate(fixture(), { observations: store });
    assert.equal(result.checks.reason, 'checks_passing');
    assert.deepEqual(writes, []);
});

test('open gate: merged and closed PRs take their verdict from the PR state', async () => {
    const merged = (await evaluate(fixture({ pr: { state: 'closed', merged: true } }))).result;
    assert.equal(merged.verdict, 'merged');
    assert.equal(merged.state, 'merged');
    assert.deepEqual(gateOf(merged, 'open'), { gate: 'open', status: 'fail', reason: 'pull_request_merged' });
    const closed = (await evaluate(fixture({ pr: { state: 'closed' } }))).result;
    assert.equal(closed.verdict, 'closed');
    assert.deepEqual(closed.blockingReasons, ['pull_request_closed']);
});

test('not_draft gate: a draft is blocked', async () => {
    const { result } = await evaluate(fixture({ pr: { draft: true, mergeable_state: 'draft' } }));
    assert.equal(result.verdict, 'blocked');
    assert.equal(result.draft, true);
    assert.ok(result.blockingReasons.includes('draft'));
    assert.equal(gateOf(result, 'mergeable').reason, 'merge_state_unknown');
});

test('checks gate: failing, pending, no CI, CI not yet registered and unreadable CI', async () => {
    const failed = (await evaluate(fixture({ checkRuns: [{ name: 'lint', status: 'completed', conclusion: 'failure' }, { name: 'flaky', status: 'completed', conclusion: 'failure' }] }), {
        loadNonBlockingChecks: async () => ['flaky'],
    })).result;
    assert.deepEqual(gateOf(failed, 'checks'), { gate: 'checks', status: 'fail', reason: 'checks_not_passing', detail: 'Failed: lint' });
    assert.deepEqual(failed.checks, { reason: 'checks_not_passing', blockingFailed: ['lint'], blockingPending: [], nonBlockingCount: 1 });
    assert.equal(failed.verdict, 'blocked');

    const pending = (await evaluate(fixture({ checkRuns: [{ name: 'test', status: 'in_progress', conclusion: null }], pr: { mergeable_state: 'blocked' } }))).result;
    assert.equal(gateOf(pending, 'checks').status, 'waiting');
    assert.equal(gateOf(pending, 'checks').reason, 'checks_not_passing');
    // Branch protection holds the merge only because CI is still running.
    assert.equal(gateOf(pending, 'mergeable').status, 'waiting');
    assert.equal(gateOf(pending, 'mergeable').reason, 'branch_protection_blocked');
    assert.equal(pending.verdict, 'waiting');

    const key = 'auto-merge:head-observed:acme:app:7';
    const observedLongAgo = observationStore({ [key]: JSON.stringify({ sha: HEAD, observedAt: NOW - NO_CI_GRACE_MS }) });
    const noCi = (await evaluate(fixture({ checkRuns: [] }), { observations: observedLongAgo.store })).result;
    assert.deepEqual(gateOf(noCi, 'checks'), { gate: 'checks', status: 'pass', reason: 'no_ci' });

    const otherHead = observationStore({ [key]: JSON.stringify({ sha: OLD_HEAD, observedAt: NOW - NO_CI_GRACE_MS }) });
    const waiting = (await evaluate(fixture({ checkRuns: [] }), { observations: otherHead.store })).result;
    assert.equal(gateOf(waiting, 'checks').reason, 'waiting_for_ci');
    assert.ok(waiting.waitingReasons.includes('waiting_for_ci'));

    const unavailable = (await evaluate(fixture({ checkRunsError: true }))).result;
    assert.equal(gateOf(unavailable, 'checks').status, 'unknown');
    assert.equal(unavailable.checks.reason, 'unavailable');
    assert.equal(unavailable.verdict, 'unknown');
});

test('mergeable gate: conflicts, behind, blocked and unknown merge state', async () => {
    const reason = async (pr: Record<string, unknown>) => gateOf((await evaluate(fixture({ pr }))).result, 'mergeable');
    assert.deepEqual(await reason({ mergeable: false, mergeable_state: 'dirty' }), { gate: 'mergeable', status: 'fail', reason: 'merge_conflict' });
    assert.deepEqual(await reason({ mergeable_state: 'behind' }), { gate: 'mergeable', status: 'fail', reason: 'branch_behind_base' });
    assert.deepEqual(await reason({ mergeable_state: 'blocked' }), { gate: 'mergeable', status: 'fail', reason: 'branch_protection_blocked' });
    const unknown = await reason({ mergeable: null, mergeable_state: 'unknown' });
    assert.equal(unknown.status, 'unknown');
    assert.equal(unknown.reason, 'merge_state_unknown');
    assert.equal((await reason({ mergeable_state: 'unstable' })).status, 'pass');
});

test('human_review gate: changes requested, review required and unreadable reviews', async () => {
    const changes = (await evaluate(fixture({ reviews: [{ state: 'APPROVED', user: { login: 'a' } }, { state: 'CHANGES_REQUESTED', user: { login: 'b' } }] }))).result;
    assert.deepEqual(gateOf(changes, 'human_review'), { gate: 'human_review', status: 'fail', reason: 'changes_requested', detail: 'By b' });
    // A later approval by the same reviewer replaces their request; a comment does not.
    const resolved = (await evaluate(fixture({ reviews: [{ state: 'CHANGES_REQUESTED', user: { login: 'b' } }, { state: 'APPROVED', user: { login: 'b' } }, { state: 'COMMENTED', user: { login: 'b' } }] }))).result;
    assert.equal(gateOf(resolved, 'human_review').status, 'pass');

    const required = (await evaluate(fixture({ reviews: [], reviewDecision: 'REVIEW_REQUIRED' }))).result;
    assert.deepEqual(gateOf(required, 'human_review'), { gate: 'human_review', status: 'waiting', reason: 'review_required' });
    assert.equal(required.verdict, 'waiting');

    const unreadable = (await evaluate(fixture({ reviewsError: true }))).result;
    assert.equal(gateOf(unreadable, 'human_review').reason, 'review_state_unavailable');
    assert.equal(gateOf(unreadable, 'human_review').status, 'unknown');
});

test('human_review gate: a change request on page one is superseded by the same reviewer\'s approval on page two', async () => {
    const filler = Array.from({ length: 99 }, (_, index) => ({ state: 'COMMENTED', user: { login: `c${index}` } }));
    const reviews = [{ state: 'CHANGES_REQUESTED', user: { login: 'b' } }, ...filler, { state: 'APPROVED', user: { login: 'b' } }];
    const { result, github } = await evaluate(fixture({ reviews }));
    assert.equal(github.calls.filter(call => call.endsWith('/reviews')).length, 2, 'both pages are read');
    assert.deepEqual(gateOf(result, 'human_review'), { gate: 'human_review', status: 'pass', reason: 'approved' });
    assert.equal(result.verdict, 'ready');

    // A history longer than the page bound is reported unavailable, never judged from a prefix.
    const { MAX_REVIEW_PAGES } = await import('../src/webhook/pullRequestReadiness.js');
    const endless = Array.from({ length: MAX_REVIEW_PAGES * 100 }, () => ({ state: 'COMMENTED', user: { login: 'c' } }));
    const truncated = (await evaluate(fixture({ reviews: endless }))).result;
    assert.deepEqual(gateOf(truncated, 'human_review'), { gate: 'human_review', status: 'unknown', reason: 'review_state_unavailable' });
    assert.notEqual(truncated.verdict, 'ready');
});

test('a manually updated reviewed branch remains stale but eligible without a clean-sweep dispatch', async () => {
    for (const { committer, verified } of [{ committer: { login: 'web-flow' }, verified: true }, { committer: null, verified: false }]) {
        const base = 'c'.repeat(40);
        const state = fixture({
            pr: { labels: [{ name: 'auto-merge' }], base: { sha: base, ref: 'main', repo: { name: 'app', owner: { login: 'acme' } } } },
            commits: { [HEAD]: {
                sha: HEAD, committer, parents: [{ sha: OLD_HEAD }, { sha: base }],
                commit: { verification: { verified }, tree: { sha: 'd'.repeat(40) } },
            } },
        });
        const checked = await evaluate(state, { loadReviewScores: async () => [score({ head_sha: OLD_HEAD, score: 4, blocker_count: 1 })] });
        const aiReview = gateOf(checked.result, 'ai_review');
        assert.equal(aiReview.status, 'waiting');
        assert.equal(aiReview.reason, 'review_stale_head');
        assert.equal(checked.result.review?.matchesCurrentHead, false);
        assert.equal(checked.result.autoMerge.eligible, 'eligible');
        assert.equal(checked.result.autoMerge.reason, 'pr_label');
        assert.deepEqual(checked.observations.writes, []);
    }
});

test('readiness holds a signed update when the prior review proof expired', async () => {
    const base = 'c'.repeat(40);
    const state = fixture({
        pr: { labels: [{ name: 'auto-merge' }], base: { sha: base, ref: 'main', repo: { name: 'app', owner: { login: 'acme' } } } },
        commits: {
            [HEAD]: {
                sha: HEAD, committer: { login: 'web-flow' }, parents: [{ sha: OLD_HEAD }, { sha: base }],
                commit: { verification: { verified: true }, tree: { sha: 'd'.repeat(40) } },
            },
        },
    });
    const checked = await evaluate(state, {
        loadReviewScores: async () => [score({ head_sha: OLD_HEAD, score: 4, blocker_count: 1 })],
        loadCleanBranchDispatch: async (repository, prNumber, parent) => repository === 'acme/app' && prNumber === 7 && parent === OLD_HEAD,
    });
    assert.deepEqual(gateOf(checked.result, 'ai_review'), { gate: 'ai_review', status: 'unknown', reason: 'review_scores_unavailable' });
    assert.equal(checked.result.autoMerge.eligible, 'transient');
    assert.equal(checked.result.autoMerge.reason, 'review_unavailable');
    assert.notEqual(checked.result.verdict, 'ready');
    assert.deepEqual(checked.observations.writes, []);
});

test('readiness accepts the exact bound completed head through a verified clean update and fresh CI', async () => {
    const base = 'c'.repeat(40), tree = 'd'.repeat(40);
    const state = fixture({
        pr: { labels: [{ name: 'auto-merge' }], base: { sha: base, ref: 'main', repo: { name: 'app', owner: { login: 'acme' } } } },
        workflow: 'auto_merge:\n  require_up_to_date: true\n',
        commits: { [HEAD]: { sha: HEAD, committer: { login: 'web-flow' }, parents: [{ sha: OLD_HEAD }, { sha: base }],
            commit: { verification: { verified: true }, tree: { sha: tree } } } },
    });
    const observations = observationStore({ [`clean-branch-update:tree:acme/app#7:${OLD_HEAD}`]: JSON.stringify({ base, tree }) });
    const { result } = await evaluate(state, {
        observations: observations.store,
        loadReviewScores: async () => [score({ head_sha: OLD_HEAD, source: 'ultrafix', goal: 8, goal_reached: 1 })],
        loadUltrafixState: async () => ({ active: false, completionStatus: 'succeeded', completedHeadSha: OLD_HEAD, completedAt: new Date(NOW - 1000).toISOString() }),
        loadCleanBranchDispatch: async (repository, prNumber, parent) => repository === 'acme/app' && prNumber === 7 && parent === OLD_HEAD,
    });
    assert.equal(result.autoMerge.eligible, 'eligible');
    assert.equal(result.review?.reviewedHead, OLD_HEAD);
    assert.equal(result.review?.matchesCurrentHead, true);
    assert.equal(gateOf(result, 'ai_review').status, 'pass');
    assert.equal(gateOf(result, 'ultrafix').status, 'pass');
    assert.equal(gateOf(result, 'checks').status, 'pass');
    assert.equal(result.verdict, 'ready');
    assert.deepEqual(observations.writes, []);
});

test('bound readiness distinguishes unreviewed user pushes from unavailable clean proof and prefers the exact scored anchor', async () => {
    const base = 'c'.repeat(40), tree = 'd'.repeat(40), unrelated = 'e'.repeat(40);
    const state = fixture({ pr: { labels: [{ name: 'auto-merge' }], base: { sha: base, ref: 'main', repo: { name: 'app', owner: { login: 'acme' } } } },
        workflow: 'auto_merge:\n  require_up_to_date: true\n',
        commits: { [HEAD]: { sha: HEAD, committer: { login: 'web-flow' }, parents: [{ sha: OLD_HEAD }, { sha: base }],
            commit: { verification: { verified: true }, tree: { sha: tree } } } } });
    const completed = async () => ({ active: false, completionStatus: 'succeeded' as const, completedHeadSha: OLD_HEAD, completedAt: new Date(NOW - 1000).toISOString() });
    const scores = [score({ head_sha: OLD_HEAD, source: 'ultrafix', goal: 8, goal_reached: 1 }), score({ task_id: 'other-task', head_sha: unrelated, score: 3, blocker_count: 1 })];
    const common = { loadUltrafixState: completed, loadReviewScores: async () => scores };
    const noProof = (await evaluate(state, common)).result;
    assert.deepEqual(noProof.autoMerge, { eligible: 'ineligible', reason: 'ultrafix_not_succeeded', policy: 'armed' });
    assert.equal(gateOf(noProof, 'ultrafix').reason, 'review_stale_head');
    const unknown = (await evaluate(state, { ...common, loadCleanBranchDispatch: async () => true })).result;
    assert.equal(unknown.autoMerge.eligible, 'transient');
    assert.equal(gateOf(unknown, 'ultrafix').status, 'unknown');
    assert.equal(gateOf(unknown, 'ai_review').status, 'unknown');
    const marker = observationStore({ [`clean-branch-update:tree:acme/app#7:${OLD_HEAD}`]: JSON.stringify({ base, tree }) });
    const proven = (await evaluate(state, { ...common, observations: marker.store })).result;
    assert.equal(proven.autoMerge.eligible, 'eligible');
    assert.equal(proven.review?.reviewedHead, OLD_HEAD, 'the completed head, not the unrelated newest task, anchors inheritance');
    assert.equal(proven.verdict, 'ready');
    const currentFailure = (await evaluate(state, { ...common, observations: marker.store, loadReviewScores: async () => [...scores, score({ task_id: 'actual-current', head_sha: HEAD, score: 6, blocker_count: 1 })] })).result;
    assert.equal(currentFailure.autoMerge.eligible, 'ineligible');
    assert.equal(gateOf(currentFailure, 'ai_review').status, 'fail');
    assert.equal(currentFailure.verdict, 'blocked');
});

test('bound readiness uses an intermediate reviewed head of a fully verified chain, never an unrelated score', async () => {
    const base1 = 'c'.repeat(40), base2 = 'd'.repeat(40), intermediate = 'e'.repeat(40), tree1 = 'f'.repeat(40), tree2 = '1'.repeat(40), unrelated = '2'.repeat(40);
    const state = fixture({ pr: { labels: [{ name: 'auto-merge' }], base: { sha: base2, ref: 'main', repo: { name: 'app', owner: { login: 'acme' } } } },
        workflow: 'auto_merge:\n  require_up_to_date: true\n', commits: {
            [HEAD]: { sha: HEAD, committer: { login: 'web-flow' }, parents: [{ sha: intermediate }, { sha: base2 }], commit: { verification: { verified: true }, tree: { sha: tree2 } } },
            [intermediate]: { sha: intermediate, committer: { login: 'web-flow' }, parents: [{ sha: OLD_HEAD }, { sha: base1 }], commit: { verification: { verified: true }, tree: { sha: tree1 } } },
        } });
    const { octokit } = fakeGitHub(state);
    const client = { ...octokit, async request(route: string, params: Record<string, unknown> = {}) {
        if (route === 'GET /repos/{owner}/{repo}/compare/{basehead}') {
            assert.equal(params.basehead, `${base1}...${base2}`); return { data: { behind_by: 0 } };
        }
        return octokit.request(route, params);
    } };
    const marker = observationStore({ [`clean-branch-update:tree:acme/app#7:${OLD_HEAD}`]: JSON.stringify({ base: base1, tree: tree1 }),
        [`clean-branch-update:tree:acme/app#7:${intermediate}`]: JSON.stringify({ base: base2, tree: tree2 }) });
    const scores = [score({ head_sha: OLD_HEAD, source: 'ultrafix', goal: 8, goal_reached: 1 }),
        score({ head_sha: intermediate, task_id: 'intermediate-review', score: 6, blocker_count: 1 }), score({ head_sha: unrelated, task_id: 'other-review', score: 9 }),
        score({ head_sha: OLD_HEAD, task_id: 'late-old-anchor', score: 9 })];
    const { result } = await evaluate(state, { octokit: client, observations: marker.store, loadReviewScores: async () => scores,
        loadUltrafixState: async () => ({ active: false, completionStatus: 'succeeded', completedHeadSha: OLD_HEAD }) });
    assert.equal(result.autoMerge.eligible, 'ineligible');
    assert.equal(result.autoMerge.reason, 'review_failed');
    assert.equal(result.review?.reviewedHead, intermediate);
    assert.equal(result.review?.matchesCurrentHead, true);
    assert.equal(gateOf(result, 'ai_review').status, 'fail');
    assert.equal(gateOf(result, 'ultrafix').status, 'fail');
    assert.equal(result.verdict, 'blocked');
});

test('ai_review gate: no review, stale head, below goal and goal reached', async () => {
    const none = (await evaluate(fixture(), { loadReviewScores: async () => [] })).result;
    assert.deepEqual(gateOf(none, 'ai_review'), { gate: 'ai_review', status: 'not_applicable', reason: 'no_review' });
    assert.equal(none.review, null);
    assert.equal(none.verdict, 'ready', 'a PR ProPR is not reviewing is never held by ai_review');

    const awaited = (await evaluate(fixture({ pr: { labels: [{ name: 'ultrafix' }] } }), { loadReviewScores: async () => [] })).result;
    assert.equal(gateOf(awaited, 'ai_review').status, 'waiting');
    assert.equal(gateOf(awaited, 'ai_review').reason, 'no_review');

    const stale = (await evaluate(fixture(), { loadReviewScores: async () => [score({ head_sha: OLD_HEAD })] })).result;
    assert.equal(gateOf(stale, 'ai_review').reason, 'review_stale_head');
    assert.equal(stale.review?.matchesCurrentHead, false);

    const below = (await evaluate(fixture(), { loadReviewScores: async () => [score({ score: 9 }), score({ task_id: 'review-2', score: 6 })] })).result;
    assert.equal(gateOf(below, 'ai_review').reason, 'score_below_goal');
    assert.equal(below.verdict, 'blocked');

    // A plain review at the goal with a blocker from a sibling reviewer has not reached it.
    const blocker = (await evaluate(fixture(), { loadReviewScores: async () => [score({ blocker_count: 1, score: 6 }), score({ score: 9 })] })).result;
    assert.equal(gateOf(blocker, 'ai_review').reason, 'score_below_goal');

    // One round of several reviewers (#3591): the lowest score and any blocker decide, whatever the posting order.
    for (const reviews of [[score({ score: 6, blocker_count: 1 }), score({ score: 8 })], [score({ score: 8 }), score({ score: 6, blocker_count: 1 })]]) {
        const round = (await evaluate(fixture(), { loadReviewScores: async () => reviews })).result;
        assert.equal(gateOf(round, 'ai_review').reason, 'score_below_goal');
        assert.equal(round.review?.score, 6);
    }
    for (const reviews of [[score({ score: 8 }), score({ score: 9 })], [score({ score: 9 }), score({ score: 8 })]]) {
        const round = (await evaluate(fixture(), { loadReviewScores: async () => reviews })).result;
        assert.equal(gateOf(round, 'ai_review').reason, 'goal_reached');
        assert.equal(round.review?.score, 8);
    }
    // A later single review of a newer head replaces the round.
    const newer = (await evaluate(fixture(), { loadReviewScores: async () => [
        score({ score: 6, blocker_count: 1, head_sha: OLD_HEAD }), score({ score: 8, head_sha: OLD_HEAD }), score({ task_id: 'review-2', score: 9 }),
    ] })).result;
    assert.equal(gateOf(newer, 'ai_review').reason, 'goal_reached');
    assert.equal(newer.review?.score, 9);

    // An Ultrafix cycle's recorded verdict and goal are authoritative.
    const cycle = (await evaluate(fixture(), { loadReviewScores: async () => [score({ score: 7, goal: 7, goal_reached: 1 })] })).result;
    assert.deepEqual(gateOf(cycle, 'ai_review'), { gate: 'ai_review', status: 'pass', reason: 'goal_reached', detail: 'Score 7/10, goal 7.' });
    assert.equal(cycle.review?.goal, 7);

    const unreadable = (await evaluate(fixture(), { loadReviewScores: async () => { throw new Error('db down'); } })).result;
    assert.equal(gateOf(unreadable, 'ai_review').reason, 'review_scores_unavailable');
});

test('ultrafix gate: active, failed, unavailable, pending and succeeded loops', async () => {
    const labelled = fixture({ pr: { labels: [{ name: 'ultrafix' }] } });
    const run = async (state: Awaited<ReturnType<NonNullable<Deps['loadUltrafixState']>>>, input = labelled) =>
        (await evaluate(input, { loadUltrafixState: async () => state })).result;

    const active = await run({ active: true, completionStatus: null });
    assert.deepEqual(gateOf(active, 'ultrafix'), { gate: 'ultrafix', status: 'waiting', reason: 'ultrafix_active' });
    assert.deepEqual(active.ultrafix, { active: true, completionStatus: null, labelPresent: true });
    assert.equal(active.autoMerge.eligible, 'transient');
    assert.equal(active.autoMerge.reason, 'ultrafix_active');

    const failed = await run({ active: false, completionStatus: 'failed' });
    assert.equal(gateOf(failed, 'ultrafix').reason, 'ultrafix_failed');
    assert.equal(failed.verdict, 'blocked');

    const unavailable = await run({ active: false, completionStatus: null, unavailable: true });
    assert.equal(gateOf(unavailable, 'ultrafix').reason, 'ultrafix_state_unavailable');
    assert.equal(gateOf(unavailable, 'ultrafix').status, 'unknown');
    assert.equal(unavailable.ultrafix, null);
    assert.equal(unavailable.autoMerge.reason, 'ultrafix_state_unavailable');

    const pending = await run(null);
    assert.equal(gateOf(pending, 'ultrafix').reason, 'ultrafix_pending');

    const succeeded = await run({ active: false, completionStatus: 'succeeded' });
    assert.deepEqual(gateOf(succeeded, 'ultrafix'), { gate: 'ultrafix', status: 'pass', reason: 'ultrafix_succeeded' });
    assert.equal(succeeded.verdict, 'ready');
});

test('active_work gate: running ProPR work waits and an unreadable queue is unknown, never idle', async () => {
    const busy = (await evaluate(fixture(), { loadActiveWork: async () => ({ activeTasks: [{ taskId: 't1', state: 'processing' }], queuedJobs: [] }) })).result;
    assert.equal(gateOf(busy, 'active_work').reason, 'propr_work_active');
    assert.equal(busy.verdict, 'waiting');
    assert.deepEqual(busy.waitingReasons, ['propr_work_active']);

    const unreadable = (await evaluate(fixture(), { loadActiveWork: async () => { throw new Error('redis down'); } })).result;
    assert.deepEqual(gateOf(unreadable, 'active_work'), { gate: 'active_work', status: 'unknown', reason: 'active_work_unavailable' });
    assert.equal(unreadable.verdict, 'unknown');
});

test('a differently capitalized repository reads the reviews, work and state stored under GitHub\'s spelling', async () => {
    const reads: string[] = [];
    const stored = <T>(kind: string, repository: string, hit: T, miss: T): T => {
        reads.push(`${kind} ${repository}`);
        return repository === 'acme/app' ? hit : miss;
    };
    const deps: Partial<Deps> = {
        loadReviewScores: async repository => stored('scores', repository, [score({ score: 5 })], []),
        loadActiveWork: async repository => stored('work', repository,
            { activeTasks: [{ taskId: 't1', state: 'processing' }], queuedJobs: [] }, { activeTasks: [], queuedJobs: [] }),
        loadUltrafixState: async (owner, repo) => stored('ultrafix', `${owner}/${repo}`, { active: true, completionStatus: null }, null),
    };
    const labelled = fixture({ pr: { labels: [{ name: 'ultrafix' }] } });
    const canonical = (await evaluate(labelled, deps)).result;
    const recased = (await evaluate(labelled, deps, ['ACME', 'App'])).result;

    assert.deepEqual(reads.filter(read => !read.endsWith(' acme/app')), [], 'every internal read uses the stored spelling');
    assert.equal(recased.repository, 'acme/app');
    for (const gate of ['ai_review', 'ultrafix', 'active_work']) assert.deepEqual(gateOf(recased, gate), gateOf(canonical, gate));
    assert.equal(gateOf(recased, 'ai_review').reason, 'score_below_goal');
    assert.equal(gateOf(recased, 'active_work').reason, 'propr_work_active');
    assert.equal(recased.verdict, canonical.verdict);
    assert.equal(recased.verdict, 'blocked');

    // A head without CI signal is classified from the observation recorded under the stored spelling.
    const noCi = fixture({ checkRuns: [] });
    const observedAt = JSON.stringify({ sha: HEAD, observedAt: NOW - NO_CI_GRACE_MS - 1 });
    const store = observationStore({ ['auto-merge:head-observed:acme:app:7']: observedAt }).store;
    const observed = (await evaluate(noCi, { observations: store }, ['ACME', 'App'])).result;
    assert.equal(observed.checks.reason, (await evaluate(noCi, { observations: store })).result.checks.reason);
    assert.notEqual(observed.checks.reason, 'waiting_for_ci');
});

test('policy gate: reported with AutoMergeReason codes only when auto-merge is requested', async () => {
    const labelled = { labels: [{ name: 'auto-merge' }] };
    const armed = (await evaluate(fixture({ pr: labelled }))).result;
    assert.deepEqual(gateOf(armed, 'policy'), { gate: 'policy', status: 'pass', reason: 'armed' });
    assert.deepEqual(armed.autoMerge, { eligible: 'eligible', reason: 'pr_label', policy: 'armed' });

    const protectedPath = (await evaluate(fixture({ pr: labelled, workflow: 'auto_merge:\n  protected_paths:\n    - "src/**"\n' }))).result;
    assert.equal(gateOf(protectedPath, 'policy').reason, 'skipped_protected_path');
    assert.equal(gateOf(protectedPath, 'policy').status, 'fail');
    assert.equal(protectedPath.verdict, 'blocked');

    const invalid = (await evaluate(fixture({ pr: labelled, workflow: 'auto_merge: [' }))).result;
    assert.equal(gateOf(invalid, 'policy').reason, 'skipped_policy_invalid');
    assert.equal(gateOf(invalid, 'policy').status, 'unknown');

    // The linked issue's label requests auto-merge as well.
    const viaIssue = (await evaluate(fixture({ pr: { body: 'Fixes #12' }, issueLabels: { 12: ['auto-merge'] }, workflow: 'auto_merge:\n  enabled: false\n' }))).result;
    assert.equal(viaIssue.autoMerge.reason, 'linked_issue_label');
    assert.equal(gateOf(viaIssue, 'policy').reason, 'skipped_disabled');

    // Without a request, a policy that would refuse is never read and never changes the verdict.
    const unrequested = (await evaluate(fixture({ workflow: 'auto_merge:\n  enabled: false\n' }))).result;
    assert.equal(unrequested.verdict, 'ready');
    assert.equal(unrequested.autoMerge.policy, null);
});

test('policy gate: an unreadable linked issue leaves the auto-merge request unknown, never absent', async () => {
    const { result } = await evaluate(fixture({ pr: { body: 'Fixes #12' }, issueError: true, workflow: 'auto_merge:\n  enabled: false\n' }));
    assert.equal(result.autoMerge.reason, 'linked_issue_unavailable');
    assert.equal(gateOf(result, 'policy').status, 'unknown');
    assert.equal(gateOf(result, 'policy').reason, 'auto_merge_request_unavailable');
    assert.ok(result.waitingReasons.includes('auto_merge_request_unavailable'));
    assert.notEqual(result.verdict, 'ready');
});

test('policy gate: a policy decision for another head than the reported one is unknown', async () => {
    // H1 changes a protected path; H2, pushed while the signals are read, does not, so its policy would arm.
    const { result } = await evaluate(fixture({
        pr: { labels: [{ name: 'auto-merge' }] },
        prAfterFirstRead: { head: { sha: OLD_HEAD, ref: 'feature' } },
        workflow: 'auto_merge:\n  protected_paths:\n    - "src/**"\n',
        files: [{ filename: 'docs/readme.md' }],
    }));
    assert.equal(result.head, HEAD);
    assert.equal(gateOf(result, 'policy').status, 'unknown');
    assert.equal(gateOf(result, 'policy').reason, 'pull_request_changed');
    assert.equal(result.autoMerge.policy, null, 'another head\'s policy reason is not reported');
    assert.notEqual(result.verdict, 'ready');

    const rebased = (await evaluate(fixture({ pr: { labels: [{ name: 'auto-merge' }] }, prAfterFirstRead: { base: { ref: 'release' } } }))).result;
    assert.equal(gateOf(rebased, 'policy').reason, 'pull_request_changed');
});

test('an unreadable pull request throws instead of guessing a verdict', async () => {
    const octokit = { request: async () => { throw Object.assign(new Error('Not Found'), { status: 404 }); } };
    await assert.rejects(
        evaluatePullRequestReadiness('acme', 'app', 7, { octokit, loadReviewScores: async () => [] }),
        (error: unknown) => error instanceof PullRequestReadinessUnavailableError && error.status === 404,
    );
});

test('issue #4105: a failed loop and a failing review of the head refuse a requested auto-merge in the gates', async () => {
    const viaIssue = { pr: { body: 'Fixes #4071' }, issueLabels: { 4071: ['auto-merge'] } };
    const failedLoop = { active: false, completionStatus: 'failed' as const, completedAt: '2026-12-07T06:46:59.000Z' };
    const failingReview = [score({ score: 6, blocker_count: 1, source: 'review', created_at: '2026-12-07T07:51:28.000Z' })];

    // #4103: the loop failed, and the manual review of the current head scored 6/10 with a blocker.
    const refused = (await evaluate(fixture(viaIssue), { loadUltrafixState: async () => failedLoop, loadReviewScores: async () => failingReview })).result;
    assert.deepEqual(refused.autoMerge, { eligible: 'ineligible', reason: 'ultrafix_failed', policy: 'armed' });
    assert.equal(gateOf(refused, 'ultrafix').reason, 'ultrafix_failed');
    assert.deepEqual(pick(gateOf(refused, 'policy')), { gate: 'policy', status: 'fail', reason: 'ultrafix_failed' });
    assert.equal(refused.verdict, 'blocked');
    assert.ok(refused.blockingReasons.includes('ultrafix_failed'));

    // A PR that never ran Ultrafix: the failing review of its head refuses the merge.
    const reviewFailed = (await evaluate(fixture(viaIssue), { loadReviewScores: async () => failingReview })).result;
    assert.deepEqual(reviewFailed.autoMerge, { eligible: 'ineligible', reason: 'review_failed', policy: 'armed' });
    assert.equal(gateOf(reviewFailed, 'ai_review').reason, 'score_below_goal');
    assert.deepEqual(pick(gateOf(reviewFailed, 'policy')), { gate: 'policy', status: 'fail', reason: 'review_failed' });
    assert.ok(reviewFailed.blockingReasons.includes('review_failed'));

    // Without an auto-merge request the policy gate stays not applicable.
    const unrequested = (await evaluate(fixture(), { loadReviewScores: async () => failingReview })).result;
    assert.equal(gateOf(unrequested, 'policy').status, 'not_applicable');

    // A manual review after the failure that reaches the goal lifts the loop's failure.
    const lifted = (await evaluate(fixture(viaIssue), {
        loadUltrafixState: async () => failedLoop,
        loadReviewScores: async () => [...failingReview, score({ task_id: 'review-2', score: 9, source: 'review', created_at: '2026-12-07T08:30:00.000Z' })],
    })).result;
    assert.deepEqual(lifted.autoMerge, { eligible: 'eligible', reason: 'linked_issue_label', policy: 'armed' });
    assert.deepEqual(pick(gateOf(lifted, 'ultrafix')), { gate: 'ultrafix', status: 'pass', reason: 'ultrafix_failed_review_reached' });
    assert.deepEqual(pick(gateOf(lifted, 'policy')), { gate: 'policy', status: 'pass', reason: 'armed' });
    assert.equal(lifted.verdict, 'ready');
});

const pick = ({ gate, status, reason }: { gate: string; status: string; reason: string }) => ({ gate, status, reason });

test('readiness and eligibility agree on a later manual review with exact bound-dispatch provenance', async () => {
    const original = 'e'.repeat(40), base = 'c'.repeat(40), tree = 'd'.repeat(40);
    const attemptId = 'bound-clean:12345678-1234-4234-8234-123456789abc';
    const state = fixture({ pr: { labels: [{ name: 'auto-merge' }], base: { sha: base, ref: 'main', repo: { name: 'app', owner: { login: 'acme' } } } },
        workflow: 'auto_merge:\n  require_up_to_date: true\n',
        commits: {
            [HEAD]: { sha: HEAD, committer: { login: 'web-flow' }, parents: [{ sha: OLD_HEAD }, { sha: base }],
                commit: { verification: { verified: true }, tree: { sha: tree } } },
            [OLD_HEAD]: { sha: OLD_HEAD, committer: { login: 'user' }, parents: [{ sha: original }] },
        } });
    const completedAt = '2026-11-12T10:00:00Z';
    const old = score({ head_sha: original, task_id: 'original', source: 'ultrafix', goal_reached: true });
    const manual = score({ head_sha: OLD_HEAD, task_id: 'manual', source: 'review', created_at: '2026-11-12T11:00:00Z' });
    const marker = observationStore({ [`clean-branch-update:tree:acme/app#7:${OLD_HEAD}`]: JSON.stringify({ base, tree, attemptId }) });
    const common: Partial<Deps> = {
        observations: marker.store, loadCleanBranchDispatch: async (_repo, _pr, parent) => parent === OLD_HEAD,
        loadExactCleanBranchDispatch: async attempt => {
            assert.deepEqual(attempt, { repository: 'acme/app', prNumber: 7, parent: OLD_HEAD, base, attemptId });
            return true;
        },
        loadUltrafixState: async () => ({ active: false, completionStatus: 'succeeded', completedHeadSha: original, completedAt }),
        loadReviewScores: async () => [old, manual],
    };
    const accepted = (await evaluate(state, common)).result;
    assert.equal(accepted.verdict, 'ready');
    assert.equal(accepted.autoMerge.eligible, 'eligible');
    assert.equal(accepted.review?.reviewedHead, OLD_HEAD);
    assert.equal(gateOf(accepted, 'ultrafix').status, 'pass');
    for (const row of [{ ...manual, goal_reached: false }, { ...manual, blocker_count: 1 }, { ...manual, source: 'ultrafix' },
        { ...manual, created_at: '2026-11-12T08:00:00Z' }, { ...manual, source: undefined }]) {
        const refused = (await evaluate(state, { ...common, loadReviewScores: async () => [old, row] })).result;
        assert.notEqual(refused.verdict, 'ready');
        assert.equal(refused.autoMerge.eligible, 'ineligible');
    }
    const missingWitness = (await evaluate(state, { ...common, loadExactCleanBranchDispatch: async () => false })).result;
    assert.equal(missingWitness.autoMerge.eligible, 'transient');
    assert.equal(gateOf(missingWitness, 'ai_review').status, 'unknown');
    const genericMarker = observationStore({ [`clean-branch-update:tree:acme/app#7:${OLD_HEAD}`]: JSON.stringify({ base, tree, attemptId: 'ordinary-clean' }) });
    const generic = (await evaluate(state, { ...common, observations: genericMarker.store })).result;
    assert.equal(generic.autoMerge.eligible, 'ineligible');
    assert.deepEqual(marker.writes, []);
});
