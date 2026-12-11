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
        async read(_target, body) {
            assert.equal(body, 'please retry\n\n<!-- propr-dispatch-followup:attempt-1 -->');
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
