import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { parseStreamJsonOutput, UsageLimitError } from '../packages/core/src/claude/claudeHelpers.js';
import knex from 'knex';
import { up as createRoutingCursors } from '../packages/core/src/db/migrations/20260830000000_create_synthetic_routing_cursors.js';
import { SyntheticRoutingService, SyntheticPoolExhaustedError, usageLimitRetry } from '../packages/core/src/services/syntheticRoutingService.js';
import { assessSubscriptionWindows } from '../packages/core/src/services/syntheticSubscriptionReadiness.js';
import { isQuotaExhaustionError, isDefaultRetryableError } from '../packages/core/src/utils/retryHandler.js';
import type { Agent, AgentExecutionResult } from '../packages/core/src/agents/types.js';
import type { SyntheticAgentConfig } from '@propr/shared';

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
mock.module('../src/jobs/providerReplacement.js', { namedExports: {
    isAgentExecutionFailure: () => false, prepareProviderReplacement: async () => '', completeProviderReplacement: async () => {},
} });
after(() => core.closeConnection());

const previousBuffer = process.env.REQUEUE_BUFFER_MS;
const previousJitter = process.env.REQUEUE_JITTER_MS;
process.env.REQUEUE_BUFFER_MS = '300000';
process.env.REQUEUE_JITTER_MS = '120000';
const { handleUsageLimitError, handleGenericError } = await import('../src/jobs/errorHandlers.js');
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


type Failure = Error | Partial<AgentExecutionResult>;
const codexLimitText = "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Dec 25th, 2026 1:15 AM (UTC).";
const authFailure = 'Failed to authenticate: OAuth session expired and could not be refreshed';
async function exhaustedPool(failures: [Failure, Failure], flags: { disabled?: boolean; missing?: boolean; cap?: boolean; unknownUsage?: boolean; changedAgent?: boolean; removedModel?: boolean; changedEligibility?: boolean; expiredCap?: boolean } = {}): Promise<SyntheticPoolExhaustedError> {
    const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    try {
        await createRoutingCursors(db);
        const definitions = [ { alias: 'custom-primary', type: 'codex', model: 'gpt-5-mini' }, { alias: 'custom-secondary', type: 'claude', model: 'claude-opus-4-6' } ] as const;
        let eligible = true;
        const agents = definitions.map(({ alias, type, model }, index) => ({
            config: { id: alias, alias, type, enabled: true, configPath: 'fixture', dockerImage: 'fixture', supportedModels: [model], defaultModel: model },
            executeTask: async () => {
                if (index === 1 && flags.changedAgent) agents[0].config.id = 'replacement-agent';
                if (index === 1 && flags.removedModel) agents[0].config.supportedModels = [];
                if (index === 1 && flags.changedEligibility) eligible = false;
                const failure = failures[index];
                if (failure instanceof Error) throw failure;
                return { success: false, error: 'Unknown error', executionTimeMs: 1, logs: '', modifiedFiles: [], modelUsed: model, ...failure };
            },
        } as unknown as Agent));
        const config: SyntheticAgentConfig = { id: 'fixture-pool', alias: 'mixed-pool', enabled: true, defaultModel: 'smart', models: [{
            id: 'smart', enabled: true, strategy: 'round_robin', members: definitions.map(({ alias, model }, index) => ({
                id: `member-${index}`, directAgentAlias: alias, model, enabled: !(index === 1 && flags.disabled), priority: 10 - index,
                ...(index === 1 && (flags.cap || flags.unknownUsage) && { usageLimits: { sessionMaxPercent: 75 } }),
            })),
        }] };
        const router = new SyntheticRoutingService({ database: db, loadSyntheticConfigs: async () => [config],
            getDirectAgent: alias => agents.find(agent => agent.config.alias === alias && !(flags.missing && alias === definitions[1].alias)),
            aliasCapacity: async () => true,
            usageSnapshotProvider: { getSnapshot: async alias => flags.cap ? { directAgentAlias: alias, capturedAt: new Date(), sessionPercent: 80, sessionResetsAt: new Date(clock + (flags.expiredCap ? -60_000 : 40 * 60_000)) } : null },
        });
        try {
            await router.begin({ requestedAgentAlias: config.alias, physicalAgentEligibility: agent => agent.config.alias !== definitions[0].alias || eligible }).executeTask({ worktreePath: '/tmp/unused-fixture-worktree', issueRef: { number: 42, repoOwner: 'fixture', repoName: 'repo' }, prompt: 'offline synthetic fixture', githubToken: 'unused-fixture' });
        } catch (error) {
            assert.ok(error instanceof SyntheticPoolExhaustedError, String(error));
            return error;
        }
        throw new Error('Expected pool exhaustion');
    } finally { await db.destroy(); }
}

async function handlePoolFailure(error: Error) {
    jobs.clear();
    const updates: Array<{ state: string; metadata: unknown }> = [], comments: Array<{ endpoint: string; body: string }> = [], checkpoints: string[] = [];
    await handleJobError(error, { id: 'pr-source', name: 'pr', data: prRef, opts: {}, attemptsMade: 0 } as never, {
        ...prRef, authorsText: 'fixture', unprocessedComments: [], startingWorkComment: { data: { id: 8 } },
        octokit: { request: async (endpoint: string, value: { body: string }) => { comments.push({ endpoint, body: value.body }); } },
        claudeResult: null, correlatedLogger: logger,
        stateManager: { ...stateManager, updateTaskState: async (_id: string, state: string, metadata: unknown) => { updates.push({ state, metadata }); } }, taskId: 'pr-task',
        checkpointUsageLimitRetry: async (stage: string) => { checkpoints.push(stage); },
    } as never);
    return { updates, comments, checkpoints, retries: [...jobs.values()] };
}

test('mixed Codex quota and Claude authentication failure reports both physical reasons and fails without a usage retry', async () => {
    const secret = 'sk-ant-' + 'A'.repeat(40);
    const colored = 'sk-ant-' + '\u001b[31m' + 'B'.repeat(40) + '\u001b[0m';
    const normalizedColored = 'sk-ant-' + 'B'.repeat(40);
    const error = await exhaustedPool([{ error: codexLimitText }, new Error(`${authFailure}; ANTHROPIC_API_KEY=${secret}; ANTHROPIC_API_KEY=${colored}; https://fixture-user:synthetic-secret@example.invalid/`)]);
    assert.match(error.message, /custom-primary:gpt-5-mini .*hit your usage limit/);
    assert.match(error.message, /custom-secondary:claude-opus-4-6 .*OAuth session expired/);
    assert.ok(!JSON.stringify(error).includes(secret));
    assert.ok(!error.message.includes(secret));
    assert.ok(!error.message.includes(normalizedColored));
    assert.ok(!JSON.stringify(error).includes(normalizedColored));
    assert.ok(!error.message.includes('synthetic-secret'));
    assert.equal(error.diagnostics[0].usageLimit?.provider, 'codex');
    assert.equal(error.diagnostics[1].usageLimit, undefined);
    assert.equal(usageLimitRetry(error, true), undefined);
    assert.equal(usageLimitRetry(new Error(error.message), true), undefined);
    assert.equal(isQuotaExhaustionError(error), false);
    assert.equal(isQuotaExhaustionError({ cause: error }), false);
    assert.equal(isQuotaExhaustionError({ name: error.name, message: error.message, diagnostics: error.diagnostics }), false);
    assert.equal(isDefaultRetryableError(error), false);
    const result = await handlePoolFailure(error);
    assert.equal(result.retries.length, 0);
    assert.deepEqual(result.checkpoints, []);
    assert.equal(result.updates[0].state, 'failed');
    assert.equal(result.comments[0].endpoint.startsWith('PATCH'), true);
    assert.match(result.comments[0].body, /OAuth session expired/);
    assert.ok(!result.comments[0].body.includes(secret));
    assert.ok(!result.comments[0].body.includes(normalizedColored));
    assert.doesNotMatch(result.comments[0].body, /Processing Delayed/);
});

test('all-quota pool preserves each provider and waits until the first observed reset', async t => {
    t.mock.method(Date, 'now', () => clock);
    t.mock.method(Math, 'random', () => 0);
    const error = await exhaustedPool([{ error: codexLimitText }, new UsageLimitError('Claude usage limit reached', (clock + 2 * 3600_000) / 1000)]);
    assert.deepEqual(usageLimitRetry(error)?.providers, ['codex', 'claude']);
    assert.equal(usageLimitRetry(error)?.resetTimestamp, (clock + 45 * 60_000) / 1000);
    assert.equal(isQuotaExhaustionError(error), true);
    const result = await handlePoolFailure(error);
    assert.equal(result.retries.length, 1);
    assert.equal(result.retries[0].delay, 50 * 60_000);
    assert.deepEqual(result.checkpoints, ['scheduling', 'scheduled']);
    assert.equal(result.updates.length, 0);
    assert.match(result.comments[0].body, /Processing Delayed.*Codex \(OpenAI\) and Claude/);
    assert.match(result.comments[0].body, /custom-primary:gpt-5-mini \(usage limit reached\)/);
    assert.match(result.comments[0].body, /custom-secondary:claude-opus-4-6 \(usage limit reached\)/);
});

test('known quota plus unavailable, unknown usage, unrelated error, or misleading raw logs is not a quota retry', async () => {
    for (const [failure, flags] of [
        [{ error: 'Network initialization failed while reading usage limit settings' }, {}],
        [{ error: 'Service unavailable', logs: codexLimitText }, {}],
        [{ error: codexLimitText, terminationReason: 'timeout' }, {}],
        [new Error(codexLimitText), { missing: true }],
        [new Error(codexLimitText), { unknownUsage: true }],
    ] as Array<[Failure, Parameters<typeof exhaustedPool>[1]]>) {
        const error = await exhaustedPool([{ error: codexLimitText }, failure], flags);
        assert.equal(usageLimitRetry(error, true), undefined, error.message);
        assert.equal(isQuotaExhaustionError(error), false);
    }
});

test('disabled members do not prevent an otherwise confirmed quota retry; known measured cap does participate', async t => {
    t.mock.method(Date, 'now', () => clock);
    const disabled = await exhaustedPool([{ error: codexLimitText }, new Error(authFailure)], { disabled: true });
    assert.deepEqual(usageLimitRetry(disabled)?.providers, ['codex']);
    const cap = await exhaustedPool([{ error: codexLimitText }, new Error(authFailure)], { cap: true });
    assert.deepEqual(usageLimitRetry(cap)?.providers, ['codex', 'claude']);
    assert.equal(usageLimitRetry(cap)?.resetTimestamp, (clock + 40 * 60_000) / 1000);
});

test('confirmed limit with unknown reset uses the ordinary one-hour retry and keeps the actual member provider', async t => {
    t.mock.method(Date, 'now', () => clock);
    t.mock.method(Math, 'random', () => 0);
    const error = await exhaustedPool([{ error: "You've hit your usage limit. Try again at Dec 25th, 2026 1:15 AM." }, new Error(authFailure)], { disabled: true });
    assert.equal(usageLimitRetry(error)?.resetTimestamp, undefined);
    const result = await handlePoolFailure(error);
    assert.equal(result.retries[0].delay, 65 * 60_000);
    assert.match(result.comments[0].body, /Processing Delayed.*Codex \(OpenAI\)/);
    assert.doesNotMatch(result.comments[0].body, /Claude/);
});


test('a replaced or newly ineligible physical member cannot inherit an older attempted member’s quota evidence', async () => {
    for (const flags of [{ changedAgent: true }, { removedModel: true }, { changedEligibility: true }]) {
        const error = await exhaustedPool([{ error: codexLimitText }, new UsageLimitError('Claude usage limit reached', (clock + 3600_000) / 1000)], flags);
        assert.equal(error.diagnostics[0].usageLimit, undefined);
        assert.equal(error.diagnostics[1].usageLimit?.provider, 'claude');
        assert.equal(usageLimitRetry(error, true), undefined);
    }
});

test('a measured cap that is still reached after its advertised reset uses the bounded hourly fallback', async t => {
    t.mock.method(Date, 'now', () => clock);
    t.mock.method(Math, 'random', () => 0);
    const error = await exhaustedPool([new UsageLimitError('Codex usage limit reached', (clock + 2 * 3600_000) / 1000), new Error(authFailure)], { cap: true, expiredCap: true });
    assert.deepEqual(usageLimitRetry(error)?.providers, ['codex', 'claude']);
    assert.equal(error.diagnostics[1].usageLimit?.resetTimestamp, undefined);
    assert.equal(usageLimitRetry(error)?.resetTimestamp, undefined);
    assert.equal((await handlePoolFailure(error)).retries[0].delay, 65 * 60_000);
});

test('an elapsed typed member reset retains its minimum delay when it is the first useful reset', async t => {
    t.mock.method(Date, 'now', () => clock + 10 * 60_000);
    t.mock.method(Math, 'random', () => 0);
    const limit = Object.assign(new UsageLimitError('Claude usage limit reached', clock / 1000), { minimumRetryDelayMs: 15_000 });
    const error = await exhaustedPool([{ error: codexLimitText }, limit]);
    assert.equal(usageLimitRetry(error)?.minimumRetryDelayMs, 15_000);
    assert.equal((await handlePoolFailure(error)).retries[0].delay, 15_000);
});


test('genuine wrapped and parenthetical direct provider limit messages retain their legacy retry path', async t => {
    t.mock.method(Date, 'now', () => clock);
    t.mock.method(Math, 'random', () => 0);
    for (const message of [
        'Agent execution failed: You have reached your usage limit. Try again later.',
        "You've hit your usage limit (try again in an hour)",
        'Task failed: The usage limit has been reached',
        'Error: You’ve reached your usage limit: no credits remaining.',
    ]) {
        const error = new Error(message);
        assert.ok(usageLimitRetry(error, true), message);
        const result = await handlePoolFailure(error);
        assert.equal(result.retries.length, 1, message);
        assert.equal(result.retries[0].delay, 65 * 60_000);
    }
    for (const message of [
        "You've hit your usage limit. Failed to authenticate: OAuth session expired",
        "Agent execution failed: You've hit your usage limit. Execution aborted by user",
        'Synthetic pool exhausted for \'fixture:smart\': codex:gpt (You have reached your usage limit)',
    ]) assert.equal(usageLimitRetry(new Error(message), true), undefined, message);
});


test('measured configured windows retry after the latest reliable exceeded reset for each member', t => {
    t.mock.method(Date, 'now', () => clock);
    const session = new Date(clock + 40 * 60_000), weekly = new Date(clock + 86400_000);
    const sample = { directAgentAlias: 'custom-primary', capturedAt: new Date(clock), sessionPercent: 80, weeklyPercent: 95,
        sessionResetsAt: session, weeklyResetsAt: weekly };
    const limits = { sessionMaxPercent: 75, weeklyMaxPercent: 90 };
    assert.deepEqual(assessSubscriptionWindows({ weeklyMaxPercent: 90 }, sample), { refusal: 'weekly usage cap reached', quota: { resetTimestamp: weekly.getTime()/1000 } });
    assert.deepEqual(assessSubscriptionWindows(limits, sample), { refusal: 'session usage cap reached', quota: { resetTimestamp: weekly.getTime()/1000 } });
    assert.deepEqual(assessSubscriptionWindows(limits, { ...sample, weeklyPercent: 5 }), { refusal: 'session usage cap reached', quota: { resetTimestamp: session.getTime()/1000 } });
    for (const changes of [{ weeklyPercent: undefined }, { weeklyResetsAt: undefined }, { weeklyResetsAt: new Date(NaN) }, { weeklyResetsAt: new Date(clock - 60_000) }]) {
        assert.deepEqual(assessSubscriptionWindows(limits, { ...sample, ...changes }), { refusal: 'session usage cap reached', quota: { resetTimestamp: undefined } });
    }
});


test('issue-job mixed pool report does not advertise GitHub token repair or promise automatic retry', async () => {
    const error = await exhaustedPool([{ error: codexLimitText }, new Error('Provider authentication failed: OAuth session expired')]);
    const comments: string[] = [], failures: string[] = [];
    await handleGenericError(error, { id: 'issue-source' } as never, ref as never, {
        octokit: { request: async (endpoint: string, value: { body?: string }) => {
            if (endpoint.startsWith('POST') && value.body) comments.push(value.body);
            return { data: [] };
        } }, correlatedLogger: logger, stateManager: { ...stateManager,
            markTaskFailed: async (_id: string, _error: Error, options: { errorCategory: string }) => failures.push(options.errorCategory),
        }, taskId: 'issue-task', AI_PROCESSING_TAG: 'AI-processing', claudeResult: null, worktreeInfo: undefined,
    } as never);
    assert.deepEqual(failures, ['synthetic_pool_exhausted']);
    assert.equal(comments.length, 1);
    assert.match(comments[0], /Provider authentication failed: OAuth session expired/);
    assert.match(comments[0], /Agent routing or execution/);
    assert.doesNotMatch(comments[0], /GitHub token|automatically retry/i);
});
