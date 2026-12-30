import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import knex from 'knex';
import { createUltrafixRedis } from './fixtures/ultrafixRedisDouble.js';

/**
 * Issue #4105 (PR #4103): a manual `/review` or `/fix` raised the automatic
 * work epoch, which hid the failed result of a finished Ultrafix loop, and
 * nothing looked at the review of the current head, so auto-merge merged a PR
 * whose latest review scored 6/10 with an open blocker.
 *
 * These tests run the real epoch invalidation (the Lua script a manual command
 * runs), the real Ultrafix state read and PR read, the real eligibility
 * evaluation and the real review score lookup on SQLite.
 */
const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
const log = { info() {}, warn() {}, error() {}, debug() {}, withCorrelation: () => log };

const OWNER = 'integry';
const REPO = 'propr';
const PR = 4103;
const LINKED_ISSUE = 4071;
const HEAD = 'head-after-loop';
const NEW_HEAD = 'head-after-fix';
const GOAL = 8;

const github = { head: HEAD, prLabels: [] as string[], issueLabels: ['auto-merge'] };
const octokit = {
    async request(route: string, params: Record<string, unknown> = {}) {
        if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') {
            return { data: {
                state: 'open', draft: false, title: 'Fix', body: `Fixes #${LINKED_ISSUE}`, labels: github.prLabels.map(name => ({ name })),
                base: { ref: 'main' }, head: { ref: '4071-feature', sha: github.head, label: 'integry:4071-feature' },
                mergeable: true, mergeable_state: 'clean',
            } };
        }
        if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}' && params.issue_number === LINKED_ISSUE) {
            return { data: { labels: github.issueLabels.map(name => ({ name })) } };
        }
        throw new Error(`unexpected GitHub read ${route}`);
    },
};

// One shared store behind every Redis client, interpreting the Ultrafix scripts as Redis would.
const redis = Object.assign(createUltrafixRedis(), {
    async mget(...keys: string[]) { return Promise.all(keys.map(key => redis.get(key))); },
    on() {},
    disconnect() {},
    async quit() { return 'OK'; },
});
await mock.module('ioredis', { namedExports: { Redis: function Redis() { return redis; } } });
await mock.module('../packages/core/src/utils/logger.js', { defaultExport: log });
await mock.module('../packages/core/src/db/connection.js', { namedExports: { db: database, closeConnection: async () => {} } });
const realGitHubAuth = await import('../packages/core/src/auth/githubAuth.js');
await mock.module('../packages/core/src/auth/githubAuth.js', {
    namedExports: { ...realGitHubAuth, getAuthenticatedOctokit: async () => octokit },
});
const realUltrafixSettings = await import('../packages/core/src/config/configManagerUltrafix.js');
await mock.module('../packages/core/src/config/configManagerUltrafix.js', {
    namedExports: { ...realUltrafixSettings, loadUltrafixRatingGoal: async () => GOAL },
});

const { getPRAutoMergeInfo, clearUltrafixLoopStateForLabelRemoval } = await import('../packages/core/src/webhook/checkRunHelpers.js');
const { evaluateAutoMergeEligibilityWithReason } = await import('../packages/core/src/webhook/autoMergeEvaluation.js');
const { invalidateUltrafixAutomaticWorkForComment } = await import('../src/jobs/ultrafixAutomaticWorkEpoch.js');

await database.schema.createTable('notification_pull_request_state', table => {
    table.string('repository'); table.integer('pr_number');
});
for (const migration of [
    '20261006000000_create_review_scores.js',
    '20261111000000_add_reasoning_level_columns.js',
    '20261112000000_add_review_score_blocker_categories.js',
    '20261204000000_add_review_score_epic_progress.js',
    '20261211010000_record_epic_review_coverage.js',
]) {
    await (await import(`../packages/core/src/db/migrations/${migration}`)).up(database);
}

after(async () => database.destroy());

let clock = Date.parse('2026-12-07T06:00:00.000Z');
const tick = () => new Date(clock += 60_000).toISOString();
let commentId = 1;

beforeEach(async () => {
    redis.store.clear();
    await database('review_scores').delete();
    github.head = HEAD;
    github.prLabels = [];
    github.issueLabels = ['auto-merge'];
});

/** The loop's own terminal state, as `completeLoop` saves it at its work epoch. */
async function loopEnded(completionStatus: 'succeeded' | 'failed', completedHeadSha?: string) {
    const workEpoch = Number(await redis.get(`ultrafix:automatic-work-epoch:${OWNER}:${REPO}:${PR}`) ?? 0);
    await redis.set(`ultrafix:state:${OWNER}:${REPO}:${PR}`, JSON.stringify({
        active: false, workEpoch, completionStatus, completionReason: 'cycles_exhausted', finalScore: 6, completedAt: tick(),
        ...(completedHeadSha && { completedHeadSha }),
    }));
}

/** A manual `/review` or `/fix`: `fenceManualCommand` runs exactly this invalidation. */
async function manualCommand(): Promise<number> {
    const takeover = await invalidateUltrafixAutomaticWorkForComment(redis as never, {
        owner: OWNER, repo: REPO, pr: PR, sourceCommentId: commentId++, sourceCommentRevision: 'created',
    });
    return takeover.workEpoch;
}

/** A stored review score, as `recordReviewScores` writes it. */
async function reviewed(input: { head: string; score: number; blockers?: number; source?: 'review' | 'ultrafix'; goalReached?: boolean | null }) {
    const ultrafix = input.source === 'ultrafix';
    await database('review_scores').insert({
        repository_id: `${OWNER}/${REPO}`, pr_number: PR, task_id: `review-${commentId++}`, score: input.score,
        blocker_count: input.blockers ?? 0, suggestion_count: 0, source: input.source ?? 'review',
        cycle_number: ultrafix ? 3 : null, goal: ultrafix ? GOAL : null, goal_reached: input.goalReached ?? null,
        head_sha: input.head, created_at: tick(),
    });
}

async function evaluate() {
    const prInfo = await getPRAutoMergeInfo(OWNER, REPO, PR);
    return evaluateAutoMergeEligibilityWithReason({ owner: OWNER, repoName: REPO, prNumber: PR, prInfo, log: log as never });
}

test('a provisional review-completion claim remains active/non-success to an independent merge decision', async () => {
    github.prLabels = ['auto-merge', 'ultrafix'];
    github.head = NEW_HEAD;
    await redis.set(`ultrafix:state:${OWNER}:${REPO}:${PR}`, JSON.stringify({
        // Even a malformed provisional terminal state is read as active.
        active: false, workEpoch: 0, completionStatus: 'succeeded',
        reviewCompletionClaim: { nonce: 'provisional', headSha: HEAD },
    }));
    const info = await getPRAutoMergeInfo(OWNER, REPO, PR);
    assert.equal(info.hasActiveUltrafixLoop, true);
    assert.equal(info.ultrafixCompletionStatus, null);
    assert.deepEqual(await evaluate(), { eligibility: 'transient', reason: 'ultrafix_active' });
});

test('a verified bound completion requires persisted exact-head passing evidence and survives label removal', async () => {
    github.prLabels = ['auto-merge', 'ultrafix'];
    await loopEnded('succeeded', HEAD);
    assert.deepEqual(await evaluate(), { eligibility: 'transient', reason: 'review_unavailable' });
    await reviewed({ head: HEAD, score: 9, source: 'ultrafix', goalReached: true });
    assert.deepEqual(await evaluate(), { eligibility: 'eligible', reason: 'pr_label' });
    assert.equal(await clearUltrafixLoopStateForLabelRemoval(OWNER, REPO, PR), 'kept_succeeded');
    github.prLabels = ['auto-merge'];
    github.head = NEW_HEAD;
    await manualCommand();
    assert.equal((await getPRAutoMergeInfo(OWNER, REPO, PR)).ultrafixCompletedHeadSha, HEAD);
    assert.deepEqual(await evaluate(), { eligibility: 'transient', reason: 'review_unavailable' });
    await reviewed({ head: NEW_HEAD, score: 9, source: 'ultrafix', goalReached: true });
    assert.deepEqual(await evaluate(), { eligibility: 'ineligible', reason: 'ultrafix_not_succeeded' });
    await reviewed({ head: NEW_HEAD, score: 9 });
    assert.deepEqual(await evaluate(), { eligibility: 'eligible', reason: 'pr_label' });
});

test('#4103: a failed loop stays failed after a manual /review raises the epoch, and the failing review keeps the PR ineligible', async () => {
    // Earlier work raised the epoch once; the loop ran and failed at epoch 1.
    assert.equal(await manualCommand(), 1);
    await reviewed({ head: HEAD, score: 6, blockers: 1, source: 'ultrafix', goalReached: false });
    await loopEnded('failed');
    assert.deepEqual(await evaluate(), { eligibility: 'ineligible', reason: 'ultrafix_failed' });

    // The user comments /review: the epoch moves on, and the review scores 6/10 with a blocker.
    assert.equal(await manualCommand(), 2);
    await reviewed({ head: HEAD, score: 6, blockers: 1 });

    const prInfo = await getPRAutoMergeInfo(OWNER, REPO, PR);
    assert.equal(prInfo.ultrafixCompletionStatus, 'failed', 'the failed result survives the epoch change');
    assert.deepEqual(await evaluate(), { eligibility: 'ineligible', reason: 'ultrafix_failed' });
});

test('a manual /fix after a failed loop keeps the PR ineligible until a review of the new head reaches the goal', async () => {
    await reviewed({ head: HEAD, score: 6, blockers: 1, source: 'ultrafix', goalReached: false });
    await loopEnded('failed');

    // /fix raises the epoch and pushes a new head that no review has seen yet.
    await manualCommand();
    github.head = NEW_HEAD;
    assert.deepEqual(await evaluate(), { eligibility: 'ineligible', reason: 'ultrafix_failed' });

    // A review of the new head below the goal: still blocked.
    await reviewed({ head: NEW_HEAD, score: 7 });
    assert.deepEqual(await evaluate(), { eligibility: 'ineligible', reason: 'ultrafix_failed' });

    // A complete review of the new head that reaches the goal with no blocker lifts it.
    await reviewed({ head: NEW_HEAD, score: 9 });
    assert.deepEqual(await evaluate(), { eligibility: 'eligible', reason: 'linked_issue_label' });
});

test('after a failed loop, a manual review of the current head at the goal with no blocker makes the PR eligible', async () => {
    await reviewed({ head: HEAD, score: 6, blockers: 1, source: 'ultrafix', goalReached: false });
    await loopEnded('failed');
    await manualCommand();
    await reviewed({ head: HEAD, score: 8 });
    assert.deepEqual(await evaluate(), { eligibility: 'eligible', reason: 'linked_issue_label' });
});

test('a review at the goal that carries a blocker does not lift a failed loop', async () => {
    await loopEnded('failed');
    await manualCommand();
    await reviewed({ head: HEAD, score: 9, blockers: 1 });
    assert.deepEqual(await evaluate(), { eligibility: 'ineligible', reason: 'ultrafix_failed' });
});

test('a review recorded before the loop failed does not lift the failure', async () => {
    await reviewed({ head: HEAD, score: 9 });
    await loopEnded('failed');
    assert.deepEqual(await evaluate(), { eligibility: 'ineligible', reason: 'ultrafix_failed' });
});

test('a later successful loop replaces the failed result', async () => {
    await loopEnded('failed');
    await manualCommand();
    await reviewed({ head: HEAD, score: 9, source: 'ultrafix', goalReached: true });
    await loopEnded('succeeded');
    assert.deepEqual(await evaluate(), { eligibility: 'eligible', reason: 'linked_issue_label' });
});

test('a PR that never ran Ultrafix is ineligible with review_failed when the review of its head fails', async () => {
    await reviewed({ head: HEAD, score: 6, blockers: 1 });
    assert.deepEqual(await evaluate(), { eligibility: 'ineligible', reason: 'review_failed' });

    // The same rule with the label on the PR itself, and for a score below the goal with no blocker.
    github.prLabels = ['auto-merge'];
    await reviewed({ head: HEAD, score: 7 });
    assert.deepEqual(await evaluate(), { eligibility: 'ineligible', reason: 'review_failed' });

    // A partial review never reaches the goal (stored with goal_reached false).
    await reviewed({ head: HEAD, score: 9, goalReached: false });
    assert.deepEqual(await evaluate(), { eligibility: 'ineligible', reason: 'review_failed' });
});

test('every reviewer of the newest round counts: one clean score never covers a blocked one', async () => {
    const taskId = 'review-multi';
    for (const [score, blockers] of [[5, 2], [9, 0]]) {
        await database('review_scores').insert({
            repository_id: `${OWNER}/${REPO}`, pr_number: PR, task_id: taskId, score, blocker_count: blockers, suggestion_count: 0,
            source: 'review', head_sha: HEAD, created_at: tick(),
        });
    }
    assert.deepEqual(await evaluate(), { eligibility: 'ineligible', reason: 'review_failed' });
});

test('a failing review of an older head does not block after a push', async () => {
    await reviewed({ head: HEAD, score: 4, blockers: 3 });
    github.head = NEW_HEAD;
    assert.deepEqual(await evaluate(), { eligibility: 'eligible', reason: 'linked_issue_label' });

    // Rule 1 still applies when a loop failed.
    await loopEnded('failed');
    assert.deepEqual(await evaluate(), { eligibility: 'ineligible', reason: 'ultrafix_failed' });
});

test('a PR with no ProPR review behaves as before', async () => {
    assert.deepEqual(await evaluate(), { eligibility: 'eligible', reason: 'linked_issue_label' });
    github.issueLabels = [];
    assert.deepEqual(await evaluate(), { eligibility: 'ineligible', reason: 'no_auto_merge_label' });
});

test('a passing review of the current head keeps the PR eligible, and a PR without auto-merge stays no_auto_merge_label', async () => {
    await reviewed({ head: HEAD, score: 9 });
    assert.deepEqual(await evaluate(), { eligibility: 'eligible', reason: 'linked_issue_label' });
    github.issueLabels = [];
    await reviewed({ head: HEAD, score: 3, blockers: 2 });
    assert.deepEqual(await evaluate(), { eligibility: 'ineligible', reason: 'no_auto_merge_label' });
});

test('an active loop keeps ultrafix_active whatever the review of the head says', async () => {
    await reviewed({ head: HEAD, score: 6, blockers: 1 });
    await redis.set(`ultrafix:state:${OWNER}:${REPO}:${PR}`, JSON.stringify({ active: true, workEpoch: 0, completionStatus: null }));
    assert.deepEqual(await evaluate(), { eligibility: 'transient', reason: 'ultrafix_active' });
});

test('an epic PR with a complete plan is refused by a failing review of its head', async () => {
    const prInfo = { ...await getPRAutoMergeInfo(OWNER, REPO, PR), hasLabel: true, headBranch: '100-epic-review-plan-abc' };
    await reviewed({ head: HEAD, score: 6, blockers: 1 });
    const result = await evaluateAutoMergeEligibilityWithReason({
        owner: OWNER, repoName: REPO, prNumber: PR, prInfo, log: log as never, readEpicCompletion: async () => 'complete',
    });
    assert.deepEqual(result, { eligibility: 'ineligible', reason: 'review_failed' });
});

test('a review of the head that cannot be read keeps a labelled PR from merging (transient review_unavailable)', async () => {
    // A failing review of the current head is stored, but the lookup throws: its verdict is unknown.
    await reviewed({ head: HEAD, score: 6, blockers: 1 });
    const prInfo = await getPRAutoMergeInfo(OWNER, REPO, PR);
    const unreadable = async () => { throw new Error('SQLITE_BUSY: database is locked'); };
    const evaluateWith = (info: typeof prInfo, readHeadReview = unreadable) => evaluateAutoMergeEligibilityWithReason({
        owner: OWNER, repoName: REPO, prNumber: PR, prInfo: info, log: log as never, readHeadReview,
    });
    assert.deepEqual(await evaluateWith(prInfo), { eligibility: 'transient', reason: 'review_unavailable' });
    assert.deepEqual(await evaluateWith({ ...prInfo, hasLabel: true }), { eligibility: 'transient', reason: 'review_unavailable' });
    // A PR without a known head cannot have its review read either.
    assert.deepEqual(await evaluateWith({ ...prInfo, headSha: undefined }, async () => null), { eligibility: 'transient', reason: 'review_unavailable' });
    // A labelled epic PR with a complete plan is held the same way.
    const epic = { ...prInfo, hasLabel: true, headBranch: '100-epic-review-plan-abc' };
    assert.deepEqual(await evaluateAutoMergeEligibilityWithReason({
        owner: OWNER, repoName: REPO, prNumber: PR, prInfo: epic, log: log as never, readEpicCompletion: async () => 'complete', readHeadReview: unreadable,
    }), { eligibility: 'transient', reason: 'review_unavailable' });
    // A failed loop stays failed when the review cannot be read.
    await loopEnded('failed');
    assert.deepEqual(await evaluateWith(await getPRAutoMergeInfo(OWNER, REPO, PR)), { eligibility: 'ineligible', reason: 'ultrafix_failed' });
    // A PR that never requested auto-merge keeps its reason: no review read is needed.
    redis.store.clear();
    github.issueLabels = [];
    assert.deepEqual(await evaluateWith(await getPRAutoMergeInfo(OWNER, REPO, PR)), { eligibility: 'ineligible', reason: 'no_auto_merge_label' });
});

test('auto-merge reports sub-PR coverage only for a passing stored round; it never waives a failed review', async () => {
    github.prLabels = ['auto-merge'];
    await reviewed({ head: HEAD, score: 9, source: 'ultrafix', goalReached: true });
    const row = database('review_scores').where({ head_sha: HEAD });
    await row.clone().update({ sub_pr_coverage: JSON.stringify({ covered: 1, reviews: [{ pr: 11 }], uncovered: [] }) });
    assert.deepEqual(await evaluate(), { eligibility: 'eligible', reason: 'pr_label', coverage: 'sub_pr_reviews' });
    await row.clone().update({ goal_reached: 0 });
    assert.deepEqual(await evaluate(), { eligibility: 'ineligible', reason: 'review_failed' });
});
