import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, mock, type TestContext } from 'node:test';
import knex from 'knex';
import { addCutoverLegacyFixture, dispatchMigrations } from './fixtures/issueDispatchCutover.js';
import { up as createConnectReceipts } from '../src/db/migrations/20261222000000_create_connect_issue_label_receipts.js';
import { GitHubRateLimitError } from '../src/auth/githubRateLimit.js';
import { closeConnection } from '../src/db/connection.js';
import { issueDispatchLedger } from '../src/queue/issueDispatchLedger.js';

after(closeConnection);

const at = '2026-12-22T00:01:00Z';
const binding = { installationId: '44', deliveryId: 'original', repositoryId: 7, issueId: 123, repository: 'org/repo',
    number: 17, trigger: 'AI', senderId: '21', observedAt: Date.parse(at) };
const detection = { id: 123, number: 17, repoOwner: 'org', repoName: 'repo', title: 'fixture', url: '', labels: ['AI'],
    createdAt: at, updatedAt: at, source: 'webhook' as const, triggerReapplied: true, triggeredBy: 'author', triggeredById: '21' };
let live = { state: 'open', id: 123, labels: [{ name: 'AI' }] };
let application = [{ id: 55, event: 'labeled', actor: { id: 21, login: 'author' }, label: { name: 'AI' }, created_at: at }];
const request = mock.fn(async (route: string) => route.endsWith('/timeline') ? { headers: {}, data: application } : { data: live });
await mock.module('../src/auth/githubAuth.js', { namedExports: { getAuthenticatedOctokit: async () => ({ request }) } });
await mock.module('../src/daemon/issueTriggerAuthorization.js', { namedExports: { isAuthorizedIssueTriggerActor: () => true } });
await mock.module('../src/services/taskSubmissionService.js', { namedExports: { findIssueSubmission: async () => null } });
await mock.module('../src/daemon/durableManualPlanStart.js', {
    namedExports: { ManualPlanOccurrenceChanged: class ManualPlanOccurrenceChanged extends Error {}, prepareDurableManualPlan: async () => undefined },
});
const { admitDurableDetectedIssue } = await import('../src/daemon/durableIssueDetection.js');
const { ConnectIssueLabelPreAdmissionCooldown, readConnectIssueLabelReceipt, connectIssueLabelReceiptRow, supportsConnectIssueLabelReceipt } =
    await import('../src/daemon/connectIssueLedgerReceipt.js');
const redis = { get: async () => null } as never;
const triggers = { trigger: 'AI', triggers: ['AI'] };
const accepted = { status: 'accepted', billing: { seatConsumed: true } };

async function setup(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'propr-connect-label-receipt-'));
    const connect = () => knex({
        client: 'better-sqlite3', connection: { filename: join(dir, 'dispatch.sqlite') },
        useNullAsDefault: true, pool: { min: 0, max: 1 },
    });
    const first = connect();
    const restarted = connect();
    t.after(async () => { await Promise.all([first.destroy(), restarted.destroy()]); await rm(dir, { force: true, recursive: true }); });
    await addCutoverLegacyFixture(first);
    for (const migration of dispatchMigrations) await migration.up(first);
    await createConnectReceipts(first);
    assert.equal(await supportsConnectIssueLabelReceipt(first), false);
    await first('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'durable' });
    assert.equal(await supportsConnectIssueLabelReceipt(restarted), true);
    return { first, restarted };
}

test('lost terminal ACK replays original billing even after restart and withdrawal, without publishing twice', async t => {
    const { first, restarted } = await setup(t);
    const issue = { ...detection, connectLabelReceipt: binding };
    assert.deepEqual(await admitDurableDetectedIssue(first, redis, issue, triggers), accepted); // drop ACK
    const parent = await first('issue_dispatch_jobs').first();
    assert.equal(parent.state, 'pending');
    assert.equal(parent.published_at, null, 'reservation ACK does not wait for Redis');
    assert.deepEqual(await admitDurableDetectedIssue(first, redis, { ...issue, connectLabelReceipt: { ...binding, deliveryId: 'other' } }, triggers),
        { status: 'ignored', reason: 'dispatch_replay' }, 'a different delivery for the same timeline event does not bill');
    await first.destroy();
    live = { ...live, state: 'closed', labels: [] };
    const calls = request.mock.callCount();
    assert.deepEqual(await readConnectIssueLabelReceipt(binding, restarted), accepted);
    assert.deepEqual(await admitDurableDetectedIssue(restarted, redis, issue, triggers), accepted);
    assert.equal(request.mock.callCount(), calls, 'no GitHub read is needed to reconstruct a committed ACK');
    assert.equal(await readConnectIssueLabelReceipt({ ...binding, installationId: '45' }, restarted), null);
    await assert.rejects(readConnectIssueLabelReceipt({ ...binding, issueId: 124 }, restarted), /delivery binding changed/);
    const published: string[] = [];
    const ledger = issueDispatchLedger(restarted);
    await ledger.publishPending(async job => { published.push(job.jobId); });
    await ledger.publishPending(async job => { published.push(job.jobId); });
    assert.deepEqual(published, [parent.id]);
    assert.equal((await restarted('connect_issue_label_receipts').select('*')).length, 1);
});

test('open issue with a different application or identity does not admit or create an ACK receipt', async t => {
    const { first } = await setup(t);
    const issue = { ...detection, connectLabelReceipt: binding };
    live = { ...live, state: 'open', id: 124, labels: [{ name: 'AI' }] };
    assert.deepEqual(await admitDurableDetectedIssue(first, redis, issue, triggers), { status: 'ignored', reason: 'intent_not_current' });
    live = { ...live, id: 123 };
    application = [{ ...application[0], id: 56, created_at: '2026-12-22T00:02:00Z' }];
    assert.deepEqual(await admitDurableDetectedIssue(first, redis, issue, triggers), { status: 'ignored', reason: 'intent_not_current' });
    application = [{ ...application[0], created_at: '2026-12-22T00:00:00Z' }];
    await assert.rejects(admitDurableDetectedIssue(first, redis, issue, triggers), /no matching timestamp/);
    assert.deepEqual(await first('issue_dispatch_jobs'), []);
    assert.equal(await readConnectIssueLabelReceipt(binding, first), null);
});

test('the receipt is absent for rolled-back admission and cannot be inherited by a polling winner', async t => {
    const { first, restarted } = await setup(t);
    const ledger = issueDispatchLedger(first);
    const request = { issue: 'github/issue/123', observedGeneration: 0, requestKey: 'github-label:55',
        jobPrefix: 'fixture', intent: {}, parentPayload: {} };
    const connect = { ...request, connectLabelReceipt: connectIssueLabelReceiptRow(binding, true) };
    await assert.rejects(ledger.reserve(connect, async () => { throw new Error('injected occurrence conflict'); }), /occurrence conflict/);
    assert.equal(await readConnectIssueLabelReceipt(binding, restarted), null);
    assert.deepEqual(await restarted('issue_dispatch_jobs'), []);
    assert.equal((await ledger.reserve(request)).outcome, 'accepted', 'polling reserved the same exact label');
    assert.equal((await issueDispatchLedger(restarted).reserve(connect)).outcome, 'replay');
    assert.equal(await readConnectIssueLabelReceipt(binding, restarted), null, 'another source does not bill the losing delivery');
});

test('a configured bot’s original delivery replays seat-free acceptance instead of consuming a seat', async t => {
    const { first, restarted } = await setup(t);
    live = { ...live, state: 'open', id: 123, labels: [{ name: 'AI' }] };
    application = [{ ...application[0], actor: { id: 21, login: 'configured[bot]' }, created_at: at }];
    const issue = { ...detection, triggeredBy: 'configured[bot]', connectLabelReceipt: binding };
    const seatFree = { status: 'accepted', billing: { seatConsumed: false } };
    assert.deepEqual(await admitDurableDetectedIssue(first, redis, issue, triggers), seatFree);
    assert.deepEqual(await readConnectIssueLabelReceipt(binding, restarted), seatFree);
});

test('a late read cooldown is deferrable only for its own installation and commits nothing', async t => {
    const { first } = await setup(t);
    const issue = { ...detection, connectLabelReceipt: binding };
    const retryAt = Date.parse('2026-12-22T00:02:00Z');
    for (const installationId of ['44', 'another', undefined]) {
        const error = Object.assign(new GitHubRateLimitError(retryAt), { installationId });
        request.mock.mockImplementation(async route => {
            if (route.endsWith('/timeline')) throw error;
            return { data: { id: 123, state: 'open', labels: [{ name: 'AI' }] } };
        });
        await assert.rejects(admitDurableDetectedIssue(first, redis, issue, triggers), failure => installationId === '44'
            ? failure instanceof ConnectIssueLabelPreAdmissionCooldown && failure.retryAt === retryAt && failure.binding === binding
            : failure === error);
        assert.equal(await readConnectIssueLabelReceipt(binding, first), null);
        assert.deepEqual(await first('issue_dispatch_jobs'), []);
    }
});
