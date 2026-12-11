import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import knex from 'knex';
import { closeConnection } from '../src/db/connection.js';
import { prepareDurableSubmissionRelabel } from '../src/daemon/durableSubmissionRelabel.js';
import type { TaskSubmission } from '../src/services/taskSubmissionService.js';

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
        timelineEvent: id, triggers: ['AI'], octokit: { request: async () => ({ data: history }) } as never,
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
