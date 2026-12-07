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
    ensureEpicTrackingIssue, syncEpicTrackingIssue, registerEpicTrackingIssueLandingSubscriber, isEpicTrackingIssue,
    buildEpicTrackingIssueBody, summarizeEpicBrief,
} = await import('../src/services/taskPlanning/epicTrackingIssue.js');
const { recordEpicPullRequestLanding, clearPlanLandedSubscribers } = await import('../src/services/taskPlanning/planLanding.js');
const { processDetectedIssue } = await import('../src/daemon/issueDetection.js');
const { processIssueCommentCommand } = await import('../src/webhook/issueCommentCommands.js');
const { buildEpicPRBody } = await import('../src/webhook/epicPRBody.js');
const { loadEpicTrackingIssueEnabled } = await import('../src/config/configManagerEpicTrackingIssue.js');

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
    assert.equal(created.parameters.title, '[Epic] Checkout revamp');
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
    assert.deepEqual(routes('PATCH /repos/{owner}/{repo}/issues/{issue_number}').map(call => call.parameters),
        [{ owner: 'acme', repo: 'repo', issue_number: TRACKING, state: 'closed', state_reason: 'completed' }]);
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
