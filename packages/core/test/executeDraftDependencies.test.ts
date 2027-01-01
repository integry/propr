import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import knex from 'knex';

// REST finalize publishes through executeDraft: each plan_issues row must
// record its plan item and its prerequisites as issue numbers, also when a
// prerequisite is published after the task that needs it.
const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await database.migrate.latest({ directory: fileURLToPath(new URL('../src/db/migrations/', import.meta.url)) });

let nextIssue = 40;
const posted: string[] = [];
// GitHub "blocked by" links as "dependant<-blocker"; issue ids are number * 1000.
const blockedBy: string[] = [];
let dependencyFailure: Error | undefined;
// Issue creation for this title fails, as an external GitHub failure would.
let failingTitle: string | undefined;
let refusedChild: number | undefined;
let failingStatus = 422;
let lostResponseTitle: string | undefined;
const attemptedTitles: string[] = [];
const lookedUpIssueNumbers: number[] = [];
let holdCreate: (() => Promise<void>) | undefined;
const octokit = {
  request: async (route: string, args: Record<string, unknown>) => {
    posted.push(route);
    if (route.endsWith('/sub_issues') && args.sub_issue_id === Number(refusedChild) * 1000) {
      throw Object.assign(new Error('Already parented'), { status: 422 });
    }
    if (route.endsWith('/parent')) return { data: { url: 'https://api.github.com/repos/acme/repo/issues/99' } };
    if (route === 'POST /repos/{owner}/{repo}/issues') {
      attemptedTitles.push(String(args.title));
      await holdCreate?.();
      if (args.title === failingTitle || (failingTitle && args.title === `[Epic] ${failingTitle}`)) throw Object.assign(new Error('Issue creation rejected in fixture'), { status: failingStatus });
      nextIssue += 1;
      if (args.title === lostResponseTitle) throw Object.assign(new Error('Fixture lost issue creation response'), { status: 503 });
      return { data: { id: nextIssue * 1000, number: nextIssue, html_url: `https://github.com/acme/repo/issues/${nextIssue}`, title: args.title } };
    }
    if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}') {
      const number = Number(args.issue_number);
      lookedUpIssueNumbers.push(number);
      return { data: { number, id: number * 1000, repository_url: 'https://api.github.com/repos/acme/repo' } };
    }
    if (route.includes('/dependencies/blocked_by') && dependencyFailure) throw dependencyFailure;
    if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by') return { data: [] };
    if (route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by') {
      blockedBy.push(`${args.issue_number}<-${Number(args.issue_id) / 1000}`);
      return { data: {} };
    }
    return { data: {} };
  },
};
const completions = new Map<string, () => void>();
type TerminalEvent = { draftId: string; step: string; status: string; data?: Record<string, unknown> };
const terminalEvents = new Map<string, TerminalEvent>();
let failProgressForDraft: string | undefined;
const publisher = { publishDraftUpdate: async (event: TerminalEvent) => {
  if (event.draftId === failProgressForDraft && event.status === 'in_progress' && event.data?.lastCreatedIssue) {
    throw new Error('fixture progress delivery stopped publication');
  }
  if (event.step === 'execution' && ['completed', 'failed'].includes(event.status)) {
    terminalEvents.set(event.draftId, event);
    completions.get(event.draftId)?.();
  }
  return true;
}, publishActivity: async () => true };
const realConnection = await import('../src/db/connection.js');
await mock.module('../src/db/connection.js', { namedExports: { ...realConnection, db: database, closeConnection: async () => {} } });
const githubAuth = await import('../src/auth/githubAuth.js');
await mock.module('../src/auth/githubAuth.js', { namedExports: { ...githubAuth, getAuthenticatedOctokit: async () => octokit } });
const eventPublisher = await import('../src/utils/eventPublisher.js');
await mock.module('../src/utils/eventPublisher.js', { namedExports: { ...eventPublisher, getEventPublisher: () => publisher } });
await mock.module('../src/config/planIssueDefaults.js', { namedExports: {
  resolvePlanIssueDefaultSelection: async () => ({ agent_alias: 'claude', model_name: 'claude-opus-5-5' }),
} });
type RegeneratedPreview = import('../src/services/planning/planningTypes.js').RegenerateContextResult;
const fixturePreviewData: RegeneratedPreview = {
  repomixContext: '<files><file path="example.txt">Fixture content</file></files>', autoFilePaths: ['example.txt'],
  includedFiles: ['example.txt'], repomixTokens: 10, smartSummaryTokens: 0, securityWarnings: [],
  fileTokenCounts: { 'example.txt': 10 }, fileScores: { 'example.txt': 1 },
};
let regeneratePreview = async (): Promise<RegeneratedPreview> => fixturePreviewData;
await mock.module('../src/services/planning/contextRegeneration.js', { namedExports: { regenerateContext: () => regeneratePreview() } });
const { generateContextPreview } = await import('../src/services/planning/previewService.js');
const helpers = await import('../src/services/taskExecutionHelpers.js');
await mock.module('../src/services/taskExecutionHelpers.js', { namedExports: { ...helpers, generateAndSaveTaskTitle: async () => {} } });
const { executeDraft } = await import('../src/services/taskExecutionService.js');
const { createFinalizeHandler, createReviseDraftHandler, createGenerateHandler } = await import('../../api/routes/plannerActionHandlers.js');
const { createPlannerRoutes } = await import('../../api/routes/plannerRoutes.js');
const { createPreviewContextHandler } = await import('../../api/routes/plannerHelpers/handlers/contextHandlers.js');
const { verifyDraftOwnership } = await import('../../api/routes/plannerHelpers/auth.js');
const { validatePreviewInput } = await import('../../api/routes/plannerHelpers/validation.js');
const { claimDraftPreparation, releaseDraftPreparation } = await import('../../api/routes/plannerHelpers/operationGuard.js');

after(async () => { await database.destroy(); await realConnection.closeConnection(); });

const task = (title: string, extra: Record<string, unknown> = {}) => ({ title, body: `${title} body`, implementation: `${title} steps`, ...extra });

async function insertDraft(draftId: string, plan: unknown[], status = 'executing'): Promise<void> {
  await database('task_drafts').insert({ draft_id: draftId, user_id: 'user-1', repository: 'acme/repo', name: 'Plan',
    status, plan_json: JSON.stringify(plan), context_config: '{}' });
}

const rows = (draftId: string) => database('plan_issues').where({ draft_id: draftId }).orderBy('issue_number')
  .select('issue_number', 'plan_item_id', 'depends_on_issues');

test('REST publication records item ids and prerequisite issue numbers, including forward references', async () => {
  const draftId = '20000000-0000-4000-8000-000000000001';
  await insertDraft(draftId, [
    task('UI', { id: 'ui', dependsOn: ['api', 'schema'] }),
    task('Schema', { id: 'schema' }),
    task('API', { id: 'api', dependsOn: ['schema'] }),
  ]);

  const result = await executeDraft(draftId, 'user-1');

  assert.equal(result.success, true);
  assert.deepEqual(await rows(draftId), [
    { issue_number: 41, plan_item_id: 'ui', depends_on_issues: '[43,42]' },
    { issue_number: 42, plan_item_id: 'schema', depends_on_issues: '[]' },
    { issue_number: 43, plan_item_id: 'api', depends_on_issues: '[42]' },
  ]);
  const stored = JSON.parse((await database('task_drafts').where({ draft_id: draftId }).first()).plan_json);
  assert.deepEqual(stored.map((item: { id: string; dependsOn?: string[]; issue_number: number }) =>
    [item.id, item.dependsOn ?? [], item.issue_number]), [['ui', ['api', 'schema'], 41], ['schema', [], 42], ['api', ['schema'], 43]]);
  // The second pass links each issue on GitHub, including to prerequisites created after it.
  assert.deepEqual(blockedBy, ['41<-43', '41<-42', '43<-42']);
  const context = JSON.parse((await database('task_drafts').where({ draft_id: draftId }).first()).context_config);
  assert.deepEqual(context.dependencyLinks.links.map((link: { status: string }) => link.status), ['created', 'created', 'created']);
  assert.equal(posted.includes('GET /repos/{owner}/{repo}/issues/{issue_number}'), false, 'ids come from the creation response');

  // Re-finalizing detaches the old rows and records the same relation for the new issues.
  await database('task_drafts').where({ draft_id: draftId }).update({ status: 'executed' });
  await executeDraft(draftId, 'user-1');
  assert.deepEqual(await rows(draftId), [
    { issue_number: 44, plan_item_id: 'ui', depends_on_issues: '[46,45]' },
    { issue_number: 45, plan_item_id: 'schema', depends_on_issues: '[]' },
    { issue_number: 46, plan_item_id: 'api', depends_on_issues: '[45]' },
  ]);
});

test('REST publication succeeds when GitHub refuses the dependency links', async () => {
  const draftId = '20000000-0000-4000-8000-000000000004';
  await insertDraft(draftId, [task('Schema', { id: 'schema' }), task('API', { id: 'api', dependsOn: ['schema'] })]);
  dependencyFailure = Object.assign(new Error('Resource not accessible by integration'), { status: 403 });
  try {
    const result = await executeDraft(draftId, 'user-1');
    assert.equal(result.success, true);
  } finally { dependencyFailure = undefined; }
  const draft = await database('task_drafts').where({ draft_id: draftId }).first();
  assert.equal(draft.status, 'executed');
  const [schema, api] = (await rows(draftId)).map(row => row.issue_number);
  assert.deepEqual(JSON.parse(draft.context_config).dependencyLinks.links, [
    { issue: api, blockedBy: schema, status: 'failed', error: '403: Resource not accessible by integration' },
  ]);
});

test('REST publication gives an older draft item ids and refuses invalid dependencies', async () => {
  const legacy = '20000000-0000-4000-8000-000000000002';
  await insertDraft(legacy, [task('Only')]);
  const callsBefore = posted.length;
  await executeDraft(legacy, 'user-1');
  assert.equal(posted.slice(callsBefore).some(route => route.includes('/dependencies/')), false, 'a plan without dependencies makes no link calls');
  const [row] = await rows(legacy);
  const [item] = JSON.parse((await database('task_drafts').where({ draft_id: legacy }).first()).plan_json);
  assert.match(item.id, /^item-/);
  assert.equal(row.plan_item_id, item.id);
  assert.equal(row.depends_on_issues, '[]');

  const cyclic = '20000000-0000-4000-8000-000000000003';
  await insertDraft(cyclic, [task('A', { id: 'a', dependsOn: ['b'] }), task('B', { id: 'b', dependsOn: ['a'] })]);
  const before = posted.length;
  await assert.rejects(executeDraft(cyclic, 'user-1'), /dependency cycle/);
  assert.equal(posted.length, before, 'no issue is created for an invalid plan');
});

test('REST publication keeps a failed prerequisite as unresolved on its dependant', async () => {
  const draftId = '20000000-0000-4000-8000-000000000005';
  await insertDraft(draftId, [
    task('Prerequisite', { id: 'a' }),
    task('Dependant', { id: 'b', dependsOn: ['a'] }),
    task('Independent', { id: 'c' }),
  ]);
  failingTitle = 'Prerequisite';
  try {
    const result = await executeDraft(draftId, 'user-1');
    assert.equal(result.success, true);
  } finally { failingTitle = undefined; }
  const [dependant, independent] = await rows(draftId);
  assert.equal(dependant.plan_item_id, 'b');
  // The dependant does not read as independent: its prerequisite is recorded as never published.
  assert.equal(dependant.depends_on_issues, '[{"unresolved":"a"}]');
  assert.equal(independent.depends_on_issues, '[]');
});


const finalize = createFinalizeHandler(database);
const revise = createReviseDraftHandler(database);
const planner = createPlannerRoutes({ db: database });
async function invoke(action: typeof finalize | typeof revise | typeof planner.updateDraft | typeof planner.updateExecutionSettings | typeof planner.resetDraftToSetup,
  draftId: string, userId = 'user-1', body: Record<string, unknown> = {}) {
  const result = { status: 200, body: {} as Record<string, unknown> };
  const res = {
    status(code: number) { result.status = code; return res; },
    json(value: Record<string, unknown>) { result.body = value; return res; },
  };
  await action({ body: { draftId, ...body }, params: { id: draftId }, user: { id: userId } } as never, res as never);
  return result;
}

function publicationCompleted(draftId: string) {
  const done = Promise.withResolvers<void>();
  completions.set(draftId, done.resolve);
  return done.promise.finally(() => completions.delete(draftId));
}

async function publishThroughRest(draftId: string) {
  const complete = publicationCompleted(draftId);
  const started = await invoke(finalize, draftId);
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal(started.body.status, 'executing');
  await complete;
  return database('task_drafts').where({ draft_id: draftId }).first();
}

const threeTasks = () => [
  task('REST first', { id: 'first', dependsOn: ['second'] }),
  task('REST second', { id: 'second', dependsOn: ['third'] }),
  task('REST third', { id: 'third' }),
];

test('REST complete publication is a no-op on repeat, and explicit revise detaches before republishing', async () => {
  const draftId = '20000000-0000-4000-8000-000000000006';
  await insertDraft(draftId, threeTasks(), 'review');
  const before = attemptedTitles.length;
  const published = await publishThroughRest(draftId);
  assert.equal(published.status, 'executed');
  const old = await rows(draftId);
  assert.equal(old.length, 3);
  assert.deepEqual(attemptedTitles.slice(before), threeTasks().map(item => item.title));
  const otherOwner = await invoke(finalize, draftId, 'not-owner');
  assert.equal(otherOwner.status, 403);
  const repeatedDone = publicationCompleted(draftId);
  const repeated = await invoke(finalize, draftId);
  if (repeated.status === 202) await repeatedDone;
  else completions.delete(draftId);
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.alreadyExecuted, true);
  assert.equal(repeated.body.issuesCreated, 0);
  assert.equal(repeated.body.status, 'executed');
  assert.equal(attemptedTitles.length, before + 3);
  assert.deepEqual(await rows(draftId), old);
  assert.equal((await database('task_drafts').where({ draft_id: draftId }).first()).plan_json, published.plan_json);

  const revised = await invoke(revise, draftId);
  assert.equal(revised.status, 200, JSON.stringify(revised.body));
  assert.equal(revised.body.issuesDetached, 3);
  const draft = await database('task_drafts').where({ draft_id: draftId }).first();
  assert.equal(draft.status, 'review');
  assert.ok(JSON.parse(draft.plan_json).every((item: { issue_number?: number; issue_url?: string }) => !item.issue_number && !item.issue_url));
  assert.equal('executionResults' in JSON.parse(draft.context_config), false);
  await publishThroughRest(draftId);
  assert.equal(attemptedTitles.length, before + 6);
  const newRows = await rows(draftId);
  assert.equal(newRows.length, 3);
  assert.ok(newRows.every(row => old.every(prior => prior.issue_number !== row.issue_number)));
});

test('REST partial publication retries only the definitely rejected task and preserves tracked issue identities', async () => {
  const draftId = '20000000-0000-4000-8000-000000000007';
  await insertDraft(draftId, threeTasks(), 'review');
  failingTitle = 'REST second';
  const before = attemptedTitles.length;
  try { await publishThroughRest(draftId); } finally { failingTitle = undefined; }
  const old = await database('plan_issues').where({ draft_id: draftId }).orderBy('id');
  assert.equal(old.length, 2);
  assert.deepEqual(old.map(row => row.plan_item_id), ['first', 'third']);
  assert.deepEqual(JSON.parse(old[0].depends_on_issues), [{ unresolved: 'second' }]);
  await database('plan_issues').where({ id: old[0].id }).update({ status: 'merged', pr_number: 77, followup_count: 2 });
  const partial = await database('task_drafts').where({ draft_id: draftId }).first();
  const priorConfig = JSON.parse(partial.context_config);
  // A stale REST id for the already linked third issue cannot select a different blocker.
  priorConfig.executionResults.find((issue: { number: number }) => issue.number === old[1].issue_number).id = old[0].issue_number * 1000;
  await database('task_drafts').where({ draft_id: draftId }).update({ context_config: JSON.stringify(priorConfig) });
  const lookupBefore = lookedUpIssueNumbers.length;
  const linksBefore = blockedBy.length;
  const result = await publishThroughRest(draftId);
  assert.deepEqual(attemptedTitles.slice(before), ['REST first', 'REST second', 'REST third', 'REST second']);
  const now = await database('plan_issues').where({ draft_id: draftId }).orderBy('id');
  assert.equal(now.length, 3);
  assert.equal(now[0].id, old[0].id);
  assert.equal(now[1].id, old[1].id);
  assert.equal(now[0].status, 'merged');
  assert.equal(now[0].pr_number, 77);
  assert.equal(now[0].followup_count, 2);
  const config = JSON.parse(result.context_config);
  assert.equal('executionFailures' in config, false);
  const plan = JSON.parse(result.plan_json);
  assert.deepEqual(plan.map((item: { issue_number: number }) => item.issue_number), [old[0].issue_number, now[2].issue_number, old[1].issue_number]);
  assert.deepEqual(config.executionResults.map((item: { number: number }) => item.number), plan.map((item: { issue_number: number }) => item.issue_number));
  assert.deepEqual(JSON.parse(now[0].depends_on_issues), [now[2].issue_number]);
  assert.deepEqual(lookedUpIssueNumbers.slice(lookupBefore), [old[1].issue_number]);
  assert.ok(blockedBy.slice(linksBefore).includes(`${now[2].issue_number}<-${old[1].issue_number}`));
  assert.ok(!blockedBy.slice(linksBefore).includes(`${now[2].issue_number}<-${old[0].issue_number}`));
});

test('REST lost issue response preserves uncertain evidence against delayed ordinary PUT and refuses a bare retry', async () => {
  const draftId = '20000000-0000-4000-8000-000000000008';
  const originalPlan = [task('Uncertain', { id: 'uncertain' })];
  await insertDraft(draftId, originalPlan, 'review');
  const before = attemptedTitles.length;
  const remoteBefore = nextIssue;
  lostResponseTitle = 'Uncertain';
  let stored;
  try { stored = await publishThroughRest(draftId); } finally { lostResponseTitle = undefined; }
  assert.deepEqual(attemptedTitles.slice(before), ['Uncertain']);
  assert.equal(nextIssue, remoteBefore + 1, 'fake GitHub created the issue before losing its response');
  assert.deepEqual(await rows(draftId), [], 'there is no local tracking row for the unknown outcome');
  const config = JSON.parse(stored.context_config);
  assert.deepEqual(config.executionResults, []);
  assert.equal(config.executionFailures[0].creationRejected, false);
  for (const edit of [
    { status: 'review', plan_json: originalPlan, context_config: {} },
    { status: 'review' },
    { plan_json: originalPlan },
    { context_config: {} },
    { context_config: { ...config, executionFailures: [{ ...config.executionFailures[0], creationRejected: true }] } },
  ]) {
    const stale = await invoke(planner.updateDraft, draftId, 'user-1', edit);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'PUBLICATION_BUSY');
    assert.deepEqual(await database('task_drafts').where({ draft_id: draftId }).first(), stored);
  }
  const result = await invoke(finalize, draftId);
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'PUBLICATION_UNCERTAIN');
  assert.match(String(result.body.error), /Check the existing GitHub issues and plan links before revising/);
  assert.equal(attemptedTitles.length, before + 1);
  assert.equal(nextIssue, remoteBefore + 1, 'no second remote creation occurred');
  // Only an explicit revise is a request to begin a different publication later.
  assert.equal((await invoke(revise, draftId)).status, 200);
  assert.equal((await database('task_drafts').where({ draft_id: draftId }).first()).status, 'review');
  assert.equal(attemptedTitles.length, before + 1, 'revision itself creates no issue');
  await publishThroughRest(draftId);
  assert.equal(nextIssue, remoteBefore + 2, 'deliberate new publication after revision can create another issue');
});

test('REST refuses legacy partial evidence rather than guessing which issue may already exist', async () => {
  const draftId = '20000000-0000-4000-8000-000000000009';
  await insertDraft(draftId, threeTasks(), 'review');
  failingTitle = 'REST second';
  try { await publishThroughRest(draftId); } finally { failingTitle = undefined; }
  const stored = await database('task_drafts').where({ draft_id: draftId }).first();
  const context = JSON.parse(stored.context_config);
  context.executionFailures = context.executionFailures.map(({ taskIndex, title, error }: { taskIndex: number; title: string; error: string }) => ({ taskIndex, title, error }));
  await database('task_drafts').where({ draft_id: draftId }).update({ context_config: JSON.stringify(context) });
  const before = attemptedTitles.length;
  const linked = await rows(draftId);
  const retried = await invoke(finalize, draftId);
  assert.equal(retried.status, 409);
  assert.equal(retried.body.code, 'PUBLICATION_UNCERTAIN');
  assert.deepEqual(await rows(draftId), linked);
  assert.equal(attemptedTitles.length, before);
});

test('REST blocks concurrent finalize and preserves settings saved during the in-flight job', async () => {
  const draftId = '20000000-0000-4000-8000-000000000010';
  await insertDraft(draftId, [task('Held', { id: 'held' })], 'review');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  holdCreate = async () => { entered.resolve(); await release.promise; };
  const done = publicationCompleted(draftId);
  const before = attemptedTitles.length;
  try {
    assert.equal((await invoke(finalize, draftId)).status, 202);
    await entered.promise;
    assert.equal((await invoke(finalize, draftId)).status, 409);
    assert.equal((await invoke(revise, draftId)).status, 400);
    const current = await database('task_drafts').where({ draft_id: draftId }).first();
    const edited = await invoke(planner.updateDraft, draftId, 'user-1', {
      status: 'review', plan_json: [task('Replacement', { id: 'replacement' })], context_config: {},
    });
    assert.equal(edited.status, 409);
    assert.equal(edited.body.code, 'PUBLICATION_BUSY');
    const unchanged = await database('task_drafts').where({ draft_id: draftId }).first();
    assert.equal(unchanged.status, current.status);
    assert.equal(unchanged.plan_json, current.plan_json);
    assert.equal(unchanged.context_config, current.context_config);
    const settings = await invoke(planner.updateExecutionSettings, draftId, 'user-1', { maxPlanCostUsd: 25, autoMerge: true });
    assert.equal(settings.status, 200);
  } finally { release.resolve(); holdCreate = undefined; await done; }
  assert.equal(attemptedTitles.length, before + 1);
  const completed = JSON.parse((await database('task_drafts').where({ draft_id: draftId }).first()).context_config);
  assert.equal(completed.maxPlanCostUsd, 25);
  assert.equal(completed.autoMerge, true);
  assert.equal('restPublicationAttempt' in completed, false);
});

test('REST refuses a previously created issue whose tracking insert failed, without creating it again', async () => {
  const draftId = '20000000-0000-4000-8000-000000000011';
  await insertDraft(draftId, [task('Untracked', { id: 'untracked' })], 'review');
  await database.raw("CREATE TRIGGER fixture_fail_tracking BEFORE INSERT ON plan_issues WHEN NEW.draft_id = '20000000-0000-4000-8000-000000000011' BEGIN SELECT RAISE(ABORT, 'fixture storage failure'); END");
  const before = attemptedTitles.length;
  let failed;
  try { failed = await publishThroughRest(draftId); }
  finally { await database.raw('DROP TRIGGER fixture_fail_tracking'); }
  assert.equal(failed.status, 'failed');
  const config = JSON.parse(failed.context_config);
  const known = JSON.parse(failed.plan_json)[0].issue_number;
  assert.equal(config.executionResults[0].number, known);
  assert.equal(config.executionFailures[0].creationRejected, false);
  assert.match(config.executionFailures[0].error, new RegExp(`GitHub issue #${known} was created`));
  assert.equal(terminalEvents.get(draftId)?.status, 'failed');
  assert.equal(terminalEvents.get(draftId)?.data?.failedCount, 1);
  assert.equal(terminalEvents.get(draftId)?.data?.createdCount, 0);
  assert.equal(attemptedTitles.length, before + 1);
  assert.deepEqual(await rows(draftId), []);
  const retried = await invoke(finalize, draftId);
  assert.equal(retried.status, 409);
  assert.equal(retried.body.code, 'PUBLICATION_UNCERTAIN');
  assert.equal(attemptedTitles.length, before + 1);
});

test('a stopped failed REST publication refuses a bare retry but deliberate revise fences the stopped attempt', async () => {
  const draftId = '20000000-0000-4000-8000-000000000012';
  await insertDraft(draftId, threeTasks(), 'review');
  const before = attemptedTitles.length;
  failProgressForDraft = draftId;
  let failed;
  try { failed = await publishThroughRest(draftId); }
  finally { failProgressForDraft = undefined; }
  assert.equal(failed.status, 'failed');
  const context = JSON.parse(failed.context_config);
  assert.ok(context.restPublicationAttempt);
  assert.equal(context.restPublicationStopped, context.restPublicationAttempt);
  assert.match(String(terminalEvents.get(draftId)?.data?.error), /fixture progress delivery stopped publication/);
  assert.equal(attemptedTitles.length, before + 1);
  assert.equal((await rows(draftId)).length, 1, 'the remote issue remains linked for inspection');
  const staleClaim = { alreadyExecuted: false as const, token: context.restPublicationAttempt,
    previousStatus: 'review', planJson: failed.plan_json, repository: 'acme/repo' };
  const retry = await invoke(finalize, draftId);
  assert.equal(retry.status, 409);
  assert.equal(retry.body.code, 'PUBLICATION_UNCERTAIN');
  const revised = await invoke(revise, draftId);
  assert.equal(revised.status, 200);
  assert.equal(revised.body.issuesDetached, 1);
  assert.deepEqual(await rows(draftId), []);
  const review = await database('task_drafts').where({ draft_id: draftId }).first();
  assert.equal(review.status, 'review');
  assert.equal('restPublicationAttempt' in JSON.parse(review.context_config), false);
  assert.equal('restPublicationStopped' in JSON.parse(review.context_config), false);
  await assert.rejects(executeDraft(draftId, 'user-1', undefined, staleClaim), /no longer owns this plan/);
  assert.equal(attemptedTitles.length, before + 1, 'the old publication cannot create another issue');
  assert.equal((await database('task_drafts').where({ draft_id: draftId }).first()).status, 'review');
});

test('a failed status alone cannot retire an unverified REST or MCP publication marker', async () => {
  const draftId = '20000000-0000-4000-8000-000000000013';
  await insertDraft(draftId, [task('Unverified', { id: 'unverified' })], 'failed');
  const before = attemptedTitles.length;
  for (const context of [
    { restPublicationAttempt: 'active-only' },
    { restPublicationStopped: 'orphaned-proof' },
    { restPublicationAttempt: 'active', restPublicationStopped: 'different' },
    { publication: { state: 'partial' } },
  ]) {
    await database('task_drafts').where({ draft_id: draftId }).update({ context_config: JSON.stringify(context) });
    assert.equal((await invoke(finalize, draftId)).status, 409);
    assert.equal((await invoke(revise, draftId)).status, 409);
    const stored = await database('task_drafts').where({ draft_id: draftId }).first();
    assert.equal(stored.status, 'failed');
    assert.deepEqual(JSON.parse(stored.context_config), context);
  }
  assert.equal(attemptedTitles.length, before);
});

test('ordinary PUT preserves published links and separately permits metadata and execution-settings updates', async () => {
  const draftId = '20000000-0000-4000-8000-000000000014';
  await insertDraft(draftId, [task('Published', { id: 'published' })], 'review');
  const published = await publishThroughRest(draftId);
  const linked = await rows(draftId);
  const changed = await invoke(planner.updateDraft, draftId, 'user-1', {
    status: 'review', plan_json: [task('Replacement', { id: 'replacement' })], context_config: {},
  });
  assert.equal(changed.status, 409);
  assert.deepEqual(await database('task_drafts').where({ draft_id: draftId }).first(), published);
  assert.equal((await invoke(planner.updateDraft, draftId, 'user-1', { name: 'New display title', initial_prompt: 'New prompt' })).status, 200);
  assert.equal((await invoke(planner.updateExecutionSettings, draftId, 'user-1', { autoMerge: true })).status, 200);
  const after = await database('task_drafts').where({ draft_id: draftId }).first();
  assert.equal(after.status, 'executed');
  assert.equal(after.plan_json, published.plan_json);
  assert.equal(after.name, 'New display title');
  assert.equal(JSON.parse(after.context_config).autoMerge, true);
  assert.deepEqual(JSON.parse(after.context_config).executionResults, JSON.parse(published.context_config).executionResults);
  assert.deepEqual(await rows(draftId), linked);
});

test('idle draft changes retain enum compatibility but cannot inject publication receipts or issue references', async () => {
  const draftId = '20000000-0000-4000-8000-000000000015';
  await insertDraft(draftId, [task('Fresh', { id: 'fresh' })], 'draft');
  const before = attemptedTitles.length;
  for (const key of ['executionResults', 'executionFailures', 'executedAt', 'restPublicationAttempt',
    'restPublicationStopped', 'publication', 'dependencyLinks', 'dependencyLinksReadback', 'deferredPublicationReceipt']) {
    const stored = await database('task_drafts').where({ draft_id: draftId }).first();
    const result = await invoke(planner.updateDraft, draftId, 'user-1', { context_config: { [key]: null } });
    assert.equal(result.status, 400);
    assert.equal(result.body.code, 'PUBLICATION_FIELDS_READ_ONLY');
    assert.deepEqual(await database('task_drafts').where({ draft_id: draftId }).first(), stored);
  }
  for (const reference of [{ issue_number: 1 }, { issue_url: 'https://github.com/acme/repo/issues/1' }]) {
    const result = await invoke(planner.updateDraft, draftId, 'user-1', { plan_json: [task('Fresh', { id: 'fresh', ...reference })] });
    assert.equal(result.status, 400);
    assert.equal(result.body.code, 'PUBLICATION_FIELDS_READ_ONLY');
  }
  const marker = { runId: 'fixture', step: 'publishing' };
  assert.equal((await invoke(planner.updateDraft, draftId, 'user-1', { context_config: { deferredGeneration: marker } })).status, 400);
  // Every valid requested status is accepted from a separately seeded idle draft.
  for (const [index, status] of ['draft', 'generating', 'refining', 'review', 'approved', 'executed', 'executing', 'pr_created', 'merged', 'failed'].entries()) {
    const freshId = `20000000-0000-4000-8000-${String(100 + index).padStart(12, '0')}`;
    await insertDraft(freshId, [task('Fresh', { id: 'fresh' })], 'draft');
    assert.equal((await invoke(planner.updateDraft, freshId, 'user-1', { status })).status, 200, status);
  }
  assert.equal((await invoke(planner.updateDraft, draftId, 'user-1', { status: 'review', context_config: { mode: 'import' } })).status, 200);
  await database('task_drafts').where({ draft_id: draftId }).update({ status: 'executing', context_config: JSON.stringify({ deferredGeneration: marker }) });
  assert.equal((await invoke(planner.updateDraft, draftId, 'user-1', { status: 'review', context_config: {} })).status, 409);
  assert.equal(attemptedTitles.length, before);
});

test('generic context updates preserve the legacy no-tombstone representation', async () => {
  const draftId = '20000000-0000-4000-8000-000000000034';
  await insertDraft(draftId, [task('Fresh', { id: 'fresh' })], 'review');
  const stored = () => database('task_drafts').where({ draft_id: draftId }).first();
  // Idle malformed legacy context may be repaired, but a metadata-only update does not rewrite it.
  const malformedLegacy = '{"legacy":';
  await database('task_drafts').where({ draft_id: draftId }).update({ context_config: malformedLegacy });
  const renamed = await invoke(planner.updateDraft, draftId, 'user-1', { name: 'Updated legacy draft' });
  assert.equal(renamed.status, 200);
  assert.equal((await stored()).context_config, malformedLegacy);
  // Match the pre-existing PUT contract exactly: it serialized the submitted value, even strings.
  for (const context_config of [' { "mode": "import" } ', '{not-json', null, ['legacy'], { mode: 'import' }]) {
    const result = await invoke(planner.updateDraft, draftId, 'user-1', { context_config });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal((await stored()).context_config, JSON.stringify(context_config));
    assert.equal(result.body.context_config, JSON.stringify(context_config));
  }
  const before = (await stored()).context_config;
  const forged = await invoke(planner.updateDraft, draftId, 'user-1', { context_config: JSON.stringify({ epicTrackingIssueRetired: [{ number: 90 }] }) });
  assert.equal(forged.status, 400);
  assert.equal(forged.body.code, 'PUBLICATION_FIELDS_READ_ONLY');
  assert.equal((await stored()).context_config, before);
});

test('generic context updates preserve retired Epic identities in serialized object submissions', async () => {
  const draftId = '20000000-0000-4000-8000-000000000035';
  const retired = [{ number: 90 }, { since: 12345, marker: 'retired-fixture' }];
  await insertDraft(draftId, [task('Fresh', { id: 'fresh' })], 'review');
  const original = JSON.stringify({ mode: 'import', epicTrackingIssueRetired: retired });
  await database('task_drafts').where({ draft_id: draftId }).update({ context_config: original });
  const stored = () => database('task_drafts').where({ draft_id: draftId }).first();
  assert.equal((await invoke(planner.updateDraft, draftId, 'user-1', { name: 'Revised draft' })).status, 200);
  assert.equal((await stored()).context_config, original);
  for (const input of [{ useEpic: false }, { mode: 'import', epicTrackingIssueRetired: retired }]) {
    const submitted = JSON.stringify(input);
    const result = await invoke(planner.updateDraft, draftId, 'user-1', { context_config: submitted });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const expected = { ...input, epicTrackingIssueRetired: retired };
    assert.deepEqual(JSON.parse((await stored()).context_config), expected, 'one JSON parse yields the merged object');
    assert.deepEqual(JSON.parse(String(result.body.context_config)), expected);
  }
  const object = await invoke(planner.updateDraft, draftId, 'user-1', { context_config: { mode: 'new' } });
  assert.equal(object.status, 200);
  assert.deepEqual(JSON.parse((await stored()).context_config), { mode: 'new', epicTrackingIssueRetired: retired });
});

test('generic context updates cannot forge or erase retired Epic identities through strings or objects', async () => {
  const draftId = '20000000-0000-4000-8000-000000000036';
  const retired = [{ number: 90 }, { since: 12345, marker: 'retired-fixture' }];
  await insertDraft(draftId, [task('Fresh', { id: 'fresh' })], 'review');
  const original = JSON.stringify({ mode: 'import', epicTrackingIssueRetired: retired });
  await database('task_drafts').where({ draft_id: draftId }).update({ context_config: original });
  for (const context_config of ['{not-json', 'null', '[]', JSON.stringify('not an object'), null, [],
    JSON.stringify({ epicTrackingIssueRetired: [] }), { epicTrackingIssueRetired: [{ number: 91 }] },
    JSON.stringify({ epicTrackingIssueRetired: null }), JSON.stringify({ pendingPublicationEpic: 'forged' })]) {
    const result = await invoke(planner.updateDraft, draftId, 'user-1', { context_config });
    assert.equal(result.status, 400, JSON.stringify(result.body));
    assert.equal(result.body.code, 'PUBLICATION_FIELDS_READ_ONLY');
    assert.equal((await database('task_drafts').where({ draft_id: draftId }).first()).context_config, original);
  }
  const unauthorized = await invoke(planner.updateDraft, draftId, 'other-user', { context_config: JSON.stringify({ mode: 'new' }) });
  assert.equal(unauthorized.status, 403);
  assert.equal((await database('task_drafts').where({ draft_id: draftId }).first()).context_config, original);
});

test('legacy issue rows or plan issue references fence ordinary edits even without a context receipt', async () => {
  const draftId = '20000000-0000-4000-8000-000000000016';
  await insertDraft(draftId, [task('Legacy', { id: 'legacy' })], 'review');
  await database('plan_issues').insert({ draft_id: draftId, repository: 'acme/repo', issue_number: 17 });
  const result = await invoke(planner.updateDraft, draftId, 'user-1', { plan_json: [task('Replacement', { id: 'replacement' })] });
  assert.equal(result.status, 409);
  await database('plan_issues').where({ draft_id: draftId }).delete();
  await database('task_drafts').where({ draft_id: draftId }).update({ plan_json: JSON.stringify([task('Legacy', { id: 'legacy', issue_number: 17 })]) });
  assert.equal((await invoke(planner.updateDraft, draftId, 'user-1', { context_config: {} })).status, 409);
});

test('an isolated legacy publication receipt with no local rows still prevents another bare publication', async () => {
  const draftId = '20000000-0000-4000-8000-000000000017';
  await insertDraft(draftId, [task('Receipt', { id: 'receipt' })], 'review');
  await database('task_drafts').where({ draft_id: draftId }).update({ context_config: JSON.stringify({ dependencyLinks: { links: [] } }) });
  const before = attemptedTitles.length;
  assert.equal((await invoke(planner.updateDraft, draftId, 'user-1', { context_config: {} })).status, 409);
  assert.equal((await invoke(finalize, draftId)).status, 409);
  assert.equal(attemptedTitles.length, before);
});

test('legacy executing state protects an interrupted publication even before durable markers existed', async () => {
  const draftId = '20000000-0000-4000-8000-000000000018';
  await insertDraft(draftId, [task('Legacy interrupted', { id: 'legacy' })], 'executing');
  const before = attemptedTitles.length;
  const stored = await database('task_drafts').where({ draft_id: draftId }).first();
  const stale = await invoke(planner.updateDraft, draftId, 'user-1', { status: 'review', context_config: {}, plan_json: [task('Replacement', { id: 'replacement' })] });
  assert.equal(stale.status, 409);
  assert.deepEqual(await database('task_drafts').where({ draft_id: draftId }).first(), stored);
  assert.equal((await invoke(planner.updateDraft, draftId, 'user-1', { name: 'Updated display name' })).status, 200);
  assert.equal((await invoke(finalize, draftId)).status, 409);
  assert.equal(attemptedTitles.length, before);
});


test('Back to Setup cannot erase a stopped deferred publication or allow another issue creation', async () => {
  const draftId = '20000000-0000-4000-8000-000000000019';
  await insertDraft(draftId, [task('Remote outcome unknown', { id: 'uncertain' })], 'review');
  const before = attemptedTitles.length;
  const marker = { runId: 'stopped-fixture', step: 'stopped', failedStep: 'publish', publicationStopped: true,
    reason: 'GitHub may have created issues before the response was lost' };
  await database('task_drafts').where({ draft_id: draftId }).update({ context_config: JSON.stringify({
    onPrerequisitesLanded: 'generate_and_start', deferredGeneration: marker, maxPlanCostUsd: 20,
  }) });
  const stored = await database('task_drafts').where({ draft_id: draftId }).first();
  assert.deepEqual(await rows(draftId), [], 'only the stopped marker records the uncertain publication');
  assert.equal((await invoke(planner.resetDraftToSetup, draftId, 'not-owner')).status, 403);
  const refused = await invoke(planner.resetDraftToSetup, draftId);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'PUBLICATION_BUSY');
  assert.deepEqual(await database('task_drafts').where({ draft_id: draftId }).first(), stored);
  assert.equal((await invoke(planner.updateDraft, draftId, 'user-1', { status: 'review', plan_json: [task('Replacement', { id: 'replacement' })], context_config: {} })).status, 409);
  assert.equal((await invoke(finalize, draftId)).status, 409);
  assert.equal(attemptedTitles.length, before, 'no repeat GitHub issue POST');
});

test('Back to Setup retains the ordinary unpublished reset and ownership/status checks', async () => {
  const draftId = '20000000-0000-4000-8000-000000000020';
  await insertDraft(draftId, [task('Editable', { id: 'editable' })], 'review');
  await database('task_drafts').where({ draft_id: draftId }).update({ context_config: '{"baseBranch":"main"}', chat_history: '[{"role":"user","content":"Fixture"}]' });
  assert.equal((await invoke(planner.resetDraftToSetup, draftId, 'not-owner')).status, 403);
  const reset = await invoke(planner.resetDraftToSetup, draftId);
  assert.equal(reset.status, 200);
  assert.equal(reset.body.status, 'draft');
  const stored = await database('task_drafts').where({ draft_id: draftId }).first();
  assert.equal(stored.status, 'draft');
  assert.equal(stored.plan_json, null);
  assert.equal(stored.chat_history, null);
  assert.deepEqual(JSON.parse(stored.context_config), { baseBranch: 'main' });
  assert.equal((await invoke(planner.resetDraftToSetup, draftId)).status, 400);
});


function preparedGenerationFixture(onSetup: () => Promise<void> = async () => {}) {
  let runs = 0;
  let setups = 0;
  const verified: string[] = [];
  const handler = createGenerateHandler(database, {
    hasRunningContainer: async () => false,
    resolveMetadataToken: async () => 'fixture-token',
    verifyRepositoryAccess: async repository => { verified.push(repository); },
    setupRepository: async () => {
      setups++;
      await onSetup();
      return { repository: 'acme/repo', authToken: 'fixture-installation-token', worktreePath: '/tmp/fixture-no-actual-worktree' };
    },
    runGeneration: async () => { runs++; },
  });
  return { handler, runs: () => runs, setups: () => setups, verified };
}

test('Generate cannot replace the sole stopped deferred publication evidence', async () => {
  const draftId = '20000000-0000-4000-8000-000000000021';
  await insertDraft(draftId, [task('Unknown remote outcome', { id: 'unknown' })], 'review');
  await database('task_drafts').where({ draft_id: draftId }).update({ initial_prompt: 'Fixture brief', context_config: JSON.stringify({
    onPrerequisitesLanded: 'generate_and_start', deferredGeneration: { runId: 'stopped-fixture', step: 'stopped', failedStep: 'publish',
      publicationStopped: true, reason: 'GitHub response lost before local receipt' },
  }) });
  const before = attemptedTitles.length;
  const row = await database('task_drafts').where({ draft_id: draftId }).first();
  const fixture = preparedGenerationFixture();
  const refused = await invoke(fixture.handler, draftId, 'user-1', { baseBranch: 'main' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'PUBLICATION_BUSY');
  assert.equal(fixture.setups(), 0, 'unresolved evidence is checked before worktree preparation');
  assert.equal(fixture.runs(), 0);
  assert.deepEqual(await database('task_drafts').where({ draft_id: draftId }).first(), row);
  assert.equal((await invoke(finalize, draftId)).status, 409);
  assert.equal(attemptedTitles.length, before);
});

test('Generate preparing from a stale Review snapshot cannot overwrite a concurrent lost-response publication', async () => {
  const draftId = '20000000-0000-4000-8000-000000000022';
  const title = 'Concurrent lost response';
  await insertDraft(draftId, [task(title, { id: 'concurrent' })], 'review');
  await database('task_drafts').where({ draft_id: draftId }).update({ initial_prompt: 'Fixture brief', context_config: '{"baseBranch":"main"}' });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fixture = preparedGenerationFixture(async () => { entered.resolve(); await release.promise; });
  const pending = invoke(fixture.handler, draftId, 'user-1', { baseBranch: 'next' });
  const before = attemptedTitles.length;
  const remoteBefore = nextIssue;
  let uncertain;
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('Generation must wait in setup'))]);
    lostResponseTitle = title;
    try { uncertain = await publishThroughRest(draftId); } finally { lostResponseTitle = undefined; }
    assert.equal(nextIssue, remoteBefore + 1, 'fake GitHub created the first issue before losing the response');
    assert.equal(JSON.parse(uncertain.context_config).executionFailures[0].creationRejected, false);
    assert.deepEqual(await rows(draftId), []);
  } finally { release.resolve(); }
  const refused = await pending;
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'PUBLICATION_BUSY');
  assert.deepEqual(await database('task_drafts').where({ draft_id: draftId }).first(), uncertain);
  assert.equal(fixture.runs(), 0);
  assert.equal((await invoke(finalize, draftId)).status, 409);
  assert.equal(attemptedTitles.length, before + 1);
  assert.equal(nextIssue, remoteBefore + 1, 'no second remote issue');
});

test('Generate merges fresh unrelated execution settings without losing its own request', async () => {
  const draftId = '20000000-0000-4000-8000-000000000023';
  await insertDraft(draftId, [task('Editable', { id: 'editable' })], 'review');
  await database('task_drafts').where({ draft_id: draftId }).update({ initial_prompt: 'Fixture brief', context_config: '{"baseBranch":"main"}' });
  const fixture = preparedGenerationFixture(async () => {
    assert.equal((await invoke(planner.updateExecutionSettings, draftId, 'user-1', { maxPlanCostUsd: 25, autoMerge: true })).status, 200);
  });
  const accepted = await invoke(fixture.handler, draftId, 'user-1', { baseBranch: 'next' });
  assert.equal(accepted.status, 202);
  assert.equal(fixture.runs(), 1);
  const row = await database('task_drafts').where({ draft_id: draftId }).first();
  assert.equal(row.status, 'generating');
  const config = JSON.parse(row.context_config);
  assert.equal(config.baseBranch, 'next');
  assert.equal(config.maxPlanCostUsd, 25);
  assert.equal(config.autoMerge, true);
});

test('Generate does not extend its previously verified repository scope during preparation', async () => {
  const draftId = '20000000-0000-4000-8000-000000000024';
  await insertDraft(draftId, [task('Editable', { id: 'editable' })], 'review');
  const fixture = preparedGenerationFixture(async () => {
    assert.equal((await invoke(planner.updateDraft, draftId, 'user-1', { context_config: { contextRepositories: [{ repository: 'acme/new-context' }] } })).status, 200);
  });
  const refused = await invoke(fixture.handler, draftId, 'user-1', { baseBranch: 'next' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'PLAN_GENERATION_CONFIGURATION_CHANGED');
  assert.deepEqual(fixture.verified, ['acme/repo']);
  assert.equal(fixture.runs(), 0);
  const row = await database('task_drafts').where({ draft_id: draftId }).first();
  assert.equal(row.status, 'review');
  assert.deepEqual(JSON.parse(row.context_config), { contextRepositories: [{ repository: 'acme/new-context' }] });
});


const previewInput = { prompt: 'Ordinary fixture', baseBranch: 'main', generationModel: 'codex:fixture', excludedFiles: ['generated.json'], granularity: 'balanced', contextLevel: 50, compress: false };
async function previewRouteFixture(onClone: () => Promise<void> = async () => {}, onPreview: () => Promise<void> = async () => {}) {
  await database('system_configs').insert({ key: 'settings', value: JSON.stringify({ planner_context_model: 'codex:fixture', planner_generation_model: 'codex:fixture' }) }).onConflict('key').merge();
  let runs = 0;
  let clones = 0;
  const handler = createPreviewContextHandler({
    db: database, verifyOwnership: (id, user, fields) => verifyDraftOwnership(database, id, user, fields), validateInput: validatePreviewInput,
    resolveMetadataToken: async () => 'fixture-token', verifyRepositoryAccess: async () => {}, resolveRepoAuthToken: async () => 'fixture-token',
    cloneRepository: async () => { clones++; await onClone(); return '/tmp/uncreated-preview-fixture'; },
    generatePreview: async () => { runs++; await onPreview(); return { stats: { totalTokens: 10, fileCount: 1 } } as never; },
  });
  return { handler, runs: () => runs, clones: () => clones };
}

/** A background preview releases its process-local preparation only after its result/failure handler completes. */
async function previewIdle(draftId: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (claimDraftPreparation(draftId, 'context-preview')) { releaseDraftPreparation(draftId, 'context-preview'); return; }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Preview did not settle');
}

test('Preview cannot erase the sole stopped deferred publication evidence', async () => {
  const draftId = '20000000-0000-4000-8000-000000000025';
  await insertDraft(draftId, [task('Unknown remote outcome', { id: 'unknown' })], 'review');
  await database('task_drafts').where({ draft_id: draftId }).update({ initial_prompt: 'Fixture brief', context_config: JSON.stringify({
    onPrerequisitesLanded: 'generate_and_start', deferredGeneration: { runId: 'stopped-fixture', step: 'stopped', failedStep: 'publish',
      publicationStopped: true, reason: 'GitHub response lost before local receipt' },
  }) });
  const row = await database('task_drafts').where({ draft_id: draftId }).first();
  const before = attemptedTitles.length;
  const fixture = await previewRouteFixture();
  const refused = await invoke(fixture.handler, draftId, 'user-1', previewInput);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'PUBLICATION_BUSY');
  assert.equal(fixture.clones(), 0);
  assert.equal(fixture.runs(), 0);
  assert.deepEqual(await database('task_drafts').where({ draft_id: draftId }).first(), row);
  assert.equal((await invoke(finalize, draftId)).status, 409);
  assert.equal(attemptedTitles.length, before);
});

test('Preview preparing from an older Review snapshot cannot discard a concurrent uncertain publication', async () => {
  const draftId = '20000000-0000-4000-8000-000000000026';
  const title = 'Preview preparation concurrent lost response';
  await insertDraft(draftId, [task(title, { id: 'concurrent' })], 'review');
  await database('task_drafts').where({ draft_id: draftId }).update({ initial_prompt: 'Fixture brief', context_config: '{"baseBranch":"main"}' });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fixture = await previewRouteFixture(async () => { entered.resolve(); await release.promise; });
  const pending = invoke(fixture.handler, draftId, 'user-1', previewInput);
  const before = attemptedTitles.length;
  const remoteBefore = nextIssue;
  let uncertain;
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('Preview must wait in clone'))]);
    lostResponseTitle = title;
    try { uncertain = await publishThroughRest(draftId); } finally { lostResponseTitle = undefined; }
    assert.equal(nextIssue, remoteBefore + 1);
    assert.equal(JSON.parse(uncertain.context_config).executionFailures[0].creationRejected, false);
  } finally { release.resolve(); }
  const refused = await pending;
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'PUBLICATION_BUSY');
  assert.equal(fixture.runs(), 0);
  assert.deepEqual(await database('task_drafts').where({ draft_id: draftId }).first(), uncertain);
  assert.equal((await invoke(planner.updateDraft, draftId, 'user-1', { status: 'review', plan_json: [task(title, { id: 'concurrent' })] })).status, 409);
  assert.equal((await invoke(finalize, draftId)).status, 409);
  assert.equal(attemptedTitles.length, before + 1);
});

const corePreviewOptions = (draftId: string) => ({ draftId, userId: 'user-1', prompt: 'Fixture context request', baseBranch: 'main',
  granularity: 'balanced' as const, worktreePath: '/tmp/uncreated-preview-fixture', previewRequestId: 'fixture-preview-result' });

test('actual core Preview late successful result cannot replace concurrent lost-response evidence or settings', async () => {
  const draftId = '20000000-0000-4000-8000-000000000027';
  const title = 'Preview result concurrent lost response';
  await insertDraft(draftId, [task(title, { id: 'concurrent' })], 'review');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  regeneratePreview = async () => { entered.resolve(); await release.promise; return fixturePreviewData; };
  const pending = generateContextPreview(corePreviewOptions(draftId));
  // Attach before releasing the held preview; its rejection is expected.
  const outcome = pending.then(value => ({ value }), error => ({ error }));
  const remoteBefore = nextIssue;
  let uncertain;
  try {
    await Promise.race([entered.promise, outcome.then(() => assert.fail('Core preview must wait at synthetic regeneration'))]);
    assert.equal((await invoke(planner.updateExecutionSettings, draftId, 'user-1', { maxPlanCostUsd: 25, autoMerge: true })).status, 200);
    lostResponseTitle = title;
    try { uncertain = await publishThroughRest(draftId); } finally { lostResponseTitle = undefined; }
    assert.equal(nextIssue, remoteBefore + 1);
  } finally { release.resolve(); regeneratePreview = async () => fixturePreviewData; }
  const rejected = await outcome;
  assert.ok('error' in rejected);
  assert.equal(rejected.error.code, 'PUBLICATION_BUSY');
  assert.deepEqual(await database('task_drafts').where({ draft_id: draftId }).first(), uncertain);
  assert.equal(JSON.parse(uncertain.context_config).maxPlanCostUsd, 25);
  assert.equal((await invoke(finalize, draftId)).status, 409);
  assert.equal(nextIssue, remoteBefore + 1);
});

test('Preview late failure after concurrent publication does not overwrite its evidence or re-open the draft', async () => {
  const draftId = '20000000-0000-4000-8000-000000000028';
  const title = 'Preview failure concurrent lost response';
  await insertDraft(draftId, [task(title, { id: 'concurrent' })], 'review');
  const release = Promise.withResolvers<void>();
  const fixture = await previewRouteFixture(async () => {}, async () => { await release.promise; throw new Error('Fixture preview failed late'); });
  assert.equal((await invoke(fixture.handler, draftId, 'user-1', previewInput)).status, 202);
  const remoteBefore = nextIssue;
  let uncertain;
  try {
    assert.equal((await invoke(planner.updateExecutionSettings, draftId, 'user-1', { maxPlanCostUsd: 25 })).status, 200);
    lostResponseTitle = title;
    try { uncertain = await publishThroughRest(draftId); } finally { lostResponseTitle = undefined; }
    assert.equal(nextIssue, remoteBefore + 1);
  } finally { release.resolve(); await previewIdle(draftId); }
  assert.deepEqual(await database('task_drafts').where({ draft_id: draftId }).first(), uncertain);
  assert.equal(JSON.parse(uncertain.context_config).maxPlanCostUsd, 25);
  assert.equal((await invoke(finalize, draftId)).status, 409);
  assert.equal(nextIssue, remoteBefore + 1);
});

test('unpublished Preview configuration and actual result retain unrelated settings and reuse the expected cache', async () => {
  const draftId = '20000000-0000-4000-8000-000000000029';
  await insertDraft(draftId, [task('Editable', { id: 'editable' })], 'review');
  const fixture = await previewRouteFixture(async () => {
    assert.equal((await invoke(planner.updateExecutionSettings, draftId, 'user-1', { maxPlanCostUsd: 25, autoMerge: true })).status, 200);
  });
  assert.equal((await invoke(fixture.handler, draftId, 'user-1', previewInput)).status, 202);
  await previewIdle(draftId);
  const prepared = JSON.parse((await database('task_drafts').where({ draft_id: draftId }).first()).context_config);
  assert.equal(prepared.maxPlanCostUsd, 25);
  assert.equal(prepared.generationModel, 'codex:fixture');
  let regenerations = 0;
  regeneratePreview = async () => { regenerations++; return fixturePreviewData; };
  try {
    const first = await generateContextPreview(corePreviewOptions(draftId));
    assert.equal(first.success, true);
    const saved = JSON.parse((await database('task_drafts').where({ draft_id: draftId }).first()).context_config);
    assert.equal(saved.maxPlanCostUsd, 25);
    assert.equal(saved.autoMerge, true);
    assert.equal(saved.generationModel, 'codex:fixture');
    assert.equal(saved.lastPreviewRequestId, 'fixture-preview-result');
    assert.ok(saved.contextCache.contentHash);
    const second = await generateContextPreview({ ...corePreviewOptions(draftId), previewRequestId: 'fixture-preview-repeat' });
    assert.equal(second.success, true);
    assert.equal(regenerations, 1, 'cached preview is reused');
  } finally { regeneratePreview = async () => fixturePreviewData; }
});

test('unpublished Preview failure stores its request error without erasing fresh unrelated settings', async () => {
  const draftId = '20000000-0000-4000-8000-000000000030';
  await insertDraft(draftId, [task('Editable', { id: 'editable' })], 'review');
  const fixture = await previewRouteFixture(async () => {}, async () => {
    assert.equal((await invoke(planner.updateExecutionSettings, draftId, 'user-1', { maxPlanCostUsd: 31 })).status, 200);
    throw new Error('Fixture preview failed');
  });
  const accepted = await invoke(fixture.handler, draftId, 'user-1', previewInput);
  assert.equal(accepted.status, 202);
  await previewIdle(draftId);
  const config = JSON.parse((await database('task_drafts').where({ draft_id: draftId }).first()).context_config);
  assert.equal(config.lastPreviewRequestId, accepted.body.previewRequestId);
  assert.equal(config.lastPreviewError, 'Fixture preview failed');
  assert.equal(config.maxPlanCostUsd, 31);
});

test('publication creates a tracking issue only for Epic batches', async () => {
  await database('system_configs').insert({ key: 'epic_tracking_issue_enabled', value: 'true' });
  for (const useEpic of [false, true]) {
    const draftId = useEpic ? 'epic-batch' : 'plain-batch';
    await insertDraft(draftId, [task('First'), task('Second')]);
    await database('task_drafts').where({ draft_id: draftId }).update({ context_config: JSON.stringify({ useEpic }) });
    const before = nextIssue;
    await executeDraft(draftId, 'user-1');
    assert.equal(nextIssue - before, useEpic ? 3 : 2);
  }
});

test('REST commits publication completion with the Epic hierarchy already processed', async () => {
  await database('system_configs').insert({ key: 'epic_tracking_issue_enabled', value: 'true' }).onConflict('key').merge();
  for (const prelinked of [false, true]) {
    const draftId = prelinked ? 'rest-existing-epic' : 'rest-new-epic';
    await insertDraft(draftId, [task('First'), task('Second')]);
    await database('task_drafts').where({ draft_id: draftId }).update({
      context_config: JSON.stringify({ useEpic: true, ...(prelinked && { epicTrackingIssue: 90 }) }),
    });
    await database.raw(`CREATE TRIGGER require_epic_before_completion BEFORE UPDATE OF status ON task_drafts
      WHEN NEW.status = 'executed' AND json_array_length(NEW.context_config, '$.epicTrackingIssueSubIssues') IS NOT 2
      BEGIN SELECT RAISE(ABORT, 'Missing Epic attachments at completion'); END`);
    try {
      assert.equal((await executeDraft(draftId, 'user-1')).success, true);
    } finally {
      await database.raw('DROP TRIGGER require_epic_before_completion');
    }
  }
});

test('REST retries incomplete Epic setup using the published issues', async () => {
  for (const creationFailure of [false, true]) {
    const draftId = `rest-retry-epic-${creationFailure}`;
    await database('system_configs').insert({ key: 'epic_tracking_issue_enabled', value: 'true' }).onConflict('key').merge();
    await insertDraft(draftId, [task('First'), task('Second')]);
    const draft = () => database('task_drafts').where({ draft_id: draftId });
    await draft().update({ context_config: JSON.stringify({ useEpic: true, ...(!creationFailure && { epicTrackingIssue: 90 }) }) });
    const children = [nextIssue + 1, nextIssue + 2];
    if (creationFailure) failingTitle = 'Plan';
    else refusedChild = children[1];
    try {
      const result = await executeDraft(draftId, 'user-1');
      assert.equal(result.success, false);
      assert.equal(result.pendingEpicSetup, true);
      const stored = await draft().first();
      assert.equal(stored.status, 'failed');
      const config = JSON.parse(stored.context_config);
      assert.equal(config.pendingEpicSetup, true);
      if (!creationFailure) assert.deepEqual(config.epicTrackingIssueSubIssues, children.slice(0, 1));
    } finally {
      refusedChild = undefined;
      failingTitle = undefined;
    }
    const result = await executeDraft(draftId, 'user-1');
    assert.equal(result.success, true);
    assert.deepEqual(result.results?.map(issue => issue.number), children);
    assert.equal(nextIssue, children[1] + Number(creationFailure));
    const stored = await draft().first();
    assert.equal(stored.status, 'executed');
    assert.deepEqual(JSON.parse(stored.context_config).epicTrackingIssueSubIssues, children);
  }
});


test('REST/deferred publication keeps cross-repo prerequisites local without caller authorization', async () => {
  const { parseStoredExternalIssueRefs } = await import('@propr/shared');
  const draftId = 'rest-external-denied';
  await insertDraft(draftId, [task('External', { id: 'external', blockedByIssues: ['other/fixture#12'] })]);
  const result = await executeDraft(draftId, 'user-1');
  assert.equal(result.success, true);
  const saved = await database('task_drafts').where({ draft_id: draftId }).first();
  const row = await database('plan_issues').where({ draft_id: draftId }).first();
  assert.equal(JSON.parse(saved.context_config).dependencyLinks.links[0].status, 'failed');
  assert.deepEqual(parseStoredExternalIssueRefs(row.depends_on_issues), [{ repository: 'other/fixture', number: 12 }]);
  assert.equal(lookedUpIssueNumbers.includes(12), false, 'installation was not used for a foreign lookup');
});
