import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { parseStreamJsonOutput, UsageLimitError } from '../packages/core/src/claude/claudeHelpers.js';

const jobs = new Map<string, { id: string; name: string; data: Record<string, unknown>; delay: number; getState: () => Promise<string> }>();
const core = await import('@propr/core');
mock.module('@propr/core', { namedExports: {
    ...core,
    issueQueue: {
        add: async (name: string, data: Record<string, unknown>, options: { jobId: string; delay: number }) => {
            const job = { id: options.jobId, name, data, delay: options.delay, getState: async () => 'delayed' };
            jobs.set(job.id, job);
            return job;
        },
        getJob: async (id: string) => jobs.get(id),
    },
} });
mock.module('../src/jobs/prContributionDiscussion.js', { namedExports: { loadOriginalContributionDiscussion: async () => undefined } });
after(() => core.closeConnection());

const previousBuffer = process.env.REQUEUE_BUFFER_MS;
const previousJitter = process.env.REQUEUE_JITTER_MS;
process.env.REQUEUE_BUFFER_MS = '300000';
process.env.REQUEUE_JITTER_MS = '120000';
const { handleUsageLimitError } = await import('../src/jobs/errorHandlers.js');
const { handleJobError } = await import('../src/jobs/prCommentJobUtils.js');
after(() => {
    if (previousBuffer === undefined) delete process.env.REQUEUE_BUFFER_MS;
    else process.env.REQUEUE_BUFFER_MS = previousBuffer;
    if (previousJitter === undefined) delete process.env.REQUEUE_JITTER_MS;
    else process.env.REQUEUE_JITTER_MS = previousJitter;
});

function parsedError(stream: Record<string, unknown>): UsageLimitError {
    try {
        parseStreamJsonOutput({ stdout: JSON.stringify(stream), stderr: '', exitCode: 1, messageTimestamps: new Map() });
    } catch (error) {
        assert.ok(error instanceof UsageLimitError);
        return error;
    }
    throw new Error('Expected usage limit error');
}

const assistantLimit = (text: string) => ({ type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text }] } });
const clock = Date.UTC(2026, 11, 25, 0, 30);
const ref = { repoOwner: 'fixture', repoName: 'repo', number: 42, correlationId: 'fixture-issue', triggeringLabel: 'AI' };
const prRef = { repoOwner: 'fixture', repoName: 'repo', pullRequestNumber: 42, correlationId: 'fixture-pr', branchName: 'fixture', comments: [] };
const logger = { info() {}, warn() {}, error() {} };
const stateManager = { getTaskState: async () => ({ state: 'processing' }), updateTaskState: async () => {} };

async function queuedDelays(error: UsageLimitError): Promise<[number, number]> {
    jobs.clear();
    await handleUsageLimitError(error, { id: 'issue-source', name: 'issue', data: ref } as never, ref as never,
        { octokit: null, correlatedLogger: logger, stateManager, taskId: 'issue-task' } as never);
    assert.equal(jobs.size, 1);
    const issueDelay = [...jobs.values()][0].delay;
    jobs.clear();
    await handleJobError(error, { id: 'pr-source', name: 'pr', data: prRef } as never, {
        ...prRef, authorsText: 'fixture', unprocessedComments: [], octokit: null, startingWorkComment: null,
        claudeResult: null, correlatedLogger: logger, stateManager, taskId: 'pr-task',
    } as never);
    assert.equal(jobs.size, 1);
    return [issueDelay, [...jobs.values()][0].delay];
}

test('real Claude stream and issue/PR queue handlers schedule the elapsed minute promptly and never at zero', async t => {
    t.mock.method(Math, 'random', () => 0);
    let now = clock + 7_000;
    t.mock.method(Date, 'now', () => now);
    const error = parsedError(assistantLimit('Limit reached · resets 12:30am (UTC)'));
    assert.equal(error.resetTimestamp, clock / 1000);
    assert.equal(error.minimumRetryDelayMs, 15_000);
    assert.deepEqual(await queuedDelays(error), [15_000, 293_000]);
    now = clock + 5 * 60_000;
    const atGraceEdge = parsedError(assistantLimit('Limit reached · resets 12:30am (UTC)'));
    assert.equal(atGraceEdge.resetTimestamp, clock / 1000);
    assert.deepEqual(await queuedDelays(atGraceEdge), [15_000, 15_000]);
});

test('real retry handlers keep future, distant-past rollover, explicit dated and numeric reset behavior', async t => {
    t.mock.method(Math, 'random', () => 0);
    t.mock.method(Date, 'now', () => clock + 5 * 60_000);
    for (const [stream, resetTimestamp, delays] of [
        [assistantLimit('Limit reached · resets 12:36am (UTC)'), (clock + 6 * 60_000) / 1000, [60_000, 360_000]],
        [assistantLimit('Limit reached · resets 12:29am (UTC)'), (clock - 60_000 + 86_400_000) / 1000, [86_040_000, 86_340_000]],
        [assistantLimit('Weekly limit reached · resets Dec 25, 12:30am (UTC)'), clock / 1000, [0, 0]],
        [assistantLimit('Session limit hit · resets 12:30am (UTC) · Weekly limit hit · resets Dec 25, 12:30am (UTC)'), clock / 1000, [0, 0]],
        [{ type: 'result', is_error: true, result: `Claude AI usage limit reached|${clock / 1000}` }, clock / 1000, [0, 0]],
        [assistantLimit('Session 99% · resets 12:30am (UTC) · Weekly limit hit · resets Dec 26, 12:30am (UTC)'), (clock + 86_400_000) / 1000, [86_100_000, 86_400_000]],
    ] as const) {
        const error = parsedError(stream);
        assert.equal(error.resetTimestamp, resetTimestamp);
        assert.equal(error.minimumRetryDelayMs, undefined);
        assert.deepEqual(await queuedDelays(error), delays);
    }
});
