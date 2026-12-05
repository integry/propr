import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import knex from 'knex';
import { defaultPluginSettings, type PluginEventInput, type PluginHandler } from '@propr/shared';
import { getOfficialPlugin, loadPluginHandlers } from '../../plugins/src/index.js';
import { createTestPluginContext } from '../../plugins/testing/index.js';
import { up as createPluginInstallations } from '../src/db/migrations/20261114000000_plugin_installations.js';
import { up as normalizeChatThresholds } from '../src/db/migrations/20261129120000_normalize_chat_review_thresholds.js';
import { up as createNotificationSchema } from '../src/db/migrations/20260802000000_create_notification_schema.js';
import { up as createPullRequestState } from '../src/db/migrations/20260829010000_add_notification_pull_request_state.js';
import { up as createReviewScores } from '../src/db/migrations/20261006000000_create_review_scores.js';
import { up as addReasoningLevels } from '../src/db/migrations/20261111000000_add_reasoning_level_columns.js';
import { up as addBlockerCategories } from '../src/db/migrations/20261112000000_add_review_score_blocker_categories.js';
import { up as createJournal, down as dropJournal } from '../src/db/migrations/20261112160000_create_repository_events.js';

/**
 * Review scores and pull request outcomes are journaled in the transaction
 * that persists them: `recordReviewScores`, `recordPullRequestOutcome` and the
 * Inbox merge marker (`markPullRequestMergedAndDismissNotifications`).
 */
const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
const log = { info() {}, warn() {}, error() {}, debug() {}, withCorrelation: () => log };
await mock.module('../src/db/connection.js', { namedExports: { db: database, closeConnection: async () => {} } });
await mock.module('../src/utils/logger.js', { defaultExport: log });
await mock.module('../src/utils/eventPublisher.js', { namedExports: {
  getEventPublisher: () => ({ publishActivity: async () => true, publishNotificationUpdate: async () => true }),
} });
const { recordReviewScores, recordPullRequestOutcome } = await import('../src/services/reviewScoreStore.js');
const { NotificationService } = await import('../src/services/notificationService.js');
const { listRepositoryEvents } = await import('../src/services/repositoryEventJournal.js');

await database.schema.createTable('tasks', table => {
  table.string('task_id').primary(); table.string('repository'); table.integer('pr_number'); table.string('task_type');
  table.string('model_name'); table.text('initial_job_data'); table.string('created_at');
});
await database.schema.createTable('llm_executions', table => {
  table.increments('id'); table.string('task_id'); table.string('model_name'); table.string('start_time');
});
for (const migration of [createNotificationSchema, createPullRequestState, createReviewScores, addReasoningLevels, addBlockerCategories, createJournal]) await migration(database);
after(async () => database.destroy());
beforeEach(async () => {
  for (const table of ['review_scores', 'notification_pull_request_state', 'repository_events']) await database(table).delete();
});

const score = (overrides: Record<string, unknown> = {}) => ({
  repository: 'acme/repo', prNumber: 70, taskId: 'review-1', reviewerAgent: 'codex', reviewerModel: 'gpt-5.6',
  score: 8, blockerCount: 0, suggestionCount: 2, source: 'ultrafix' as const, cycleNumber: 2, goal: 8, goalReached: true,
  headSha: 'head1', createdAt: new Date('2026-11-12T10:00:00.000Z'), ...overrides,
});
const journal = async () => (await listRepositoryEvents(database, { repository: 'acme/repo' }))
  .map(event => ({ type: event.type, prNumber: event.prNumber, headSha: event.headSha, payload: event.payload, occurredAt: event.occurredAt }));

test('each recorded review score is journaled with its small scalars', async () => {
  assert.equal(await recordReviewScores(database, [score(), score({ reviewerModel: 'claude-opus-5-5', score: 6, goalReached: true })]), 2);
  assert.deepEqual(await journal(), [
    { type: 'review_scored', prNumber: 70, headSha: 'head1', occurredAt: '2026-11-12T10:00:00.000Z',
      payload: { score: 8, goal: 8, goalReached: true, source: 'ultrafix', cycle: 2, reviewerModel: 'gpt-5.6' } },
    { type: 'review_scored', prNumber: 70, headSha: 'head1', occurredAt: '2026-11-12T10:00:00.000Z',
      payload: { score: 6, goal: 8, goalReached: true, source: 'ultrafix', cycle: 2, reviewerModel: 'claude-opus-5-5' } },
  ]);
  const keys = (await database('repository_events').select('dedupe_key')).map(row => row.dedupe_key);
  const ids = (await database('review_scores').orderBy('id').select('id')).map(row => row.id);
  assert.deepEqual(keys, ids.map(id => `pr:70:review_scored:${id}`));
});

test('chat plugins classify persisted ordinary and goal-bearing reviews on the same scale', async () => {
  const reviewerModel = 'openai/gpt-5.6-mini';
  await recordReviewScores(database, [
    score({ source: 'review', cycleNumber: null, score: 10, goal: null, goalReached: null, reviewerModel }),
    score({ score: 8, goal: 9, goalReached: false, reviewerModel }),
    score({ score: 9, goal: 9, goalReached: true, reviewerModel }),
  ]);
  const events = await listRepositoryEvents(database, { repository: 'acme/repo', domains: ['pull_request'] });
  assert.equal(events.length, 3);

  const webhookUrls = {
    slack: 'https://hooks.slack.com/services/T0001/B0001/aaaaaaaaaaaaaaaaaaaaaaaa',
    discord: 'https://discord.com/api/webhooks/1111/tok-aaaaaaaaaaaaaaaa',
    teams: 'https://prod-12.westus.logic.azure.com/workflows/cccc/triggers/manual/paths/invoke?api-version=2016-06-01&sig=sig-cccccccccccc',
  };
  const titles = [/scored 10, at or above 8/, /scored 8, below 9/, /scored 9, at or above 9/];
  for (const [id, url] of Object.entries(webhookUrls)) {
    const { manifest } = getOfficialPlugin(id, { includeDevelopment: false })!;
    const k = createTestPluginContext({
      pluginId: id, settings: defaultPluginSettings(manifest.settings),
      connectionDefinitions: manifest.connections, secrets: { 'default-webhook': url },
    });
    k.respond(url, { status: 200, body: 'ok' });
    const notify = (await loadPluginHandlers(id, { includeDevelopment: false }))!.notify as PluginHandler<PluginEventInput>;
    for (const [index, event] of events.entries()) {
      await notify({ kind: 'event', event, attempt: 1, deliveryId: `review-${event.seq}` }, k.ctx);
      const body = k.requests[index]?.init.body ?? '';
      assert.match(body, titles[index], id);
      assert.match(body, /GPT-5\.6 Mini/, id);
      assert.ok(!body.includes(reviewerModel), id);
      assert.equal(event.payload.reviewerModel, reviewerModel, id);
    }
  }
});

test('saved chat thresholds are converted only when outside the production scale', async () => {
  await createPluginInstallations(database);
  const saved = { slack: 80, discord: 0, teams: 8.5, 'other-plugin': 90 };
  await database('plugin_installations').insert(Object.entries(saved).map(([plugin_id, reviewThreshold]) => ({
    plugin_id, settings: JSON.stringify({ reviewThreshold, events: ['review.below_threshold'] }), manifest_version: '1.0.0',
    installed_by: '1', installed_at: 1, updated_by: '1', updated_at: 1,
  })));
  await normalizeChatThresholds(database);
  await normalizeChatThresholds(database);
  const rows = await database('plugin_installations').orderBy('plugin_id').select('plugin_id', 'settings');
  assert.deepEqual(rows.map(row => [row.plugin_id, JSON.parse(row.settings)]), [
    ['discord', { reviewThreshold: 1, events: ['review.below_threshold'] }],
    ['other-plugin', { reviewThreshold: 90, events: ['review.below_threshold'] }],
    ['slack', { reviewThreshold: 8, events: ['review.below_threshold'] }],
    ['teams', { reviewThreshold: 8.5, events: ['review.below_threshold'] }],
  ]);
});

test('a failed append does not fail the review score write', async () => {
  await dropJournal(database);
  try {
    assert.equal(await recordReviewScores(database, [score()]), 1);
    assert.equal((await database('review_scores')).length, 1);
  } finally {
    await createJournal(database);
  }
});

test('a merge is journaled once whichever writer sees it first', async () => {
  const service = new NotificationService({ database, publishNotificationUpdate: () => {} });
  await service.markPullRequestMergedAndDismissNotifications('acme/repo', 70, '2026-11-12T12:00:00.000Z');
  const merged = { repository: 'acme/repo', prNumber: 70, action: 'closed' as const, merged: true,
    mergedAt: '2026-11-12T12:00:00.000Z', closedAt: '2026-11-12T12:00:00.000Z' };
  await recordPullRequestOutcome(database, merged);
  await recordPullRequestOutcome(database, merged);
  assert.deepEqual((await journal()).map(event => [event.type, event.occurredAt]), [['merged', '2026-11-12T12:00:00.000Z']]);
});

test('a failed append does not fail the merge handling', async () => {
  await dropJournal(database);
  try {
    const service = new NotificationService({ database, publishNotificationUpdate: () => {} });
    await service.markPullRequestMergedAndDismissNotifications('acme/repo', 70, '2026-11-12T12:00:00.000Z');
    await recordPullRequestOutcome(database, { repository: 'acme/repo', prNumber: 70, action: 'closed', merged: true,
      mergedAt: '2026-11-12T12:00:00.000Z' });
    const state = await database('notification_pull_request_state').first('merged_at', 'outcome');
    assert.equal(state.outcome, 'merged');
    assert.equal(state.merged_at, '2026-11-12T12:00:00.000Z');
  } finally {
    await createJournal(database);
  }
});

test('a partial epic review records its progress, never reaches the goal, and journals the optional epic keys', async () => {
  const { up: addEpicProgress } = await import('../src/db/migrations/20261204000000_add_review_score_epic_progress.js');
  const { findPreviousReview } = await import('../src/services/reviewScoreStore.js');
  await addEpicProgress(database);
  await recordReviewScores(database, [
    score({ score: 9, goalReached: true, epic: { partial: true, mergedCount: 3, totalCount: 5, mergedIssues: [1, 2, 3] } }),
    score({ prNumber: 71, score: 9, goalReached: true, epic: { partial: false, mergedCount: 5, totalCount: 5, mergedIssues: [1, 2, 3, 4, 5] } }),
  ]);
  const rows = await database('review_scores').orderBy('id').select('*');
  assert.equal(Boolean(rows[0].epic_partial), true);
  assert.equal(Boolean(rows[0].goal_reached), false, 'a partial review never reaches the goal, whatever its score');
  assert.deepEqual([rows[0].epic_merged_count, rows[0].epic_total_count, rows[0].epic_merged_issues], [3, 5, '[1,2,3]']);
  assert.equal(Boolean(rows[1].epic_partial), false);
  assert.equal(Boolean(rows[1].goal_reached), true, 'a complete epic keeps its verdict');
  assert.deepEqual(await findPreviousReview(database, 'acme/repo', 70), { headSha: 'head1', mergedIssues: [1, 2, 3] });
  const events = await journal();
  assert.deepEqual(events[0].payload, { score: 9, goal: 8, goalReached: false, source: 'ultrafix', cycle: 2, reviewerModel: 'gpt-5.6',
    epicPartial: true, epicMergedCount: 3, epicTotalCount: 5 });
  assert.deepEqual(events[1].payload, { score: 9, goal: 8, goalReached: true, source: 'ultrafix', cycle: 2, reviewerModel: 'gpt-5.6',
    epicPartial: false, epicMergedCount: 5, epicTotalCount: 5 });
});
