import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import RedisMock from 'ioredis-mock';
import { setPersistedConfig } from './fixtures/persistedConfig.js';

process.env.NODE_ENV = 'test';
process.env.PROPR_DEMO_MODE = 'true';
const testDir = await mkdtemp(join(tmpdir(), 'propr-paused-issue-updates-'));
process.env.DB_FILENAME = join(testDir, 'propr.test.sqlite');

const redis = new RedisMock();
const repository = { full_name: 'example/widgets', owner: { login: 'example' }, name: 'widgets' };
const sender = { login: 'maintainer', type: 'User', id: 21 };
const target = { repoOwner: 'example', repoName: 'widgets', number: 42 };
const since = Date.parse('2026-01-02T10:00:00Z');
const issue = { number: 42, state: 'open', body: 'Update the guide', labels: [{ name: 'AI' }], updated_at: '2026-01-02T10:01:00Z' };
const edit = { repository, issue, sender, action: 'edited', changes: { body: { from: 'Guide' } } };
const comment = (body: string, user = sender, id = 99) => ({
    repository, issue, sender: user, action: 'created',
    comment: { id, user, body, created_at: '2026-01-02T10:02:00Z' },
});

const request = mock.fn(async (route: string, params: Record<string, unknown>) => {
    if (route === 'GET /app') return { data: { slug: 'propr-dev' } };
    if (route === 'GET /repos/{owner}/{repo}/pulls') return { data: [{ number: 65 }] };
    if (route.endsWith('/permission')) return { data: { permission: params.username === sender.login ? 'write' : 'read' } };
    if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments') return { data: [] };
    if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') return { data: { state: 'open' } };
    if (route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments') return { data: {} };
    throw new Error(`Unexpected GitHub request: ${route}`);
});
await mock.module('../packages/core/src/auth/githubAuth.js', { namedExports: {
    getAuthenticatedOctokit: async () => ({ request }),
    getGitHubInstallationToken: async () => 'fake-token',
    validateGithubIntakePrerequisites: () => undefined,
} });
const { db, closeConnection, processWebhookEvent, initializeWebhookHandler, loadAllConfigs, readAgentIntakeSkips,
    readAgentIntakeSkipBlocker, publishAgentIntakeReadiness, readIssueUpdates, recordIssueUpdatePullRequest,
    retainIssueUpdateDrain, settleIssueUpdateRedirects } = await import('@propr/core');
const { ISSUE_UPDATE_REDIRECTS_KEY } = await import('../packages/core/src/webhook/issueUpdates.js');
const { setPluginCommandResolver } = await import('../packages/core/src/plugins/pluginCommands.js');
const { runIssueUpdateTurns } = await import('../src/jobs/issueJob/lateUpdates.js');
const { scheduleIssueUpdateRedirectSweep } = await import('../src/daemon/issueUpdateRedirectSweep.js');
after(async () => {
    setPluginCommandResolver(null);
    await redis.quit();
    await closeConnection();
    await rm(testDir, { recursive: true, force: true });
});

await setPersistedConfig(db, 'primary_processing_labels', ['AI']);
await setPersistedConfig(db, 'followup_ignore_keywords', ['NO-RUN']);
await setPersistedConfig(db, 'settings', { github_user_whitelist: [sender.login, 'reader'] });
await loadAllConfigs();

const unexpected = async () => assert.fail('an update must never start work');
const read = () => readIssueUpdates(redis, target, since);
const paused = () => publishAgentIntakeReadiness(redis, 'test', 'runtime_unavailable');
const resume = () => publishAgentIntakeReadiness(redis, 'test', 'ready');
const accepted = { status: 'accepted', billing: { seatConsumed: false } };
beforeEach(async () => {
    await redis.flushall();
    request.mock.resetCalls();
    setPluginCommandResolver(null);
    await paused();
    await initializeWebhookHandler({
        redisClient: redis, readIntakeBlocker: () => readAgentIntakeSkipBlocker(redis),
        repositoryFilter: repo => repo === repository.full_name,
        issueProcessor: unexpected, commentProcessor: unexpected, commentDeletedHandler: unexpected, commentEditedHandler: unexpected,
    });
});

test('the shared webhook dispatcher retains authorized updates across a pause without admitting another job', async () => {
    // A queued job has a trigger-time snapshot, so the journal is its only source of later updates.
    assert.deepEqual(await processWebhookEvent(edit, 'issues', 'direct', 'edit-1'), accepted);
    assert.deepEqual(await processWebhookEvent(edit, 'issues', 'redelivery', 'edit-1'), accepted);
    assert.deepEqual(await processWebhookEvent(comment('Add examples.'), 'issue_comment', 'relay'), accepted);
    assert.deepEqual((await read()).map(u => u.deliveryId ?? u.commentId), ['edit-1', 99]);
    await resume();
    const prompts: string[] = [];
    const timeline: unknown[] = [];
    const { applied } = await runIssueUpdateTurns({
        read, authorizedBody: 'Guide', canContinue: async () => true,
        execute: async (prompt, continuation) => {
            prompts.push(prompt);
            if (!continuation) {
                await paused();
                const running = { ...issue, labels: [...issue.labels, { name: 'AI-processing' }] };
                const payload = { ...comment('Include links.', sender, 100), issue: running };
                assert.deepEqual(await processWebhookEvent(payload, 'issue_comment', 'during-turn'), accepted);
                await resume();
            }
            return { success: true };
        },
        record: async (updates, outcome, continuation) => { timeline.push([updates.length, outcome, continuation]); },
    });
    assert.equal(applied.size, 3);
    assert.deepEqual(timeline, [[2, 'applied', false], [1, 'applied', true]]);
    assert.match(prompts[0], /Update the guide/);
    assert.match(prompts[0], /Add examples/);
    assert.match(prompts[1], /Include links/);
    assert.deepEqual(await readAgentIntakeSkips(redis, 'issue'), []);
    assert.ok(request.mock.calls.every(c => c.arguments[0].endsWith('/permission')));
});

test('paused edits and comments keep the repository, trigger, author, ignore and write gates', async () => {
    const reader = { ...sender, login: 'reader' };
    const filtered = { ...sender, login: 'outsider' };
    for (const payload of [comment('Read only', reader), comment('Filtered', filtered), comment('NO-RUN skip'),
        comment('Bot', { ...sender, type: 'Bot' }), { ...comment('Deleted'), action: 'deleted' },
        { ...comment('Other repo'), repository: { ...repository, full_name: 'other/repo' } },
        ...[[], [{ name: 'AI' }, { name: 'AI-cancelled' }], [{ name: 'AI' }, { name: 'AI-done' }]]
            .map(labels => ({ ...comment('Inactive'), issue: { ...issue, labels } }))]) {
        assert.equal((await processWebhookEvent(payload, 'issue_comment', 'comment')).status, 'ignored');
    }
    for (const payload of [{ ...edit, sender: reader }, { ...edit, sender: filtered },
        { ...edit, issue: { ...issue, body: 'NO-RUN ignored' } }, { ...edit, issue: { ...issue, state: 'closed' } },
        { ...edit, issue: { ...issue, pull_request: {} } }, { ...edit, changes: {} }]) {
        assert.equal((await processWebhookEvent(payload, 'issues', 'edit')).status, 'ignored');
    }
    assert.deepEqual(await read(), []);
    assert.deepEqual(request.mock.calls.map(c => c.arguments[1].username), ['reader', 'reader']);
});

test('a paused issue command is neither claimed, delivered to its plugin nor used as prompt text', async () => {
    setPluginCommandResolver(async () => ({
        status: 'handler', delivery: { pluginId: 'example', pluginName: 'Example', command: 'status-check', handler: 'check', argument: '' },
    }));
    assert.equal((await processWebhookEvent(comment('/status-check'), 'issue_comment', 'plugin')).status, 'ignored');
    assert.deepEqual(await read(), []);
    assert.deepEqual(await redis.keys('issue-comment-command:*'), []);
    assert.equal(request.mock.callCount(), 0);
});

for (const source of ['published PR', 'interrupted drain'] as const) {
    test(`a paused ${source} notice stays owed until the redirect sweep can post it once`, async t => {
        const published = source === 'published PR';
        if (published) await recordIssueUpdatePullRequest(redis, target, 65);
        else await retainIssueUpdateDrain(redis, target, { branch: 'fix/42', since, applied: [] });
        const payload = { ...comment('After publication'), issue: published ? { ...issue, labels: [{ name: 'AI-done' }] } : issue };
        assert.deepEqual(await processWebhookEvent(payload, 'issue_comment', 'after-pr'), accepted);
        assert.deepEqual(await processWebhookEvent(payload, 'issue_comment', 'redelivery'), accepted);
        const owed = async () => Object.keys(await redis.hgetall(ISSUE_UPDATE_REDIRECTS_KEY) ?? {}).length;
        const posts = () => request.mock.calls.filter(c => c.arguments[0].startsWith('POST '));
        t.mock.timers.enable({ apis: ['setInterval'] });
        const pass = async () => {
            const stop = scheduleIssueUpdateRedirectSweep(redis, 100);
            t.mock.timers.tick(100);
            await stop();
        };
        await pass();
        assert.equal(await owed(), 1, 'a paused sweep must still recover a branch drain before it expires');
        assert.equal(posts().length, 0);
        await resume();
        await pass();
        assert.equal(await owed(), 0);
        assert.equal(posts().length, 1);
        assert.match(String(posts()[0].arguments[1].body), /#65/);
        assert.equal(await settleIssueUpdateRedirects(redis), 0);
    });
}

for (const [status, headers] of [[403, { 'x-ratelimit-remaining': '0' }], [403, { 'retry-after': '30' }], [429, {}]] as const) {
    test('a throttled collaborator lookup retries the pending page: ' + JSON.stringify({ status, headers }), async () => {
        const { pollIssueUpdates } = await import('../packages/core/src/webhook/pollIssueUpdates.js');
        const cursors: (string | null)[] = [];
        const graphql = async (_query: string, { cursor }: { cursor: string | null }) => {
            cursors.push(cursor);
            return { repository: { issue: { body: issue.body, state: 'OPEN', timelineItems: {
                pageInfo: { hasNextPage: !cursor, endCursor: 'page2' },
                nodes: (cursor ? [103] : [101, 102]).map(id => ({
                    fullDatabaseId: String(id), author: { __typename: 'User', login: sender.login },
                    body: 'Note ' + id, createdAt: issue.updated_at, lastEditedAt: null,
                })),
            } } } };
        };
        const run = () => pollIssueUpdates(target, { body: issue.body, since }, {
            github: { graphql: graphql as never }, redis, correlationId: 'limit', report: assert.fail,
        });
        request.mock.mockImplementationOnce(async () => { throw Object.assign(new Error('throttled'), { status, response: { headers } }); });
        await assert.rejects(run(), /throttled/);
        assert.deepEqual(await read(), []);
        await run();
        assert.deepEqual(cursors, [null, null, 'page2']);
        assert.deepEqual((await read()).map(u => u.commentId), [101, 102, 103]);
        assert.equal(request.mock.callCount(), 2, 'one failure, then a single fresh permission check for all three comments');
    });
}
