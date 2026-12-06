import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { closeConnection } from '../packages/core/src/db/connection.js';
import type { IssueCommentEvent, IssuesEvent } from '@octokit/webhooks-types';
import { identifyIssueUpdate, processIssueUpdate, readIssueUpdates, recordIssueUpdatePullRequest, type IssueUpdate } from '../packages/core/src/webhook/issueUpdates.js';
import { issueUpdatePrompt, newIssueUpdates, renderIssueBodyDiff, runIssueUpdateTurns } from '../src/jobs/issueJob/lateUpdates.js';

after(closeConnection);

const issue = { number: 3920, body: 'Keep first\nNew scope\nKeep last', state: 'open', updated_at: '2026-12-06T00:01:00Z' };
const repository = { owner: { login: 'example' }, name: 'propr' };
const target = { repoOwner: 'example', repoName: 'propr', number: 3920 };
const sender = { login: 'maintainer', type: 'User' };
function edit(labels = ['AI', 'AI-processing'], body = issue.body, actor = sender): IssuesEvent {
    return { action: 'edited', repository, issue: { ...issue, body, labels: labels.map(name => ({ name })) }, sender: actor, changes: { body: { from: 'Keep first\nOld scope\nKeep last' } } } as IssuesEvent;
}
function comment(actor = sender, body = 'Use the smaller scope.', labels = ['AI', 'AI-processing']): IssueCommentEvent {
    return { action: 'created', repository, issue: { ...issue, labels: labels.map(name => ({ name })) }, sender: actor, comment: { id: 33, user: actor, body, created_at: '2026-12-06T00:02:00Z' } } as IssueCommentEvent;
}
const since = Date.parse('2026-12-06T00:00:00Z');

function fixture() {
    const events = new Map<string, IssueUpdate>();
    const strings = new Map<string, string>();
    const redirected: Array<[number, string]> = [];
    const redis = {
        async get(key: string) { return strings.get(key) ?? null; },
        async set(key: string, value: string, _mode: string, _ttl: number, nx?: string) {
            if (nx && strings.has(key)) return null;
            strings.set(key, value);
            return 'OK';
        },
        async del(key: string) { return Number(strings.delete(key)); },
        async eval(_script: string, keyCount: number, params: string, pr: string, _score: number, value: string) {
            if (keyCount === 1) return strings.get(params) === pr ? Number(strings.delete(params)) : 0;
            if (strings.has(pr)) return strings.get(pr);
            const parsed = JSON.parse(value) as IssueUpdate;
            events.set(parsed.id, parsed);
            return 0;
        },
        async zrangebyscore(_key: string, min: number) {
            return [...events.values()].filter(update => update.time >= min).sort((a, b) => a.time - b.time).map(update => JSON.stringify(update));
        },
    } as unknown as Parameters<typeof readIssueUpdates>[0];
    const deps = {
        redis, triggers: async () => ['AI'], ignored: async () => ['NO-RUN'],
        authorAllowed: () => true,
        mayWrite: async (_repo: string, actor: string) => actor === sender.login,
        routeToPullRequest: async (_target: unknown, pr: number, update: IssueUpdate) => { redirected.push([pr, update.id]); return true; },
    };
    return { redis, deps, redirected };
}

test('edit during planning: intake captures the actual changed lines only once', async () => {
    const { redis, deps } = fixture();
    assert.equal((await processIssueUpdate(edit(), 'edit', deps))?.status, 'accepted');
    await processIssueUpdate(edit(), 'redelivery', deps);
    const updates = await readIssueUpdates(redis, target, since);
    assert.equal(updates.length, 1);
    assert.equal(renderIssueBodyDiff(updates[0].before!, updates[0].text), '@@ -2,1 +2,1 @@\n-Old scope\n+New scope');
    assert.match(issueUpdatePrompt(updates, true), /existing implementation at this turn boundary/);
});

test('comment during implementation: only unseen updates enter the next turn', async () => {
    const { redis, deps } = fixture();
    await processIssueUpdate(edit(), 'edit', deps);
    const previous = await readIssueUpdates(redis, target, since);
    await processIssueUpdate(comment(), 'comment', deps);
    const remaining = newIssueUpdates(await readIssueUpdates(redis, target, since), new Set(previous.map(update => update.id)));
    assert.equal(remaining.length, 1);
    assert.match(issueUpdatePrompt(remaining, true), /Use the smaller scope/);
});

test('an edit while the task is queued is available to the first prompt', async () => {
    const { redis, deps } = fixture();
    assert.equal((await processIssueUpdate(edit(['AI']), 'queued', deps))?.status, 'accepted');
    const initialPrompt = issueUpdatePrompt(await readIssueUpdates(redis, target, since), false);
    assert.match(initialPrompt, /New scope/);
    assert.doesNotMatch(initialPrompt, /existing implementation/);
});

test('bots, formatting-only edits, ignored markers and users without write rights do not reach the worker', async () => {
    const { redis, deps } = fixture();
    assert.equal(await processIssueUpdate(comment({ login: 'robot[bot]', type: 'Bot' }), 'bot', deps), null);
    assert.equal(identifyIssueUpdate(edit(undefined, 'Keep first\r\nOld scope\r\nKeep last\n')), null);
    assert.equal((await processIssueUpdate(comment(sender, 'NO-RUN ignore this'), 'ignore', deps) as { reason: string }).reason, 'ignore_keyword');
    assert.equal((await processIssueUpdate(comment({ login: 'visitor', type: 'User' }), 'visitor', deps) as { reason: string }).reason, 'filtered_author');
    assert.equal((await readIssueUpdates(redis, target, since)).length, 0);
});

test('a later issue comment goes to the existing PR rather than starting another task', async () => {
    const { redis, deps, redirected } = fixture();
    await recordIssueUpdatePullRequest(redis, target, 65);
    const payload = comment(sender, 'One more requirement', ['AI-done']);
    assert.equal((await processIssueUpdate(payload, 'first', deps))?.status, 'accepted');
    assert.equal((await processIssueUpdate(payload, 'second', deps))?.status, 'ignored');
    assert.deepEqual(redirected, [[65, identifyIssueUpdate(payload)?.id]]);
    assert.equal((await readIssueUpdates(redis, target, since)).length, 0);
});


test('worker consumes queued edit before the first turn and a new comment only at the next turn', async () => {
    const { redis, deps } = fixture();
    await processIssueUpdate(edit(['AI']), 'queued', deps);
    const prompts: string[] = [];
    const timeline: string[] = [];
    const outcome = await runIssueUpdateTurns({
        read: () => readIssueUpdates(redis, target, since),
        canContinue: async () => true,
        execute: async (prompt, continuation) => {
            prompts.push(prompt);
            if (!continuation) {
                await processIssueUpdate(comment(), 'during', deps);
                assert.equal(prompts.length, 1, 'intake must not initiate an overlapping agent turn');
            }
            return { success: true };
        },
        record: async (updates, status, continuation) => { timeline.push(`${status}:${continuation}:${updates[0].kind}`); },
    });
    assert.equal(prompts.length, 2);
    assert.match(prompts[0], /New scope/);
    assert.doesNotMatch(prompts[0], /smaller scope/);
    assert.match(prompts[1], /smaller scope/);
    assert.doesNotMatch(prompts[1], /New scope/);
    assert.deepEqual(timeline, ['applied:false:body', 'applied:true:comment']);
    assert.equal(outcome.applied.size, 2);
});

test('a stale closed PR pointer does not discard updates to a newly active implementation', async () => {
    const { redis, deps } = fixture();
    await recordIssueUpdatePullRequest(redis, target, 65);
    const payload = comment();
    const result = await processIssueUpdate(payload, 'new run', { ...deps, routeToPullRequest: async () => false });
    assert.equal(result?.status, 'accepted');
    assert.equal((await readIssueUpdates(redis, target, since))[0].id, identifyIssueUpdate(payload)?.id);
});

test('a stopped worker never sends a follow-up or puts a new event in its timeline', async () => {
    const pending = identifyIssueUpdate(comment())!;
    let executions = 0;
    const result = await runIssueUpdateTurns({
        read: async () => executions ? [pending] : [],
        canContinue: async () => false,
        execute: async () => { executions++; return { success: true }; },
        record: async () => { assert.fail('must not record a running update after cancellation'); },
    });
    assert.equal(executions, 1);
    assert.equal(result.applied.size, 0);
});
