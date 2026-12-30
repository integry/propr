import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, beforeEach, mock } from 'node:test';
import type { IssueJobData } from '@propr/core';
import RedisMock from 'ioredis-mock';
import { setPersistedConfig } from './fixtures/persistedConfig.js';

const dir = await mkdtemp(join(tmpdir(), 'propr-durable-renewal-'));
Object.assign(process.env, { NODE_ENV: 'test', DATA_DIR: dir, DB_FILENAME: join(dir, 'renewal.sqlite'), PROPR_DEMO_MODE: 'true', GH_INSTALLATION_ID: '17' });
const alice = { id: 21, login: 'alice' };
const bot = { id: 45, login: 'propr-dev[bot]' };
const event = (id: number, name: string, actor = bot, created_at?: string) => ({ id, event: 'labeled', label: { name }, actor, created_at });
let labels: string[];
let events: ReturnType<typeof event>[];
let pages: number;
let number = 0;
let beforeGitHubRead: ((route: string) => void) | undefined;
let updatedAt = '2026-11-01T00:00:00Z';
let repositoryId = 33;
const removed: string[] = [];
const issue = () => ({
    id: 1000 + number, number, title: 'Renew me', body: 'Original request', state: 'open', html_url: 'https://github.com/acme/widgets/issues/' + number,
    labels: labels.map(name => ({ name })), created_at: '2026-01-01T00:00:00Z', updated_at: updatedAt,
});
const github = {
    paginate: async () => [issue()],
    async request(route: string, input: { page: number; name: string }) {
        beforeGitHubRead?.(route);
        if (route === 'GET /repos/{owner}/{repo}') return { data: { id: repositoryId, full_name: 'acme/widgets' } };
        if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}') return { data: issue() };
        if (route.endsWith('/permission')) return { data: { permission: 'write' } };
        if (route.endsWith('/timeline')) {
            if (pages === 1) return { data: events, headers: {} };
            return { data: input.page === 1 ? events : [], headers: { link: '<https://api.github.com/x?page=' + pages + '>; rel="last"' } };
        }
        if (route === 'DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}') {
            removed.push(input.name);
            labels = labels.filter(label => label !== input.name);
            return { data: [] };
        }
        throw new Error('Unexpected GitHub request: ' + route);
    },
};
const auth = mock.module(new URL('./auth/githubAuth.js', import.meta.resolve('@propr/core')), { namedExports: {
    getAuthenticatedOctokit: async () => github,
    githubInstallationAuthMode: 'relay',
    validateGithubIntakePrerequisites: () => undefined,
    getGitHubInstallationToken: async () => 'no-real-token',
} });
const core = await import('@propr/core');
const { recoverSkippedIssues, scheduleSkippedIssueRecovery } = await import('../src/daemon/skippedIssueRecovery.js');
const { publishOwnedLabels } = await import('../src/jobs/durableIssueLabelProjection.js');
const { db } = core;
const ledger = core.issueDispatchLedger(db);
const redis = new RedisMock();
let paused = false;
let pausedAtAdmission = false;
after(async () => { auth.restore(); await redis.quit(); await core.closeConnection(); await rm(dir, { recursive: true, force: true }); });
await db.migrate.latest();
await setPersistedConfig(db, 'settings', { github_user_whitelist: ['alice'] });
await setPersistedConfig(db, 'primary_processing_labels', ['AI', 'build']);
await setPersistedConfig(db, 'repos_to_monitor', [{ name: 'acme/widgets', enabled: true }]);
await core.loadReposFromConfig();
await core.loadSettingsFromConfig();
await core.loadPrimaryProcessingLabelsFromConfig();
await core.initializeWebhookHandler({
    redisClient: redis, readIntakeBlocker: async () => paused ? 'runtime_unavailable' : null,
    issueProcessor: (detected, correlationId) => core.processDetectedIssue(detected, correlationId, redis,
        async () => pausedAtAdmission ? 'runtime_unavailable' : null),
    commentProcessor: async () => {}, commentDeletedHandler: async () => {}, commentEditedHandler: async () => {},
    repositoryFilter: repo => repo === 'acme/widgets',
});

const deliver = (name = 'AI', sender = alice) => core.processWebhookEvent({
    repository: { full_name: 'acme/widgets', name: 'widgets', owner: { login: 'acme' } },
    action: 'labeled', label: { name }, sender, issue: issue(),
}, 'issues', 'renewal');
const poll = () => core.fetchIssuesForRepo(github as never, 'acme/widgets', 'poll');
const attempts = () => db('issue_dispatch_attempts').where({ issue: core.githubDispatchIdentity(issue().id) }).orderBy('generation');
beforeEach(async () => {
    number++;
    beforeGitHubRead = undefined;
    paused = false;
    pausedAtAdmission = false;
    updatedAt = '2026-11-01T00:00:00Z';
    repositoryId = 33;
    await db('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'durable' });
    labels = ['AI', 'AI-done'];
    events = [event(1, 'AI-done'), event(2, 'AI', alice)];
    pages = 1;
    removed.length = 0;
});

const recoverCurrent = () => core.fetchDeferredDirectIssue(github as never, 'acme/widgets', {
    kind: 'issue', repository: 'acme/widgets', number, issueId: issue().id, trigger: 'AI', senderId: String(alice.id),
    observedAt: Date.parse(issue().updated_at), retryAt: Date.now(), reason: 'github_rate_limited',
}, 'direct-recovery');

test('a retained direct observation cannot reserve a replacement timeline event', async () => {
    labels = ['AI'];
    const at = issue().updated_at;
    events = [event(41, 'AI', alice, at)];
    const seen = await recoverCurrent();
    assert.equal(typeof seen, 'object');
    if (typeof seen !== 'object') assert.fail('Expected a direct observation bound to its timeline event');
    assert.equal(seen.recoveredTriggerEventId, '41');
    events = [...events, { ...event(42, 'AI', alice, at), event: 'unlabeled' }, event(43, 'AI', alice, at)];
    assert.deepEqual(await core.processDetectedIssue(seen, 'direct-recovery', redis), { status: 'ignored', reason: 'intent_not_current' });
    assert.equal((await attempts()).length, 0);
});

test('a verified direct observation admits exactly one durable dispatch bound to its event', async () => {
    labels = ['AI'];
    events = [event(41, 'AI', alice, issue().updated_at)];
    const seen = await recoverCurrent();
    if (typeof seen !== 'object') assert.fail('Expected a direct observation bound to its timeline event');
    assert.equal((await core.processDetectedIssue(seen, 'direct-recovery', redis)).status, 'accepted');
    assert.deepEqual(await core.processDetectedIssue(seen, 'direct-recovery', redis), { status: 'ignored', reason: 'dispatch_replay' });
    assert.equal((await attempts()).length, 1);
    assert.deepEqual(removed, []);
});

test('a human re-trigger after done, cancellation or processing gets one owned dispatch, never a producer-side restore', async () => {
    const markers = ['AI-done', 'build-processing', 'AI-cancelled'];
    labels = ['AI', ...markers, 'llm-codex', 'third-party-done', 'base-main'];
    events = [...markers.map((label, i) => event(i + 1, label)), event(4, 'AI', alice)];
    assert.equal((await deliver()).status, 'accepted');
    assert.deepEqual(await deliver(), { status: 'ignored', reason: 'dispatch_replay' });
    const [polled] = await poll();
    assert.ok(polled?.triggerReapplied);
    assert.deepEqual(await core.processDetectedIssue(polled, 'poll', redis), { status: 'ignored', reason: 'dispatch_replay' });
    assert.equal((await attempts()).length, 1);
    assert.deepEqual(removed, []);

    const slot = (await ledger.unsettled()).find(item => item.issue === core.githubDispatchIdentity(issue().id));
    assert.ok(slot);
    const job = await db('issue_dispatch_jobs').where({ dispatch_id: slot.dispatch_id }).first();
    const claimed = await ledger.claimDelivery(slot, job.id, 'parent', 'worker');
    assert.ok(claimed);
    const data = claimed.payload as IssueJobData;
    assert.equal(data.durableTriggerEventId, '4');
    // Polling saw the same label after the webhook. The first reservation owns the boundary.
    assert.deepEqual(data.issueBodySnapshot, { body: issue().body });
    assert.equal(data.issueUpdatesSince, Date.parse(issue().updated_at));
    assert.deepEqual(data.durableRouteLabels, ['AI', 'llm-codex', 'third-party-done', 'base-main']);
    assert.equal(await core.isDurableIssueTriggerStillCurrent(data), true);
    assert.equal(await ledger.beginEffects(claimed.owner), true);
    assert.equal(await publishOwnedLabels(data, async () => assert.fail('must not adopt the human receipt')), true);
    assert.deepEqual(removed.sort(), markers.sort());
    assert.deepEqual(labels, data.durableRouteLabels);
    await ledger.finish(claimed.owner, 'completed');
    assert.equal(await core.settleProjectedDispatch(ledger, slot), true);
    assert.equal((await deliver()).reason, 'dispatch_replay');
    labels.push('AI-done');
    events.push(event(5, 'AI-done'), { ...event(6, 'AI', alice), event: 'unlabeled' }, event(7, 'AI', alice));
    assert.equal((await deliver()).status, 'accepted');
    assert.deepEqual((await attempts()).map(a => a.request_key), ['github-label:4', 'github-label:7']);
});

test('polling alone can renew a done issue and selects the applied trigger rather than the first configured one', async () => {
    labels = ['AI', 'AI-done', 'build'];
    events = [event(1, 'AI', alice), event(2, 'AI-done'), event(3, 'build', alice)];
    const [polled] = await poll();
    assert.equal(polled?.renewedTrigger, 'build');
    assert.equal((await core.processDetectedIssue(polled, 'poll', redis)).status, 'accepted');
    assert.equal((await deliver('build')).reason, 'dispatch_replay');
    const [attempt] = await attempts();
    const job = await db('issue_dispatch_jobs').where({ dispatch_id: attempt.id }).first();
    const data = JSON.parse(job.payload);
    assert.equal(data.pollingOnly, true);
    assert.deepEqual(data.issueBodySnapshot, { body: issue().body });
    assert.equal(data.issueUpdatesSince, Date.parse(issue().updated_at));
    assert.deepEqual(removed, []);
});

test('a delayed same-actor application before a marker, unrelated events and wrong senders cannot revive old intent', async () => {
    events = [event(1, 'AI', alice), event(2, 'AI-done')];
    assert.equal((await deliver()).reason, 'intent_not_current');
    assert.deepEqual(await poll(), []);
    events.push(event(3, 'AI', alice));
    assert.equal((await deliver('llm-codex')).reason, 'intent_not_current');
    assert.equal((await deliver('AI', { ...alice, id: 99 })).reason, 'intent_not_current');
    assert.equal((await deliver('AI', { login: 'mallory', id: 99 })).reason, 'user_not_allowed');
    assert.deepEqual(await attempts(), []);
    assert.deepEqual(removed, []);
});

test('a missing marker, a gap in history or a withdrawn receipt fails closed until GitHub exposes the application', async () => {
    events = [event(1, 'AI-done')];
    await assert.rejects(deliver(), /timeline/);
    events = [event(2, 'AI', alice)];
    await assert.rejects(deliver(), /timeline/);
    events.unshift(event(1, 'AI-done'));
    pages = 8;
    await assert.rejects(deliver(), /timeline/);
    pages = 1;
    events.push({ ...event(3, 'AI', alice), event: 'unlabeled' });
    await assert.rejects(deliver(), /timeline/);
    assert.deepEqual(await poll(), []);
    assert.deepEqual(await attempts(), []);
    assert.deepEqual(removed, []);
    events.push(event(4, 'AI', alice));
    assert.equal((await deliver()).status, 'accepted');
});

test('a later webhook observed before the new application reaches the timeline is retryable, never authorized by time', async () => {
    events = [event(1, 'AI', alice), event(2, 'AI-done', bot, '2026-10-31T23:59:59Z')];
    await assert.rejects(deliver(), /timeline/);
    assert.deepEqual(await attempts(), []);
    events.push(event(3, 'AI', alice));
    assert.equal((await deliver()).status, 'accepted');
});

test('a paused webhook records a done-issue re-trigger for recheck, not an unrelated label', async () => {
    paused = true;
    await deliver('llm-codex');
    assert.deepEqual(await core.readAgentIntakeSkips(redis, 'issue'), []);
    assert.equal((await deliver()).reason, 'runtime_unavailable');
    const [skipped] = await core.readAgentIntakeSkips(redis, 'issue');
    assert.equal(skipped.skip.number, number);
    assert.deepEqual(await attempts(), []);
    assert.deepEqual(removed, []);
    paused = false;
    const [recovered] = await core.fetchIssuesForRepo(github as never, 'acme/widgets', 'resume', {
        issueNumbers: new Set([number]), eventIntake: true, onNoLongerEligible: async () => {},
    });
    assert.equal((await core.processDetectedIssue(recovered, 'resume', redis)).status, 'accepted');
    const [attempt] = await attempts();
    const job = await db('issue_dispatch_jobs').where({ dispatch_id: attempt.id }).first();
    const data = JSON.parse(job.payload);
    assert.deepEqual(data.issueBodySnapshot, { body: issue().body });
    assert.equal(data.issueUpdatesSince, Date.parse(issue().updated_at));
});

test('a different receipt cannot replace an occupied slot; the old parent is fenced from the new trigger', async () => {
    assert.equal((await deliver()).status, 'accepted');
    const [attempt] = await attempts();
    const job = await db('issue_dispatch_jobs').where({ dispatch_id: attempt.id }).first();
    events.push({ ...event(3, 'AI', alice), event: 'unlabeled' }, event(4, 'AI', alice));
    assert.equal((await deliver()).reason, 'dispatch_busy');
    assert.equal(await core.isDurableIssueTriggerStillCurrent(JSON.parse(job.payload)), false);
    assert.equal((await attempts()).length, 1);
    assert.deepEqual(removed, []);
});

test('a replacement marker after reservation must not be erased by the old parent', async () => {
    assert.equal((await deliver()).status, 'accepted');
    const [attempt] = await attempts();
    const job = await db('issue_dispatch_jobs').where({ dispatch_id: attempt.id }).first();
    labels.push('build-cancelled');
    assert.equal(await core.isDurableIssueTriggerStillCurrent(JSON.parse(job.payload)), false);
    labels.pop();
    events.push({ ...event(3, 'AI-done'), event: 'unlabeled' }, event(4, 'AI-done'));
    assert.equal(await core.isDurableIssueTriggerStillCurrent(JSON.parse(job.payload)), false);
    assert.deepEqual(removed, []);
});

test('legacy done exclusion remains in force, and cutover never accepts a trigger', async () => {
    await db('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'legacy' });
    assert.equal((await deliver()).reason, 'issue_has_terminal_label');
    assert.deepEqual(await poll(), []);
    await db('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'transition' });
    await assert.rejects(deliver(), /paused for cutover/);
    assert.deepEqual(await attempts(), []);
    assert.deepEqual(removed, []);
});

test('an accepted renewal keeps authorized updates while its stale labels await the worker, not before or after', async () => {
    const target = { repoOwner: 'acme', repoName: 'widgets', number };
    const update = (id: number, actor = alice, item = issue()) => core.processWebhookEvent({
        repository: { full_name: 'acme/widgets', name: 'widgets', owner: { login: 'acme' } },
        issue: item, action: 'created', sender: { ...actor, type: 'User' },
        comment: { user: { ...actor, type: 'User' }, id, body: 'Include examples.', created_at: '2026-11-01T00:01:00Z' },
    }, 'issue_comment', 'update');
    assert.equal((await update(1)).status, 'ignored');
    assert.equal((await deliver()).status, 'accepted');
    paused = true;
    assert.equal((await update(2)).status, 'accepted');
    assert.equal((await update(3, { login: 'unlisted', id: 32 })).status, 'ignored');
    assert.equal((await update(4, alice, { ...issue(), id: 2000 + number })).status, 'ignored');
    labels.push('AI-cancelled');
    assert.equal((await update(5)).status, 'ignored');
    labels.pop();
    const [attempt] = await attempts();
    const job = await db('issue_dispatch_jobs').where({ dispatch_id: attempt.id }).first();
    const slot = (await ledger.unsettled()).find(item => item.dispatch_id === attempt.id);
    assert.ok(slot);
    const parent = await ledger.admit(slot, job.id, 'worker');
    assert.ok(parent);
    assert.equal(await ledger.completeParent(parent, [{ key: 'agent/base', payload: {} }]), true);
    // A delayed delivery can still carry the stale labels after matrix handoff.
    assert.equal((await update(6)).status, 'accepted');
    const childJob = await db('issue_dispatch_jobs').where({ dispatch_id: attempt.id, kind: 'execution' }).first();
    const child = await ledger.admit(slot, childJob.id, 'child');
    assert.ok(child);
    await ledger.finish(child, 'completed');
    assert.equal((await update(7)).status, 'ignored');
    assert.deepEqual((await core.readIssueUpdates(redis, target, 0)).map(item => item.commentId), [2, 6]);
    assert.deepEqual(removed, []);
    assert.ok(!(await core.readAgentIntakeSkips(redis, 'issue')).some(entry => entry.skip.number === number));
});

test('F29: updates before a reserved comment command projects its label are journaled until the dispatch settles', async () => {
    labels = [];
    const target = { repoOwner: 'acme', repoName: 'widgets', number };
    const { tryReservePluginCommand } = await import(new URL('./plugins/durablePluginIssueDispatch.js', import.meta.resolve('@propr/core')).href) as
        typeof import('../packages/core/src/plugins/durablePluginIssueDispatch.js');
    const repository = { full_name: 'acme/widgets', name: 'widgets', owner: { login: 'acme' } };
    const comment = (id: number, created_at: string) => core.processWebhookEvent({
        repository, issue: issue(), action: 'created', sender: { ...alice, type: 'User' },
        comment: { user: { ...alice, type: 'User' }, id, body: 'Include examples.', created_at },
    }, 'issue_comment', 'update');
    const edit = (body: string) => core.processWebhookEvent({
        repository, issue: { ...issue(), body, updated_at: '2026-11-01T00:03:00Z' }, action: 'edited', sender: { ...alice, type: 'User' },
        changes: { body: { from: 'Original request' } },
    }, 'issues', 'edit');
    assert.equal((await comment(1, '2026-11-01T00:02:00Z')).status, 'ignored', 'no reservation and no trigger label');
    assert.equal(await tryReservePluginCommand({
        ...target, issueId: issue().id, commentId: 99, userId: String(alice.id), triggeringLabel: 'AI', primaryLabels: ['AI', 'build'],
        pluginCommand: { pluginId: 'p', pluginName: 'p', command: 'cmd', kind: 'prompt', instruction: 'go', extensions: { servers: [], skills: [] } },
        issueBodySnapshot: { body: 'Original request' }, issueUpdatesSince: Date.parse('2026-11-01T00:01:00.500Z'),
        readIssue: async () => ({ id: issue().id, state: 'open', labels }),
    }), 'accepted');
    assert.deepEqual(labels, [], 'the trigger label is projected only by the parent');
    assert.equal((await comment(2, '2026-11-01T00:00:30Z')).status, 'ignored', 'older than the command boundary');
    assert.equal((await comment(3, '2026-11-01T00:02:00Z')).status, 'accepted');
    assert.equal((await edit('Original request\nAlso cover errors.')).status, 'accepted');
    const [attempt] = await attempts();
    const slot = (await ledger.unsettled()).find(item => item.dispatch_id === attempt.id);
    assert.ok(slot);
    const parent = await ledger.admit(slot, (await db('issue_dispatch_jobs').where({ dispatch_id: attempt.id }).first()).id, 'worker');
    assert.ok(parent);
    assert.equal(await ledger.completeParent(parent, [{ key: 'agent/base', payload: {} }]), true);
    const child = await ledger.admit(slot, (await db('issue_dispatch_jobs').where({ dispatch_id: attempt.id, kind: 'execution' }).first()).id, 'child');
    assert.ok(child);
    await ledger.finish(child, 'completed');
    assert.equal((await comment(4, '2026-11-01T00:04:00Z')).status, 'ignored', 'a settled command no longer owns updates');
    const updates = await core.readIssueUpdates(redis, target, 0);
    assert.deepEqual(updates.map(item => item.kind), ['comment', 'body']);
    assert.equal(updates[0].commentId, 3);
});

/** A fresh service (empty in-memory dedupe) for every send; only the real
 * test database survives. Drop an outbound ACK after observing its contents. */
async function connectLabelRoundTrip(delivery: Record<string, unknown>, attempt: number, sequence: number, loseAck = false) {
    const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
    let socket!: Socket;
    class Socket extends EventEmitter {
        readyState = 1;
        constructor() { super(); socket = this; }
        send(text: string) {
            const frame = JSON.parse(text);
            if (frame.type === 'hello') { assert.ok(frame.capabilities.includes('issue_label_deferral.v1')); return; }
            resolve(frame);
            if (loseAck && frame.type === 'ack') throw new Error('test connection lost during ACK');
        }
        close() { this.readyState = 3; }
        terminate() { this.close(); }
        ping() {}
    }
    const service = new core.RoutingWebSocketIntakeService({
        routingUrl: 'wss://routing.invalid', relayToken: 'offline-only', installationId: 17, webSocketFactory: Socket,
    });
    try {
        await service.start();
        socket.emit('open');
        socket.emit('message', JSON.stringify({ type: 'event', issueLabelDeferral: { version: 1, attempt }, sequence, delivery }));
        return await Promise.race([promise, new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('no reply to synthetic delivery')), 3_000).unref())]);
    } finally { await service.stop(); }
}

function connectLabelDelivery(trigger = 'AI') {
    return { deliveryId: 'original-' + number, eventType: 'issues', repositoryName: 'acme/widgets', installationId: 17,
        payload: { mode: 'inline', rawPayload: JSON.stringify({ action: 'labeled', label: { name: trigger }, sender: alice,
            repository: { id: 33, full_name: 'acme/widgets', name: 'widgets', owner: { login: 'acme' } },
            installation: { id: 17 }, issue: issue() }) } };
}

async function beginConnectCooldown(trigger = 'AI') {
    labels = [trigger];
    events = [event(1100 + number, trigger, alice, issue().updated_at)];
    const original = connectLabelDelivery(trigger);
    const routes: string[] = [];
    const retryAt = Date.now() + 20_000;
    beforeGitHubRead = route => {
        routes.push(route);
        if (route.endsWith('/timeline')) throw new core.GitHubRateLimitError(retryAt, undefined, '17');
    };
    assert.deepEqual(await connectLabelRoundTrip(original, 0, 37), {
        type: 'issue_label_deferral.v1', deliveryId: original.deliveryId, sequence: 37, retryAtMs: retryAt,
    });
    assert.ok(routes.includes('GET /repos/{owner}/{repo}'));
    assert.ok(routes.some(route => route.endsWith('/timeline')));
    assert.equal((await attempts()).length, 0);
    beforeGitHubRead = undefined;
    return original;
}

test('negotiated original hits cooldown at final live timeline; lost accepted ACK survives restart and later withdrawal', async () => {
    const original = await beginConnectCooldown();
    const accepted = { type: 'ack', deliveryId: original.deliveryId, status: 'accepted', billing: { seatConsumed: true } };
    assert.deepEqual(await connectLabelRoundTrip(original, 1, 52, true), { ...accepted, sequence: 52 });
    assert.equal((await attempts()).length, 1);
    labels = [];
    beforeGitHubRead = () => assert.fail('an already committed receipt must not read GitHub');
    assert.deepEqual(await connectLabelRoundTrip(original, 1, 60), { ...accepted, sequence: 60 });
    assert.equal((await attempts()).length, 1);
});

for (const change of ['other withdrawn', 'other present', 'bound withdrawn', 'cancelled'] as const) {
    test(`negotiated retry proves only the bound application after unrelated label activity: ${change}`, async () => {
        // With both labels present, bind the lower-priority trigger so neither configuration
        // order nor the newest application of another trigger can select the dispatch.
        const bound = change === 'other present' ? 'build' : 'AI';
        const other = bound === 'AI' ? 'build' : 'AI';
        const original = await beginConnectCooldown(bound);
        const t1 = '2026-11-01T00:01:00Z', t2 = '2026-11-01T00:02:00Z';
        labels.push(other);
        events.push(event(5200, other, alice, t1));
        if (change === 'other withdrawn' || change === 'bound withdrawn') {
            const withdrawn = change === 'other withdrawn' ? other : bound;
            labels = labels.filter(label => label !== withdrawn);
            events.push({ ...event(5201, withdrawn, alice, t2), event: 'unlabeled' });
        } else if (change === 'cancelled') {
            labels.push(other + '-cancelled');
            events.push(event(5201, other + '-cancelled', bot, t2));
        }
        updatedAt = t2;
        const accepted = change === 'other withdrawn' || change === 'other present';
        const ack = { type: 'ack', deliveryId: original.deliveryId, sequence: 52 };
        assert.deepEqual(await connectLabelRoundTrip(original, 1, 52), accepted
            ? { ...ack, status: 'accepted', billing: { seatConsumed: true } }
            : { ...ack, status: 'ignored', reason: 'intent_not_current' });
        assert.deepEqual((await attempts()).map(attempt => attempt.request_key), accepted ? ['github-label:' + (1100 + number)] : []);
    });
}

for (const state of ['withdrawn', 'reapplied'] as const) {
    test(`restarted Connect client does not admit an original application that was ${state} before retry`, async () => {
        const original = await beginConnectCooldown();
        if (state === 'withdrawn') labels = [];
        else events = [event(1400 + number, 'AI', alice, '2026-11-01T00:01:00Z')];
        assert.deepEqual(await connectLabelRoundTrip(original, 1, 52),
            { type: 'ack', deliveryId: original.deliveryId, sequence: 52, status: 'ignored', reason: 'intent_not_current' });
        assert.equal((await attempts()).length, 0);
    });
}

for (const stage of ['before-repository-read', 'webhook', 'admission', 'before-reserve'] as const) {
    test(`a live negotiated label paused at ${stage} is durably retained and recovered without a second run or relay bill`, async () => {
        await redis.flushall();
        labels = ['AI'];
        updatedAt = new Date(Date.now() - 1_000).toISOString();
        events = [event(1600 + number, 'AI', alice, updatedAt)];
        const original = connectLabelDelivery();
        const expected = { type: 'ack', deliveryId: original.deliveryId, status: 'ignored', reason: 'runtime_unavailable' };
        paused = stage === 'before-repository-read';
        pausedAtAdmission = stage === 'admission';
        beforeGitHubRead = route => {
            if (stage === 'before-repository-read') throw new core.GitHubRateLimitError(Date.now() + 60_000, undefined, '17');
            if (stage === 'webhook' && route === 'GET /repos/{owner}/{repo}') paused = true;
            if (stage === 'before-reserve' && route.endsWith('/timeline')) pausedAtAdmission = true;
        };
        assert.deepEqual(await connectLabelRoundTrip(original, 0, 77, true), { ...expected, sequence: 77 });
        assert.deepEqual(await connectLabelRoundTrip(original, 0, 78), { ...expected, sequence: 78 });
        const retained = await core.readDueDeferredIssueLabels(redis, Date.now(), 5, 'connect');
        assert.equal(retained.length, 1, 'socket redelivery does not duplicate recovery');
        assert.equal(retained[0].receipt.issueId, issue().id);
        assert.equal(retained[0].receipt.observedAt, Date.parse(updatedAt));
        assert.equal(retained[0].receipt.trigger, 'AI');
        assert.equal(retained[0].receipt.senderId, String(alice.id));
        assert.equal(retained[0].receipt.reason, 'connect_intake_paused');
        assert.equal('deliveryId' in retained[0].receipt, false);
        assert.equal(retained[0].member.includes('Original request'), false);
        assert.deepEqual(await core.readDueDeferredIssueLabels(redis, Date.now(), 5), [], 'never handed to direct recovery');
        assert.equal((await attempts()).length, 0);
        assert.equal((await db('connect_issue_label_receipts').where({ delivery_id: original.deliveryId })).length, 0);

        paused = false;
        pausedAtAdmission = false;
        beforeGitHubRead = undefined;
        await core.publishAgentIntakeReadiness(redis, 'synthetic-worker', 'ready');
        const stopRecovery = scheduleSkippedIssueRecovery({ redis, intervalMs: 60_000 });
        await stopRecovery(); // Drain the first pass of the actual Connect producer.
        await recoverSkippedIssues(redis);
        assert.deepEqual(await core.readDueDeferredIssueLabels(redis, Date.now(), 5, 'connect'), []);
        assert.deepEqual((await attempts()).map(attempt => attempt.request_key), ['github-label:' + (1600 + number)]);
        assert.equal((await db('connect_issue_label_receipts').where({ delivery_id: original.deliveryId })).length, 0);
    });
}

for (const otherWithdrawn of [true, false]) {
    test(`Connect pause recovery proves the retained application when another trigger was ${otherWithdrawn ? 'withdrawn' : 'left present'}`, async () => {
        await redis.flushall();
        const bound = otherWithdrawn ? 'AI' : 'build', other = otherWithdrawn ? 'build' : 'AI';
        labels = [bound];
        updatedAt = new Date(Date.now() - 3_000).toISOString();
        const originalAt = Date.parse(updatedAt);
        events = [event(6800 + number, bound, alice, updatedAt)];
        paused = true;
        const original = connectLabelDelivery(bound);
        assert.deepEqual(await connectLabelRoundTrip(original, 0, 100), {
            type: 'ack', deliveryId: original.deliveryId, sequence: 100, status: 'ignored', reason: 'runtime_unavailable',
        });
        assert.equal((await core.readDueDeferredIssueLabels(redis, Date.now(), 5, 'connect')).length, 1);
        assert.equal((await attempts()).length, 0);

        events.push(event(5200, other, alice, new Date(originalAt + 1_000).toISOString()));
        updatedAt = new Date(originalAt + 2_000).toISOString();
        if (otherWithdrawn) events.push({ ...event(5201, other, alice, updatedAt), event: 'unlabeled' });
        else labels.push(other);
        paused = false;
        await core.publishAgentIntakeReadiness(redis, 'synthetic-worker', 'ready');
        await recoverSkippedIssues(redis);
        await recoverSkippedIssues(redis);
        assert.deepEqual((await attempts()).map(attempt => attempt.request_key), ['github-label:' + (6800 + number)]);
        assert.deepEqual(await core.readDueDeferredIssueLabels(redis, Number.MAX_SAFE_INTEGER, 5, 'connect'), []);
        assert.equal((await db('connect_issue_label_receipts').where({ delivery_id: original.deliveryId })).length, 0);
    });
}

for (const state of ['withdrawn', 'reapplied', 'repository-replaced'] as const) {
    test(`Connect pause recovery cannot resume an original that was ${state}`, async () => {
        await redis.flushall();
        labels = ['AI'];
        updatedAt = new Date(Date.now() - 3_000).toISOString();
        events = [event(1700 + number, 'AI', alice, updatedAt)];
        paused = true;
        const original = connectLabelDelivery();
        assert.equal((await connectLabelRoundTrip(original, 0, 100)).status, 'ignored');
        assert.equal((await core.readDueDeferredIssueLabels(redis, Date.now(), 5, 'connect')).length, 1);
        if (state === 'withdrawn') labels = [];
        else if (state === 'reapplied') {
            const later = new Date(Date.parse(updatedAt) + 1_000).toISOString();
            events.push({ ...event(1800 + number, 'AI', alice, later), event: 'unlabeled' }, event(1900 + number, 'AI', alice, later));
        } else {
            repositoryId++;
            beforeGitHubRead = route => assert.equal(route, 'GET /repos/{owner}/{repo}', 'fail closed before touching the replacement issue');
        }
        paused = false;
        await core.publishAgentIntakeReadiness(redis, 'synthetic-worker', 'ready');
        await recoverSkippedIssues(redis, true);
        assert.equal((await core.readDueDeferredIssueLabels(redis, Date.now(), 5, 'connect')).length, 1, 'direct intake does not consume this observation');
        await recoverSkippedIssues(redis);
        assert.deepEqual(await core.readDueDeferredIssueLabels(redis, Number.MAX_SAFE_INTEGER, 5, 'connect'), []);
        assert.equal((await attempts()).length, 0);
        assert.equal((await db('connect_issue_label_receipts').where({ delivery_id: original.deliveryId })).length, 0);
    });
}

for (const stage of ['webhook', 'admission'] as const) {
    test(`an offered cooldown retry paused at ${stage} cannot fall through to local recovery`, async () => {
        await redis.flushall();
        const original = await beginConnectCooldown();
        paused = stage === 'webhook';
        pausedAtAdmission = stage === 'admission';
        assert.deepEqual(await connectLabelRoundTrip(original, 1, 200), {
            type: 'ack', deliveryId: original.deliveryId, sequence: 200, status: 'blocked', reason: 'runtime_unavailable',
        });
        assert.deepEqual(await core.readAgentIntakeSkips(redis, 'issue'), []);
        assert.equal((await attempts()).length, 0);
    });
}

test('Connect pause recovery holds an observation across installation or dispatch mode changes', async () => {
    await redis.flushall();
    labels = ['AI'];
    updatedAt = new Date(Date.now() - 3_000).toISOString();
    paused = true;
    const original = connectLabelDelivery();
    assert.equal((await connectLabelRoundTrip(original, 0, 300)).status, 'ignored');
    await core.publishAgentIntakeReadiness(redis, 'synthetic-worker', 'ready');
    let reads = 0;
    beforeGitHubRead = () => { reads++; };
    process.env.GH_INSTALLATION_ID = '19';
    try {
        await recoverSkippedIssues(redis);
        assert.equal(reads, 0);
        const [observation] = await core.readDueDeferredIssueLabels(redis, Number.MAX_SAFE_INTEGER, 5, 'connect');
        assert.equal(observation.receipt.reason, 'connect_intake_paused');
        // Make the held member due without moving the test wall clock.
        await core.settleDeferredIssueLabel(redis, observation.member, Date.now() - 1, 'connect');
    } finally { process.env.GH_INSTALLATION_ID = '17'; }
    await db('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'legacy' });
    await recoverSkippedIssues(redis);
    assert.equal(reads, 0);
    assert.equal((await core.readDueDeferredIssueLabels(redis, Number.MAX_SAFE_INTEGER, 5, 'connect')).length, 1);
    assert.equal((await attempts()).length, 0);
});


test('real webhook and poll ingress invalidate ordinary priority observations without a replacement dispatch', async () => {
    await setPersistedConfig(db, 'repos_to_monitor', [{ name: 'acme/widgets', enabled: true,
        ordinaryIssueQueue: { priorityLabels: ['p1', 'p2', 'p3'], respectBlockedBy: false } }]);
    await core.loadReposFromConfig();
    try {
        labels = ['AI', 'p3']; events = [event(9901 + number, 'AI', alice)];
        assert.equal((await deliver()).status, 'accepted');
        const slot = (await ledger.unsettled()).find(item => item.issue === core.githubDispatchIdentity(issue().id));
        assert.ok(slot);
        const job = await db('issue_dispatch_jobs').where({ dispatch_id: slot.dispatch_id }).first();
        const first = await ledger.ordinaryQueueSnapshot(slot, job.id, 'parent');
        assert.ok(first);
        labels = ['AI', 'p1'];
        await deliver('p1'); // not a new processing-label application
        const second = await ledger.ordinaryQueueSnapshot(slot, job.id, 'parent');
        assert.equal(second?.labelRevision, first.labelRevision + 1);
        assert.equal((await attempts()).length, 1);
        assert.equal((await ledger.claimOrdinaryDelivery({ identity: slot, jobId: job.id, kind: 'parent' }, job.id, first)).outcome, 'changed');
        await poll(); // same labels: no extra revision
        assert.equal((await ledger.ordinaryQueueSnapshot(slot, job.id, 'parent'))?.labelRevision, second?.labelRevision);
        labels = ['AI', 'p2'];
        await poll();
        assert.equal((await ledger.ordinaryQueueSnapshot(slot, job.id, 'parent'))?.labelRevision, first.labelRevision + 2);
        assert.equal((await attempts()).length, 1);
        assert.deepEqual(removed, []);
    } finally {
        await setPersistedConfig(db, 'repos_to_monitor', [{ name: 'acme/widgets', enabled: true }]);
        await core.loadReposFromConfig();
    }
});
