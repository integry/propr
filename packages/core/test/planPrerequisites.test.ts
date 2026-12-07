import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { after, beforeEach, mock, test } from 'node:test';
import knex from 'knex';

/**
 * Plan prerequisites and waiting starts: a start requested while a prerequisite plan has not
 * landed is stored, not dispatched; the last landing (or the recovery sweep) runs it once through
 * the registered start; a refused automatic start leaves one notification and one event.
 */
const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
database.client.pool.on('createSuccess', (_eventId: unknown, connection: { pragma: (value: string) => unknown }) => connection.pragma('foreign_keys = ON'));
const log = {
    info() {}, debug() {}, error() {}, fatal() {}, trace() {}, warn() {},
    withCorrelation: () => log,
};
await mock.module('../src/db/connection.js', { namedExports: { db: database, closeConnection: async () => {} } });
await mock.module('../src/utils/logger.js', { defaultExport: log, namedExports: { generateCorrelationId: () => 'test' } });
await mock.module('../src/utils/eventPublisher.js', { namedExports: {
    getEventPublisher: () => ({ publishActivity: async () => true }),
} });

const prerequisites = await import('../src/services/taskPlanning/planPrerequisites.js');
const waiting = await import('../src/services/taskPlanning/planWaitingStart.js');
const { recordPlanLanding, clearPlanLandedSubscribers } = await import('../src/services/taskPlanning/planLanding.js');
const { resetPlanLandingSweep } = await import('../src/services/taskPlanning/planLandingSweep.js');
const { reconcileEpicExecutionQueues } = await import('../src/services/taskPlanning/epicExecutionQueue.js');
const { pauseDraft, resumeDraft } = await import('../src/services/taskPlanning/draftPauseResume.js');
const { PLAN_START_ADMISSION_LEASE_MS } = await import('../src/services/taskPlanning/planStartAdmission.js');

await database.migrate.latest({ directory: fileURLToPath(new URL('../src/db/migrations/', import.meta.url)) });
after(async () => database.destroy());

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const C = 'cccccccc-3333-4333-8333-333333333333';
const OWNER = '1';

type Execution = import('../src/services/taskPlanning/planWaitingStart.js').PlanStartExecution;
let started: Array<{ draftId: string; request: import('../src/services/taskPlanning/planWaitingStart.js').PlanStartRequest; execution: Execution }> = [];
let refuseWith: (Error & { code?: string }) | null = null;
const runner = async (draftId: string, request: import('../src/services/taskPlanning/planWaitingStart.js').PlanStartRequest, execution: Execution) => {
    if (refuseWith) throw refuseWith;
    started.push({ draftId, request, execution });
};

const mcpStart = (issues: number[]) => ({
    source: 'mcp' as const,
    args: { repository: 'acme/app', planId: B, issues, models: [{ agent_alias: 'claude', model_name: 'opus' }], useEpic: true, epicExecution: 'graph', autoMerge: false },
    requestedBy: { userId: OWNER, login: 'octo', grantId: 'grant-1' },
});

beforeEach(async () => {
    for (const table of ['repository_events', 'task_draft_dependencies', 'plan_issues', 'epic_execution_queue_issues', 'epic_execution_queues', 'task_drafts']) {
        await database(table).delete().catch(() => undefined);
    }
    clearPlanLandedSubscribers();
    waiting.uninstallPlanPrerequisiteStarts();
    resetPlanLandingSweep();
    waiting.setPlanStartRunner(runner);
    waiting.installPlanPrerequisiteStarts();
    started = [];
    refuseWith = null;
    await database('task_drafts').insert([
        { draft_id: A, user_id: OWNER, repository: 'acme/lib', name: 'Plan A', status: 'executed', context_config: '{}' },
        { draft_id: B, user_id: OWNER, repository: 'acme/app', name: 'Plan B', status: 'executed', context_config: '{}' },
        { draft_id: C, user_id: OWNER, repository: 'acme/app', name: 'Plan C', status: 'executed', context_config: '{}' },
    ]);
    await database('plan_issues').insert([
        { draft_id: B, repository: 'acme/app', issue_number: 11, status: 'pending' },
        { draft_id: B, repository: 'acme/app', issue_number: 12, status: 'pending' },
    ]);
});

const canRead = (candidate: { user_id: string | null }) => candidate.user_id === OWNER;
const land = (draftId: string) => recordPlanLanding({ draftId, baseBranch: null, epicPrNumber: null, mergeSha: null }, { database, log });
const planEvents = async (type: string) => database('repository_events').where({ domain: 'plan', type }).select('plan_id', 'payload');
const notificationCount = async () => Number((await database('notification_events').where('deduplication_key', 'like', `plan-start-refused:${B}:%`).count({ count: '*' }).first())?.count ?? 0);

test('a plan cannot depend on itself, and a change that would close a cycle is refused', async () => {
    await assert.rejects(prerequisites.setPlanPrerequisites(B, [B], { canRead }),
        (error: { code?: string; message: string }) => error.code === 'PLAN_PREREQUISITE_SELF' && /itself/.test(error.message));
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await assert.rejects(prerequisites.setPlanPrerequisites(A, [B], { canRead }),
        (error: { code?: string; message: string; details?: { cycle?: string[] } }) => error.code === 'PLAN_PREREQUISITE_CYCLE'
            && /cycle/.test(error.message) && JSON.stringify(error.details?.cycle) === JSON.stringify([A, B, A]));
    // A longer cycle through a third plan is refused too.
    await prerequisites.setPlanPrerequisites(C, [B], { canRead });
    await assert.rejects(prerequisites.setPlanPrerequisites(A, [C], { canRead }), { code: 'PLAN_PREREQUISITE_CYCLE' });
    assert.deepEqual((await prerequisites.listPlanPrerequisites(A)).map(prerequisite => prerequisite.planId), []);
});

test('a prerequisite the caller cannot read is refused as not found, and prerequisites cannot change once the plan started', async () => {
    await database('task_drafts').where({ draft_id: A }).update({ user_id: '2' });
    await assert.rejects(prerequisites.setPlanPrerequisites(B, [A], { canRead }), { code: 'PLAN_PREREQUISITE_NOT_FOUND' });
    await database('task_drafts').where({ draft_id: A }).update({ user_id: OWNER });
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await database('plan_issues').where({ draft_id: B, issue_number: 11 }).update({ status: 'processing' });
    await assert.rejects(prerequisites.setPlanPrerequisites(B, [], { canRead }), { code: 'PLAN_ALREADY_STARTED' });
    // Setting the same list again is not a change.
    assert.equal((await prerequisites.setPlanPrerequisites(B, [A], { canRead })).length, 1);
});

test('deleting a plan another plan depends on is refused with its dependents', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await assert.rejects(prerequisites.assertPlanDeletable(A), (error: { code?: string; message: string; details?: { dependents?: Array<{ planId: string }> } }) =>
        error.code === 'PLAN_HAS_DEPENDENTS' && /Plan B/.test(error.message) && error.details?.dependents?.[0]?.planId === B);
    await prerequisites.assertPlanDeletable(B);
    // Deleting the dependent removes its prerequisite rows.
    await database('task_drafts').where({ draft_id: B }).delete();
    assert.equal((await database('task_draft_dependencies')).length, 0);
});

test('a start while a prerequisite has not landed is stored, reports waiting, and a second start replaces it', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    const gate = await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    assert.equal(gate.waiting, true);
    assert.deepEqual(gate.waiting && gate.waitingFor.map(prerequisite => [prerequisite.planId, prerequisite.repository, prerequisite.landedAt]), [[A, 'acme/lib', null]]);
    const replaced = await waiting.gateWaitingPlanStart(B, mcpStart([11, 12]));
    assert.equal(replaced.waiting && replaced.replaced, true);
    const state = await waiting.readPlanWaitingState(B);
    assert.deepEqual(state?.issues, [11, 12]);
    assert.deepEqual(state?.waitingFor.map(prerequisite => prerequisite.name), ['Plan A']);
    assert.equal(started.length, 0, 'nothing is started while waiting');
    const events = await planEvents('waiting');
    assert.equal(events.length, 2);
    assert.deepEqual(JSON.parse(events[0].payload), { waitingFor: [], waitingForElsewhere: 1, source: 'mcp', replaced: false });
});

test('the waiting event names only prerequisites in the plan\'s repository and counts the others', async () => {
    await prerequisites.setPlanPrerequisites(B, [A, C], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    const events = await planEvents('waiting');
    assert.equal(events.length, 1);
    assert.deepEqual(JSON.parse(events[0].payload), { waitingFor: [C], waitingForElsewhere: 1, source: 'mcp', replaced: false });
    assert.doesNotMatch(events[0].payload, new RegExp(A));
});

test('when the prerequisite lands, the waiting plan starts once with the stored request', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11, 12]));
    assert.equal((await land(A)).recorded, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(started.length, 1);
    assert.equal(started[0].draftId, B);
    assert.deepEqual(started[0].request.args.issues, [11, 12]);
    assert.deepEqual(started[0].request.args.models, [{ agent_alias: 'claude', model_name: 'opus' }]);
    assert.equal(started[0].request.args.epicExecution, 'graph');
    assert.equal(started[0].request.requestedBy.grantId, 'grant-1');
    assert.equal(await waiting.readPlanWaitingState(B), null, 'the plan is no longer waiting');
    // A redelivered landing and the sweep start nothing more.
    await land(A);
    await reconcileEpicExecutionQueues({ database });
    assert.equal(started.length, 1);
});

test('with two prerequisites the plan starts only after the second lands', async () => {
    await prerequisites.setPlanPrerequisites(B, [A, C], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    await land(A);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(started.length, 0);
    assert.deepEqual((await waiting.readPlanWaitingState(B))?.waitingFor.map(prerequisite => prerequisite.planId), [C]);
    await land(C);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(started.length, 1);
});

test('a start when every prerequisite has already landed is not held', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await land(A);
    const gate = await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    assert.equal(gate.waiting, false);
    assert.ok(!gate.waiting && gate.admission, 'the start is admitted');
    assert.equal(await waiting.getPendingPlanStart(B), null);
    assert.equal((await planEvents('waiting')).length, 0);
});

test('a refused automatic start leaves the plan not started, with one notification and one start_refused event', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    refuseWith = Object.assign(new Error('Preflight found errors: issue #11 has no acceptance criteria.'), { code: 'PREFLIGHT_FAILED' });
    await land(A);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(started.length, 0);
    assert.equal(await waiting.readPlanWaitingState(B), null, 'the plan leaves waiting');
    const refused = await planEvents('start_refused');
    assert.equal(refused.length, 1);
    assert.equal(JSON.parse(refused[0].payload).code, 'PREFLIGHT_FAILED');
    assert.equal(await notificationCount(), 1);
    const notification = await database('notification_events').where('deduplication_key', 'like', `plan-start-refused:${B}:%`).first('title', 'body');
    assert.match(notification.body, /acceptance criteria/);
    // The sweep does not retry a refused start.
    await reconcileEpicExecutionQueues({ database });
    assert.equal((await planEvents('start_refused')).length, 1);
    assert.equal(await notificationCount(), 1);
});

test('a paused waiting plan does not start when its prerequisite lands; resuming it starts it', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    assert.equal((await pauseDraft(B)).paused, true);
    await land(A);
    await new Promise(resolve => setImmediate(resolve));
    await reconcileEpicExecutionQueues({ database });
    assert.equal(started.length, 0);
    assert.ok(await waiting.readPlanWaitingState(B), 'still waiting while paused');
    assert.equal((await resumeDraft(B)).paused, false);
    assert.equal(started.length, 1);
    assert.deepEqual(started[0].request.args.issues, [11]);
});

test('the recovery sweep starts a waiting plan whose landing hook was missed', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    // The landing is recorded in a process with no subscriber.
    waiting.uninstallPlanPrerequisiteStarts();
    await land(A);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(started.length, 0);
    await reconcileEpicExecutionQueues({ database });
    assert.equal(started.length, 1);
    assert.equal(await waiting.readPlanWaitingState(B), null);
});

test('without a registered runner the sweep leaves the plan waiting', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    waiting.setPlanStartRunner(null);
    await land(A);
    await reconcileEpicExecutionQueues({ database });
    assert.ok(await waiting.readPlanWaitingState(B));
});

test('cancelling a waiting start removes the stored request and nothing starts later', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    assert.equal(await waiting.cancelPendingPlanStart(B), true);
    assert.equal(await waiting.getPendingPlanStart(B), null);
    assert.equal((await database('task_drafts').where({ draft_id: B }).first('pending_start')).pending_start, null);
    assert.equal(await waiting.cancelPendingPlanStart(B), false);
    await land(A);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(started.length, 0);
});

/** The state a process leaves when it stops after claiming B's stored start and before recording its outcome. */
async function leaveInterruptedClaim(claim: { id: string; claimedAt: string; pendingIssues: number[]; executionId: string | null }) {
    const row = await database('task_drafts').where({ draft_id: B }).first('pending_start');
    await database('task_drafts').where({ draft_id: B }).update({ pending_start: JSON.stringify({ ...JSON.parse(row.pending_start), claim }) });
}
/** A stored request whose claim a stopped process left (the plan's prerequisites have all landed). */
async function storeInterruptedClaim(request: object, claim: { id: string; claimedAt: string; pendingIssues: number[]; executionId: string | null }) {
    await database('task_drafts').where({ draft_id: B }).update({ pending_start: JSON.stringify({ ...request, requestedAt: new Date().toISOString(), claim }) });
}
const longAgo = () => new Date(Date.now() - waiting.PLAN_START_CLAIM_LEASE_MS - 1000).toISOString();

test('the claim stays stored while the start runs, and is released once its outcome is recorded', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    let duringRun: unknown[] = [];
    waiting.setPlanStartRunner(async (draftId, request, execution) => {
        duringRun = [await waiting.getPlanStartClaim(B), await waiting.readPlanWaitingState(B), await waiting.cancelPendingPlanStart(B)];
        await runner(draftId, request, execution);
    });
    await land(A);
    await new Promise(resolve => setImmediate(resolve));
    const [claim, state, cancelled] = duringRun as [{ id: string; pendingIssues: number[]; executionId: null } | null, unknown, boolean];
    assert.equal(claim?.id, started[0].execution.claimId, 'the running start carries the claim identity');
    assert.deepEqual([claim?.pendingIssues, claim?.executionId], [[11], null], 'the selected issues pending when claimed are recorded, not the plan\'s others');
    assert.equal(state, null, 'a claimed start is no longer waiting');
    assert.equal(cancelled, false, 'a claimed start cannot be cancelled');
    assert.equal(started[0].execution.recovered, false);
    assert.equal((await database('task_drafts').where({ draft_id: B }).first('pending_start')).pending_start, null);
});

test('a claim interrupted before dispatch is recovered by the sweep under the same identity, once', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11, 12]));
    waiting.uninstallPlanPrerequisiteStarts();
    await land(A);
    await leaveInterruptedClaim({ id: 'claim-interrupted', claimedAt: longAgo(), pendingIssues: [11, 12], executionId: null });
    // The landing hook and resume skip neither: the claim is the start's durable obligation.
    assert.equal((await database('task_drafts').where({ draft_id: B }).whereNotNull('pending_start')).length, 1);
    await reconcileEpicExecutionQueues({ database });
    assert.equal(started.length, 1);
    assert.deepEqual(started[0].execution, { claimId: 'claim-interrupted', recovered: true });
    assert.deepEqual(started[0].request.args.issues, [11, 12]);
    assert.equal('claim' in started[0].request, false);
    assert.equal(await waiting.getPlanStartClaim(B), null, 'the recovered start released its claim');
    await reconcileEpicExecutionQueues({ database });
    assert.equal(started.length, 1);
});

test('a claim within its lease is not recovered: the process that took it may still be running it', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    waiting.uninstallPlanPrerequisiteStarts();
    await land(A);
    await leaveInterruptedClaim({ id: 'claim-fresh', claimedAt: new Date().toISOString(), pendingIssues: [11, 12], executionId: null });
    assert.equal(await waiting.startWaitingPlan(B, { database, log }), 'claimed');
    await reconcileEpicExecutionQueues({ database });
    assert.equal(started.length, 0);
    assert.equal((await waiting.getPlanStartClaim(B))?.id, 'claim-fresh');
    // Once the lease lapses it is recovered.
    assert.equal(await waiting.startWaitingPlan(B, { database, log, now: () => Date.now() + waiting.PLAN_START_CLAIM_LEASE_MS + 1 }), 'started');
    assert.deepEqual(started.map(start => start.execution), [{ claimId: 'claim-fresh', recovered: true }]);
});

test('a claim interrupted after its start dispatched is released without starting the plan again', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11, 12]));
    waiting.uninstallPlanPrerequisiteStarts();
    await land(A);
    await leaveInterruptedClaim({ id: 'claim-dispatched', claimedAt: longAgo(), pendingIssues: [11, 12], executionId: null });
    await database('plan_issues').where({ draft_id: B, issue_number: 11 }).update({ status: 'processing' });
    await database('plan_issues').where({ draft_id: B, issue_number: 12 }).update({ status: 'in_review' });
    assert.equal(await waiting.startWaitingPlan(B, { database, log }), 'started');
    assert.equal(started.length, 0, 'the dispatched start is not run twice');
    assert.equal(await waiting.getPlanStartClaim(B), null);
    assert.equal((await planEvents('start_refused')).length, 0);
});

const directStart = (issues: number[]) => ({ ...mcpStart(issues), args: { ...mcpStart(issues).args, useEpic: false, epicExecution: undefined } });

test('a direct start interrupted after its first dispatch starts only the issues it left, and keeps its claim until they start', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, directStart([11, 12]));
    waiting.uninstallPlanPrerequisiteStarts();
    await land(A);
    await leaveInterruptedClaim({ id: 'claim-partial', claimedAt: longAgo(), pendingIssues: [11, 12], executionId: null });
    // Issue 11 was dispatched; the process stopped before dispatching 12.
    await database('plan_issues').where({ draft_id: B, issue_number: 11 }).update({ status: 'processing' });
    let claimDuringRun: unknown = null;
    waiting.setPlanStartRunner(async (draftId, request, execution) => {
        claimDuringRun = await waiting.getPlanStartClaim(B);
        await runner(draftId, request, execution);
    });
    assert.equal(await waiting.startWaitingPlan(B, { database, log }), 'started');
    assert.deepEqual(started.map(start => start.execution), [{ claimId: 'claim-partial', recovered: true, remainingIssues: [12] }],
        'the undispatched issue is started, not discharged with the dispatched one');
    assert.deepEqual(started[0].request.args.issues, [11, 12], 'the runner receives the stored request');
    assert.equal((claimDuringRun as { id?: string } | null)?.id, 'claim-partial', 'the claim is kept while the rest start');
    assert.equal(await waiting.getPlanStartClaim(B), null);
    // A refused remainder is recorded and notified, not silently dropped.
    started = [];
    await storeInterruptedClaim(directStart([11, 12]), { id: 'claim-partial-refused', claimedAt: longAgo(), pendingIssues: [11, 12], executionId: null });
    refuseWith = Object.assign(new Error('Issue #12 could not start.'), { code: 'PREFLIGHT_FAILED' });
    waiting.setPlanStartRunner(runner);
    assert.equal(await waiting.startWaitingPlan(B, { database, log }), 'refused');
    assert.equal((await planEvents('start_refused')).length, 1);
    assert.equal(await waiting.getPlanStartClaim(B), null);
});

test('F13: a start the runner defers is neither started nor refused: its claim is put back as it was and tried again', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, directStart([11, 12]));
    waiting.uninstallPlanPrerequisiteStarts();
    await land(A);
    await leaveInterruptedClaim({ id: 'claim-deferred', claimedAt: longAgo(), pendingIssues: [11, 12], executionId: null });
    await database('plan_issues').where({ draft_id: B, issue_number: 11 }).update({ status: 'processing' });
    const before = (await database('task_drafts').where({ draft_id: B }).first('pending_start')).pending_start;
    const notifiedBefore = await notificationCount();
    refuseWith = waiting.planStartDeferral('The receipts the interrupted start left cannot be released yet.');
    assert.equal(await waiting.startWaitingPlan(B, { database, log }), 'deferred');
    assert.equal((await database('task_drafts').where({ draft_id: B }).first('pending_start')).pending_start, before, 'the claim is kept as it was, lease lapsed');
    assert.equal((await planEvents('start_refused')).length, 0);
    assert.equal(await notificationCount(), notifiedBefore);
    refuseWith = null;
    await reconcileEpicExecutionQueues({ database });
    assert.deepEqual(started.map(start => start.execution), [{ claimId: 'claim-deferred', recovered: true, remainingIssues: [12] }]);
    assert.equal(await waiting.getPlanStartClaim(B), null);
});

test('a parallel epic execution holding the selected issues is no evidence that each was dispatched', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11, 12]));
    waiting.uninstallPlanPrerequisiteStarts();
    await land(A);
    await leaveInterruptedClaim({ id: 'claim-parallel', claimedAt: longAgo(), pendingIssues: [11, 12], executionId: null });
    // The parallel execution is created before its issues are dispatched; the process stopped after dispatching 11.
    await database('epic_execution_queues').insert({ draft_id: B, execution_id: 'exec-parallel', repository: 'acme/app', issues: '[11,12]', status: 'active',
        parallel: true, created_at: Date.now(), updated_at: Date.now() });
    await database('epic_execution_queue_issues').insert([{ draft_id: B, execution_id: 'exec-parallel', issue_number: 11, position: 0, created_at: Date.now(), updated_at: Date.now() },
        { draft_id: B, execution_id: 'exec-parallel', issue_number: 12, position: 1, created_at: Date.now(), updated_at: Date.now() }]);
    await database('plan_issues').where({ draft_id: B, issue_number: 11 }).update({ status: 'processing' });
    assert.equal(await waiting.startWaitingPlan(B, { database, log }), 'started');
    assert.deepEqual(started.map(start => start.execution), [{ claimId: 'claim-parallel', recovered: true, remainingIssues: [12] }]);
});

test('a claim whose issue was only closed meanwhile is no evidence of a dispatch, and is recovered', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11, 12]));
    waiting.uninstallPlanPrerequisiteStarts();
    await land(A);
    await leaveInterruptedClaim({ id: 'claim-closed', claimedAt: longAgo(), pendingIssues: [11, 12], executionId: null });
    await database('plan_issues').where({ draft_id: B, issue_number: 12 }).update({ status: 'closed' });
    assert.equal(await waiting.startWaitingPlan(B, { database, log }), 'started');
    assert.deepEqual(started.map(start => start.execution.claimId), ['claim-closed']);
});

test('an unrelated issue of the plan starting does not discharge an interrupted claim: its own issues are still started', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    waiting.uninstallPlanPrerequisiteStarts();
    await land(A);
    await leaveInterruptedClaim({ id: 'claim-11', claimedAt: longAgo(), pendingIssues: [11], executionId: null });
    // The owner starts issue 12 by hand (with an epic) while the claim is interrupted.
    await database('plan_issues').where({ draft_id: B, issue_number: 12 }).update({ status: 'processing' });
    await database('epic_execution_queues').insert({ draft_id: B, execution_id: 'exec-12', repository: 'acme/app', issues: '[12]', status: 'active',
        created_at: Date.now(), updated_at: Date.now() });
    await database('epic_execution_queue_issues').insert({ draft_id: B, execution_id: 'exec-12', issue_number: 12, position: 0, created_at: Date.now(), updated_at: Date.now() });
    assert.equal(await waiting.startWaitingPlan(B, { database, log }), 'started');
    assert.deepEqual(started.map(start => [start.execution, start.request.args.issues]), [[{ claimId: 'claim-11', recovered: true }, [11]]],
        'the stored request is run, with its own issue');
    // A claim recorded before this change (every pending issue) is judged by the request's issues too.
    started = [];
    await storeInterruptedClaim(mcpStart([11]), { id: 'claim-legacy', claimedAt: longAgo(), pendingIssues: [11, 12], executionId: null });
    await database('plan_issues').where({ draft_id: B, issue_number: 11 }).update({ status: 'pending' });
    assert.equal(await waiting.startWaitingPlan(B, { database, log }), 'started');
    assert.deepEqual(started.map(start => start.execution.claimId), ['claim-legacy']);
});

/** An active sequential execution queue that became active after the claim, holding `issues`. */
async function activeSequentialQueue(executionId: string, issues: number[]) {
    await database('epic_execution_queues').insert({ draft_id: B, execution_id: executionId, repository: 'acme/app', issues: JSON.stringify(issues), status: 'active',
        created_at: Date.now(), updated_at: Date.now() });
    await database('epic_execution_queue_issues').insert(issues.map((issue_number, position) => ({ draft_id: B, execution_id: executionId, issue_number, position,
        created_at: Date.now(), updated_at: Date.now() })));
}

test('F12: a sequential start of only some of an interrupted claim\'s issues does not discharge the others, which are still started', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11, 12]));
    waiting.uninstallPlanPrerequisiteStarts();
    await land(A);
    await leaveInterruptedClaim({ id: 'claim-f12', claimedAt: new Date().toISOString(), pendingIssues: [11, 12], executionId: null });
    // While the claim is held, the owner starts only issue 11 as a sequential epic.
    assert.equal((await waiting.gateWaitingPlanStart(B, mcpStart([11]))).waiting, false);
    await database('plan_issues').where({ draft_id: B, issue_number: 11 }).update({ status: 'processing' });
    await activeSequentialQueue('exec-11', [11]);
    await leaveInterruptedClaim({ id: 'claim-f12', claimedAt: longAgo(), pendingIssues: [11, 12], executionId: null });
    assert.equal(await waiting.startWaitingPlan(B, { database, log }), 'started');
    assert.deepEqual(started.map(start => start.execution), [{ claimId: 'claim-f12', recovered: true, remainingIssues: [12] }],
        'issue 12, which the other execution does not hold, is still started');
    assert.equal(await waiting.getPlanStartClaim(B), null);
    // Refused, the remainder is reported, not silently discharged.
    started = [];
    await storeInterruptedClaim(mcpStart([11, 12]), { id: 'claim-f12-refused', claimedAt: longAgo(), pendingIssues: [11, 12], executionId: null });
    refuseWith = Object.assign(new Error('A sequential execution is running.'), { code: 'PRECONDITION_FAILED' });
    assert.equal(await waiting.startWaitingPlan(B, { database, log }), 'refused');
    assert.equal((await planEvents('start_refused')).length, 1);
    // A queue holding every issue still owed (the rest were dispatched) completes it.
    refuseWith = null;
    started = [];
    await database('epic_execution_queues').where({ draft_id: B }).delete();
    await database('epic_execution_queue_issues').where({ draft_id: B }).delete();
    await storeInterruptedClaim(mcpStart([11, 12]), { id: 'claim-f12-covered', claimedAt: longAgo(), pendingIssues: [11, 12], executionId: null });
    await activeSequentialQueue('exec-12', [12]);
    assert.equal(await waiting.startWaitingPlan(B, { database, log }), 'started');
    assert.equal(started.length, 0, 'issue 11 was dispatched and the queue holds issue 12: nothing is owed');
    assert.equal(await waiting.getPlanStartClaim(B), null);
});

test('F12: an execution-queue claim is not discharged by a queue holding only some of the issues it would queue', async () => {
    const queueStart = { source: 'rest' as const, args: { useEpic: true }, requestedBy: { userId: OWNER, login: 'octo' } };
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, queueStart);
    waiting.uninstallPlanPrerequisiteStarts();
    await land(A);
    await leaveInterruptedClaim({ id: 'claim-queue-partial', claimedAt: longAgo(), pendingIssues: [11, 12], executionId: null });
    // Another start queued issue 11 alone; issue 12 is still pending and no queue holds it.
    await database('plan_issues').where({ draft_id: B, issue_number: 11 }).update({ status: 'processing' });
    await activeSequentialQueue('exec-11', [11]);
    assert.equal(await waiting.startWaitingPlan(B, { database, log }), 'started');
    assert.deepEqual(started.map(start => start.execution), [{ claimId: 'claim-queue-partial', recovered: true }],
        'the queue start runs again, queueing issue 12 behind the running execution');
});

test('an execution-queue claim is discharged only by an execution holding the issues it queued, not by an issue started by hand', async () => {
    const queueStart = { source: 'rest' as const, args: { useEpic: true }, requestedBy: { userId: OWNER, login: 'octo' } };
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, queueStart);
    waiting.uninstallPlanPrerequisiteStarts();
    await land(A);
    await leaveInterruptedClaim({ id: 'claim-queue', claimedAt: longAgo(), pendingIssues: [11, 12], executionId: null });
    await database('plan_issues').where({ draft_id: B, issue_number: 12 }).update({ status: 'processing' });
    assert.equal(await waiting.startWaitingPlan(B, { database, log }), 'started');
    assert.deepEqual(started.map(start => start.execution.claimId), ['claim-queue'], 'the queue start runs: it queues the rest behind issue 12');
    // Its interrupted run that created the queue is evidence it ran.
    started = [];
    await storeInterruptedClaim(queueStart, { id: 'claim-queued', claimedAt: longAgo(), pendingIssues: [11], executionId: null });
    await database('epic_execution_queues').insert({ draft_id: B, execution_id: 'exec-queue', repository: 'acme/app', issues: '[12,11]', status: 'active',
        created_at: Date.now(), updated_at: Date.now() });
    await database('epic_execution_queue_issues').insert([{ draft_id: B, execution_id: 'exec-queue', issue_number: 12, position: 0, created_at: Date.now(), updated_at: Date.now() },
        { draft_id: B, execution_id: 'exec-queue', issue_number: 11, position: 1, created_at: Date.now(), updated_at: Date.now() }]);
    assert.equal(await waiting.startWaitingPlan(B, { database, log }), 'started');
    assert.equal(started.length, 0);
    assert.equal(await waiting.getPlanStartClaim(B), null);
});

test('prerequisites cannot change while a start is admitted or claimed; a released or lapsed admission lets them change', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await land(A);
    const gate = await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    assert.equal(gate.waiting, false);
    // The start awaits something before it dispatches; a prerequisite added meanwhile is refused, not skipped.
    await assert.rejects(prerequisites.setPlanPrerequisites(B, [A, C], { canRead }), { code: 'PLAN_START_IN_PROGRESS' });
    assert.deepEqual((await prerequisites.listPlanPrerequisites(B)).map(prerequisite => prerequisite.planId), [A]);
    // The same list is not a change.
    assert.equal((await prerequisites.setPlanPrerequisites(B, [A], { canRead })).length, 1);
    // A lapsed admission (its process stopped) no longer holds the plan.
    await prerequisites.setPlanPrerequisites(B, [A, C], { canRead, now: () => Date.now() + PLAN_START_ADMISSION_LEASE_MS + 1 });
    await prerequisites.setPlanPrerequisites(B, [A], { canRead, now: () => Date.now() + PLAN_START_ADMISSION_LEASE_MS + 1 });
    // A refused start releases its admission (the first start's is given up too: admissions are kept side by side).
    assert.ok(!gate.waiting && gate.release);
    await gate.release!();
    const next = await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    await assert.rejects(prerequisites.setPlanPrerequisites(B, [], { canRead }), { code: 'PLAN_START_IN_PROGRESS' });
    assert.ok(!next.waiting && next.release);
    await next.release!();
    assert.deepEqual(await prerequisites.setPlanPrerequisites(B, [], { canRead }), []);
});

test('a second start refused before dispatch does not lift the admission of a first start still preparing its dispatch', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await land(A);
    // Start A is admitted and awaits its preparation; start B is admitted beside it.
    const first = await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    const second = await waiting.gateWaitingPlanStart(B, mcpStart([12]));
    assert.ok(!first.waiting && first.release && !second.waiting && second.release);
    assert.notEqual(first.admission, second.admission);
    // B is refused (say its preflight fails) and gives its admission up.
    await second.release!();
    // A still holds the plan: the prerequisite it did not check cannot be added under it.
    await assert.rejects(prerequisites.setPlanPrerequisites(B, [A, C], { canRead }), { code: 'PLAN_START_IN_PROGRESS' });
    assert.deepEqual((await prerequisites.listPlanPrerequisites(B)).map(prerequisite => prerequisite.planId), [A]);
    // Releasing in the other order behaves the same; once both are released the prerequisites can change.
    const third = await waiting.gateWaitingPlanStart(B, mcpStart([12]));
    await first.release!();
    await assert.rejects(prerequisites.setPlanPrerequisites(B, [A, C], { canRead }), { code: 'PLAN_START_IN_PROGRESS' });
    assert.ok(!third.waiting && third.release);
    await third.release!();
    assert.equal((await database('task_drafts').where({ draft_id: B }).first('start_admission')).start_admission, null);
    await prerequisites.setPlanPrerequisites(B, [A, C], { canRead });
});

test('a claimed automatic start fences prerequisite changes while it runs, and its claim checks the prerequisites again', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    let duringRun: unknown = null;
    waiting.setPlanStartRunner(async (draftId, request, execution) => {
        duringRun = await prerequisites.setPlanPrerequisites(B, [A, C], { canRead }).then(() => 'changed', (error: { code?: string }) => error.code);
        await runner(draftId, request, execution);
    });
    await land(A);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(duringRun, 'PLAN_START_IN_PROGRESS');
    assert.equal(started.length, 1);
    assert.deepEqual((await prerequisites.listPlanPrerequisites(B)).map(prerequisite => prerequisite.planId), [A]);
});

test('a refusal whose event or notification fails to record stays owed, and the sweep records it without running the start again', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    const before = await notificationCount();
    let attempts = 0;
    waiting.setPlanStartRunner(async () => {
        attempts++;
        throw Object.assign(new Error('Preflight found errors.'), { code: 'PREFLIGHT_FAILED' });
    });
    waiting.uninstallPlanPrerequisiteStarts();
    await land(A);
    // The journal and the Inbox are unavailable when the start is refused.
    await database.schema.renameTable('repository_events', 'repository_events_offline');
    await database.schema.renameTable('notification_events', 'notification_events_offline');
    try {
        assert.equal(await waiting.startWaitingPlan(B, { database, log }), 'refused');
    } finally {
        await database.schema.renameTable('repository_events_offline', 'repository_events');
        await database.schema.renameTable('notification_events_offline', 'notification_events');
    }
    assert.equal(attempts, 1);
    assert.equal(await waiting.readPlanWaitingState(B), null, 'the plan is no longer waiting');
    assert.equal(await waiting.getPlanStartClaim(B), null);
    assert.equal((await planEvents('start_refused')).length, 0);
    assert.equal(await notificationCount() - before, 0);
    const owed = (await database('task_drafts').where({ draft_id: B }).first('start_refusals')).start_refusals;
    assert.equal(JSON.parse(owed)[0].code, 'PREFLIGHT_FAILED', 'the refusal is stored');
    await reconcileEpicExecutionQueues({ database });
    assert.equal(attempts, 1, 'the refused start is not run again');
    const refused = await planEvents('start_refused');
    assert.equal(refused.length, 1);
    assert.equal(JSON.parse(refused[0].payload).code, 'PREFLIGHT_FAILED');
    assert.equal(await notificationCount() - before, 1);
    assert.equal((await database('task_drafts').where({ draft_id: B }).first('start_refusals')).start_refusals, null);
    await reconcileEpicExecutionQueues({ database });
    assert.equal((await planEvents('start_refused')).length, 1);
    assert.equal(await notificationCount() - before, 1);
});

test('a refusal whose notification alone failed is completed by the sweep, once', async () => {
    await prerequisites.setPlanPrerequisites(B, [A], { canRead });
    await waiting.gateWaitingPlanStart(B, mcpStart([11]));
    const before = await notificationCount();
    refuseWith = Object.assign(new Error('Spend ceiling reached.'), { code: 'PLAN_SPEND_CEILING_REACHED' });
    waiting.uninstallPlanPrerequisiteStarts();
    await land(A);
    await database.schema.renameTable('notification_events', 'notification_events_offline');
    try {
        assert.equal(await waiting.startWaitingPlan(B, { database, log }), 'refused');
    } finally {
        await database.schema.renameTable('notification_events_offline', 'notification_events');
    }
    assert.equal((await planEvents('start_refused')).length, 1);
    assert.equal(await notificationCount() - before, 0);
    await reconcileEpicExecutionQueues({ database });
    assert.equal((await planEvents('start_refused')).length, 1, 'the event is not duplicated');
    assert.equal(await notificationCount() - before, 1);
    assert.equal((await database('task_drafts').where({ draft_id: B }).first('start_refusals')).start_refusals, null);
});

/** Draft ids that sort before every other plan in these tests, so a fixed window would always select them first. */
const earlyIds = (count: number) => Array.from({ length: count }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
const LATE = 'ffffffff-9999-4999-8999-999999999999';

test('F14: claims the runner keeps deferring do not keep the recovery sweep from starting a newer ready plan', async () => {
    const deferredIds = earlyIds(25);
    const old = new Date(Date.now() - 86_400_000).toISOString();
    await database('task_drafts').insert(deferredIds.map(draftId => ({
        draft_id: draftId, user_id: OWNER, repository: 'acme/app', name: 'Interrupted MCP start', status: 'executed', context_config: '{}', updated_at: old,
        pending_start: JSON.stringify({ ...mcpStart([1]), args: { ...mcpStart([1]).args, planId: draftId }, requestedAt: old,
            claim: { id: `claim-${draftId}`, claimedAt: longAgo(), pendingIssues: [1], executionId: null } }),
    })));
    await database('plan_issues').insert(deferredIds.map(draftId => ({ draft_id: draftId, repository: 'acme/app', issue_number: 1, status: 'pending' })));
    // A newer REST start whose prerequisite landed in a process with no landing subscriber.
    const restStart = { source: 'rest' as const, args: { useEpic: true }, requestedBy: { userId: OWNER, login: 'octo' }, requestedAt: new Date().toISOString() };
    await database('task_drafts').insert({ draft_id: LATE, user_id: OWNER, repository: 'acme/app', name: 'Ready REST start', status: 'executed',
        context_config: '{}', pending_start: JSON.stringify(restStart) });
    const deferredBefore = await database('task_drafts').whereIn('draft_id', deferredIds).orderBy('draft_id').select('draft_id', 'pending_start', 'updated_at');
    const tried = new Map<string, number>();
    const restStarts: string[] = [];
    // The MCP subsystem is off in this process: an interrupted MCP start's receipts cannot be released here.
    const run = async (draftId: string, request: import('../src/services/taskPlanning/planWaitingStart.js').PlanStartRequest) => {
        tried.set(draftId, (tried.get(draftId) ?? 0) + 1);
        if (request.source === 'mcp') throw waiting.planStartDeferral('MCP is not initialized in this process.');
        restStarts.push(draftId);
    };
    // 26 eligible plans, 25 per sweep: every one is tried within two sweeps, whatever the previous sweeps reached.
    for (let sweep = 0; sweep < 2 && !restStarts.length; sweep++) await waiting.startReadyWaitingPlans({ database, log, run });
    assert.deepEqual(restStarts, [LATE], 'the ready REST start is reached');
    assert.equal(await waiting.readPlanWaitingState(LATE), null);
    // The deferred claims are kept as they were and tried again by later sweeps.
    for (let sweep = 0; sweep < 2; sweep++) await waiting.startReadyWaitingPlans({ database, log, run });
    assert.deepEqual(await database('task_drafts').whereIn('draft_id', deferredIds).orderBy('draft_id').select('draft_id', 'pending_start', 'updated_at'), deferredBefore);
    for (const draftId of deferredIds) assert.ok((tried.get(draftId) ?? 0) >= 2, `deferred claim ${draftId} is retried`);
    assert.deepEqual(restStarts, [LATE], 'the REST start ran once');
});

test('F14: refusals whose record keeps failing do not keep the sweep from recording the others', async () => {
    const { deliverPendingStartRefusals } = await import('../src/services/taskPlanning/planStartRefusal.js');
    const stuckIds = earlyIds(3);
    const owed = (draftId: string) => JSON.stringify([{ key: `plan-start-refused:${draftId}:x`, code: 'PREFLIGHT_FAILED', reason: 'Preflight found errors.',
        source: 'mcp', userId: OWNER, refusedAt: new Date().toISOString() }]);
    // A repository name the journal rejects: their event never records, so these refusals stay owed.
    await database('task_drafts').insert(stuckIds.map(draftId => ({ draft_id: draftId, user_id: OWNER, repository: 'not-a-repository', name: 'Stuck',
        status: 'executed', context_config: '{}', start_refusals: owed(draftId) })));
    await database('task_drafts').insert({ draft_id: LATE, user_id: OWNER, repository: 'acme/app', name: 'Refused', status: 'executed',
        context_config: '{}', start_refusals: owed(LATE) });
    // Four owed, three per sweep: the recordable one is reached within two sweeps.
    for (let sweep = 0; sweep < 2; sweep++) await deliverPendingStartRefusals({ database, log, limit: 3 });
    assert.equal((await database('task_drafts').where({ draft_id: LATE }).first('start_refusals')).start_refusals, null);
    assert.equal((await database('repository_events').where({ domain: 'plan', type: 'start_refused', plan_id: LATE })).length, 1);
    assert.equal((await database('task_drafts').whereIn('draft_id', stuckIds).whereNotNull('start_refusals')).length, 3, 'the stuck refusals stay owed');
});
