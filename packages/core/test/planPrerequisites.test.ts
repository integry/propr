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

await database.migrate.latest({ directory: fileURLToPath(new URL('../src/db/migrations/', import.meta.url)) });
after(async () => database.destroy());

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const C = 'cccccccc-3333-4333-8333-333333333333';
const OWNER = '1';

let started: Array<{ draftId: string; request: import('../src/services/taskPlanning/planWaitingStart.js').PlanStartRequest }> = [];
let refuseWith: (Error & { code?: string }) | null = null;
const runner = async (draftId: string, request: import('../src/services/taskPlanning/planWaitingStart.js').PlanStartRequest) => {
    if (refuseWith) throw refuseWith;
    started.push({ draftId, request });
};

const mcpStart = (issues: number[]) => ({
    source: 'mcp' as const,
    args: { repository: 'acme/app', planId: B, issues, models: [{ agent_alias: 'claude', model_name: 'opus' }], useEpic: true, epicExecution: 'graph', autoMerge: false },
    requestedBy: { userId: OWNER, login: 'octo', grantId: 'grant-1' },
});

beforeEach(async () => {
    for (const table of ['repository_events', 'task_draft_dependencies', 'plan_issues', 'epic_execution_queues', 'task_drafts']) {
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
    assert.deepEqual(JSON.parse(events[0].payload), { waitingFor: [A], source: 'mcp', replaced: false });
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
    assert.deepEqual(gate, { waiting: false });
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
