import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';

process.env.PROPR_DEMO_MODE = 'true';

const epic = mock.fn();
mock.module('../packages/core/src/webhook/epicPullRequestEvent.js', { namedExports: { handleEpicPullRequestEvent: epic } });
const { setUltrafixDeps } = await import('../packages/core/src/webhook/commentEventHandler.js');
const {
    initializeWebhookHandler,
    processWebhookEvent,
} = await import('../packages/core/src/webhook/webhookHandler.js');
const { closeConnection, runMigrations } = await import('../packages/core/src/db/connection.js');
const { savePrLabel } = await import('../packages/core/src/config/configManager.js');
before(async () => { await runMigrations(); await savePrLabel('propr'); });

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

const autoOpenRepository = { id: 21, full_name: 'owner/allowed', html_url: 'https://github.com/owner/allowed' };
function autoOpenPayload(action: string, ref: string, draft = false, sender: unknown = { login: 'propr-dev[bot]' }, label?: { name: string }) {
    return { action, sender, label, repository: autoOpenRepository, pull_request: {
        id: 123, number: 12, draft, head: { ref, sha: 'a'.repeat(40), repo: autoOpenRepository },
        base: { ref: 'main', sha: 'b'.repeat(40), repo: autoOpenRepository }, labels: [{ name: 'propr' }],
    } };
}

test('auto-start failure allows Epic handling and delivery acceptance, and Epic heads bypass auto-start', async () => {
    const autoStartOnOpen = mock.fn(async () => { throw new Error('reviewer configuration'); });
    setUltrafixDeps({ autoStartOnOpen } as never);
    await initializeWebhookHandler({ ...handlerOptions(), redisClient: {} as never });
    for (const [action, ref] of [['opened', 'feature'], ['ready_for_review', 'feature'], ['opened', '1-epic-plan-name-abc']]) {
        const result = await processWebhookEvent(autoOpenPayload(action, ref), 'pull_request', 'auto-start-test', 'delivery-1');
        assert.equal(result.status, 'accepted');
    }
    assert.equal(autoStartOnOpen.mock.callCount(), 2);
    assert.equal(epic.mock.callCount(), 3);
});

test('labeled auto-start uses the newly added label and skips drafts and Epics', async () => {
    const autoStartOnOpen = mock.fn(async () => {});
    setUltrafixDeps({ autoStartOnOpen } as never);
    await initializeWebhookHandler({ ...handlerOptions(), redisClient: {} as never });
    for (const [name, draft, ref, expected] of [
        ['propr', false, 'feature', 1], ['llm-coder', false, 'feature', 0],
        ['ultrafix', false, 'feature', 0], ['other', false, 'feature', 0],
        ['propr', true, 'feature', 0], ['propr', false, '1-epic-plan-name-abc', 0],
    ] as const) {
        autoStartOnOpen.mock.resetCalls();
        await processWebhookEvent(autoOpenPayload('labeled', ref, draft, { login: 'propr-dev[bot]' }, { name }), 'pull_request', 'auto-start-labeled-test', { directDeliveryId: 'delivery-label' });
        assert.equal(autoStartOnOpen.mock.callCount(), expected, name);
    }
});

test('automatic Ultrafix rejects missing and denylisted webhook senders for every trigger', async (t) => {
    const previous = process.env.GITHUB_USER_BLACKLIST;
    t.after(() => {
        if (previous === undefined) delete process.env.GITHUB_USER_BLACKLIST;
        else process.env.GITHUB_USER_BLACKLIST = previous;
    });
    process.env.GITHUB_USER_BLACKLIST = 'other, Blocked';
    const autoStartOnOpen = mock.fn(async () => {});
    setUltrafixDeps({ autoStartOnOpen } as never);
    await initializeWebhookHandler({ ...handlerOptions(), redisClient: {} as never });
    for (const action of ['opened', 'ready_for_review', 'labeled']) {
        for (const sender of [undefined, { login: 'blocked' }]) {
            await processWebhookEvent({ ...autoOpenPayload(action, 'feature', false, sender, { name: 'propr' }), sender }, 'pull_request', 'auto-start-authorization-test', 'delivery-denied');
            assert.equal(autoStartOnOpen.mock.callCount(), 0, action);
        }
    }
});


test('automatic open receipt is bound to the exact event head, base and stable PR identity', async () => {
    const received = mock.fn(async (_params: unknown) => {});
    setUltrafixDeps({ autoStartOnOpen: received } as never);
    await initializeWebhookHandler({ ...handlerOptions(), redisClient: {} as never });
    await processWebhookEvent(autoOpenPayload('opened', 'feature'), 'pull_request', 'missing-delivery');
    assert.equal(received.mock.callCount(), 0);
    const payload = autoOpenPayload('opened', 'feature');
    await processWebhookEvent({ ...payload, repository: { ...autoOpenRepository, id: 999 } }, 'pull_request', 'mismatched-id', 'delivery-wrong');
    assert.equal(received.mock.callCount(), 0);
    await processWebhookEvent(payload, 'pull_request', 'verified', { directDeliveryId: 'guid-direct' });
    assert.equal(received.mock.callCount(), 1);
    const params = received.mock.calls[0].arguments[0] as { receipt: Record<string, unknown> };
    assert.deepEqual(params.receipt, { repository: 'owner/allowed', repositoryId: 21, pr: 12, prId: 123, head: 'a'.repeat(40), headRef: 'feature', baseRef: 'main', base: 'b'.repeat(40), source: 'webhook', action: 'opened', actor: 'propr-dev[bot]', deliveryId: 'guid-direct' });
});
