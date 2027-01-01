import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

const log = { info() {}, warn() {}, error() {}, debug() {}, withCorrelation: () => log };
await mock.module('../src/utils/logger.js', { defaultExport: log });
await mock.module('../src/db/connection.js', { namedExports: { db: () => { throw new Error('no database in this suite'); }, closeConnection: async () => {} } });
await mock.module('../src/auth/githubAuth.js', { namedExports: { getAuthenticatedOctokit: async () => { throw new Error('use the fake client'); } } });
await mock.module('../src/services/taskExecutionService.js', { namedExports: { isEpicBranch: () => false } });
await mock.module('../src/services/epicReviewContext.js', { namedExports: { readEpicPlanCompletion: () => { throw new Error('not an epic fixture'); } } });


const {
    ensureUpToDateBeforeMerge, mergeWhenUpToDate, updateBranchBeforeCi, noteCiWaitAfterBranchUpdate, autoMergeRepositoryOwnershipKey, autoMergeUpdateTurnKey, BRANCH_UPDATE_PENDING_MS, UPDATE_TURN_TTL_SECONDS, MERGE_OWNERSHIP_TTL_SECONDS,
} = await import('../src/webhook/autoMergeUpToDate.js');
const { loadDeferredUpToDateCandidates, settleDeferredUpToDateCandidate, DEFERRED_RETRY_MAX_AGE_MS } = await import('../src/webhook/autoMergeUpToDateRetry.js');
const { resolveReviewEvidenceHead } = await import('../src/webhook/cleanBranchReview.js');
const { evaluateAutoMergeEligibilityWithReason } = await import('../src/webhook/autoMergeEvaluation.js');
const { manualRecoveryHeads, reviewVerdictForEvidence } = await import('../src/webhook/pullRequestReadinessGates.js');
const { evaluatePullRequestReadiness } = await import('../src/webhook/pullRequestReadiness.js');
type DispatchAttempt = import('../src/webhook/cleanBranchDispatchStore.js').CleanBranchDispatchAttempt;
type Deps = import('../src/webhook/autoMergeUpToDate.js').UpToDateDependencies;

/**
 * In-memory Redis with the commands the up-to-date gate uses. TTLs are simulated
 * against the test clock only with `expiring`; other tests keep every key.
 */
function fakeRedis(options: { expiring?: boolean } = {}) {
    const values = new Map<string, string>();
    const expiresAt = new Map<string, number>();
    const sets = new Map<string, Map<string, number>>();
    const live = (key: string) => {
        if (options.expiring && (expiresAt.get(key) ?? Infinity) <= clock) {
            values.delete(key);
            expiresAt.delete(key);
        }
        return values.has(key);
    };
    return {
        values,
        async get(key: string) { return live(key) ? values.get(key)! : null; },
        async set(key: string, value: string, _ex: 'EX', seconds: number, nx?: 'NX') {
            if (nx && live(key)) return null;
            values.set(key, value);
            expiresAt.set(key, clock + seconds * 1000);
            return 'OK';
        },
        async del(key: string) { expiresAt.delete(key); return values.delete(key) ? 1 : 0; },
        async expire(key: string, seconds: number) {
            if (!live(key)) return 0;
            expiresAt.set(key, clock + seconds * 1000);
            return 1;
        },
        async zadd(key: string, score: number, member: string) { (sets.get(key) ?? sets.set(key, new Map()).get(key)!).set(member, score); return 1; },
        async zrange(key: string, _start: number, _stop: number, withScores?: 'WITHSCORES') {
            const sorted = [...(sets.get(key) ?? new Map<string, number>()).entries()].sort((a, b) => a[1] - b[1]);
            return withScores ? sorted.flatMap(([member, score]) => [member, String(score)]) : sorted.map(([member]) => member);
        },
        async zrem(key: string, member: string) { return sets.get(key)?.delete(member) ? 1 : 0; },
        /** The token-checked renew/release and the deferred-settle scripts, by their commands. */
        async eval(script: string, _keys: number, key: string, ...args: Array<string | number>) {
            if (_keys === 3 && script.includes('local prior')) {
                const [turnKey, proofKey, token, pr, base, tree, value, ttl] = args.map(String);
                if (!live(key) || values.get(key) !== token || !live(turnKey) || values.get(turnKey) !== pr) return null;
                const prior = live(proofKey) ? values.get(proofKey) : undefined;
                if (prior) {
                    const parsed = JSON.parse(prior);
                    return parsed.base === base && parsed.tree === tree ? prior : null;
                }
                values.set(proofKey, value); expiresAt.set(proofKey, clock + Number(ttl) * 1000);
                return value;
            }
            if (_keys === 3 && script.includes("redis.call('GET', KEYS[3]) == ARGV[3]")) {
                const [turnKey, proofKey, token, pr, value] = args.map(String);
                return Number(live(key) && values.get(key) === token && live(turnKey) && values.get(turnKey) === pr && live(proofKey) && values.get(proofKey) === value);
            }
            if (_keys === 3 && script.includes("redis.call('ZADD', KEYS[2]")) {
                const [eligibleKey, seenKey, token, pr, ttl] = args.map(String);
                if (!live(key) || values.get(key) !== token) return 0;
                (sets.get(eligibleKey) ?? sets.set(eligibleKey, new Map()).get(eligibleKey)!).set(pr, Number(pr));
                values.set(seenKey, token); expiresAt.set(seenKey, clock + Number(ttl) * 1000);
                return 1;
            }
            if (_keys === 4 && script.includes("redis.call('ZREM', KEYS[3]")) {
                const [turnKey, eligibleKey, seenKey, token, pr] = args.map(String);
                if (!live(key) || values.get(key) !== token || (live(seenKey) && values.get(seenKey) !== token)) return 0;
                sets.get(eligibleKey)?.delete(pr);
                values.delete(seenKey); expiresAt.delete(seenKey);
                if (live(turnKey) && values.get(turnKey) === pr) {
                    values.delete(turnKey); expiresAt.delete(turnKey);
                    return 1;
                }
                return 2;
            }
            if (_keys === 1 && script.includes("redis.call('DEL', KEYS[1])") && script.includes('return 1')) {
                if (live(key) && values.get(key) === String(args[0])) values.delete(key);
                return 1;
            }
            if ((_keys === 4 || _keys === 5) && script.includes('set') && script.includes('KEYS[4]')) {
                const [turn, marker, updates] = args.slice(0, 3).map(String);
                const proofKey = _keys === 5 ? String(args[3]) : undefined;
                const [token, pr, expected, raw, markerTtl, attempts, updateTtl, proof] = args.slice(_keys - 1).map(String);
                if (proofKey && (!live(proofKey) || values.get(proofKey) !== proof)) return 0;
                if (!live(key) || values.get(key) !== token || !live(turn) || values.get(turn) !== pr || (live(marker) ? values.get(marker) : '') !== expected) return 0;
                values.set(marker, raw); expiresAt.set(marker, clock + Number(markerTtl) * 1000);
                values.set(updates, attempts); expiresAt.set(updates, clock + Number(updateTtl) * 1000);
                return 1;
            }
            if (_keys === 3 && script.includes('expire')) {
                const [turn, marker, token, pr, raw, ttl] = args.map(String);
                if (!live(key) || values.get(key) !== token || !live(turn) || values.get(turn) !== pr || !live(marker) || values.get(marker) !== raw) return 0;
                expiresAt.set(turn, clock + Number(ttl) * 1000); return 1;
            }
            if (_keys === 2 && script.includes('set')) {
                const [marker, token, raw, prior, ttl] = args.map(String);
                if (!live(key) || values.get(key) !== token || !live(marker) || values.get(marker) !== raw) return 0;
                values.set(marker, prior); expiresAt.set(marker, clock + Number(ttl) * 1000); return 1;
            }
            if (_keys === 5 && script.includes('zrem')) {
                const [merging, turn, eligible, seen, raw, pr, token] = args.map(String);
                if (!live(key) || values.get(key) !== raw || (token ? !live(merging) || values.get(merging) !== token : live(merging))) return 0;
                if (live(turn) && values.get(turn) === pr) { values.delete(turn); expiresAt.delete(turn); }
                values.delete(key); expiresAt.delete(key); sets.get(eligible)?.delete(pr);
                values.delete(seen); expiresAt.delete(seen);
                return 1;
            }
            if (script.includes('zscore')) {
                const score = sets.get(key)?.get(String(args[0]));
                return score !== undefined && score <= Number(args[1]) && sets.get(key)!.delete(String(args[0])) ? 1 : 0;
            }
            if (!live(key) || values.get(key) !== String(args[0])) return 0;
            if (script.includes("'expire'")) { expiresAt.set(key, clock + Number(args[1]) * 1000); return 1; }
            if (script.includes("'del'")) { expiresAt.delete(key); values.delete(key); return 1; }
            throw new Error('unexpected script');
        },
    };
}

interface FakePR { behindBy: number; state?: string; updateError?: { status: number; message: string } }

/** A fake GitHub that records branch updates and comments. */
function fakeGitHub(prs: Record<number, FakePR>) {
    const updates: Array<{ pull_number: number; expected_head_sha: string }> = [];
    const comments: Array<{ issue_number: number; body: string }> = [];
    const octokit = {
        async request(route: string, params: Record<string, unknown> = {}) {
            if (route.startsWith('GET /repos/{owner}/{repo}/compare/')) {
                const prNumber = Number(/\d+/.exec(String(params.basehead).split('...')[1])?.[0]);
                if (!prs[prNumber]) throw Object.assign(new Error('Not Found'), { status: 404 });
                return { data: { behind_by: prs[prNumber].behindBy, base_commit: { sha: 'base-sha' } } };
            }
            if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') {
                return { data: { state: prs[params.pull_number as number]?.state ?? 'open' } };
            }
            if (route === 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch') {
                const pr = prs[params.pull_number as number];
                if (pr.updateError) throw Object.assign(new Error(pr.updateError.message), { status: pr.updateError.status });
                updates.push({ pull_number: params.pull_number as number, expected_head_sha: params.expected_head_sha as string });
                return { data: { message: 'Updating pull request branch.' } };
            }
            if (route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments') {
                comments.push({ issue_number: params.issue_number as number, body: params.body as string });
                return { data: {} };
            }
            throw new Error(`unexpected route ${route}`);
        },
    };
    return { octokit, updates, comments };
}

let redis: ReturnType<typeof fakeRedis>;
let decisions: Array<{ prNumber: number; reason: string; action?: string; detail?: string; headSha?: string }>;
let clock: number;
const settings = { maxBranchUpdatesPerHour: 3 };
const target = (prNumber: number, headSha = `head-${prNumber}`) => ({ owner: 'Org', repo: 'Repo', prNumber, headSha, baseRef: 'main' });

function deps(github: ReturnType<typeof fakeGitHub>, extra: Partial<Deps> = {}): Deps {
    return {
        redis, octokit: github.octokit, now: () => clock,
        recordDecision: async input => {
            decisions.push({ prNumber: input.prNumber, reason: input.decision.reason, action: input.action, detail: input.decision.detail, headSha: input.headSha });
            return true;
        },
        queueConflictResolution: async () => ({ queued: false, reason: 'auto_resolve_disabled' }),
        checksFailed: async () => false,
        confirmCurrentHead: async () => true,
        ...extra,
    };
}

beforeEach(() => {
    redis = fakeRedis();
    decisions = [];
    clock = 1_000_000_000;
});

const BOUND_PROOF_KEY = 'clean-branch-update:tree:org/repo#7:head-7';
const BOUND_TURN_KEY = 'auto-merge:up-to-date:turn:org/repo';
const BOUND_MERGE_KEY = 'auto-merge:up-to-date:merging:org/repo';
const BOUND_ELIGIBLE_KEY = 'auto-merge:up-to-date:eligible:org/repo';
const BOUND_SEEN_KEY = 'auto-merge:up-to-date:seen:org/repo#7';
const boundTarget = () => ({ ...target(7), preserveBoundReview: true });

function boundFixture(options: { trial?: Record<string, unknown>; repository?: string; updateError?: { status: number; message: string }; onRecord?: () => void; onTrial?: () => void } = {}) {
    const github = fakeGitHub({ 7: { behindBy: 1, updateError: options.updateError } });
    const witnesses = new Map<string, { repository: string; prNumber: number; parent: string; base: string }>();
    const octokit = {
        ...github.octokit,
        async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
            assert.match(query, /potentialMergeCommit/);
            assert.deepEqual(variables, { owner: 'Org', repo: 'Repo', number: 7 });
            options.onTrial?.();
            return { repository: { nameWithOwner: options.repository ?? 'Org/Repo', pullRequest: {
                state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', headRefOid: 'head-7', baseRefOid: 'base-sha', baseRefName: 'main',
                headRepository: { nameWithOwner: 'Org/Repo' }, potentialMergeCommit: { tree: { oid: 'trial-tree' }, parents: { nodes: [{ oid: 'base-sha' }, { oid: 'head-7' }] } },
                ...options.trial,
            } } } as T;
        },
        async request(route: string, params: Record<string, unknown> = {}) {
            if (route === 'PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch') {
                const marker = JSON.parse(redis.values.get(BOUND_PROOF_KEY)!);
                assert.deepEqual({ base: marker.base, tree: marker.tree }, { base: 'base-sha', tree: 'trial-tree' });
                assert.ok(witnesses.size > 0, 'durable witness and exact tree precede the actual PUT');
                assert.equal(params.expected_head_sha, 'head-7');
            }
            return github.octokit.request(route, params);
        },
    };
    const dependencies = deps(github, { octokit, boundReviewProof: {
        recordDispatch: async attempt => { witnesses.set(attempt.attemptId, attempt); options.onRecord?.(); },
        discardDispatch: async attempt => { witnesses.delete(attempt); },
    } });
    return { github, octokit, dependencies, witnesses };
}

test('a bound require_up_to_date update records the verified clean tree and durable witness before the real PUT', async () => {
    const f = boundFixture();
    let merges = 0;
    assert.equal(await mergeWhenUpToDate(boundTarget(), settings, async () => { merges++; }, f.dependencies), 'updated');
    assert.equal(f.github.updates.length, 1);
    assert.equal(merges, 0);
    assert.equal(f.witnesses.size, 1);
    const { matchCleanBranchReview } = await import('../src/webhook/cleanBranchReview.js');
    const actualH2 = { sha: 'updated-7', committer: { login: 'web-flow' }, parents: [{ sha: 'head-7' }, { sha: 'base-sha' }],
        commit: { verification: { verified: true }, tree: { sha: 'trial-tree' } } };
    assert.equal(await matchCleanBranchReview({ request: async () => ({ data: actualH2 }) }, redis,
        { repository: 'Org/Repo', prNumber: 7, reviewed: 'head-7', head: 'updated-7', base: 'base-sha' }, async () => f.witnesses.size > 0), 'inherited');
});

for (const [label, options] of [
    ['different repository', { repository: 'Other/Repo' }],
    ['fork head', { trial: { headRepository: { nameWithOwner: 'Other/Repo' } } }],
    ['moved head', { trial: { headRefOid: 'different-head' } }],
    ['changed base', { trial: { baseRefOid: 'different-base' } }],
    ['different base branch', { trial: { baseRefName: 'other' } }],
    ['unavailable trial', { trial: { potentialMergeCommit: null } }],
    ['unknown mergeability', { trial: { mergeable: 'UNKNOWN', potentialMergeCommit: null } }],
    ['contradictory conflicting trial', { trial: { mergeable: 'CONFLICTING' } }],
    ['conflicting trial on a moved head', { trial: { mergeable: 'CONFLICTING', potentialMergeCommit: null, headRefOid: 'different-head' } }],
    ['conflicting trial on a different base', { trial: { mergeable: 'CONFLICTING', potentialMergeCommit: null, baseRefOid: 'different-base' } }],
    ['conflicting trial in a fork', { trial: { mergeable: 'CONFLICTING', potentialMergeCommit: null, headRepository: { nameWithOwner: 'Other/Repo' } } }],
    ['conflicting trial on a closed PR', { trial: { mergeable: 'CONFLICTING', potentialMergeCommit: null, state: 'CLOSED' } }],
    ['conflicting trial on a draft PR', { trial: { mergeable: 'CONFLICTING', potentialMergeCommit: null, isDraft: true } }],
    ['wrong trial parents', { trial: { potentialMergeCommit: { tree: { oid: 'trial-tree' }, parents: { nodes: [{ oid: 'head-7' }, { oid: 'base-sha' }] } } } }],
    ['malformed trial tree', { trial: { potentialMergeCommit: { tree: { oid: 123 }, parents: { nodes: [{ oid: 'base-sha' }, { oid: 'head-7' }] } } } }],
    ['ambiguous extra trial parent', { trial: { potentialMergeCommit: { tree: { oid: 'trial-tree' }, parents: { nodes: [{ oid: 'base-sha' }, { oid: 'head-7' }, { oid: 'extra' }] } } } }],
] as const) test(`a bound update refuses ${label} before dispatch`, async () => {
    const f = boundFixture(options);
    assert.equal(await mergeWhenUpToDate(boundTarget(), settings, async () => assert.fail('must not merge'), f.dependencies), 'waiting');
    assert.equal(f.github.updates.length, 0);
    assert.equal(f.witnesses.size, 0);
    assert.equal(redis.values.has(BOUND_PROOF_KEY), false);
    assert.equal(redis.values.has(BOUND_TURN_KEY), false);
    assert.equal(decisions.at(-1)?.reason, 'waiting_base_comparison_unavailable');
});

test('a confirmed conflicting bound trial invokes the existing resolution fallback without a branch mutation or proof', async () => {
    const f = boundFixture({ trial: { mergeable: 'CONFLICTING', potentialMergeCommit: null } });
    const resolve = mock.fn(async () => ({ queued: true }));
    const admissions: string[] = [];
    assert.equal(await mergeWhenUpToDate({ ...boundTarget(), retryViaPolling: true,
        confirmPollAdmission: async action => { admissions.push(action); return true; } }, settings, async () => assert.fail('must not merge'),
        { ...f.dependencies, queueConflictResolution: resolve }), 'waiting');
    assert.equal(resolve.mock.callCount(), 1);
    assert.deepEqual(admissions, ['update-branch', 'handle-conflict']);
    assert.equal(decisions.at(-1)?.reason, 'waiting_branch_update_conflict');
    assert.deepEqual(f.github.comments, []);
    assert.deepEqual(f.github.updates, []);
    assert.equal(f.witnesses.size, 0);
    assert.equal(redis.values.has(BOUND_PROOF_KEY), false);
    assert.equal(redis.values.has(BOUND_TURN_KEY), false);
});

for (const mode of ['proof', 'poll-before-trial', 'poll-after-trial', 'expired-turn'] as const) {
    test(`oldest bound PR relinquishes its retained turn and eligible enrollment after ${mode} refusal`, async () => {
        const unavailable = mode === 'proof' || mode === 'expired-turn';
        const f = boundFixture({ trial: { potentialMergeCommit: unavailable ? null :
            { tree: { oid: 'trial-tree' }, parents: { nodes: [{ oid: 'base-sha' }, { oid: 'head-7' }] } } },
            onTrial: () => { if (mode === 'expired-turn') redis.values.delete(BOUND_TURN_KEY); } });
        // The PR held this turn from an earlier update, whose new head is still behind.
        redis.values.set(BOUND_TURN_KEY, '7');
        let polls = 0;
        const candidate = unavailable ? boundTarget() : { ...boundTarget(), retryViaPolling: true,
            confirmPollAdmission: async () => mode === 'poll-after-trial' && ++polls === 1 };
        assert.equal(await mergeWhenUpToDate(candidate, settings, async () => assert.fail('must not merge'), f.dependencies), 'waiting');
        assert.equal(redis.values.has(BOUND_TURN_KEY), false);
        assert.equal(redis.values.has(BOUND_SEEN_KEY), false);
        assert.deepEqual(await redis.zrange(BOUND_ELIGIBLE_KEY, 0, -1), []);
        assert.equal(f.github.updates.length, 0);
        const younger = fakeGitHub({ 8: { behindBy: 1 } });
        assert.equal(await mergeWhenUpToDate(target(8), settings, async () => assert.fail('must not merge'), deps(younger)), 'updated');
        assert.deepEqual(younger.updates, [{ pull_number: 8, expected_head_sha: 'head-8' }]);
    });
}

for (const mode of ['poll', 'peer', 'owner', 'new-enrollment'] as const) {
    test(`a bound conflict cannot act after ${mode} changes during trial observation`, async () => {
        let observed = false;
        const f = boundFixture({ trial: { mergeable: 'CONFLICTING', potentialMergeCommit: null }, onTrial: () => {
            observed = true;
            if (mode === 'owner') {
                redis.values.set(BOUND_MERGE_KEY, '7:replacement');
                redis.values.set(BOUND_TURN_KEY, '7');
                redis.values.set(BOUND_SEEN_KEY, 'new-owner-seen');
            }
            if (mode === 'new-enrollment') redis.values.set(BOUND_SEEN_KEY, 'new-enrollment');
        } });
        redis.values.set(BOUND_TURN_KEY, '7');
        const actions: string[] = [];
        const candidate = { ...boundTarget(), retryViaPolling: true,
            isForeignBranchUpdate: async () => mode === 'peer' && observed,
            confirmPollAdmission: async (action: string) => { actions.push(action); return !(mode === 'poll' && observed); } };
        const resolve = mock.fn(async () => ({ queued: true }));
        assert.equal(await mergeWhenUpToDate(candidate, settings, async () => assert.fail('must not merge'),
            { ...f.dependencies, queueConflictResolution: resolve }), 'waiting');
        assert.equal(resolve.mock.callCount(), 0);
        assert.deepEqual(f.github.comments, []);
        assert.deepEqual(f.github.updates, []);
        assert.equal(f.witnesses.size, 0);
        assert.deepEqual(decisions, []);
        if (mode === 'poll') assert.deepEqual(actions, ['update-branch', 'handle-conflict']);
        if (mode === 'owner' || mode === 'new-enrollment') {
            assert.equal(redis.values.get(BOUND_TURN_KEY), '7');
            assert.equal(redis.values.get(BOUND_SEEN_KEY), mode === 'owner' ? 'new-owner-seen' : 'new-enrollment');
            assert.deepEqual(await redis.zrange(BOUND_ELIGIBLE_KEY, 0, -1), ['7']);
        } else {
            assert.equal(redis.values.has(BOUND_TURN_KEY), false);
            assert.equal(redis.values.has(BOUND_SEEN_KEY), false);
            assert.deepEqual(await redis.zrange(BOUND_ELIGIBLE_KEY, 0, -1), []);
        }
    });
}

test('bound proof does not overwrite differing older evidence or delete an independent owner turn', async () => {
    redis.values.set(BOUND_PROOF_KEY, JSON.stringify({ base: 'some-earlier-base', tree: 'older-tree', attemptId: 'earlier' }));
    const older = redis.values.get(BOUND_PROOF_KEY);
    const f = boundFixture();
    assert.equal(await mergeWhenUpToDate(boundTarget(), settings, async () => assert.fail('must not merge'), f.dependencies), 'waiting');
    assert.equal(f.github.updates.length, 0);
    assert.equal(f.witnesses.size, 0);
    assert.equal(redis.values.get(BOUND_PROOF_KEY), older);
    redis.values.delete(BOUND_PROOF_KEY);
    const lost = boundFixture({ onRecord: () => { redis.values.set(BOUND_MERGE_KEY, '7:replacement'); redis.values.set(BOUND_TURN_KEY, '7'); } });
    assert.equal(await mergeWhenUpToDate(boundTarget(), settings, async () => assert.fail('must not merge'), lost.dependencies), 'waiting');
    assert.equal(lost.github.updates.length, 0);
    assert.equal(lost.witnesses.size, 0);
    assert.equal(redis.values.get(BOUND_MERGE_KEY), '7:replacement');
    assert.equal(redis.values.get(BOUND_TURN_KEY), '7');
});

test('a bound update rechecks polling and cross-instance admission after preparing proof', async () => {
    for (const mode of ['poll', 'peer'] as const) {
        redis = fakeRedis(); decisions = [];
        let reads = 0;
        const f = boundFixture();
        const candidate = mode === 'poll'
            ? { ...boundTarget(), retryViaPolling: true, confirmPollAdmission: async () => ++reads === 1 }
            : { ...boundTarget(), isForeignBranchUpdate: async () => ++reads > 1 };
        assert.equal(await mergeWhenUpToDate(candidate, settings, async () => assert.fail('must not merge'), f.dependencies), 'waiting');
        assert.equal(f.github.updates.length, 0);
        assert.equal(f.witnesses.size, 0);
        assert.equal(redis.values.has(BOUND_PROOF_KEY), false);
        assert.deepEqual(decisions, [], 'lost admission is not re-enrolled as local proof retry');
    }
});

test('bound update preserves ambiguous dispatch proof but removes only a definitively refused attempt', async () => {
    for (const [status, retained] of [[422, false], [503, true]] as const) {
        redis = fakeRedis();
        const f = boundFixture({ updateError: { status, message: 'request failed' } });
        assert.equal(await mergeWhenUpToDate(boundTarget(), settings, async () => assert.fail('must not merge'), f.dependencies), 'waiting');
        assert.equal(redis.values.has(BOUND_PROOF_KEY), retained);
        assert.equal(f.witnesses.size, retained ? 1 : 0);
    }
});

const BOUND_INTENT_KEY = 'auto-merge:up-to-date:marker:org/repo#7';
const BOUND_BUDGET_KEY = 'auto-merge:up-to-date:updates:org/repo#7';
const durableSettings = { ...settings, updateBeforeCi: true as const };

for (const mode of ['early', 'green'] as const) test(`durable ${mode} bound update records both exact proof and pending intent before PUT and retains them after lost acknowledgement`, async () => {
    const f = boundFixture({ updateError: { status: 503, message: 'synthetic lost acknowledgement' } });
    const request = f.octokit.request;
    let sent = 0;
    f.octokit.request = async (route, args = {}) => {
        if (route.includes('/update-branch')) {
            sent++;
            const proof = JSON.parse((await redis.get(BOUND_PROOF_KEY))!);
            assert.ok(f.witnesses.has(proof.attemptId));
            const intent = JSON.parse((await redis.get(BOUND_INTENT_KEY))!);
            assert.equal(intent.fromHead, 'head-7'); assert.equal(intent.baseSha, 'base-sha');
            assert.equal(JSON.parse((await redis.get(BOUND_BUDGET_KEY))!).length, 1);
            assert.equal((await loadDeferredUpToDateCandidates(f.dependencies)).length, 1);
        }
        return request(route, args);
    };
    const result = mode === 'early' ? await updateBranchBeforeCi(boundTarget(), durableSettings, f.dependencies)
        : await mergeWhenUpToDate(boundTarget(), durableSettings, async () => assert.fail('must not merge'), f.dependencies);
    assert.equal(result, 'waiting'); assert.equal(sent, 1);
    const previousIntent = await redis.get(BOUND_INTENT_KEY), previousProof = await redis.get(BOUND_PROOF_KEY);
    assert.ok(previousIntent); assert.ok(previousProof); assert.equal(f.witnesses.size, 1);
    assert.equal(await redis.get(BOUND_TURN_KEY), '7');
    assert.equal(await updateBranchBeforeCi({ ...boundTarget(), headSha: 'head-7-updated' }, durableSettings, f.dependencies), 'waiting');
    assert.equal(sent, 1); assert.equal(await redis.get(BOUND_INTENT_KEY), previousIntent);
    assert.equal(await redis.get(BOUND_PROOF_KEY), previousProof);
});

for (const conflict of [false, true]) test(`durable bound ${conflict ? 'conflict' : 'unknown proof'} withdraws eligibility without reserving intent or budget`, async () => {
    const f = boundFixture({ trial: { mergeable: conflict ? 'CONFLICTING' : 'UNKNOWN', potentialMergeCommit: null } });
    redis.values.set(BOUND_TURN_KEY, '7');
    assert.equal(await updateBranchBeforeCi(boundTarget(), durableSettings, f.dependencies), 'waiting');
    assert.equal(await redis.get(BOUND_INTENT_KEY), null); assert.equal(await redis.get(BOUND_BUDGET_KEY), null);
    assert.equal(await redis.get(BOUND_PROOF_KEY), null); assert.equal(f.witnesses.size, 0); assert.equal(f.github.updates.length, 0);
    assert.equal(await redis.get(BOUND_SEEN_KEY), null); assert.equal(await redis.get(BOUND_TURN_KEY), null);
    assert.deepEqual(await redis.zrange(BOUND_ELIGIBLE_KEY, 0, -1), []);
    const younger = fakeGitHub({ 8: { behindBy: 1 } });
    assert.equal(await updateBranchBeforeCi(target(8), durableSettings, deps(younger)), 'updated');
});

test('durable reservation binds exact proof in the final atomic write and leaves a replacement marker untouched', async () => {
    const f = boundFixture();
    const replacement = JSON.stringify({ base: 'base-sha', tree: 'trial-tree', attemptId: 'other-proof' });
    const original = redis.eval;
    redis.eval = async (script, count, key, ...args) => {
        if ((count === 4 || count === 5) && script.includes("redis.call('set', KEYS[4]")) redis.values.set(BOUND_PROOF_KEY, replacement);
        return original(script, count, key, ...args);
    };
    assert.equal(await updateBranchBeforeCi(boundTarget(), durableSettings, f.dependencies), 'waiting');
    assert.equal(await redis.get(BOUND_INTENT_KEY), null); assert.equal(await redis.get(BOUND_BUDGET_KEY), null);
    assert.equal(await redis.get(BOUND_PROOF_KEY), replacement); assert.equal(f.witnesses.size, 0);
    assert.equal(f.github.updates.length, 0);
    assert.equal(await redis.get(BOUND_TURN_KEY), null); assert.equal(await redis.get(BOUND_SEEN_KEY), null);
});

test('durable bound reservation rechecks polling after proof and before intent, without sweep enrollment', async () => {
    const f = boundFixture();
    let admissions = 0;
    const candidate = { ...boundTarget(), retryViaPolling: true, confirmPollAdmission: async () => ++admissions <= 2 };
    assert.equal(await updateBranchBeforeCi(candidate, durableSettings, f.dependencies), 'waiting');
    assert.ok(admissions >= 3);
    assert.equal(await redis.get(BOUND_INTENT_KEY), null); assert.equal(await redis.get(BOUND_BUDGET_KEY), null);
    assert.equal(await redis.get(BOUND_PROOF_KEY), null); assert.equal(f.witnesses.size, 0);
    assert.equal(await redis.get(BOUND_TURN_KEY), null); assert.equal(f.github.updates.length, 0);
    assert.deepEqual(await loadDeferredUpToDateCandidates(f.dependencies), []);
});

for (const mode of ['defer', 'reservation-read', 'reservation-reply-lost'] as const) test(`known-unsent durable bound ${mode} error removes only its speculative clean proof`, async () => {
    const f = boundFixture();
    const zadd = redis.zadd, get = redis.get, evaluate = redis.eval;
    let markerReads = 0;
    redis.zadd = async (key, score, member) => {
        if (mode === 'defer' && key === 'auto-merge:up-to-date:deferred') throw new Error('synthetic before PUT');
        return zadd(key, score, member);
    };
    redis.get = async key => {
        if (mode === 'reservation-read' && key === BOUND_INTENT_KEY && ++markerReads === 2) throw new Error('synthetic before PUT');
        return get(key);
    };
    redis.eval = async (script, count, key, ...args) => {
        const result = await evaluate(script, count, key, ...args);
        if (mode === 'reservation-reply-lost' && (count === 4 || count === 5) && script.includes("redis.call('set', KEYS[4]")) {
            assert.equal(result, 1, 'reservation wrote before its reply was lost');
            throw new Error('synthetic before PUT');
        }
        return result;
    };
    await assert.rejects(updateBranchBeforeCi(boundTarget(), durableSettings, f.dependencies), /synthetic before PUT/);
    assert.equal(f.github.updates.length, 0);
    assert.equal(await redis.get(BOUND_PROOF_KEY), null);
    assert.equal(f.witnesses.size, 0, 'a definitely unsent request cannot leave dispatch provenance');
    if (mode === 'reservation-reply-lost') assert.ok(await redis.get(BOUND_INTENT_KEY), 'retain uncertain reservation, not false clean proof');
    else assert.equal(await redis.get(BOUND_INTENT_KEY), null);
});

test('known-unsent durable bound retry preserves a previous possibly accepted clean proof and exact witness', async () => {
    const f = boundFixture({ updateError: { status: 503, message: 'synthetic lost acknowledgement' } });
    assert.equal(await updateBranchBeforeCi(boundTarget(), durableSettings, f.dependencies), 'waiting');
    const previousIntent = await redis.get(BOUND_INTENT_KEY), previousProof = await redis.get(BOUND_PROOF_KEY);
    const previousAttempts = [...f.witnesses.keys()];
    clock += BRANCH_UPDATE_PENDING_MS + 1;
    const zadd = redis.zadd;
    redis.zadd = async (key, score, member) => {
        if (key === 'auto-merge:up-to-date:deferred') throw new Error('synthetic before PUT');
        return zadd(key, score, member);
    };
    await assert.rejects(updateBranchBeforeCi(boundTarget(), durableSettings, f.dependencies), /synthetic before PUT/);
    assert.equal(await redis.get(BOUND_INTENT_KEY), previousIntent);
    assert.equal(await redis.get(BOUND_PROOF_KEY), previousProof);
    assert.deepEqual([...f.witnesses.keys()], previousAttempts, 'remove only the definitely unsent attempt');
});

test('durable bound rejected retry retains the prior possibly accepted intent and exact proof', async () => {
    const f = boundFixture({ updateError: { status: 503, message: 'synthetic lost acknowledgement' } });
    assert.equal(await updateBranchBeforeCi(boundTarget(), durableSettings, f.dependencies), 'waiting');
    const previousIntent = await redis.get(BOUND_INTENT_KEY), previousProof = await redis.get(BOUND_PROOF_KEY);
    const original = f.github.octokit.request;
    f.github.octokit.request = async (route, params) => {
        if (route.includes('/update-branch')) throw Object.assign(new Error('expected head sha mismatch'), { status: 422 });
        return original(route, params);
    };
    clock += BRANCH_UPDATE_PENDING_MS + 1;
    assert.equal(await updateBranchBeforeCi(boundTarget(), durableSettings, f.dependencies), 'waiting');
    assert.equal(await redis.get(BOUND_INTENT_KEY), previousIntent); assert.equal(await redis.get(BOUND_PROOF_KEY), previousProof);
    assert.equal(f.witnesses.size, 1); assert.equal(await redis.get(BOUND_TURN_KEY), '7');
});

test('legacy bound rejected response cannot release a replacement same-PR owner turn or enrollment', async () => {
    const f = boundFixture();
    const request = f.octokit.request;
    let sent = 0;
    f.octokit.request = async (route, args = {}) => {
        if (route.includes('/update-branch')) {
            sent++;
            assert.ok(await redis.get(BOUND_PROOF_KEY), 'the old attempt actually prepared proof before sending');
            // GitHub has the request in flight while its original merge lease expires.
            // A successor evaluating the same PR has now acquired a fresh token and turn.
            await redis.set(BOUND_MERGE_KEY, '7:successor', 'EX', MERGE_OWNERSHIP_TTL_SECONDS);
            await redis.set(BOUND_TURN_KEY, '7', 'EX', UPDATE_TURN_TTL_SECONDS);
            await redis.set(BOUND_SEEN_KEY, '7:successor', 'EX', 600);
            await redis.zadd(BOUND_ELIGIBLE_KEY, 7, '7');
            throw Object.assign(new Error('expected head sha mismatch'), { status: 422 });
        }
        return request(route, args);
    };
    assert.equal(await mergeWhenUpToDate(boundTarget(), settings, async () => assert.fail('must not merge'), f.dependencies), 'waiting');
    assert.equal(sent, 1);
    assert.equal(await redis.get(BOUND_MERGE_KEY), '7:successor');
    assert.equal(await redis.get(BOUND_TURN_KEY), '7');
    assert.equal(await redis.get(BOUND_SEEN_KEY), '7:successor');
    assert.deepEqual(await redis.zrange(BOUND_ELIGIBLE_KEY, 0, -1), ['7']);
    assert.equal(await redis.get(BOUND_PROOF_KEY), null, 'definitively rejected own proof removed');
    assert.equal(f.witnesses.size, 0);
});

test('an up-to-date head may merge without a branch update', async () => {
    const github = fakeGitHub({ 7: { behindBy: 0 } });
    assert.equal(await ensureUpToDateBeforeMerge(target(7), settings, deps(github)), 'up_to_date');
    assert.equal(github.updates.length, 0);
    assert.equal(decisions.length, 0);
});

test('a behind head is updated with its expected SHA instead of merged, and is not updated twice', async () => {
    const github = fakeGitHub({ 7: { behindBy: 2 } });
    assert.equal(await ensureUpToDateBeforeMerge(target(7), settings, deps(github)), 'updated');
    assert.deepEqual(github.updates, [{ pull_number: 7, expected_head_sha: 'head-7' }]);
    assert.deepEqual(decisions.map(d => [d.reason, d.action]), [['updated_branch', 'branch_updated']]);

    // The update has not produced a new head yet: wait, do not request again or merge.
    clock += 60_000;
    assert.equal(await ensureUpToDateBeforeMerge(target(7), settings, deps(github)), 'waiting');
    assert.equal(github.updates.length, 1);
    assert.equal(decisions.at(-1)?.reason, 'waiting_branch_update_pending');
});

test('the updated head waits for CI, records it once, and merges once it contains the base', async () => {
    const github = fakeGitHub({ 7: { behindBy: 1 } });
    await ensureUpToDateBeforeMerge(target(7), settings, deps(github));
    // The old head is not "the updated head".
    await noteCiWaitAfterBranchUpdate(target(7), deps(github));
    assert.equal(decisions.length, 1);
    for (let i = 0; i < 3; i++) await noteCiWaitAfterBranchUpdate(target(7, 'updated-head'), deps(github));
    assert.deepEqual(decisions.map(d => d.reason), ['updated_branch', 'waiting_for_ci_updated_head']);
    assert.equal(decisions[1].headSha, 'updated-head');

    // CI passed on the updated head, which now contains the base commit.
    const updated = fakeGitHub({ 7: { behindBy: 0 } });
    const compareOnUpdated = { request: (route: string, params: Record<string, unknown> = {}) =>
        updated.octokit.request(route, { ...params, ...(params.basehead ? { basehead: 'main...head-7' } : {}) }) };
    assert.equal(await ensureUpToDateBeforeMerge(target(7, 'updated-head'), settings, deps(updated, { octokit: compareOnUpdated })), 'up_to_date');
    assert.equal([...redis.values.keys()].some(key => key.includes(':turn:') || key.includes(':marker:')), false, 'the turn and marker are released');
});

test('per-repository updates are serialised: only the oldest eligible PR is updated', async () => {
    const github = fakeGitHub({ 5: { behindBy: 1 }, 10: { behindBy: 1 }, 12: { behindBy: 1 } });
    assert.equal(await ensureUpToDateBeforeMerge(target(5), settings, deps(github)), 'updated');
    // PR 5 holds the turn while its updated head runs CI.
    assert.equal(await ensureUpToDateBeforeMerge(target(10), settings, deps(github)), 'waiting');
    assert.equal(decisions.at(-1)?.reason, 'waiting_branch_update_serialized');
    assert.match(decisions.at(-1)?.detail ?? '', /PR #5/);

    // PR 5 is merged outside the queue; PR 12 must still wait for the older PR 10.
    github.octokit.request = (original => async (route: string, params: Record<string, unknown> = {}) =>
        route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}' && params.pull_number === 5 ? { data: { state: 'closed' } } : original(route, params))(github.octokit.request);
    assert.equal(await ensureUpToDateBeforeMerge(target(12), settings, deps(github)), 'waiting');
    assert.match(decisions.at(-1)?.detail ?? '', /PR #10 \(older\)/);
    assert.equal(await ensureUpToDateBeforeMerge(target(10), settings, deps(github)), 'updated');
    assert.deepEqual(github.updates.map(update => update.pull_number), [5, 10]);
});

test('a repeated wait is recorded once per head and base', async () => {
    const github = fakeGitHub({ 5: { behindBy: 1 }, 10: { behindBy: 1 } });
    await ensureUpToDateBeforeMerge(target(5), settings, deps(github));
    for (let i = 0; i < 5; i++) await ensureUpToDateBeforeMerge(target(10), settings, deps(github));
    assert.equal(decisions.filter(d => d.prNumber === 10).length, 1);
});

test('updates are rate-limited per PR, and a rate-limited PR gives up its turn', async () => {
    const github = fakeGitHub({ 5: { behindBy: 1 }, 10: { behindBy: 1 } });
    const limit = { maxBranchUpdatesPerHour: 2 };
    for (let i = 0; i < 2; i++) {
        assert.equal(await ensureUpToDateBeforeMerge(target(5, `head-5-${i}`), limit, deps(github)), 'updated');
        clock += 60_000;
    }
    // The base moved again after the second update.
    assert.equal(await ensureUpToDateBeforeMerge(target(5, 'head-5-2'), limit, deps(github)), 'waiting');
    assert.equal(decisions.at(-1)?.reason, 'waiting_branch_update_rate_limited');
    assert.equal(github.updates.length, 2);
    // The next PR is not held up by the rate-limited one.
    assert.equal(await ensureUpToDateBeforeMerge(target(10), limit, deps(github)), 'updated');

    // An hour later PR 5 may be updated again.
    clock += 60 * 60_000;
    await noteCiWaitAfterBranchUpdate(target(10, 'updated-10'), deps(github, { checksFailed: async () => true }));
    assert.equal(await ensureUpToDateBeforeMerge(target(5, 'head-5-2'), limit, deps(github)), 'updated');
});

test('waiting for CI on the same updated head does not renew the turn: it expires an hour after the update', async () => {
    redis = fakeRedis({ expiring: true });
    const github = fakeGitHub({ 5: { behindBy: 1 }, 10: { behindBy: 1 } });
    assert.equal(await ensureUpToDateBeforeMerge(target(5), settings, deps(github)), 'updated');
    // The sweep sees PR 5's updated head still pending every minute, and PR 10 waits.
    const minutes = UPDATE_TURN_TTL_SECONDS / 60;
    for (let minute = 1; minute < minutes; minute++) {
        clock += 60_000;
        await noteCiWaitAfterBranchUpdate(target(5, 'updated-5'), deps(github));
        assert.equal(await ensureUpToDateBeforeMerge(target(10), settings, deps(github)), 'waiting', `minute ${minute}`);
    }
    assert.deepEqual(github.updates.map(update => update.pull_number), [5]);

    // An hour after PR 5's last update, polling alone no longer holds the turn.
    clock += 60_000;
    await noteCiWaitAfterBranchUpdate(target(5, 'updated-5'), deps(github));
    assert.equal(await ensureUpToDateBeforeMerge(target(10), settings, deps(github)), 'updated');
    assert.deepEqual(github.updates.map(update => update.pull_number), [5, 10]);
});

test('a new branch update by the turn holder is progress and renews its turn', async () => {
    redis = fakeRedis({ expiring: true });
    const github = fakeGitHub({ 5: { behindBy: 1 }, 10: { behindBy: 1 } });
    assert.equal(await ensureUpToDateBeforeMerge(target(5), settings, deps(github)), 'updated');
    // The base moved again 50 minutes later: PR 5's updated head is updated once more.
    clock += 50 * 60_000;
    assert.equal(await ensureUpToDateBeforeMerge(target(5, 'updated-5'), settings, deps(github)), 'updated');
    clock += 50 * 60_000;
    assert.equal(await ensureUpToDateBeforeMerge(target(10), settings, deps(github)), 'waiting', 'the turn lasts an hour from the latest update');
    clock += 10 * 60_000;
    assert.equal(await ensureUpToDateBeforeMerge(target(10), settings, deps(github)), 'updated');
});

test('failed CI on the updated head ends the PR\'s turn so the next PR can be updated', async () => {
    const github = fakeGitHub({ 5: { behindBy: 1 }, 10: { behindBy: 1 } });
    await ensureUpToDateBeforeMerge(target(5), settings, deps(github));
    await noteCiWaitAfterBranchUpdate(target(5, 'updated-5'), deps(github, { checksFailed: async () => true }));
    assert.equal(decisions.at(-1)?.reason, 'waiting_for_ci_updated_head');
    assert.match(decisions.at(-1)?.detail ?? '', /failed/);
    assert.equal(await ensureUpToDateBeforeMerge(target(10), settings, deps(github)), 'updated');
});

test('a conflicting update uses the opt-in conflict resolution when it is enabled', async () => {
    const github = fakeGitHub({ 7: { behindBy: 1, updateError: { status: 422, message: 'merge conflict between base and head' } } });
    const queueConflictResolution = mock.fn(async () => ({ queued: true }));
    assert.equal(await ensureUpToDateBeforeMerge(target(7), settings, deps(github, { queueConflictResolution })), 'waiting');
    assert.equal(queueConflictResolution.mock.callCount(), 1);
    assert.equal(decisions.at(-1)?.reason, 'waiting_branch_update_conflict');
    assert.match(decisions.at(-1)?.detail ?? '', /queued/);
    assert.equal(github.comments.length, 0);
});

test('a peer-owned conflict fallback does not post, record a decision or merge', async () => {
    const github = fakeGitHub({ 7: { behindBy: 1, updateError: { status: 422, message: 'merge conflict between base and head' } } });
    const queueConflictResolution = mock.fn(async () => ({ queued: false, reason: 'foreign_pr_origin' }));
    const merge = mock.fn(async () => {});
    assert.equal(await mergeWhenUpToDate(target(7), settings, merge, deps(github, { queueConflictResolution })), 'waiting');
    assert.equal(queueConflictResolution.mock.callCount(), 1);
    assert.equal(merge.mock.callCount(), 0);
    assert.deepEqual(github.comments, []);
    assert.deepEqual(decisions, []);
    assert.equal([...redis.values.keys()].some(key => /:(turn|merging):/.test(key)), false);
});

test('a conflicting update without conflict resolution comments why auto-merge is waiting, once', async () => {
    const github = fakeGitHub({ 7: { behindBy: 1, updateError: { status: 422, message: 'merge conflict between base and head' } } });
    for (let i = 0; i < 2; i++) {
        clock += BRANCH_UPDATE_PENDING_MS;
        assert.equal(await ensureUpToDateBeforeMerge(target(7), settings, deps(github)), 'waiting');
    }
    assert.equal(github.comments.length, 1);
    assert.equal(github.comments[0].issue_number, 7);
    assert.match(github.comments[0].body, /Auto-merge waiting/);
    assert.match(github.comments[0].body, /waiting_branch_update_conflict/);
    assert.match(github.comments[0].body, /require_up_to_date/);
    assert.equal(github.comments[0].body.includes('\n'), false);
});

test('a head that moved before the update and an unavailable comparison never merge', async () => {
    const moved = fakeGitHub({ 7: { behindBy: 1, updateError: { status: 422, message: 'expected head sha didn\'t match current head ref.' } } });
    assert.equal(await ensureUpToDateBeforeMerge(target(7), settings, deps(moved)), 'waiting');
    assert.equal(decisions.length, 0);
    assert.equal([...redis.values.keys()].some(key => key.includes(':turn:')), false);

    const unavailable = fakeGitHub({});
    assert.equal(await ensureUpToDateBeforeMerge(target(9), settings, deps(unavailable)), 'waiting');
    assert.equal(decisions.at(-1)?.reason, 'waiting_base_comparison_unavailable');
});

test('another update failure is recorded and releases the turn', async () => {
    const github = fakeGitHub({ 7: { behindBy: 1, updateError: { status: 403, message: 'Resource not accessible by integration' } }, 8: { behindBy: 1 } });
    assert.equal(await ensureUpToDateBeforeMerge(target(7), settings, deps(github)), 'waiting');
    assert.equal(decisions.at(-1)?.reason, 'waiting_branch_update_failed');
    assert.equal(await ensureUpToDateBeforeMerge(target(8), settings, deps(github)), 'updated');
});

test('overlapping current heads are serialised from comparison through merge; the later one compares against the merged base', async () => {
    const prs: Record<number, FakePR> = { 7: { behindBy: 0 }, 8: { behindBy: 0 } };
    const github = fakeGitHub(prs);
    const compared: number[] = [];
    let releaseCompare!: () => void;
    const compareInFlight = new Promise<void>(resolve => { releaseCompare = resolve; });
    const request = github.octokit.request.bind(github.octokit);
    github.octokit.request = async (route: string, params: Record<string, unknown> = {}) => {
        if (route.startsWith('GET /repos/{owner}/{repo}/compare/')) {
            const prNumber = Number(/\d+/.exec(String(params.basehead).split('...')[1])?.[0]);
            compared.push(prNumber);
            // PR 7's comparison is still awaiting GitHub while PR 8 is evaluated.
            if (prNumber === 7) await compareInFlight;
        }
        return request(route, params);
    };
    const merged: number[] = [];
    const merge = (prNumber: number) => async () => {
        merged.push(prNumber);
        // Merging advances the base: the other PR no longer contains it.
        for (const other of Object.keys(prs)) if (Number(other) !== prNumber) prs[Number(other)].behindBy = 1;
    };

    const first = mergeWhenUpToDate(target(7), settings, merge(7), deps(github));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(compared, [7]);
    assert.equal(await mergeWhenUpToDate(target(8), settings, merge(8), deps(github)), 'waiting');
    assert.deepEqual(compared, [7], 'PR 8 is not compared while PR 7 owns the comparison-through-merge');
    assert.equal(decisions.at(-1)?.reason, 'waiting_branch_update_serialized');
    assert.match(decisions.at(-1)?.detail ?? '', /PR #7/);
    releaseCompare();
    assert.equal(await first, 'up_to_date');
    assert.deepEqual(merged, [7]);

    // The next evaluation of PR 8 compares against the base PR 7's merge produced.
    assert.equal(await mergeWhenUpToDate(target(8), settings, merge(8), deps(github)), 'updated');
    assert.deepEqual(compared, [7, 8]);
    assert.deepEqual(merged, [7], 'PR 8 is updated, not merged, after the base moved');
    assert.deepEqual(github.updates, [{ pull_number: 8, expected_head_sha: 'head-8' }]);
});

test('merge ownership is released after a failed merge, and never released on another holder\'s behalf', async () => {
    const github = fakeGitHub({ 7: { behindBy: 0 }, 8: { behindBy: 0 } });
    await assert.rejects(mergeWhenUpToDate(target(7), settings, async () => { throw new Error('merge refused'); }, deps(github)), /merge refused/);
    let merged = 0;
    assert.equal(await mergeWhenUpToDate(target(8), settings, async () => { merged++; }, deps(github)), 'up_to_date');
    assert.equal(merged, 1);

    // PR 7's ownership expired mid-merge and PR 8 took it over: PR 7 must not release PR 8's.
    const ownership = 'auto-merge:up-to-date:merging:org/repo';
    await mergeWhenUpToDate(target(7), settings, async () => { redis.values.set(ownership, '8:other'); }, deps(github));
    assert.equal(redis.values.get(ownership), '8:other');
});

// ---- F5: deferred candidates are retried without another webhook ----

const deferred = () => loadDeferredUpToDateCandidates({ redis, now: () => clock });

test('a candidate deferred behind another PR\'s turn is recorded for retry, plan PR or not, and merges on the retry', async () => {
    const prs: Record<number, FakePR> = { 5: { behindBy: 1 }, 10: { behindBy: 1 } };
    const github = fakeGitHub(prs);
    const merged: number[] = [];
    const merge = (prNumber: number) => async () => { merged.push(prNumber); };
    assert.equal(await mergeWhenUpToDate(target(5), settings, merge(5), deps(github)), 'updated');
    // PR 10's last green check arrives while PR 5 holds the turn: it waits and gets no further event.
    assert.equal(await mergeWhenUpToDate(target(10), settings, merge(10), deps(github)), 'waiting');
    assert.equal(decisions.at(-1)?.reason, 'waiting_branch_update_serialized');
    const retries = await deferred();
    assert.deepEqual(retries.map(r => [r.repository, r.prNumber]), [['Org/Repo', 5], ['Org/Repo', 10]]);

    // PR 5 merges (outside this PR's evaluation) and leaves the turn.
    prs[5].behindBy = 0;
    clock += 60_000;
    assert.equal(await mergeWhenUpToDate(target(5, 'updated-5'), settings, merge(5), deps(github)), 'up_to_date');
    github.octokit.request = (original => async (route: string, params: Record<string, unknown> = {}) =>
        route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}' && params.pull_number === 5 ? { data: { state: 'closed' } } : original(route, params))(github.octokit.request);

    // The sweep's retry of PR 10 is the guarded merge path again: PR 10 is updated now, then merges once current.
    clock += 60_000;
    const pr10 = (await deferred()).find(r => r.prNumber === 10)!;
    assert.equal(await mergeWhenUpToDate(target(10), settings, merge(10), deps(github)), 'updated');
    await settleDeferredUpToDateCandidate(pr10, { redis });
    assert.ok((await deferred()).some(r => r.prNumber === 10), 'deferred again by the retry, so it stays for the next sweep');
    prs[10].behindBy = 0;
    clock += 60_000;
    const again = (await deferred()).find(r => r.prNumber === 10)!;
    assert.equal(await mergeWhenUpToDate(target(10, 'updated-10'), settings, merge(10), deps(github)), 'up_to_date');
    await settleDeferredUpToDateCandidate(again, { redis });
    assert.deepEqual(merged, [5, 10]);
    assert.equal((await deferred()).some(r => r.prNumber === 10), false, 'settled once a retry did not defer it again');
});

test('a candidate that found the merge ownership taken is recorded for retry', async () => {
    const github = fakeGitHub({ 8: { behindBy: 0 } });
    redis.values.set('auto-merge:up-to-date:merging:org/repo', '7:other');
    assert.equal(await mergeWhenUpToDate(target(8), settings, async () => { throw new Error('must not merge'); }, deps(github)), 'waiting');
    assert.deepEqual((await deferred()).map(r => r.prNumber), [8]);
});

test('a conflicting update is not retried by the sweep; stale retry entries age out', async () => {
    const github = fakeGitHub({ 7: { behindBy: 1, updateError: { status: 422, message: 'merge conflict between base and head' } }, 8: { behindBy: 1 } });
    assert.equal(await ensureUpToDateBeforeMerge(target(7), settings, deps(github)), 'waiting');
    assert.deepEqual(await deferred(), []);
    assert.equal(await ensureUpToDateBeforeMerge(target(8), settings, deps(github)), 'updated');
    assert.deepEqual((await deferred()).map(r => r.prNumber), [8]);
    clock += DEFERRED_RETRY_MAX_AGE_MS + 1;
    assert.deepEqual(await deferred(), []);
});

// ---- F6: a holder that lost its merge ownership does not merge ----

test('an attempt whose ownership expired after the comparison does not merge; it compares again on the retry', async () => {
    redis = fakeRedis({ expiring: true });
    const prs: Record<number, FakePR> = { 7: { behindBy: 0 }, 8: { behindBy: 0 } };
    const github = fakeGitHub(prs);
    const merged: number[] = [];
    let resumeA!: () => void;
    const suspendedA = new Promise<void>(resolve => { resumeA = resolve; });
    const advanceBase = (prNumber: number) => { for (const other of Object.keys(prs)) if (Number(other) !== prNumber) prs[Number(other)].behindBy = 1; };

    // PR 7 compares against base X, then is suspended (e.g. resolving the merge method) beyond the ownership TTL.
    const first = mergeWhenUpToDate(target(7), settings, async stillOwned => {
        await suspendedA;
        if (!await stillOwned()) return;
        merged.push(7);
        advanceBase(7);
    }, deps(github, { ownershipRenewIntervalMs: 60 * 60_000 }));
    await new Promise(resolve => setImmediate(resolve));
    clock += MERGE_OWNERSHIP_TTL_SECONDS * 1000 + 1;

    // PR 8 takes the expired ownership, compares against X and merges, advancing the base.
    assert.equal(await mergeWhenUpToDate(target(8), settings, async stillOwned => {
        assert.equal(await stillOwned(), true);
        merged.push(8);
        advanceBase(8);
    }, deps(github)), 'up_to_date');

    resumeA();
    assert.equal(await first, 'waiting', 'PR 7 lost the ownership and does not merge on its stale comparison');
    assert.deepEqual(merged, [8]);
    assert.match(decisions.at(-1)?.detail ?? '', /ownership expired/);
    assert.ok((await deferred()).some(r => r.prNumber === 7), 'PR 7 is retried');

    // The retry reacquires the ownership, compares again against the new base, and updates instead of merging.
    assert.equal(await mergeWhenUpToDate(target(7), settings, async () => { merged.push(7); }, deps(github)), 'updated');
    assert.deepEqual(merged, [8]);
    assert.deepEqual(github.updates, [{ pull_number: 7, expected_head_sha: 'head-7' }]);
});

test('a live holder renews its ownership with its token while it works', async () => {
    redis = fakeRedis({ expiring: true });
    const github = fakeGitHub({ 7: { behindBy: 0 }, 8: { behindBy: 0 } });
    const ownership = 'auto-merge:up-to-date:merging:org/repo';
    let release!: () => void;
    const working = new Promise<void>(resolve => { release = resolve; });
    let ownedAtMerge: boolean | undefined;
    const first = mergeWhenUpToDate(target(7), settings, async stillOwned => {
        await working;
        ownedAtMerge = await stillOwned();
    }, deps(github, { ownershipRenewIntervalMs: 5 }));
    await new Promise(resolve => setImmediate(resolve));
    // Most of the TTL passes; the renewal timer extends it from the current clock.
    clock += (MERGE_OWNERSHIP_TTL_SECONDS - 1) * 1000;
    await new Promise(resolve => setTimeout(resolve, 30));
    clock += 2 * 1000;
    assert.match(await redis.get(ownership) ?? '', /^7:/, 'still owned past the original expiry');
    assert.equal(await mergeWhenUpToDate(target(8), settings, async () => { throw new Error('must not merge'); }, deps(github)), 'waiting');
    release();
    assert.equal(await first, 'up_to_date');
    assert.equal(ownedAtMerge, true);
    assert.equal(await redis.get(ownership), null, 'released with its token');
});

test('actual bound updater proof carries a later manual recovery into eligibility and readiness', async () => {
    const f = boundFixture();
    const original = 'old-bound', manual = 'head-7', updated = 'updated-7', base = 'base-sha', tree = 'trial-tree';
    const completedAt = '2026-12-07T06:00:00Z';
    const scores = [
        { task_id: 'prior-bound', head_sha: original, score: 9, goal: 8, goal_reached: true, source: 'ultrafix', blocker_count: 0 },
        { task_id: 'later-manual', head_sha: manual, score: 9, goal: 8, goal_reached: null, source: 'review', blocker_count: 0, created_at: '2026-12-07T06:01:00Z' },
    ];
    const octokit = {
        async request(route: string, params: Record<string, unknown> = {}) {
            if (route === 'GET /repos/{owner}/{repo}/commits/{ref}') {
                if (params.ref === manual) return { data: { sha: manual, committer: { login: 'user' }, parents: [{ sha: original }] } };
                assert.equal(params.ref, updated);
                return { data: { sha: updated, committer: { login: 'web-flow' }, parents: [{ sha: manual }, { sha: base }],
                    commit: { verification: { verified: true }, tree: { sha: tree } } } };
            }
            if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') return { data: {
                number: 7, node_id: 'PR_7', state: 'open', draft: false, body: '', changed_files: 1,
                labels: [{ name: 'auto-merge' }], mergeable: true, mergeable_state: 'clean',
                head: { sha: updated, ref: 'feature' }, base: { ref: 'main', sha: base, repo: { name: 'Repo', owner: { login: 'Org' } } },
            } };
            if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews') return { data: [{ state: 'APPROVED', user: { login: 'maintainer' } }] };
            if (route === 'GET /repos/{owner}/{repo}/commits/{ref}/check-runs') return { data: { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] } };
            if (route === 'GET /repos/{owner}/{repo}/commits/{ref}/status') return { data: { state: 'success', total_count: 0, statuses: [] } };
            if (route === 'GET /repos/{owner}/{repo}/contents/{path}') throw Object.assign(new Error('not found'), { status: 404 });
            if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}/files') return { data: Number(params.page) === 1 ? [{ filename: 'src/app.ts' }] : [] };
            throw new Error(`unexpected fixture route ${route}`);
        },
        async graphql<T>(): Promise<T> { return { repository: { pullRequest: { reviewDecision: 'APPROVED' } } } as T; },
    };
    const lookupDispatch = async (_repo: string, _pr: number, parent: string) => [...f.witnesses.values()].some(row => row.parent === parent);
    const lookupExactDispatch = async (attempt: DispatchAttempt) => {
        const witness = f.witnesses.get(attempt.attemptId);
        return witness?.repository === attempt.repository && witness.prNumber === attempt.prNumber && witness.parent === attempt.parent && witness.base === attempt.base;
    };
    const evaluate = (head: string) => evaluateAutoMergeEligibilityWithReason({
        owner: 'Org', repoName: 'Repo', prNumber: 7, log: log as never,
        prInfo: { hasLabel: true, isDraft: false, baseBranch: 'main', baseSha: base, headBranch: 'feature',
            headSha: head, mergeable: true, mergeableState: 'clean', ultrafixCompletionStatus: 'succeeded',
            ultrafixCompletedHeadSha: original, ultrafixCompletedAt: completedAt },
        readHeadReview: async () => {
            const evidence = await resolveReviewEvidenceHead({ github: octokit, redis: () => redis, lookupDispatch, lookupExactDispatch }, {
                repository: 'Org/Repo', prNumber: 7, head, base, completedHeadSha: original, manualRecoveryHeads: manualRecoveryHeads(scores, completedAt),
            }, scores);
            if (evidence.match === 'unavailable') throw new Error('provenance unavailable');
            return reviewVerdictForEvidence(scores, evidence, 8);
        },
    });
    const readiness = () => evaluatePullRequestReadiness('Org', 'Repo', 7, {
        octokit, observations: redis, loadCleanBranchDispatch: lookupDispatch, loadExactCleanBranchDispatch: lookupExactDispatch,
        loadReviewScores: async () => scores, loadNonBlockingChecks: async () => [],
        loadUltrafixState: async () => ({ active: false, completionStatus: 'succeeded', completedHeadSha: original, completedAt }),
        loadActiveWork: async () => ({ activeTasks: [], queuedJobs: [] }), loadRatingGoal: async () => 8, now: () => clock,
    });
    assert.equal((await evaluate(manual)).eligibility, 'eligible');
    assert.equal(await mergeWhenUpToDate(boundTarget(), settings, async () => assert.fail('the behind head must not merge'), f.dependencies), 'updated');
    assert.equal(f.github.updates.length, 1);
    assert.deepEqual(await evaluate(updated), { eligibility: 'eligible', reason: 'pr_label' });
    const ready = await readiness();
    assert.equal(ready.verdict, 'ready');
    assert.equal(ready.review?.reviewedHead, manual);
    assert.equal(ready.review?.matchesCurrentHead, true);
    // A witness for the same parent/base but a different attempt is not the exact receipt.
    const [id, witness] = [...f.witnesses][0];
    f.witnesses.delete(id); f.witnesses.set('another-attempt', witness);
    assert.deepEqual(await evaluate(updated), { eligibility: 'transient', reason: 'review_unavailable' });
    assert.equal((await readiness()).autoMerge.eligible, 'transient');
});

test('early update keeps the existing turn through updated-head CI, including a concurrent base move', async () => {
    const github = fakeGitHub({ 7: { behindBy: 1 }, 9: { behindBy: 2 } });
    const t = target(7);
    assert.equal(await updateBranchBeforeCi(t, settings, deps(github)), 'updated');
    assert.equal(await updateBranchBeforeCi(t, settings, deps(github)), 'waiting');
    // The branch changed while the first PUT was being recorded. Under the
    // serializer, a new head carrying an earlier update marker must wait too.
    assert.equal(await updateBranchBeforeCi(target(7, 'head-7-updated'), settings, deps(github)), 'waiting');
    const current = fakeGitHub({ 7: { behindBy: 0 } });
    assert.equal(await updateBranchBeforeCi(target(7, 'head-7-updated'), settings, deps(current)), 'waiting');
    assert.equal(await redis.get(autoMergeUpdateTurnKey(t.owner, t.repo)), '7');
    assert.equal(await updateBranchBeforeCi(target(9), settings, deps(github)), 'waiting');
    assert.deepEqual(github.updates.map(u => u.pull_number), [7]);
    assert.equal(await noteCiWaitAfterBranchUpdate(target(7, 'head-7-updated'), deps(github, { checksFailed: async () => true })), true);
    assert.equal(await updateBranchBeforeCi(target(9), settings, deps(github)), 'updated');
    assert.deepEqual(github.updates.map(u => u.pull_number), [7, 9]);
});

test('early update cannot mutate a branch or claim the turn after losing repository ownership during compare', async () => {
    const github = fakeGitHub({ 7: { behindBy: 1 } });
    const t = target(7), key = autoMergeRepositoryOwnershipKey(t.owner, t.repo);
    const original = github.octokit.request;
    github.octokit.request = async (route, args) => {
        const result = await original(route, args);
        if (route.includes('/compare/')) redis.values.set(key, '9:replacement-owner');
        return result;
    };
    assert.equal(await updateBranchBeforeCi(t, settings, deps(github)), 'waiting');
    assert.equal(github.updates.length, 0);
    assert.equal(await redis.get(key), '9:replacement-owner');
    assert.equal(await redis.get(autoMergeUpdateTurnKey(t.owner, t.repo)), null);
});

test('early update rechecks the turn right before the PUT, after asynchronously confirming admission', async () => {
    const github = fakeGitHub({ 7: { behindBy: 1 } });
    const t = target(7), turn = autoMergeUpdateTurnKey(t.owner, t.repo);
    assert.equal(await updateBranchBeforeCi({ ...t, confirmPollAdmission: async () => { redis.values.set(turn, '9'); return true; } }, settings, deps(github)), 'waiting');
    assert.equal(github.updates.length, 0);
    assert.equal(await redis.get(turn), '9');
});


test('an unreadable prior branch update marker cannot admit a redundant early update', async () => {
    const github = fakeGitHub({ 7: { behindBy: 1 } });
    redis.values.set('auto-merge:up-to-date:marker:org/repo#7', 'not-json');
    assert.equal(await noteCiWaitAfterBranchUpdate(target(7), deps(github)), true);
    await assert.rejects(updateBranchBeforeCi(target(7), settings, deps(github)), /Invalid branch update marker/);
    assert.equal(github.updates.length, 0);
    assert.equal(await redis.get(autoMergeUpdateTurnKey('Org', 'Repo')), null);
});


test('a stale failed-CI observer cannot delete a newer marker or its renewed turn', async () => {
    const github = fakeGitHub({ 7: { behindBy: 1 }, 9: { behindBy: 2 } });
    const pr = target(7);
    const turn = autoMergeUpdateTurnKey(pr.owner, pr.repo);
    const marker = 'auto-merge:up-to-date:marker:org/repo#7';
    await updateBranchBeforeCi(pr, settings, deps(github));
    const oldMarker = await redis.get(marker);
    let releaseFailure!: (failed: boolean) => void, observed!: () => void;
    const observedOld = new Promise<void>(resolve => { observed = resolve; });
    const heldFailure = new Promise<boolean>(resolve => { releaseFailure = resolve; });
    const stale = noteCiWaitAfterBranchUpdate(target(7, 'head-7-updated'), deps(github, { checksFailed: () => { observed(); return heldFailure; } }));
    await observedOld;
    clock += 1000;
    // The branch receives a newer update while the old CI lookup is held.
    assert.equal(await mergeWhenUpToDate(target(7, 'head-7-newer'), settings, async () => {}, deps(github)), 'updated');
    const newMarker = await redis.get(marker);
    assert.notEqual(newMarker, oldMarker);
    releaseFailure(true);
    assert.equal(await stale, true);
    assert.equal(await redis.get(marker), newMarker);
    assert.equal(await redis.get(turn), '7');
    assert.equal(decisions.some(d => d.detail === 'blocking checks failed on the updated head'), false, 'no stale failure journal');
    assert.equal(await updateBranchBeforeCi(target(9), settings, deps(github)), 'waiting');
});

test('failed updated-head CI cannot release the turn while a newer comparison/update owns the repository lease', async () => {
    const github = fakeGitHub({ 7: { behindBy: 1 } });
    const pr = target(7), turn = autoMergeUpdateTurnKey(pr.owner, pr.repo), lease = autoMergeRepositoryOwnershipKey(pr.owner, pr.repo);
    const marker = 'auto-merge:up-to-date:marker:org/repo#7';
    await updateBranchBeforeCi(pr, settings, deps(github));
    const oldMarker = await redis.get(marker);
    redis.values.set(lease, '7:live-update');
    const failed = deps(github, { checksFailed: async () => true });
    assert.equal(await noteCiWaitAfterBranchUpdate(target(7, 'head-7-updated'), failed), true);
    assert.equal(await redis.get(marker), oldMarker);
    assert.equal(await redis.get(turn), '7');
    redis.values.delete(lease);
    // Failure is no longer on the current head: no cleanup, even with no owner.
    assert.equal(await noteCiWaitAfterBranchUpdate(target(7, 'head-7-updated'), { ...failed, confirmCurrentHead: async () => false }), true);
    assert.equal(await redis.get(marker), oldMarker);
    assert.equal(await redis.get(turn), '7');
    // Confirmed current failed head, unchanged marker and no serializer owner.
    assert.equal(await noteCiWaitAfterBranchUpdate(target(7, 'head-7-updated'), failed), true);
    assert.equal(await redis.get(marker), null);
    assert.equal(await redis.get(turn), null);
});


for (const mode of ['early', 'green'] as const) {
    test(`accepted ${mode} update survives a lost acknowledgement and restart without updating the new pending head`, async () => {
        const github = fakeGitHub({ 7: { behindBy: 1 }, 9: { behindBy: 2 } });
        const pr = target(7), marker = 'auto-merge:up-to-date:marker:org/repo#7';
        const turn = autoMergeUpdateTurnKey(pr.owner, pr.repo);
        const original = github.octokit.request;
        let accepted = 0;
        github.octokit.request = async (route, args) => {
            if (route.includes('/update-branch')) {
                const raw = await redis.get(marker);
                assert.ok(raw, 'intent persisted before the accepted PUT');
                assert.equal(JSON.parse(raw).fromHead, pr.headSha);
                assert.equal(JSON.parse(raw).baseSha, 'base-sha');
                assert.match(JSON.parse(raw).requestId, /^7:/);
                assert.equal(JSON.parse((await redis.get('auto-merge:up-to-date:updates:org/repo#7'))!).length, 1);
                assert.deepEqual((await loadDeferredUpToDateCandidates(deps(github))).map(c => [c.repository, c.prNumber]), [['Org/Repo', 7]], 'retry obligation exists before PUT');
                accepted++;
                throw new Error('synthetic acknowledgement lost after acceptance');
            }
            return original(route, args);
        };
        const enabled = { ...settings, updateBeforeCi: true as const };
        const result = mode === 'early' ? await updateBranchBeforeCi(pr, enabled, deps(github))
            : await mergeWhenUpToDate(pr, enabled, async () => { assert.fail('behind head must not merge'); }, deps(github));
        assert.equal(result, 'waiting');
        const receipt = await redis.get(marker);
        assert.ok(receipt); assert.equal(await redis.get(turn), '7');
        // New evaluator starts with only persisted Redis state; GitHub now has
        // H1, which remains behind a moved base while its own CI is pending.
        assert.equal(await updateBranchBeforeCi(target(7, 'head-7-updated'), enabled, deps(github)), 'waiting');
        assert.equal(await updateBranchBeforeCi(target(9), enabled, deps(github)), 'waiting');
        assert.equal(accepted, 1); assert.equal(await redis.get(marker), receipt);
    });
}

test('a crash after the accepted response but before journaling retains the pre-PUT marker and budget', async () => {
    const github = fakeGitHub({ 7: { behindBy: 1 } });
    const pr = target(7), marker = 'auto-merge:up-to-date:marker:org/repo#7';
    await assert.rejects(updateBranchBeforeCi(pr, settings, deps(github, { recordDecision: async () => { throw new Error('synthetic crash after acceptance'); } })), /synthetic crash/);
    assert.equal(github.updates.length, 1); assert.ok(await redis.get(marker));
    assert.deepEqual((await loadDeferredUpToDateCandidates(deps(github))).map(c => [c.repository, c.prNumber]), [['Org/Repo', 7]], 'crash retains the sweep obligation');
    assert.equal(await updateBranchBeforeCi(target(7, 'head-7-updated'), settings, deps(github)), 'waiting');
    assert.equal(github.updates.length, 1);
});

test('definite rejection clears only its matching pending intent and keeps existing 422 handling', async () => {
    const github = fakeGitHub({ 7: { behindBy: 1, updateError: { status: 422, message: 'expected head sha does not match' } } });
    const marker = 'auto-merge:up-to-date:marker:org/repo#7';
    const original = github.octokit.request;
    github.octokit.request = async (route, args) => {
        if (route.includes('/update-branch')) assert.ok(await redis.get(marker));
        return original(route, args);
    };
    assert.equal(await updateBranchBeforeCi(target(7), settings, deps(github)), 'waiting');
    assert.equal(await redis.get(marker), null);
    assert.equal(await redis.get(autoMergeUpdateTurnKey('Org', 'Repo')), null);
    assert.equal(JSON.parse((await redis.get('auto-merge:up-to-date:updates:org/repo#7'))!).length, 1);
});

test('a rejected retry cannot erase a previous possibly accepted update receipt', async () => {
    const github = fakeGitHub({ 7: { behindBy: 1 } });
    const pr = target(7), marker = 'auto-merge:up-to-date:marker:org/repo#7';
    let submissions = 0;
    const original = github.octokit.request;
    github.octokit.request = async (route, args) => {
        if (route.includes('/update-branch')) {
            submissions++;
            if (submissions === 1) throw new Error('connection lost');
            throw Object.assign(new Error('expected head sha mismatch'), { status: 422 });
        }
        return original(route, args);
    };
    await updateBranchBeforeCi(pr, settings, deps(github));
    const previous = await redis.get(marker); assert.ok(previous);
    clock += BRANCH_UPDATE_PENDING_MS + 1;
    await updateBranchBeforeCi(pr, settings, deps(github));
    assert.equal(submissions, 2);
    assert.equal(await redis.get(marker), previous, 'restore prior ambiguous acceptance, not the rejected retry');
    assert.equal(await redis.get(autoMergeUpdateTurnKey('Org', 'Repo')), '7');
    assert.equal(await updateBranchBeforeCi(target(7, 'head-7-updated'), settings, deps(github)), 'waiting');
    assert.equal(submissions, 2);
});


test('poll-only durable update survives a crash without enrolling the unconditional sweep', async () => {
    const github = fakeGitHub({ 7: { behindBy: 1 } });
    const pr = { ...target(7), retryViaPolling: true };
    await assert.rejects(updateBranchBeforeCi(pr, settings, deps(github, { recordDecision: async () => { throw new Error('synthetic crash after acceptance'); } })), /synthetic crash/);
    assert.equal(github.updates.length, 1);
    assert.ok(await redis.get('auto-merge:up-to-date:marker:org/repo#7'));
    assert.deepEqual(await loadDeferredUpToDateCandidates(deps(github)), []);
    assert.equal(await updateBranchBeforeCi({ ...pr, headSha: 'head-7-updated' }, settings, deps(github)), 'waiting');
    assert.equal(github.updates.length, 1);
    assert.deepEqual(await loadDeferredUpToDateCandidates(deps(github)), []);
});
