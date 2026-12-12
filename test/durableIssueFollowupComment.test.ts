import assert from 'node:assert/strict';
import test from 'node:test';
import type { Job } from 'bullmq';
import type { IssueJobData } from '@propr/core';
import { publishOwnedFollowup } from '../src/jobs/durableIssueFollowupComment.js';

function job() {
    return {
        data: { repoOwner: 'org', repoName: 'repo', number: 1, durableFollowup: { body: 'please retry' } } as IssueJobData,
        async updateData(next: IssueJobData) { this.data = next; },
    };
}

test('ambiguous POST and intermittent read failure never release or repost; authenticated read-back recovers', async () => {
    const j = job();
    let posts = 0;
    let read = 0;
    const run = () => publishOwnedFollowup(j as Job<IssueJobData>, 'attempt-1', {
        async read(_target, marker) {
            assert.equal(marker, '<!-- propr-dispatch-followup:attempt-1 -->');
            if (++read === 2) throw new Error('GitHub unavailable');
            return read === 4 ? 121 : undefined;
        },
        async post() { posts++; assert.equal(j.data.durableFollowup?.commentStarted, true); throw new Error('lost response'); },
    });
    assert.deepEqual([await run(), await run(), await run(), await run(), await run()], [false, false, false, true, true]);
    assert.equal(j.data.retryCommentId, 121);
    assert.equal(posts, 1);
});

test('a failed local checkpoint after a successful POST is not a POST rejection, even when it carries an HTTP status', async () => {
    const j = job();
    const save = j.updateData.bind(j);
    let fail = true;
    j.updateData = async data => {
        if (fail && data.retryCommentId) { fail = false; throw Object.assign(new Error('save failed'), { status: 403 }); }
        await save(data);
    };
    let posts = 0;
    let visible = false;
    const run = () => publishOwnedFollowup(j as Job<IssueJobData>, 'attempt', {
        read: async () => visible ? 122 : undefined,
        post: async () => { posts++; return 122; },
    });
    assert.equal(await run(), false);
    assert.equal(await run(), false);
    visible = true;
    assert.equal(await run(), true);
    assert.equal(posts, 1);
});

test('GitHub read-back requires this bot and the exact trailing marker, not byte-identical comment text', async t => {
    const j = job();
    const dispatchId = 'c60dbea2-1954-4aa3-8db6-bbcec3bab45e';
    const marker = `<!-- propr-dispatch-followup:${dispatchId} -->`;
    const body = `please retry\n\n${marker}`;
    const user = { login: 'ProPR[bot]' };
    const comments = [
        { id: 21, user: { login: 'someone-else' }, body },
        { id: 22, user, body: `please retry\n\n> ${marker}` },
        { id: 23, user, body: `${body} copied` },
        { id: 24, user, body: body.replace(dispatchId, dispatchId + '0') },
        // Another follow-up can quote this marker before appending its own.
        { id: 25, user, body: `${body}\n\n<!-- propr-dispatch-followup:other -->` },
    ];
    const paginate = t.mock.fn(async (_route: string, _input: unknown) => comments);
    const request = t.mock.fn(async (_route: string, _input: unknown) => { throw new Error('POST response lost'); });
    await t.mock.module('@propr/core', { namedExports: {
        getAuthenticatedOctokit: async () => ({ paginate, request }),
        detectVerifiedBotUsername: async () => 'propr[bot]',
    } });
    const run = () => publishOwnedFollowup(j as Job<IssueJobData>, dispatchId);
    assert.equal(await run(), false);
    assert.equal(await run(), false);
    assert.equal(j.data.retryCommentId, undefined);
    comments.push({ id: 26, user, body: `please retry\r\n\r\n${marker}\r\n` });
    assert.equal(await run(), true);
    assert.equal(j.data.retryCommentId, 26);
    assert.equal(await run(), true);
    const target = { owner: 'org', repo: 'repo', issue_number: 1 };
    assert.deepEqual(request.mock.calls.map(call => call.arguments), [
        ['POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...target, body }],
    ]);
    assert.equal(paginate.mock.calls.length, 3);
    for (const call of paginate.mock.calls) assert.deepEqual(call.arguments, [
        'GET /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...target, per_page: 100 },
    ]);
});

test('a malformed GitHub receipt cannot confirm posting or cause another POST', async () => {
    const j = job();
    let posts = 0;
    let visible: number | undefined;
    const run = () => publishOwnedFollowup(j as Job<IssueJobData>, 'attempt', {
        read: async () => visible,
        post: async () => { posts++; return 0; },
    });
    assert.equal(await run(), false);
    visible = -1;
    assert.equal(await run(), false);
    assert.equal(j.data.retryCommentId, undefined);
    visible = 123;
    assert.equal(await run(), true);
    assert.equal(j.data.retryCommentId, 123);
    assert.equal(posts, 1);
});
