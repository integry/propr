import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { after, beforeEach, mock, test } from 'node:test';
import knex from 'knex';
import type { PullRequestEvent } from '@octokit/webhooks-types';

/**
 * A plan lands once: its epic PR merged (by anyone, any method, into any base branch), or, without
 * an epic, its last issue merged. Recorded as `task_drafts.landed_at`, one `plan` / `landed` journal
 * event, and one call of each landing subscriber.
 */
const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
const warnings: Array<{ fields: unknown; message: string }> = [];
const log = {
    info() {}, debug() {}, error() {}, fatal() {}, trace() {},
    warn(fields: unknown, message: string) { warnings.push({ fields, message }); },
    withCorrelation: () => log,
};
await mock.module('../src/db/connection.js', { namedExports: { db: database, closeConnection: async () => {} } });
await mock.module('../src/utils/logger.js', { defaultExport: log, namedExports: { generateCorrelationId: () => 'test' } });
await mock.module('../src/utils/eventPublisher.js', { namedExports: {
    getEventPublisher: () => ({ publishActivity: async () => true }),
} });

const { recordPlanLandingOnEpicClose } = await import('../src/webhook/planLandingHandler.js');
const { subscribePlanLanded, clearPlanLandedSubscribers } = await import('../src/services/taskPlanning/planLanding.js');
const { resetPlanLandingSweep, reconcilePlanLandings } = await import('../src/services/taskPlanning/planLandingSweep.js');
const { settleEpicMergeHandoff, recordPendingEpicMergeHandoff } = await import('../src/services/taskPlanning/epicMergeHandoff.js');
const { checkAndUpdateDraftStatus } = await import('../src/services/taskPlanning/draftStatus.js');
const { reconcileEpicExecutionQueues } = await import('../src/services/taskPlanning/epicExecutionQueue.js');

await database.migrate.latest({ directory: fileURLToPath(new URL('../src/db/migrations/', import.meta.url)) });
after(async () => database.destroy());

const REPOSITORY = 'acme/repo';
const EPIC_PLAN = '11111111-1111-4111-8111-111111111111';
const FLAT_PLAN = '22222222-2222-4222-8222-222222222222';
const EPIC_BRANCH = '101-epic-landing-plan-abc';
const EPIC_PR = 500;

let landings: Array<Record<string, unknown>> = [];
beforeEach(async () => {
    for (const table of ['repository_events', 'epic_execution_queues', 'plan_issues', 'task_drafts']) await database(table).delete();
    clearPlanLandedSubscribers();
    resetPlanLandingSweep();
    landings = [];
    warnings.length = 0;
    subscribePlanLanded(landing => { landings.push({ ...landing }); });
    await database('task_drafts').insert({
        draft_id: EPIC_PLAN, user_id: '1', repository: REPOSITORY, name: 'Epic plan', status: 'merged',
        context_config: JSON.stringify({ epicLabel: `base-${EPIC_BRANCH}`, epicPrNumber: EPIC_PR, baseBranch: 'release/2.0' }),
    });
    await database('task_drafts').insert({ draft_id: FLAT_PLAN, user_id: '1', repository: REPOSITORY, name: 'Flat plan', status: 'pr_created', context_config: JSON.stringify({}) });
    for (const [draftId, issue, status] of [[EPIC_PLAN, 101, 'merged'], [EPIC_PLAN, 102, 'merged'], [FLAT_PLAN, 201, 'merged'], [FLAT_PLAN, 202, 'under_review']] as const) {
        await database('plan_issues').insert({ draft_id: draftId, repository: REPOSITORY, issue_number: issue, status });
    }
});

function epicClosed({ merged = true, base = 'main', sha = 'merge-sha-1' }: { merged?: boolean; base?: string; sha?: string | null } = {}): PullRequestEvent {
    return {
        action: 'closed',
        number: EPIC_PR,
        pull_request: {
            number: EPIC_PR, merged, merge_commit_sha: merged ? sha : null, merged_at: merged ? '2026-12-06T12:00:00Z' : null,
            head: { ref: EPIC_BRANCH }, base: { ref: base }, user: { login: 'someone' }, merged_by: merged ? { login: 'a-person' } : null,
        },
        repository: { full_name: REPOSITORY, default_branch: 'main' },
    } as unknown as PullRequestEvent;
}

const landedEvents = async () => (await database('repository_events').where({ domain: 'plan', type: 'landed' }).orderBy('seq'))
    .map(row => ({ planId: row.plan_id, entityId: row.entity_id, prNumber: row.pr_number, payload: JSON.parse(row.payload) }));
const draft = (draftId: string) => database('task_drafts').where({ draft_id: draftId }).first('landed_at', 'landed_merge_sha');

test('an epic PR merged by a person lands its plan: landed_at, one event, one subscriber call', async () => {
    assert.deepEqual(await recordPlanLandingOnEpicClose(epicClosed(), log), [EPIC_PLAN]);
    const row = await draft(EPIC_PLAN);
    assert.equal(row.landed_at, '2026-12-06T12:00:00.000Z');
    assert.equal(row.landed_merge_sha, 'merge-sha-1');
    assert.deepEqual(await landedEvents(), [{
        planId: EPIC_PLAN, entityId: EPIC_PLAN, prNumber: EPIC_PR,
        payload: { baseBranch: 'main', epicPrNumber: EPIC_PR, mergeSha: 'merge-sha-1' },
    }]);
    assert.equal(landings.length, 1);
    assert.deepEqual(landings[0], {
        draftId: EPIC_PLAN, repository: REPOSITORY, baseBranch: 'main', epicPrNumber: EPIC_PR, mergeSha: 'merge-sha-1', landedAt: '2026-12-06T12:00:00.000Z',
    });
    // The plan without an epic is untouched.
    assert.equal((await draft(FLAT_PLAN)).landed_at, null);
});

test('the same webhook delivered twice records one landing', async () => {
    await recordPlanLandingOnEpicClose(epicClosed(), log);
    assert.deepEqual(await recordPlanLandingOnEpicClose(epicClosed({ sha: 'other-sha' }), log), []);
    assert.equal((await landedEvents()).length, 1);
    assert.equal(landings.length, 1);
    assert.equal((await draft(EPIC_PLAN)).landed_merge_sha, 'merge-sha-1');
});

test('an epic PR closed without merging records nothing', async () => {
    assert.deepEqual(await recordPlanLandingOnEpicClose(epicClosed({ merged: false }), log), []);
    assert.equal((await draft(EPIC_PLAN)).landed_at, null);
    assert.deepEqual(await landedEvents(), []);
    assert.equal(landings.length, 0);
});

test('an epic PR whose base is not the default branch lands its plan in that base', async () => {
    await recordPlanLandingOnEpicClose(epicClosed({ base: 'release/2.0' }), log);
    assert.deepEqual((await landedEvents()).map(event => event.payload.baseBranch), ['release/2.0']);
    assert.equal(landings[0]?.baseBranch, 'release/2.0');
});

test('a failing subscriber is logged and leaves the landing recorded', async () => {
    subscribePlanLanded(() => { throw new Error('subscriber broke'); });
    assert.deepEqual(await recordPlanLandingOnEpicClose(epicClosed(), log), [EPIC_PLAN]);
    assert.ok((await draft(EPIC_PLAN)).landed_at);
    assert.equal((await landedEvents()).length, 1);
    assert.equal(landings.length, 1);
    assert.ok(warnings.some(warning => /landing subscriber failed/.test(warning.message)));
});

function fakeRedis() {
    const store = new Map<string, string>();
    return {
        store,
        async get(key: string) { return store.get(key) ?? null; },
        async set(key: string, value: string) { store.set(key, value); return 'OK'; },
        async eval(_script: string, _keys: number, key: string, value: string) {
            if (store.get(key) === value) { store.delete(key); return 1; }
            return 0;
        },
        async hset() { return 1; }, async hget() { return null; }, async hdel() { return 1; }, async hgetall() { return {}; },
    };
}

test('an epic PR ProPR merged under epicOnComplete merge still records exactly one landing', async () => {
    await database('epic_execution_queues').insert({ draft_id: EPIC_PLAN, execution_id: 'exec-1', repository: REPOSITORY,
        issues: JSON.stringify([101, 102]), cursor: 2, status: 'completed', created_at: 1, updated_at: 1, finalized_at: Date.now() });
    const redis = fakeRedis();
    const plan = { draftId: EPIC_PLAN, name: 'Epic plan', userId: '1', executionId: 'exec-1', contextConfig: { epicOnComplete: 'merge' } };
    await recordPendingEpicMergeHandoff({ repository: REPOSITORY, prNumber: EPIC_PR, plan, outcome: 'goal_reached', score: 9, goal: 8, workEpoch: 1 } as never,
        { redis: redis as never });
    // The webhook handler order: the landing handler, then the handoff settlement.
    await recordPlanLandingOnEpicClose(epicClosed({ base: 'release/2.0' }), log);
    const settled = await settleEpicMergeHandoff({ repository: REPOSITORY, prNumber: EPIC_PR },
        { merged: true, landing: { baseBranch: 'release/2.0', mergeSha: 'merge-sha-1' } }, { redis: redis as never, database, log });
    assert.equal(settled?.result, 'merged');
    assert.equal((await landedEvents()).length, 1);
    assert.equal(landings.length, 1);
    // The handoff's own finalization event is still written alongside.
    assert.equal((await database('repository_events').where({ domain: 'epic_queue', type: 'finalized' })).length, 1);
});

test('a handoff that settles the merge first records the landing, and the webhook adds none', async () => {
    const redis = fakeRedis();
    const plan = { draftId: EPIC_PLAN, name: 'Epic plan', userId: '1', executionId: null, contextConfig: { epicOnComplete: 'merge' } };
    await recordPendingEpicMergeHandoff({ repository: REPOSITORY, prNumber: EPIC_PR, plan, outcome: 'goal_reached', score: 9, goal: 8, workEpoch: 1 } as never,
        { redis: redis as never });
    await settleEpicMergeHandoff({ repository: REPOSITORY, prNumber: EPIC_PR },
        { merged: true, landing: { baseBranch: 'main', mergeSha: 'merge-sha-1', mergedAt: '2026-12-06T12:00:00Z' } }, { redis: redis as never, database, log });
    await recordPlanLandingOnEpicClose(epicClosed(), log);
    assert.deepEqual((await landedEvents()).map(event => event.payload), [{ baseBranch: 'main', epicPrNumber: EPIC_PR, mergeSha: 'merge-sha-1' }]);
    assert.equal(landings.length, 1);
});

test('a plan without an epic lands when its last issue merges', async () => {
    await checkAndUpdateDraftStatus(FLAT_PLAN);
    assert.equal((await draft(FLAT_PLAN)).landed_at, null);
    await database('plan_issues').where({ draft_id: FLAT_PLAN, issue_number: 202 }).update({ status: 'merged' });
    await checkAndUpdateDraftStatus(FLAT_PLAN);
    const row = await draft(FLAT_PLAN);
    assert.ok(row.landed_at);
    assert.equal(row.landed_merge_sha, null);
    assert.deepEqual(await landedEvents(), [{ planId: FLAT_PLAN, entityId: FLAT_PLAN, prNumber: null, payload: { baseBranch: null, epicPrNumber: null, mergeSha: null } }]);
    assert.deepEqual(landings.map(landing => landing.draftId), [FLAT_PLAN]);
    // A status recheck records nothing more.
    await database('task_drafts').where({ draft_id: FLAT_PLAN }).update({ status: 'pr_created' });
    await checkAndUpdateDraftStatus(FLAT_PLAN);
    assert.equal((await landedEvents()).length, 1);
});

test('an epic plan whose issues all merged into the epic branch has not landed', async () => {
    await database('task_drafts').where({ draft_id: EPIC_PLAN }).update({ status: 'pr_created' });
    await checkAndUpdateDraftStatus(EPIC_PLAN);
    assert.equal((await database('task_drafts').where({ draft_id: EPIC_PLAN }).first('status')).status, 'merged');
    assert.equal((await draft(EPIC_PLAN)).landed_at, null);
    assert.deepEqual(await landedEvents(), []);
});

test('the recovery sweep records a landing whose webhook was never delivered', async () => {
    await database('epic_execution_queues').insert({ draft_id: EPIC_PLAN, execution_id: 'exec-1', repository: REPOSITORY,
        issues: JSON.stringify([101, 102]), cursor: 2, status: 'completed', created_at: 1, updated_at: 1, finalized_at: Date.now() });
    const lookups: Array<[string, number]> = [];
    let merged = false;
    const lookupPullRequest = async (repository: string, prNumber: number) => {
        lookups.push([repository, prNumber]);
        return { merged, mergeSha: merged ? 'swept-sha' : null, mergedAt: merged ? '2026-12-06T13:00:00Z' : null, baseBranch: 'release/2.0' };
    };
    // Still open: nothing recorded.
    await reconcileEpicExecutionQueues({ database, lookupPullRequest });
    assert.deepEqual(lookups, [[REPOSITORY, EPIC_PR]]);
    assert.equal((await draft(EPIC_PLAN)).landed_at, null);
    // Merged; the next check (after the per-plan recheck interval) records it.
    merged = true;
    resetPlanLandingSweep();
    await reconcileEpicExecutionQueues({ database, lookupPullRequest });
    const row = await draft(EPIC_PLAN);
    assert.equal(row.landed_at, '2026-12-06T13:00:00.000Z');
    assert.equal(row.landed_merge_sha, 'swept-sha');
    assert.deepEqual((await landedEvents()).map(event => event.payload), [{ baseBranch: 'release/2.0', epicPrNumber: EPIC_PR, mergeSha: 'swept-sha' }]);
    assert.equal(landings.length, 1);
    // A landed plan is no longer checked, and a late webhook records nothing more.
    resetPlanLandingSweep();
    await reconcileEpicExecutionQueues({ database, lookupPullRequest });
    assert.equal(lookups.length, 2);
    await recordPlanLandingOnEpicClose(epicClosed(), log);
    assert.equal((await landedEvents()).length, 1);
    assert.equal(landings.length, 1);
});

test('the sweep checks a plan at most once per recheck interval', async () => {
    await database('epic_execution_queues').insert({ draft_id: EPIC_PLAN, execution_id: 'exec-1', repository: REPOSITORY,
        issues: JSON.stringify([101, 102]), cursor: 2, status: 'completed', created_at: 1, updated_at: 1, finalized_at: Date.now() });
    let calls = 0;
    const lookupPullRequest = async () => { calls++; return { merged: false, mergeSha: null, mergedAt: null, baseBranch: 'main' }; };
    await reconcileEpicExecutionQueues({ database, lookupPullRequest });
    await reconcileEpicExecutionQueues({ database, lookupPullRequest });
    assert.equal(calls, 1);
});

test('a failed journal append leaves the landing unrecorded, and a retry records it with exactly one event', async () => {
    let calledDuringFailure = 0;
    subscribePlanLanded(() => { calledDuringFailure++; });
    await database.raw(`CREATE TRIGGER fail_plan_landed BEFORE INSERT ON repository_events
        WHEN NEW.domain = 'plan' AND NEW.type = 'landed' BEGIN SELECT RAISE(ABORT, 'journal unavailable'); END`);
    try {
        assert.deepEqual(await recordPlanLandingOnEpicClose(epicClosed(), log), []);
    } finally {
        await database.raw('DROP TRIGGER fail_plan_landed');
    }
    // The update rolled back with the failed append: the plan is still unlanded, no subscriber ran.
    assert.equal((await draft(EPIC_PLAN)).landed_at, null);
    assert.deepEqual(await landedEvents(), []);
    assert.equal(landings.length, 0);
    assert.equal(calledDuringFailure, 0);
    // A redelivered webhook now records both.
    assert.deepEqual(await recordPlanLandingOnEpicClose(epicClosed(), log), [EPIC_PLAN]);
    assert.equal((await draft(EPIC_PLAN)).landed_at, '2026-12-06T12:00:00.000Z');
    assert.equal((await landedEvents()).length, 1);
    assert.equal(landings.length, 1);
});

test('a failed journal append leaves the plan for the recovery sweep, which records one event', async () => {
    await database('epic_execution_queues').insert({ draft_id: EPIC_PLAN, execution_id: 'exec-1', repository: REPOSITORY,
        issues: JSON.stringify([101, 102]), cursor: 2, status: 'completed', created_at: 1, updated_at: 1, finalized_at: Date.now() });
    await database.raw(`CREATE TRIGGER fail_plan_landed BEFORE INSERT ON repository_events
        WHEN NEW.domain = 'plan' AND NEW.type = 'landed' BEGIN SELECT RAISE(ABORT, 'journal unavailable'); END`);
    try {
        await recordPlanLandingOnEpicClose(epicClosed(), log);
    } finally {
        await database.raw('DROP TRIGGER fail_plan_landed');
    }
    const lookupPullRequest = async () => ({ merged: true, mergeSha: 'merge-sha-1', mergedAt: '2026-12-06T12:00:00Z', baseBranch: 'main' });
    assert.deepEqual(await reconcilePlanLandings({ database, log, lookupPullRequest }), { checked: 1, landed: 1 });
    assert.equal((await landedEvents()).length, 1);
    assert.equal(landings.length, 1);
});

test('the sweep reaches an older merged plan behind more open plans than one batch or one page holds', async () => {
    const start = Date.now();
    const plans: string[] = [];
    // 250 newer plans whose epic PRs stay open (more than the 200-row page), then one older merged plan.
    for (let index = 0; index <= 250; index++) {
        const draftId = `plan-${String(index).padStart(4, '0')}`;
        plans.push(draftId);
        await database('task_drafts').insert({ draft_id: draftId, user_id: '1', repository: REPOSITORY, name: draftId, status: 'merged',
            context_config: JSON.stringify({ epicLabel: `base-epic-${index}`, epicPrNumber: 1000 + index }) });
        await database('epic_execution_queues').insert({ draft_id: draftId, execution_id: `exec-${index}`, repository: REPOSITORY,
            issues: '[]', cursor: 0, status: 'completed', created_at: 1, updated_at: 1, finalized_at: start - index * 1000 });
    }
    const mergedPr = 1250;
    const looked = new Map<number, number>();
    const lookupPullRequest = async (_repository: string, prNumber: number) => {
        looked.set(prNumber, (looked.get(prNumber) ?? 0) + 1);
        const merged = prNumber === mergedPr;
        return { merged, mergeSha: merged ? 'old-sha' : null, mergedAt: merged ? '2026-12-01T00:00:00Z' : null, baseBranch: 'main' };
    };
    let clock = start;
    let sweeps = 0;
    while (!(await database('task_drafts').where({ draft_id: plans[250] }).first('landed_at')).landed_at && sweeps < 40) {
        const result = await reconcilePlanLandings({ database, log, lookupPullRequest, now: () => clock });
        assert.ok(result.checked <= 10);
        clock += 60_000;
        sweeps++;
    }
    assert.equal(sweeps, 26, 'the 251st candidate is checked in the 26th one-minute sweep');
    assert.equal(looked.get(mergedPr), 1);
    // Every open plan was checked at most once per recheck interval along the way.
    assert.ok([...looked.values()].every(count => count <= 6));
    assert.deepEqual((await landedEvents()).map(event => event.planId), [plans[250]]);
});

test('awaited inside an enclosing transaction, the landing completes and notifies only after that transaction commits', async () => {
    const { recordPlanLanding } = await import('../src/services/taskPlanning/planLanding.js');
    let resultInside: { recorded: boolean } | undefined;
    let notifiedInside = -1;
    await database.transaction(async trx => {
        resultInside = await recordPlanLanding({ draftId: EPIC_PLAN, baseBranch: 'main', epicPrNumber: EPIC_PR, mergeSha: 'trx-sha' },
            { database: trx, log });
        notifiedInside = landings.length;
    });
    assert.deepEqual(resultInside, { recorded: true });
    assert.equal(notifiedInside, 0, 'no subscriber runs before the enclosing transaction commits');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(landings.map(landing => landing.mergeSha), ['trx-sha']);
    assert.equal((await landedEvents()).length, 1);
});

test('a landing written in an enclosing transaction that rolls back notifies nobody and leaves the plan unlanded', async () => {
    const { recordPlanLanding } = await import('../src/services/taskPlanning/planLanding.js');
    await assert.rejects(database.transaction(async trx => {
        assert.deepEqual(await recordPlanLanding({ draftId: EPIC_PLAN, baseBranch: 'main', epicPrNumber: EPIC_PR, mergeSha: 'trx-sha' },
            { database: trx, log }), { recorded: true });
        throw new Error('caller rolls back');
    }), /caller rolls back/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(landings.length, 0);
    assert.equal((await draft(EPIC_PLAN)).landed_at, null);
    assert.deepEqual(await landedEvents(), []);
});

async function failingPlanLandedAppend<T>(run: () => Promise<T>): Promise<T> {
    await database.raw(`CREATE TRIGGER fail_plan_landed BEFORE INSERT ON repository_events
        WHEN NEW.domain = 'plan' AND NEW.type = 'landed' BEGIN SELECT RAISE(ABORT, 'journal unavailable'); END`);
    try {
        return await run();
    } finally {
        await database.raw('DROP TRIGGER fail_plan_landed');
    }
}

test('a plan without an epic whose landing failed to record is retried by the next status check', async () => {
    await database('plan_issues').where({ draft_id: FLAT_PLAN, issue_number: 202 }).update({ status: 'merged' });
    await failingPlanLandedAppend(() => checkAndUpdateDraftStatus(FLAT_PLAN));
    assert.equal((await database('task_drafts').where({ draft_id: FLAT_PLAN }).first('status')).status, 'merged');
    assert.equal((await draft(FLAT_PLAN)).landed_at, null);
    // No new transition to `merged`, but the check still records the landing.
    await checkAndUpdateDraftStatus(FLAT_PLAN);
    assert.ok((await draft(FLAT_PLAN)).landed_at);
    assert.equal((await landedEvents()).length, 1);
    assert.deepEqual(landings.map(landing => landing.draftId), [FLAT_PLAN]);
});

test('the recovery sweep records a plan without an epic whose landing failed to record', async () => {
    await database('plan_issues').where({ draft_id: FLAT_PLAN, issue_number: 202 }).update({ status: 'merged' });
    await failingPlanLandedAppend(() => checkAndUpdateDraftStatus(FLAT_PLAN));
    assert.equal((await draft(FLAT_PLAN)).landed_at, null);
    let lookups = 0;
    const lookupPullRequest = async () => { lookups++; return null; };
    await reconcileEpicExecutionQueues({ database, lookupPullRequest });
    assert.ok((await draft(FLAT_PLAN)).landed_at);
    assert.deepEqual((await landedEvents()).map(event => event.planId), [FLAT_PLAN]);
    assert.deepEqual(landings.map(landing => landing.draftId), [FLAT_PLAN]);
    assert.equal(lookups, 0, 'a plan without an epic needs no GitHub lookup');
    // The epic plan (merged status, epic PR not merged) is never landed by this path.
    assert.equal((await draft(EPIC_PLAN)).landed_at, null);
    // Landed: later sweeps record nothing more.
    resetPlanLandingSweep();
    assert.deepEqual(await reconcilePlanLandings({ database, log, lookupPullRequest }), { checked: 0, landed: 0 });
    assert.equal((await landedEvents()).length, 1);
});

test('the sweep leaves merged plans without an epic outside its window alone', async () => {
    await database('plan_issues').where({ draft_id: FLAT_PLAN, issue_number: 202 }).update({ status: 'merged' });
    await database('task_drafts').where({ draft_id: FLAT_PLAN }).update({ status: 'merged', updated_at: '2020-01-01 00:00:00' });
    await reconcilePlanLandings({ database, log, lookupPullRequest: async () => null });
    assert.equal((await draft(FLAT_PLAN)).landed_at, null);
});

test('the sweep records the missed landing of an epic plan finalized long ago', async () => {
    // The queue finished 90 days ago; the epic PR stayed open for review and was merged without a webhook.
    const now = Date.now();
    await database('epic_execution_queues').insert({ draft_id: EPIC_PLAN, execution_id: 'exec-1', repository: REPOSITORY,
        issues: JSON.stringify([101, 102]), cursor: 2, status: 'completed', created_at: 1, updated_at: 1, finalized_at: now - 90 * 24 * 60 * 60 * 1000 });
    const lookups: number[] = [];
    const lookupPullRequest = async (_repository: string, prNumber: number) => {
        lookups.push(prNumber);
        return { merged: true, mergeSha: 'late-sha', mergedAt: '2026-12-06T15:00:00Z', baseBranch: 'release/2.0' };
    };
    assert.deepEqual(await reconcilePlanLandings({ database, log, lookupPullRequest, now: () => now }), { checked: 1, landed: 1 });
    assert.deepEqual(lookups, [EPIC_PR]);
    assert.equal((await draft(EPIC_PLAN)).landed_merge_sha, 'late-sha');
    assert.equal((await landedEvents()).length, 1);
});

test('the recovery sweep lands an epic plan known only by its recorded epic PR number', async () => {
    await database('task_drafts').where({ draft_id: EPIC_PLAN })
        .update({ context_config: JSON.stringify({ epicPrNumber: EPIC_PR, baseBranch: 'release/2.0' }) });
    await database('epic_execution_queues').insert({ draft_id: EPIC_PLAN, execution_id: 'exec-1', repository: REPOSITORY,
        issues: JSON.stringify([101, 102]), cursor: 2, status: 'completed', created_at: 1, updated_at: 1, finalized_at: Date.now() });
    const lookups: number[] = [];
    const lookupPullRequest = async (_repository: string, prNumber: number) => {
        lookups.push(prNumber);
        return { merged: true, mergeSha: 'pr-only-sha', mergedAt: '2026-12-06T14:00:00Z', baseBranch: 'release/2.0' };
    };
    assert.deepEqual(await reconcilePlanLandings({ database, log, lookupPullRequest }), { checked: 1, landed: 1 });
    assert.deepEqual(lookups, [EPIC_PR]);
    assert.equal((await draft(EPIC_PLAN)).landed_merge_sha, 'pr-only-sha');
    assert.deepEqual(landings.map(landing => landing.epicPrNumber), [EPIC_PR]);
});

const pendingLanding = async (draftId: string) => {
    const row = await database('task_drafts').where({ draft_id: draftId }).first('landing_retry', 'landing_retry_at');
    return row.landing_retry === null ? null : JSON.parse(row.landing_retry);
};

test('a handoff for a plan without an epic queue whose landing failed is recorded by the sweep, without a redelivered webhook', async () => {
    const redis = fakeRedis();
    const plan = { draftId: EPIC_PLAN, name: 'Epic plan', userId: '1', executionId: null, contextConfig: { epicOnComplete: 'merge' } };
    await recordPendingEpicMergeHandoff({ repository: REPOSITORY, prNumber: EPIC_PR, plan, outcome: 'goal_reached', score: 9, goal: 8, workEpoch: 1 } as never,
        { redis: redis as never });
    // The webhook order: the landing handler, then the handoff settlement; both fail to append the landing.
    const settled = await failingPlanLandedAppend(async () => {
        assert.deepEqual(await recordPlanLandingOnEpicClose(epicClosed({ base: 'release/2.0' }), log), []);
        return await settleEpicMergeHandoff({ repository: REPOSITORY, prNumber: EPIC_PR },
            { merged: true, landing: { baseBranch: 'release/2.0', mergeSha: 'merge-sha-1', mergedAt: '2026-12-06T12:00:00Z' } },
            { redis: redis as never, database, log });
    });
    // The landing is owed by the plan, so the handoff is released.
    assert.deepEqual(settled, { result: 'merged', recorded: false, retryScheduled: true });
    assert.equal(redis.store.size, 0);
    assert.equal((await draft(EPIC_PLAN)).landed_at, null);
    assert.deepEqual(await pendingLanding(EPIC_PLAN),
        { baseBranch: 'release/2.0', epicPrNumber: EPIC_PR, mergeSha: 'merge-sha-1', landedAt: '2026-12-06T12:00:00.000Z' });
    assert.equal(landings.length, 0);
    // No epic execution queue row and no webhook redelivery: the sweep records it from the obligation, with no lookup.
    let lookups = 0;
    const lookupPullRequest = async () => { lookups++; return null; };
    await reconcileEpicExecutionQueues({ database, lookupPullRequest });
    const row = await draft(EPIC_PLAN);
    assert.equal(row.landed_at, '2026-12-06T12:00:00.000Z');
    assert.equal(row.landed_merge_sha, 'merge-sha-1');
    assert.deepEqual((await landedEvents()).map(event => event.payload), [{ baseBranch: 'release/2.0', epicPrNumber: EPIC_PR, mergeSha: 'merge-sha-1' }]);
    assert.equal(landings.length, 1);
    assert.equal(lookups, 0);
    // Released with the landing: later sweeps and a late webhook record nothing more.
    assert.equal(await pendingLanding(EPIC_PLAN), null);
    resetPlanLandingSweep();
    assert.deepEqual(await reconcilePlanLandings({ database, log, lookupPullRequest }), { checked: 0, landed: 0 });
    await recordPlanLandingOnEpicClose(epicClosed(), log);
    assert.equal((await landedEvents()).length, 1);
    assert.equal(landings.length, 1);
});

test('a merged epic PR webhook whose landing failed, for a plan without an epic queue, is recorded by the sweep', async () => {
    await failingPlanLandedAppend(() => recordPlanLandingOnEpicClose(epicClosed(), log));
    assert.equal((await draft(EPIC_PLAN)).landed_at, null);
    // Still failing: the obligation is kept and retried after the recheck interval.
    let clock = Date.now();
    const failed = await failingPlanLandedAppend(() => reconcilePlanLandings({ database, log, now: () => clock, lookupPullRequest: async () => null }));
    assert.deepEqual(failed, { checked: 1, landed: 0 });
    assert.ok(await pendingLanding(EPIC_PLAN));
    assert.deepEqual(await reconcilePlanLandings({ database, log, now: () => clock, lookupPullRequest: async () => null }), { checked: 0, landed: 0 },
        'not retried before the recheck interval');
    clock += 5 * 60 * 1000;
    assert.deepEqual(await reconcilePlanLandings({ database, log, now: () => clock, lookupPullRequest: async () => null }), { checked: 1, landed: 1 });
    assert.equal((await draft(EPIC_PLAN)).landed_at, '2026-12-06T12:00:00.000Z');
    assert.equal(await pendingLanding(EPIC_PLAN), null);
    assert.equal((await landedEvents()).length, 1);
    assert.equal(landings.length, 1);
});

test('a handoff whose landing failed and whose landing retry cannot be stored is kept for a later settlement', async () => {
    const redis = fakeRedis();
    const plan = { draftId: EPIC_PLAN, name: 'Epic plan', userId: '1', executionId: null, contextConfig: { epicOnComplete: 'merge' } };
    await recordPendingEpicMergeHandoff({ repository: REPOSITORY, prNumber: EPIC_PR, plan, outcome: 'goal_reached', score: 9, goal: 8, workEpoch: 1 } as never,
        { redis: redis as never });
    const target = { repository: REPOSITORY, prNumber: EPIC_PR };
    const settlement = { merged: true as const, landing: { baseBranch: 'main', mergeSha: 'merge-sha-1', mergedAt: '2026-12-06T12:00:00Z' } };
    await database.raw(`CREATE TRIGGER fail_landing_retry BEFORE UPDATE OF landing_retry ON task_drafts
        WHEN NEW.landing_retry IS NOT NULL BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`);
    let kept;
    try {
        kept = await failingPlanLandedAppend(() => settleEpicMergeHandoff(target, settlement, { redis: redis as never, database, log }));
    } finally {
        await database.raw('DROP TRIGGER fail_landing_retry');
    }
    assert.deepEqual(kept, { result: 'merged', recorded: false, retryScheduled: false });
    assert.equal(redis.store.size, 1, 'the handoff is kept');
    assert.equal(await pendingLanding(EPIC_PLAN), null);
    // The later settlement records the landing and releases the handoff.
    assert.deepEqual(await settleEpicMergeHandoff(target, settlement, { redis: redis as never, database, log }),
        { result: 'merged', recorded: true, retryScheduled: false });
    assert.equal(redis.store.size, 0);
    assert.equal((await draft(EPIC_PLAN)).landed_at, '2026-12-06T12:00:00.000Z');
    assert.equal((await landedEvents()).length, 1);
    assert.equal(landings.length, 1);
});

test('the sweep releases a landing obligation for a plan that already landed, recording nothing more', async () => {
    await failingPlanLandedAppend(() => recordPlanLandingOnEpicClose(epicClosed(), log));
    assert.ok(await pendingLanding(EPIC_PLAN));
    // Landed by another path that does not see the obligation: recording it again is a no-op.
    const { recordPlanLanding } = await import('../src/services/taskPlanning/planLanding.js');
    await database.transaction(async trx => {
        await trx('task_drafts').where({ draft_id: EPIC_PLAN }).update({ landed_at: '2026-12-06T12:00:00.000Z' });
    });
    assert.deepEqual(await recordPlanLanding({ draftId: EPIC_PLAN, baseBranch: 'main', epicPrNumber: EPIC_PR, mergeSha: null }, { database, log }), { recorded: false });
    assert.deepEqual(await reconcilePlanLandings({ database, log, lookupPullRequest: async () => null }), { checked: 1, landed: 0 });
    assert.equal(await pendingLanding(EPIC_PLAN), null);
    assert.deepEqual(await landedEvents(), []);
    assert.equal(landings.length, 0);
});
