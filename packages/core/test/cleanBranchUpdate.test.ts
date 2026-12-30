import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import Redis from 'ioredis-mock';
import knex from 'knex';
import { setupPrOriginReceipt } from '../../../test/fixtures/prOriginReceipt.js';

const getClient = mock.fn<() => Promise<unknown>>();
const readMarker = mock.fn<(key: string) => Promise<string | null>>();
const readDispatch = mock.fn(async (_where: { repository: string; pr_number: number; parent_sha: string }) => false);
const loadScores = mock.fn<() => Promise<{ head_sha: string; score?: number; task_id?: string; goal?: number; blocker_count?: number }[]>>(async () => [{ head_sha: 'previous' }]);
const loadGoal = mock.fn(async () => 8);
await mock.module('../src/config/configManagerUltrafix.js', { namedExports: { loadUltrafixRatingGoal: loadGoal } });
await mock.module('../src/db/connection.js', { namedExports: { db: () => ({
    where: (where: Parameters<typeof readDispatch>[0]) => ({ first: async () => await readDispatch(where) ? { attempt_id: 'witness' } : undefined }),
}) } });
await mock.module('../src/services/reviewScoreStore.js', { namedExports: {
    loadPullRequestScoreHistory: loadScores, latestReviewRound: (rows: { score: number; blocker_count: number }[]) => rows.length
        ? { rows, score: Math.min(...rows.map(row => row.score)), blockerCount: Math.max(...rows.map(row => row.blocker_count)) } : null,
} });
await mock.module('../src/services/taskExecutionService.js', { namedExports: { isEpicBranch() {} } });
await mock.module('../src/services/epicReviewContext.js', { namedExports: { readEpicPlanCompletion() {} } });
const readConfig = mock.fn<(key: string) => Promise<unknown>>();
await mock.module('../src/auth/githubAuth.js', { namedExports: { getAuthenticatedOctokit: getClient } });
await mock.module('../src/config/configManager.js', { namedExports: { loadPrLabel() {} } });
await mock.module('../src/config/configStore.js', { namedExports: { getConfig() {}, getConfigStrict: readConfig } });
await mock.module('../src/webhook/checkRunHelpers.js', { namedExports: {
    getUltrafixStateRedis: () => ({ get: readMarker }), readLinkedIssueAutoMergeLabel() {},
    getPRAutoMergeInfo() { throw Error('Unexpected live PR admission read in clean branch review test'); },
    getCheckRunsStatusForRepo() {}, getUltrafixLoopState() {}, readActiveTasksForPR() {},
} });
await mock.module('../src/webhook/followupAssignmentGate.js', { namedExports: { isSystemBotLogin: (login: string) => login === 'app[bot]' } });
await mock.module('../src/webhook/autoMergeUpToDate.js', { namedExports: { autoMergeUpdateTurnKey: () => 'turn', autoMergeRepositoryOwnershipKey: () => 'merging', MERGE_OWNERSHIP_TTL_SECONDS: 300 } });

const { updateCleanCandidate, sweepCleanBranchUpdates, isManagedContinuation } = await import('../src/webhook/cleanBranchUpdate.js');
const { resolveCleanBranchUpdateMode, loadCleanBranchUpdateSettings } = await import('../src/config/cleanBranchUpdateSettings.js');
const { cleanMergeTreeKey, matchCleanBranchReview } = await import('../src/webhook/cleanBranchReview.js');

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
    headRepository: { nameWithOwner: 'test/repo' }, headRefName: 'work', headRefOid: 'head', baseRefOid: 'base', author: null, labels: { nodes: [] },
    potentialMergeCommit: { tree: { oid: 'tree' }, parents: { nodes: [{ oid: 'base' }, { oid: 'head' }] } } };
type Candidate = Parameters<typeof updateCleanCandidate>[1];

interface FixtureOptions {
    behind?: number;
    status?: number;
    busy?: boolean;
    failed?: boolean;
    active?: boolean;
    turn?: boolean;
    activeLease?: boolean;
    mergeLease?: boolean;
    replaceLeaseWhileReading?: boolean;
    failDispatchRecord?: boolean;
    failFinalFence?: 'before_write' | 'ack_lost';
    failCleanup?: 'throws' | 'unacknowledged';
    failRelease?: boolean;
    replacementProof?: string;
    resolveContinuation?: (repository: string, pr: Candidate) => Promise<boolean>;
}

function setup(options: FixtureOptions = {}, prNumber = 1) {
    const values = new Map<string, string>();
    const processingLock = `lock:pr:test:repo:${prNumber}`;
    const marker = cleanMergeTreeKey('test/repo', prNumber, 'head');
    const fenceError = Error('fixture final Redis EVAL failed');
    if (options.turn) values.set('turn', String(prNumber));
    if (options.activeLease) values.set(processingLock, 'follow-up');
    if (options.mergeLease) values.set('merging', 'another-merge');
    const writes: string[] = [];
    const dispatches = new Map<string, { repository: string; prNumber: number; parent: string; base: string }>();
    const client = { async request(route: string, params: Record<string, string>) {
        if (route.startsWith('GET')) {
            assert.equal(params.basehead, 'base...head');
            return { data: { behind_by: options.behind ?? 1 } };
        }
        assert.equal(values.get(processingLock), values.get('merging'));
        assert.ok(values.get(processingLock));
        const attemptId = values.get(processingLock)!;
        assert.deepEqual(JSON.parse(values.get(marker)!), { base: 'base', tree: 'tree', attemptId }, 'proof precedes the request');
        assert.deepEqual(dispatches.get(attemptId), { repository: 'test/repo', prNumber, parent: 'head', base: 'base' });
        writes.push(params.expected_head_sha);
        if (options.status) throw Object.assign(Error(), { status: options.status });
        return { data: {} };
    } };
    const redis = {
        get: async (key: string) => values.get(key) ?? null,
        set: async (key: string, value: string) => values.set(key, value),
        eval: async (_script: string, keyCount: number, ...args: string[]) => {
            if (keyCount === 4) {
                const [turn, cooldown, processing, merging, pr, token] = args;
                if (values.get(turn) === pr || values.has(cooldown) || values.has(merging)) return 0;
                if (values.has(processing)) return -1;
                values.set(processing, token); values.set(merging, token);
            } else if (keyCount === 5) {
                const [processing, merging, turn, cooldown, proof, token, pr, head, trial] = args;
                if (values.get(processing) !== token || values.get(merging) !== token || values.get(turn) === pr || values.has(cooldown)) return 0;
                if (options.failFinalFence === 'before_write') throw fenceError;
                values.set(cooldown, head); values.set(proof, trial);
                if (options.failFinalFence === 'ack_lost') {
                    if (options.replacementProof) values.set(proof, options.replacementProof);
                    throw fenceError;
                }
            } else if (keyCount === 1) {
                const [proof, value] = args;
                if (options.failCleanup === 'throws') throw Error('fixture Redis cleanup unavailable');
                if (values.get(proof) === value) values.delete(proof);
                if (options.failCleanup === 'unacknowledged') return 0;
            } else {
                const [processing, merging, token] = args;
                if (options.failRelease) throw Error('fixture Redis lease cleanup unavailable');
                assert.equal(keyCount, 2);
                for (const key of [processing, merging]) if (values.get(key) === token) values.delete(key);
            }
            return 1;
        },
    };
    const deps = {
        recordCleanBranchDispatch: async ({ attemptId, ...attempt }: { attemptId: string; repository: string; prNumber: number; parent: string; base: string }) => {
            if (options.failDispatchRecord) throw Error('dispatch storage unavailable');
            dispatches.set(attemptId, attempt);
        },
        discardCleanBranchDispatch: async (id: string) => { dispatches.delete(id); },
        isManagedContinuation: options.resolveContinuation ?? (async () => false), readActiveTasksForPR: async () => {
        assert.ok(values.get(processingLock));
        if (options.replaceLeaseWhileReading) values.set(processingLock, 'replacement');
        return { activeTasks: options.busy ? [{}] : [], queuedJobs: [] };
    }, getCheckRunsStatusForRepo: async () => ({ anyFailed: options.failed }), getUltrafixLoopState: async () => ({ active: options.active }) };
    return { writes, values, processingLock, marker, dispatches, fenceError, redis, client, deps, run: (pr: Candidate = candidate, mode: 'off' | 'all_open' | 'failing_or_active' = 'all_open') =>
        updateCleanCandidate('test/repo', pr, mode, 'propr', client as never, redis as never, deps as never) };
}

test('eligibility requires an idle, same-repo, open, cleanly behind non-draft PR', async () => {
    for (const patch of [{ state: 'CLOSED' }, { isDraft: true }, { mergeable: 'UNKNOWN' }, { mergeStateStatus: 'DIRTY' },
        { mergeable: 'CONFLICTING' }, { headRefName: '' }, { headRepository: null }, { headRepository: { nameWithOwner: 'fork/repo' } }]) {
        assert.equal(await setup().run({ ...candidate, ...patch }), 'ineligible');
    }
    assert.equal(await setup().run(candidate, 'off'), 'ineligible');
    assert.equal(await setup({ behind: 0 }).run(), 'up_to_date');
    assert.equal(await setup({ busy: true }).run(), 'work_active');
    assert.equal(await setup({ turn: true }).run(), 'turn_or_cooldown');
    assert.equal(await setup({ mergeLease: true }).run(), 'turn_or_cooldown');
    assert.equal(await setup({ activeLease: true }).run(), 'work_active');
    assert.equal(await setup().run({ ...candidate, potentialMergeCommit: null }), 'trial_unavailable');
});

test('a same-repository continuation never races the processing lease owned by its source PR', async () => {
    const { run, writes, values } = setup({ resolveContinuation: async (_repository, pr) => pr.number === 1 });
    values.set('lock:pr:test:repo:19', 'source-worker');
    assert.equal(await run({ ...candidate, headRefName: 'propr/continuation-pr-19' }), 'continuation_managed');
    assert.deepEqual(writes, []);
    assert.equal(values.get('lock:pr:test:repo:19'), 'source-worker');
});

test('the continuation fence reads both the final mapping and an in-flight branch reservation', async t => {
    const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    t.after(() => database.destroy());
    await database.schema.createTable('pr_continuations', table => {
        table.string('repository');
        table.string('branch_name');
        table.integer('continuation_pr');
    });
    await database('pr_continuations').insert([
        { repository: 'test/repo', branch_name: 'propr/continuation-pr-19', continuation_pr: 27 },
        { repository: 'test/repo', branch_name: 'propr/continuation-pr-21', continuation_pr: null },
        { repository: 'other/repo', branch_name: 'ordinary', continuation_pr: 1 },
    ]);
    const check = (number: number, headRefName: string) => isManagedContinuation('Test/Repo', { number, headRefName }, database);
    assert.equal(await check(27, 'renamed-continuation'), true);
    assert.equal(await check(28, 'propr/continuation-pr-21'), true);
    assert.equal(await check(1, 'ordinary'), false);
});

test('missing continuation state closes the dispatch path without taking a write lease', async () => {
    const { run, values, writes } = setup({ resolveContinuation: async () => { throw Error('fixture state unavailable'); } });
    await assert.rejects(run(), /state unavailable/);
    assert.deepEqual(writes, []);
    assert.equal(values.size, 0);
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
        const { run, writes, dispatches, values, marker } = setup({ status });
        assert.deepEqual(await Promise.all([run(), run()]), [expected, 'turn_or_cooldown']);
        assert.deepEqual(writes, ['head']);
        assert.equal(await run(), 'cooldown');
        assert.equal(dispatches.size, status ? 0 : 1);
        assert.equal(values.has(marker), !status);
    }
});

test('real in-memory Redis Lua permits one update and never interferes with active processing', async t => {
    const redis = new Redis({ port: 9432 });
    t.after(() => redis.disconnect());
    const processing = 'lock:pr:test:repo:1';
    const proof = cleanMergeTreeKey('test/repo', 1, 'head');
    let writes = 0;
    const trialReady = (r: string, args: Record<string, unknown>) => {
        assert.match(r, /update-branch$/);
        assert.equal(args.expected_head_sha, 'head');
    };
    const github = { request: async (route: string, args: Record<string, unknown>) => {
        if (route.startsWith('GET')) return { data: { behind_by: 1 } };
        trialReady(route, args);
        const marker = JSON.parse((await redis.get(proof))!);
        assert.deepEqual(marker, { base: 'base', tree: 'tree', attemptId: await redis.get(processing) });
        assert.ok(await redis.get(processing));
        writes++;
        return { data: {} };
    } };
    const deps = {
        recordCleanBranchDispatch: async () => {}, discardCleanBranchDispatch: async () => {},
        isManagedContinuation: async () => false, readActiveTasksForPR: async () => ({ activeTasks: [], queuedJobs: [] }),
    };
    const run = () => updateCleanCandidate('test/repo', candidate, 'all_open', 'propr', github as never, redis, deps as never);
    await redis.set(processing, 'fixture-followup', 'EX', 60);
    assert.equal(await run(), 'work_active');
    assert.equal(await redis.get(processing), 'fixture-followup');
    await redis.del(processing);
    const outcomes = await Promise.all([run(), run()]);
    assert.deepEqual(outcomes.sort(), ['turn_or_cooldown', 'updated']);
    assert.equal(writes, 1);
    assert.equal(await redis.get(processing), null);
    assert.equal(await redis.get('merging'), null);
});

test('a replaced processing lease refuses the send and is never deleted by cleanup', async () => {
    const { run, writes, values, processingLock, marker, dispatches } = setup({ replaceLeaseWhileReading: true });
    assert.equal(await run(), 'turn_or_cooldown');
    assert.deepEqual(writes, []);
    assert.equal(values.get(processingLock), 'replacement');
    assert.equal(values.has('merging'), false);
    assert.equal(values.has(marker), false);
    assert.equal(dispatches.size, 0);
});

test('new dispatches fail closed when the durable store is down; feature off writes nothing', async () => {
    const fault = setup({ failDispatchRecord: true });
    await assert.rejects(fault.run(), /dispatch storage unavailable/);
    assert.deepEqual(fault.writes, []);
    assert.equal(fault.values.has(fault.processingLock), false);
    assert.equal(fault.values.has(fault.marker), false);
    assert.equal(await fault.run(candidate, 'off'), 'ineligible');
    assert.equal(fault.dispatches.size, 0);
});

test('a definitely unsent attempt does not hold a later manual update after confirmed Redis cleanup', async () => {
    for (const failFinalFence of ['before_write', 'ack_lost'] as const) {
        const attempt = setup({ failFinalFence });
        await assert.rejects(attempt.run(), error => error === attempt.fenceError);
        assert.deepEqual(attempt.writes, []);
        assert.equal(attempt.values.has(attempt.marker), false);
        assert.equal(attempt.dispatches.size, 0);
        const match = await matchCleanBranchReview({ request: async () => ({ data: merge('manual', 'head', 'base', 'tree') }) },
            { get: async key => attempt.values.get(key) ?? null },
            { repository: 'test/repo', prNumber: 1, reviewed: 'head', head: 'manual', base: 'base' },
            async (_repo, _pr, parent) => [...attempt.dispatches.values()].some(entry => entry.parent === parent));
        assert.equal(match, 'unrelated');
    }
});

test('Redis cleanup uncertainty keeps the witness without replacing the original failure', async () => {
    for (const failCleanup of ['throws', 'unacknowledged'] as const) {
        const attempt = setup({ failFinalFence: 'ack_lost', failCleanup, failRelease: true });
        await assert.rejects(attempt.run(), error => error === attempt.fenceError);
        assert.deepEqual(attempt.writes, []);
        assert.equal(attempt.dispatches.size, 1);
        assert.equal(attempt.values.has(attempt.marker), failCleanup === 'throws');
    }
});

test('an unsent attempt never erases a different attempt’s proof', async () => {
    const replacementProof = JSON.stringify({ base: 'base', tree: 'tree', attemptId: 'other-attempt' });
    const attempt = setup({ failFinalFence: 'ack_lost', replacementProof });
    await assert.rejects(attempt.run(), error => error === attempt.fenceError);
    assert.deepEqual(attempt.writes, []);
    assert.equal(attempt.values.get(attempt.marker), replacementProof);
    assert.equal(attempt.dispatches.size, 0);
});

test('an ambiguous GitHub response retains the scoped witness and tree proof', async () => {
    const attempt = setup({ status: 503 });
    await assert.rejects(attempt.run());
    assert.equal(attempt.dispatches.size, 1);
    assert.equal(attempt.values.has(attempt.marker), true);
});

const merge = (sha: string, before: string, base: string, tree: string) => ({
    sha, committer: { login: 'web-flow' }, parents: [{ sha: before }, { sha: base }],
    commit: { verification: { verified: true }, tree: { sha: tree } },
});
const trial = (base: string, tree: string) => JSON.stringify({ base, tree });

function reviewFixture() {
    const commits = new Map<string, unknown>([
        ['merge-1', merge('merge-1', 'reviewed', 'base-1', 'tree-1')],
        ['merge-2', merge('merge-2', 'merge-1', 'base-2', 'tree-2')],
    ]);
    const markers = new Map([['reviewed', trial('base-1', 'tree-1')], ['merge-1', trial('base-2', 'tree-2')]]);
    const dispatches = new Set(['reviewed', 'merge-1']);
    const github = { request: async (route: string, input: Record<string, unknown>) => {
        assert.equal(input.owner, 'test'); assert.equal(input.repo, 'repo');
        if (route.includes('/compare/')) return { data: { behind_by: input.basehead === 'base-1...base-2' ? 0 : 1 } };
        return { data: commits.get(String(input.ref)) };
    } };
    return { github, commits, markers, dispatches, match: (lookup: (repo: string, pr: number, parent: string) => Promise<boolean> =
        async (_repository, _pr, parent) => dispatches.has(parent)) => matchCleanBranchReview(github,
        { get: async key => markers.get(key.split(':').at(-1)!) ?? null },
        { repository: 'test/repo', prNumber: 1, reviewed: 'reviewed', head: 'merge-2', base: 'base-2' }, lookup) };
}

test('every hop must have an exact verified GitHub merge tree and base', async () => {
    const good = reviewFixture();
    assert.equal(await good.match(), 'inherited');
    for (const patch of [
        { committer: undefined },
        { commit: { verification: { verified: false }, tree: { sha: 'tree-2' } } },
        { commit: { verification: { verified: true }, tree: { sha: 'edited' } } },
    ]) {
        const fixture = reviewFixture();
        fixture.commits.set('merge-2', { ...merge('merge-2', 'merge-1', 'base-2', 'tree-2'), ...patch });
        assert.equal(await fixture.match(), 'unavailable');
    }
    good.markers.delete('merge-1');
    assert.equal(await good.match(), 'unavailable');
    good.commits.set('merge-2', { ...merge('merge-2', 'merge-1', 'base-2', 'tree-2'), committer: { login: 'user' } });
    assert.equal(await good.match(), 'unrelated');
});

test('a later signed manual hop cannot hide an expired known update or turn missing proof into approval', async () => {
    const chain = reviewFixture();
    chain.markers.clear();
    chain.dispatches.delete('merge-1');
    assert.equal(await chain.match(), 'unavailable');
    chain.dispatches.clear();
    assert.equal(await chain.match(), 'unrelated');
    assert.equal(await chain.match(async () => { throw Error('database offline'); }), 'unavailable');
});

test('an unsigned manual hop is unrelated only if every hop has no dispatched update', async () => {
    const chain = reviewFixture();
    const unsigned = { ...merge('merge-2', 'merge-1', 'base-2', 'tree-2'), committer: null,
        commit: { verification: { verified: false }, tree: { sha: 'tree-2' } } };
    chain.commits.set('merge-2', unsigned);
    chain.markers.clear();
    chain.dispatches.clear();
    assert.equal(await chain.match(), 'unrelated');
    chain.dispatches.add('reviewed');
    assert.equal(await chain.match(), 'unavailable', 'an unsigned top hop cannot mask a known expired lower hop');
    chain.dispatches.clear();
    chain.dispatches.add('merge-1');
    assert.equal(await chain.match(), 'unavailable', 'an unsigned hop with its own expired dispatch stays held');
    chain.markers.set('merge-1', trial('base-2', 'tree-2'));
    chain.markers.set('reviewed', trial('base-1', 'tree-1'));
    assert.equal(await chain.match(), 'unavailable', 'complete matching tree data is not enough without signature and committer');
});

test('a dispatched parent with a different actual base stays held', async () => {
    const chain = reviewFixture();
    chain.markers.clear();
    chain.commits.set('merge-2', merge('merge-2', 'merge-1', 'new-base', 'unproven-tree'));
    assert.equal(await chain.match(), 'unavailable');
});

test('actual auto-merge decision does not drop a failing review after repeated clean updates', async () => {
    const { evaluateAutoMergeEligibilityWithReason } = await import('../src/webhook/autoMergeEvaluation.js');
    const fixture = reviewFixture();
    loadScores.mock.mockImplementation(async () => [{ head_sha: 'reviewed', task_id: 'review-1', score: 4, goal: 8, blocker_count: 1 }]);
    readMarker.mock.mockImplementation(async key => fixture.markers.get(key.split(':').at(-1)!) ?? null);
    getClient.mock.mockImplementation(async () => fixture.github);
    readDispatch.mock.mockImplementation(async where => fixture.dispatches.has(where.parent_sha));
    const log = { info() {}, warn() {}, debug() {} };
    const context = {
        owner: 'test', repoName: 'repo', prNumber: 1, log,
        prInfo: { hasLabel: true, isDraft: false, baseBranch: 'main', headBranch: 'work', headSha: 'merge-2', baseSha: 'base-2' },
    } as Parameters<typeof evaluateAutoMergeEligibilityWithReason>[0];
    assert.deepEqual(await evaluateAutoMergeEligibilityWithReason(context), { eligibility: 'ineligible', reason: 'review_failed' });
    fixture.markers.delete('reviewed');
    assert.deepEqual(await evaluateAutoMergeEligibilityWithReason(context), { eligibility: 'transient', reason: 'review_unavailable' });
    fixture.markers.clear();
    assert.deepEqual(await evaluateAutoMergeEligibilityWithReason(context), { eligibility: 'transient', reason: 'review_unavailable' });
    fixture.dispatches.clear();
    assert.deepEqual(await evaluateAutoMergeEligibilityWithReason(context), { eligibility: 'eligible', reason: 'pr_label' });
    const newest = merge('merge-2', 'merge-1', 'base-2', 'tree-2');
    fixture.commits.set('merge-2', { ...newest, committer: null, commit: { ...newest.commit, verification: { verified: false } } });
    assert.deepEqual(await evaluateAutoMergeEligibilityWithReason(context), { eligibility: 'eligible', reason: 'pr_label' });
    fixture.dispatches.add('reviewed');
    assert.deepEqual(await evaluateAutoMergeEligibilityWithReason(context), { eligibility: 'transient', reason: 'review_unavailable' });
    fixture.dispatches.clear();
    fixture.commits.set('merge-2', { ...newest, committer: { login: 'user' } });
    assert.deepEqual(await evaluateAutoMergeEligibilityWithReason(context), { eligibility: 'eligible', reason: 'pr_label' });
    fixture.commits.set('merge-2', { ...newest, parents: newest.parents.slice(0, 1) });
    assert.deepEqual(await evaluateAutoMergeEligibilityWithReason(context), { eligibility: 'eligible', reason: 'pr_label' });
    loadScores.mock.mockImplementation(async () => [{ head_sha: 'previous' }]);
    readDispatch.mock.mockImplementation(async () => false);
});

test('only the verified owner updates a clean branch when two instances sweep the same PR', async t => {
    await setupPrOriginReceipt(t); // repository 377, PR 42, belongs to instance-b
    readConfig.mock.mockImplementation(async key => key === 'repos_to_monitor' ? [{ name: 'test/repo', enabled: true }] : 'all_open');
    async function sweep(local: string, prNumber = 42, repositoryId = 377) {
        process.env.PROPR_INSTANCE_ID = local;
        const fixture = setup({}, prNumber);
        const request = mock.fn(fixture.client.request);
        getClient.mock.mockImplementation(async () => ({ request, graphql: async (query: string) => {
            assert.match(query, /repository\(owner: \$owner, name: \$repo\)\s*\{\s*databaseId\s+url\s+pullRequests/);
            return { repository: { databaseId: repositoryId, url: 'https://github.com/test/repo', pullRequests: {
                nodes: [{ ...candidate, number: prNumber }], pageInfo: { hasNextPage: false, endCursor: null },
            } } };
        } }));
        await sweepCleanBranchUpdates(['test/repo'], fixture.redis as never, fixture.deps as never);
        assert.ok(fixture.values.has('clean-branch-update:cursor:test/repo'), 'sweep completed and advanced');
        return { ...fixture, request };
    }
    const foreign = await sweep('instance-a');
    assert.equal(foreign.request.mock.callCount(), 0, 'peer neither compares nor updates');
    assert.equal(foreign.dispatches.size, 0);
    assert.deepEqual([...foreign.values.keys()], ['clean-branch-update:cursor:test/repo']);
    for (const local of [await sweep('instance-b'), await sweep('instance-a', 43), await sweep('instance-a', 42, 378)]) {
        assert.deepEqual(local.writes, ['head'], 'owner and PRs without an exact receipt retain normal behavior');
        assert.equal(local.dispatches.size, 1);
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

test('only an empty review history skips ancestry reads; absent proof still requires classifying the head', async () => {
    const { readHeadReviewFromScores } = await import('../src/webhook/autoMergeEvaluation.js');
    getClient.mock.resetCalls();
    loadGoal.mock.resetCalls();
    getClient.mock.mockImplementation(async () => { throw Error('auth unavailable'); });
    const readReview = () => readHeadReviewFromScores('test/repo', 1, 'new', { baseSha: 'base' });

    readMarker.mock.mockImplementation(async () => null);
    loadScores.mock.mockImplementation(async () => []);
    assert.equal(await readReview(), null);
    assert.equal(getClient.mock.callCount(), 0);

    loadScores.mock.mockImplementation(async () => [{ head_sha: 'previous' }]);
    getClient.mock.mockImplementation(async () => ({
        request: async () => ({ data: { sha: 'new', parents: [{ sha: 'previous' }] } }),
    }));
    assert.equal(await readReview(), null);
    assert.equal(getClient.mock.callCount(), 1);

    getClient.mock.mockImplementation(async () => { throw Error('auth unavailable'); });
    await assert.rejects(readReview, /Clean branch review provenance is unavailable/);
    readMarker.mock.mockImplementation(async () => JSON.stringify({ base: 'base', tree: 'tree' }));
    await assert.rejects(readReview, /Clean branch review provenance is unavailable/);
    assert.equal(getClient.mock.callCount(), 3);
    assert.equal(loadGoal.mock.callCount(), 0);
});
