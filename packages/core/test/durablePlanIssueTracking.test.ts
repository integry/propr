import assert from 'node:assert/strict';
import test, { after, beforeEach, mock } from 'node:test';
import knex from 'knex';
import { up as migrateDispatch } from '../src/db/migrations/20261211000000_create_issue_dispatch_ledger.js';
import { up as migrateJournal } from '../src/db/migrations/20261112160000_create_repository_events.js';

const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
after(() => db.destroy());
await migrateDispatch(db);
await migrateJournal(db);
await db.schema.createTable('plan_issues', table => {
    table.increments('id');
    table.text('draft_id');
    table.text('repository');
    table.integer('issue_number');
    table.text('status');
    table.text('issue_dispatch_id').nullable();
    table.text('task_id').nullable();
    table.integer('pr_number').nullable();
    table.timestamp('created_at').defaultTo(db.fn.now());
    table.timestamp('updated_at').defaultTo(db.fn.now());
});

const live = { issueState: 'open', prState: 'open', mergedAt: null as string | null, onRead: undefined as (() => Promise<void>) | undefined };
const refreshes: Array<{ draft: string; status: string }> = [];
await mock.module('../src/db/connection.js', { namedExports: { db, closeConnection: async () => {} } });
await mock.module('../src/auth/githubAuth.js', { namedExports: { getAuthenticatedOctokit: async () => ({ request: async (route: string) => {
    await live.onRead?.();
    if (route.includes('/pulls/')) return { data: { state: live.prState, merged_at: live.mergedAt } };
    return { data: { state: live.issueState, id: 777 } };
} }) } });
await mock.module('../src/webhook/planIssueTrackingHelpers.js', { namedExports: { checkAndMigrateRepositoryFromWebhook: async () => {} } });
await mock.module('../src/webhook/pullRequestJournalEvents.js', { namedExports: { journalPullRequestWebhook: async () => {} } });
await mock.module('../src/services/notificationService.js', { namedExports: { notificationService: {
    markPullRequestMergedAndDismissNotifications: async () => {},
    dismissNotificationsForPullRequest: async () => {},
    recordPullRequestOutcome: async () => {},
} } });
await mock.module('../src/utils/eventPublisher.js', { namedExports: { getEventPublisher: () => ({ publishActivity: async () => true }) } });
await mock.module('../src/services/taskPlanningService.js', { namedExports: { checkAndUpdateDraftStatus: async () => {} } });
const journal = await import('../src/config/planIssueStatusJournal.js');
await mock.module('../src/config/planIssueStatusJournal.js', { namedExports: { ...journal, notifyEpicQueue: async (draft: string, _issue: number, status: string) => { refreshes.push({ draft, status }); } } });
const { handlePlanIssueStatusUpdate, handlePlanPRUpdate } = await import('../src/webhook/planIssueTracking.js');

const repository = { full_name: 'org/repo' };
const issue = (action: string) => handlePlanIssueStatusUpdate({ action, repository, issue: { id: 777, number: 7, labels: [{ name: 'AI' }] } } as never, 'test');
const pull = (action: string, number: number, merged = false) => handlePlanPRUpdate({
    action, repository, pull_request: { number, body: 'Closes #7', title: 'A title', merged },
} as never, 'test');
const issueRow = (draft: string) => db('plan_issues').where({ draft_id: draft });
const status = async (draft = 'current') => (await issueRow(draft).first()).status;

beforeEach(async () => {
    await db('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'durable' });
    await db('plan_issues').delete();
    await db('repository_events').delete();
    live.issueState = 'open'; live.prState = 'open'; live.mergedAt = null; live.onRead = undefined;
    refreshes.length = 0;
    await db('plan_issues').insert([
        { draft_id: 'history', repository: repository.full_name, issue_number: 7, pr_number: 9, status: 'under_review' },
        { draft_id: 'current', repository: repository.full_name, issue_number: 7, pr_number: 9, status: 'pending' },
    ]);
});

test('unowned labels and PR body references cannot mutate or claim a durable plan occurrence', async () => {
    await issue('labeled');
    assert.equal(await status(), 'pending');
    await issueRow('current').update({ pr_number: null });
    await pull('opened', 17);
    assert.equal((await issueRow('current').first()).pr_number, null, 'a body-only PR also cannot claim an unbound pending occurrence');
    await issueRow('current').update({ issue_dispatch_id: 'current-dispatch', pr_number: 9, status: 'processing' });
    live.prState = 'closed';
    await pull('opened', 17);
    await pull('closed', 9, true);
    assert.equal(await status(), 'processing');
    assert.equal(await status('history'), 'under_review');
    assert.equal((await issueRow('current').first()).pr_number, 9);
    assert.deepEqual(refreshes, []);
});

test('a linked PR keeps close, reopen and merge lifecycle on its exact row', async () => {
    await issueRow('current').update({ issue_dispatch_id: 'current-dispatch', status: 'under_review' });
    await pull('closed', 9);
    assert.equal(await status(), 'closed');
    await pull('reopened', 9);
    assert.equal(await status(), 'under_review');
    await issueRow('current').update({ issue_dispatch_id: null });
    await pull('closed', 9, true);
    assert.equal(await status(), 'merged');
    assert.equal(await status('history'), 'under_review');
    assert.deepEqual(refreshes.map(r => [r.draft, r.status]), [['current', 'closed'], ['current', 'under_review'], ['current', 'merged']]);
});

test('an issue close is ignored after reopen and cannot update a replacement while verification is in flight', async () => {
    await issue('closed');
    assert.equal(await status(), 'pending');
    live.issueState = 'closed';
    live.onRead = async () => { await issueRow('current').update({ issue_dispatch_id: 'replacement', task_id: 'next', status: 'processing' }); };
    await issue('closed');
    assert.equal(await status(), 'processing');
    live.onRead = undefined;
    await issue('closed');
    assert.equal(await status(), 'processing', 'the active ledger occurrence owns closure');
    await issueRow('current').update({ issue_dispatch_id: null });
    await issue('closed');
    assert.equal(await status(), 'closed');
    assert.equal(await status('history'), 'under_review');
});

test('PR recovery cannot commit after its exact association changes during live verification', async () => {
    await issueRow('current').update({ status: 'closed' });
    live.onRead = async () => { await issueRow('current').update({ status: 'processing', issue_dispatch_id: 'replacement', task_id: 'next' }); };
    await pull('reopened', 9);
    assert.equal(await status(), 'processing');
    assert.equal(await status('history'), 'under_review');
    assert.deepEqual(refreshes, []);
});
