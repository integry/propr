import assert from 'node:assert/strict';
import test, { after, mock } from 'node:test';
import knex from 'knex';
import { up as migrateLedger } from '../src/db/migrations/20261211000000_create_issue_dispatch_ledger.js';
import { up as migrateEffects } from '../src/db/migrations/20261211002000_guard_issue_dispatch_effects.js';
import { durablePlanSelectors } from '../src/services/taskPlanning/durablePlanSelectors.js';

const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
after(() => db.destroy());
await migrateLedger(db);
await migrateEffects(db);
await db.schema.createTable('plan_issues', table => {
    table.increments('id');
    table.text('draft_id');
    table.text('repository');
    table.integer('issue_number');
    table.text('status');
    table.text('issue_dispatch_id');
    table.text('task_id');
});
await db.schema.createTable('task_drafts', table => {
    table.text('draft_id').primary();
    table.text('context_config');
    table.timestamp('updated_at');
});
await db.schema.createTable('epic_execution_queues', table => {
    table.text('draft_id'); table.text('execution_id'); table.text('status');
});
await db.schema.createTable('epic_execution_queue_issues', table => {
    table.text('draft_id'); table.text('execution_id'); table.integer('issue_number'); table.text('state'); table.bigInteger('dispatched_at');
});
await db('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'durable' });
await db('task_drafts').insert({ draft_id: 'draft', context_config: JSON.stringify({ baseBranch: 'release' }) });
await db('plan_issues').insert({ id: 1, draft_id: 'draft', repository: 'org/repo', issue_number: 71, status: 'pending', task_id: null });

const tracking = mock.fn(async () => null);
await mock.module('../src/db/connection.js', { namedExports: { db, closeConnection: async () => {} } });
await mock.module('../src/services/taskPlanning/epicTrackingIssue.js', { namedExports: { ensureEpicTrackingIssue: tracking } });
await mock.module('../src/services/pullRequestStatus/pullRequestStatusInitialBlock.js', { namedExports: { initialPullRequestStatusBlock: async () => null } });
await mock.module('../src/services/pullRequestStatus/pullRequestStatusTitle.js', { namedExports: { initialPullRequestTitle: async (_repo: string, title: string) => title } });
const { issueDispatchLedger } = await import('../src/queue/issueDispatchLedger.js');
const { reserveIssueIngress } = await import('../src/services/issueDispatchIngress.js');
const { prepareDurablePlan, publishDurablePlanPreparation } = await import('../src/services/taskPlanning/durablePlanPreparation.js');

test('only the exact winner publishes frozen base/epic resources and recovers an ambiguous result by read-back', async () => {
    const prep = prepareDurablePlan('release', { draftId: 'draft', firstIssueNumber: 71, planName: 'Name on admission' });
    const label = prep.epic!.label;
    assert.equal(prepareDurablePlan('release', { draftId: 'draft', firstIssueNumber: 71, planName: 'A renamed plan' }).epic?.label, label);
    const branch = label.slice(5);
    const routing = durablePlanSelectors({
        current: ['base-stale', 'level-high', 'llm-old'], models: ['llm-selected'], triggeringLabel: 'AI',
        autoMerge: true, epicLabel: label, fallbackBranch: 'release', preserveIssueBases: false,
    });
    const data = { repoOwner: 'org', repoName: 'repo', number: 71, triggeringLabel: 'AI', ...routing, durablePlanPreparation: prep };
    const ledger = issueDispatchLedger(db);
    const reserve = (occurrenceId: string) => reserveIssueIngress(ledger, {
        issueId: 90, observedGeneration: 0, data, source: { kind: 'plan', occurrenceId },
        occurrence: { plan: { id: 1, draftId: 'draft', taskId: null, startProcessing: true } },
    });
    const outcomes = await Promise.all([reserve('start-1'), reserve('start-2')]);
    assert.deepEqual(outcomes.map(result => result.outcome).sort(), ['accepted', 'busy']);
    const winner = outcomes.find(result => 'jobId' in result)!;
    const owner = await ledger.admit(winner.identity, winner.jobId, 'bound-parent');
    assert.ok(owner);
    const request = mock.fn(async (route: string, params: Record<string, unknown>) => {
        if (route === 'GET /repos/{owner}/{repo}') return { data: { default_branch: 'main' } };
        if (route.includes('/git/ref/{ref}')) {
            const sha = refs.get(String(params.ref).slice('heads/'.length));
            if (!sha) throw Object.assign(new Error('not found'), { status: 404 });
            return { data: { object: { sha } } };
        }
        if (route.startsWith('POST') && route.endsWith('/git/refs')) {
            refs.set(String(params.ref).slice('refs/heads/'.length), String(params.sha));
            return { data: {} };
        }
        if (route === 'GET /repos/{owner}/{repo}/labels/{name}') {
            if (!labels.has(String(params.name))) throw Object.assign(new Error('not found'), { status: 404 });
            return { data: {} };
        }
        if (route.startsWith('POST') && route.endsWith('/labels')) {
            labels.add(String(params.name)); return { data: {} };
        }
        if (route.startsWith('GET') && route.endsWith('/pulls')) {
            assert.equal(params.head, `org:${branch}`); assert.equal(params.base, 'release');
            return { data: prs };
        }
        if (route.startsWith('POST') && route.endsWith('/pulls')) {
            assert.equal(params.head, branch); assert.equal(params.base, 'release');
            prs.push({ number: 99, html_url: 'https://github.com/org/repo/pull/99', body: String(params.body) });
            throw new Error('lost PR POST response');
        }
        throw new Error(`unhandled ${route}`);
    });
    const refs = new Map([['main', 'base-sha']]);
    const labels = new Set<string>();
    const prs: Array<{ number: number; html_url: string; body: string }> = [];
    const publish = (claim = owner) => publishDurablePlanPreparation(data, claim, {
        database: db, getOctokit: async () => ({ request }) as never,
    });
    await assert.rejects(publish(), /lost its exact parent claim/);
    assert.equal(request.mock.callCount(), 0);
    assert.equal(tracking.mock.callCount(), 0);
    assert.equal(JSON.parse((await db('task_drafts').first()).context_config).epicLabel, undefined);
    assert.equal(await ledger.beginEffects(owner), true);
    await assert.rejects(publish({ ...owner, token: 'stale worker' }), /lost its exact parent claim/);
    assert.equal(request.mock.callCount(), 0);
    await assert.rejects(publish(), /lost PR POST response/);
    await publish();
    assert.deepEqual([...refs], [['main', 'base-sha'], ['release', 'base-sha'], [branch, 'base-sha']]);
    assert.deepEqual([...labels], [label]);
    assert.equal(request.mock.calls.filter(call => call.arguments[0].startsWith('POST')).length, 4, 'two refs, one label, one PR only');
    assert.equal(tracking.mock.callCount(), 1);
    assert.deepEqual(JSON.parse((await db('task_drafts').first()).context_config),
        { baseBranch: 'release', epicLabel: label, epicPrNumber: 99 });
    assert.deepEqual(data.durableRouteLabels, ['level-high', 'llm-selected', label, 'auto-merge', 'AI']);
});
