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

test('restart settles an exact refusal and reads back a lost comment acknowledgement without reposting', async () => {
    const { identity, parent } = await startDispatch();
    assert.equal(await ledger.finish(parent, 'refused', 'Available: 32 MiB; reserve: 2 GiB'), true);
    const { reconcileIssueDispatchEffects } = await import('../src/services/issueDispatchRecovery.js');
    const delivered: string[] = [];
    let markerVisible = false;
    const transport = {
        hasMarker: async (_target: unknown, marker: string) => markerVisible && delivered.some(body => body.includes(marker)),
        post: async (_target: unknown, body: string): Promise<'accepted' | 'rejected'> => {
            delivered.push(body);
            throw new Error('injected loss of successful GitHub response');
        },
    };
    const first = await reconcileIssueDispatchEffects({ database, transport });
    assert.equal(first.settled, 1);
    assert.equal(first.reports.errors, 1);
    assert.equal(first.reports.delivered, 0);
    assert.equal(await database('task_submissions').where({ id: 'submission' }).first('state').then(row => row?.state), 'failed');
    assert.match(delivered[0]!, /Available: 32 MiB; reserve: 2 GiB/);
    const hidden = await reconcileIssueDispatchEffects({ database, transport });
    assert.equal(hidden.reports.ambiguous, 1);
    markerVisible = true;
    const restart = await reconcileIssueDispatchEffects({ database, transport });
    assert.equal(restart.settled, 0);
    assert.equal(restart.reports.delivered, 1);
    assert.equal(delivered.length, 1);
    const row = await database('issue_dispatch_refusal_reports').where({ dispatch_id: identity.dispatch_id }).first('delivered_at');
    assert.ok(row?.delivered_at);
});

test('a refused child settles its dispatched submission and preserves historical plan rows', async () => {
    const { identity, parent } = await startDispatch();
    assert.equal(await ledger.completeParent(parent, [{ key: 'agent/base', payload: {} }]), true);
    await database('task_submissions').where({ id: 'submission' }).update({ dispatch_complete: true });
    let childId = '';
    await ledger.publishPending(async child => { childId = child.jobId; });
    const child = await ledger.admit(identity, childId, 'runner');
    assert.ok(child);
    const { bindProjectedDispatchTask } = await import('../src/services/issueDispatchProjection.js');
    assert.equal(await bindProjectedDispatchTask(ledger, child, 'owned-task'), true);
    assert.equal(await ledger.finish(child, 'refused', 'disk reserve unavailable'), true);
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.equal(await database('task_submissions').where({ id: 'submission' }).first('state').then(row => row?.state), 'failed');
    assert.equal(await database('plan_issues').where({ id: 1 }).first('task_id').then(row => row?.task_id), 'historical');
});

test('webhook and polling intake use the same receipt for an applied GitHub trigger', async () => {
    const { githubDispatchIdentity, reserveIssueIngress } = await import('../src/services/issueDispatchIngress.js');
    const data = { repoOwner: 'Org', repoName: 'Repo', number: 17 };
    const accepted = await reserveIssueIngress(ledger, {
        issueId: 456, observedGeneration: 0, source: { kind: 'label', timelineEvent: '12345' }, data,
    });
    assert.equal(accepted.outcome, 'accepted');
    const parent = await ledger.admit(accepted.identity, accepted.jobId, 'matrix');
    assert.ok(parent);
    await ledger.finish(parent, 'failed', 'test failure');
    assert.equal(await settleProjectedDispatch(ledger, accepted.identity), true);
    const observedGeneration = await ledger.readGeneration(githubDispatchIdentity(456));
    const replay = await reserveIssueIngress(ledger, {
        issueId: 456, observedGeneration, source: { kind: 'label', timelineEvent: '12345' },
        data: { ...data, repoOwner: 'Renamed' },
    });
    assert.deepEqual(replay, { ...accepted, outcome: 'replay' });
    const newTrigger = await reserveIssueIngress(ledger, {
        issueId: 456, observedGeneration, source: { kind: 'label', timelineEvent: '12346' }, data,
    });
    assert.equal(newTrigger.outcome, 'accepted');
    assert.equal(newTrigger.identity.generation, observedGeneration + 1);
});

test('the daemon’s durable intake converges when webhook and poll see the same GitHub label', async () => {
    const { issueNumber } = scope;
    let timelineEvent = 900;
    const auth = await mock.module('../src/auth/githubAuth.js', { namedExports: {
        getAuthenticatedOctokit: async () => ({
            request: async (route: string) => route.endsWith('/timeline')
                ? { headers: {}, data: [{ id: timelineEvent, event: 'labeled', actor: { id: 21, login: 'author' }, label: { name: 'AI' } }] }
                : { data: { state: 'open', labels: [{ name: 'AI' }] } },
        }),
    } });
    const authorization = await mock.module('../src/daemon/issueTriggerAuthorization.js', { namedExports: {
        isAuthorizedIssueTriggerActor: (login: string) => login === 'author',
    } });
    try {
        const { admitDurableDetectedIssue, isDurableIssueTriggerStillCurrent } = await import('../src/daemon/durableIssueDetection.js');
        const issue = {
            id: 123, number: issueNumber, title: 'Test', url: '', repoOwner: 'unrelated', repoName: 'test',
            labels: ['AI'], createdAt: '', updatedAt: '', triggeredBy: 'author', triggeredById: '21',
        };
        const target = { trigger: 'AI', triggers: ['AI'] };
        const redis = { get: async () => null };
        const first = await admitDurableDetectedIssue(database, redis, { ...issue, source: 'webhook' }, target);
        assert.equal(first.status, 'accepted');
        const second = await admitDurableDetectedIssue(database, redis, { ...issue, source: 'polling' }, target);
        assert.deepEqual(second, { status: 'ignored', reason: 'dispatch_replay' });
        const [slot] = await ledger.unsettled();
        assert.ok(slot);
        const job = await database('issue_dispatch_jobs').where({ dispatch_id: slot.dispatch_id }).first('payload', 'id');
        assert.ok(job);
        const stored = JSON.parse(job.payload);
        assert.equal(stored.durableTriggerEventId, '900');
        assert.equal(await isDurableIssueTriggerStillCurrent(stored), true);
        timelineEvent = 901;
        assert.equal(await isDurableIssueTriggerStillCurrent(stored), false);
    } finally {
        authorization.restore();
        auth.restore();
    }
});

test('initial submission ownership and queue state change in the same reservation', async () => {
    await database('task_submissions').where({ id: 'submission' }).update({ state: 'issue_created', dispatch_claim: 'exact-claim' });
    const data = { repoOwner: 'org', repoName: 'repo', number: 17 };
    const { reserveIssueIngress } = await import('../src/services/issueDispatchIngress.js');
    const req = { issueId: 321, observedGeneration: 0, source: { kind: 'submission' as const, submissionId: 'submission' }, data };
    await assert.rejects(reserveIssueIngress(ledger, {
        ...req, occurrence: { submission: { id: 'submission', initialClaim: 'stale-claim' } },
    }), /Submission changed/);
    assert.deepEqual(await ledger.unsettled(), []);
    const accepted = await reserveIssueIngress(ledger, {
        ...req, occurrence: { submission: { id: 'submission', initialClaim: 'exact-claim' } },
    });
    assert.equal(accepted.outcome, 'accepted');
    assert.deepEqual(await database('task_submissions').where({ id: 'submission' }).first('state', 'dispatch_claim', 'issue_dispatch_id'),
        { state: 'queued', dispatch_claim: null, issue_dispatch_id: accepted.identity.dispatch_id });
    assert.deepEqual(await reserveIssueIngress(ledger, {
        ...req, occurrence: { submission: { id: 'submission', initialClaim: 'another-attempt' } },
    }), { ...accepted, outcome: 'replay' });
});

test('plan start rejects a prepared occurrence when it changed before the reservation', async () => {
    const data = { repoOwner: 'org', repoName: 'repo', number: 17 };
    const { reserveIssueIngress } = await import('../src/services/issueDispatchIngress.js');
    const input = {
        issueId: 123, observedGeneration: 0, source: { kind: 'plan' as const, occurrenceId: 'plan-revision' }, data,
        occurrence: { plan: { id: 2, draftId: 'active', taskId: null, updatedAt: '2026-12-11 10:00:00', startProcessing: true } },
    };
    await database('plan_issues').where({ id: 2 }).update({ status: 'pending', updated_at: '2026-12-11 11:00:00' });
    await assert.rejects(reserveIssueIngress(ledger, input), /Plan issue changed/);
    assert.deepEqual(await ledger.unsettled(), []);
    input.occurrence.plan.updatedAt = '2026-12-11 11:00:00';
    const accepted = await reserveIssueIngress(ledger, input);
    assert.equal(accepted.outcome, 'accepted');
    assert.deepEqual(await database('plan_issues').where({ id: 2 }).first('status', 'issue_dispatch_id'),
        { status: 'processing', issue_dispatch_id: accepted.identity.dispatch_id });
});

test('refusing a retry before it creates a task fails the exact original submission', async () => {
    await database('task_submissions').where({ id: 'submission' }).update({
        state: 'failed', task_id: 'prior-failed-task', latest_task_id: 'prior-failed-task',
    });
    const retry = await reserveProjectedDispatch(ledger, {
        issue: 'github/123#17', jobPrefix: 'issue-org-repo-17', requestKey: 'explicit-retry', observedGeneration: 0,
        intent: {}, parentPayload: {},
    }, { repository, issueNumber, submission: { id: 'submission', retryOfTask: 'prior-failed-task' } });
    assert.equal(retry.outcome, 'accepted');
    const parent = await ledger.admit(retry.identity, retry.jobId, 'matrix');
    assert.ok(parent);
    assert.equal(await ledger.finish(parent, 'refused', 'bytes exhausted'), true);
    assert.equal(await settleProjectedDispatch(ledger, retry.identity), true);
    const submission = await database('task_submissions').where({ id: 'submission' }).first();
    assert.equal(submission?.state, 'failed');
    assert.equal(submission?.latest_task_id, 'prior-failed-task');
    assert.match(submission?.error, /working-copy disk/);
    assert.equal(submission?.issue_dispatch_id, null);
});
