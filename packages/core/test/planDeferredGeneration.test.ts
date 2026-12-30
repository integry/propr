import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { after, beforeEach, mock, test } from 'node:test';
import knex from 'knex';

/**
 * Deferred generation (`onPrerequisitesLanded`): a plan with a brief and no items is generated when its
 * last prerequisite lands; `generate` stops at Review with one notification, `generate_and_start`
 * publishes (the real `executeDraft`, against a stubbed GitHub) and starts it through the waiting
 * start. A failed step stops the chain with one notification; the sweep resumes a stopped chain.
 */
const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
database.client.pool.on('createSuccess', (_eventId: unknown, connection: { pragma: (value: string) => unknown }) => connection.pragma('foreign_keys = ON'));
const log = {
    info() {}, debug() {}, error() {}, fatal() {}, trace() {}, warn() {},
    withCorrelation: () => log,
};
await mock.module('../src/db/connection.js', { namedExports: { db: database, closeConnection: async () => {} } });
await mock.module('../src/utils/logger.js', { defaultExport: log, namedExports: { generateCorrelationId: () => 'test' } });
await mock.module('../src/utils/eventPublisher.js', { namedExports: {
    getEventPublisher: () => ({ publishActivity: async () => true, publishDraftUpdate: async () => true }),
} });

// A stubbed GitHub for the real publication: every issue POST creates the next issue number.
let createdIssues: Array<{ title: string; labels: string[]; createdAt?: string }> = [];
let failIssueCreation = false;
let failIssueListing = false;
let onIssueCreated: (() => Promise<void>) | null = null;
const listedIssue = (issue: { title: string; createdAt?: string }, index: number) => ({ number: 101 + index, title: issue.title,
    html_url: `https://github.com/acme/app/issues/${101 + index}`, created_at: issue.createdAt ?? new Date().toISOString() });
const octokit = {
    request: async (route: string, parameters: Record<string, unknown>) => {
        if (route === 'GET /repos/{owner}/{repo}/issues') {
            if (failIssueListing) throw Object.assign(new Error('API rate limit exceeded'), { status: 403 });
            return { data: Number(parameters.page ?? 1) === 1 ? createdIssues.map(listedIssue) : [] };
        }
        if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}') {
            const index = Number(parameters.issue_number) - 101;
            return { data: createdIssues[index] ? listedIssue(createdIssues[index], index) : {} };
        }
        if (route === 'POST /repos/{owner}/{repo}/issues') {
            if (failIssueCreation) throw Object.assign(new Error('Validation Failed'), { status: 422 });
            createdIssues.push({ title: String(parameters.title), labels: parameters.labels as string[] });
            await onIssueCreated?.();
            const number = 100 + createdIssues.length;
            return { data: { number, id: number * 10, title: parameters.title, html_url: `https://github.com/acme/app/issues/${number}` } };
        }
        return { data: {} };
    },
};
const githubAuth = await import('../src/auth/githubAuth.js');
await mock.module('../src/auth/githubAuth.js', { namedExports: { ...githubAuth, getAuthenticatedOctokit: async () => octokit } });
// The real default selection initialises the agent registry, which runs `docker image inspect` (a 30s
// deadline on a busy runner) and arms a retry timer that keeps the process alive after the last test.
await mock.module('../src/config/planIssueDefaults.js', { namedExports: {
    resolvePlanIssueDefaultSelection: async () => ({ agent_alias: 'claude', model_name: 'opus' }),
} });
const helpers = await import('../src/services/taskExecutionHelpers.js');
await mock.module('../src/services/taskExecutionHelpers.js', { namedExports: { ...helpers, generateAndSaveTaskTitle: async () => undefined } });

const deferred = await import('../src/services/taskPlanning/planDeferredGeneration.js');
const publication = await import('../src/services/taskExecutionPublication.js');
const { deliverPendingEvent } = await import('../src/services/taskPlanning/planDeferredGenerationMarker.js');
const prerequisites = await import('../src/services/taskPlanning/planPrerequisites.js');
const waiting = await import('../src/services/taskPlanning/planWaitingStart.js');
const { recordPlanLanding, clearPlanLandedSubscribers } = await import('../src/services/taskPlanning/planLanding.js');

await database.migrate.latest({ directory: fileURLToPath(new URL('../src/db/migrations/', import.meta.url)) });
after(async () => database.destroy());

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const OWNER = '1';
const MCP_REQUESTER = { source: 'mcp' as const, userId: OWNER, login: 'octo', grantId: 'grant-1' };
const SETTINGS = { models: [{ agent_alias: 'claude', model_name: 'opus' }], useEpic: true, epicExecution: 'graph' as const, autoMerge: false, maxPlanCostUsd: 20 };
const ITEMS = [
    { id: 'one', title: 'First task', body: 'Do the first thing.\n\n## Acceptance criteria\n- [ ] it works', implementation: 'Change one file.' },
    { id: 'two', title: 'Second task', body: 'Do the second thing.\n\n## Acceptance criteria\n- [ ] it works too', implementation: 'Change another file.', dependsOn: ['one'] },
];

type Execution = import('../src/services/taskPlanning/planWaitingStart.js').PlanStartExecution;
type StartRequest = import('../src/services/taskPlanning/planWaitingStart.js').PlanStartRequest;
let started: Array<{ draftId: string; request: StartRequest; execution: Execution }> = [];
let refuseWith: (Error & { code?: string }) | null = null;
const runner = async (draftId: string, request: StartRequest, execution: Execution) => {
    if (refuseWith) throw refuseWith;
    started.push({ draftId, request, execution });
};

let generations: string[] = [];
let generationError: Error | null = null;
/** The stubbed generator: writes the plan items and leaves the plan at Review, as `generatePlan` does. */
const generator: import('../src/services/taskPlanning/planDeferredGeneration.js').DeferredPlanGenerator = async ({ draftId, runId }) => {
    generations.push(runId);
    if (generationError) throw generationError;
    const row = await database('task_drafts').where({ draft_id: draftId }).first('context_config');
    await database('task_drafts').where({ draft_id: draftId, status: 'generating' }).update({
        plan_json: JSON.stringify(ITEMS), status: 'review', name: 'Generated plan', context_config: row.context_config, plan_cause: 'generation',
    });
};

beforeEach(async () => {
    await database('mcp_records').whereIn('kind', ['planner_operation', 'planner_stop']).delete();
    for (const table of ['repository_events', 'task_draft_dependencies', 'plan_issues', 'task_drafts']) {
        await database(table).delete();
    }
    clearPlanLandedSubscribers();
    deferred.uninstallDeferredPlanGeneration();
    waiting.uninstallPlanPrerequisiteStarts();
    waiting.setPlanStartRunner(runner);
    deferred.setDeferredGenerationDependencies({ generate: generator, publish: null });
    deferred.installDeferredPlanGeneration();
    started = [];
    refuseWith = null;
    testStartedAt = new Date().toISOString();
    await new Promise(resolve => setTimeout(resolve, 5));
    generations = [];
    generationError = null;
    createdIssues = [];
    failIssueCreation = false;
    failIssueListing = false;
    onIssueCreated = null;
    await database('task_drafts').insert([
        { draft_id: A, user_id: OWNER, repository: 'acme/lib', name: 'Plan A', status: 'executed', context_config: '{}' },
        { draft_id: B, user_id: OWNER, repository: 'acme/app', name: 'Plan B', status: 'draft', initial_prompt: 'Build the follow-up on top of plan A.', context_config: '{"baseBranch":"main"}' },
    ]);
    await prerequisites.setPlanPrerequisites(B, [A], { canRead: () => true });
});

const save = (options: Parameters<typeof deferred.applyPlanDeferredGeneration>[2]) =>
    database.transaction(trx => deferred.applyPlanDeferredGeneration(trx, B, options));
const land = async () => {
    await recordPlanLanding({ draftId: A, baseBranch: null, epicPrNumber: null, mergeSha: null }, { database, log });
    await deferred.deferredPlanGenerationIdle();
};
const plan = async () => database('task_drafts').where({ draft_id: B }).first();
const events = async (type: string) => database('repository_events').where({ domain: 'plan', type, plan_id: B }).select('payload');
// Notification events are immutable: count only the ones of this test.
let testStartedAt = '';
const notifications = async () => database('notification_events').where('deduplication_key', 'like', `plan-%${B}%`)
    .where('created_at', '>=', testStartedAt).select('deduplication_key', 'title', 'body');

test('generate: when the prerequisite lands the plan is generated and stops at Review with one notification', async () => {
    await save({ onPrerequisitesLanded: 'generate', requestedBy: MCP_REQUESTER });
    // Nothing happens while the prerequisite has not landed.
    assert.deepEqual(await deferred.advanceReadyDeferredPlans({ database, log }), {});
    assert.equal(generations.length, 0);
    await land();
    const row = await plan();
    assert.equal(row.status, 'review');
    assert.equal(JSON.parse(row.plan_json).length, 2);
    assert.equal(generations.length, 1);
    assert.equal(createdIssues.length, 0, 'nothing is published');
    assert.equal(started.length, 0, 'nothing is started');
    assert.equal((await events('generation_started')).length, 1);
    assert.deepEqual(JSON.parse((await events('generated'))[0].payload), { runId: generations[0], onPrerequisitesLanded: 'generate', itemCount: 2 });
    const sent = await notifications();
    assert.equal(sent.length, 1);
    assert.match(sent[0].title, /ready for review/);
    // The sweep does not generate or notify again.
    await deferred.advanceReadyDeferredPlans({ database, log });
    assert.equal(generations.length, 1);
    assert.equal((await notifications()).length, 1);
    assert.equal(deferred.readPlanDeferredGeneration(row.context_config).progress?.step, 'done');
});

test('generate_and_start: the plan is generated, published through executeDraft and started with the stored settings', async () => {
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    await land();
    const row = await plan();
    assert.equal(row.status, 'executed');
    assert.deepEqual(createdIssues.map(issue => issue.title), ['First task', 'Second task']);
    const issues = (await database('plan_issues').where({ draft_id: B }).orderBy('id').select('issue_number')).map(issue => issue.issue_number);
    assert.deepEqual(issues, [101, 102]);
    assert.deepEqual(await publication.claimDraftPublication(database, B, OWNER, { token: 'repeat' }), { alreadyExecuted: true, status: 'executed' });
    assert.equal(createdIssues.length, 2);
    assert.equal(started.length, 1, 'started once');
    assert.equal(started[0].request.source, 'mcp');
    assert.equal(started[0].request.origin, 'generate_and_start');
    assert.deepEqual(started[0].request.requestedBy, { userId: OWNER, login: 'octo', grantId: 'grant-1' });
    assert.deepEqual(started[0].request.args, { repository: 'acme/app', planId: B, issues: [101, 102],
        models: [{ agent_alias: 'claude', model_name: 'opus' }], useEpic: true, epicExecution: 'graph', autoMerge: false, maxPlanCostUsd: 20 });
    assert.equal(row.pending_start, null, 'the start was run and released');
    assert.equal(deferred.readPlanDeferredGeneration(row.context_config).progress?.step, 'done', 'the start ran');
    assert.equal((await notifications()).length, 0, 'no notification for a chain that completed');
    // The execution settings are stored in the execution-settings keys of context_config.
    const config = JSON.parse(row.context_config);
    assert.equal(config.useEpic, true);
    assert.equal(config.maxPlanCostUsd, 20);
    assert.deepEqual(config.executionModels, [{ agent_alias: 'claude', model_name: 'opus' }]);
    // A second landing or sweep does nothing.
    await deferred.advanceReadyDeferredPlans({ database, log });
    assert.equal(started.length, 1);
    assert.equal(generations.length, 1);
});

test('a REST requester stores the execution-queue start body with the settings it saved', async () => {
    const REST_REQUESTER = { source: 'rest' as const, userId: OWNER, login: 'octo', membershipSource: 'local' as const };
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: { ...SETTINGS, epicExecution: 'sequential', epicAdvanceOn: 'merged' },
        requestedBy: REST_REQUESTER, requireChaining: true });
    await land();
    assert.equal(started.length, 1);
    assert.equal(started[0].request.source, 'rest');
    // The saved advance policy reaches the REST start, which applies it to the epic it creates.
    assert.deepEqual(started[0].request.args, { models: [{ agent_alias: 'claude', model_name: 'opus' }], useEpic: true, epicExecution: 'sequential', epicAdvanceOn: 'merged', autoMerge: false, maxPlanCostUsd: 20 });
});

test('a REST requester saving a sequential epic that advances on any outcome keeps that policy for the start', async () => {
    const REST_REQUESTER = { source: 'rest' as const, userId: OWNER, login: 'octo', membershipSource: 'local' as const };
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: { ...SETTINGS, epicExecution: 'sequential', epicAdvanceOn: 'terminal' },
        requestedBy: REST_REQUESTER, requireChaining: true });
    await land();
    assert.equal(started.length, 1);
    assert.equal(started[0].request.args.epicAdvanceOn, 'terminal');
});

test('a REST requester cannot save policies the REST start cannot run, and nothing is stored', async () => {
    const REST_REQUESTER = { source: 'rest' as const, userId: OWNER, login: 'octo', membershipSource: 'local' as const };
    const before = (await plan()).context_config;
    for (const executionSettings of [{ ...SETTINGS, epicExecution: 'parallel' as const }, { ...SETTINGS, epicExecution: 'graph' as const, epicAdvanceOn: 'terminal' as const }]) {
        await assert.rejects(save({ onPrerequisitesLanded: 'generate_and_start', executionSettings, requestedBy: REST_REQUESTER, requireChaining: true }),
            { code: 'PLAN_DEFERRED_GENERATION_INVALID', status: 400 });
    }
    assert.equal((await plan()).context_config, before);
    // Settings stored over MCP with those policies are not taken over by a REST save of the setting alone.
    await save({ onPrerequisitesLanded: 'generate', executionSettings: { ...SETTINGS, epicExecution: 'parallel', epicAdvanceOn: 'terminal' }, requestedBy: MCP_REQUESTER });
    await assert.rejects(save({ onPrerequisitesLanded: 'generate_and_start', requestedBy: REST_REQUESTER, requireChaining: true }),
        { code: 'PLAN_DEFERRED_GENERATION_INVALID' });
    assert.equal(deferred.readPlanDeferredGeneration((await plan()).context_config).onPrerequisitesLanded, 'generate');
    // Over MCP both policies are kept and reach implement_plan.
    await save({ onPrerequisitesLanded: 'generate_and_start', requestedBy: MCP_REQUESTER });
    await land();
    assert.equal(started.length, 1);
    assert.equal(started[0].request.args.epicExecution, 'parallel');
    assert.equal(started[0].request.args.epicAdvanceOn, 'terminal');
});

test('a generation failure: the plan is not published, one notification names generation, one generation_failed event', async () => {
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    generationError = new Error('The LLM request timed out');
    await land();
    const row = await plan();
    assert.equal(row.status, 'failed');
    assert.equal(createdIssues.length, 0);
    assert.equal(started.length, 0);
    const failed = await events('generation_failed');
    assert.equal(failed.length, 1);
    assert.equal(JSON.parse(failed[0].payload).reason, 'Plan generation timed out.');
    const sent = await notifications();
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /generation step failed: Plan generation timed out\./);
    assert.equal(JSON.parse(row.generation_trace).error, 'Plan generation timed out.');
    // Nothing is retried automatically.
    generationError = null;
    await deferred.advanceReadyDeferredPlans({ database, log });
    assert.equal(generations.length, 1);
    assert.equal((await notifications()).length, 1);
});

test('a publish failure stops the chain with one notification naming the publish step', async () => {
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    failIssueCreation = true;
    await land();
    assert.equal(started.length, 0);
    const sent = await notifications();
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /publish step failed/);
    assert.equal(deferred.readPlanDeferredGeneration((await plan()).context_config).progress?.failedStep, 'publish');
});

test('a verified stopped deferred publication can retry definitively rejected tasks without rearming its start', async () => {
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    failIssueCreation = true;
    await land();
    const config = JSON.parse((await plan()).context_config);
    assert.equal(config.deferredGeneration.publicationStopped, true);
    assert.equal(config.executionFailures.length, 2);
    assert.ok(config.executionFailures.every((failure: { creationRejected: boolean }) => failure.creationRejected));
    assert.equal(createdIssues.length, 0);
    failIssueCreation = false;
    const claim = await publication.claimDraftPublication(database, B, OWNER, { token: 'manual-known-rejected-retry' });
    assert.equal(claim.alreadyExecuted, false);
    if (claim.alreadyExecuted) throw new Error('Expected verified partial retry claim');
    const { executeDraft } = await import('../src/services/taskExecutionService.js');
    assert.equal((await executeDraft(B, OWNER, 'manual-known-rejected-retry', claim)).success, true);
    assert.equal(createdIssues.length, 2);
    await deferred.advanceReadyDeferredPlans({ database, log });
    assert.equal(started.length, 0);
    assert.equal((await plan()).status, 'executed');
});

test('a publication that creates GitHub issues but fails local tracking stops the deferred start honestly', async () => {
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    await database.raw("CREATE TRIGGER fixture_fail_deferred_tracking BEFORE INSERT ON plan_issues WHEN NEW.draft_id = 'bbbbbbbb-2222-4222-8222-222222222222' BEGIN SELECT RAISE(ABORT, 'fixture tracking failure'); END");
    try { await land(); } finally { await database.raw('DROP TRIGGER fixture_fail_deferred_tracking'); }
    const row = await plan();
    assert.equal(row.status, 'failed');
    assert.equal(createdIssues.length, 2, 'GitHub created the issues');
    assert.equal(started.length, 0, 'untracked issues cannot start');
    const config = JSON.parse(row.context_config);
    assert.deepEqual(config.executionResults.map((issue: { number: number }) => issue.number), [101, 102]);
    assert.equal(config.executionFailures.length, 2);
    assert.match(config.executionFailures[0].error, /GitHub issue #101 was created/);
    const sent = await notifications();
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /GitHub issue #101 was created/);
    assert.equal(deferred.readPlanDeferredGeneration(row.context_config).progress?.failedStep, 'publish');
    await deferred.advanceReadyDeferredPlans({ database, log });
    assert.equal(createdIssues.length, 2, 'nothing is republished after reconciliation is required');
    assert.equal(started.length, 0);
});

test('a deferred publication that lost local tracking and final receipt cannot republish until verified stopped revision', async () => {
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    await database.raw("CREATE TRIGGER fixture_fail_deferred_tracking BEFORE INSERT ON plan_issues WHEN NEW.draft_id = 'bbbbbbbb-2222-4222-8222-222222222222' BEGIN SELECT RAISE(ABORT, 'fixture tracking failure'); END");
    await database.raw("CREATE TRIGGER fixture_fail_deferred_receipt BEFORE UPDATE ON task_drafts WHEN NEW.draft_id = 'bbbbbbbb-2222-4222-8222-222222222222' AND json_type(NEW.context_config, '$.executionResults') = 'array' BEGIN SELECT RAISE(ABORT, 'fixture final receipt failure'); END");
    try { await land(); }
    finally {
        await database.raw('DROP TRIGGER fixture_fail_deferred_tracking');
        await database.raw('DROP TRIGGER fixture_fail_deferred_receipt');
    }
    const row = await plan();
    assert.equal(row.status, 'review');
    assert.equal(createdIssues.length, 2);
    assert.equal(started.length, 0);
    assert.equal((await database('plan_issues').where({ draft_id: B })).length, 0);
    const config = JSON.parse(row.context_config);
    assert.equal(config.executionResults, undefined);
    assert.equal(config.deferredPublicationReceipt, undefined, 'a rolled-back outcome has no receipt');
    const marker = config.deferredGeneration;
    assert.equal(marker.step, 'stopped');
    assert.equal(marker.failedStep, 'publish');
    assert.equal(marker.publicationStopped, true, 'the publisher returned before the stopped proof was stored');
    assert.match(marker.reason, /Publication could not record its GitHub issue results/);
    const staleClaim = { deferred: { runId: marker.runId, publishingAt: marker.publishingAt } };
    await assert.rejects(publication.claimDraftPublication(database, B, OWNER, { token: 'bare-retry' }),
        (error: unknown) => error instanceof publication.DraftPublicationError && error.status === 409);
    await assert.rejects(database.transaction(trx => publication.assertDraftPublicationEditable(trx, B, OWNER, { contextConfig: {}, planJson: ITEMS })),
        (error: unknown) => error instanceof publication.DraftPublicationError && error.status === 409);
    assert.equal(createdIssues.length, 2, 'neither attempted replacement nor bare retry publishes again');

    assert.deepEqual(await publication.reviseDraftPublication(database, B, OWNER), { previousStatus: 'review', issuesDetached: 0 });
    const revised = JSON.parse((await plan()).context_config);
    assert.equal(revised.deferredGeneration, undefined);
    assert.equal(deferred.readPlanDeferredGeneration(revised).onPrerequisitesLanded, 'none');
    assert.equal(revised.maxPlanCostUsd, 20, 'execution settings survive deliberate revision');
    await deferred.advanceReadyDeferredPlans({ database, log });
    const { executeDraft } = await import('../src/services/taskExecutionService.js');
    await assert.rejects(executeDraft(B, OWNER, marker.runId, staleClaim), /no longer owns this plan/);
    await assert.rejects(executeDraft(B, OWNER, marker.runId), /no longer owns this plan/);
    assert.equal((await plan()).status, 'review');
    assert.equal(createdIssues.length, 2, 'old callback and sweep cannot publish again');
});

test('an older deferred publication callback cannot adopt a renewed claim with the same run id', async () => {
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    const config = JSON.parse((await plan()).context_config);
    const old = { runId: 'same-run', publishingAt: '2026-01-01T00:00:00.000Z' };
    await database('task_drafts').where({ draft_id: B }).update({
        status: 'executing', plan_json: JSON.stringify(ITEMS),
        context_config: JSON.stringify({ ...config, deferredGeneration: { ...old, publishingAt: '2026-01-01T00:01:00.000Z', step: 'publishing' } }),
    });
    const { executeDraft } = await import('../src/services/taskExecutionService.js');
    await assert.rejects(executeDraft(B, OWNER, old.runId, { deferred: old }), /no longer owns this plan/);
    await assert.rejects(executeDraft(B, OWNER, old.runId), /no longer owns this plan/);
    assert.equal(createdIssues.length, 0);
    assert.equal((await plan()).status, 'executing');
});

test('legacy stopped or lease-recovered deferred publication does not prove that the callback stopped', async () => {
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    const config = JSON.parse((await plan()).context_config);
    for (const marker of [
        { runId: 'legacy', step: 'stopped', failedStep: 'publish', reason: 'Uncertain outcome' },
        { runId: 'lease-only', step: 'stopped', failedStep: 'publish', publishedIssues: [101], reason: 'Interrupted' },
        { step: 'stopped', failedStep: 'publish' },
    ]) {
        await database('task_drafts').where({ draft_id: B }).update({
            status: 'review', plan_json: JSON.stringify(ITEMS), context_config: JSON.stringify({ ...config, deferredGeneration: marker }),
        });
        await assert.rejects(publication.claimDraftPublication(database, B, OWNER, { token: 'retry' }),
            (error: unknown) => error instanceof publication.DraftPublicationError && error.status === 409);
        await assert.rejects(publication.reviseDraftPublication(database, B, OWNER),
            (error: unknown) => error instanceof publication.DraftPublicationError && error.status === 409);
        assert.deepEqual(JSON.parse((await plan()).context_config).deferredGeneration, marker);
    }
    // Even definite receipts from a prior attempt cannot authorize a different unverified
    // stopped callback, whose lost response may have created another issue already.
    await database('task_drafts').where({ draft_id: B }).update({
        status: 'failed', plan_json: JSON.stringify(ITEMS),
        context_config: JSON.stringify({ ...config, deferredGeneration: { runId: 'unverified', step: 'stopped', failedStep: 'publish' },
            executionResults: [], executionFailures: ITEMS.map((item, taskIndex) => ({ taskId: item.id, taskIndex, title: item.title,
                error: 'Prior definite rejection', creationRejected: true })) }),
    });
    await assert.rejects(publication.claimDraftPublication(database, B, OWNER, { token: 'unverified-retry' }),
        (error: unknown) => error instanceof publication.DraftPublicationError && error.status === 409);
    assert.equal(createdIssues.length, 0);
});

test('a preflight error after generation: the issues are published, nothing starts, one notification names the preflight errors', async () => {
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    refuseWith = Object.assign(new Error('The plan start preflight found 1 error (MISSING_ACCEPTANCE_CRITERIA); nothing was started. Fix them, or start anyway with acknowledgePreflight: true.'),
        { code: 'PREFLIGHT_FAILED' });
    await land();
    const row = await plan();
    assert.equal(row.status, 'executed');
    assert.equal(createdIssues.length, 2, 'the issues are published');
    assert.equal(started.length, 0, 'nothing starts');
    assert.equal(row.pending_start, null, 'the plan is not left waiting');
    const sent = await notifications();
    assert.equal(sent.length, 1);
    assert.match(sent[0].title, /Generated plan did not start/);
    assert.match(sent[0].body, /start step was refused: The plan start preflight found 1 error \(MISSING_ACCEPTANCE_CRITERIA\)/);
    const refused = await events('start_refused');
    assert.equal(refused.length, 1);
    assert.equal(JSON.parse(refused[0].payload).code, 'PREFLIGHT_FAILED');
    // The plan does not read as started: the start step stopped, with the refusal's reason.
    const progress = deferred.readPlanDeferredGeneration(row.context_config).progress;
    assert.equal(progress?.step, 'stopped');
    assert.equal(progress?.failedStep, 'start');
    assert.match(progress?.reason ?? '', /preflight found 1 error/);
});

test('the setting is refused without stored execution settings, without prerequisites, or on a plan that already has items', async () => {
    await assert.rejects(save({ onPrerequisitesLanded: 'generate_and_start', requestedBy: MCP_REQUESTER }), { code: 'PLAN_EXECUTION_SETTINGS_REQUIRED' });
    await assert.rejects(save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: { ...SETTINGS, useEpic: false }, requestedBy: { ...MCP_REQUESTER, source: 'rest' }, requireChaining: true }),
        { code: 'PLAN_EXECUTION_SETTINGS_REQUIRED' });
    assert.throws(() => deferred.parseDeferredExecutionSettings({ models: [] }), { code: 'PLAN_DEFERRED_GENERATION_INVALID' });
    assert.throws(() => deferred.parseDeferredExecutionSettings({ ...SETTINGS, issues: [1] }), { code: 'PLAN_DEFERRED_GENERATION_INVALID' });
    await prerequisites.setPlanPrerequisites(B, [], { canRead: () => true });
    for (const value of ['generate', 'generate_and_start'] as const) {
        await assert.rejects(save({ onPrerequisitesLanded: value, executionSettings: SETTINGS, requestedBy: MCP_REQUESTER }), { code: 'PLAN_DEFERRED_GENERATION_NO_PREREQUISITES' });
    }
    // Removing the last prerequisite of a deferred plan is refused with the same code.
    await prerequisites.setPlanPrerequisites(B, [A], { canRead: () => true });
    await save({ onPrerequisitesLanded: 'generate', requestedBy: MCP_REQUESTER });
    await assert.rejects(database.transaction(async trx => {
        await prerequisites.setPlanPrerequisites(B, [], { database: trx, canRead: () => true });
        await deferred.applyPlanDeferredGeneration(trx, B, { requestedBy: MCP_REQUESTER });
    }), { code: 'PLAN_DEFERRED_GENERATION_NO_PREREQUISITES' });
    assert.equal((await prerequisites.listPlanPrerequisites(B)).length, 1, 'the refused change rolled back');
    // A plan that already has items cannot be marked.
    await save({ onPrerequisitesLanded: 'none', requestedBy: MCP_REQUESTER });
    await database('task_drafts').where({ draft_id: B }).update({ plan_json: JSON.stringify(ITEMS), status: 'review' });
    await assert.rejects(save({ onPrerequisitesLanded: 'generate', requestedBy: MCP_REQUESTER }), { code: 'PLAN_DEFERRED_GENERATION_NOT_DRAFT' });
    assert.equal(deferred.readPlanDeferredGeneration((await plan()).context_config).onPrerequisitesLanded, 'none');
});

test('a restart after generation and before publication is recovered by the sweep without generating twice', async () => {
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    deferred.uninstallDeferredPlanGeneration();
    await recordPlanLanding({ draftId: A, baseBranch: null, epicPrNumber: null, mergeSha: null }, { database, log });
    // The state a process leaves when it stops right after the generation step completed: the plan is at
    // Review with its items, and the chain's record says `generated` (publication was never claimed).
    const config = JSON.parse((await plan()).context_config);
    await database('task_drafts').where({ draft_id: B }).update({
        status: 'review', plan_json: JSON.stringify(ITEMS),
        context_config: JSON.stringify({ ...config, deferredGeneration: { runId: 'run-before-restart', step: 'generated', startedAt: new Date().toISOString() } }),
    });
    // After the restart the sweep resumes from the last completed step: publish, then start.
    const outcomes = await deferred.advanceReadyDeferredPlans({ database, log });
    assert.equal(outcomes[B], 'started');
    assert.equal(generations.length, 0, 'not generated again');
    assert.equal(createdIssues.length, 2);
    assert.equal(started.length, 1);
    assert.equal((await plan()).status, 'executed');
});

test('the sweep generates a deferred plan whose landing hook never ran, once', async () => {
    await save({ onPrerequisitesLanded: 'generate', requestedBy: MCP_REQUESTER });
    deferred.uninstallDeferredPlanGeneration();
    await recordPlanLanding({ draftId: A, baseBranch: null, epicPrNumber: null, mergeSha: null }, { database, log });
    assert.equal(generations.length, 0);
    const [first, second] = await Promise.all([deferred.advanceDeferredPlan(B, { database, log }), deferred.advanceDeferredPlan(B, { database, log })]);
    assert.deepEqual([first, second].sort(), ['generated', 'in_progress']);
    await deferred.advanceReadyDeferredPlans({ database, log });
    assert.equal(generations.length, 1);
    assert.equal((await plan()).status, 'review');
    assert.equal((await notifications()).length, 1);
});

/** The chain's marker, as the plan surfaces report it. */
/** Notification events are immutable: count only those recorded from now on. */
const countNotificationsFromNow = async () => {
    await new Promise(resolve => setTimeout(resolve, 5));
    testStartedAt = new Date().toISOString();
    await new Promise(resolve => setTimeout(resolve, 5));
};
const progress = async () => deferred.readPlanDeferredGeneration((await plan()).context_config).progress;

test('a stop after generatePlan committed and before the generated step was recorded is recovered without generating twice', async () => {
    for (const setting of ['generate', 'generate_and_start'] as const) {
        await countNotificationsFromNow();
        await database('repository_events').delete();
        await database('plan_issues').where({ draft_id: B }).delete();
        await database('task_drafts').where({ draft_id: B }).update({ status: 'draft', plan_json: null, generation_trace: null, pending_start: null,
            context_config: '{"baseBranch":"main"}' });
        started = [];
        createdIssues = [];
        generations = [];
        await save({ onPrerequisitesLanded: setting, ...(setting === 'generate_and_start' ? { executionSettings: SETTINGS } : {}), requestedBy: MCP_REQUESTER });
        deferred.uninstallDeferredPlanGeneration();
        await recordPlanLanding({ draftId: A, baseBranch: null, epicPrNumber: null, mergeSha: null }, { database, log });
        // Recreate the actual claim + terminal generation transaction, then
        // simulate a crash before any post-commit event or outer finally.
        const { claimPlannerOperation, hasOutstandingPlannerOperation } = await import('../src/services/taskPlanning/plannerOperationFence.js');
        const { persistGenerationCompletion } = await import('../src/services/taskPlanningService.js');
        const runId = `run-stopped-${setting}`;
        const config = JSON.parse((await plan()).context_config);
        const trace = JSON.stringify({ runId, steps: [] });
        const context = JSON.stringify({ ...config, deferredGeneration: { runId, step: 'generating', startedAt: new Date().toISOString() } });
        assert.equal(await database.transaction(trx => claimPlannerOperation(trx, { draftId: B, runId, operation: 'generation' }, async () =>
            Number(await trx('task_drafts').where({ draft_id: B, status: 'draft' }).update({
                status: 'generating', generation_trace: trace, context_config: context,
            })) === 1)), true);
        assert.equal(await hasOutstandingPlannerOperation(database, B), true);
        const { withPlannerRuntimeEvidence, witnessPlannerRuntime } = await import('../src/agents/runtime/plannerRuntimeEvidence.js');
        await withPlannerRuntimeEvidence(B, runId, async () => {
            await witnessPlannerRuntime(async (observe, starting) => {
                starting(); const result = { exitCode: 0 }; await observe(result, async () => true); return result;
            }, async () => {}, () => {});
            assert.equal(await persistGenerationCompletion({ database, draftId: B, runId, expectedTrace: trace,
                updates: { status: 'review', plan_json: JSON.stringify(ITEMS), context_config: context } }), true);
        });
        assert.equal(await hasOutstandingPlannerOperation(database, B), false, 'terminal CAS committed the exact stop receipt');
        const receipt = await database('mcp_records').where({ kind: 'planner_stop', id: runId }).first('value');
        assert.equal(JSON.parse(receipt.value).draftId, B);

        const outcomes = await deferred.advanceReadyDeferredPlans({ database, log });
        assert.equal(outcomes[B], setting === 'generate' ? 'generated' : 'started', setting);
        assert.equal(generations.length, 0, 'not generated again');
        assert.equal((await events('generated')).length, 1);
        if (setting === 'generate') {
            assert.equal((await notifications()).length, 1, 'the ready-for-review notification is sent');
            assert.equal((await progress())?.step, 'done');
        } else {
            assert.equal(createdIssues.length, 2);
            assert.equal(started.length, 1);
        }
        await deferred.advanceReadyDeferredPlans({ database, log });
        assert.equal(generations.length, 0);
        assert.equal(started.length, setting === 'generate' ? 0 : 1);
        deferred.installDeferredPlanGeneration();
    }
});

test('exact claimed generation commits its stop with Review; a process loss before the finally recovers through the sweep', async t => {
    const { claimPlannerOperation, hasOutstandingPlannerOperation } = await import('../src/services/taskPlanning/plannerOperationFence.js');
    const { withPlannerRuntimeEvidence, witnessPlannerRuntime } = await import('../src/agents/runtime/plannerRuntimeEvidence.js');
    const { generatePlan } = await import('../src/services/taskPlanningService.js');
    const { AgentRegistry } = await import('../src/agents/AgentRegistry.js');
    const { launchResolvedRun } = await import('../src/agents/runtime/providerRunLaunch.js');
    const { AgentRunSpecBuilder, agentRunNetwork } = await import('../src/agents/runtime/agentRunSpec.js');
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const scratch = await mkdtemp(join(tmpdir(), 'deferred-f1-'));
    const previousScratch = process.env.PROPR_PLAN_WORKSPACE_ROOT;
    process.env.PROPR_PLAN_WORKSPACE_ROOT = scratch;
    t.after(async () => {
        if (previousScratch === undefined) delete process.env.PROPR_PLAN_WORKSPACE_ROOT;
        else process.env.PROPR_PLAN_WORKSPACE_ROOT = previousScratch;
        await rm(scratch, { recursive: true, force: true });
    });
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    deferred.uninstallDeferredPlanGeneration();
    await recordPlanLanding({ draftId: A, baseBranch: null, epicPrNumber: null, mergeSha: null }, { database, log });
    const runId = randomUUID();
    const trace = JSON.stringify({ runId, steps: [] });
    const config = JSON.stringify({ ...JSON.parse((await plan()).context_config), mode: 'import', generationModel: 'codex:gpt-5.3-codex', peerReview: { enabled: false }, deferredGeneration: { runId, step: 'generating', startedAt: new Date().toISOString() } });
    assert.equal(await database.transaction(trx => claimPlannerOperation(trx, { draftId: B, runId, operation: 'generation' }, async () =>
        Boolean(await trx('task_drafts').where({ draft_id: B, status: 'draft' }).update({ status: 'generating', generation_trace: trace, context_config: config })))), true);
    let launches = 0;
    let inspections = 0;
    const executeTask = async ({ worktreePath, taskId }: { worktreePath: string; taskId: string }) => {
        const spec = new AgentRunSpecBuilder({ agentType: 'codex', image: 'fixture-image', name: 'deferred-generation-f1', stdin: false,
            workdir: '/', network: agentRunNetwork('bridge'), security: {}, workspace: { mode: 'none' } }).command('fixture').build();
        await witnessPlannerRuntime((observe, starting) => launchResolvedRun({ runtime: {
            kind: 'docker', capabilities: { supportsBindMounts: false, workspaceTransports: [] },
            start: () => {
                launches++;
                return { wait: async () => {
                    for (const [index, item] of ITEMS.entries()) await writeFile(join(worktreePath, 'tasks', `${index + 1}.json`), JSON.stringify(item));
                    return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
                }, inspect: async () => { inspections++; return { liveness: 'not_found' }; } };
            },
        } as never, resolved: spec, mode: 'none', options: { taskId, timeout: 1000 } }, { witness: { observe, starting } }), async () => {}, () => {});
        return { success: true, modelUsed: 'gpt-5.3-codex' };
    };
    t.mock.method(AgentRegistry, 'getInstance', () => ({ ensureInitialized: async () => {},
        beginRoutingSession: () => ({ successfulModels: ['codex:gpt-5.3-codex'], select: async () => ({ physicalAgentAlias: 'codex', physicalModel: 'gpt-5.3-codex' }), executeTask }),
    }) as unknown as AgentRegistry);
    // Real generatePlan + file validation + provider wait/inspect + terminal
    // CAS, but intentionally omit the outer completion callback/finally.
    await withPlannerRuntimeEvidence(B, runId, () => generatePlan({ draftId: B, runId, githubToken: '' }));
    assert.equal(launches, 1);
    assert.equal(inspections, 1);
    assert.equal(await hasOutstandingPlannerOperation(database, B), false);
    assert.equal(JSON.parse((await database('mcp_records').where({ kind: 'planner_stop', id: runId }).first()).value).runId, runId);
    assert.equal((await progress())?.step, 'generating', 'the outer generation finally never executed');
    assert.equal((await deferred.advanceReadyDeferredPlans({ database, log }))[B], 'started');
    assert.equal(generations.length, 0);
    assert.equal(createdIssues.length, 2);
    assert.equal(started.length, 1);
    assert.equal((await events('generated')).length, 1);
    await deferred.advanceReadyDeferredPlans({ database, log });
    assert.equal(generations.length, 0);
    assert.equal(started.length, 1);
});

test('Review with unknown or mismatched runtime evidence does not settle a claimed generation', async () => {
    const { claimPlannerOperation, hasOutstandingPlannerOperation, withPlannerOperationCompletion } = await import('../src/services/taskPlanning/plannerOperationFence.js');
    const { withPlannerRuntimeEvidence, witnessPlannerRuntime } = await import('../src/agents/runtime/plannerRuntimeEvidence.js');
    const { persistGenerationCompletion } = await import('../src/services/taskPlanningService.js');
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    deferred.uninstallDeferredPlanGeneration();
    await recordPlanLanding({ draftId: A, baseBranch: null, epicPrNumber: null, mergeSha: null }, { database, log });
    for (const kind of ['unknown', 'mismatched', 'uncertain', 'aborted'] as const) {
        await database('mcp_records').where({ kind: 'planner_operation', id: B }).delete();
        await database('task_drafts').where({ draft_id: B }).update({ status: 'draft', plan_json: null, generation_trace: null });
        const runId = randomUUID();
        const trace = JSON.stringify({ runId, steps: [] });
        const config = JSON.stringify({ ...JSON.parse((await plan()).context_config), deferredGeneration: { runId, step: 'generating', startedAt: new Date().toISOString() } });
        assert.equal(await database.transaction(trx => claimPlannerOperation(trx, { draftId: B, runId, operation: 'generation' }, async () =>
            Boolean(await trx('task_drafts').where({ draft_id: B, status: 'draft' }).update({ status: 'generating', generation_trace: trace, context_config: config })))), true);
        const complete = () => persistGenerationCompletion({ database, draftId: B, runId, expectedTrace: trace,
            updates: { status: 'review', plan_json: JSON.stringify(ITEMS), context_config: config } });
        if (kind === 'unknown') assert.equal(await complete(), true);
        else {
            const callback = async () => {
                await witnessPlannerRuntime(async (observe, starting) => {
                    starting(); const result = { exitCode: 0 };
                    await observe(result, async () => kind !== 'uncertain'); return result;
                }, async () => {}, () => {});
                if (kind === 'aborted') await database('task_drafts').where({ draft_id: B }).update({ status: 'failed' });
                assert.equal(await complete(), kind !== 'aborted');
            };
            // An uncertain return through the actual outer completion helper
            // also leaves the fence; a successful fallback cannot erase it.
            if (kind === 'uncertain') await withPlannerOperationCompletion(database, B, runId, callback);
            else await withPlannerRuntimeEvidence(B, kind === 'mismatched' ? 'different-run' : runId, callback);
        }
        assert.equal(await hasOutstandingPlannerOperation(database, B), true, kind);
        assert.equal(await database('mcp_records').where({ kind: 'planner_stop', id: runId }).first(), undefined, kind);
        await deferred.advanceReadyDeferredPlans({ database, log });
        assert.equal(createdIssues.length, 0, kind);
        assert.equal(generations.length, 0, kind);
    }
});

test('a stop after executeDraft committed and before the published step was recorded is recovered without publishing twice', async () => {
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    deferred.uninstallDeferredPlanGeneration();
    await recordPlanLanding({ draftId: A, baseBranch: null, epicPrNumber: null, mergeSha: null }, { database, log });
    // The publication claim as the chain takes it, then the real executeDraft commits (`executed`): the process stops before the marker update.
    const config = JSON.parse((await plan()).context_config);
    const claim = { runId: 'run-stopped', publishingAt: new Date().toISOString() };
    await database('task_drafts').where({ draft_id: B }).update({
        status: 'executing', plan_json: JSON.stringify(ITEMS),
        context_config: JSON.stringify({ ...config, deferredGeneration: { ...claim, step: 'publishing' } }),
    });
    const { executeDraft } = await import('../src/services/taskExecutionService.js');
    await executeDraft(B, OWNER, claim.runId, { deferred: claim });
    assert.deepEqual(JSON.parse((await plan()).context_config).deferredPublicationReceipt, claim);
    assert.equal((await plan()).status, 'executed');
    assert.equal((await progress())?.step, 'publishing');
    const outcomes = await deferred.advanceReadyDeferredPlans({ database, log });
    assert.equal(outcomes[B], 'started');
    assert.equal(createdIssues.length, 2, 'not published again');
    assert.equal(started.length, 1, 'the automatic start still runs');
    assert.deepEqual(started[0].request.args.issues, [101, 102]);
    assert.equal((await progress())?.step, 'done');
});

/** F4: the publication claim as the chain takes it (`executing`, marker `publishing` dated `claimedAt`); its process then stopped. A run of its own (notifications are deduplicated across tests). */
async function interruptedPublication(claimedAt: number): Promise<void> {
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    deferred.uninstallDeferredPlanGeneration();
    await recordPlanLanding({ draftId: A, baseBranch: null, epicPrNumber: null, mergeSha: null }, { database, log });
    const config = JSON.parse((await plan()).context_config);
    await database('task_drafts').where({ draft_id: B }).update({
        status: 'executing', plan_json: JSON.stringify(ITEMS),
        context_config: JSON.stringify({ ...config, deferredGeneration: { runId: `run-stopped-${randomUUID()}`, step: 'publishing', publishingAt: new Date(claimedAt).toISOString() } }),
    });
}
const lapsed = () => Date.now() + deferred.DEFERRED_PUBLICATION_LEASE_MS + 1000;

for (const staleFailure of [false, true]) {
    test(`independent issue status recomputation cannot settle an unfinished publication (${staleFailure ? 'stale failure receipt' : 'no receipt'})`, async () => {
        await interruptedPublication(Date.now());
        const config = JSON.parse((await plan()).context_config);
        if (staleFailure) {
            await database('task_drafts').where({ draft_id: B }).update({ context_config: JSON.stringify({ ...config,
                executionResults: [], executedAt: '2026-01-01T00:00:00.000Z',
                executionFailures: [{ taskId: 'two', title: 'Second task', error: 'Prior rejected issue', creationRejected: true }],
                deferredPublicationReceipt: { runId: config.deferredGeneration.runId, publishingAt: '2026-01-01T00:00:00.000Z' },
            }) });
        }
        // The publisher has created its first issue (of two), but not committed the outcome.
        createdIssues.push({ title: 'First task', labels: ['propr-planned'] });
        await database('plan_issues').insert({ draft_id: B, repository: 'acme/app', issue_number: 101, status: 'under_review' });
        const { checkAndUpdateDraftStatus } = await import('../src/services/taskPlanning/draftStatus.js');
        await checkAndUpdateDraftStatus(B);
        assert.equal((await plan()).status, 'pr_created');
        await database('plan_issues').where({ draft_id: B, issue_number: 101 }).update({ status: 'closed' });
        await checkAndUpdateDraftStatus(B);
        assert.equal((await plan()).status, 'executed', 'the real status updater reached executed without a publication commit');
        const before = await plan();
        assert.equal((await deferred.advanceReadyDeferredPlans({ database, log }))[B], 'in_progress');
        assert.deepEqual(await plan(), before, 'the sweep does not publish, stop, or authorize a new claim');
        assert.equal(started.length, 0);
        assert.equal(createdIssues.length, 1);
        assert.deepEqual(await notifications(), []);
        assert.equal((await progress())?.step, 'publishing');
        await assert.rejects(publication.reviseDraftPublication(database, B, OWNER), /cannot be safely resumed/);
    });
}

test('a legacy failed publication with old results but no exact terminal receipt remains unresolved', async () => {
    await interruptedPublication(Date.now());
    const config = JSON.parse((await plan()).context_config);
    // Legacy marker and prior result fields are not evidence that the publisher stopped.
    const marker = { runId: config.deferredGeneration.runId, step: 'publishing' };
    await database('task_drafts').where({ draft_id: B }).update({ status: 'failed', context_config: JSON.stringify({ ...config,
        deferredGeneration: marker, executionResults: [], executedAt: '2026-01-01T00:00:00.000Z',
        executionFailures: [{ taskId: 'one', title: 'First task', error: 'Prior rejected issue', creationRejected: true }],
    }) });
    const before = await plan();
    assert.equal((await deferred.advanceReadyDeferredPlans({ database, log }))[B], 'in_progress');
    assert.deepEqual(await plan(), before);
    await assert.rejects(publication.reviseDraftPublication(database, B, OWNER), /cannot be safely resumed/);
    assert.equal(createdIssues.length, 0);
    assert.equal(started.length, 0);
    assert.deepEqual(await notifications(), []);
});

test('a committed failed tracking receipt can be settled by the sweep without a callback or duplicate issues', async () => {
    await interruptedPublication(Date.now());
    const { deferredGeneration: marker } = JSON.parse((await plan()).context_config);
    const claim = { runId: marker.runId, publishingAt: marker.publishingAt };
    const { executeDraft } = await import('../src/services/taskExecutionService.js');
    await database.raw("CREATE TRIGGER fixture_fail_swept_tracking BEFORE INSERT ON plan_issues WHEN NEW.draft_id = 'bbbbbbbb-2222-4222-8222-222222222222' BEGIN SELECT RAISE(ABORT, 'fixture tracking failure'); END");
    try { await executeDraft(B, OWNER, claim.runId, { deferred: claim }); }
    finally { await database.raw('DROP TRIGGER fixture_fail_swept_tracking'); }
    const committed = await plan();
    assert.equal(committed.status, 'failed');
    assert.equal(JSON.parse(committed.context_config).deferredGeneration.step, 'publishing');
    assert.deepEqual(JSON.parse(committed.context_config).deferredPublicationReceipt, claim);
    assert.equal((await deferred.advanceReadyDeferredPlans({ database, log }))[B], 'publish_failed');
    const settled = JSON.parse((await plan()).context_config);
    assert.equal(settled.deferredGeneration.publicationStopped, true);
    assert.equal(settled.deferredGeneration.step, 'stopped');
    assert.equal(settled.executionFailures.length, 2);
    assert.equal(createdIssues.length, 2);
    assert.equal(started.length, 0);
    assert.equal((await notifications()).length, 1);
    await publication.reviseDraftPublication(database, B, OWNER);
    assert.equal(JSON.parse((await plan()).context_config).deferredPublicationReceipt, undefined);
    await deferred.advanceReadyDeferredPlans({ database, log });
    assert.equal(createdIssues.length, 2, 'deliberate revision does not automatically rearm');
});

test('F4: a stop after the publication claim and before executeDraft began is published and started once the claim lapses', async () => {
    await interruptedPublication(Date.now());
    // While the claim's lease runs, its process may still be publishing: nothing is done.
    await deferred.advanceReadyDeferredPlans({ database, log });
    assert.equal((await plan()).status, 'executing');
    assert.equal(createdIssues.length, 0);
    const outcomes = await deferred.advanceReadyDeferredPlans({ database, log, now: lapsed });
    assert.equal(outcomes[B], 'started');
    assert.deepEqual(createdIssues.map(issue => issue.title), ['First task', 'Second task']);
    assert.equal((await plan()).status, 'executed');
    assert.equal(started.length, 1);
    assert.deepEqual(started[0].request.args.issues, [101, 102]);
    assert.equal((await progress())?.step, 'done');
    await deferred.advanceReadyDeferredPlans({ database, log, now: lapsed });
    assert.equal(createdIssues.length, 2, 'published once');
});

/** F5: an interrupted publication that created some issues stops: failed, one `generation_failed` event and one notification, nothing more. */
async function assertPartialPublicationStopped(created: number, published: RegExp): Promise<void> {
    const row = await plan();
    assert.equal(row.status, 'failed');
    assert.equal(createdIssues.length, created, 'nothing more is created');
    assert.equal(started.length, 0, 'nothing starts');
    const step = await progress();
    assert.equal(step?.step, 'stopped');
    assert.equal(step?.failedStep, 'publish');
    const failed = await events('generation_failed');
    assert.equal(failed.length, 1);
    assert.match(JSON.parse(failed[0].payload).reason, /publication step/);
    assert.match(JSON.parse(failed[0].payload).reason, published);
    const sent = await notifications();
    assert.equal(sent.length, 1);
    assert.match(sent[0].title, /publication was interrupted/);
    assert.match(sent[0].body, /publish step/);
    assert.match(sent[0].body, published);
    // Not resumed by a later sweep: no second issue, event or notification.
    await deferred.advanceReadyDeferredPlans({ database, log, now: lapsed });
    assert.equal(createdIssues.length, created);
    assert.equal(started.length, 0);
    assert.equal((await events('generation_failed')).length, 1);
    assert.equal((await notifications()).length, 1);
    assert.equal((await plan()).status, 'failed');
}

test('F5: a publication stopped after creating some issues is not resumed: the plan fails with one event and one notification', async () => {
    const claimedAt = Date.now() - 1000;
    await interruptedPublication(claimedAt);
    // The first issue was created and recorded before the process stopped.
    createdIssues.push({ title: 'First task', labels: ['propr-planned'], createdAt: new Date(claimedAt + 10).toISOString() });
    await database('plan_issues').insert({ draft_id: B, repository: 'acme/app', issue_number: 101, status: 'pending' });
    const outcomes = await deferred.advanceReadyDeferredPlans({ database, log, now: lapsed });
    assert.equal(outcomes[B], 'publish_failed');
    await assertPartialPublicationStopped(1, /#101/);
});

test('F5: an issue created on GitHub whose row was never recorded stops the publication; an earlier planned issue is not evidence', async () => {
    const claimedAt = Date.now() - 1000;
    await interruptedPublication(claimedAt);
    // An earlier planned issue (before the claim) with the same title is not this publication's.
    createdIssues.push({ title: 'Second task', labels: ['propr-planned'], createdAt: new Date(claimedAt - 60_000).toISOString() });
    // The process stopped right after GitHub created the first issue, before its row was recorded.
    createdIssues.push({ title: 'First task', labels: ['propr-planned'], createdAt: new Date(claimedAt + 10).toISOString() });
    assert.equal(await deferred.advanceDeferredPlan(B, { database, log, now: lapsed }), 'publish_failed');
    await assertPartialPublicationStopped(2, /#102/);
    assert.doesNotMatch(JSON.parse((await events('generation_failed'))[0].payload).reason, /#101/);
});

test('F5: an unrelated planned issue created since the claim is not evidence: the publication is resumed and started', async () => {
    const claimedAt = Date.now() - 1000;
    await interruptedPublication(claimedAt);
    createdIssues.push({ title: 'Another plan task', labels: ['propr-planned'], createdAt: new Date(claimedAt + 10).toISOString() });
    assert.equal(await deferred.advanceDeferredPlan(B, { database, log, now: lapsed }), 'started');
    assert.deepEqual(createdIssues.map(issue => issue.title), ['Another plan task', 'First task', 'Second task']);
    assert.deepEqual(started[0].request.args.issues, [102, 103]);
    assert.equal((await events('generation_failed')).length, 0);
});

test('F4: evidence that cannot be read leaves the interrupted publication for a later sweep; a plan issue matching no item stops it', async () => {
    const claimedAt = Date.now() - 1000;
    await interruptedPublication(claimedAt);
    createdIssues.push({ title: 'First task (edited)', labels: ['propr-planned'], createdAt: new Date(claimedAt + 10).toISOString() });
    await database('plan_issues').insert({ draft_id: B, repository: 'acme/app', issue_number: 101, status: 'pending' });
    failIssueListing = true;
    assert.equal(await deferred.advanceDeferredPlan(B, { database, log, now: lapsed }), 'in_progress');
    assert.equal((await plan()).status, 'executing');
    assert.equal((await progress())?.step, 'publishing');
    failIssueListing = false;
    assert.equal(await deferred.advanceDeferredPlan(B, { database, log, now: lapsed }), 'publish_failed');
    await assertPartialPublicationStopped(1, /#101/);
});

test('F5: a partial publication whose failure event cannot be appended stays owed and the sweep delivers the event and the notification once', async () => {
    const claimedAt = Date.now() - 1000;
    await interruptedPublication(claimedAt);
    createdIssues.push({ title: 'First task', labels: ['propr-planned'], createdAt: new Date(claimedAt + 10).toISOString() });
    await database('plan_issues').insert({ draft_id: B, repository: 'acme/app', issue_number: 101, status: 'pending' });
    await database.raw(`CREATE TRIGGER partial_events_down BEFORE INSERT ON repository_events WHEN NEW.type = 'generation_failed' BEGIN SELECT RAISE(ABORT, 'journal down'); END`);
    try {
        assert.equal(await deferred.advanceDeferredPlan(B, { database, log, now: lapsed }), 'publish_failed');
        assert.equal((await plan()).status, 'failed');
        assert.equal((await events('generation_failed')).length, 0);
        assert.equal((await notifications()).length, 0);
    } finally {
        await database.raw('DROP TRIGGER partial_events_down');
    }
    await deferred.advanceReadyDeferredPlans({ database, log, now: lapsed });
    await assertPartialPublicationStopped(1, /#101/);
});

test('a prerequisite added between the readiness check and the generation claim holds the generation', async () => {
    const C = 'cccccccc-3333-4333-8333-333333333333';
    await database('task_drafts').insert({ draft_id: C, user_id: OWNER, repository: 'acme/lib', name: 'Plan C', status: 'review', context_config: '{}' });
    await save({ onPrerequisitesLanded: 'generate', requestedBy: MCP_REQUESTER });
    deferred.uninstallDeferredPlanGeneration();
    await recordPlanLanding({ draftId: A, baseBranch: null, epicPrNumber: null, mergeSha: null }, { database, log });
    // The prerequisite change commits after the chain read every prerequisite as landed, before its claim transaction.
    let changed = false;
    const interleaved = new Proxy(database, {
        apply: (target, thisArg, args) => Reflect.apply(target, thisArg, args),
        get(target, property, receiver) {
            if (property !== 'transaction') return Reflect.get(target, property, receiver);
            return async (work: (trx: unknown) => unknown) => {
                if (!changed) {
                    changed = true;
                    await prerequisites.setPlanPrerequisites(B, [C], { canRead: () => true });
                }
                return target.transaction(work as never);
            };
        },
    });
    assert.equal(await deferred.advanceDeferredPlan(B, { database: interleaved, log }), 'not_ready');
    assert.equal(changed, true);
    assert.equal(generations.length, 0, 'not generated before the new prerequisite lands');
    const row = await plan();
    assert.equal(row.status, 'draft');
    assert.equal(deferred.readPlanDeferredGeneration(row.context_config).progress, null);
    // Once it lands, the plan is generated.
    await recordPlanLanding({ draftId: C, baseBranch: null, epicPrNumber: null, mergeSha: null }, { database, log });
    assert.equal(await deferred.advanceDeferredPlan(B, { database, log }), 'generated');
    assert.equal(generations.length, 1);
});

test('replacing the execution settings clears every option the replacement omits', async () => {
    await save({ onPrerequisitesLanded: 'generate_and_start', requestedBy: MCP_REQUESTER, executionSettings: {
        ...SETTINGS, autoMerge: true, maxParallel: 3, epicAdvanceOn: 'terminal', epicOnComplete: 'merge',
        runUltrafix: true, ultrafixGoal: 8, ultrafixMaxCycles: 4, ultrafixValidation: 'static' } });
    const replaced = await save({ onPrerequisitesLanded: 'generate_and_start', requestedBy: MCP_REQUESTER,
        executionSettings: { models: [{ agent_alias: 'claude', model_name: 'sonnet' }], useEpic: true } });
    assert.deepEqual(replaced.executionSettings, { models: [{ agent_alias: 'claude', model_name: 'sonnet' }], useEpic: true });
    const config = JSON.parse((await plan()).context_config);
    for (const key of ['autoMerge', 'epicExecution', 'maxParallel', 'epicAdvanceOn', 'epicOnComplete', 'runUltrafix', 'ultrafixGoal', 'ultrafixMaxCycles', 'ultrafixValidation', 'maxPlanCostUsd']) {
        assert.equal(key in config, false, `${key} is cleared`);
    }
    assert.equal(config.baseBranch, 'main', 'unrelated configuration is kept');
    // The start uses the replacement only.
    await land();
    assert.deepEqual(started[0].request.args, { repository: 'acme/app', planId: B, issues: [101, 102], models: [{ agent_alias: 'claude', model_name: 'sonnet' }], useEpic: true });
});

test('a failure notification that cannot be recorded stays owed and the sweep delivers it once, without retrying the step', async () => {
    const outage = async (on: boolean) => database.raw(on
        ? `CREATE TRIGGER notifications_down BEFORE INSERT ON notification_events BEGIN SELECT RAISE(ABORT, 'notifications down'); END`
        : 'DROP TRIGGER IF EXISTS notifications_down');
    try {
        // Generation failure.
        await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
        generationError = new Error('The LLM request timed out');
        await outage(true);
        await land();
        assert.equal((await notifications()).length, 0);
        assert.equal((await progress())?.step, 'stopped');
        assert.equal(JSON.parse((await plan()).context_config).deferredGeneration.notificationPending, true);
        await deferred.advanceReadyDeferredPlans({ database, log });
        assert.equal((await notifications()).length, 0, 'still down');
        await outage(false);
        generationError = null;
        await deferred.advanceReadyDeferredPlans({ database, log });
        const sent = await notifications();
        assert.equal(sent.length, 1);
        assert.match(sent[0].body, /generation step failed: Plan generation timed out\./);
        assert.equal(JSON.parse((await plan()).context_config).deferredGeneration.notificationPending, undefined);
        await deferred.advanceReadyDeferredPlans({ database, log });
        assert.equal((await notifications()).length, 1);
        assert.equal(generations.length, 1, 'the generation is not retried');

        // Publication failure.
        await countNotificationsFromNow();
        await database('task_drafts').where({ draft_id: B }).update({ status: 'draft', plan_json: null, generation_trace: null, context_config: '{"baseBranch":"main"}' });
        await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
        failIssueCreation = true;
        await outage(true);
        await deferred.advanceDeferredPlan(B, { database, log });
        assert.equal((await notifications()).length, 0);
        assert.equal((await progress())?.failedStep, 'publish');
        await outage(false);
        failIssueCreation = false;
        await deferred.advanceReadyDeferredPlans({ database, log });
        const published = await notifications();
        assert.equal(published.length, 1);
        assert.match(published[0].body, /publish step failed/);
        assert.equal(createdIssues.length, 0, 'the publication is not retried');
        assert.equal(started.length, 0);
    } finally {
        await outage(false);
    }
});

test('a start that has not run yet reads as requested, and its later outcome (refused or started) is recorded by the sweep', async () => {
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    // No runner in this process: the start stays stored.
    waiting.setPlanStartRunner(null);
    await land();
    assert.equal((await progress())?.step, 'start_requested');
    assert.notEqual((await plan()).pending_start, null);
    // The waiting-start sweep refuses it later.
    refuseWith = Object.assign(new Error('The plan start preflight found 1 error (MISSING_ACCEPTANCE_CRITERIA); nothing was started.'), { code: 'PREFLIGHT_FAILED' });
    waiting.setPlanStartRunner(runner);
    assert.deepEqual(await waiting.startReadyWaitingPlans({ database, log }), { started: 0, refused: 1 });
    assert.equal((await progress())?.step, 'start_requested', 'not seen by the chain yet');
    await deferred.advanceReadyDeferredPlans({ database, log });
    const refused = await progress();
    assert.equal(refused?.step, 'stopped');
    assert.equal(refused?.failedStep, 'start');
    assert.match(refused?.reason ?? '', /preflight found 1 error/);
    assert.equal((await notifications()).length, 1, 'the refusal path notified once; nothing more is owed');

    // Started later: the start dispatched an issue.
    await database('task_drafts').where({ draft_id: B }).update({
        context_config: JSON.stringify({ ...JSON.parse((await plan()).context_config), deferredGeneration: { runId: 'r', step: 'start_requested', requestedAt: 'x' } }),
    });
    await deferred.advanceReadyDeferredPlans({ database, log });
    assert.equal((await progress())?.step, 'stopped', 'no start evidence: withdrawn');
    await database('plan_issues').where({ draft_id: B, issue_number: 101 }).update({ status: 'in_progress' });
    await database('task_drafts').where({ draft_id: B }).update({
        context_config: JSON.stringify({ ...JSON.parse((await plan()).context_config), deferredGeneration: { runId: 'r', step: 'start_requested', requestedAt: 'x' } }),
    });
    await deferred.advanceReadyDeferredPlans({ database, log });
    assert.equal((await progress())?.step, 'done');
});

test('a publication whose outcome another process recorded and moved on is not overwritten by the publishing run (F7)', async () => {
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    // No start runner in this process: the start the other process stores stays pending.
    waiting.setPlanStartRunner(null);
    const { executeDraft } = await import('../src/services/taskExecutionService.js');
    let movedOn: Record<string, unknown> | null = null;
    deferred.setDeferredGenerationDependencies({ publish: async (draftId, userId, correlationId, claim) => {
        const result = await executeDraft(draftId, userId, correlationId, claim);
        // Another process's sweep saw the committed publication, recorded it and stored the start before this publisher returned.
        const config = JSON.parse((await plan()).context_config);
        movedOn = { ...config.deferredGeneration, step: 'start_requested', requestedAt: new Date().toISOString() };
        await database('task_drafts').where({ draft_id: B }).update({
            pending_start: JSON.stringify({ source: 'mcp', args: {}, requestedBy: { userId: OWNER }, requestedAt: movedOn.requestedAt, origin: 'generate_and_start' }),
            context_config: JSON.stringify({ ...config, deferredGeneration: movedOn }),
        });
        return result;
    } });
    await land();
    assert.ok(movedOn);
    const marker = JSON.parse((await plan()).context_config).deferredGeneration;
    assert.deepEqual(marker, movedOn, 'the other process\'s start is kept, not replaced by `published` or `stopped`');
    assert.notEqual((await plan()).pending_start, null);
    assert.equal((await notifications()).length, 0, 'no failure notification for a valid start');
    assert.equal(createdIssues.length, 2);
});

test('turning the setting off during generation or publication is kept: the plan is not published or started (F8)', async () => {
    const { persistGenerationCompletion } = await import('../src/services/taskPlanningService.js');
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    // As generatePlan does: the context is read when generation begins and written back from that snapshot on completion.
    deferred.setDeferredGenerationDependencies({ generate: async ({ draftId, runId }) => {
        generations.push(runId);
        const snapshot = await database('task_drafts').where({ draft_id: draftId }).first('context_config', 'generation_trace');
        await save({ onPrerequisitesLanded: 'none', requestedBy: MCP_REQUESTER });
        assert.equal(await persistGenerationCompletion({ database, draftId, runId, expectedTrace: snapshot.generation_trace,
            updates: { plan_json: JSON.stringify(ITEMS), context_config: JSON.stringify({ ...JSON.parse(snapshot.context_config), generationModel: 'claude:opus' }), status: 'review' } }), true);
    } });
    await land();
    let row = await plan();
    let config = JSON.parse(row.context_config);
    assert.equal(row.status, 'review');
    assert.equal(config.onPrerequisitesLanded, 'none', 'the disable saved during generation is kept');
    assert.equal(config.deferredStartRequestedBy, undefined);
    assert.equal(config.generationModel, 'claude:opus', 'the generation\'s own context changes are written');
    assert.equal(config.baseBranch, 'main');
    assert.equal(createdIssues.length, 0, 'not published');
    assert.equal(started.length, 0, 'not started');
    assert.equal((await events('generated')).length, 1);
    await deferred.advanceReadyDeferredPlans({ database, log });
    assert.equal(createdIssues.length, 0);

    // The same during the publication: executeDraft writes its context back from the snapshot it read.
    await database('repository_events').delete();
    await database('task_drafts').where({ draft_id: B }).update({ status: 'draft', plan_json: null, generation_trace: null, context_config: '{"baseBranch":"main"}' });
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    deferred.setDeferredGenerationDependencies({ generate: generator, publish: null });
    // Saved while executeDraft creates the issues (after it read the context).
    onIssueCreated = async () => {
        onIssueCreated = null;
        await save({ onPrerequisitesLanded: 'none', requestedBy: MCP_REQUESTER });
    };
    await deferred.advanceDeferredPlan(B, { database, log });
    row = await plan();
    config = JSON.parse(row.context_config);
    assert.equal(row.status, 'executed');
    assert.equal(createdIssues.length, 2, 'the publication that was under way completes');
    assert.equal(config.onPrerequisitesLanded, 'none', 'the disable saved during publication is kept');
    assert.equal(started.length, 0, 'not started');
    assert.equal(row.pending_start, null);
});

test('a terminal generation event left out by a stop or a failed append is appended by the sweep, once (F9)', async () => {
    const journalDown = async (on: boolean) => database.raw(on
        ? `CREATE TRIGGER generation_events_down BEFORE INSERT ON repository_events WHEN NEW.type IN ('generated', 'generation_failed') BEGIN SELECT RAISE(ABORT, 'journal down'); END`
        : 'DROP TRIGGER IF EXISTS generation_events_down');
    try {
        // `generated`: the step is recorded, the event is owed.
        await save({ onPrerequisitesLanded: 'generate', requestedBy: MCP_REQUESTER });
        await journalDown(true);
        await land();
        assert.equal((await plan()).status, 'review');
        assert.equal((await events('generated')).length, 0);
        assert.equal(JSON.parse((await plan()).context_config).deferredGeneration.pendingEvent.type, 'generated');
        await journalDown(false);
        // Turned off meanwhile: the owed event is still appended.
        await save({ onPrerequisitesLanded: 'none', requestedBy: MCP_REQUESTER });
        await deferred.advanceReadyDeferredPlans({ database, log });
        const generated = await events('generated');
        assert.equal(generated.length, 1);
        assert.deepEqual(JSON.parse(generated[0].payload), { runId: generations[0], onPrerequisitesLanded: 'generate', itemCount: 2 });
        assert.equal(JSON.parse((await plan()).context_config).deferredGeneration.pendingEvent, undefined);
        await deferred.advanceReadyDeferredPlans({ database, log });
        assert.equal((await events('generated')).length, 1);

        // `generation_failed`: a stop after the failure was recorded, before the event and the notification.
        await countNotificationsFromNow();
        await database('task_drafts').where({ draft_id: B }).update({ status: 'draft', plan_json: null, generation_trace: null, context_config: '{"baseBranch":"main"}' });
        await save({ onPrerequisitesLanded: 'generate', requestedBy: MCP_REQUESTER });
        generationError = new Error('The LLM request timed out');
        await journalDown(true);
        await deferred.advanceDeferredPlan(B, { database, log });
        assert.equal((await plan()).status, 'failed');
        assert.equal((await events('generation_failed')).length, 0);
        assert.equal((await notifications()).length, 0, 'the notification follows the event');
        await journalDown(false);
        await deferred.advanceReadyDeferredPlans({ database, log });
        assert.equal((await events('generation_failed')).length, 1);
        assert.equal((await notifications()).length, 1);
        const marker = JSON.parse((await plan()).context_config).deferredGeneration;
        assert.equal(marker.pendingEvent, undefined);
        assert.equal(marker.notificationPending, undefined);
        await deferred.advanceReadyDeferredPlans({ database, log });
        assert.equal((await events('generation_failed')).length, 1);
        assert.equal((await notifications()).length, 1);
    } finally {
        await journalDown(false);
    }
});

test('a publication failure is recorded when the sweep delivered the owed generated event during the publication (F10)', async () => {
    const journalDown = async (on: boolean) => database.raw(on
        ? `CREATE TRIGGER generated_events_down BEFORE INSERT ON repository_events WHEN NEW.type = 'generated' BEGIN SELECT RAISE(ABORT, 'journal down'); END`
        : 'DROP TRIGGER IF EXISTS generated_events_down');
    try {
        await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
        await journalDown(true);
        deferred.setDeferredGenerationDependencies({ publish: async () => {
            // The publication carries the owed event; the journal recovers and the other process's sweep appends it.
            assert.equal((await progress())?.step, 'publishing');
            assert.equal(JSON.parse((await plan()).context_config).deferredGeneration.pendingEvent.type, 'generated');
            await journalDown(false);
            const row = await plan();
            const marker = JSON.parse(row.context_config).deferredGeneration;
            assert.ok(await deliverPendingEvent(row, marker, { database, log }));
            assert.equal(JSON.parse((await plan()).context_config).deferredGeneration.pendingEvent, undefined);
            throw new Error('GitHub is unavailable');
        } });
        await land();
        const row = await plan();
        const marker = JSON.parse(row.context_config).deferredGeneration;
        assert.equal(marker.step, 'stopped', 'not left publishing');
        assert.equal(marker.failedStep, 'publish');
        assert.match(marker.reason, /GitHub is unavailable/);
        assert.equal(marker.pendingEvent, undefined, 'the delivered event is not owed again');
        assert.equal(marker.notificationPending, undefined);
        assert.equal(row.status, 'review');
        const sent = await notifications();
        assert.equal(sent.length, 1);
        assert.match(sent[0].body, /publish step failed: GitHub is unavailable/);
        assert.equal((await events('generated')).length, 1);
    } finally {
        await journalDown(false);
    }
});

test('a publication outcome keeps a generation event that is still owed (F10)', async () => {
    const journalDown = async (on: boolean) => database.raw(on
        ? `CREATE TRIGGER generated_events_down BEFORE INSERT ON repository_events WHEN NEW.type = 'generated' BEGIN SELECT RAISE(ABORT, 'journal down'); END`
        : 'DROP TRIGGER IF EXISTS generated_events_down');
    try {
        await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
        waiting.setPlanStartRunner(null);
        await journalDown(true);
        await land();
        const marker = JSON.parse((await plan()).context_config).deferredGeneration;
        assert.equal(marker.step, 'start_requested');
        assert.equal(marker.pendingEvent.type, 'generated', 'still owed through the publication and the start');
        await journalDown(false);
        await deferred.advanceReadyDeferredPlans({ database, log });
        assert.equal((await events('generated')).length, 1);
        assert.equal(JSON.parse((await plan()).context_config).deferredGeneration.pendingEvent, undefined);
    } finally {
        await journalDown(false);
    }
});

test('a generation_started event that cannot be appended leaves the plan at draft for a later sweep (F11)', async () => {
    const journalDown = async (on: boolean) => database.raw(on
        ? `CREATE TRIGGER started_events_down BEFORE INSERT ON repository_events WHEN NEW.type = 'generation_started' BEGIN SELECT RAISE(ABORT, 'journal down'); END`
        : 'DROP TRIGGER IF EXISTS started_events_down');
    try {
        await save({ onPrerequisitesLanded: 'generate', requestedBy: MCP_REQUESTER });
        await journalDown(true);
        await land();
        let row = await plan();
        assert.equal(row.status, 'draft', 'the claim is rolled back with the event');
        assert.equal(JSON.parse(row.context_config).deferredGeneration, undefined);
        assert.equal(JSON.parse(row.generation_trace ?? '{}').runId, undefined, 'no generation run was claimed');
        assert.equal(generations.length, 0, 'nothing is generated without its start event');
        await journalDown(false);
        await deferred.advanceReadyDeferredPlans({ database, log });
        row = await plan();
        assert.equal(row.status, 'review');
        assert.equal(generations.length, 1);
        const startedEvents = await events('generation_started');
        assert.equal(startedEvents.length, 1);
        assert.equal(JSON.parse(startedEvents[0].payload).runId, generations[0]);
        assert.equal((await events('generated')).length, 1);
    } finally {
        await journalDown(false);
    }
});

test('an owed failure notification is delivered after the setting is turned off, without resuming the chain (F12)', async () => {
    const outage = async (on: boolean) => database.raw(on
        ? `CREATE TRIGGER notifications_down BEFORE INSERT ON notification_events BEGIN SELECT RAISE(ABORT, 'notifications down'); END`
        : 'DROP TRIGGER IF EXISTS notifications_down');
    const journalDown = async (on: boolean) => database.raw(on
        ? `CREATE TRIGGER failed_events_down BEFORE INSERT ON repository_events WHEN NEW.type = 'generation_failed' BEGIN SELECT RAISE(ABORT, 'journal down'); END`
        : 'DROP TRIGGER IF EXISTS failed_events_down');
    try {
        // Publication failure, notification owed; then turned off.
        await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
        failIssueCreation = true;
        await outage(true);
        await land();
        assert.equal((await progress())?.failedStep, 'publish');
        assert.equal(JSON.parse((await plan()).context_config).deferredGeneration.notificationPending, true);
        await save({ onPrerequisitesLanded: 'none', requestedBy: MCP_REQUESTER });
        await outage(false);
        failIssueCreation = false;
        await deferred.advanceReadyDeferredPlans({ database, log });
        let sent = await notifications();
        assert.equal(sent.length, 1);
        assert.match(sent[0].body, /publish step failed/);
        assert.equal(JSON.parse((await plan()).context_config).deferredGeneration.notificationPending, undefined);
        assert.equal(createdIssues.length, 0, 'the publication is not retried');
        assert.equal(started.length, 0);
        await deferred.advanceReadyDeferredPlans({ database, log });
        assert.equal((await notifications()).length, 1);

        // Generation failure with both the event and the notification owed; then turned off.
        await countNotificationsFromNow();
        await database('task_drafts').where({ draft_id: B }).update({ status: 'draft', plan_json: null, generation_trace: null, context_config: '{"baseBranch":"main"}' });
        await save({ onPrerequisitesLanded: 'generate', requestedBy: MCP_REQUESTER });
        generationError = new Error('The LLM request timed out');
        await outage(true);
        await journalDown(true);
        await deferred.advanceDeferredPlan(B, { database, log });
        assert.equal((await plan()).status, 'failed');
        await save({ onPrerequisitesLanded: 'none', requestedBy: MCP_REQUESTER });
        await outage(false);
        await journalDown(false);
        generationError = null;
        const before = generations.length;
        await deferred.advanceReadyDeferredPlans({ database, log });
        assert.equal((await events('generation_failed')).length, 1);
        sent = await notifications();
        assert.equal(sent.length, 1);
        assert.match(sent[0].body, /generation step failed/);
        const marker = JSON.parse((await plan()).context_config).deferredGeneration;
        assert.equal(marker.pendingEvent, undefined);
        assert.equal(marker.notificationPending, undefined);
        assert.equal(generations.length, before, 'the generation is not retried');
        assert.equal((await plan()).status, 'failed');
    } finally {
        await outage(false);
        await journalDown(false);
    }
});

/**
 * Saves `onPrerequisitesLanded: 'none'` as another process would, right after the first read of the plan
 * row once `armed()` holds: the save is queued on the (single) connection when that read returns, so it
 * commits before whatever the reader does next. Returns the save, to be awaited.
 */
function disableAfterNextPlanRead(armed: () => boolean): { saved: () => Promise<unknown> } {
    let pending: Promise<unknown> | null = null;
    const listener = (_response: unknown, query: { sql?: string }) => {
        if (pending || !armed() || !/^select .* from [`"]task_drafts[`"]/i.test(String(query.sql ?? ''))) return;
        database.removeListener('query-response', listener);
        pending = save({ onPrerequisitesLanded: 'none', requestedBy: MCP_REQUESTER });
    };
    database.on('query-response', listener);
    return { saved: async () => {
        database.removeListener('query-response', listener);
        return pending;
    } };
}

test('a setting saved between the failure read and its write keeps the failure: failed, one event, one notification (F13)', async () => {
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    let threw = false;
    deferred.setDeferredGenerationDependencies({ generate: async ({ runId }) => {
        generations.push(runId);
        threw = true;
        throw new Error('The LLM request timed out');
    } });
    const disable = disableAfterNextPlanRead(() => threw);
    await land();
    assert.ok(await disable.saved(), 'the setting was saved during the failure recording');
    const row = await plan();
    const config = JSON.parse(row.context_config);
    assert.equal(row.status, 'failed', 'the failure is recorded');
    assert.equal(config.onPrerequisitesLanded, 'none', 'the setting saved meanwhile is kept');
    assert.equal(config.deferredGeneration.failedStep, 'generation');
    assert.equal(config.deferredGeneration.pendingEvent, undefined);
    assert.equal(config.deferredGeneration.notificationPending, undefined);
    assert.equal(JSON.parse(row.generation_trace).error, 'Plan generation timed out.');
    assert.equal((await events('generation_failed')).length, 1);
    const sent = await notifications();
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /generation step failed/);
    await deferred.advanceReadyDeferredPlans({ database, log });
    assert.equal(generations.length, 1);
    assert.equal((await events('generation_failed')).length, 1);
    assert.equal((await notifications()).length, 1);
});

test('a setting saved between the generated read and its write keeps the generated step and its event (F13)', async () => {
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: SETTINGS, requestedBy: MCP_REQUESTER });
    let generated = false;
    deferred.setDeferredGenerationDependencies({ generate: async input => {
        await generator(input);
        generated = true;
    } });
    const disable = disableAfterNextPlanRead(() => generated);
    await land();
    assert.ok(await disable.saved(), 'the setting was saved during the generated recording');
    const row = await plan();
    const config = JSON.parse(row.context_config);
    assert.equal(row.status, 'review');
    assert.equal(config.onPrerequisitesLanded, 'none', 'the setting saved meanwhile is kept');
    assert.equal(config.deferredGeneration.step, 'generated', 'the generation is recorded');
    assert.equal(config.deferredGeneration.pendingEvent, undefined);
    assert.equal((await events('generated')).length, 1);
    assert.equal(createdIssues.length, 0, 'not published');
    assert.equal(started.length, 0, 'not started');
});

test('an unconfirmed advisory reviewer keeps the real generation fenced after Review commit and outer finally', async t => {
    const { claimPlannerOperation, hasOutstandingPlannerOperation, withPlannerOperationCompletion } = await import('../src/services/taskPlanning/plannerOperationFence.js');
    const { claimDraftPublication } = await import('../src/services/taskExecutionPublication.js');
    const { generatePlan } = await import('../src/services/taskPlanningService.js');
    const { AgentRegistry } = await import('../src/agents/AgentRegistry.js');
    const { runAgent, registerAgentRuntime } = await import('../src/agents/runtime/registry.js');
    const { DockerRuntime } = await import('../src/agents/runtime/dockerRuntime.js');
    const { AgentRunSpecBuilder, agentRunNetwork } = await import('../src/agents/runtime/agentRunSpec.js');
    const { saveConfig } = await import('../src/config/configStore.js');
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const scratch = await mkdtemp(join(tmpdir(), 'owner-f1-'));
    process.env.PROPR_PLAN_WORKSPACE_ROOT = scratch;
    t.after(async () => { delete process.env.PROPR_PLAN_WORKSPACE_ROOT; await rm(scratch, { recursive: true, force: true }); });
    const writer = 'codex:gpt-5.3-codex';
    const reviewer = 'claude:claude-opus-5-6';
    await saveConfig('settings', { planner_peer_review_enabled: true, planner_peer_review_models: [reviewer], planner_peer_review_panel_size: 1, planner_peer_review_max_cycles: 1 });
    const runId = randomUUID();
    const trace = JSON.stringify({ runId, steps: [] });
    const config = JSON.stringify({ mode: 'import', generationModel: writer, peerReview: { enabled: true, panelSize: 1, maxCycles: 1 } });
    assert.equal(await database.transaction(trx => claimPlannerOperation(trx, { draftId: B, runId, operation: 'generation' }, async () =>
      Boolean(await trx('task_drafts').where({ draft_id: B, status: 'draft' }).update({ status: 'generating', generation_trace: trace, context_config: config })))), true);
    let reviewerRuns = 0;
    let providerAlive = false;
    const spec = (name: string) => new AgentRunSpecBuilder({ agentType: 'codex', image: 'fixture-image', name, stdin: false,
      workdir: '/', network: agentRunNetwork('bridge'), security: {}, workspace: { mode: 'none' } }).command('fixture').build();
    let writerWorkspace = '';
    registerAgentRuntime('docker', () => ({ kind: 'docker', capabilities: { supportsBindMounts: false, supportsRuntimePackages: true, workspaceTransports: [] },
        start: (runSpec: { name: string }) => {
            if (runSpec.name === 'fixture-writer') return {
                wait: async () => {
                    for (const [index, item] of ITEMS.entries()) await writeFile(join(writerWorkspace, 'tasks', `${index + 1}.json`), JSON.stringify(item));
                    return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
                }, inspect: async () => ({ liveness: 'not_found' }),
            };
            providerAlive = true;
            return { wait: async () => { throw new Error('provider connection lost'); },
                inspect: async () => ({ liveness: 'running' }), release: async () => {} };
        },
    }) as never);
    t.after(() => registerAgentRuntime('docker', () => new DockerRuntime()));
    const executeTask = async ({ worktreePath, taskId }: { worktreePath: string; taskId: string }) => {
        writerWorkspace = worktreePath;
        await runAgent({ runtime: 'docker' }, spec('fixture-writer'), { taskId, timeout: 1000 });
        return { success: true, modelUsed: 'gpt-5.3-codex' };
    };
    const analyze = async (_prompt: string, options: { taskId: string }) => {
        reviewerRuns++;
        try {
            await runAgent({ runtime: 'docker' }, spec('fixture-reviewer'), { taskId: options.taskId, timeout: 1000 });
        } catch { return { success: false, modelUsed: 'claude-opus-5-6', response: '', error: 'provider connection lost' }; }
        assert.fail('review should have failed');
    };
    t.mock.method(AgentRegistry, 'getInstance', () => ({ ensureInitialized: async () => {},
      getAgentByAlias: (alias: string) => ({ config: { enabled: true, alias, type: alias }, analyze }),
      beginRoutingSession: () => ({ successfulModels: [writer], select: async () => ({ physicalAgentAlias: 'codex', physicalModel: 'gpt-5.3-codex' }), executeTask, analyze }),
    }) as unknown as AgentRegistry);
    await withPlannerOperationCompletion(database, B, runId, () => generatePlan({ draftId: B, runId, githubToken: '' }));
    assert.equal(reviewerRuns, 1, 'actual advisory panel entered the unresolved provider');
    assert.equal(providerAlive, true, 'the fake provider is still running');
    assert.equal((await plan()).status, 'review');
    assert.equal(await hasOutstandingPlannerOperation(database, B), true, 'the unresolved provider retains its fence despite the terminal plan');
    assert.equal(await database('mcp_records').where({ kind: 'planner_stop', id: runId }).first(), undefined);
    await assert.rejects(() => claimDraftPublication(database, B, OWNER, { token: 'must-not-publish' }), error => (error as { code?: string }).code === 'PLANNER_STOP_UNCONFIRMED');
    assert.equal(await database.transaction(trx => claimPlannerOperation(trx, { draftId: B, runId: 'must-not-respend', operation: 'refinement' }, async () => true)), false);
});
