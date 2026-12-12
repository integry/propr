import assert from 'node:assert/strict';
import test, { after, type TestContext } from 'node:test';
import knex from 'knex';
import { closeConnection } from '../src/db/connection.js';
import { addCutoverLegacyFixture, dispatchMigrations } from './fixtures/issueDispatchCutover.js';
import { issueDispatchLedger } from '../src/queue/issueDispatchLedger.js';
import { reserveIssueIngress } from '../src/services/issueDispatchIngress.js';
import { bindProjectedDispatchTask, settleProjectedDispatch } from '../src/services/issueDispatchProjection.js';
import { prepareDurableSubmissionRelabel } from '../src/daemon/durableSubmissionRelabel.js';
import { findIssueSubmission, resumeTaskSubmission, type TaskSubmission } from '../src/services/taskSubmissionService.js';

// The production imports initialize the shared database as well as this test's local fixture.
after(closeConnection);

test('only a new ordered label after the exact terminal submission occurrence is eligible', async t => {
    const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    t.after(() => database.destroy());
    await database.schema.createTable('task_submissions', table => {
        table.text('id').primary(); table.boolean('dispatch_complete'); table.text('latest_task_id');
        table.text('retry_event_id'); table.text('issue_dispatch_id'); table.text('repository'); table.integer('issue_number');
    });
    await database.schema.createTable('task_history', table => {
        table.increments('history_id'); table.text('task_id'); table.text('state'); table.text('timestamp');
    });
    const earlier = '2026-12-11T12:05:28.000Z';
    const terminal = '2026-12-11T12:05:30.401Z';
    const submission = {
        id: 'existing', dispatch_complete: true, latest_task_id: 'failed-attempt', retry_event_id: '40',
        issue_dispatch_id: null, repository: 'org/repo', issue_number: 14,
    } as TaskSubmission;
    await database('task_submissions').insert(submission);
    await database('task_history').insert({ task_id: 'failed-attempt', state: 'failed', timestamp: terminal });
    const event = (id: number, created_at: string) => ({ id, created_at, event: 'labeled', label: { name: 'AI' } });
    let history = [event(40, earlier), event(41, '2026-12-11T12:05:30.000Z')];
    const retry = (id: string) => prepareDurableSubmissionRelabel(database, submission, {
        issueId: 14, timelineEvent: id, triggers: ['AI'], octokit: { request: async () => ({ data: history }) } as never,
    });
    assert.equal(await retry('40'), null, 'the same trigger is not a new request');
    const prepared = await retry('41');
    assert.ok(prepared, 'a different, ordered ID proves a new relabel even within the terminal second');
    assert.deepEqual(prepared.occurrence.submission, { id: 'existing', retryOfTask: 'failed-attempt' });
    await database.transaction(prepared.validate);
    history = [event(41, '2026-12-11T12:05:30.000Z')];
    assert.equal(await retry('41'), null, 'unverified timeline ordering must not start work');
    await database('task_submissions').where({ id: 'existing' }).update({ latest_task_id: 'another-attempt' });
    await assert.rejects(database.transaction(prepared.validate), /occurrence changed/);
});

async function refusedBeforeTask(t: TestContext, where: 'parent' | 'execution') {
    const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    t.after(() => database.destroy());
    await addCutoverLegacyFixture(database);
    await database.schema.alterTable('task_submissions', table => {
        table.boolean('dispatch_complete'); table.text('retry_event_id'); table.text('error'); table.text('extension_authorization');
    });
    for (const migration of dispatchMigrations) await migration.up(database);
    await database('issue_dispatch_mode').update({ mode: 'durable' });
    const data = { repoOwner: 'org', repoName: 'repo', number: 14 };
    await database('task_submissions').insert({
        id: 'existing', repository: 'org/repo', issue_number: 14, dispatch_claim: 'claim',
        state: 'issue_created', dispatch_complete: false, extension_authorization: 'initial-only',
    });
    const ledger = issueDispatchLedger(database, () => Date.parse('2026-12-11T12:05:30.401Z'));
    const first = await reserveIssueIngress(ledger, {
        issueId: 91, observedGeneration: 0, source: { kind: 'submission', submissionId: 'existing', generation: 0 }, data,
        occurrence: { submission: { id: 'existing', initialClaim: 'claim' } },
    });
    assert.equal(first.outcome, 'accepted');
    const parent = await ledger.admit(first.identity, first.jobId, first.jobId);
    assert.ok(parent);
    if (where === 'execution') {
        await ledger.recordProjectedLabel(parent, 'github-label:40');
        await ledger.completeParent(parent, [{ key: 'main', payload: {} }], async trx => {
            await trx('task_submissions').update({ dispatch_complete: true, retry_event_id: '40' });
        });
        const child = await database('issue_dispatch_jobs').where({ kind: 'execution' }).first();
        const owner = await ledger.admit(first.identity, child.id, child.id);
        assert.ok(owner);
        // Disk admission is *before* runChild and bindTask.
        assert.ok(await ledger.finish(owner, 'refused', 'disk pressure'));
    } else assert.ok(await ledger.finish(parent, 'refused', 'disk pressure'));
    assert.ok(await settleProjectedDispatch(ledger, first.identity));
    const submission = await database<TaskSubmission>('task_submissions').first();
    assert.ok(submission);
    assert.equal(submission.state, 'failed');
    assert.equal(submission.latest_task_id, null);
    const event = (id: number, second: number) => ({
        id, event: 'labeled', label: { name: 'AI' }, created_at: '2026-12-11T12:05:' + second + '.000Z',
    });
    const prepare = (history: ReturnType<typeof event>[], issueId = 91) => prepareDurableSubmissionRelabel(database, submission, {
        issueId, timelineEvent: String(history.at(-1)?.id), triggers: ['AI'], octokit: { request: async () => ({ data: history }) } as never,
    });
    const admit = (prepared: NonNullable<Awaited<ReturnType<typeof prepare>>>) => reserveIssueIngress(ledger, {
        issueId: 91, observedGeneration: 1, source: { kind: 'label', timelineEvent: '41' }, ...prepared,
        data: { ...data, durableTriggerEventId: '41' },
    });
    return { database, ledger, data, prepare, admit, event, first };
}

test('a fresh human relabel recovers the submitted issue when disk admission refused every child before task binding', async t => {
    const { database, ledger, data, prepare, admit, event, first } = await refusedBeforeTask(t, 'execution');
    const unchanged = await resumeTaskSubmission(database, 'existing', {
        createIssue: async () => assert.fail(), reconcileIssue: async () => assert.fail(), dispatch: async () => assert.fail(),
    });
    assert.equal(unchanged.state, 'failed', 'a replay of the original request is not a new trigger');
    assert.equal(await prepare([event(40, 28)]), null);
    assert.equal(await prepare([event(41, 31)]), null, 'missing consumed event');
    assert.equal(await prepare([event(40, 28), event(41, 29)]), null, 'before settlement');
    assert.equal(await prepare([event(40, 28), event(41, 31)], 92), null, 'different GitHub issue');
    const fresh = await prepare([event(40, 28), event(41, 31)]);
    assert.ok(fresh);
    const next = await admit(fresh);
    assert.equal(next.outcome, 'accepted');
    assert.equal(next.identity.generation, 2);
    assert.notEqual(next.jobId, first.jobId);
    assert.equal((await admit(fresh)).outcome, 'replay');
    const parent = await ledger.admit(next.identity, next.jobId, next.jobId);
    assert.ok(parent);
    await ledger.completeParent(parent, [{ key: 'main', payload: {} }]);
    const child = await database('issue_dispatch_jobs').where({ kind: 'execution', dispatch_id: next.identity.dispatch_id }).first();
    const owner = await ledger.admit(next.identity, child.id, child.id);
    assert.ok(owner);
    assert.ok(await bindProjectedDispatchTask(ledger, owner, 'first-real-task'));
    const row = await findIssueSubmission({ ...data, durableDispatchId: next.identity.dispatch_id, durableTriggerEventId: '41' }, database);
    assert.equal(row?.state, 'queued');
    assert.equal(row?.latest_task_id, 'first-real-task');
    assert.equal(row?.task_id, 'first-real-task');
    assert.equal(row?.extension_authorization, null, 'a label retry cannot inherit the original submitter’s write opt-in');
    assert.equal((await database('issue_dispatch_jobs').where({ dispatch_id: first.identity.dispatch_id, kind: 'execution' }).first()).state, 'refused');
});

test('a parent refusal needs an unambiguously newer label and rechecks the exact unclaimed row on admission', async t => {
    const { database, prepare, admit, event, first } = await refusedBeforeTask(t, 'parent');
    assert.equal(await prepare([event(41, 30)]), null, 'same second without an ordered receipt');
    const fresh = await prepare([event(41, 31)]);
    assert.ok(fresh);
    await database('task_submissions').update({ dispatch_claim: 'api-retry' });
    await assert.rejects(admit(fresh), /changed/);
    assert.equal((await database('issue_dispatch').first()).generation, 1);
    await database('task_submissions').update({ dispatch_claim: null });
    await database('issue_dispatch_refusal_reports').where({ dispatch_id: first.identity.dispatch_id }).delete();
    assert.equal(await prepare([event(41, 31)]), null, 'a failed submission alone is not refusal evidence');
    await assert.rejects(admit(fresh), /changed/);
});

test('a later generation prevents adoption of an older no-task refusal even when the failed submission is unchanged', async t => {
    const { ledger, data, prepare, event } = await refusedBeforeTask(t, 'execution');
    const fresh = await prepare([event(40, 28), event(41, 31)]);
    assert.ok(fresh);
    const other = await reserveIssueIngress(ledger, {
        issueId: 91, observedGeneration: 1, source: { kind: 'plugin', commandIntent: 'other' }, data,
    });
    assert.equal(other.outcome, 'accepted');
    const parent = await ledger.admit(other.identity, other.jobId, other.jobId);
    assert.ok(parent);
    await ledger.finish(parent, 'refused', 'disk pressure');
    await settleProjectedDispatch(ledger, other.identity);
    assert.equal(await prepare([event(40, 28), event(41, 31)]), null);
    await assert.rejects(reserveIssueIngress(ledger, {
        issueId: 91, observedGeneration: 2, source: { kind: 'label', timelineEvent: '41' }, data, ...fresh,
    }), /changed/);
});
