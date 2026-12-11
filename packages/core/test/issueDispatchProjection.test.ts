import assert from 'node:assert/strict';
import test, { after, beforeEach, mock } from 'node:test';
import knex from 'knex';
import { up as createQueues } from '../src/db/migrations/20261003000000_add_epic_execution_queues.js';
import { up as queueIssueStates } from '../src/db/migrations/20261112130000_add_epic_queue_issue_states.js';
import { up as createEvents } from '../src/db/migrations/20261112160000_create_repository_events.js';
import { up as blockedEvents } from '../src/db/migrations/20261113000000_add_epic_queue_blocked_events.js';
import { up as createLedger } from '../src/db/migrations/20261211000000_create_issue_dispatch_ledger.js';
import { up as linkOccurrences } from '../src/db/migrations/20261211001000_link_issue_dispatch_occurrences.js';
import { issueDispatchLedger } from '../src/queue/issueDispatchLedger.js';

const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await mock.module('../src/db/connection.js', { namedExports: { db: database } });
await mock.module('../src/utils/eventPublisher.js', { namedExports: { getEventPublisher: () => ({ publishActivity: async () => true }) } });
const { projectDispatchOccurrences, reserveProjectedDispatch, settleProjectedDispatch } = await import('../src/services/issueDispatchProjection.js');
const { setEpicQueueBlockedEventDelivery } = await import('../src/services/taskPlanning/epicQueueBlockedEvents.js');
const previous = setEpicQueueBlockedEventDelivery(async () => {});
after(async () => { setEpicQueueBlockedEventDelivery(previous); await database.destroy(); });

await database.schema.createTable('task_drafts', table => { table.text('draft_id').primary(); });
await database.schema.createTable('plan_issues', table => {
    table.increments('id'); table.text('draft_id'); table.text('repository'); table.integer('issue_number');
    table.text('status'); table.text('task_id'); table.timestamp('updated_at');
});
await database.schema.createTable('task_submissions', table => {
    table.text('id').primary(); table.text('repository'); table.integer('issue_number');
    table.text('state'); table.boolean('dispatch_complete'); table.text('task_id'); table.text('latest_task_id');
    table.text('dispatch_claim'); table.text('error');
});
for (const migration of [createQueues, queueIssueStates, createEvents, blockedEvents, createLedger, linkOccurrences]) await migration(database);

const repository = 'org/repo';
const issueNumber = 17;
const scope = {
    repository, issueNumber,
    plan: { id: 2, draftId: 'active', taskId: null, epic: { executionId: 'epic-active', position: 0, dispatchedAt: 20 } },
    submission: { id: 'submission' },
};
const ledger = issueDispatchLedger(database, () => 1000);

beforeEach(async () => {
    for (const table of ['issue_dispatch_refusal_reports', 'issue_dispatch_jobs', 'issue_dispatch', 'issue_dispatch_attempts', 'epic_queue_blocked_events',
        'epic_execution_queue_issues', 'epic_execution_queues', 'plan_issues', 'task_submissions', 'task_drafts', 'repository_events']) {
        await database(table).delete();
    }
    await database('task_drafts').insert([{ draft_id: 'history' }, { draft_id: 'active' }]);
    await database('plan_issues').insert([
        { id: 1, draft_id: 'history', repository, issue_number: issueNumber, status: 'processing', task_id: 'historical' },
        { id: 2, draft_id: 'active', repository, issue_number: issueNumber, status: 'processing' },
    ]);
    await database('task_submissions').insert({
        id: 'submission', repository, issue_number: issueNumber, state: 'queued', dispatch_complete: false,
    });
    await database('epic_execution_queues').insert({
        draft_id: 'active', execution_id: 'epic-active', repository, issues: '[17]', status: 'active', created_at: 20, updated_at: 20,
    });
    await database('epic_execution_queue_issues').insert({
        draft_id: 'active', execution_id: 'epic-active', issue_number: issueNumber, position: 0,
        state: 'dispatched', dispatched_at: 20, created_at: 20, updated_at: 20,
    });
});

async function startDispatch() {
    const accepted = await reserveProjectedDispatch(ledger, {
        issue: 'github/123#17', jobPrefix: 'issue-org-repo-17', requestKey: 'trigger-1', observedGeneration: 0, intent: scope,
        parentPayload: { target: 'frozen' },
    }, scope);
    assert.equal(accepted.outcome, 'accepted');
    const parent = await ledger.admit(accepted.identity, accepted.jobId, 'matrix');
    assert.ok(parent);
    return { ...accepted, parent };
}

test('final child refusal settles the bound plan and submission together; a crash rolls it all back', async () => {
    const { identity, parent } = await startDispatch();
    await ledger.registerChildren(parent, [{ key: 'agent/base', payload: {} }]);
    let childId = '';
    await ledger.publishPending(async child => { childId = child.jobId; });
    const child = await ledger.admit(identity, childId, 'task-for-this-dispatch');
    assert.ok(child);
    await ledger.recordExecutionStart(child);
    await database('plan_issues').where({ id: 2 }).update({ task_id: 'task-for-this-dispatch' });
    await ledger.finish(parent, 'completed');
    const project = projectDispatchOccurrences(scope, () => 2000);
    assert.equal(await ledger.settle(identity, project), false, 'still has a live child');
    await ledger.finish(child, 'refused', 'disk pressure');

    await assert.rejects(ledger.settle(identity, async (...args) => { await project(...args); throw Error('crash'); }), /crash/);
    assert.equal((await database('plan_issues').where({ id: 2 }).first())?.status, 'processing');
    assert.equal((await database('task_submissions').where({ id: 'submission' }).first())?.state, 'queued');
    assert.equal((await database('epic_execution_queue_issues').first())?.state, 'dispatched');
    assert.equal((await database('epic_queue_blocked_events')).length, 0);
    assert.deepEqual(await database('issue_dispatch_refusal_reports'), []);

    const afterRestart = issueDispatchLedger(database, () => 3000);
    assert.deepEqual(await afterRestart.unsettled(), [identity]);
    assert.equal(await settleProjectedDispatch(afterRestart, identity, () => 2000), true);
    assert.equal((await database('plan_issues').where({ id: 2 }).first())?.status, 'pending');
    assert.equal((await database('plan_issues').where({ id: 1 }).first())?.status, 'processing');
    const submission = await database('task_submissions').where({ id: 'submission' }).first();
    const epic = await database('epic_execution_queue_issues').first();
    assert.equal(submission?.state, 'failed');
    assert.equal(epic?.blocked_kind, 'dispatch_failed');
    assert.equal(submission?.error, epic?.blocked_reason);
    const report = await database('issue_dispatch_refusal_reports').first();
    assert.equal(report?.dispatch_id, identity.dispatch_id);
    assert.equal(report?.reason, epic?.blocked_reason);
    assert.equal(report?.started_at, 1000);
    assert.equal(report?.measurement, 'disk pressure');
    assert.match(epic?.blocked_reason ?? '', /An earlier execution started/);
    assert.equal((await database('epic_queue_blocked_events')).length, 1);
    assert.equal(await afterRestart.settle(identity, project), false);
});

test('refusal cannot reset a later epic occurrence or a newly owned submission', async () => {
    const { identity, parent } = await startDispatch();
    await database('epic_execution_queue_issues').update({ position: 3, dispatched_at: 50 });
    await database('task_submissions').update({ issue_dispatch_id: 'successor' });
    await ledger.finish(parent, 'refused', 'disk pressure');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    const plan = await database('plan_issues').where({ id: 2 }).first();
    assert.equal(plan?.status, 'processing');
    const epic = await database('epic_execution_queue_issues').first();
    assert.equal(epic?.state, 'dispatched');
    assert.equal(epic?.position, 3);
    const submission = await database('task_submissions').first();
    assert.equal(submission?.issue_dispatch_id, 'successor');
    assert.equal(submission?.state, 'queued');
});

test('stale plan occurrence fails without accepting the request or changing an unrelated submission', async () => {
    await database('epic_execution_queue_issues').update({ dispatched_at: 70 });
    await assert.rejects(startDispatch(), /Epic dispatch occurrence changed/);
    assert.deepEqual(await ledger.unsettled(), []);
    assert.equal((await database('task_submissions').first())?.issue_dispatch_id, null);
});
