import assert from 'node:assert/strict';
import test from 'node:test';
import { database, postFollowup, request, state, useLiveQueue } from './taskFollowupFixture.js';

test('durable follow-up: exact source, atomic refusal and recovery of the original receipt', async t => {
    useLiveQueue(new Proxy({}, { get: () => { throw new Error('Redis is offline'); } }));
    t.after(() => useLiveQueue(null));
    await database('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'durable' });
    // Another attempt becomes current while GitHub is answering. The original task itself still says failed.
    state.onIssueRead = async () => {
        await database('tasks').insert({ task_id: 'newer', task_type: 'issue', repository: 'Integry/ProPR', issue_number: 14 });
        await database('task_history').insert({ task_id: 'newer', state: 'failed' });
        state.onIssueRead = undefined;
    };
    const send = (body: string, task = 'failed-issue-task') => postFollowup({ body }, task);
    assert.equal((await send('retry')).status, 409);
    assert.equal(await database('issue_dispatch_attempts').first(), undefined);
    // Durable ownership is not inferred from a now-stale BullMQ queue snapshot.
    state.existingJobs.push({ name: 'processGitHubIssue', data: { repoOwner: 'integry', repoName: 'propr', number: 14 } });
    const first = await send('retry', 'newer');
    assert.equal(first.status, 202, JSON.stringify(first.json));
    assert.equal(first.json.posted, false);
    const parent = await database('issue_dispatch_jobs').first();
    assert.equal(first.json.dispatchId, parent.dispatch_id, 'the response exposes the exact acceptance receipt before publication');
    const accepted = JSON.parse(parent.payload);
    assert.deepEqual(accepted.durableRouteLabels, ['AI', 'llm-claude-opus-5-5']);
    assert.equal(accepted.retryRequesterId, 'user-1');
    assert.deepEqual(accepted.durableFollowup, { body: 'retry' });
    assert.equal((await send('different request', 'newer')).status, 409);
    state.issueLabels = ['AI-done'];
    state.issueState = 'closed';
    const replay = (await send('retry', 'newer')).json;
    assert.equal(replay.jobId, first.json.jobId);
    assert.equal(replay.dispatchId, first.json.dispatchId);
    assert.equal(Number((await database('issue_dispatch_attempts').count('* as n').first())?.n), 1);
    assert.deepEqual(request.mock.calls.map(c => c.arguments[0]).filter(route => !route.startsWith('GET')), []);
});
