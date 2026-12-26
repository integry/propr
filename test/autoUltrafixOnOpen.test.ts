import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { createUltrafixRedis } from './fixtures/ultrafixRedisDouble.js';
import { clearUltrafixStateIfCurrent } from '../src/jobs/ultrafixAutomaticWorkEpoch.js';

const publish = mock.fn(async (_publication: Record<string, unknown>) => {});
const request = mock.fn(async (_route: string, _params: Record<string, unknown>) => ({ data: pr }));
const clear = mock.fn(async () => true);
mock.module('../src/jobs/proprReviewStatus.js', { namedExports: { publishReviewStatus: publish } });
let enabled = true;
let managed = true;
const pr = { state: 'open', draft: false, head: { ref: 'feature', sha: 'abc' }, labels: [] as { name: string }[] };
const start = mock.fn();
const enqueue = mock.fn();
let state: object | null = null;
mock.module('@propr/core', { namedExports: {
    isAutoUltrafixOnOpenEnabledForRepository: () => enabled,
    getConfigStrict: () => false, extractLlmFromLabels: () => null,
    getAuthenticatedOctokit: () => ({ request }),
    withUltrafixLabelTransition: (_redis: unknown, _identity: unknown, run: () => unknown) => run(),
    isEpicBranch: (ref: string) => ref === 'epic',
    hasValidTriggerLabel: () => managed,
    loadUltrafixReviewPanelSize: () => 3, loadPrReviewModel: () => 'reviewer', loadUltrafixMaxCycles: () => 4, loadUltrafixPauseSeconds: () => 30,
    loadUltrafixRatingGoal: () => 8, loadUltrafixValidation: () => 'static',
} });
mock.module('../src/jobs/ultrafixOrchestrationService.js', { namedExports: {
    clearUltrafixStateIfCurrent: clear, invalidateUltrafixAutomaticWork: () => 2, loadState: () => state, startLoop: start,
} });
mock.module('../src/jobs/ultrafixLoopContinuationHelpers.js', { namedExports: { enqueueNextStep: enqueue } });
const { autoUltrafixOnOpen } = await import('../src/jobs/autoUltrafixOnOpen.js');
const redis = createUltrafixRedis();
const params = { owner: 'org', repo: 'repo', pullRequestNumber: 12, redisClient: redis } as never;

test('only eligible managed PRs start a single review with instance settings', async () => {
    enabled = false;
    await autoUltrafixOnOpen(params);
    enabled = true;
    managed = false;
    await autoUltrafixOnOpen(params);
    managed = true;
    pr.draft = true;
    await autoUltrafixOnOpen(params);
    pr.draft = false;
    pr.head.ref = 'epic';
    await autoUltrafixOnOpen(params);
    pr.head.ref = 'feature';
    for (const name of ['no-auto-ultrafix', 'ultrafix']) {
        pr.labels = [{ name }];
        await autoUltrafixOnOpen(params);
    }
    pr.labels = [];
    for (state of [{ active: true }, { completionStatus: 'succeeded', lastActionHead: 'abc' }]) await autoUltrafixOnOpen(params);
    assert.equal(start.mock.callCount(), 0);
    state = null;
    const identity = { owner: 'org', repo: 'repo', pr: 12 };
    await redis.set('ultrafix:state:org:repo:12', '{}');
    assert.ok(await clearUltrafixStateIfCurrent(redis as never, identity, 0, 'abc'));
    assert.equal(await redis.get('ultrafix:state:org:repo:12'), null);
    assert.equal(await clearUltrafixStateIfCurrent(redis as never, identity, 1, 'stale'), false);
    await autoUltrafixOnOpen(params);
    assert.equal(start.mock.callCount(), 0);
    const writes = mock.method(redis, 'set');
    pr.head.sha = 'next';
    await autoUltrafixOnOpen(params);
    await autoUltrafixOnOpen(params);
    assert.deepEqual(writes.mock.calls[0].arguments, ['ultrafix:auto-open:org/repo:12', 'next', 'EX', 90 * 24 * 60 * 60]);
    assert.equal(start.mock.callCount(), 1);
    assert.equal(enqueue.mock.callCount(), 1);
    assert.deepEqual(start.mock.calls[0].arguments.slice(1), [{ owner: 'org', repo: 'repo', pr: 12,
        goal: 8, maxCycles: 4, pauseSeconds: 30, reviewModel: 'reviewer', validation: 'static', reviewPanelSize: 3, workEpoch: 2 }, false]);
    assert.equal(enqueue.mock.calls[0].arguments[1], 'review');
});

for (const [stage, operation] of [['startup', start], ['enqueue', enqueue]] as const) {
    test(`${stage} failure clears state, reports the failed head and removes the label`, async () => {
        pr.head.sha = stage;
        request.mock.resetCalls();
        clear.mock.resetCalls();
        operation.mock.mockImplementationOnce(() => { throw new Error(stage); });
        publish.mock.mockImplementationOnce(async () => { throw new Error('check unavailable'); });
        await assert.rejects(autoUltrafixOnOpen(params), new RegExp(stage));
        assert.equal(clear.mock.callCount(), 1);
        const publication = publish.mock.calls.at(-1)!.arguments[0];
        assert.equal(publication.headSha, stage);
        assert.equal(publication.state, 'failure');
        const comment = request.mock.calls.find(call => call.arguments[0].endsWith('/comments'));
        assert.match(String(comment?.arguments[1].body), /failed to start.*\/ultrafix/);
        assert.equal(request.mock.calls.at(-1)!.arguments[1].name, 'ultrafix');
        assert.match(request.mock.calls.at(-1)!.arguments[0], /^DELETE /);
    });
}
