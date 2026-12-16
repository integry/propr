import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const getClient = mock.fn<() => Promise<unknown>>();
const readMarker = mock.fn<() => Promise<string | null>>();
const loadGoal = mock.fn(async () => 8);
await mock.module('../src/config/configManagerUltrafix.js', { namedExports: { loadUltrafixRatingGoal: loadGoal } });
await mock.module('../src/db/connection.js', { namedExports: { db: {} } });
await mock.module('../src/services/reviewScoreStore.js', { namedExports: {
    loadPullRequestScoreHistory: async () => [{ head_sha: 'previous' }], latestReviewRound() {},
} });
await mock.module('../src/services/taskExecutionService.js', { namedExports: { isEpicBranch() {} } });
await mock.module('../src/services/epicReviewContext.js', { namedExports: { readEpicPlanCompletion() {} } });
const readConfig = mock.fn<(key: string) => Promise<unknown>>();
await mock.module('../src/auth/githubAuth.js', { namedExports: { getAuthenticatedOctokit: getClient } });
await mock.module('../src/config/configManager.js', { namedExports: { loadPrLabel() {} } });
await mock.module('../src/config/configStore.js', { namedExports: { getConfig() {}, getConfigStrict: readConfig } });
await mock.module('../src/webhook/checkRunHelpers.js', { namedExports: {
    getUltrafixStateRedis: () => ({ get: readMarker }), readLinkedIssueAutoMergeLabel() {},
    getCheckRunsStatusForRepo() {}, getUltrafixLoopState() {}, readActiveTasksForPR() {},
} });
await mock.module('../src/webhook/followupAssignmentGate.js', { namedExports: { isSystemBotLogin: (login: string) => login === 'app[bot]' } });
await mock.module('../src/webhook/autoMergeUpToDate.js', { namedExports: { autoMergeUpdateTurnKey: () => 'turn' } });

const { updateCleanCandidate, sweepCleanBranchUpdates } = await import('../src/webhook/cleanBranchUpdate.js');
const { resolveCleanBranchUpdateMode, loadCleanBranchUpdateSettings } = await import('../src/config/cleanBranchUpdateSettings.js');
const { inheritsCleanBranchReview } = await import('../src/webhook/cleanBranchReview.js');

test('repo enable defaults to targeted mode, explicit opt-out overrides all_open, strict reads fail closed', async () => {
    const repo = { id: '1', name: 'Test/Repo', enabled: true };
    for (const [instance, override, expected] of [
        ['off', null, 'off'], ['off', true, 'failing_or_active'], ['all_open', false, 'off'],
        ['all_open', null, 'all_open'], ['garbage', true, 'off'],
    ] as const) {
        assert.equal(resolveCleanBranchUpdateMode('test/repo', [{ ...repo, autoUpdateCleanBranches: override }], instance), expected);
    }
    await assert.rejects(loadCleanBranchUpdateSettings(async () => { throw Error('offline'); }, async () => 'all_open'));
});

const candidate = { number: 1, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    headRepository: { nameWithOwner: 'test/repo' }, headRefOid: 'head', baseRefOid: 'base', author: null, labels: { nodes: [] } };
type Candidate = Parameters<typeof updateCleanCandidate>[1];

function setup(options: { behind?: number; status?: number; busy?: boolean; failed?: boolean; active?: boolean; turn?: boolean } = {}) {
    let reserved = false;
    const writes: string[] = [];
    const client = { async request(route: string, params: Record<string, string>) {
        if (route.startsWith('GET')) {
            assert.equal(params.basehead, 'base...head');
            return { data: { behind_by: options.behind ?? 1 } };
        }
        writes.push(params.expected_head_sha);
        if (options.status) throw Object.assign(Error(), { status: options.status });
        return { data: {} };
    } };
    const redis = { get: async () => reserved ? 'head' : null, set: async () => 'OK',
        eval: async () => {
            if (reserved || options.turn) return null;
            reserved = true;
            return 'OK';
        } };
    const deps = { readActiveTasksForPR: async () => ({ activeTasks: options.busy ? [{}] : [], queuedJobs: [] }),
        getCheckRunsStatusForRepo: async () => ({ anyFailed: options.failed }),
        getUltrafixLoopState: async () => ({ active: options.active }) };
    return { writes, run: (pr: Candidate = candidate, mode: 'off' | 'all_open' | 'failing_or_active' = 'all_open') =>
        updateCleanCandidate('test/repo', pr, mode, 'propr', client as never, redis, deps as never) };
}

test('eligibility requires an idle, same-repo, open, cleanly behind non-draft PR', async () => {
    for (const patch of [{ state: 'CLOSED' }, { isDraft: true }, { mergeable: 'UNKNOWN' }, { mergeStateStatus: 'DIRTY' },
        { mergeable: 'CONFLICTING' }, { headRepository: null }, { headRepository: { nameWithOwner: 'fork/repo' } }]) {
        assert.equal(await setup().run({ ...candidate, ...patch }), 'ineligible');
    }
    assert.equal(await setup().run(candidate, 'off'), 'ineligible');
    assert.equal(await setup({ behind: 0 }).run(), 'up_to_date');
    assert.equal(await setup({ busy: true }).run(), 'work_active');
    assert.equal(await setup({ turn: true }).run(), 'turn_or_cooldown');
});

test('targeted mode accepts failed checks, active loop, managed label or author', async () => {
    for (const options of [{ failed: true }, { active: true }]) {
        assert.equal(await setup(options).run(candidate, 'failing_or_active'), 'updated');
    }
    for (const patch of [{ author: { __typename: 'Bot', login: 'app' } }, { labels: { nodes: [{ name: 'ProPR' }] } }]) {
        assert.equal(await setup().run({ ...candidate, ...patch }, 'failing_or_active'), 'updated');
    }
    assert.equal(await setup().run(candidate, 'failing_or_active'), 'outside_mode');
    assert.equal(await setup().run({ ...candidate, author: { __typename: 'User', login: 'app' } }, 'failing_or_active'), 'outside_mode');
});

test('parallel sweeps reserve once, send the observed SHA and debounce refused writes', async () => {
    for (const [status, expected] of [[undefined, 'updated'], [422, 'stale_or_conflicted'], [403, 'forbidden']] as const) {
        const { run, writes } = setup({ status });
        assert.deepEqual(await Promise.all([run(), run()]), [expected, 'turn_or_cooldown']);
        assert.deepEqual(writes, ['head']);
        assert.equal(await run(), 'cooldown');
    }
});

test('only the signed trial merge tree on the reviewed first parent inherits the review', async () => {
    const commit = { sha: 'merge', committer: { login: 'web-flow' }, parents: [{ sha: 'head' }, { sha: 'base' }],
        commit: { verification: { verified: true }, tree: { sha: 'tree' } } };
    const verify = (value: unknown) => inheritsCleanBranchReview({ request: async () => ({ data: value }) },
        { get: async () => JSON.stringify({ tree: 'tree', base: 'base' }) }, 'test/repo', 1, 'head', 'merge', 'base');
    assert.equal(await verify(commit), true);
    for (const patch of [{ parents: [{ sha: 'other' }, { sha: 'base' }] }, { committer: { login: 'user' } },
        { commit: { verification: { verified: false }, tree: { sha: 'tree' } } },
        { commit: { verification: { verified: true }, tree: { sha: 'edited' } } }]) {
        assert.equal(await verify({ ...commit, ...patch }), false);
    }
});

test('the sweep reads only enabled repositories and advances the bounded page cursor', async () => {
    const entries = [
        { name: 'test/enabled', enabled: true },
        { name: 'test/disabled', enabled: true, autoUpdateCleanBranches: false },
    ];
    readConfig.mock.mockImplementation(async key => key === 'repos_to_monitor' ? entries : 'all_open');
    const pages: string[] = [];
    getClient.mock.mockImplementation(async () => ({ graphql: async (_query: string, variables: { repo: string; after: string }) => {
        assert.match(_query, /author\s*\{\s*__typename\s+login\s*\}/);
        assert.equal(variables.repo, 'enabled');
        pages.push(variables.after);
        return { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'next-page' } } } };
    } }));
    const cursors = new Map<string, string>();
    const redis = { get: async (key: string) => cursors.get(key) ?? null,
        set: async (key: string, value: string) => cursors.set(key, value) };
    for (let i = 0; i < 2; i++) await sweepCleanBranchUpdates(entries.map(entry => entry.name), redis as never);
    assert.deepEqual(pages, [null, 'next-page']);
});

test('an unreviewed head skips auth without a marker and tolerates auth failure with a marker', async () => {
    const { readHeadReviewFromScores } = await import('../src/webhook/autoMergeEvaluation.js');
    getClient.mock.resetCalls();
    getClient.mock.mockImplementation(async () => { throw Error('auth unavailable'); });
    const readReview = () => readHeadReviewFromScores('test/repo', 1, 'new', 'base');

    readMarker.mock.mockImplementation(async () => null);
    assert.equal(await readReview(), null);
    assert.equal(getClient.mock.callCount(), 0);

    readMarker.mock.mockImplementation(async () => JSON.stringify({ base: 'base', tree: 'tree' }));
    assert.equal(await readReview(), null);
    assert.equal(getClient.mock.callCount(), 1);
    assert.equal(loadGoal.mock.callCount(), 0);
});
