import assert from 'node:assert/strict';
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
let createdIssues: Array<{ title: string; labels: string[] }> = [];
let failIssueCreation = false;
const octokit = {
    request: async (route: string, parameters: Record<string, unknown>) => {
        if (route === 'POST /repos/{owner}/{repo}/issues') {
            if (failIssueCreation) throw Object.assign(new Error('Validation Failed'), { status: 422 });
            createdIssues.push({ title: String(parameters.title), labels: parameters.labels as string[] });
            const number = 100 + createdIssues.length;
            return { data: { number, id: number * 10, title: parameters.title, html_url: `https://github.com/acme/app/issues/${number}` } };
        }
        return { data: {} };
    },
};
const githubAuth = await import('../src/auth/githubAuth.js');
await mock.module('../src/auth/githubAuth.js', { namedExports: { ...githubAuth, getAuthenticatedOctokit: async () => octokit } });
const helpers = await import('../src/services/taskExecutionHelpers.js');
await mock.module('../src/services/taskExecutionHelpers.js', { namedExports: { ...helpers, generateAndSaveTaskTitle: async () => undefined } });

const deferred = await import('../src/services/taskPlanning/planDeferredGeneration.js');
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
    assert.equal(started.length, 1, 'started once');
    assert.equal(started[0].request.source, 'mcp');
    assert.equal(started[0].request.origin, 'generate_and_start');
    assert.deepEqual(started[0].request.requestedBy, { userId: OWNER, login: 'octo', grantId: 'grant-1' });
    assert.deepEqual(started[0].request.args, { repository: 'acme/app', planId: B, issues: [101, 102],
        models: [{ agent_alias: 'claude', model_name: 'opus' }], useEpic: true, epicExecution: 'graph', autoMerge: false, maxPlanCostUsd: 20 });
    assert.equal(row.pending_start, null, 'the start was run and released');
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

test('a REST requester stores the execution-queue start body', async () => {
    await save({ onPrerequisitesLanded: 'generate_and_start', executionSettings: { ...SETTINGS, epicExecution: 'parallel', epicAdvanceOn: 'terminal' },
        requestedBy: { source: 'rest', userId: OWNER, login: 'octo', membershipSource: 'local' }, requireChaining: true });
    await land();
    assert.equal(started.length, 1);
    assert.equal(started[0].request.source, 'rest');
    assert.deepEqual(started[0].request.args, { models: [{ agent_alias: 'claude', model_name: 'opus' }], useEpic: true, autoMerge: false, maxPlanCostUsd: 20 });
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
