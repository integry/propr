import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { after, beforeEach, mock, test } from 'node:test';
import knex from 'knex';
import type { IssueCommentEvent } from '@octokit/webhooks-types';

/**
 * The optional epic tracking issue (`epic_tracking_issue_enabled`): created once when an epic plan
 * starts, with the plan's issues attached as GitHub sub-issues (a task list when that API is
 * unavailable), closed as completed when the plan lands, and never treated as work at intake.
 */
const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
const warnings: Array<{ fields: unknown; message: string }> = [];
const log = {
    info() {}, debug() {}, error() {}, fatal() {}, trace() {},
    warn(fields: unknown, message: string) { warnings.push({ fields, message }); },
    withCorrelation: () => log,
    child: () => log,
};

type Call = { route: string; parameters: Record<string, unknown> };
let calls: Call[] = [];
let respond: (route: string, parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
const request = async (route: string, parameters: Record<string, unknown>) => {
    calls.push({ route, parameters });
    return respond(route, parameters);
};

await mock.module('../src/db/connection.js', { namedExports: { db: database, closeConnection: async () => {} } });
await mock.module('../src/utils/logger.js', { defaultExport: log, namedExports: { generateCorrelationId: () => 'test' } });
await mock.module('../src/utils/eventPublisher.js', { namedExports: {
    getEventPublisher: () => ({ publishActivity: async () => true }),
} });
await mock.module('../src/auth/githubAuth.js', { namedExports: {
    getAuthenticatedOctokit: async () => ({ request }),
    getGitHubInstallationToken: async () => 'token',
} });
await mock.module('../src/daemon/issueTriggerAuthorization.js', { namedExports: { isAuthorizedIssueTriggerActor: () => true } });
const configLoader = await import('../src/daemon/configLoader.js');
await mock.module('../src/daemon/configLoader.js', { namedExports: {
    ...configLoader, getPrimaryProcessingLabels: () => ['AI'], loadPrimaryProcessingLabelsFromConfig: async () => undefined,
} });
const pluginCommands = await import('../src/plugins/pluginCommands.js');
await mock.module('../src/plugins/pluginCommands.js', { namedExports: {
    ...pluginCommands,
    // An enabled plugin `prompt` command matches every issue comment here, so only the tracking issue guard can refuse it.
    resolveCommentPluginCommand: async () => ({ status: 'prompt', command: { name: 'implement' } }),
} });

const {
    ensureEpicTrackingIssue, syncEpicTrackingIssue, isEpicTrackingIssue, buildEpicTrackingIssueBody, summarizeEpicBrief, EpicTrackingIssueLookupError,
} = await import('../src/services/taskPlanning/epicTrackingIssue.js');
const { registerEpicTrackingIssueLandingSubscriber, reconcileEpicTrackingIssueClosures } = await import('../src/services/taskPlanning/epicTrackingIssueClosure.js');
const { updatePlanIssueByPR } = await import('../src/config/planIssueManager.js');
const { recordEpicPullRequestLanding, clearPlanLandedSubscribers } = await import('../src/services/taskPlanning/planLanding.js');
const { processDetectedIssue } = await import('../src/daemon/issueDetection.js');
const { processIssueCommentCommand } = await import('../src/webhook/issueCommentCommands.js');
const { buildEpicPRBody, linkEpicPRFromTrackingIssue, linkStoredTrackingIssueInEpicPR, storedEpicTrackingIssue } = await import('../src/webhook/epicPRBody.js');
const { loadEpicTrackingIssueEnabled } = await import('../src/config/configManagerEpicTrackingIssue.js');
const { recordPlanEpicPullRequest } = await import('../src/services/taskPlanning/planSpendSources.js');

await database.migrate.latest({ directory: fileURLToPath(new URL('../src/db/migrations/', import.meta.url)) });
after(async () => database.destroy());

const REPOSITORY = 'acme/repo';
const PLAN = '33333333-3333-4333-8333-333333333333';
const TRACKING = 900;
const ISSUES = [101, 102, 103];
const target = { draftId: PLAN, owner: 'acme', repo: 'repo' };

function defaultResponder(route: string, parameters: Record<string, unknown>): Promise<{ data: unknown }> {
    if (route === 'POST /repos/{owner}/{repo}/issues') return Promise.resolve({ data: { number: TRACKING, id: 9000 } });
    if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}') return Promise.resolve({ data: { id: 5000 + Number(parameters.issue_number) } });
    if (route === 'GET /repos/{owner}/{repo}/issues') return Promise.resolve({ data: [] });
    return Promise.resolve({ data: {} });
}

function httpError(status: number): Error & { status: number } {
    return Object.assign(new Error(`HTTP ${status}`), { status });
}

async function storedContext(): Promise<Record<string, unknown>> {
    const row = await database('task_drafts').where({ draft_id: PLAN }).first('context_config');
    return JSON.parse(row.context_config);
}

const routes = (route: string) => calls.filter(call => call.route === route);

beforeEach(async () => {
    for (const table of ['repository_events', 'plan_issues', 'task_drafts', 'system_configs']) await database(table).delete();
    clearPlanLandedSubscribers();
    calls = [];
    warnings.length = 0;
    respond = defaultResponder;
    await database('task_drafts').insert({
        draft_id: PLAN, user_id: '1', repository: REPOSITORY, name: 'Checkout revamp', status: 'pr_created',
        initial_prompt: 'Rebuild the checkout so it supports saved cards.\n\nDetails that are not part of the summary.',
        context_config: JSON.stringify({ epicLabel: 'base-101-epic-checkout-abc', epicPrNumber: 500, maxPlanCostUsd: 12 }),
    });
    for (const issue of ISSUES) await database('plan_issues').insert({ draft_id: PLAN, repository: REPOSITORY, issue_number: issue, status: 'pending' });
});

test('setting on: starting an epic plan creates one tracking issue and attaches every plan issue as a sub-issue', async () => {
    await database('system_configs').insert({ key: 'epic_tracking_issue_enabled', value: JSON.stringify(true) });

    const number = await ensureEpicTrackingIssue(target, { database, request, log });

    assert.equal(number, TRACKING);
    const [created] = routes('POST /repos/{owner}/{repo}/issues');
    assert.equal(routes('POST /repos/{owner}/{repo}/issues').length, 1);
    assert.equal(created.parameters.title, 'Checkout revamp');
    assert.equal(created.parameters.type, 'Epic', 'tracking issue uses native GitHub Epic issue type');
    assert.equal(created.parameters.labels, undefined, 'the tracking issue gets no processing label');
    const body = String(created.parameters.body);
    assert.match(body, /^Rebuild the checkout so it supports saved cards\.\n/);
    assert.doesNotMatch(body, /Details that are not part of the summary/);
    for (const issue of ISSUES) assert.match(body, new RegExp(`- \\[ \\] #${issue}`));
    assert.match(body, /\*\*Epic PR:\*\* #500/);
    assert.deepEqual(routes('POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues').map(call => call.parameters),
        ISSUES.map(issue => ({ owner: 'acme', repo: 'repo', issue_number: TRACKING, sub_issue_id: 5000 + issue })));
    const context = await storedContext();
    assert.equal(context.epicTrackingIssue, TRACKING);
    assert.equal(context.epicPrNumber, 500, 'stored next to the epic PR number');
    assert.equal(context.maxPlanCostUsd, 12, 'other plan settings survive');
    assert.equal(context.epicTrackingIssueClaim, undefined);
    // The existing epic PR links the tracking issue.
    const linked = routes('PATCH /repos/{owner}/{repo}/pulls/{pull_number}');
    assert.equal(linked.length, 1);
    assert.match(String(linked[0].parameters.body), /\*\*Tracking issue:\*\* #900/);
    // The tracking issue is not a plan issue.
    assert.equal(await database('plan_issues').where({ draft_id: PLAN, issue_number: TRACKING }).first(), undefined);
    assert.deepEqual(routes('PATCH /repos/{owner}/{repo}/issues/{issue_number}'), [], 'nothing changed since the creation: its body is not rewritten');
});

test('starting the same plan again, a retry, or two concurrent starts create one tracking issue', async () => {
    const [first, second] = await Promise.all([
        ensureEpicTrackingIssue(target, { database, request, log, enabled: true }),
        ensureEpicTrackingIssue(target, { database, request, log, enabled: true }),
    ]);
    const again = await ensureEpicTrackingIssue(target, { database, request, log, enabled: true });

    assert.equal(routes('POST /repos/{owner}/{repo}/issues').length, 1);
    assert.ok([first, second].includes(TRACKING));
    assert.equal(again, TRACKING);
});

for (const status of [404, 403]) {
    test(`sub-issue API answering ${status}: the tracking issue keeps its task list, the failure is logged, the plan starts`, async () => {
        respond = (route, parameters) => route.endsWith('/sub_issues') ? Promise.reject(httpError(status)) : defaultResponder(route, parameters);

        const number = await ensureEpicTrackingIssue(target, { database, request, log, enabled: true });

        assert.equal(number, TRACKING);
        assert.match(String(routes('POST /repos/{owner}/{repo}/issues')[0].parameters.body), /- \[ \] #101\n- \[ \] #102\n- \[ \] #103/);
        assert.equal(routes('POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues').length, 1, 'stops at the first refusal');
        assert.ok(warnings.some(warning => /sub-issues are unavailable/.test(warning.message)));
        assert.equal((await storedContext()).epicTrackingIssue, TRACKING);
    });
}

test('tracking issue creation failing: the plan starts without one, and a later start may create it', async () => {
    respond = (route, parameters) => route === 'POST /repos/{owner}/{repo}/issues' ? Promise.reject(httpError(500)) : defaultResponder(route, parameters);

    assert.equal(await ensureEpicTrackingIssue(target, { database, request, log, enabled: true }), null);
    const context = await storedContext();
    assert.equal(context.epicTrackingIssue, undefined);
    assert.equal(context.epicTrackingIssueClaim, undefined, 'the claim is released');
    assert.ok(warnings.some(warning => /plan starts without one/.test(warning.message)));

    respond = defaultResponder;
    assert.equal(await ensureEpicTrackingIssue(target, { database, request, log, enabled: true }), TRACKING);
});

test('setting off (the default): no tracking issue and no GitHub call', async () => {
    assert.equal(await loadEpicTrackingIssueEnabled(), false);
    assert.equal(await ensureEpicTrackingIssue(target, { database, request, log }), null);
    await database('system_configs').insert({ key: 'epic_tracking_issue_enabled', value: JSON.stringify(false) });
    assert.equal(await ensureEpicTrackingIssue(target, { database, request, log }), null);
    assert.deepEqual(calls, []);
    assert.equal((await storedContext()).epicTrackingIssue, undefined);
});

test('the plan landing closes the tracking issue as completed', async () => {
    await ensureEpicTrackingIssue(target, { database, request, log, enabled: true });
    calls = [];
    registerEpicTrackingIssueLandingSubscriber();

    const landed = await recordEpicPullRequestLanding({
        repository: REPOSITORY, prNumber: 500, headBranch: '101-epic-checkout-abc', baseBranch: 'release/2.0',
        merged: true, mergeSha: 'sha', mergedAt: '2026-12-07T00:00:00Z',
    }, { database, log });

    assert.deepEqual(landed, [PLAN]);
    const closing = routes('PATCH /repos/{owner}/{repo}/issues/{issue_number}');
    assert.equal(closing.length, 1);
    const { body, ...fields } = closing[0].parameters;
    assert.deepEqual(fields, { owner: 'acme', repo: 'repo', issue_number: TRACKING, state: 'closed', state_reason: 'completed' });
    assert.match(String(body), /- \[ \] #101/, 'the closing write carries the current task list');
    assert.equal((await storedContext()).epicTrackingIssueClosed, true);
});

test('a closure GitHub fails on stays owed: the sweep closes it although the landing is already recorded', async () => {
    await ensureEpicTrackingIssue(target, { database, request, log, enabled: true });
    calls = [];
    registerEpicTrackingIssueLandingSubscriber();
    respond = (route, parameters) => route === 'PATCH /repos/{owner}/{repo}/issues/{issue_number}' ? Promise.reject(httpError(502)) : defaultResponder(route, parameters);
    const merge = {
        repository: REPOSITORY, prNumber: 500, headBranch: '101-epic-checkout-abc', baseBranch: 'main',
        merged: true, mergeSha: 'sha', mergedAt: '2026-12-07T00:00:00Z',
    };

    assert.deepEqual(await recordEpicPullRequestLanding(merge, { database, log }), [PLAN]);
    assert.equal(routes('PATCH /repos/{owner}/{repo}/issues/{issue_number}').length, 1, 'the closure was attempted');
    assert.equal((await storedContext()).epicTrackingIssueClosed, undefined, 'the obligation is kept');
    // A redelivered merge finds the plan landed and notifies nobody.
    assert.deepEqual(await recordEpicPullRequestLanding(merge, { database, log }), []);
    assert.equal(routes('PATCH /repos/{owner}/{repo}/issues/{issue_number}').length, 1);

    respond = defaultResponder;
    calls = [];
    assert.deepEqual(await reconcileEpicTrackingIssueClosures({ database, request, log, now: () => Date.now() + 60 * 60 * 1000 }), { checked: 1, closed: 1 });
    assert.deepEqual(routes('PATCH /repos/{owner}/{repo}/issues/{issue_number}').map(call => call.parameters.state), ['closed']);
    assert.equal((await storedContext()).epicTrackingIssueClosed, true);
    // Settled: a later sweep owes nothing.
    calls = [];
    assert.deepEqual(await reconcileEpicTrackingIssueClosures({ database, request, log, now: () => Date.now() + 2 * 60 * 60 * 1000 }), { checked: 0, closed: 0 });
    assert.deepEqual(calls, []);
});

test('a closure answered 404 stays owed (access may be lost for a while); only 410 Gone settles it', async () => {
    await ensureEpicTrackingIssue(target, { database, request, log, enabled: true });
    calls = [];
    registerEpicTrackingIssueLandingSubscriber();
    let patchStatus: number | null = 404;
    respond = (route, parameters) => route === 'PATCH /repos/{owner}/{repo}/issues/{issue_number}' && patchStatus !== null
        ? Promise.reject(httpError(patchStatus)) : defaultResponder(route, parameters);

    assert.deepEqual(await recordEpicPullRequestLanding({
        repository: REPOSITORY, prNumber: 500, headBranch: '101-epic-checkout-abc', baseBranch: 'main',
        merged: true, mergeSha: 'sha', mergedAt: '2026-12-07T00:00:00Z',
    }, { database, log }), [PLAN]);
    assert.equal(routes('PATCH /repos/{owner}/{repo}/issues/{issue_number}').length, 1);
    assert.equal((await storedContext()).epicTrackingIssueClosed, undefined, 'a 404 keeps the closure owed');

    // The sweep answered 404 again: still owed.
    let hour = 1;
    const sweep = () => reconcileEpicTrackingIssueClosures({ database, request, log, now: () => Date.now() + hour++ * 60 * 60 * 1000 });
    assert.deepEqual(await sweep(), { checked: 1, closed: 0 });
    assert.equal((await storedContext()).epicTrackingIssueClosed, undefined);

    // Access restored: the sweep closes it.
    patchStatus = null;
    calls = [];
    assert.deepEqual(await sweep(), { checked: 1, closed: 1 });
    assert.deepEqual(routes('PATCH /repos/{owner}/{repo}/issues/{issue_number}').map(call => call.parameters.state), ['closed']);
    assert.equal((await storedContext()).epicTrackingIssueClosed, true);

    // A deleted issue (410 Gone) settles the obligation without closing anything.
    await database('task_drafts').where({ draft_id: PLAN }).update({
        context_config: JSON.stringify({ ...(await storedContext()), epicTrackingIssueClosed: undefined }),
    });
    patchStatus = 410;
    assert.deepEqual(await sweep(), { checked: 1, closed: 0 });
    assert.equal((await storedContext()).epicTrackingIssueClosed, true);
    assert.deepEqual(await sweep(), { checked: 0, closed: 0 });
});

test('a created tracking issue whose number was not stored is found again, not created twice', async () => {
    let created: { number: number; body: string; created_at: string } | null = null;
    let failContextWrite = true;
    const realTransaction = database.transaction.bind(database);
    const transaction = mock.method(database, 'transaction', ((run: (trx: unknown) => unknown) => {
        // The write that stores the number, right after GitHub created the issue, fails.
        if (created && failContextWrite) { failContextWrite = false; return Promise.reject(new Error('database is locked')); }
        return realTransaction(run as never);
    }) as never);
    respond = (route, parameters) => {
        if (route === 'POST /repos/{owner}/{repo}/issues') {
            created = { number: TRACKING, body: String(parameters.body), created_at: new Date().toISOString() };
            return Promise.resolve({ data: { number: TRACKING } });
        }
        if (route === 'GET /repos/{owner}/{repo}/issues') return Promise.resolve({ data: [
            { number: 77, body: 'someone else', created_at: new Date().toISOString() },
            ...(created ? [created] : []),
        ] });
        return defaultResponder(route, parameters);
    };

    try {
        assert.equal(await ensureEpicTrackingIssue(target, { database, request, log, enabled: true }), null);
        const pending = await storedContext();
        assert.equal(pending.epicTrackingIssue, undefined);
        assert.ok(pending.epicTrackingIssueCreation, 'the unrecorded creation stays pending');

        // A later start, even after the claim lapsed, finds the issue instead of creating another.
        assert.equal(await ensureEpicTrackingIssue(target, { database, request, log, enabled: true, now: () => Date.now() + 60 * 60 * 1000 }), TRACKING);
    } finally {
        transaction.mock.restore();
    }
    assert.equal(routes('POST /repos/{owner}/{repo}/issues').length, 1);
    const context = await storedContext();
    assert.equal(context.epicTrackingIssue, TRACKING);
    assert.equal(context.epicTrackingIssueCreation, undefined);
    assert.equal(context.epicTrackingIssueClaim, undefined);
    assert.deepEqual(routes('POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues').map(call => call.parameters.sub_issue_id),
        ISSUES.map(issue => 5000 + issue), 'the recovered issue gets its sub-issues');
    assert.equal(await isEpicTrackingIssue(REPOSITORY, TRACKING, { database }), true);
});

test('a creation whose outcome is unknown is looked up before a replacement; one GitHub never made is created', async () => {
    respond = (route, parameters) => route === 'POST /repos/{owner}/{repo}/issues' ? Promise.reject(new Error('socket hang up')) : defaultResponder(route, parameters);
    assert.equal(await ensureEpicTrackingIssue(target, { database, request, log, enabled: true }), null);
    assert.ok((await storedContext()).epicTrackingIssueCreation);

    // The lookup itself failing creates nothing.
    respond = (route, parameters) => route === 'GET /repos/{owner}/{repo}/issues' ? Promise.reject(httpError(502)) : defaultResponder(route, parameters);
    assert.equal(await ensureEpicTrackingIssue(target, { database, request, log, enabled: true }), null);
    assert.equal(routes('POST /repos/{owner}/{repo}/issues').length, 1);

    // A malformed listing is also unverifiable, never proof that no issue exists.
    respond = (route, parameters) => route === 'GET /repos/{owner}/{repo}/issues' ? Promise.resolve({ data: {} }) : defaultResponder(route, parameters);
    assert.equal(await ensureEpicTrackingIssue(target, { database, request, log, enabled: true }), null);
    assert.equal(routes('POST /repos/{owner}/{repo}/issues').length, 1);
    assert.ok((await storedContext()).epicTrackingIssueCreation);

    respond = (route, parameters) => route === 'GET /repos/{owner}/{repo}/issues' ? Promise.resolve({ data: [] }) : defaultResponder(route, parameters);
    assert.equal(await ensureEpicTrackingIssue(target, { database, request, log, enabled: true }), TRACKING);
    assert.equal(routes('POST /repos/{owner}/{repo}/issues').length, 2);
    assert.equal((await storedContext()).epicTrackingIssueCreation, undefined);
});

test('each child merge refreshes the task list, also into an existing epic PR, without another publication', async () => {
    respond = (route, parameters) => route.endsWith('/sub_issues') ? Promise.reject(httpError(403)) : defaultResponder(route, parameters);
    await ensureEpicTrackingIssue(target, { database, request, log, enabled: true });
    await database('plan_issues').where({ draft_id: PLAN, issue_number: 101 }).update({ pr_number: 201 });
    await database('plan_issues').where({ draft_id: PLAN, issue_number: 102 }).update({ pr_number: 202 });
    const bodies = () => routes('PATCH /repos/{owner}/{repo}/issues/{issue_number}')
        .filter(call => call.parameters.issue_number === TRACKING).map(call => String(call.parameters.body));

    calls = [];
    await updatePlanIssueByPR(REPOSITORY, 201, { status: 'merged' as never });
    assert.match(bodies().at(-1)!, /- \[x\] #101\n- \[ \] #102\n- \[ \] #103/);

    calls = [];
    await updatePlanIssueByPR(REPOSITORY, 202, { status: 'merged' as never });
    assert.match(bodies().at(-1)!, /- \[x\] #101\n- \[x\] #102\n- \[ \] #103/);
});

test('a sync that raced another status change writes again with both', async () => {
    await ensureEpicTrackingIssue(target, { database, request, log, enabled: true });
    calls = [];
    let raced = false;
    respond = async (route, parameters) => {
        if (route === 'PATCH /repos/{owner}/{repo}/issues/{issue_number}' && !raced) {
            raced = true;
            await database('plan_issues').where({ draft_id: PLAN, issue_number: 102 }).update({ status: 'merged' });
        }
        return defaultResponder(route, parameters);
    };
    await database('plan_issues').where({ draft_id: PLAN, issue_number: 101 }).update({ status: 'merged' });

    await syncEpicTrackingIssue(PLAN, { database, request, log });

    const patched = routes('PATCH /repos/{owner}/{repo}/issues/{issue_number}');
    assert.equal(patched.length, 2);
    assert.match(String(patched[1].parameters.body), /- \[x\] #101\n- \[x\] #102/);
});

const epicPRLines = () => routes('PATCH /repos/{owner}/{repo}/issues/{issue_number}')
    .map(call => /\*\*Epic PR:\*\* (.*)/.exec(String(call.parameters.body))?.[1]);

test('a publication sync overlapping the epic PR creation keeps the epic PR link', async () => {
    await database('task_drafts').where({ draft_id: PLAN }).update({ context_config: JSON.stringify({
        epicLabel: 'base-101-epic-checkout-abc', epicTrackingIssue: TRACKING, epicTrackingIssueSubIssues: [101, 102],
    }) });
    let held: () => void = () => {};
    let reachedHold: () => void = () => {};
    const holding = new Promise<void>(resolve => { reachedHold = resolve; });
    respond = async (route, parameters) => {
        if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}' && parameters.issue_number === 103) {
            reachedHold();
            await new Promise<void>(resolve => { held = resolve; });
        }
        return defaultResponder(route, parameters);
    };

    // Publishing issue 103 starts a sync before the plan has an epic PR; it waits on attaching 103.
    const publication = syncEpicTrackingIssue(PLAN, { database, request, log });
    await holding;
    // The first child merge opens the epic PR: the plan records it, then its sync links it.
    respond = defaultResponder;
    await recordPlanEpicPullRequest(database, { repository: REPOSITORY, epicBranch: '101-epic-checkout-abc', prNumber: 777 });
    await syncEpicTrackingIssue(PLAN, { database, request, log, epicPrNumber: 777 });
    held();
    await publication;

    const lines = epicPRLines();
    assert.equal(lines[0], '#777');
    assert.ok(lines.includes('_not opened yet_'), 'the publication sync wrote its stale body after the link');
    assert.equal(lines.at(-1), '#777', 'the stale writer read the recorded epic PR back and restored the link');
});

test('an epic PR opened while the tracking issue is being created is linked once the issue is stored', async () => {
    await database('task_drafts').where({ draft_id: PLAN }).update({ context_config: JSON.stringify({ epicLabel: 'base-101-epic-checkout-abc' }) });
    respond = async (route, parameters) => {
        // The epic PR opens while the creation is in flight: it finds no tracking issue to link yet.
        if (route === 'POST /repos/{owner}/{repo}/issues') {
            await recordPlanEpicPullRequest(database, { repository: REPOSITORY, epicBranch: '101-epic-checkout-abc', prNumber: 777 });
            await syncEpicTrackingIssue(PLAN, { database, request, log, epicPrNumber: 777 });
        }
        return defaultResponder(route, parameters);
    };

    assert.equal(await ensureEpicTrackingIssue(target, { database, request, log, enabled: true }), TRACKING);

    assert.match(String(routes('POST /repos/{owner}/{repo}/issues')[0].parameters.body), /\*\*Epic PR:\*\* _not opened yet_/);
    assert.deepEqual(epicPRLines(), ['#777'], 'the created body is brought up to the recorded epic PR');
    const linked = routes('PATCH /repos/{owner}/{repo}/pulls/{pull_number}');
    assert.deepEqual(linked.map(call => [call.parameters.pull_number, String(call.parameters.body).trim()]), [[777, '**Tracking issue:** #900']]);
});

test('an issue published and a merge recorded while the tracking issue is being created are reconciled once it is stored', async () => {
    respond = async (route, parameters) => {
        // Both changes sync while the creation is in flight: there is no stored tracking issue to update yet.
        if (route === 'POST /repos/{owner}/{repo}/issues') {
            await database('plan_issues').insert({ draft_id: PLAN, repository: REPOSITORY, issue_number: 104, status: 'pending' });
            await syncEpicTrackingIssue(PLAN, { database, request, log });
            await database('plan_issues').where({ draft_id: PLAN, issue_number: 101 }).update({ status: 'merged' });
            await syncEpicTrackingIssue(PLAN, { database, request, log });
        }
        return defaultResponder(route, parameters);
    };

    assert.equal(await ensureEpicTrackingIssue(target, { database, request, log, enabled: true }), TRACKING);

    assert.match(String(routes('POST /repos/{owner}/{repo}/issues')[0].parameters.body), /- \[ \] #101\n- \[ \] #102\n- \[ \] #103\n\n/);
    assert.deepEqual(routes('POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues').map(call => call.parameters.sub_issue_id), [5101, 5102, 5103, 5104]);
    assert.deepEqual((await storedContext()).epicTrackingIssueSubIssues, [101, 102, 103, 104]);
    const patched = routes('PATCH /repos/{owner}/{repo}/issues/{issue_number}');
    assert.equal(patched.length, 1);
    assert.match(String(patched[0].parameters.body), /- \[x\] #101\n- \[ \] #102\n- \[ \] #103\n- \[ \] #104\n/);
    assert.match(String(patched[0].parameters.body), /\*\*Epic PR:\*\* #500/);
});

test('a tracking issue stored while the epic PR is being created is linked from the new PR body', async () => {
    await database('task_drafts').where({ draft_id: PLAN }).update({ context_config: JSON.stringify({ epicLabel: 'base-101-epic-checkout-abc' }) });
    // The epic PR body is built from the plan read before its creation: no tracking issue yet.
    const snapshot = storedEpicTrackingIssue((await database('task_drafts').where({ draft_id: PLAN }).first('context_config')).context_config);
    assert.equal(snapshot, null);
    let prBody = buildEpicPRBody('Checkout revamp', ISSUES.map(number => ({ number, title: '' })), { trackingIssue: snapshot });
    respond = async (route, parameters) => {
        if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') return { data: { state: 'open', body: prBody } };
        if (route === 'PATCH /repos/{owner}/{repo}/pulls/{pull_number}') prBody = String(parameters.body);
        return defaultResponder(route, parameters);
    };
    // While the PR creation is in flight the tracking issue is created; the plan records no epic PR to link yet.
    assert.equal(await ensureEpicTrackingIssue(target, { database, request, log, enabled: true }), TRACKING);
    assert.deepEqual(routes('PATCH /repos/{owner}/{repo}/pulls/{pull_number}'), []);

    // The epic PR #777 returns: it is recorded and linked both ways.
    await linkEpicPRFromTrackingIssue(PLAN, 777, {
        log: log as never, linkedTrackingIssue: snapshot,
        record: () => recordPlanEpicPullRequest(database, { repository: REPOSITORY, epicBranch: '101-epic-checkout-abc', prNumber: 777 }),
    });

    assert.equal(epicPRLines().at(-1), '#777', 'the tracking issue links the epic PR');
    const linked = routes('PATCH /repos/{owner}/{repo}/pulls/{pull_number}');
    assert.deepEqual(linked.map(call => call.parameters.pull_number), [777]);
    assert.match(prBody, /\*\*Tracking issue:\*\* #900/, 'the epic PR links the tracking issue');
    assert.match(prBody, /### Issues in this Epic/, 'the rest of the body is kept');
});

test('an epic PR body written from a plan read before the tracking issue was stored links it again; one already linked is left', async () => {
    await database('task_drafts').where({ draft_id: PLAN }).update({ context_config: JSON.stringify({ epicPrNumber: 500, epicTrackingIssue: TRACKING }) });
    const staleBody = buildEpicPRBody('Checkout revamp', ISSUES.map(number => ({ number, title: '' })), { trackingIssue: null });
    respond = async (route, parameters) => route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}'
        ? { data: { state: 'open', body: staleBody } } : defaultResponder(route, parameters);

    await linkStoredTrackingIssueInEpicPR(PLAN, 500, { linked: TRACKING, database, request, log });
    assert.deepEqual(calls, [], 'the body was built with this tracking issue');

    await linkStoredTrackingIssueInEpicPR(PLAN, 500, { linked: null, database, request, log });
    const [patched] = routes('PATCH /repos/{owner}/{repo}/pulls/{pull_number}');
    assert.equal(patched.parameters.pull_number, 500);
    assert.match(String(patched.parameters.body), /\*\*Tracking issue:\*\* #900$/);
});

test('closures that keep failing do not starve a newer one: the sweep rotates through every owed closure', async () => {
    const failing = Array.from({ length: 520 }, (_, index) => ({
        draft_id: `gone-${String(index).padStart(4, '0')}`, user_id: '1', repository: 'gone/repo', name: 'Gone', status: 'pr_created',
        context_config: JSON.stringify({ epicTrackingIssue: 1 }), landed_at: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(),
    }));
    for (let index = 0; index < failing.length; index += 50) await database('task_drafts').insert(failing.slice(index, index + 50));
    await database('task_drafts').where({ draft_id: PLAN }).update({
        context_config: JSON.stringify({ epicTrackingIssue: TRACKING }), landed_at: new Date(Date.UTC(2026, 0, 1) + 10_000_000).toISOString(),
    });
    respond = (route, parameters) => route === 'PATCH /repos/{owner}/{repo}/issues/{issue_number}' && parameters.owner === 'gone'
        ? Promise.reject(httpError(404)) : defaultResponder(route, parameters);

    const start = Date.now() + 10 * 24 * 60 * 60 * 1000;
    let sweeps = 0;
    while ((await storedContext()).epicTrackingIssueClosed !== true && sweeps < 40) {
        await reconcileEpicTrackingIssueClosures({ database, request, log, now: () => start + sweeps * 60 * 1000 });
        sweeps++;
    }

    assert.equal((await storedContext()).epicTrackingIssueClosed, true, 'the newer plan is reached past the failing ones');
    assert.equal(routes('PATCH /repos/{owner}/{repo}/issues/{issue_number}').filter(call => call.parameters.owner === 'acme').length, 1);
    // The rotation continues: the failing closures stay owed and are retried in turn.
    calls = [];
    for (let more = 0; more < 30; more++) await reconcileEpicTrackingIssueClosures({ database, request, log, now: () => start + (sweeps + more) * 60 * 1000 });
    const retried = new Set(routes('PATCH /repos/{owner}/{repo}/issues/{issue_number}').map(call => call.parameters.owner));
    assert.deepEqual([...retried], ['gone']);
    assert.equal(await database('task_drafts').whereRaw("json_extract(context_config, '$.epicTrackingIssueClosed') IS NULL").whereNotNull('landed_at').count({ n: '*' }).first().then(row => Number(row?.n)), 520);
});

test('issues published after the start are attached, and the body follows the plan', async () => {
    await ensureEpicTrackingIssue(target, { database, request, log, enabled: true });
    await database('plan_issues').insert({ draft_id: PLAN, repository: REPOSITORY, issue_number: 104, status: 'pending' });
    await database('plan_issues').where({ issue_number: 101 }).update({ status: 'merged' });
    calls = [];

    await syncEpicTrackingIssue(PLAN, { database, request, log });

    assert.deepEqual(routes('POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues').map(call => call.parameters.sub_issue_id), [5104]);
    const [patched] = routes('PATCH /repos/{owner}/{repo}/issues/{issue_number}');
    assert.match(String(patched.parameters.body), /- \[x\] #101\n- \[ \] #102\n- \[ \] #103\n- \[ \] #104/);
});

test('a label on the tracking issue starts no task at intake', async () => {
    await database('task_drafts').where({ draft_id: PLAN }).update({ context_config: JSON.stringify({ epicTrackingIssue: TRACKING }) });
    const redis = { set: async () => { throw new Error('the dedupe window must not be reached'); } };
    const detected = (number: number) => ({
        id: 1, number, title: 'x', url: 'u', repoOwner: 'acme', repoName: 'repo', labels: ['AI'],
        createdAt: '', updatedAt: '', triggeredBy: 'someone', source: 'webhook' as const,
    });

    assert.deepEqual(await processDetectedIssue(detected(TRACKING), 'c', redis as never), { status: 'ignored', reason: 'epic_tracking_issue' });
    assert.equal(await isEpicTrackingIssue('ACME/Repo', TRACKING, { database }), true);
    assert.equal(await isEpicTrackingIssue(REPOSITORY, 101, { database }), false);
    assert.equal(await isEpicTrackingIssue('other/repo', TRACKING, { database }), false);
});

test('a comment on the tracking issue starts no task at intake', async () => {
    await database('task_drafts').where({ draft_id: PLAN }).update({ context_config: JSON.stringify({ epicTrackingIssue: TRACKING }) });
    const enqueue = mock.fn(async () => null);
    const redis = { set: async () => { throw new Error('the comment claim must not be reached'); }, get: async () => null, eval: async () => 0 };
    const payload = {
        action: 'created',
        repository: { name: 'repo', owner: { login: 'acme' }, full_name: REPOSITORY },
        issue: { number: TRACKING },
        comment: { id: 1, body: '/implement please', user: { login: 'someone', type: 'User' } },
    } as unknown as IssueCommentEvent;

    const disposition = await processIssueCommentCommand(payload, 'c', { redis: redis as never, enqueue });

    assert.deepEqual(disposition, { status: 'ignored', reason: 'epic_tracking_issue' });
    assert.equal(enqueue.mock.callCount(), 0);
});

test('a created tracking issue whose number was not stored starts no task at intake, by label or comment', async () => {
    let created: { number: number; body: string; created_at: string } | null = null;
    let failContextWrite = true;
    const realTransaction = database.transaction.bind(database);
    const transaction = mock.method(database, 'transaction', ((run: (trx: unknown) => unknown) => {
        if (created && failContextWrite) { failContextWrite = false; return Promise.reject(new Error('database is locked')); }
        return realTransaction(run as never);
    }) as never);
    respond = (route, parameters) => {
        if (route === 'POST /repos/{owner}/{repo}/issues') {
            created = { number: TRACKING, body: String(parameters.body), created_at: new Date().toISOString() };
            return Promise.resolve({ data: { number: TRACKING } });
        }
        if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}') {
            if (Number(parameters.issue_number) === TRACKING) return Promise.resolve({ data: created });
            return Promise.resolve({ data: { number: parameters.issue_number, body: 'ordinary work', created_at: new Date().toISOString() } });
        }
        return defaultResponder(route, parameters);
    };
    try {
        assert.equal(await ensureEpicTrackingIssue(target, { database, request, log, enabled: true }), null);
    } finally {
        transaction.mock.restore();
    }
    const pendingContext = JSON.stringify(await storedContext());
    assert.ok(JSON.parse(pendingContext).epicTrackingIssueCreation, 'the unrecorded creation is pending');
    assert.equal(JSON.parse(pendingContext).epicTrackingIssue, undefined);

    const redis = {
        set: async () => { throw new Error('intake must stop before its dedupe window or claim'); }, get: async () => null, eval: async () => 0,
    };
    const detected = {
        id: 1, number: TRACKING, title: 'x', url: 'u', repoOwner: 'acme', repoName: 'repo', labels: ['AI'],
        createdAt: '', updatedAt: '', triggeredBy: 'someone', source: 'webhook' as const,
    };
    assert.deepEqual(await processDetectedIssue(detected, 'c', redis as never), { status: 'ignored', reason: 'epic_tracking_issue' });
    assert.equal((await storedContext()).epicTrackingIssue, TRACKING, 'intake adopts the found tracking issue');
    assert.equal((await storedContext()).epicTrackingIssueCreation, undefined);

    // The comment path, again before any recovery.
    await database('task_drafts').where({ draft_id: PLAN }).update({ context_config: pendingContext });
    const enqueue = mock.fn(async () => null);
    const payload = {
        action: 'created',
        repository: { name: 'repo', owner: { login: 'acme' }, full_name: REPOSITORY },
        issue: { number: TRACKING },
        comment: { id: 1, body: '/implement please', user: { login: 'someone', type: 'User' } },
    } as unknown as IssueCommentEvent;
    assert.deepEqual(await processIssueCommentCommand(payload, 'c', { redis: redis as never, enqueue }), { status: 'ignored', reason: 'epic_tracking_issue' });
    assert.equal(enqueue.mock.callCount(), 0);
    assert.equal(routes('POST /repos/{owner}/{repo}/issues').length, 1, 'nothing is created at intake');

    // Other issues of the repository are still work; an unreadable issue is undecided (retried), not excluded.
    await database('task_drafts').where({ draft_id: PLAN }).update({ context_config: pendingContext });
    assert.equal(await isEpicTrackingIssue(REPOSITORY, 101, { database, request, log }), false);
    const failing = async () => { throw httpError(502); };
    for (const number of [TRACKING, 101]) {
        await assert.rejects(isEpicTrackingIssue(REPOSITORY, number, { database, request: failing, log }), EpicTrackingIssueLookupError);
    }
    assert.equal((await storedContext()).epicTrackingIssue, undefined, 'nothing is adopted without reading the issue');
});

test('an unreadable issue while a tracking issue creation is pending leaves an ordinary trigger for a retry, not ignored', async () => {
    await database('task_drafts').where({ draft_id: PLAN }).update({
        context_config: JSON.stringify({ epicTrackingIssueCreation: { since: Date.now() } }),
    });
    let reachable = false;
    respond = (route, parameters) => {
        if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}') {
            if (!reachable) return Promise.reject(httpError(502));
            return Promise.resolve({ data: { number: parameters.issue_number, body: 'ordinary work', created_at: new Date().toISOString() } });
        }
        return defaultResponder(route, parameters);
    };
    // Sanity: the pending creation is what the guard sees.
    await assert.rejects(isEpicTrackingIssue(REPOSITORY, 101, { database, request, log }), EpicTrackingIssueLookupError);

    // Label intake on an ordinary issue: the delivery is not settled as a tracking issue (it throws, so it is redelivered / repolled).
    const redis = { set: async () => { throw new Error('intake must stop before its dedupe window'); }, get: async () => null, eval: async () => 0 };
    const detected = {
        id: 1, number: 101, title: 'x', url: 'u', repoOwner: 'acme', repoName: 'repo', labels: ['AI'],
        createdAt: '', updatedAt: '', triggeredBy: 'someone', source: 'webhook' as const,
    };
    await assert.rejects(processDetectedIssue(detected, 'c', redis as never), EpicTrackingIssueLookupError);

    // Comment intake on an ordinary issue: likewise retried, and nothing is enqueued.
    const enqueue = mock.fn(async () => null);
    const payload = {
        action: 'created',
        repository: { name: 'repo', owner: { login: 'acme' }, full_name: REPOSITORY },
        issue: { number: 101 },
        comment: { id: 1, body: '/implement please', user: { login: 'someone', type: 'User' } },
    } as unknown as IssueCommentEvent;
    const lookup = (repository: string, number: number) => isEpicTrackingIssue(repository, number, { database, request, log });
    await assert.rejects(processIssueCommentCommand(payload, 'c', { redis: redis as never, enqueue, isTrackingIssue: lookup }), EpicTrackingIssueLookupError);
    assert.equal(enqueue.mock.callCount(), 0);

    // Once GitHub answers, the retry finds ordinary work.
    reachable = true;
    assert.equal(await isEpicTrackingIssue(REPOSITORY, 101, { database, request, log }), false);
});

test('the epic PR body links the tracking issue', () => {
    assert.match(buildEpicPRBody('Plan', [{ number: 1, title: 'A' }], { trackingIssue: TRACKING }), /\*\*Tracking issue:\*\* #900/);
    assert.doesNotMatch(buildEpicPRBody('Plan', [{ number: 1, title: 'A' }]), /Tracking issue/);
});

test('the body shortens the brief to one paragraph and lists the issues', () => {
    assert.equal(summarizeEpicBrief('# Goal\nShip it\n\nmore'), 'Goal Ship it');
    assert.ok(summarizeEpicBrief('word '.repeat(400)).length <= 600);
    const body = buildEpicTrackingIssueBody({ brief: '', issues: [{ number: 1 }, { number: 2, done: true }], epicPrNumber: null });
    assert.match(body, /- \[ \] #1\n- \[x\] #2/);
    assert.match(body, /_not opened yet_/);
});


for (const status of [404, 422]) {
  test(`falls back to untyped [Epic] title when GitHub rejects native issue type with ${status}`, async () => {
      let attempts = 0;
      respond = (route, parameters) => {
          if (route === 'POST /repos/{owner}/{repo}/issues') {
              attempts += 1;
              if (parameters.type) return Promise.reject(Object.assign(new Error('Issue type unavailable'), { status }));
              return Promise.resolve({ data: { number: TRACKING, id: 9000 } });
          }
          return defaultResponder(route, parameters);
      };

      const number = await ensureEpicTrackingIssue(target, { database, request, log, enabled: true });

      assert.equal(number, TRACKING);
      assert.equal(attempts, 2);
      const createdCalls = routes('POST /repos/{owner}/{repo}/issues');
      assert.equal(createdCalls[0].parameters.type, 'Epic');
      assert.equal(createdCalls[0].parameters.title, 'Checkout revamp');
      assert.equal(createdCalls[1].parameters.type, undefined);
      assert.equal(createdCalls[1].parameters.title, '[Epic] Checkout revamp');
  });
}

test('reusing a pre-linked Epic tracking issue attaches missing child sub-issues without creating a duplicate', async () => {
    await database('task_drafts').where({ draft_id: PLAN }).update({
        context_config: JSON.stringify({ epicLabel: 'base-101-epic-checkout-abc', epicTrackingIssue: 888 }),
    });

    const number = await ensureEpicTrackingIssue(target, { database, request, log, enabled: true });

    assert.equal(number, 888);
    assert.equal(routes('POST /repos/{owner}/{repo}/issues').length, 0, 'existing Epic issue is reused');
    assert.deepEqual(
        routes('POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues').map(call => call.parameters),
        ISSUES.map(issue => ({ owner: 'acme', repo: 'repo', issue_number: 888, sub_issue_id: 5000 + issue })),
    );
});

test('publication rechecks Epic mode before retrying an untyped tracking issue', async () => {
    await database('task_drafts').where({ draft_id: PLAN }).update({ context_config: JSON.stringify({ useEpic: true }) });
    respond = async () => {
        await database('task_drafts').where({ draft_id: PLAN }).update({
            context_config: JSON.stringify({ ...await storedContext(), useEpic: false }),
        });
        throw Object.assign(new Error('Issue type unavailable'), { status: 422 });
    };
    const number = await ensureEpicTrackingIssue({ ...target, publication: true }, { database, request, log, enabled: true });
    assert.equal(number, null);
    assert.equal(routes('POST /repos/{owner}/{repo}/issues').length, 1);
});


test('generation completion preserves the latest server-owned retired Epic identities', async () => {
    const { withCurrentDeferredConfig } = await import('../src/services/taskPlanning/planDeferredGenerationSetting.js');
    const prior = { useEpic: true, epicTrackingIssueRetired: [{ since: 123, marker: 'retired' }] };
    const latest = JSON.stringify({ useEpic: true, epicTrackingIssueRetired: [{ number: 90 }] });
    assert.deepEqual(withCurrentDeferredConfig(prior, latest).epicTrackingIssueRetired, [{ number: 90 }]);
    assert.equal(withCurrentDeferredConfig(prior, '{}').epicTrackingIssueRetired, undefined);
});
