import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import RedisMock from 'ioredis-mock';
import { setPluginCommandResolver } from '../packages/core/src/plugins/pluginCommands.js';
import { closeConnection } from '../packages/core/src/db/connection.js';
import { drainIssueUpdatesToPullRequest, ISSUE_UPDATE_DRAINS_KEY, ISSUE_UPDATE_REDIRECTS_KEY, retainIssueUpdateDrain, processIssueUpdate, readIssueUpdates, settleIssueUpdateRedirects, type IssueUpdate } from '../packages/core/src/webhook/issueUpdates.js';
import { pollIssueUpdates, pollPublishedIssueUpdates } from '../packages/core/src/webhook/pollIssueUpdates.js';
import { runIssueUpdateTurns } from '../src/jobs/issueJob/lateUpdates.js';

after(closeConnection);
const target = { repoOwner: 'example', repoName: 'widgets', number: 42 };
const boundary = { since: Date.parse('2026-01-01T10:00:00Z'), body: 'Initial scope' };
const actor = { __typename: 'User', login: 'writer' };
const editTime = '2026-01-01T10:01:00Z';
const revision = { editor: actor, editedAt: editTime, deletedAt: null };
const comment = (id: number, body: string, author = actor) => ({ fullDatabaseId: String(id), body, author,
    createdAt: '2026-01-01T10:02:00Z', lastEditedAt: null });
const valid = comment(44, 'Include tests.');
const notes = [valid, comment(45, 'NO-RUN ignored'), comment(46, 'Permission denied', { ...actor, login: 'outsider' }),
    comment(47, 'Automated', { ...actor, __typename: 'Bot' })];
const snapshot = () => ({ state: 'OPEN', body: 'New scope', editor: actor, lastEditedAt: editTime,
    userContentEdits: { totalCount: 1, nodes: [revision] },
    timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] as typeof notes } });
function fixture() {
    const redis = new RedisMock();
    const deps = { redis, triggers: async () => ['AI'], ignored: async () => ['NO-RUN'], authorAllowed: () => true,
        mayWrite: async (_repo: string, login: string) => login === actor.login };
    const issue = snapshot();
    const diagnostics: string[] = [];
    const options: Parameters<typeof pollIssueUpdates>[2] = {
        redis, correlationId: 'offline', report: reason => { diagnostics.push(reason); },
        github: { graphql: (async () => ({ repository: { issue } })) as never },
        authorization: deps,
    };
    const event = async (item?: typeof valid) => {
        const sender = { login: item?.author.login ?? actor.login, type: item?.author.__typename ?? 'User' };
        const payload = {
            repository: { owner: { login: 'example' }, name: 'widgets' }, sender,
            issue: { number: 42, state: 'open', body: issue.body, updated_at: editTime, labels: [{ name: 'AI' }] },
            ...(item ? { action: 'created', comment: { id: Number(item.fullDatabaseId), body: item.body, user: sender, created_at: item.createdAt } }
                : { action: 'edited', changes: { body: { from: boundary.body } } }),
        };
        return processIssueUpdate(payload as never, 'offline', deps, 'delivery-1');
    };
    const read = () => readIssueUpdates(redis, target, boundary.since);
    return { issue, redis, options, event, diagnostics, read };
}

for (const mode of ['poll', 'event', 'poll-before-event', 'event-before-poll']) {
    test(mode + ': one queued edit, one running continuation, one post-publication redirect', async t => {
        const { issue, redis, options, event, read } = fixture();
        await redis.flushall();
        t.after(async () => { await redis.quit(); });
        const prompts: string[] = [];
        const timeline: string[] = [];
        const poll = () => pollIssueUpdates(target, boundary, options);
        const { applied } = await runIssueUpdateTurns({
            authorizedBody: boundary.body, canContinue: async () => true,
            read: async () => {
                if (mode === 'poll-before-event') await poll();
                if (mode !== 'poll') {
                    await event();
                    for (const note of issue.timelineItems.nodes) await event(note);
                }
                if (mode !== 'event') await poll();
                return read();
            },
            execute: async prompt => {
                prompts.push(prompt ?? '');
                issue.timelineItems.nodes = notes;
                return { success: true };
            },
            record: async (updates, outcome, continuation) => {
                timeline.push(...updates.map(update => [update.kind, outcome, continuation].join(':')));
            },
        });
        assert.equal(prompts.length, 2);
        assert.match(prompts[0], /New scope/);
        assert.doesNotMatch(prompts[0], /Include tests/);
        assert.match(prompts[1], /Include tests/);
        assert.doesNotMatch(prompts.join(''), /Automated|Permission denied|ignored/);
        assert.deepEqual(timeline, ['body:applied:false', 'comment:applied:true']);
        assert.deepEqual(await drainIssueUpdatesToPullRequest(redis, target, { pr: 55, since: boundary.since, applied, polling: { body: boundary.body } }), []);
        issue.timelineItems.nodes = [...notes, comment(48, 'After PR')];
        const notices: IssueUpdate[] = [];
        await pollPublishedIssueUpdates({ owner: 'Example', repo: 'Widgets' }, 55, options);
        await pollPublishedIssueUpdates({ owner: 'example', repo: 'widgets' }, 55, options);
        await settleIssueUpdateRedirects(redis, { route: async (_ref, pr, update) => { assert.equal(pr, 55); notices.push(update); return true; } });
        assert.deepEqual(notices.map(n => n.text), ['After PR']);
        assert.equal((await read()).length, 3);
    });
}

test('ambiguous edits never borrow the author of the issue or hide valid comments', async t => {
    const { issue, redis, options, diagnostics, read } = fixture();
    await redis.flushall();
    t.after(async () => { await redis.quit(); });
    issue.timelineItems.nodes = [valid, { ...comment(49, 'edited'), lastEditedAt: editTime } as never];
    for (const override of [{ editor: null }, { lastEditedAt: null }, { userContentEdits: { totalCount: 51, nodes: [revision] } },
        { userContentEdits: { totalCount: 2, nodes: [revision, revision] } }, { lastEditedAt: new Date(boundary.since).toISOString() }]) {
        Object.assign(issue, snapshot(), { timelineItems: issue.timelineItems }, override);
        await pollIssueUpdates(target, boundary, options);
    }
    assert.equal(diagnostics.length, 5);
    assert.deepEqual((await read()).map(u => u.commentId), [44]);
});

test('restart resumes a bounded pass, retrying an incomplete page without duplication', async t => {
    const { redis, options, diagnostics, read } = fixture();
    await redis.flushall();
    t.after(async () => { await redis.quit(); });
    const cursors: (string | null)[] = [];
    let fail = true;
    options.github.graphql = (async (_query: string, { cursor }: { cursor: string | null }) => {
        cursors.push(cursor);
        if (cursor === '1' && fail) { fail = false; throw new Error('offline'); }
        const n = Number(cursor);
        return { repository: { issue: { ...snapshot(), timelineItems: {
            pageInfo: { hasNextPage: n < 4, endCursor: String(n + 1) }, nodes: [comment(60 + n, 'Page ' + n)],
        } } } };
    }) as never;
    await assert.rejects(pollIssueUpdates(target, boundary, options), /offline/);
    await pollIssueUpdates(target, boundary, { ...options });
    assert.deepEqual(cursors, [null, '1', '1', '2', '3']);
    assert.equal(diagnostics.length, 1);
    await pollIssueUpdates(target, boundary, { ...options });
    await pollIssueUpdates(target, boundary, { ...options });
    assert.deepEqual(cursors.slice(-2), ['4', '4']);
    assert.equal((await read()).length, 6);
});

for (const mode of ['poll', 'event']) {
    test(mode + ': a verified body deletion removes scope; blank comments remain ignored', async t => {
        const { issue, redis, options, event, read } = fixture();
        await redis.flushall();
        t.after(async () => { await redis.quit(); });
        issue.body = '';
        issue.timelineItems.nodes = [comment(53, '  ')];
        if (mode === 'poll') await pollIssueUpdates(target, boundary, options);
        else { await event(); await event(issue.timelineItems.nodes[0]); }
        const updates = await read();
        assert.deepEqual(updates.map(({ kind, before, text }) => ({ kind, before, text })), [
            { kind: 'body', before: boundary.body, text: '' },
        ]);
        const prompts: string[] = [];
        const { applied } = await runIssueUpdateTurns({
            authorizedBody: boundary.body, read, canContinue: async () => true,
            execute: async prompt => { prompts.push(prompt ?? ''); return { success: true }; },
            record: async () => undefined,
        });
        assert.equal(prompts.length, 1);
        assert.match(prompts[0], /-Initial scope/);
        assert.equal(applied.size, 1);
    });
}

test('polling resolves issue commands without executing them; unrecognized slash text and prose survive', async t => {
    const { issue, redis, options, read } = fixture();
    await redis.flushall();
    t.after(async () => { setPluginCommandResolver(null); await redis.quit(); });
    const checked: string[] = [];
    setPluginCommandResolver(async request => {
        checked.push([request.target, request.repository, request.number, request.author, request.body].join(':'));
        if (request.body === '/status-check') return {
            status: 'handler', delivery: { pluginId: 'example', pluginName: 'Example', command: 'status-check', handler: 'check', argument: '' },
        };
        return { status: 'none' };
    });
    issue.body = boundary.body;
    issue.timelineItems.nodes = [comment(72, '/status-check'), comment(73, '/unrecognized'), comment(74, 'Plain text')];
    await pollIssueUpdates(target, boundary, options);
    assert.deepEqual(checked, ['issue:example/widgets:42:writer:/status-check', 'issue:example/widgets:42:writer:/unrecognized']);
    assert.deepEqual((await read()).map(u => u.text), ['/unrecognized', 'Plain text']);
    assert.deepEqual(await redis.keys('issue-comment-command:*'), []);
});

test('crash after publishing the watch: both branch and PR drains exclude consumed trigger context on replay', async t => {
    const { issue, redis, options, read } = fixture();
    await redis.flushall();
    t.after(async () => { await redis.quit(); });
    const drain = {
        branch: 'issue-42', since: boundary.since, applied: [],
        polling: { body: boundary.body, contextCommentIds: [500] },
    };
    await retainIssueUpdateDrain(redis, target, drain);
    // Simulate process loss after SET of the watch and before the first
    // journal read. A new process can only use the serialized obligations.
    const interrupted = new Proxy(redis, {
        get(store, property) {
            if (property === 'zrangebyscore') return async () => { throw new Error('interrupted drain'); };
            const value = Reflect.get(store, property);
            return typeof value === 'function' ? value.bind(store) : value;
        },
    });
    await assert.rejects(drainIssueUpdatesToPullRequest(interrupted, target, { ...drain, pr: 55 }), /interrupted drain/);
    assert.equal(await redis.hlen(ISSUE_UPDATE_DRAINS_KEY), 2);
    issue.body = boundary.body;
    issue.timelineItems.nodes = [
        { ...comment(500, 'Already in the prompt'), createdAt: new Date(boundary.since).toISOString() },
        comment(501, 'After PR'),
    ];
    await pollPublishedIssueUpdates({ owner: 'example', repo: 'widgets' }, 55, options);
    assert.deepEqual((await read()).map(u => u.commentId), [500, 501]);
    assert.equal(await redis.hlen(ISSUE_UPDATE_REDIRECTS_KEY), 1);
    const notices: number[] = [];
    const sweep = () => settleIssueUpdateRedirects(redis, {
        findPullRequest: async () => 55,
        route: async (_ref, pr, update) => { assert.equal(pr, 55); notices.push(update.commentId!); return true; },
    });
    await sweep();
    await sweep();
    assert.deepEqual(notices, [501]);
    assert.equal(await redis.hlen(ISSUE_UPDATE_DRAINS_KEY), 0);
    assert.equal(await redis.hlen(ISSUE_UPDATE_REDIRECTS_KEY), 0);
});
