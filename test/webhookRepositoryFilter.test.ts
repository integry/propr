import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';

process.env.PROPR_DEMO_MODE = 'true';

const epic = mock.fn();
mock.module('../packages/core/src/webhook/epicPullRequestEvent.js', { namedExports: { handleEpicPullRequestEvent: epic } });
const {
    initializeWebhookHandler,
    processWebhookEvent,
} = await import('../packages/core/src/webhook/webhookHandler.js');
const { closeConnection } = await import('../packages/core/src/db/connection.js');

after(async () => {
    await closeConnection();
});

function handlerOptions(repositoryFilter?: (repository: string) => boolean) {
    return {
        issueProcessor: mock.fn(async () => {}),
        commentProcessor: mock.fn(async () => {}),
        commentDeletedHandler: mock.fn(async () => {}),
        commentEditedHandler: mock.fn(async () => {}),
        repositoryFilter,
    };
}

test('webhook processing rejects unmonitored repositories before side effects', async () => {
    const options = handlerOptions(repository => repository.toLowerCase() === 'owner/allowed');
    await initializeWebhookHandler(options);

    const result = await processWebhookEvent({
        repository: { full_name: 'owner/not-allowed' },
        action: 'labeled',
        issue: {},
    }, 'issues', 'repository-filter-test');

    assert.deepEqual(result, { status: 'ignored', reason: 'repository_not_monitored' });
    assert.equal(options.issueProcessor.mock.calls.length, 0);
    assert.equal(options.commentProcessor.mock.calls.length, 0);
});

test('webhook processing keeps normal validation for monitored repositories', async () => {
    await initializeWebhookHandler(handlerOptions(repository => repository === 'owner/allowed'));

    const result = await processWebhookEvent({
        repository: { full_name: 'owner/allowed' },
    }, 'issues', 'repository-filter-allowed-test');

    assert.deepEqual(result, { status: 'ignored', reason: 'unsupported_event' });
});

test('webhook processing fails closed when repository identity is missing', async () => {
    await initializeWebhookHandler(handlerOptions(() => true));

    const result = await processWebhookEvent({}, 'issues', 'repository-filter-missing-test');

    assert.deepEqual(result, { status: 'ignored', reason: 'repository_missing' });
});

for (const action of ['synchronize', 'unlabeled']) {
    test(`handoff cleanup failure preserves ${action} webhook handling and ownership`, async () => {
        const get = mock.fn(async () => JSON.stringify({ head: action === 'unlabeled' ? 'new' : 'old', label: 'Ready' }));
        const set = mock.fn(async () => {
            if (action === 'synchronize') throw new Error('transition unavailable');
            return 'OK';
        });
        const del = mock.fn(async () => { throw new Error('ownership store unavailable'); });
        await initializeWebhookHandler({ ...handlerOptions(), redisClient: { get, set, del, eval: async () => 1 } as never });
        const before = epic.mock.callCount();
        const result = await processWebhookEvent({
            action, repository: { full_name: 'owner/allowed' }, sender: { type: 'User', login: 'user' },
            label: { name: 'Ready' }, pull_request: { number: 12, head: { ref: 'feature', sha: 'new' }, labels: [] },
        }, 'pull_request', 'handoff-cleanup-test');
        assert.equal(set.mock.callCount(), 1);
        assert.equal(del.mock.callCount(), action === 'unlabeled' ? 1 : 0);
        assert.equal(epic.mock.callCount(), before + 1);
        assert.equal(result.status, 'accepted');
    });
}
