import assert from 'node:assert/strict';
import test, { after, beforeEach, mock } from 'node:test';
import knex from 'knex';
import { up as createPullRequestState } from '../src/db/migrations/20260829010000_add_notification_pull_request_state.js';
import { up as createReviewScores } from '../src/db/migrations/20261006000000_create_review_scores.js';
import { up as queueEpicMode } from '../src/db/migrations/20261003020000_add_epic_queue_use_epic.js';
import { up as createQueues } from '../src/db/migrations/20261003000000_add_epic_execution_queues.js';
import { up as queueIssueStates } from '../src/db/migrations/20261112130000_add_epic_queue_issue_states.js';
import { up as createEvents } from '../src/db/migrations/20261112160000_create_repository_events.js';
import { up as blockedEvents } from '../src/db/migrations/20261113000000_add_epic_queue_blocked_events.js';
import { up as createLedger } from '../src/db/migrations/20261211000000_create_issue_dispatch_ledger.js';
import { up as guardEffects } from '../src/db/migrations/20261211002000_guard_issue_dispatch_effects.js';
import { up as createParkedPlans } from '../src/db/migrations/20261211008000_remember_parked_dispatch_plans.js';
import { up as createPlanRefreshes } from '../src/db/migrations/20261211006000_refresh_settled_dispatch_plans.js';
import { up as createProjectedLabelReceipts } from '../src/db/migrations/20261211003000_remember_projected_issue_labels.js';
import { up as refusalReceipts } from '../src/db/migrations/20261211009000_attest_refusal_non_delivery.js';
import { up as linkOccurrences } from '../src/db/migrations/20261211001000_link_issue_dispatch_occurrences.js';
import { issueDispatchLedger } from '../src/queue/issueDispatchLedger.js';

const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await mock.module('../src/db/connection.js', { namedExports: { db: database } });
await mock.module('../src/utils/eventPublisher.js', { namedExports: { getEventPublisher: () => ({ publishActivity: async () => true }) } });
await mock.module('../src/config/planIssueDefaults.js', { namedExports: { resolvePlanIssueDefaultSelection: async () => ({}) } });
const { projectDispatchOccurrences, reserveProjectedDispatch, settleProjectedDispatch } = await import('../src/services/issueDispatchProjection.js');
const { recordPullRequestOutcome } = await import('../src/services/reviewScoreStore.js');
const { setEpicQueueBlockedEventDelivery } = await import('../src/services/taskPlanning/epicQueueBlockedEvents.js');
const previous = setEpicQueueBlockedEventDelivery(async () => {});
after(async () => { setEpicQueueBlockedEventDelivery(previous); await database.destroy(); });

await database.schema.createTable('task_drafts', table => { table.text('draft_id').primary(); table.text('status').defaultTo('executed'); table.text('context_config'); });
await database.schema.createTable('plan_issues', table => {
    table.increments('id'); table.text('draft_id'); table.text('repository'); table.integer('issue_number');
    table.text('status'); table.text('task_id'); table.timestamp('updated_at'); table.integer('pr_number'); table.text('model_name');
});
await database.schema.createTable('task_submissions', table => {
    table.text('id').primary(); table.text('repository'); table.integer('issue_number');
    table.text('state'); table.boolean('dispatch_complete'); table.text('task_id'); table.text('latest_task_id');
    table.text('dispatch_claim'); table.text('error');
});
for (const migration of [createPullRequestState, createReviewScores, createQueues, queueEpicMode, queueIssueStates, createEvents, blockedEvents, createLedger, linkOccurrences, guardEffects, refusalReceipts, createProjectedLabelReceipts, createPlanRefreshes, createParkedPlans]) await migration(database);

const repository = 'org/repo';
const issueNumber = 17;
const scope = {
    repository, issueNumber,
    plan: { id: 2, draftId: 'active', taskId: null, epic: { executionId: 'epic-active', position: 0, dispatchedAt: 20 } },
    submission: { id: 'submission' },
};
const ledger = issueDispatchLedger(database, () => 1000);

beforeEach(async () => {
    await database('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'durable' });
    for (const table of ['issue_dispatch_parked_plans', 'notification_pull_request_state', 'issue_dispatch_plan_refreshes', 'issue_dispatch_refusal_receipts', 'issue_dispatch_refusal_reports', 'issue_dispatch_label_receipts', 'issue_dispatch_jobs', 'issue_dispatch', 'issue_dispatch_attempts', 'epic_queue_blocked_events',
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
    await database('plan_issues').where({ id: 1 }).update({ status: 'closed' });
    await database('plan_issues').where({ id: 2 }).update({ status: 'pending', updated_at: '2026-12-11 12:00:00' });
    await database('epic_execution_queues').delete();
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
    const noSubmission = await mock.module('../src/services/taskSubmissionService.js', { namedExports: {
        findIssueSubmission: async () => undefined,
    } });
    const noRelabel = await mock.module('../src/daemon/durableSubmissionRelabel.js', { namedExports: {
        prepareDurableSubmissionRelabel: async () => { throw new Error('ordinary label unexpectedly prepared a submission retry'); },
    } });
    try {
        const { admitDurableDetectedIssue, isDurableIssueTriggerStillCurrent } = await import('../src/daemon/durableIssueDetection.js');
        const issue = {
            id: 123, number: issueNumber, title: 'Test', url: '', repoOwner: 'Org', repoName: 'Repo',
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
        assert.deepEqual(await database('plan_issues').orderBy('id').select('status', 'issue_dispatch_id'), [
            { status: 'closed', issue_dispatch_id: null }, { status: 'processing', issue_dispatch_id: slot.dispatch_id },
        ]);
        assert.equal((await database('task_submissions').first()).issue_dispatch_id, null);
        const job = await database('issue_dispatch_jobs').where({ dispatch_id: slot.dispatch_id }).first('payload', 'id');
        assert.ok(job);
        const stored = JSON.parse(job.payload);
        assert.equal(stored.durableTriggerEventId, '900');
        assert.equal(await isDurableIssueTriggerStillCurrent(stored), true);
        timelineEvent = 901;
        assert.equal(await isDurableIssueTriggerStillCurrent(stored), false);
        const parent = await ledger.admit(slot, job.id, 'parent');
        assert.ok(parent);
        await ledger.completeParent(parent, [{ key: 'agent/base', payload: {} }]);
        const childRow = await database('issue_dispatch_jobs').where({ dispatch_id: slot.dispatch_id, kind: 'execution' }).first('id');
        const child = await ledger.admit(slot, childRow.id, 'worker');
        assert.ok(child);
        const { bindProjectedDispatchTask } = await import('../src/services/issueDispatchProjection.js');
        assert.equal(await bindProjectedDispatchTask(ledger, child, 'manual-plan-task'), true);
        await ledger.finish(child, 'completed', 'complete_with_pr:88');
        assert.equal(await settleProjectedDispatch(ledger, slot), true);
        assert.deepEqual(await database('plan_issues').orderBy('id').select('status', 'task_id', 'pr_number'), [
            { status: 'closed', task_id: 'historical', pr_number: null },
            { status: 'under_review', task_id: 'manual-plan-task', pr_number: 88 },
        ]);

    } finally {
        noRelabel.restore();
        noSubmission.restore();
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
        occurrence: { plan: { id: 2, draftId: 'active', taskId: null, updatedAt: '2026-12-11 10:00:00', startProcessing: true, settings: { model_name: 'selected' } } },
    };
    await database('plan_issues').where({ id: 2 }).update({ status: 'pending', updated_at: '2026-12-11 11:00:00' });
    await assert.rejects(reserveIssueIngress(ledger, input), /requires its exact claim/);
    await database('epic_execution_queue_issues').where({ draft_id: 'active' }).update({ state: 'pending', dispatched_at: null });
    await assert.rejects(reserveIssueIngress(ledger, input), /Plan issue changed/);
    assert.deepEqual(await ledger.unsettled(), []);
    assert.equal((await database('plan_issues').where({ id: 2 }).first()).model_name, null);
    input.occurrence.plan.updatedAt = '2026-12-11 11:00:00';
    const accepted = await reserveIssueIngress(ledger, input);
    assert.equal(accepted.outcome, 'accepted');
    assert.deepEqual(await database('plan_issues').where({ id: 2 }).first('status', 'issue_dispatch_id'),
        { status: 'processing', issue_dispatch_id: accepted.identity.dispatch_id });
    assert.deepEqual(await database('plan_issues').orderBy('id').pluck('model_name'), [null, 'selected']);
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


test('a producer prepared before rollback cannot admit after the mode changed', async () => {
    const { reserveIssueIngress } = await import('../src/services/issueDispatchIngress.js');
    const data = { repoOwner: 'org', repoName: 'repo', number: 17 };
    const observedGeneration = await ledger.readGeneration('github/issue/777');
    await database('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'transition' });
    await assert.rejects(reserveIssueIngress(ledger, {
        issueId: 777, observedGeneration, data, source: { kind: 'label', timelineEvent: '12345' },
    }), /not in durable mode/);
    assert.deepEqual(await ledger.unsettled(), []);
    assert.equal(await database('issue_dispatch_attempts').first(), undefined);
});

async function matrix() {
    const { identity, parent } = await startDispatch();
    assert.equal(await ledger.completeParent(parent, ['a', 'b'].map(key => ({ key, payload: {} }))), true);
    const jobs = await database('issue_dispatch_jobs').where({ dispatch_id: identity.dispatch_id, kind: 'execution' }).orderBy('execution_key');
    const [a, b] = await Promise.all(jobs.map(job => ledger.admit(identity, job.id, job.id)));
    assert.ok(a && b);
    return { identity, a, b };
}

test('the first failed matrix child cannot close either plan; the successful sibling links just the exact PR', async () => {
    const { identity, a, b } = await matrix();
    const { linkPRToPlanIssue, findPlanIssueByRepoAndNumber } = await import('../src/config/planIssueManager.js');
    assert.equal(await ledger.finish(a, 'failed', 'claude_processing_failed'), true);
    assert.equal(await settleProjectedDispatch(ledger, identity), false);
    assert.equal((await database('plan_issues').where({ id: 2 }).first()).status, 'processing');
    // A prior closed PR can remain on a reprocessed row. New active review wins once.
    await database('plan_issues').where({ id: 2 }).update({ pr_number: 71 });
    await linkPRToPlanIssue('ORG/repo', issueNumber, 72, identity.dispatch_id);
    await linkPRToPlanIssue(repository, issueNumber, 73, identity.dispatch_id);
    assert.equal((await findPlanIssueByRepoAndNumber(repository, issueNumber, { durableDispatchId: identity.dispatch_id, throwOnError: true }))?.pr_number, 72);
    assert.equal(await ledger.finish(b, 'completed', 'complete_with_pr'), true);
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    await linkPRToPlanIssue(repository, issueNumber, 74, identity.dispatch_id);
    assert.deepEqual(await database('plan_issues').orderBy('id').select('status', 'pr_number'), [
        { status: 'processing', pr_number: null }, { status: 'under_review', pr_number: 72 },
    ]);
    assert.equal(await findPlanIssueByRepoAndNumber(repository, issueNumber, { durableDispatchId: identity.dispatch_id }), null);
    // The existing unversioned API remains compatible for legacy queue jobs.
    await linkPRToPlanIssue(repository, issueNumber, 200);
    assert.deepEqual(await database('plan_issues').orderBy('id').pluck('pr_number'), [200, 200]);
});

test('only all-final execution failures close the exact active plan row', async () => {
    const { identity, a, b } = await matrix();
    await ledger.finish(a, 'failed', 'claude_processing_failed');
    await ledger.finish(b, 'failed', 'claude_processing_failed');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.deepEqual(await database('plan_issues').orderBy('id').pluck('status'), ['processing', 'closed']);
});

test('a verified close before the parent starts the matrix settles the plan instead of parking the epic', async () => {
    const { identity, parent } = await startDispatch();
    await ledger.finish(parent, 'failed', 'cancelled_issue_closed');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.deepEqual(await database('plan_issues').orderBy('id').pluck('status'), ['processing', 'closed']);
    assert.equal((await database('epic_execution_queue_issues').first()).blocked_kind, null);
});

test('a stale parent trigger alone cannot close its plan', async () => {
    const { identity, parent } = await startDispatch();
    await ledger.finish(parent, 'failed', 'intent_not_current');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.deepEqual(await database('plan_issues').orderBy('id').pluck('status'), ['processing', 'pending']);
    assert.equal((await database('epic_execution_queue_issues').first()).blocked_kind, 'dispatch_failed');
});

test('issue closed during dispatch settles the exact plan after preflight, without a retry hold', async () => {
    const { identity, parent } = await startDispatch();
    assert.ok(await ledger.completeParent(parent, [{ key: 'agent/base', payload: {} }]));
    const child = await database('issue_dispatch_jobs').where({ dispatch_id: identity.dispatch_id, kind: 'execution' }).first('id');
    const owner = await ledger.admit(identity, child.id, 'preflight');
    assert.ok(owner);
    // The withdrawal guard binds its task to the job, not to the plan. There
    // will be no execution or task-level reconciliation to close this row.
    assert.ok(await ledger.beginEffects(owner));
    assert.ok(await ledger.bindTask(owner, 'withdrawn-task'));
    assert.ok(await ledger.finish(owner, 'failed', 'preflight: cancelled_issue_closed'));
    assert.equal(await settleProjectedDispatch(issueDispatchLedger(database), identity), true);
    assert.deepEqual(await database('plan_issues').orderBy('id').select('status', 'task_id', 'issue_dispatch_id'), [
        { status: 'processing', task_id: 'historical', issue_dispatch_id: null },
        { status: 'closed', task_id: null, issue_dispatch_id: null },
    ]);
    assert.deepEqual(await database('issue_dispatch_plan_refreshes').pluck('draft_id'), ['active']);
    assert.deepEqual(await database('epic_execution_queue_issues').first('state', 'blocked_kind'), { state: 'dispatched', blocked_kind: null });
    assert.deepEqual(await database('epic_queue_blocked_events'), []);
    assert.deepEqual(await database('task_submissions').first('state', 'issue_dispatch_id'), { state: 'failed', issue_dispatch_id: null });
    assert.deepEqual(await ledger.unsettled(), []);
});

test('a live issue closure is terminal with other final execution failures but never before the last sibling', async () => {
    const { identity, a, b } = await matrix();
    await ledger.finish(a, 'failed', 'cancelled_issue_closed');
    assert.equal(await settleProjectedDispatch(ledger, identity), false);
    assert.equal((await database('plan_issues').where({ id: 2 }).first()).status, 'processing');
    await ledger.finish(b, 'failed', 'claude_processing_failed');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.deepEqual(await database('plan_issues').orderBy('id').pluck('status'), ['processing', 'closed']);
});

test('a PR published by a sibling takes precedence over a close withdrawal', async () => {
    const { identity, a, b } = await matrix();
    await ledger.finish(a, 'failed', 'preflight: cancelled_issue_closed');
    await ledger.finish(b, 'completed', 'complete_with_pr:81');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.deepEqual(await database('plan_issues').where({ id: 2 }).first('status', 'pr_number'), { status: 'under_review', pr_number: 81 });
});

test('label removal and manual cancellation are not evidence of issue closure', async () => {
    const { identity, a, b } = await matrix();
    await ledger.finish(a, 'failed', 'preflight: cancelled_label_removed');
    await ledger.finish(b, 'failed', 'preflight: cancelled_by_user');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.equal((await database('plan_issues').where({ id: 2 }).first()).status, 'pending');
    assert.equal((await database('epic_execution_queue_issues').first()).blocked_kind, 'dispatch_failed');
});

test('a late successful no-change sibling wins over a blocker; its exact queued plan merges on settlement', async () => {
    const { identity, a, b } = await matrix();
    await ledger.finish(a, 'failed', 'blocked');
    assert.equal(await settleProjectedDispatch(ledger, identity), false);
    assert.equal((await database('epic_execution_queue_issues').first()).blocked_kind, null);
    await ledger.finish(b, 'completed', 'no_change_completed');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.deepEqual(await database('plan_issues').orderBy('id').pluck('status'), ['processing', 'merged']);
    assert.equal((await database('epic_execution_queue_issues').first()).blocked_kind, null);
});

test('a blocked matrix holds the exact epic, without closing the plan or erasing history', async () => {
    const { identity, a, b } = await matrix();
    await ledger.finish(a, 'failed', 'blocked');
    await ledger.finish(b, 'failed', 'claude_processing_failed');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.equal((await database('epic_execution_queue_issues').first()).blocked_kind, 'agent_blocked');
    assert.deepEqual(await database('plan_issues').orderBy('id').pluck('status'), ['processing', 'processing']);
});

test('replaced plan task or epic occurrence fences stale PR linkage and matrix settlement', async () => {
    const { identity, a, b } = await matrix();
    const { linkPRToPlanIssue } = await import('../src/config/planIssueManager.js');
    await database('plan_issues').where({ id: 2 }).update({ task_id: 'newer-task' });
    await linkPRToPlanIssue(repository, issueNumber, 81, identity.dispatch_id);
    assert.equal((await database('plan_issues').where({ id: 2 }).first()).pr_number, null);
    await database('plan_issues').where({ id: 2 }).update({ task_id: null });
    await database('epic_execution_queue_issues').update({ dispatched_at: 21 });
    await linkPRToPlanIssue(repository, issueNumber, 82, identity.dispatch_id);
    await ledger.finish(a, 'completed', 'no_change_auto_merge');
    await ledger.finish(b, 'failed', 'blocked');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.deepEqual(await database('plan_issues').where({ id: 2 }).first('pr_number', 'status'), { pr_number: null, status: 'processing' });
    assert.equal((await database('epic_execution_queue_issues').first()).blocked_kind, null);
});

test('draft refresh survives restart, retains a silently failed refresh, then acknowledges current status', async () => {
    const { identity, a, b } = await matrix();
    await ledger.finish(a, 'completed', 'no_change_completed');
    await ledger.finish(b, 'completed', 'no_change_auto_merge');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.deepEqual(await database('issue_dispatch_plan_refreshes').pluck('draft_id'), ['active']);
    const { refreshSettledDispatchPlans } = await import('../src/services/issueDispatchRecovery.js');
    assert.equal(await refreshSettledDispatchPlans(database, () => 10, 5, async () => {}), 0);
    assert.equal((await database('issue_dispatch_plan_refreshes').first()).checked_at, 10);
    assert.equal(await refreshSettledDispatchPlans(database, () => 11, 5, async draftId => {
        await database('task_drafts').where({ draft_id: draftId }).update({ status: 'merged' });
    }), 1);
    assert.deepEqual(await database('issue_dispatch_plan_refreshes'), []);
    assert.equal((await database('task_drafts').where({ draft_id: 'history' }).first()).status, 'executed');
});

test('a late successful no-change child never supersedes a sibling with a published PR', async () => {
    const { identity, a, b } = await matrix();
    // Even if a PR linkage write itself was interrupted, positive evidence of a published PR wins.
    await ledger.finish(a, 'completed', 'partial_with_pr:81');
    await ledger.finish(b, 'completed', 'no_change_auto_merge');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.deepEqual(await database('plan_issues').orderBy('id').select('status', 'pr_number'), [
        { status: 'processing', pr_number: null }, { status: 'under_review', pr_number: 81 },
    ]);
});

test('no-change publication survives slot release, but a new generation fences it even before Redis admission', async () => {
    const { currentNoChangeDispatch } = await import('../../../src/jobs/noChangeDispatchGeneration.js');
    const { identity, parent } = await startDispatch();
    const issue = { repoOwner: 'ORG', repoName: 'Repo', number: issueNumber };
    assert.equal(await currentNoChangeDispatch(issue, identity.dispatch_id, database), true);
    assert.equal(await currentNoChangeDispatch({ ...issue, number: issueNumber + 1 }, identity.dispatch_id, database), false);
    await ledger.finish(parent, 'completed');
    await settleProjectedDispatch(ledger, identity);
    assert.equal(await currentNoChangeDispatch(issue, identity.dispatch_id, database), true);
    const next = await reserveProjectedDispatch(ledger, {
        issue: identity.issue, observedGeneration: identity.generation, jobPrefix: 'issue-17',
        requestKey: 'trigger-2', intent: {}, parentPayload: {},
    }, { repository, issueNumber });
    assert.equal(next.outcome, 'accepted');
    assert.equal(await currentNoChangeDispatch(issue, identity.dispatch_id, database), false);
});

test('a sole parent terminal exception releases only its plan for retry and records the exact epic failure', async () => {
    const { identity, parent } = await startDispatch();
    await ledger.finish(parent, 'failed', 'exception: queue lifecycle failed');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.deepEqual(await database('plan_issues').orderBy('id').pluck('status'), ['processing', 'pending']);
    assert.equal((await database('epic_execution_queue_issues').first()).blocked_kind, 'dispatch_failed');
    assert.deepEqual(await database('issue_dispatch_refusal_reports'), [], 'not a disk refusal');
});

test('a verified merge received before the first durable link settles only that bound occurrence', async () => {
    const { identity, a, b } = await matrix();
    await recordPullRequestOutcome(database, {
        repository: 'ORG/Repo', prNumber: 81, action: 'closed', merged: true, mergedAt: '2026-12-11T12:00:00Z',
    });
    // The webhook had no plan PR association yet. The journal and merge marker
    // are still available when the worker settles the verified PR number.
    assert.equal((await database('plan_issues').where({ id: 2 }).first()).pr_number, null);
    await ledger.finish(a, 'completed', 'complete_with_pr:81');
    await ledger.finish(b, 'failed', 'claude_processing_failed');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.deepEqual(await database('plan_issues').orderBy('id').select('status', 'pr_number'), [
        { status: 'processing', pr_number: null }, { status: 'merged', pr_number: 81 },
    ]);
    assert.deepEqual(await database('issue_dispatch_plan_refreshes').pluck('draft_id'), ['active']);
});

test('a stale unmerged close received after a reopen is not proof of terminal PR state', async () => {
    const { identity, a, b } = await matrix();
    const closed = { repository, prNumber: 81, action: 'closed' as const, merged: false, closedAt: '2026-12-11T12:00:00Z' };
    await recordPullRequestOutcome(database, closed);
    await recordPullRequestOutcome(database, { ...closed, action: 'reopened' });
    await recordPullRequestOutcome(database, closed);
    assert.equal((await database('notification_pull_request_state').first()).outcome, 'closed', 'the mirror can contain reordered events');
    await recordPullRequestOutcome(database, {
        repository: 'other/repo', prNumber: 81, action: 'closed', merged: true, mergedAt: '2026-12-11T12:00:00Z',
    });
    await ledger.finish(a, 'completed', 'complete_with_pr:81');
    await ledger.finish(b, 'failed', 'claude_processing_failed');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.deepEqual(await database('plan_issues').where({ id: 2 }).first('status', 'pr_number'),
        { status: 'under_review', pr_number: 81 });
});

test('an already-linked PR wins over a different sibling PR that merged', async () => {
    const { identity, a, b } = await matrix();
    const { linkPRToPlanIssue } = await import('../src/config/planIssueManager.js');
    await linkPRToPlanIssue(repository, issueNumber, 72, identity.dispatch_id);
    await recordPullRequestOutcome(database, {
        repository, prNumber: 81, action: 'closed', merged: true, mergedAt: '2026-12-11T12:00:00Z',
    });
    await ledger.finish(a, 'completed', 'complete_with_pr:81');
    await ledger.finish(b, 'completed', 'complete_with_pr:72');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.deepEqual(await database('plan_issues').where({ id: 2 }).first('status', 'pr_number'),
        { status: 'under_review', pr_number: 72 });
});

test('the exact first link to an already-merged PR converges from the journal even if the mirror row is absent', async () => {
    const { identity, a, b } = await matrix();
    const { linkPRToPlanIssue } = await import('../src/config/planIssueManager.js');
    await recordPullRequestOutcome(database, {
        repository, prNumber: 81, action: 'closed', merged: true, mergedAt: '2026-12-11T12:00:00Z',
    });
    await database('notification_pull_request_state').delete();
    await linkPRToPlanIssue(repository, issueNumber, 81, identity.dispatch_id);
    assert.equal((await database('plan_issues').where({ id: 2 }).first()).status, 'under_review');
    await ledger.finish(a, 'completed', 'complete_with_pr:81');
    await ledger.finish(b, 'completed', 'complete_with_pr:82');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.deepEqual(await database('plan_issues').where({ id: 2 }).first('status', 'pr_number'),
        { status: 'merged', pr_number: 81 });
});

test('the immutable merge marker remains authoritative after journal pruning and stale lifecycle deliveries', async () => {
    const { identity, a, b } = await matrix();
    const merged = { repository, prNumber: 81, action: 'closed' as const, merged: true, mergedAt: '2026-12-11T12:00:00Z' };
    await recordPullRequestOutcome(database, merged);
    await recordPullRequestOutcome(database, { ...merged, merged: false, action: 'reopened' });
    await recordPullRequestOutcome(database, { ...merged, merged: false, closedAt: '2026-12-11T11:00:00Z' });
    await database('repository_events').delete();
    assert.equal((await database('notification_pull_request_state').first()).outcome, 'closed');
    await ledger.finish(a, 'completed', 'complete_with_pr:81');
    await ledger.finish(b, 'failed', 'claude_processing_failed');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.deepEqual(await database('plan_issues').where({ id: 2 }).first('status', 'pr_number'),
        { status: 'merged', pr_number: 81 });
});

test('manual label plans fail closed on ambiguity or an unverified epic base', async () => {
    const { prepareDurableManualPlan } = await import('../src/daemon/durableManualPlanStart.js');
    const withoutBase = { repository, issueNumber, labels: ['AI'] };
    assert.equal(await prepareDurableManualPlan(database, withoutBase), null, 'two active plans are ambiguous');
    await database('plan_issues').where({ id: 1 }).update({ status: 'closed' });
    assert.equal(await prepareDurableManualPlan(database, withoutBase), null, 'an epic cannot be routed to the default branch');
    await database('task_drafts').where({ draft_id: 'active' }).update({ context_config: JSON.stringify({ epicLabel: 'base-17-epic' }) });
    const good = { ...withoutBase, labels: ['AI', 'base-17-epic'] };
    const plan = await prepareDurableManualPlan(database, good);
    assert.deepEqual(plan?.occurrence?.plan.epic, scope.plan.epic);
    await database('epic_execution_queue_issues').where({ draft_id: 'active' }).update({ dispatched_at: 21 });
    const { reserveIssueIngress } = await import('../src/services/issueDispatchIngress.js');
    await assert.rejects(reserveIssueIngress(ledger, {
        issueId: 456, observedGeneration: 0, source: { kind: 'label', timelineEvent: '12345' },
        data: { repoOwner: 'org', repoName: 'repo', number: issueNumber }, ...plan!,
    }), /Manual plan occurrence changed/);
    assert.deepEqual(await ledger.unsettled(), []);
    assert.deepEqual(await database('plan_issues').pluck('issue_dispatch_id'), [null, null]);
});

test('completed blocked matrix journals its exact parked plan while releasing the slot', async () => {
    const { identity, a, b } = await matrix();
    const { bindProjectedDispatchTask } = await import('../src/services/issueDispatchProjection.js');
    await bindProjectedDispatchTask(ledger, a, 'failed-sibling');
    await bindProjectedDispatchTask(ledger, b, 'blocked-sibling');
    await ledger.finish(a, 'failed', 'claude_processing_failed');
    await ledger.finish(b, 'failed', 'blocked');
    assert.equal(await settleProjectedDispatch(ledger, identity), true);
    assert.deepEqual(await ledger.unsettled(), []);
    const plan = await database('plan_issues').where({ id: 2 }).first();
    assert.equal(plan.status, 'processing');
    assert.equal(plan.issue_dispatch_id, null);
    assert.deepEqual(await database('issue_dispatch_parked_plans').first(), {
        dispatch_id: identity.dispatch_id, plan_issue_id: 2, draft_id: 'active', task_id: 'failed-sibling',
        revision: String(plan.updated_at), reason: 'agent_blocked',
    });
});

test('only the verified bot’s trailing refusal marker settles a retry proof; uncertain copies never permit another POST', async t => {
    const { identity, parent } = await startDispatch();
    assert.equal(await ledger.finish(parent, 'refused', 'Available: 32 MiB; reserve: 2 GiB'), true);
    const { reconcileIssueDispatchEffects } = await import('../src/services/issueDispatchRecovery.js');
    const { inspectHeldRefusals, attestRefusalNotSent } = await import('../src/services/issueDispatchRefusalOutbox.js');
    const result = await reconcileIssueDispatchEffects({ database, transport: {
        hasMarker: async () => false, post: async () => { throw new Error('lost acknowledgement'); },
    } });
    assert.equal(result.reports.errors, 1);
    const [held] = await inspectHeldRefusals(database);
    assert.equal(await attestRefusalNotSent(database, { ...held, reference: 'incident-4' }), true);
    let posts = 0;
    const body = `disk refusal\r\n<!-- propr-dispatch-refusal:${identity.dispatch_id} -->\r\n`;
    const comment = { user: { login: 'other' }, body };
    t.mock.module('../src/auth/githubAuth.js', { namedExports: { getAuthenticatedOctokit: async () => ({
        paginate: async () => [comment], request: async () => { posts++; },
    }) } });
    t.mock.module('../src/daemon/configLoader.js', { namedExports: { detectVerifiedBotUsername: async () => 'app[bot]' } });
    assert.equal((await reconcileIssueDispatchEffects({ database })).reports.errors, 1);
    assert.equal((await inspectHeldRefusals(database))[0].claim, held.claim);
    comment.user.login = 'App[bot]';
    comment.body = `Previous message:\n${body}\n<!-- propr-dispatch-followup:other -->`;
    assert.equal((await reconcileIssueDispatchEffects({ database })).reports.errors, 1);
    assert.equal((await inspectHeldRefusals(database))[0].claim, held.claim);
    comment.body = body;
    assert.equal((await reconcileIssueDispatchEffects({ database })).reports.delivered, 1);
    assert.deepEqual(await inspectHeldRefusals(database), []);
    assert.equal(posts, 0);
});
