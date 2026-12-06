import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import knex from 'knex';
import { fileURLToPath } from 'node:url';

/**
 * The epic review context: the pure mapping from plan rows (all three
 * execution modes, plans without a queue, skips, unscored pull requests and
 * ambiguous drafts), and the database-backed loader, which never calls GitHub.
 */
const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
const debugLogs: Array<{ fields: Record<string, unknown>; message: string }> = [];
const log = {
  info() {}, warn() {}, error() {},
  debug(fields: Record<string, unknown>, message: string) { debugLogs.push({ fields, message }); },
  withCorrelation: () => log,
};
await mock.module('../src/db/connection.js', { namedExports: { db: database, closeConnection: async () => {} } });
await mock.module('../src/utils/logger.js', { defaultExport: log });
const unexpectedGitHubCall = async () => {
  throw new Error('Unexpected GitHub call');
};
await mock.module('../src/auth/githubAuth.js', { namedExports: {
  getAuthenticatedOctokit: unexpectedGitHubCall, getGitHubInstallationToken: unexpectedGitHubCall,
} });
const { buildEpicReviewContext, selectEpicReviewDraft, resolveEpicReviewContext, readEpicPlanCompletion, epicReviewIssueProgress } = await import('../src/services/epicReviewContext.js');
type Input = Parameters<typeof buildEpicReviewContext>[0];

// The loader's queries run against the real schema, built from every migration.
await database.migrate.latest({ directory: fileURLToPath(new URL('../src/db/migrations/', import.meta.url)) });
after(async () => database.destroy());

beforeEach(async () => {
  for (const table of ['review_scores', 'epic_execution_queue_issues', 'epic_execution_queues', 'plan_issues', 'task_drafts']) await database(table).delete();
  debugLogs.length = 0;
});

const EPIC = '100-epic-review-plan-abc';
const pullRequest = { number: 900, headBranch: EPIC, headSha: 'head-2' };
const draft = {
  draft_id: 'draft-1', name: 'Review plan', context_config: JSON.stringify({ epicLabel: `base-${EPIC}` }),
  plan_json: JSON.stringify([
    { id: 'a', title: 'First task', body: 'Add the parser.', issue_number: 100 },
    { id: 'b', title: 'Second task', issue_number: 101 },
    { id: 'c', title: 'Third task', issue_number: 102 },
  ]),
};
const row = (issue_number: number, status: string, pr_number: number | null, depends: number[] = [], plan_item_id: string | null = null) =>
  ({ issue_number, status, pr_number, plan_item_id, depends_on_issues: JSON.stringify(depends) });
const score = (score: number, overrides: Record<string, unknown> = {}) =>
  ({ score, goal: 8, goal_reached: score >= 8 ? 1 : 0, blocker_count: 0, source: 'ultrafix' as const, ...overrides });
const input = (overrides: Partial<Input> = {}): Input => ({
  repository: 'acme/repo', pullRequest, draft,
  planIssues: [row(100, 'merged', 200, [], 'a'), row(101, 'under_review', 201, [100], 'b'), row(102, 'pending', null, [101], 'c')],
  queue: null, latestReviews: new Map([[200, score(9)], [201, score(6, { blocker_count: 2, source: 'review', goal: null, goal_reached: null })]]),
  previousReviewHeadSha: 'head-1', ...overrides,
});

test('a sequential epic maps every plan issue with its progress, pull request, dependencies and latest review', () => {
  const context = buildEpicReviewContext(input({ queue: { items: [
    { issueNumber: 100, state: 'done' }, { issueNumber: 101, state: 'dispatched' }, { issueNumber: 102, state: 'pending' },
  ] } }));
  assert.deepEqual(context, {
    repository: 'acme/repo', prNumber: 900, epicBranch: EPIC, headSha: 'head-2',
    plan: { draftId: 'draft-1', name: 'Review plan' },
    issues: [
      { issueNumber: 100, title: 'First task', body: 'Add the parser.', dependsOn: [], prNumber: 200, progress: 'merged',
        review: { score: 9, goal: 8, goalReached: true, blockerCount: 0, source: 'ultrafix' } },
      { issueNumber: 101, title: 'Second task', body: '', dependsOn: [100], prNumber: 201, progress: 'in_progress',
        review: { score: 6, goal: null, goalReached: null, blockerCount: 2, source: 'review' } },
      { issueNumber: 102, title: 'Third task', body: '', dependsOn: [101], prNumber: null, progress: 'pending', review: null },
    ],
    complete: false, previousReviewHeadSha: 'head-1', previousReviewMergedIssues: null,
  });
});

test('a parallel epic resolves each issue independently and is complete once all are merged', () => {
  const planIssues = [row(100, 'merged', 200), row(101, 'merged', 201), row(102, 'merged', 202)];
  const context = buildEpicReviewContext(input({ planIssues, queue: { items: [100, 101, 102].map(issueNumber => ({ issueNumber, state: 'done' as const })) } }));
  assert.deepEqual(context.issues.map(issue => [issue.issueNumber, issue.prNumber, issue.progress, issue.dependsOn]),
    [[100, 200, 'merged', []], [101, 201, 'merged', []], [102, 202, 'merged', []]]);
  assert.equal(context.issues[2].review, null, 'a pull request never scored has no review result');
  assert.equal(context.complete, true);
});

test('a graph epic keeps each issue\'s dependencies and reports processing issues as in progress', () => {
  const planIssues = [row(100, 'merged', 200), row(101, 'processing', null, [100]), row(102, 'in_refinement', 202, [100]),
    row(103, 'pending', null, [101, 102])];
  const context = buildEpicReviewContext(input({ planIssues, queue: { items: [
    { issueNumber: 100, state: 'done' }, { issueNumber: 101, state: 'dispatched' }, { issueNumber: 102, state: 'dispatched' },
    { issueNumber: 103, state: 'pending' },
  ] } }));
  assert.deepEqual(context.issues.map(issue => [issue.issueNumber, issue.prNumber, issue.progress, issue.dependsOn]),
    [[100, 200, 'merged', []], [101, null, 'in_progress', [100]], [102, 202, 'in_progress', [100]], [103, null, 'pending', [101, 102]]]);
  assert.equal(context.issues[3].title, '#103', 'an issue the plan has no title for falls back to its number');
  assert.equal(context.complete, false);
});

test('a plan executed without a queue resolves from plan_issues alone', () => {
  const context = buildEpicReviewContext(input({ queue: null }));
  assert.deepEqual(context.issues.map(issue => issue.progress), ['merged', 'in_progress', 'pending']);
  assert.equal(context.complete, false);
});

test('a skipped queue issue counts as settled, so the epic is complete', () => {
  const planIssues = [row(100, 'merged', 200), row(101, 'closed', 201), row(102, 'pending', null)];
  const items = [{ issueNumber: 100, state: 'done' as const }, { issueNumber: 101, state: 'skipped' as const },
    { issueNumber: 102, state: 'skipped' as const }];
  const context = buildEpicReviewContext(input({ planIssues, queue: { items } }));
  assert.deepEqual(context.issues.map(issue => issue.progress), ['merged', 'skipped', 'skipped']);
  assert.equal(context.complete, true);
  const unskipped = buildEpicReviewContext(input({ planIssues, queue: { items: items.slice(0, 2) } }));
  assert.equal(unskipped.complete, false, 'a pending issue keeps the epic incomplete');
});

test('the draft is chosen by the epic label when several plans hold the first issue, and ambiguity resolves to none', () => {
  const other = { draft_id: 'draft-0', context_config: JSON.stringify({ epicLabel: 'base-100-epic-old-plan-xyz' }) };
  const unlabelled = { draft_id: 'draft-2', context_config: '{}' };
  assert.equal(selectEpicReviewDraft(EPIC, [other, draft]).draft?.draft_id, 'draft-1');
  assert.equal(selectEpicReviewDraft(EPIC, [unlabelled, draft]).draft?.draft_id, 'draft-1');
  assert.equal(selectEpicReviewDraft(EPIC, [unlabelled]).draft?.draft_id, 'draft-2', 'a single plan without a label is used');
  assert.equal(selectEpicReviewDraft(EPIC, [other]).draft, null, 'a plan of another epic branch is not this epic\'s');
  const ambiguous = selectEpicReviewDraft(EPIC, [unlabelled, { draft_id: 'draft-3', context_config: null }]);
  assert.equal(ambiguous.draft, null);
  assert.match((ambiguous as { reason: string }).reason, /several plans/);
  assert.equal(selectEpicReviewDraft(EPIC, []).draft, null);
});

const scoreRow = (pr_number: number, score: number, created_at: string, overrides: Record<string, unknown> = {}) => ({
  repository_id: 'acme/repo', pr_number, task_id: `review-${pr_number}-${created_at}`, score, blocker_count: 0, suggestion_count: 0,
  source: 'review', head_sha: null, created_at, ...overrides,
});

test('the loader resolves an epic PR from the database: queue skips, newest scores and the previous epic review head', async () => {
  await database('task_drafts').insert({ user_id: 'user-1',  ...draft, repository: 'acme/repo' });
  await database('plan_issues').insert([
    { draft_id: 'draft-1', repository: 'acme/repo', issue_number: 100, pr_number: 200, status: 'merged', plan_item_id: 'a', depends_on_issues: '[]', created_at: '2026-12-01T00:00:00Z' },
    { draft_id: 'draft-1', repository: 'acme/repo', issue_number: 101, pr_number: 201, status: 'closed', plan_item_id: 'b', depends_on_issues: '[100]', created_at: '2026-12-01T00:00:01Z' },
    { draft_id: 'draft-1', repository: 'acme/repo', issue_number: 102, pr_number: 202, status: 'under_review', plan_item_id: 'c', depends_on_issues: '[100]', created_at: '2026-12-01T00:00:02Z' },
  ]);
  await database('epic_execution_queues').insert({ draft_id: 'draft-1', execution_id: 'exec-1', repository: 'acme/repo', issues: '[100,101,102]',
    status: 'active', mode: 'graph', created_at: 1, updated_at: 1 });
  await database('epic_execution_queue_issues').insert([
    { issue_number: 100, state: 'done' }, { issue_number: 101, state: 'skipped' }, { issue_number: 102, state: 'dispatched' },
  ].map((item, position) => ({ draft_id: 'draft-1', execution_id: 'exec-1', position, created_at: 1, updated_at: 1, ...item })));
  await database('review_scores').insert([
    scoreRow(200, 6, '2026-12-02T00:00:00.000Z'),
    scoreRow(200, 9, '2026-12-03T00:00:00.000Z', { source: 'ultrafix', goal: 8, goal_reached: true, blocker_count: 0 }),
    scoreRow(202, 5, '2026-12-03T00:00:00.000Z', { blocker_count: 3 }),
    scoreRow(202, 4, '2026-12-01T00:00:00.000Z'),
    scoreRow(200, 2, '2026-12-04T00:00:00.000Z', { repository_id: 'other/repo' }),
    scoreRow(900, 7, '2026-12-02T00:00:00.000Z', { head_sha: 'head-1' }),
    scoreRow(900, 7, '2026-12-03T00:00:00.000Z', { head_sha: 'head-2' }),
  ]);

  const context = await resolveEpicReviewContext('acme/repo', pullRequest);
  assert.ok(context);
  assert.deepEqual(context.plan, { draftId: 'draft-1', name: 'Review plan' });
  assert.deepEqual(context.issues, [
    { issueNumber: 100, title: 'First task', body: 'Add the parser.', dependsOn: [], prNumber: 200, progress: 'merged',
      review: { score: 9, goal: 8, goalReached: true, blockerCount: 0, source: 'ultrafix' } },
    { issueNumber: 101, title: 'Second task', body: '', dependsOn: [100], prNumber: 201, progress: 'skipped', review: null },
    { issueNumber: 102, title: 'Third task', body: '', dependsOn: [100], prNumber: 202, progress: 'in_progress',
      review: { score: 5, goal: null, goalReached: null, blockerCount: 3, source: 'review' } },
  ]);
  assert.equal(context.complete, false);
  assert.equal(context.previousReviewHeadSha, 'head-2', 'the newest earlier review of the epic PR, even one of the current head');
});

test('a plan executed without a queue resolves from plan_issues alone, and its first review has no previous head', async () => {
  await database('task_drafts').insert({ user_id: 'user-1',  draft_id: 'draft-1', repository: 'acme/repo', name: null, context_config: null, plan_json: null });
  await database('plan_issues').insert([
    { draft_id: 'draft-1', repository: 'acme/repo', issue_number: 100, pr_number: 200, status: 'merged', created_at: '2026-12-01T00:00:00Z' },
    { draft_id: 'draft-1', repository: 'acme/repo', issue_number: 101, pr_number: 201, status: 'merged', created_at: '2026-12-01T00:00:01Z' },
  ]);
  const context = await resolveEpicReviewContext('acme/repo', pullRequest);
  assert.ok(context);
  assert.deepEqual(context.issues.map(issue => [issue.title, issue.progress, issue.dependsOn, issue.review]),
    [['#100', 'merged', [], null], ['#101', 'merged', [], null]]);
  assert.equal(context.complete, true);
  assert.equal(context.previousReviewHeadSha, null);
});

test('a pull request whose head branch is not an epic branch resolves to null', async () => {
  assert.equal(await resolveEpicReviewContext('acme/repo', { number: 5, headBranch: '100-feature-branch', headSha: 'x' }), null);
  assert.equal(await resolveEpicReviewContext('acme/repo', { number: 5, headBranch: '', headSha: null }), null);
});

test('an epic PR whose plan is missing, or whose read fails, resolves to null with a debug log', async () => {
  assert.equal(await resolveEpicReviewContext('acme/repo', pullRequest), null);
  assert.match(debugLogs.at(-1)!.message, /plan not found/);

  await database.schema.renameTable('plan_issues', 'plan_issues_hidden');
  try {
    assert.equal(await resolveEpicReviewContext('acme/repo', pullRequest), null);
    assert.match(debugLogs.at(-1)!.message, /could not load the plan/);
  } finally {
    await database.schema.renameTable('plan_issues_hidden', 'plan_issues');
  }
});

test('a repeat review reads the merged issues the previous epic review recorded and lists those merged since', async () => {
  const { epicReviewScoreProgress } = await import('../src/services/epicReviewContext.js');
  await database('task_drafts').insert({ user_id: 'user-1',  ...draft, repository: 'acme/repo' });
  await database('plan_issues').insert([
    { draft_id: 'draft-1', repository: 'acme/repo', issue_number: 100, pr_number: 200, status: 'merged', created_at: '2026-12-01T00:00:00Z' },
    { draft_id: 'draft-1', repository: 'acme/repo', issue_number: 101, pr_number: 201, status: 'merged', created_at: '2026-12-01T00:00:01Z' },
    { draft_id: 'draft-1', repository: 'acme/repo', issue_number: 102, pr_number: 202, status: 'pending', created_at: '2026-12-01T00:00:02Z' },
  ]);
  await database('review_scores').insert([
    scoreRow(900, 7, '2026-12-02T00:00:00.000Z', { head_sha: 'head-1', epic_partial: true, epic_merged_count: 1, epic_total_count: 3, epic_merged_issues: '[100]' }),
  ]);
  const context = await resolveEpicReviewContext('acme/repo', pullRequest);
  assert.ok(context);
  assert.equal(context.previousReviewHeadSha, 'head-1');
  assert.deepEqual(context.previousReviewMergedIssues, [100]);
  assert.deepEqual(epicReviewScoreProgress(context), { partial: true, mergedCount: 2, totalCount: 3, mergedIssues: [100, 101] });
});

test('two consecutive reviews at one head: the second compares against the first, not an older head', async () => {
  // As the review prompt computes it (epicIssuesMergedSincePreviousReview in src/jobs/epicReviewPrompt.ts).
  const mergedSince = (context: { issues: Array<{ issueNumber: number; progress: string }>; previousReviewMergedIssues: number[] | null }) =>
    context.issues.filter(issue => issue.progress === 'merged' && !context.previousReviewMergedIssues!.includes(issue.issueNumber)).map(issue => issue.issueNumber);
  await database('task_drafts').insert({ user_id: 'user-1', ...draft, repository: 'acme/repo' });
  await database('plan_issues').insert([
    { draft_id: 'draft-1', repository: 'acme/repo', issue_number: 100, pr_number: 200, status: 'merged', created_at: '2026-12-01T00:00:00Z' },
    { draft_id: 'draft-1', repository: 'acme/repo', issue_number: 101, pr_number: 201, status: 'merged', created_at: '2026-12-01T00:00:01Z' },
    { draft_id: 'draft-1', repository: 'acme/repo', issue_number: 102, pr_number: 202, status: 'pending', created_at: '2026-12-01T00:00:02Z' },
  ]);
  const epicRow = (head: string, at: string, merged: number[]) => scoreRow(900, 7, at,
    { head_sha: head, epic_partial: true, epic_merged_count: merged.length, epic_total_count: 3, epic_merged_issues: JSON.stringify(merged) });

  // Head B was the only head ever reviewed: a second review at B is still a repeat review.
  await database('review_scores').insert([epicRow('head-2', '2026-12-03T00:00:00.000Z', [100, 101])]);
  let context = await resolveEpicReviewContext('acme/repo', pullRequest);
  assert.equal(context?.previousReviewHeadSha, 'head-2');
  assert.deepEqual(context?.previousReviewMergedIssues, [100, 101]);

  // Review A (issue 100 merged), then B (issue 101 merged since): another review at B compares against B.
  await database('review_scores').insert([epicRow('head-1', '2026-12-02T00:00:00.000Z', [100])]);
  context = await resolveEpicReviewContext('acme/repo', pullRequest);
  assert.ok(context);
  assert.equal(context.previousReviewHeadSha, 'head-2');
  assert.deepEqual(context.previousReviewMergedIssues, [100, 101], 'the merged set comes from the same row as the head');
  assert.deepEqual(mergedSince(context), [], 'issue 101 is not reported as newly merged again');

  // The newest review recorded no merged set (its plan did not resolve): nothing is said, rather than mixing rows.
  await database('review_scores').insert([scoreRow(900, 6, '2026-12-04T00:00:00.000Z', { head_sha: 'head-2' })]);
  context = await resolveEpicReviewContext('acme/repo', pullRequest);
  assert.equal(context?.previousReviewHeadSha, 'head-2');
  assert.equal(context?.previousReviewMergedIssues, null);
});

test('an epic branch held by several unlabelled plans is unavailable for auto-merge, while the review falls back to no context', async () => {
  const { evaluateAutoMergeEligibilityWithReason } = await import('../src/webhook/autoMergeEvaluation.js');
  for (const draftId of ['draft-a', 'draft-b']) {
    await database('task_drafts').insert({ user_id: 'user-1', draft_id: draftId, repository: 'acme/repo', name: draftId, context_config: '{}', plan_json: null });
    await database('plan_issues').insert([
      { draft_id: draftId, repository: 'acme/repo', issue_number: 100, pr_number: 200, status: 'merged', created_at: '2026-12-01T00:00:00Z' },
      { draft_id: draftId, repository: 'acme/repo', issue_number: draftId === 'draft-a' ? 101 : 102, pr_number: null, status: 'pending', created_at: '2026-12-01T00:00:01Z' },
    ]);
  }
  const epic = { number: 900, headBranch: EPIC };
  assert.equal(await readEpicPlanCompletion('acme/repo', epic), 'unavailable');

  // The review resolver keeps its null and debug log for an ambiguous plan.
  assert.equal(await resolveEpicReviewContext('acme/repo', pullRequest), null);
  assert.match(debugLogs.at(-1)!.message, /plan not found/);
  assert.match(String(debugLogs.at(-1)!.fields.reason), /several plans/);

  // A labelled, otherwise eligible epic PR is not merged through the label rule.
  const result = await evaluateAutoMergeEligibilityWithReason({
    owner: 'acme', repoName: 'repo', prNumber: 900, log: log as never,
    prInfo: { hasLabel: true, isDraft: false, baseBranch: 'main', headBranch: EPIC, mergeable: true, mergeableState: 'clean' } as never,
  });
  assert.deepEqual(result, { eligibility: 'transient', reason: 'epic_progress_unavailable' });

  // With no plan at all, the label rule still applies.
  await database('plan_issues').delete();
  await database('task_drafts').delete();
  assert.equal(await readEpicPlanCompletion('acme/repo', epic), 'no_plan');
});

test('a plan executed in part covers only the issues its epic queue holds', async () => {
  await database('task_drafts').insert({ user_id: 'user-1', ...draft, repository: 'acme/repo' });
  await database('plan_issues').insert([
    { draft_id: 'draft-1', repository: 'acme/repo', issue_number: 100, pr_number: 200, status: 'merged', created_at: '2026-12-01T00:00:00Z' },
    { draft_id: 'draft-1', repository: 'acme/repo', issue_number: 101, pr_number: 201, status: 'merged', created_at: '2026-12-01T00:00:01Z' },
    // Outside the execution: never awaited, and its merge elsewhere is not a merge into this epic branch.
    { draft_id: 'draft-1', repository: 'acme/repo', issue_number: 102, pr_number: null, status: 'pending', created_at: '2026-12-01T00:00:02Z' },
    { draft_id: 'draft-1', repository: 'acme/repo', issue_number: 103, pr_number: 203, status: 'merged', created_at: '2026-12-01T00:00:03Z' },
  ]);
  await database('epic_execution_queues').insert({ draft_id: 'draft-1', execution_id: 'exec-1', repository: 'acme/repo', issues: '[100,101]',
    status: 'active', mode: 'sequential', created_at: 1, updated_at: 1 });
  await database('epic_execution_queue_issues').insert([100, 101].map((issue_number, position) =>
    ({ draft_id: 'draft-1', execution_id: 'exec-1', position, created_at: 1, updated_at: 1, issue_number, state: 'done' })));

  const context = await resolveEpicReviewContext('acme/repo', pullRequest);
  assert.ok(context);
  assert.deepEqual(context.issues.map(issue => issue.issueNumber), [100, 101]);
  assert.equal(context.complete, true);
  assert.equal(await readEpicPlanCompletion('acme/repo', { number: 900, headBranch: EPIC }), 'complete');
});

test('an issue closed without merge is skipped once nothing will deliver it, and held while the queue still holds it', () => {
  assert.equal(epicReviewIssueProgress('closed', null), 'skipped', 'a plan run without a queue');
  assert.equal(epicReviewIssueProgress('closed', 'done'), 'skipped', 'a terminal advance policy settled it');
  assert.equal(epicReviewIssueProgress('closed', 'skipped'), 'skipped');
  assert.equal(epicReviewIssueProgress('closed', 'blocked'), 'in_progress', 'the merged advance policy awaits a retry or a skip');
  assert.equal(epicReviewIssueProgress('merged', 'blocked'), 'merged');
  assert.equal(epicReviewIssueProgress('pending', null), 'pending');

  const planIssues = [row(100, 'merged', 200), row(101, 'closed', 201)];
  assert.equal(buildEpicReviewContext(input({ planIssues, queue: null })).complete, true, 'an abandoned issue does not hold a queueless epic open');
  const held = buildEpicReviewContext(input({ planIssues, queue: { items: [{ issueNumber: 100, state: 'done' }, { issueNumber: 101, state: 'blocked' }] } }));
  assert.deepEqual(held.issues.map(issue => issue.progress), ['merged', 'in_progress']);
  assert.equal(held.complete, false);
});

test('plan completion is read from the plan alone: score reads never decide it, and a failed plan read is unavailable', async () => {
  await database('task_drafts').insert({ user_id: 'user-1', ...draft, repository: 'acme/repo' });
  await database('plan_issues').insert([
    { draft_id: 'draft-1', repository: 'acme/repo', issue_number: 100, pr_number: 200, status: 'merged', created_at: '2026-12-01T00:00:00Z' },
    { draft_id: 'draft-1', repository: 'acme/repo', issue_number: 101, pr_number: 201, status: 'pending', created_at: '2026-12-01T00:00:01Z' },
  ]);
  const epic = { number: 900, headBranch: EPIC };
  assert.equal(await readEpicPlanCompletion('acme/repo', epic), 'incomplete');

  // The review context falls back to null when review history cannot be read; completion does not.
  await database.schema.renameTable('review_scores', 'review_scores_hidden');
  try {
    assert.equal(await resolveEpicReviewContext('acme/repo', pullRequest), null);
    assert.equal(await readEpicPlanCompletion('acme/repo', epic), 'incomplete');
  } finally {
    await database.schema.renameTable('review_scores_hidden', 'review_scores');
  }

  await database('plan_issues').where({ issue_number: 101 }).update({ status: 'merged' });
  assert.equal(await readEpicPlanCompletion('acme/repo', epic), 'complete');
  assert.equal(await readEpicPlanCompletion('acme/repo', { number: 900, headBranch: '100-feature' }), 'no_plan');
  assert.equal(await readEpicPlanCompletion('other/repo', epic), 'no_plan');

  await database.schema.renameTable('plan_issues', 'plan_issues_hidden');
  try {
    assert.equal(await readEpicPlanCompletion('acme/repo', epic), 'unavailable');
  } finally {
    await database.schema.renameTable('plan_issues_hidden', 'plan_issues');
  }
});

test('the latest review score of each pull request is selected by the database, newest first and then by id', async () => {
  const { loadLatestReviewScores } = await import('../src/services/reviewScoreStore.js');
  await database('review_scores').insert([
    scoreRow(200, 6, '2026-12-02T00:00:00.000Z'),
    scoreRow(200, 7, '2026-12-03T00:00:00.000Z', { task_id: 'tie-1' }),
    scoreRow(200, 8, '2026-12-03T00:00:00.000Z', { task_id: 'tie-2' }),
    scoreRow(201, 5, '2026-12-01T00:00:00.000Z'),
    scoreRow(201, 9, '2026-12-04T00:00:00.000Z', { repository_id: 'other/repo' }),
    scoreRow(203, 9, '2026-12-04T00:00:00.000Z'),
  ]);
  const latest = await loadLatestReviewScores(database, 'acme/repo', [200, 201, 202, 200]);
  assert.deepEqual([...latest].map(([prNumber, row]) => [prNumber, Number(row.score)]).sort((a, b) => a[0] - b[0]), [[200, 8], [201, 5]]);
  assert.equal((await loadLatestReviewScores(database, 'acme/repo', [])).size, 0);
});
