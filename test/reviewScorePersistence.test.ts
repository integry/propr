import assert from 'node:assert/strict';
import { after, beforeEach, describe, test } from 'node:test';
import knex, { type Knex } from 'knex';
import pino from 'pino';
import { up as createPullRequestState } from '../packages/core/src/db/migrations/20260829010000_add_notification_pull_request_state.js';
import { up as createReviewScores } from '../packages/core/src/db/migrations/20261006000000_create_review_scores.js';
import { up as addReasoningLevels } from '../packages/core/src/db/migrations/20261111000000_add_reasoning_level_columns.js';
import { up as addCoverage } from '../packages/core/src/db/migrations/20261211010000_record_epic_review_coverage.js';
import { up as addBlockerCategories } from '../packages/core/src/db/migrations/20261112000000_add_review_score_blocker_categories.js';

const { buildReviewScoreInputs, persistReviewScores } = await import('../src/jobs/reviewScorePersistence.js');
const { buildReviewComment } = await import('../src/jobs/reviewCommentFormatter.js');
const { closeConnection, recordPullRequestOutcome, loadPullRequestScoreHistory } = await import('@propr/core');
const { loadReviewScoreSummary } = await import('../packages/api/routes/reviewScoreStats.js');

const logger = pino({ level: 'silent' });

function blocker(id: number): string[] {
    return [
        `### F${id}: Blocker ${id}`,
        `- **violatedRequirement:** Requirement ${id}.`,
        `- **evidence:** src/file.ts:${id} — demonstrated failure.`,
        '- **introducedByPR:** true — the PR added it.',
        '- **requiredForMerge:** true',
        `- **minimumCorrection:** Fix ${id}.`,
    ];
}

function reviewBody(score: number, blockers: number, suggestions: number): string {
    return [
        '## Overall Evaluation',
        'Evaluation.',
        '## Actionable Findings',
        ...(blockers ? Array.from({ length: blockers }, (_, index) => blocker(index + 1)).flat() : ['No actionable findings.']),
        '## Suggestions and Follow-ups',
        ...(suggestions ? Array.from({ length: suggestions }, (_, index) => [`### S${index + 1}: Suggestion ${index + 1}`, 'Optional.']).flat() : ['No suggestions.']),
        '## Score',
        `Score: ${score}/10`,
    ].join('\n');
}

const result = (response: string, success = true, extra: { commentId?: number; isPartial?: boolean } = { commentId: 1 }) => ({
    assignment: { agentAlias: 'codex', model: 'gpt-5.6', label: 'GPT', physicalAgentAlias: 'codex-pool-1', physicalModel: 'gpt-5.6' },
    analysisResult: { success, response, modelUsed: 'gpt-5.6-2026' },
    ...extra,
});

const CREATED_AT = new Date('2026-10-06T12:00:00.000Z');

describe('review score persistence', () => {
    let database: Knex;

    beforeEach(async () => {
        await database?.destroy();
        database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
        await database.schema.createTable('tasks', table => {
            table.string('task_id').primary();
            table.string('repository');
            table.integer('issue_number');
            table.integer('pr_number');
            table.string('task_type');
            table.string('model_name');
            table.text('initial_job_data');
            table.text('created_at');
        });
        await database.schema.createTable('llm_executions', table => {
            table.increments('execution_id');
            table.string('task_id');
            table.string('model_name');
            table.text('start_time');
            table.decimal('cost_usd', 10, 6);
        });
        await createPullRequestState(database);
        await createReviewScores(database);
        await addReasoningLevels(database);
        await addBlockerCategories(database);
        await addCoverage(database);
        await database('tasks').insert([
            { task_id: 'issue-12', repository: 'acme/repo', issue_number: 12, pr_number: 40, task_type: 'issue', model_name: 'opus',
                initial_job_data: JSON.stringify({ agentAlias: 'claude' }), created_at: '2026-10-01T00:00:00.000Z' },
            // A later follow-up on the same PR is never the implementation task.
            { task_id: 'pr-comment-acme-40', repository: 'acme/repo', issue_number: 40, pr_number: 40, task_type: 'pr-comment',
                model_name: 'gpt-5.6', initial_job_data: '{}', created_at: '2026-10-02T00:00:00.000Z' },
        ]);
        await database('llm_executions').insert({ task_id: 'issue-12', model_name: 'claude-opus-5-5', start_time: '2026-10-01T00:01:00.000Z', cost_usd: 1.5, reasoning_level: 'xhigh' });
    });

    after(async () => {
        await database?.destroy();
        await closeConnection();
    });

    test('a review scoring 7/10 with 2 blockers and 3 suggestions writes the expected row', async () => {
        const written = await persistReviewScores([result(reviewBody(7, 2, 3))], {
            repository: 'acme/repo', pullRequestNumber: 40, taskId: 'pr-comment-acme-40-review', headSha: 'abc123',
        }, logger, database);
        assert.equal(written, 1);
        const [row] = await loadPullRequestScoreHistory(database, 'acme/repo', 40);
        const { id, created_at: createdAt, ...rest } = row;
        assert.ok(id);
        assert.match(createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        assert.deepEqual(rest, {
            repository_id: 'acme/repo',
            pr_number: 40,
            task_id: 'pr-comment-acme-40-review',
            implementation_task_id: 'issue-12',
            implementer_agent: 'claude',
            implementer_model: 'claude-opus-5-5',
            implementer_reasoning_level: 'xhigh',
            reviewer_agent: 'codex-pool-1',
            reviewer_model: 'gpt-5.6-2026',
            // A review that still lists blockers is capped at 6, as the
            // published comment and the Ultrafix goal check do.
            score: 6,
            blocker_count: 2,
            // Records without a category are read as correctness.
            blocker_categories: JSON.stringify({ correctness: 2, requirement: 0, security: 0, tests: 0, complexity: 0, style: 0 }),
            suggestion_count: 3,
            cycle_number: null,
            goal: null,
            goal_reached: null,
            verified_complete_goal: null, sub_pr_coverage: null,
            source: 'review',
            head_sha: 'abc123',
        });
    });

    test('records proof and exact heads in SQLite; an older, partial, blocking or below-goal round is never credited', async () => {
        const { passingReviewAtHead } = await import('../src/jobs/epicSubReviewCoverage.js');
        const { buildReviewStatusVerdict } = await import('../src/jobs/proprReviewVerdict.js');
        const { summarizeReview, aiReviewGate } = await import('../packages/core/src/webhook/pullRequestReadinessGates.js');
        const { recordReviewScores } = await import('@propr/core');
        const head = 'a'.repeat(40);
        const context = { repository: 'acme/repo', pullRequestNumber: 40, taskId: 'round-1', headSha: head, manualGoal: 8 };
        const credit = { covered: 1, reviews: [{ pr: 37, head: 'b'.repeat(40), files: 1, task: 'round-zero' }], uncovered: [] };
        const complete = { ...result(reviewBody(9, 0, 0)), subReviewCoverage: credit };
        await recordReviewScores(database, buildReviewScoreInputs([complete], context));
        const rows = await loadPullRequestScoreHistory(database, 'acme/repo', 40);
        assert.equal(rows[0].verified_complete_goal, 8);
        assert.deepEqual(JSON.parse(rows[0].sub_pr_coverage!), credit);
        assert.equal(passingReviewAtHead(40, head, rows)?.task, 'round-1');
        const summary = summarizeReview(rows, head, 8);
        assert.equal(summary?.coverage, 'sub_pr_reviews');
        assert.match(JSON.stringify(aiReviewGate({ review: summary, scoresUnavailable: false, ultrafixLabel: true })), /sub_pr_reviews/);
        assert.match(buildReviewStatusVerdict([complete], {}, 8)!.summary, /sub_pr_reviews/);
        const comment = buildReviewComment(complete.assignment, complete.analysisResult as never, undefined, { subReviewCoverage: credit });
        assert.match(comment, /#37/); assert.doesNotMatch(comment, /Review scope:\*\* Partial/);
        const partial = { ...rows[0], task_id: 'partial', score: 10, goal_reached: 0 };
        assert.equal(passingReviewAtHead(40, head, [...rows, partial]), undefined);
        assert.equal(passingReviewAtHead(40, head, [...rows, { ...partial, goal_reached: 1, blocker_count: 1 }]), undefined);
        assert.equal(passingReviewAtHead(40, head, [...rows, { ...partial, goal_reached: 1, score: 5 }]), undefined);
        assert.equal(passingReviewAtHead(40, head, [{ ...rows[0], verified_complete_goal: null }]), undefined);
        assert.equal(passingReviewAtHead(40, 'b'.repeat(40), rows), undefined);
        assert.equal(passingReviewAtHead(40, head, []), undefined);
    });

    test('a clean review keeps its own score', () => {
        const [input] = buildReviewScoreInputs([result(reviewBody(7, 0, 3))], {
            repository: 'acme/repo', pullRequestNumber: 40, taskId: 'review-task', headSha: null,
        }, CREATED_AT);
        assert.equal(input.score, 7);
        assert.equal(input.blockerCount, 0);
        assert.equal(input.suggestionCount, 3);
    });

    test('a failing current-head check stores the capped score the comment publishes', async () => {
        const response = reviewBody(9, 0, 0);
        const context = { repository: 'acme/repo', pullRequestNumber: 40, taskId: 'review-task', headSha: 'abc123' };
        const comment = buildReviewComment(
            { label: 'GPT', model: 'gpt-5.6' } as never,
            { success: true, response, executionTimeMs: 0 } as never,
            undefined, { hasCurrentCheckFailure: true },
        );
        assert.match(comment, /^Score: 7\/10$/m);
        const [input] = buildReviewScoreInputs([result(response)], { ...context, hasCurrentCheckFailure: true }, CREATED_AT);
        assert.equal(input.score, 7);
        assert.equal(buildReviewScoreInputs([result(response)], context, CREATED_AT)[0].score, 9);
        assert.equal(await persistReviewScores([result(response)], { ...context, hasCurrentCheckFailure: true }, logger, database), 1);
        assert.equal((await loadPullRequestScoreHistory(database, 'acme/repo', 40))[0].score, 7);
    });

    test('a review the comment rejects for out-of-diff blocker evidence stores no score', () => {
        const response = reviewBody(5, 1, 0);
        const context = { repository: 'acme/repo', pullRequestNumber: 40, taskId: 'review-task', headSha: null };
        assert.equal(buildReviewScoreInputs([result(response)], { ...context, changedFilePaths: ['src/file.ts'] }, CREATED_AT).length, 1);
        assert.deepEqual(buildReviewScoreInputs([result(response)], { ...context, changedFilePaths: ['src/other.ts'] }, CREATED_AT), []);
    });

    test('an Ultrafix cycle records its cycle number, goal and source', async () => {
        await persistReviewScores([result(reviewBody(9, 0, 0))], {
            repository: 'acme/repo', pullRequestNumber: 40, taskId: 'ultrafix-review', headSha: 'def456',
            ultrafix: { ultrafixCycle: 3, ultrafixGoal: '8' },
        }, logger, database);
        const [row] = await loadPullRequestScoreHistory(database, 'acme/repo', 40);
        assert.equal(row.source, 'ultrafix');
        assert.equal(row.cycle_number, 3);
        assert.equal(row.goal, 8);
        assert.equal(row.score, 9);
        assert.equal(Boolean(row.goal_reached), true);
    });

    test('a clean high score does not reach the goal while a sibling reviewer in the same cycle blocks', async () => {
        const ultrafix = { ultrafixCycle: 2, ultrafixGoal: 8 };
        const context = { repository: 'acme/repo', pullRequestNumber: 40, taskId: 'ultrafix-review', headSha: null, ultrafix };
        // The clean 9 is even the newest review; the sibling's blocker still takes precedence.
        const inputs = buildReviewScoreInputs([
            result(reviewBody(5, 1, 0), true, { commentId: 10 }),
            result(reviewBody(9, 0, 0), true, { commentId: 11 }),
        ], context, CREATED_AT);
        assert.deepEqual(inputs.map(input => [input.score, input.blockerCount, input.goalReached]), [[5, 1, false], [9, 0, false]]);
        await persistReviewScores([
            result(reviewBody(5, 1, 0), true, { commentId: 10 }),
            result(reviewBody(9, 0, 0), true, { commentId: 11 }),
        ], context, logger, database);
        assert.deepEqual((await loadPullRequestScoreHistory(database, 'acme/repo', 40)).map(row => Boolean(row.goal_reached)), [false, false]);
    });

    test('an Ultrafix cycle reaches the goal only by the combined result of its whole review job', () => {
        const context = { repository: 'acme/repo', pullRequestNumber: 40, taskId: 'ultrafix-review', headSha: null,
            ultrafix: { ultrafixCycle: 2, ultrafixGoal: 8 } };
        const verdicts = (results: ReturnType<typeof result>[]) =>
            [...new Set(buildReviewScoreInputs(results, context, CREATED_AT).map(input => input.goalReached))];
        // Every reviewer clean, and every review meets the goal.
        assert.deepEqual(verdicts([result(reviewBody(9, 0, 0), true, { commentId: 12 }), result(reviewBody(8, 0, 0), true, { commentId: 13 })]), [true]);
        // The lowest review decides, as the PR status shows it, whichever posted last.
        assert.deepEqual(verdicts([result(reviewBody(9, 0, 0), true, { commentId: 13 }), result(reviewBody(7, 0, 0), true, { commentId: 12 })]), [false]);
        assert.deepEqual(verdicts([result(reviewBody(9, 0, 0), true, { commentId: 12 }), result(reviewBody(7, 0, 0), true, { commentId: 13 })]), [false]);
        // A failed or unparseable sibling leaves the result set incomplete.
        assert.deepEqual(verdicts([result(reviewBody(9, 0, 0), true, { commentId: 12 }), result('', false, { commentId: 13 })]), [false]);
        assert.deepEqual(verdicts([result(reviewBody(9, 0, 0), true, { commentId: 12 }), result('No contract.', true, { commentId: 13 })]), [false]);
        // A review that was never posted, or covered only part of the diff, cannot pass the cycle.
        assert.deepEqual(verdicts([result(reviewBody(9, 0, 0), true, {})]), [false]);
        assert.deepEqual(verdicts([result(reviewBody(9, 0, 0), true, { commentId: 12, isPartial: true })]), [false]);
        // A plain review has no goal verdict.
        assert.equal(buildReviewScoreInputs([result(reviewBody(9, 0, 0))], { ...context, ultrafix: undefined }, CREATED_AT)[0].goalReached, null);
    });

    test('a partial or incomplete plain /review is stored as not reaching the goal, as the ProPR review status judges it', () => {
        const plain = { repository: 'acme/repo', pullRequestNumber: 40, taskId: 'review', headSha: 'head1' };
        const verdicts = (results: ReturnType<typeof result>[]) =>
            [...new Set(buildReviewScoreInputs(results, plain, CREATED_AT).map(input => input.goalReached))];
        // Complete: the goal is judged later, against the instance goal.
        assert.deepEqual(verdicts([result(reviewBody(9, 0, 0), true, { commentId: 12 })]), [null]);
        // Partial, never posted, or with a reviewer that produced no scored review: never reaches the goal.
        assert.deepEqual(verdicts([result(reviewBody(9, 0, 0), true, { commentId: 12, isPartial: true })]), [false]);
        assert.deepEqual(verdicts([result(reviewBody(9, 0, 0), true, {})]), [false]);
        assert.deepEqual(verdicts([result(reviewBody(9, 0, 0), true, { commentId: 12 }), result('', false, { commentId: 13 })]), [false]);
    });

    test('a partial review that reports its limitations and meets the goal still does not reach it', () => {
        const context = { repository: 'acme/repo', pullRequestNumber: 40, taskId: 'ultrafix-review', headSha: null,
            ultrafix: { ultrafixCycle: 2, ultrafixGoal: 8 } };
        const response = reviewBody(9, 0, 0).replace('Evaluation.',
            'Evaluation.\n\nReview limitations: the diff omitted two files, so they were not checked.');
        const [complete] = buildReviewScoreInputs([result(response, true, { commentId: 12 })], context, CREATED_AT);
        assert.deepEqual([complete.score, complete.blockerCount, complete.suggestionCount, complete.goalReached], [9, 0, 0, true]);
        const [partial] = buildReviewScoreInputs([result(response, true, { commentId: 12, isPartial: true })], context, CREATED_AT);
        assert.deepEqual([partial.score, partial.goalReached], [9, false]);
    });

    test('a job\'s scores are stored in publication order, so the newest posted review is the last row', async () => {
        const context = { repository: 'acme/repo', pullRequestNumber: 40, taskId: 'ultrafix-review', headSha: null,
            ultrafix: { ultrafixCycle: 2, ultrafixGoal: 8 } };
        // The newest review (comment 13) scored 9 but arrives first in the results.
        const results = [result(reviewBody(9, 0, 0), true, { commentId: 13 }), result(reviewBody(7, 0, 0), true, { commentId: 12 })];
        assert.deepEqual(buildReviewScoreInputs(results, context, CREATED_AT).map(input => [input.score, input.goalReached]),
            [[7, false], [9, false]]);
        // An unposted review never outranks a posted one.
        assert.deepEqual(buildReviewScoreInputs([
            result(reviewBody(5, 0, 0), true, { commentId: 20 }), result(reviewBody(6, 0, 0), true, {}),
        ], { ...context, ultrafix: undefined }, CREATED_AT).map(input => input.score), [6, 5]);

        await persistReviewScores(results, context, logger, database);
        assert.deepEqual((await loadPullRequestScoreHistory(database, 'acme/repo', 40)).map(row => row.score), [7, 9]);
        const finalScore = async () => (await loadReviewScoreSummary(database, null)).models[0].final_score.mean;
        // Open, then merged after both reviews.
        assert.equal(await finalScore(), 9);
        const [{ created_at: reviewedAt }] = await database('review_scores').select('created_at').limit(1);
        await recordPullRequestOutcome(database, { repository: 'acme/repo', prNumber: 40, action: 'closed', merged: true,
            mergedAt: new Date(Date.parse(reviewedAt) + 60_000).toISOString(), closedAt: new Date(Date.parse(reviewedAt) + 60_000).toISOString() });
        assert.equal(await finalScore(), 9);
    });

    test('a partial epic review records its progress with goal_reached false even when the score meets the goal', async () => {
        const { up: addEpicProgress } = await import('../packages/core/src/db/migrations/20261204000000_add_review_score_epic_progress.js');
        await addEpicProgress(database);
        const epic = { partial: true, mergedCount: 3, totalCount: 5, mergedIssues: [1, 2, 4] };
        const context = { repository: 'acme/repo', pullRequestNumber: 40, taskId: 'review-epic', headSha: 'head-epic',
            ultrafix: { ultrafixCycle: 1, ultrafixGoal: 8 } };
        const [input] = buildReviewScoreInputs([result(reviewBody(9, 0, 0))], { ...context, epic }, CREATED_AT);
        assert.equal(input.score, 9);
        assert.equal(input.goalReached, false);
        assert.deepEqual(input.epic, epic);
        const [plain] = buildReviewScoreInputs([result(reviewBody(9, 0, 0))], { ...context, ultrafix: undefined, epic }, CREATED_AT);
        assert.equal(plain.goalReached, false, 'a partial /review without a goal still never reaches one');

        assert.equal(await persistReviewScores([result(reviewBody(9, 0, 0))], { ...context, epic }, logger, database), 1);
        const row = await database('review_scores').where({ task_id: 'review-epic' }).first();
        assert.equal(row.score, 9);
        assert.equal(Boolean(row.goal_reached), false);
        assert.equal(Boolean(row.epic_partial), true);
        assert.deepEqual([row.epic_merged_count, row.epic_total_count, JSON.parse(row.epic_merged_issues)], [3, 5, [1, 2, 4]]);
    });

    test('a complete epic review is recorded as not partial and keeps its verdict; other pull requests carry no epic progress', async () => {
        const { up: addEpicProgress } = await import('../packages/core/src/db/migrations/20261204000000_add_review_score_epic_progress.js');
        await addEpicProgress(database);
        const epic = { partial: false, mergedCount: 5, totalCount: 5, mergedIssues: [1, 2, 3, 4, 5] };
        const context = { repository: 'acme/repo', pullRequestNumber: 40, taskId: 'review-complete', headSha: 'head-epic',
            ultrafix: { ultrafixCycle: 1, ultrafixGoal: 8 } };
        assert.equal(await persistReviewScores([result(reviewBody(9, 0, 0))], { ...context, epic }, logger, database), 1);
        const row = await database('review_scores').where({ task_id: 'review-complete' }).first();
        assert.equal(Boolean(row.goal_reached), true);
        assert.equal(Boolean(row.epic_partial), false);
        const [other] = buildReviewScoreInputs([result(reviewBody(9, 0, 0))], context, CREATED_AT);
        assert.equal(other.goalReached, true);
        assert.equal(other.epic, undefined);
    });

    test('failed and unparseable reviews write nothing', async () => {
        const written = await persistReviewScores([
            result(reviewBody(8, 0, 0), false),
            result('The reviewer forgot the contract.'),
        ], { repository: 'acme/repo', pullRequestNumber: 40, taskId: 'review-task', headSha: null }, logger, database);
        assert.equal(written, 0);
        assert.deepEqual(await loadPullRequestScoreHistory(database, 'acme/repo', 40), []);
    });

    test('a PR without a recorded implementation task keeps unknown implementer columns', async () => {
        await persistReviewScores([result(reviewBody(8, 0, 1))], {
            repository: 'acme/repo', pullRequestNumber: 99, taskId: 'review-task', headSha: null,
        }, logger, database);
        const [row] = await loadPullRequestScoreHistory(database, 'acme/repo', 99);
        assert.equal(row.implementation_task_id, null);
        assert.equal(row.implementer_model, null);
        assert.equal(row.implementer_agent, null);
        assert.equal(row.implementer_reasoning_level, null);
    });

    test('an implementation execution that recorded no reasoning level stores an unknown implementer level', async () => {
        await database('llm_executions').where({ task_id: 'issue-12' }).update({ reasoning_level: null });
        await persistReviewScores([result(reviewBody(8, 0, 1))], {
            repository: 'acme/repo', pullRequestNumber: 40, taskId: 'review-task', headSha: null,
        }, logger, database);
        const [row] = await loadPullRequestScoreHistory(database, 'acme/repo', 40);
        assert.equal(row.implementer_model, 'claude-opus-5-5');
        assert.equal(row.implementer_reasoning_level, null);
    });

    test('a write failure is logged and never fails the review', async () => {
        await database.schema.dropTable('review_scores');
        const written = await persistReviewScores([result(reviewBody(8, 0, 0))], {
            repository: 'acme/repo', pullRequestNumber: 40, taskId: 'review-task', headSha: null,
        }, logger, database);
        assert.equal(written, 0);
    });

    test('PR outcomes are recorded on the PR state row and cleared on reopen', async () => {
        await recordPullRequestOutcome(database, { repository: 'acme/repo', prNumber: 40, action: 'closed', merged: false, closedAt: '2026-10-03T00:00:00Z' });
        assert.deepEqual(await database('notification_pull_request_state').select('outcome', 'closed_at', 'merged_at'),
            [{ outcome: 'closed', closed_at: '2026-10-03T00:00:00.000Z', merged_at: null }]);
        await recordPullRequestOutcome(database, { repository: 'acme/repo', prNumber: 40, action: 'reopened', merged: false });
        assert.deepEqual(await database('notification_pull_request_state').select('outcome', 'closed_at'), [{ outcome: null, closed_at: null }]);
        await recordPullRequestOutcome(database, { repository: 'acme/repo', prNumber: 40, action: 'closed', merged: true,
            mergedAt: '2026-10-04T00:00:00Z', closedAt: '2026-10-04T00:00:00Z' });
        assert.deepEqual(await database('notification_pull_request_state').select('outcome', 'closed_at', 'merged_at'),
            [{ outcome: 'merged', closed_at: '2026-10-04T00:00:00.000Z', merged_at: '2026-10-04T00:00:00.000Z' }]);
        // A merge is final: a stray reopen cannot clear it.
        await recordPullRequestOutcome(database, { repository: 'acme/repo', prNumber: 40, action: 'reopened', merged: false });
        assert.equal((await database('notification_pull_request_state').first('outcome'))?.outcome, 'merged');
    });
});
