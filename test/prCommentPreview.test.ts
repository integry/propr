import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import type { Job } from 'bullmq';
import type { CommentJobData } from '@propr/core';

await mock.module('@propr/core', { namedExports: { getPendingPrCommentsKey: () => 'pending' } });
const { previewRequestText, previewRunSettings } = await import('../src/jobs/prCommentPreview.js');
const { claimPRCommentBatch } = await import('../src/jobs/prCommentCommandOwnership.js');

const data = (mediaType?: 'image' | 'video', instructions = '') =>
    ({ commandMode: 'preview', commandMeta: { mode: 'preview', ...(mediaType ? { mediaType } : {}), instructions } }) as const;
const settings = { enabled: true, types: ['image' as const], instructions: 'Use dark mode' };

test('the request is a fixed prompt followed by the comment\'s instructions', () => {
    assert.match(previewRequestText(data()), /^Generate a visual preview of this pull request\./);
    assert.match(previewRequestText(data('video', 'Walk through checkout')), /^Generate a visual preview \(video\) of this pull request\.[\s\S]*\n\nWalk through checkout$/);
});

test('a requested format narrows the configured formats and keeps the repository instructions', () => {
    assert.deepEqual(previewRunSettings(data(), settings), settings);
    assert.deepEqual(previewRunSettings(data('video'), settings), { ...settings, types: ['video'] });
    assert.equal(previewRunSettings({ commandMode: 'fix' }, settings), settings);
});

test('disabled previews and disallowed formats fail without a retry', () => {
    assert.throws(() => previewRunSettings(data(), { ...settings, enabled: false }), { name: 'UnrecoverableError', message: /disabled/ });
    assert.throws(() => previewRunSettings(data('video'), { ...settings, requestableTypes: ['image'] }), { name: 'UnrecoverableError', message: /does not allow video/ });
});

test('a preview leaves pending follow-up text for a run that can commit it', async () => {
    const comment = { id: 1, body: '/preview', author: 'dev', type: 'issue' as const };
    const job = { id: 'j', data: { ...data(), comments: [comment], repoOwner: 'o', repoName: 'r', pullRequestNumber: 1, correlationId: 'c' } } as unknown as Job<CommentJobData>;
    const redisClient = new Proxy({}, { get: () => { throw new Error('pending comments were claimed'); } });
    const batch = await claimPRCommentBatch(job, [comment], { redisClient: redisClient as never, correlatedLogger: {} as never });
    assert.deepEqual(batch, { commentsToProcess: [comment], pickedUpComments: [] });
});
