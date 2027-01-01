import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, mock, test } from 'node:test';
import type { TaskState, TaskStateData, TaskStateExpectation, UpdateMetadata } from '@propr/core';
import type { DotReviewRun } from '../src/jobs/dotReviewOwnership.js';
import type { ExecuteReviewParams, ReviewResult } from '../src/jobs/prCommentReviewJob.js';
import { buildWorkEvidenceMarker } from '../src/shared/workEvidenceMarker.js';

const dataDir = mkdtempSync(path.join(tmpdir(), 'propr-review-outcomes-'));
process.env.DATA_DIR = dataDir;
process.env.PROPR_DEMO_MODE = 'true';
const core = await import('@propr/core');
const jobHelpers = await import('../src/jobs/prCommentJobHelpers.js');
const jobUtils = await import('../src/jobs/prCommentJobUtils.js');
const agentUtils = await import('../src/jobs/prCommentAgentUtils.js');
const contextHelpers = await import('../src/jobs/reviewContextHelpers.js');
const { buildReviewScoreInputs } = await import('../src/jobs/reviewScorePersistence.js');
const { buildReviewStatusVerdict } = await import('../src/jobs/proprReviewVerdict.js');
const { buildReviewErrorComment } = await import('../src/jobs/reviewCommentFormatter.js');

const prData = { data: { head: { sha: 'a'.repeat(40), ref: 'review', repo: { name: 'widgets', owner: { login: 'acme' } } },
    body: '', labels: [], user: { login: 'owner' }, title: 'Update the guide' } };
const patched: string[] = [];
const octokit = {
    auth: async () => ({ token: 'fixture' }),
    request: async (route: string, params: { body?: string }) => {
        if (route.startsWith('PATCH ')) { patched.push(params.body!); return { data: {} }; }
        if (route.startsWith('GET /repos/{owner}/{repo}/pulls/')) return prData;
        throw new Error(`Unexpected remote fixture route: ${route}`);
    },
};
let reviewResults: ReviewResult[] = [];
let expectedAssignments: ReviewResult['assignment'][] = [];
let dotParticipates = false;
let metricsRecorded = 0;
const scoreRows: ReturnType<typeof buildReviewScoreInputs>[] = [];
const verdicts: ReturnType<typeof buildReviewStatusVerdict>[] = [];
const continuations: Array<{ currentReviewCommentIds: number[]; currentReviewResultCount: number; currentReviewPanelComplete: boolean; reviewedHead: string }> = [];
let duringContinuation: (() => Promise<void>) | undefined;

await mock.module('@propr/core', { namedExports: { ...core,
    AgentRegistry: { getInstance: () => ({ ensureInitialized: async () => undefined }) },
    getAuthenticatedOctokit: async () => octokit,
    withRetry: async (fn: () => unknown) => fn(),
} });
await mock.module('../src/jobs/prReviewRunner.js', { namedExports: {
    routeReviewAssignments: async () => [], runReviewRoutingOutcomes: async (_routes: unknown, context: { dotReviewRun?: DotReviewRun }) => {
        if (dotParticipates) await context.dotReviewRun?.isCurrent();
        return reviewResults;
    },
} });
await mock.module('../src/jobs/reviewModelResolution.js', { namedExports: {
    resolveReviewAssignments: async () => expectedAssignments, buildReviewPanelOptions: () => undefined,
} });
await mock.module('../src/jobs/reviewContextHelpers.js', { namedExports: { ...contextHelpers, fetchReviewContext: async () => ({
    allComments: [], commentHistory: '', linkedIssueResult: { context: '', linkedIssueLabels: [], issueBodies: [] },
    changedFilePaths: ['docs/guide.md'], fileContents: '', checkSummary: '', hasCurrentCheckFailure: false,
}) } });
await mock.module('../src/jobs/reviewRuntimeSettings.js', { namedExports: { loadReviewRuntimeSettings: async () => ({ reviewContextEnabled: false }) } });
await mock.module('../src/jobs/prCommentJobHelpers.js', { namedExports: { ...jobHelpers, updateTaskTitleForPR: async () => undefined } });
await mock.module('../src/jobs/prCommentJobUtils.js', { namedExports: { ...jobUtils, fetchOriginalContributionDiscussion: async () => '' } });
await mock.module('../src/jobs/prCommentAgentUtils.js', { namedExports: { ...agentUtils, generateSummaryTitle: async () => 'Review' } });
await mock.module('../src/jobs/networkEgress.js', { namedExports: { runWithNetworkPolicy: async (_options: unknown, run: () => unknown) => run() } });
await mock.module('../src/jobs/repositoryWorkflow.js', { namedExports: { prepareRepositoryWorkflow: async () => undefined } });
await mock.module('../src/jobs/reviewResultMetrics.js', { namedExports: { recordReviewMetrics: async () => { metricsRecorded += 1; } } });
await mock.module('../src/jobs/reviewScorePersistence.js', { namedExports: {
    persistReviewScores: async (...args: Parameters<typeof buildReviewScoreInputs>) => { scoreRows.push(buildReviewScoreInputs(args[0], args[1])); },
} });
await mock.module('../src/jobs/proprReviewVerdict.js', { namedExports: {
    publishReviewOutcomeStatus: async (input: { results: Parameters<typeof buildReviewStatusVerdict>[0]; context: Parameters<typeof buildReviewStatusVerdict>[1] }) => {
        verdicts.push(buildReviewStatusVerdict(input.results, input.context, 8));
    },
} });
await mock.module('../src/jobs/ultrafixCiWaitNotice.js', { namedExports: {
    postReviewStartingComment: async () => ({ data: { id: 100, user: { login: 'propr-dev[bot]' } } }),
} });
await mock.module('../src/jobs/ultrafixLoopContinuation.js', { namedExports: {
    continueUltrafixLoop: async (input: typeof continuations[number]) => {
        continuations.push(input);
        await duringContinuation?.();
        return { continued: false, outcome: 'failed', reason: 'no_usable_review', cycleCount: 1 };
    },
} });

const { executeReviewProcessing } = await import('../src/jobs/prCommentReviewJob.js');
const { attachPRCommentTaskStateFinalizers } = await import('../src/jobs/prCommentTaskStateFinalizers.js');
const { REVIEW_SETTLEMENT_ID } = await import('../src/jobs/reviewTaskSettlement.js');
before(async () => {
    await core.db.schema.createTable('task_history', table => {
        table.increments('history_id');
        table.string('task_id');
        table.string('state');
        table.string('timestamp');
        table.text('metadata');
    });
});
after(async () => {
    await core.closeConnection();
    rmSync(dataDir, { recursive: true, force: true });
});

const githubFixture = (id: number) => ({ commentId: id, commentUrl: `https://github.test/comments/${id}` });
const goodReview = ['## Overall Evaluation', 'Looks good.', '## Actionable Findings', 'No actionable findings.',
    '## Suggestions and Follow-ups', 'No suggestions.', '## Score', 'Score: 9/10'].join('\n');
const good = (model: string, id: number): ReviewResult => ({
    assignment: { agentAlias: 'codex', model, label: model }, ...githubFixture(id), commentBody: goodReview,
    analysisResult: { success: true, modelUsed: model, response: goodReview, executionTimeMs: 1 },
});
const bad = (model: string, error: string, id?: number): ReviewResult => ({
    assignment: { agentAlias: 'claude', model, label: model },
    ...(id && githubFixture(id)),
    analysisResult: { success: false, modelUsed: model, response: '', executionTimeMs: 0, error },
});

type TerminalWinner = 'completed' | 'failed' | 'cancelled' | 'missing' | 'changed';
type Replacement = 'before continuation' | 'during continuation' | 'SQLite only';

async function run(results: ReviewResult[], options: { ultrafix?: boolean; cancelled?: boolean; winner?: TerminalWinner; skipped?: boolean; partialPublication?: boolean; replacement?: Replacement; taskId?: string;
    reviewPanelSize?: number; assignments?: ReviewResult['assignment'][]; dotParticipates?: boolean; ownershipChecks?: Array<boolean | 'unavailable'> } = {}) {
    reviewResults = results;
    expectedAssignments = options.assignments ?? results.map(result => result.assignment);
    dotParticipates = options.dotParticipates ?? false;
    metricsRecorded = 0;
    const ownershipChecks = options.ownershipChecks;
    let ownershipReadCount = 0;
    const isCurrentPRLease = ownershipChecks && (async () => {
        const value = ownershipChecks[ownershipReadCount++] ?? true;
        if (value === 'unavailable') throw new Error('Synthetic Redis unavailable');
        return value;
    });
    patched.length = scoreRows.length = verdicts.length = continuations.length = 0;
    const states: Array<{ state: TaskState; metadata: UpdateMetadata }> = [];
    const historyPatches: Array<{ state: string; metadata: Record<string, unknown> }> = [];
    const taskId = options.taskId ?? 'review-task';
    const task = (state: TaskState, version = 1): TaskStateData => ({
        taskId, issueRef: { number: 42, repoOwner: 'acme', repoName: 'widgets' }, correlationId: 'review',
        createdAt: '2026-12-17T09:00:00Z', updatedAt: '2026-12-17T09:00:00Z', version, attempts: 0, history: [], state,
        ...(state === 'cancelled' && { terminalReason: 'cancelled_by_user' }),
    });
    let currentTask: TaskStateData | null = task(options.cancelled ? 'cancelled' : 'processing');
    const applyDisposition = (winner: TerminalWinner) => {
        currentTask = winner === 'missing' ? null : task(winner === 'changed' ? 'processing' : winner, 2);
    };
    const timestamp = '2026-12-17T10:00:00Z';
    const installReplacement = async () => {
        const recorded = currentTask!;
        const entry = { state: recorded.state, timestamp, reason: 'replacement', metadata: { [REVIEW_SETTLEMENT_ID]: 'replacement-marker' } };
        if (options.replacement !== 'SQLite only') currentTask = { ...recorded, version: (recorded.version ?? 0) + 1, history: [...recorded.history, entry] };
        await core.db('task_history').insert({ task_id: taskId, state: entry.state, timestamp, metadata: JSON.stringify(entry.metadata) });
    };
    duringContinuation = options.replacement === 'during continuation' || options.replacement === 'SQLite only' ? installReplacement : undefined;
    const recordState = async (state: TaskState, metadata: UpdateMetadata) => {
        states.push({ state, metadata });
        currentTask = { ...task(state, (currentTask?.version ?? 0) + 1), history: [...(currentTask?.history ?? []), {
            state, timestamp, reason: metadata.reason ?? '', metadata: metadata.historyMetadata,
        }] };
        if (state !== 'processing') await core.db('task_history').insert({
            task_id: taskId, state, timestamp, metadata: JSON.stringify(metadata.historyMetadata),
        });
        return currentTask;
    };
    const result = await executeReviewProcessing({
        job: { id: 'job', data: { commandMode: 'review', ...(options.ultrafix && { ultrafixMeta: { goal: 8, maxCycles: 5, workEpoch: 1, reviewPanelSize: options.reviewPanelSize } }) } },
        context: { repoOwner: 'acme', repoName: 'widgets', pullRequestNumber: 42, correlationId: 'review', correlatedLogger: { info() {}, warn() {}, error() {}, debug() {} } },
        taskId, llm: null, redisClient: { get: async () => null }, state: {}, isCurrentPRLease,
        stateManager: {
            updateTaskState: async (_id: string, state: TaskState, metadata: UpdateMetadata) => {
                if (options.winner && state !== 'processing') { applyDisposition(options.winner); return currentTask; }
                return options.cancelled ? currentTask : recordState(state, metadata);
            },
            updateTaskStateIfCurrentDetailed: async (_id: string, expected: TaskStateExpectation, state: TaskState, metadata: UpdateMetadata) => {
                assert.deepEqual(expected, core.taskStateExpectation(currentTask!));
                // Lost compare-and-set: a different transition won before this job wrote.
                if (options.winner) { applyDisposition(options.winner); return null; }
                const next = await recordState(state, metadata);
                if (options.replacement === 'before continuation') await installReplacement();
                return { state: next, publication: { historyPersisted: !options.partialPublication, eventPublished: true, errors: [] } };
            },
            updateHistoryMetadata: async (_id: string, state: string, metadata: Record<string, unknown>, expected?: { key: string; value: string }) => {
                const latest = currentTask?.history.at(-1);
                if (!expected || currentTask?.state === state && latest?.state === state && latest.metadata?.[expected.key] === expected.value) {
                    historyPatches.push({ state, metadata });
                }
                return currentTask;
            },
            getTaskState: async () => currentTask,
        },
        validatePRAndComments: async () => options.skipped ? { skip: true, reason: 'already_processed' }
            : { skip: false, prData, unprocessedComments: [{ id: 123, body: '/review', author: 'owner', type: 'issue' }] },
    } as unknown as ExecuteReviewParams);
    return { result, states, historyPatches, ownershipReadCount, terminal: states.findLast(entry => entry.state !== 'processing') };
}

test('all failed reviewers fail the job and task, preserving failure evidence, notifications and Ultrafix accounting', async () => {
    await core.db('task_history').insert({ task_id: 'review-task', state: 'completed', timestamp: '2026-12-17T09:00:00Z', metadata: '{"previous":true}' });
    const secret = `ghp_${'a'.repeat(36)}`;
    const error = `Runner declined the review: Authorization: Bearer ${secret}`;
    const { result, terminal, historyPatches } = await run([bad('claude-opus-5-5', error, 200), bad('claude-sonnet-5', 'The review timed out')], { ultrafix: true });
    assert.equal(result.status, 'failed');
    assert.equal(result.reviewsPosted, 0);
    assert.equal(result.reviewsFailed, 2);
    assert.equal(terminal?.state, 'failed');
    assert.match(terminal!.metadata.reason!, /0 of 2 reviews posted; claude:claude-opus-5-5 failed: Runner refused the request/);
    assert.match(terminal!.metadata.reason!, /claude:claude-sonnet-5 failed: The review timed out/);
    assert.equal(terminal!.metadata.error?.message, terminal!.metadata.reason);
    assert.equal(result.reason, terminal!.metadata.reason);
    assert.equal(terminal!.metadata.historyMetadata?.notificationRecap, '2 reviewers failed');
    assert.equal(terminal!.metadata.historyMetadata?.notificationSummary, undefined);
    assert.ok(!JSON.stringify({ terminal, result }).includes(secret));
    assert.ok(!buildReviewErrorComment({ agentAlias: 'claude', label: 'Claude', model: 'claude-opus-5-5' }, error).includes(secret));
    assert.match(patched[0], /Posted 0 reviews, 2 failed/);
    assert.ok(patched[0].includes(buildWorkEvidenceMarker('failed', [123])!));
    assert.deepEqual(scoreRows, [[]]);
    assert.deepEqual(verdicts, [null]);
    assert.equal(continuations.length, 1);
    assert.deepEqual(continuations[0].currentReviewCommentIds, []);
    assert.equal(continuations[0].currentReviewResultCount, 2);
    assert.equal(historyPatches.at(-1)?.state, 'failed');
    assert.equal(historyPatches.at(-1)?.metadata.ultrafixOutcome, 'failed');
    const history = await core.db('task_history').where({ task_id: 'review-task' }).orderBy('timestamp');
    assert.deepEqual(JSON.parse(history[0].metadata), { previous: true });
    assert.equal(history[1].state, 'failed');
    assert.equal(JSON.parse(history[1].metadata).ultrafixOutcome, 'failed');
});

test('mixed results complete with the failed reviewer named and preserve the usable review score and recap', async () => {
    const { result, terminal } = await run([good('gpt-6-astra', 300), bad('claude-opus-5-5', 'Runner refused the request')]);
    assert.deepEqual(result, { status: 'complete', taskStateFinalization: 'review_processor', pullRequestNumber: 42, reviewsPosted: 1, reviewsFailed: 1 });
    assert.equal(terminal?.state, 'completed');
    assert.equal(terminal!.metadata.reason, '1 of 2 reviews posted; claude:claude-opus-5-5 failed: Runner refused the request');
    assert.equal(terminal!.metadata.historyMetadata?.notificationRecap, 'Score 9/10 · 0 issues found · 1 reviewer failed');
    assert.match(String(terminal!.metadata.historyMetadata?.notificationSummary), /Looks good/);
    assert.ok(patched[0].includes(buildWorkEvidenceMarker('completed', [123])!));
    assert.equal(scoreRows[0].length, 1);
    assert.equal(verdicts[0]?.state, 'failure');
});

test('all posted job keeps its existing successful result and reason', async () => {
    const { result, terminal } = await run([good('gpt-6-astra', 300), good('gpt-6-sol', 301)]);
    assert.deepEqual(result, { status: 'complete', taskStateFinalization: 'review_processor', pullRequestNumber: 42, reviewsPosted: 2, reviewsFailed: 0 });
    assert.equal(terminal?.state, 'completed');
    assert.equal(terminal!.metadata.reason, 'Review processing completed successfully');
    assert.equal(scoreRows[0].length, 2);
    assert.equal(verdicts[0]?.state, 'success');
});

test('a configured two-seat panel with one clean score cannot publish a successful receipt or goal', async () => {
    const { result, terminal } = await run([good('gpt-6-astra', 300)], { ultrafix: true, reviewPanelSize: 2 });
    assert.equal(result.reviewsPosted, 1);
    assert.equal(result.reviewsFailed, 1);
    assert.match(patched[0], /Posted 1 review, 1 failed/);
    assert.equal(terminal?.metadata.historyMetadata?.reviewedHead, prData.data.head.sha);
    assert.equal(scoreRows[0][0].goalReached, false);
    assert.equal(scoreRows[0][0].headSha, prData.data.head.sha);
    assert.equal(verdicts[0]?.state, 'failure');
    assert.deepEqual(continuations[0].currentReviewCommentIds, [300]);
    assert.equal(continuations[0].currentReviewResultCount, 2);
    assert.equal(continuations[0].currentReviewPanelComplete, false);
    assert.equal(continuations[0].reviewedHead, prData.data.head.sha);
});

test('wrong, case-duplicate and repeated comment evidence cannot fill another assigned reviewer seat', async () => {
    const first = good('gpt-6-astra', 301);
    const second = good('gpt-6.2-astra', 302);
    const assignments = [first.assignment, second.assignment];
    for (const extra of [
        { ...good('GPT-6-ASTRA', 303), assignment: { ...first.assignment, agentAlias: 'CODEX' } },
        good('unassigned', 303),
        { ...second, ...githubFixture(301) },
    ]) {
        const { result } = await run([first, extra], { ultrafix: true, reviewPanelSize: 2, assignments });
        assert.ok(Number(result.reviewsFailed) > 0);
        assert.equal(Number(result.reviewsPosted) + Number(result.reviewsFailed), 2);
        assert.equal(continuations[0].currentReviewPanelComplete, false);
        assert.ok(!scoreRows[0].some(row => row.goalReached));
        assert.notEqual(verdicts[0]?.state, 'success');
        assert.equal(continuations[0].currentReviewResultCount, 2);
    }
});

test('provider-success output rejected by review publication is failed for the task, not the provider evidence', async () => {
    const unusable = { ...good('gpt-6-astra', 300), analysisResult: { ...good('gpt-6-astra', 300).analysisResult, response: '' },
        commentBody: '<!-- propr:ai-review model="gpt-6-astra" error="true" -->' };
    const { result, terminal } = await run([unusable]);
    assert.equal(result.status, 'failed');
    assert.equal(terminal?.state, 'failed');
    assert.match(terminal!.metadata.reason!, /codex:gpt-6-astra failed: The review output could not be published/);
    assert.equal(terminal!.metadata.historyMetadata?.notificationRecap, '1 reviewer failed');
    assert.equal(terminal!.metadata.historyMetadata?.notificationSummary, undefined);
    assert.deepEqual(terminal!.metadata.historyMetadata?.reviewResults, [{
        model: 'gpt-6-astra', label: 'gpt-6-astra', success: false, ...githubFixture(300), error: 'The review output could not be published.',
    }]);
    assert.ok(patched[0].includes(buildWorkEvidenceMarker('completed', [123])!));
    assert.deepEqual(scoreRows, [[]]);
});

test('empty, skipped, and cancelled jobs never turn into provider failure', async () => {
    const empty = await run([]);
    assert.deepEqual(empty.result, { status: 'complete', taskStateFinalization: 'review_processor', pullRequestNumber: 42, reviewsPosted: 0, reviewsFailed: 0 });
    assert.equal(empty.terminal?.state, 'completed');
    assert.equal(empty.terminal!.metadata.reason, 'No review results were recorded');
    const skipped = await run([], { skipped: true });
    assert.equal(skipped.result.status, 'skipped');
    assert.equal(skipped.states.length, 0);
    const cancelled = await run([bad('claude-opus-5-5', 'Review interrupted')], { cancelled: true });
    assert.equal(cancelled.result.status, 'cancelled');
    assert.equal(cancelled.terminal, undefined);
    assert.equal(patched.length, 0);
    assert.equal(scoreRows.length, 0);
    assert.equal(continuations.length, 0);
});

test('cancellation winning the final state update still wins the result and skips continuation', async () => {
    const { result } = await run([bad('claude-opus-5-5', 'Review interrupted')], { ultrafix: true, winner: 'cancelled' });
    assert.deepEqual(result, { status: 'cancelled', reason: 'cancelled_by_user', taskStateFinalization: 'review_processor' });
    assert.equal(continuations.length, 0);
});

for (const winner of ['completed', 'failed', 'missing', 'changed'] as const) {
    test(`a ${winner} terminal-write disposition never records a conflicting result or continues Ultrafix`, async () => {
        const results = winner === 'failed' ? [good('gpt-6-astra', 300)] : [bad('claude-opus-5-5', 'Runner refused the request')];
        const { result, terminal, historyPatches } = await run(results, { ultrafix: true, winner });
        assert.equal(result.status, winner === 'completed' ? 'complete' : winner === 'failed' ? 'failed' : 'review_settlement_unconfirmed');
        assert.match(result.reason ?? '', winner === 'completed' || winner === 'failed'
            ? /Review task was already (?:completed|failed)/ : /Could not confirm the review task state/);
        assert.equal(result.reviewsPosted, undefined);
        assert.equal(result.reviewsFailed, undefined);
        assert.equal(terminal, undefined);
        assert.equal(historyPatches.filter(patch => patch.state !== 'processing').length, 0);
        assert.equal(continuations.length, 0);
    });
}

test('partial publication of an applied terminal state never continues Ultrafix', async () => {
    const { result, terminal, historyPatches } = await run([good('gpt-6-astra', 300)], { ultrafix: true, partialPublication: true });
    assert.equal(result.status, 'complete');
    assert.equal(terminal?.state, 'completed');
    assert.match(result.reason ?? '', /history or notification publication was incomplete/);
    assert.equal(historyPatches.filter(patch => patch.state !== 'processing').length, 0);
    assert.equal(continuations.length, 0);
});

test('opaque reviewer diagnostics never enter task history, the job receipt, or the public error comment', async () => {
    const basic = Buffer.from('dummy-user:dummy-password').toString('base64');
    const bearer = 'unclassified-opaque-value';
    const apiKey = 'dummy-inline-key';
    const raw = 'arbitrary opaque diagnostic fixture';
    const errors = [
        `Runner refused the request: Authorization: Basic ${basic}`,
        `API Error: HTTP 401 Authorization: Bearer ${bearer}`,
        `Provider refused: API_KEY=${apiKey}`,
        raw,
    ];
    const { result, terminal } = await run(errors.map((error, index) => bad(`fixture-model-${index}`, error)));
    const outputs = JSON.stringify({ result, terminal, publicComments: errors.map(error => buildReviewErrorComment({ agentAlias: 'claude', label: 'Claude', model: 'fixture' }, error)), patched });
    for (const secret of [basic, bearer, apiKey, raw]) assert.ok(!outputs.includes(secret), 'opaque diagnostic escaped');
    assert.match(terminal!.metadata.reason!, /claude:fixture-model-0 failed: Runner refused the request/);
    assert.match(terminal!.metadata.reason!, /claude:fixture-model-1 failed: API Error: HTTP 401/);
});

for (const mode of ['competing metadata', 'reopened for retry'] as const) {
    test(`the worker completion listener leaves ${mode} alone after the review settles`, async () => {
        const lost = mode === 'competing metadata';
        const { result } = await run(lost ? [bad('claude-opus-5-5', 'Runner refused the request')] : [good('gpt-6-astra', 300)],
            lost ? { winner: 'changed' } : {});
        const current: TaskStateData = {
            taskId: 'review-task', issueRef: { number: 42, repoOwner: 'acme', repoName: 'widgets' },
            correlationId: 'new-review', version: 5, createdAt: '2026-12-17T09:00:00Z', updatedAt: '2026-12-17T10:01:00Z',
            state: 'processing', attempts: lost ? 0 : 1, history: [{ state: 'processing', timestamp: '2026-12-17T10:01:00Z', reason: mode }],
        };
        const read = mock.fn(async () => current);
        const write = mock.fn(async () => ({ state: current, publication: { historyPersisted: true, eventPublished: true, errors: [] } }));
        const worker = new EventEmitter();
        const finalizer = attachPRCommentTaskStateFinalizers(worker as never, { getTaskState: read, updateTaskStateIfCurrentDetailed: write } as never);
        worker.emit('completed', { name: 'processPullRequestComment', id: current.taskId }, result);
        await finalizer.close();
        assert.equal(read.mock.calls.length, 0, 'a stale completed event must not reread with fresh authority');
        assert.equal(write.mock.calls.length, 0, 'a stale completed event must not settle the competing attempt');
    });
}

for (const replacement of ['before continuation', 'during continuation', 'SQLite only'] as const) {
    test(`a same-state replacement ${replacement} does not inherit the review's Ultrafix outcome`, async () => {
        const taskId = `replacement: ${replacement}`;
        const { terminal, historyPatches } = await run([good('gpt-6-astra', 300)], { ultrafix: true, replacement, taskId });
        assert.equal(terminal?.state, 'completed');
        const owner = terminal!.metadata.historyMetadata?.[REVIEW_SETTLEMENT_ID];
        assert.equal(typeof owner, 'string');
        assert.equal(continuations.length, replacement === 'before continuation' ? 0 : 1);
        assert.equal(historyPatches.filter(patch => patch.state === 'completed').length, replacement === 'SQLite only' ? 1 : 0);
        const rows = await core.db('task_history').where({ task_id: taskId }).orderBy('history_id');
        assert.equal(rows.length, 2);
        const oldest = JSON.parse(rows[0].metadata);
        const newest = JSON.parse(rows[1].metadata);
        assert.equal(oldest[REVIEW_SETTLEMENT_ID], owner);
        assert.equal(oldest.ultrafixOutcome, replacement === 'SQLite only' ? 'failed' : undefined);
        assert.deepEqual(newest, { [REVIEW_SETTLEMENT_ID]: 'replacement-marker' });
    });
}


test('a Dot review with lost or unverified ownership cannot publish or settle the job, even with other reviewer results', async () => {
    for (const ownershipChecks of [[false, true], ['unavailable', true], [true, false, true]] as Array<Array<boolean | 'unavailable'>>) {
        const { result, terminal, ownershipReadCount } = await run([good('gpt-6', 300), bad('dot-gpt-6.3-astra', 'Dot ownership was not confirmed')], {
            ultrafix: true, dotParticipates: true, ownershipChecks,
        });
        assert.equal(result.status, 'review_settlement_unconfirmed');
        assert.equal(terminal, undefined);
        assert.equal(ownershipReadCount, ownershipChecks.indexOf(true) === 0 ? 2 : 1, 'ownership loss must latch even if a later read would recover');
        assert.equal(metricsRecorded, 0);
        assert.deepEqual([patched, scoreRows, verdicts, continuations], [[], [], [], []]);
    }
});

test('Dot review ownership guards each publication step, without changing live, local-only, or explicit cancel outcomes', async () => {
    const results = [good('gpt-6', 300), good('dot-gpt-6.3-astra', 301)];
    const partial = await run(results, { ultrafix: true, dotParticipates: true, ownershipChecks: [true, true, false] });
    assert.equal(partial.result.status, 'review_settlement_unconfirmed');
    assert.equal(metricsRecorded, 1);
    assert.deepEqual([patched, scoreRows, verdicts, continuations], [[], [], [], []]);
    const live = await run(results, { ultrafix: true, dotParticipates: true, ownershipChecks: [true] });
    assert.equal(live.result.status, 'complete');
    assert.equal(live.result.reviewsPosted, 2);
    assert.equal(continuations.length, 1);
    const local = await run([good('gpt-6', 300)], { ownershipChecks: ['unavailable'] });
    assert.equal(local.result.status, 'complete');
    assert.equal(local.ownershipReadCount, 0, 'non-Dot review does not depend on the new Redis guard');
    const cancelled = await run(results, { cancelled: true, dotParticipates: true, ownershipChecks: [false] });
    assert.equal(cancelled.result.status, 'cancelled');
    assert.equal(cancelled.result.reason, 'cancelled_by_user');
    assert.equal(metricsRecorded, 0);
    assert.deepEqual([patched, scoreRows, verdicts, continuations], [[], [], [], []]);
});
