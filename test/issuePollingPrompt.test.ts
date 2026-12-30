import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import RedisMock from 'ioredis-mock';
import { UnrecoverableError } from 'bullmq';
import { buildAgentModelLlmLabel, DOT_MODEL_ID, VIBE_MODELS } from '@propr/shared';
import type { Agent, AgentConfig, IssueJobData } from '@propr/core';
import type { RepeatedNotice, RepeatedNoticeTarget } from '../src/jobs/repeatedNoticeComment.js';
import type { ExecutionParams } from '../src/jobs/issueJob/types.js';
import { up as createIssueDispatchLedger } from '../packages/core/src/db/migrations/20261211000000_create_issue_dispatch_ledger.js';
import { DotAgent } from '../packages/core/src/agents/impl/DotAgent.js';
import { projectStockDotAgent } from '../packages/core/src/config/stockDotAgent.js';
import { up as createDotWork } from '../packages/core/src/db/migrations/20261216000000_create_dot_agent_work.js';
import { up as addPlanWorkspace } from '../packages/core/src/db/migrations/20261216010000_add_dot_plan_workspace.js';
import { up as addMergeSnapshot } from '../packages/core/src/db/migrations/20261216020000_add_dot_merge_snapshot.js';
import { up as addSubagentDefaults } from '../packages/core/src/db/migrations/20261216030000_add_dot_subagent_defaults.js';
import { up as addReviewWindow } from '../packages/core/src/db/migrations/20261217233000_add_dot_review_claim_window.js';
import { setPersistedConfig } from './fixtures/persistedConfig.js';

process.env.PROPR_DEMO_MODE = 'true';
const testDir = await mkdtemp(join(tmpdir(), 'propr-poll-prompt-'));
process.env.DB_FILENAME = join(testDir, 'propr.test.sqlite');

const redis = new RedisMock();
const noOp = async () => undefined;
const queued: IssueJobData[] = [];
const queue = {
    getActive: async () => [], getWaiting: async () => [], getJobs: async () => [],
    add: async (_name: string, data: IssueJobData) => { queued.push(JSON.parse(JSON.stringify(data))); },
};
const queues = await import('../packages/core/src/queue/taskQueue.js');
await mock.module('../packages/core/src/queue/taskQueue.js', { namedExports: { ...queues, getIssueQueue: async () => queue } });
const taskIntent = await import('../packages/core/src/services/taskIntent.js');
await mock.module('../packages/core/src/services/taskIntent.js', { namedExports: {
    ...taskIntent,
    restoreIssueTrigger: noOp, settleWithdrawalCleanups: async () => ({ idle: false }), cancelWithdrawnIntent: noOp,
} });
const core = await import('@propr/core');
const { enqueueIssueImplementationJob } = await import('../packages/api/routes/planIssueHelpers.js');
const publishNotice = mock.fn(async (_client: unknown, _target: RepeatedNoticeTarget, _notice: RepeatedNotice) => undefined);
await mock.module('../src/jobs/repeatedNoticeComment.js', { namedExports: { publishRepeatedNotice: publishNotice } });
const { handleDispatchWithDeps, prepareIntakeDispatch } = await import('../src/jobs/issueJobDispatcher.js');
const { scanIssueRepository } = await import('../src/daemon/skippedIssueRecovery.js');
await createIssueDispatchLedger(core.db);
await setPersistedConfig(core.db, 'primary_processing_labels', ['AI']);
await core.loadPrimaryProcessingLabelsFromConfig();
after(async () => {
    await redis.quit();
    await core.closeConnection();
    await rm(testDir, { recursive: true, force: true });
});

const calls: ExecutionParams[] = [];
const read = mock.fn(core.readIssueUpdates);
const poll = (...[target, boundary, options]: Parameters<typeof core.pollIssueUpdates>) =>
    core.pollIssueUpdates(target, boundary, {
        ...options,
        authorization: {
            ignored: async () => [], authorAllowed: () => true, mayWrite: async (_repo, login) => login === 'maintainer',
        },
    });
const retain = mock.fn(noOp);
const direct = mock.fn(noOp);
const postProcess = mock.fn(async (_options: { finishIssueUpdates?: (pr: number) => Promise<void> }) => ({}));
await mock.module('@propr/core', { namedExports: {
    ...core, pollIssueUpdates: poll,
    planIssueIntake: async (detected: Parameters<typeof core.planIssueIntake>[0]) =>
        ({ ...detected, approvedIntakeSpecification: 'Document the new behavior' }),
    isAuthorizedIssueUpdateComment: (...[ref, input, id]: Parameters<typeof core.isAuthorizedIssueUpdateComment>) =>
        core.isAuthorizedIssueUpdateComment(ref, input, id, { ignored: async () => [], authorAllowed: () => true, mayWrite: async () => true }),
    readIssueUpdates: read, retainIssueUpdateDrain: retain, releaseIssueUpdateDrain: noOp, directIssueUpdateToPullRequest: direct,
    materializeSubmissionAttachments: noOp, pushBranch: noOp, updateFileChangesFromWorktree: noOp,
    createWorktreeForIssue: async () => ({ worktreePath: '/worktrees/fix', branchName: 'fix' }),
    loadRepositoryVisualPreviewSettings: async () => ({ enabled: false, types: [] }),
} });
await mock.module('simple-git', { namedExports: { simpleGit: () => ({ revparse: async () => 'base-sha' }) } });
await mock.module('../src/taskReplacement/store.js', { namedExports: { recordPushedBranch: noOp } });
await mock.module('../src/jobs/issueJob/config.js', { namedExports: { redisClient: redis } });
await mock.module('../src/jobs/issueJob/agent.js', { namedExports: {
    executeAgentAndRecordMetrics: async (params: ExecutionParams) => { calls.push(params); return { success: true }; },
} });
await mock.module('../src/jobs/issueJobPostProcessing.js', { namedExports: { performPostProcessing: postProcess } });
const { executeWorktreeOperations } = await import('../src/jobs/issueJob/worktree.js');

const user = { id: 11, login: 'maintainer', type: 'User' };
const label = { name: 'AI' };
const issue = {
    id: 33, number: 42, title: 'Docs', body: 'Initial scope', labels: [label], user,
    html_url: 'https://github.com/example/widgets/issues/42',
    created_at: '2026-01-01T10:00:00Z', updated_at: '2026-01-01T10:10:00Z',
};
const trigger = Date.parse(issue.updated_at);

test('polling rejects an unavailable hashed model without dispatching that issue or blocking its neighbor', async t => {
    const model = VIBE_MODELS.find(item => item.id === 'zai-glm-5-4')!;
    const unavailable: AgentConfig = {
        id: 'mistral-unavailable', alias: 'mistral-research-and-editing-work-account-west-production',
        type: 'vibe', enabled: true, configPath: '/fixture/vibe', dockerImage: 'propr/agent:latest',
        supportedModels: ['zai-glm-5-3'],
    };
    const ready: AgentConfig = { ...unavailable, id: 'mistral-ready', alias: 'mistral-ready', supportedModels: [model.id] };
    const blockedLabel = buildAgentModelLlmLabel('vibe', unavailable.alias, model);
    const readyLabel = buildAgentModelLlmLabel('vibe', ready.alias, model);
    assert.ok(blockedLabel.includes('~'), 'fixture must generate a historical hashed-style model label');
    const registry = core.AgentRegistry.getInstance();
    t.mock.method(registry, 'ensureInitialized', async () => {});
    t.mock.method(registry, 'getAllConfigs', async () => [unavailable, ready]);
    t.mock.method(registry, 'getAllAgents', () => [unavailable, ready].map(config => ({ config }) as Agent));
    await setPersistedConfig(core.db, 'repos_to_monitor', [{ name: 'example/widgets', enabled: true, autoPlanOnIntake: true }]);
    t.after(async () => { await core.db('system_configs').where({ key: 'repos_to_monitor' }).delete(); });
    await setPersistedConfig(core.db, 'agents', [unavailable, ready]);
    t.after(async () => { await core.db('system_configs').where({ key: 'agents' }).delete(); });
    publishNotice.mock.resetCalls();
    await redis.flushall();
    const blockedIssue = { ...issue, id: 330, number: 420, labels: [label, { name: readyLabel }, { name: blockedLabel }] };
    const readyIssue = { ...issue, id: 331, number: 421, labels: [label, { name: readyLabel }] };
    const applied = { id: 501, event: 'labeled', label, actor: user, created_at: issue.updated_at };
    const scan = (issues: (typeof issue)[], timeline = [applied]) => scanIssueRepository({
        paginate: async () => issues,
        request: async () => ({ data: timeline, headers: {} }),
    } as never, 'example/widgets', 'scan', { redis, readBlocker: async () => null });
    await scan([blockedIssue, readyIssue]);
    assert.deepEqual(queued.map(job => job.intakePlanning?.issue.number), [420, 421]);
    assert.deepEqual(queued.map(parent => parent.number), [420, 421]);
    const [blocked, sibling] = queued.splice(0, 2);
    const workerJob = { data: sibling, updateData: async (next: IssueJobData) => { Object.assign(sibling, next); } };
    assert.equal(await prepareIntakeDispatch(workerJob as never), true);
    assert.equal(sibling.intakePlanning, undefined);
    const dispatch = (parent: IssueJobData, liveIssue: typeof issue) => handleDispatchWithDeps({
        id: 'dispatch-' + parent.number, name: 'processGitHubIssue', data: parent, timestamp: trigger + 5000,
        updateData: noOp, attemptsMade: 0, opts: { attempts: 3 },
    } as never, {
        findSubmission: noOp, getAuthenticatedOctokit: async () => ({ request: async () => ({ data: liveIssue }) }),
        withRetry: (fn: () => unknown) => fn(), retryConfigs: { githubApi: {} },
        validateRepositoryInfo: async () => ({ isValid: true }), getAllCustomLabels: async () => [],
        resolveLlmLabel: core.resolveLlmLabel, issueQueue: queue,
    } as never);

    assert.equal(blocked.legacyPollEventId, '501');
    await assert.rejects(dispatch(blocked, blockedIssue), UnrecoverableError);
    assert.equal(queued.length, 0, 'a valid companion model must not trigger partial work on the blocked issue');
    assert.equal(publishNotice.mock.callCount(), 1);
    const [, target, notice] = publishNotice.mock.calls[0].arguments;
    assert.equal(target.issueNumber, blockedIssue.number);
    assert.match(notice.body, /model label.*enabled agent.*model selected/i);
    assert.equal((await dispatch(sibling, readyIssue)).status, 'dispatched');
    assert.equal(queued[0].approvedIntakeSpecification, 'Document the new behavior');
    assert.deepEqual(queued.splice(0).map(job => [job.number, job.agentAlias, job.modelName]), [[421, ready.alias, model.id]]);

    // Advance the debounce only; the original event receipt is still present.
    await redis.expire('issue:dedup:example:widgets:420', 0);
    const fixedIssue = { ...blockedIssue, labels: readyIssue.labels };
    await scan([fixedIssue]);
    assert.equal(queued.length, 0, 'correcting labels must not replay the failed trigger');
    await redis.expire('issue:dedup:example:widgets:420', 0);

    const renewedIssue = { ...fixedIssue, updated_at: '2026-01-01T10:12:00Z' };
    await scan([renewedIssue], [
        applied,
        { ...applied, event: 'unlabeled', id: 502, created_at: '2026-01-01T10:11:00Z' },
        { ...applied, id: 503, created_at: renewedIssue.updated_at },
    ]);
    const retry = queued.shift();
    assert.ok(retry);
    assert.equal(retry.legacyPollEventId, '503');
    assert.equal((await dispatch(retry, renewedIssue)).status, 'dispatched');
    assert.deepEqual(queued.splice(0).map(job => [job.number, job.agentAlias, job.modelName]), [[420, ready.alias, model.id]]);
});

test('AI + llm-dot-astra routes a polled issue and the resulting PR label to the Dot execute queue', async t => {
    const repository = 'example/widgets';
    // No saved coding agents: the OAuth grant projects a stock account.
    await core.db('system_configs').where({ key: 'agents' }).delete();
    const [stock] = projectStockDotAgent([], [{ name: repository, enabled: true }], [], { oauthRegistered: true });
    const dot = { ...stock, alias: 'team-dot' }; // exercise a non-stock alias in the generated PR label

    await createDotWork(core.db);
    await addPlanWorkspace(core.db);
    await addMergeSnapshot(core.db);
    await addSubagentDefaults(core.db);
    await addReviewWindow(core.db);
    const dotQueue = new core.DotAgentQueue(core.db);
    const registry = core.AgentRegistry.getInstance();
    const retire = AbortSignal.timeout(6000);
    const claimed: Array<{ kind: string; model: string; baseSha?: string; issueNumber?: number; prNumber?: number }> = [];
    const agent = new DotAgent(dot, {
        queue: dotQueue, now: Date.now, workerConfigured: repo => repo === repository,
        stopCheck: () => ({ check: async () => retire.throwIfAborted(), close: async () => {} }),
        wait: async () => {
            const work = await dotQueue.claim(repository, 'fixture-worker');
            assert.ok(work);
            claimed.push(work);
            assert.ok(await dotQueue.complete(repository, 'fixture-worker', work.id, work.lease, {
                status: 'succeeded', summary: 'Handled by Dot.',
            }));
        },
    });
    const local = { config: { alias: 'claude', type: 'claude', enabled: true, supportedModels: ['claude-opus-5-5'] } };
    t.mock.method(registry, 'ensureInitialized', async () => {});
    t.mock.method(registry, 'getAllAgents', () => [local, agent]);
    t.mock.method(registry, 'getAgentByAlias', (alias: string) => [local, agent].find(candidate => candidate.config.alias === alias));
    t.mock.method(registry, 'getDefaultAgent', () => local);

    await redis.flushall();
    const liveIssue = { ...issue, id: 880, number: 880, labels: [label, { name: 'llm-dot-astra' }] };
    const applied = { id: 881, event: 'labeled', label, actor: user, created_at: issue.updated_at };
    await scanIssueRepository({
        paginate: async () => [liveIssue], request: async () => ({ data: [applied], headers: {} }),
    } as never, repository, 'scan-dot', { redis, readBlocker: async () => null });
    const parent = queued.shift();
    assert.ok(parent);
    const dispatch = (data: IssueJobData, persistMatrix?: (children: { data: IssueJobData }[]) => Promise<void>) =>
        handleDispatchWithDeps({
            id: 'dispatch-dot', name: 'processGitHubIssue', data, timestamp: trigger + 5000,
            updateData: noOp, attemptsMade: 0, opts: { attempts: 3 },
        } as never, {
            findSubmission: noOp, getAuthenticatedOctokit: async () => ({ request: async () => ({ data: liveIssue }) }),
            withRetry: (fn: () => unknown) => fn(), retryConfigs: { githubApi: {} },
            validateRepositoryInfo: async () => ({ isValid: true }), getAllCustomLabels: async () => [],
            resolveLlmLabel: core.resolveLlmLabel, issueQueue: queue, persistMatrix,
        } as never);
    assert.equal((await dispatch(parent)).status, 'dispatched');
    const child = queued.shift();
    assert.ok(child);
    assert.deepEqual([child.agentAlias, child.modelName], ['team-dot', DOT_MODEL_ID]);

    const durable: IssueJobData[] = [];
    assert.equal((await dispatch({ ...parent, legacyPollEventId: undefined, durableTriggerEventId: '881' }, async children => {
        durable.push(...children.map(c => c.data));
    })).status, 'dispatched');
    assert.deepEqual(durable.map(c => [c.agentAlias, c.modelName]), [['team-dot', DOT_MODEL_ID]]);

    const worktreePath = await mkdtemp(join(testDir, 'dot-worktree-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: worktreePath, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture', '--allow-empty');
    const baseSha = git('rev-parse', 'HEAD');
    const run = async (target: { agentAlias: string; model: string }, prNumber?: number) => {
        const selected = registry.getAgentByAlias(target.agentAlias);
        assert.equal(selected, agent);
        assert.ok(selected);
        const result = await selected.executeTask({
            worktreePath, issueRef: { repoOwner: 'example', repoName: 'widgets', number: 880 },
            model: target.model, prNumber, prompt: 'Update the fixture documentation.', githubToken: '',
        });
        assert.equal(result.success, true, result.error);
    };
    await run({ agentAlias: child.agentAlias!, model: child.modelName! });
    const { getPullRequestModelLabel } = await import('../src/jobs/issueJobHelpers.js');
    const { extractModelLabelToken } = await import('../src/jobs/prModelLabelUtils.js');
    const { resolvePRCommentAdmissionAgent } = await import('../src/jobs/prCommentAgentUtils.js');
    const prLabel = getPullRequestModelLabel(child, child.modelName!);
    assert.equal(prLabel, `llm-team-dot~${DOT_MODEL_ID}`);
    const followupToken = extractModelLabelToken([{ name: prLabel }]);
    await run(await resolvePRCommentAdmissionAgent(followupToken, core.logger, []), 882);
    assert.deepEqual(claimed.map(item => [item.kind, item.model, item.baseSha, item.issueNumber, item.prNumber]), [
        ['execute', 'gpt-6.3-astra', baseSha, 880, undefined],
        ['execute', 'gpt-6.3-astra', baseSha, 880, 882],
    ]);

    // A disabled Dot alias owns the exact trigger even when a shorter live
    // local alias could otherwise interpret it as a model suffix.
    const team = { ...local, config: { ...local.config, alias: 'team' } };
    t.mock.method(registry, 'getAllAgents', () => [team]);
    t.mock.method(registry, 'getAllConfigs', async () => [team.config, { ...dot, enabled: false }]);
    liveIssue.labels = [label, { name: 'llm-team-dot' }];
    await setPersistedConfig(core.db, 'agents', [{ ...dot, enabled: false }]);
    t.after(async () => { await core.db('system_configs').where({ key: 'agents' }).delete(); });
    await assert.rejects(dispatch({ ...parent, legacyPollEventId: undefined, legacyProcessingMarkers: undefined }), UnrecoverableError);
    assert.equal(queued.length, 0, 'unavailable exact Dot alias must not launch Claude');
    const exactAliasToken = extractModelLabelToken([{ name: 'llm-team-dot' }]);
    await assert.rejects(resolvePRCommentAdmissionAgent(exactAliasToken, core.logger, []), /model label.*enabled agent/);
});

// A known trigger keeps its intake policy even on a worker with different settings.
// The API bypasses detection, so only then must dispatch use the configured mode.
for (const [intake, mode, events] of [
    ['polling', 'direct_webhook', false],
    ['polling with skips', 'routing_websocket', false],
    ['webhook recovery', 'polling', true],
    ['webhook', 'polling', true],
    ['webhook command', 'polling', true],
    ['API', ' PoLLiNg ', false],
    ['API', 'direct_webhook', true],
    ['API', 'routing_websocket', true],
    ['API', undefined, true],
] as const) {
    const behavior = events ? 'freezes the boundary body and gates new comments on authorized intake'
        : 'keeps the original polling snapshot and fails closed if reconciliation is unavailable';
    test(`${intake} on ${mode ?? 'default'}: ${behavior}`, async t => {
        const originalMode = process.env.GITHUB_EVENT_INTAKE_MODE;
        t.after(() => {
            if (originalMode === undefined) delete process.env.GITHUB_EVENT_INTAKE_MODE;
            else process.env.GITHUB_EVENT_INTAKE_MODE = originalMode;
        });
        if (mode === undefined) delete process.env.GITHUB_EVENT_INTAKE_MODE;
        else process.env.GITHUB_EVENT_INTAKE_MODE = mode;
        await redis.flushall();
        read.mock.resetCalls();
        retain.mock.resetCalls();
        const github = {
            paginate: async () => [issue],
            request: async () => ({ data: [{ id: 501, event: 'labeled', label, actor: user, created_at: issue.updated_at }], headers: {} }),
        };
        if (intake === 'API') {
            await enqueueIssueImplementationJob({ owner: 'example', repo: 'widgets', issueNumber: issue.number,
                userId: String(user.id), triggeringLabel: label.name });
        } else if (intake === 'webhook command') {
            // Commands are event-bound and carry the body and time of their issue_comment delivery.
            await queue.add('processGitHubIssue', { repoOwner: 'example', repoName: 'widgets', number: issue.number,
                userId: String(user.id), triggeringLabel: label.name, pollingOnly: false, correlationId: 'command',
                issueBodySnapshot: { body: issue.body }, issueUpdatesSince: trigger });
        } else if (intake === 'webhook') {
            await core.processDetectedIssue({
                id: issue.id, number: issue.number, title: issue.title, url: issue.html_url, labels: [label.name],
                repoOwner: 'example', repoName: 'widgets', triggeredBy: user.login, source: 'webhook',
                createdAt: issue.created_at, updatedAt: issue.updated_at, issueBodySnapshot: { body: issue.body },
            }, 'trigger', redis);
        } else {
            await scanIssueRepository(github as never, 'example/widgets', 'scan', {
                redis, readBlocker: async () => null, onlySkipped: intake === 'webhook recovery',
                skipped: intake === 'polling' ? undefined : new Map([[42, ['skip']]]),
            });
        }
        const parent = queued.shift();
        assert.ok(parent);
        const dispatch = { id: 'dispatch', name: 'processGitHubIssue', data: parent, timestamp: trigger + 5000, updateData: noOp };
        let saved: IssueJobData | undefined;
        let dispatchBody = 'Dispatch scope';
        const deps = {
            saveDispatchData: async (_job: unknown, data: IssueJobData) => { saved = structuredClone(data); },
            findSubmission: noOp, getAuthenticatedOctokit: async () => ({ request: async () => ({ data: { ...issue, body: dispatchBody } }) }),
            withRetry: (fn: () => unknown) => fn(), retryConfigs: { githubApi: {} },
            validateRepositoryInfo: async () => ({ isValid: true }), getAllCustomLabels: async () => [],
            resolveDefaultAgentForDispatcher: async () => ({ agentAlias: 'agent', modelToUse: 'model' }), issueQueue: queue,
        };
        await handleDispatchWithDeps(dispatch as never, deps as never);
        const child = queued.shift();
        assert.ok(child);
        assert.ok(saved);
        // Retry the same dispatch on a worker configured for the other mode.
        // Neither the updated body nor the new mode may change its boundary.
        process.env.GITHUB_EVENT_INTAKE_MODE = events ? 'polling' : 'direct_webhook';
        dispatchBody = 'Changed between attempts';
        await handleDispatchWithDeps({ ...dispatch, data: saved } as never, deps as never);
        const retried = queued.shift();
        assert.ok(retried);
        assert.equal(retried.pollingOnly, !events);
        assert.deepEqual(retried.issueBodySnapshot, child.issueBodySnapshot);
        assert.equal(retried.issueUpdatesSince, child.issueUpdatesSince);
        const comments = [
            { id: 1, user, body: 'Before', created_at: issue.created_at },
            { id: 2, user, body: 'While queued', created_at: '2026-01-01T10:11:00Z' },
            { id: 3, user: { login: 'build[bot]', type: 'Bot' }, body: 'Build', created_at: '2026-01-01T10:12:00Z' },
        ];
        await executeWorktreeOperations({
            job: { updateProgress: noOp, timestamp: trigger + 10_000 },
            context: { issueRef: child, taskId: 'task-42', correlatedLogger: core.logger, stateManager: { getTaskState: noOp } },
            octokit: { request: async () => ({ data: comments, headers: {} }) },
            currentIssueData: { data: { ...issue, body: 'Live scope', body_html: '<p>Live scope</p>' } },
            repoValidation: { isValid: true }, githubToken: { token: 'test' },
        } as never);
        assert.equal(calls.length, 1);
        const { currentIssueData, issueComments } = calls.shift()!;
        const boundAtDispatch = intake === 'API';
        const boundaryBody = boundAtDispatch ? 'Dispatch scope' : issue.body;
        assert.deepEqual({ body: currentIssueData.data.body, html: currentIssueData.data.body_html, comments: issueComments.map(c => c.body) },
            { body: boundaryBody, html: undefined, comments: ['Before'] });
        assert.equal(child.issueUpdatesSince, boundAtDispatch ? dispatch.timestamp : trigger);
        assert.deepEqual(child.issueBodySnapshot, { body: boundaryBody });
        assert.equal(read.mock.callCount(), 2);
        assert.equal(retain.mock.callCount(), 1);
    });
}

for (const state of ['runtime_unavailable', 'ready'] as const) {
    test(`a worker opening a PR during ${state} retains late updates and only routes them when ready`, async () => {
        await redis.flushall();
        direct.mock.resetCalls();
        const { processIssueUpdate, ISSUE_UPDATE_REDIRECTS_KEY } = await import('../packages/core/src/webhook/issueUpdates.js');
        const issueRef = { repoOwner: 'example', repoName: 'widgets', number: issue.number, issueUpdatesSince: trigger };
        await core.publishAgentIntakeReadiness(redis, 'test', 'ready');
        postProcess.mock.mockImplementationOnce(async ({ finishIssueUpdates }) => {
            // Intake changes after the last agent checkpoint but before the worker publishes the PR pointer.
            await core.publishAgentIntakeReadiness(redis, 'test', state);
            const payload = {
                repository: { owner: { login: issueRef.repoOwner }, name: issueRef.repoName },
                issue: { ...issue, state: 'open' }, sender: user, action: 'created',
                comment: { id: 45, user, body: 'After the checkpoint', created_at: '2026-01-01T10:11:00Z' },
            };
            await processIssueUpdate(payload as never, 'after-checkpoint', {
                redis, triggers: async () => ['AI'], ignored: async () => [], authorAllowed: () => true, mayWrite: async () => true,
            });
            await finishIssueUpdates?.(65);
            return { postProcessingResult: { pr: { number: 65 } } };
        });
        await executeWorktreeOperations({
            job: { updateProgress: noOp, timestamp: trigger },
            context: { issueRef, taskId: 'task-42', correlatedLogger: core.logger, stateManager: { getTaskState: noOp } },
            octokit: { request: async () => ({ data: [], headers: {} }) },
            currentIssueData: { data: issue }, repoValidation: { isValid: true }, githubToken: { token: 'test' },
        } as never);
        assert.equal(await redis.hlen(ISSUE_UPDATE_REDIRECTS_KEY), 1);
        assert.equal(direct.mock.callCount(), state === 'ready' ? 1 : 0);
    });
}

for (const pollingOnly of [true, false]) {
    test('real worker checkpoints on ' + (pollingOnly ? 'a polling job' : 'an event job resumed in polling mode'), async t => {
        const originalMode = process.env.GITHUB_EVENT_INTAKE_MODE;
        t.after(() => {
            if (originalMode === undefined) delete process.env.GITHUB_EVENT_INTAKE_MODE;
            else process.env.GITHUB_EVENT_INTAKE_MODE = originalMode;
        });
        process.env.GITHUB_EVENT_INTAKE_MODE = 'polling';
        await redis.flushall();
        calls.length = 0;
        direct.mock.resetCalls();
        const issueRef = { repoOwner: 'example', repoName: 'widgets', number: issue.number, issueUpdatesSince: trigger,
            pollingOnly, issueBodySnapshot: { body: issue.body } };
        const actor = { __typename: 'User', login: user.login };
        const editedAt = '2026-01-01T10:11:00Z';
        const secondEdit = '2026-01-01T10:12:00Z';
        const revision = { editor: actor, editedAt, deletedAt: null };
        let publishing = false;
        const phases: string[] = [];
        const graphql = async () => {
            const edited = calls.length > 0;
            const nodes = edited ? [revision, { ...revision, editedAt: secondEdit }] : [revision];
            const comments = [
                { fullDatabaseId: '51', body: 'During implementation', createdAt: '2026-01-01T10:13:00Z' },
                { fullDatabaseId: '52', body: 'At publication', createdAt: '2026-01-01T10:14:00Z' },
            ].slice(0, publishing ? 2 : calls.length >= 2 ? 1 : 0);
            return { repository: { issue: { body: edited ? 'During planning' : 'While queued',
                editor: actor, state: 'OPEN', lastEditedAt: edited ? secondEdit : editedAt,
                userContentEdits: { totalCount: nodes.length, nodes },
                timelineItems: { pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: comments.map(comment => ({ ...comment, author: actor, lastEditedAt: null })) },
            } } };
        };
        postProcess.mock.mockImplementationOnce(async ({ finishIssueUpdates }) => {
            publishing = true;
            await finishIssueUpdates?.(65);
            return { postProcessingResult: { pr: { number: 65 } } };
        });
        await core.publishAgentIntakeReadiness(redis, 'test', 'ready');
        await executeWorktreeOperations({
            job: { updateProgress: noOp, timestamp: trigger },
            context: { issueRef, taskId: 'task-42', correlatedLogger: core.logger, correlationId: 'test',
                stateManager: { getTaskState: async () => ({ state: 'running' }),
                    updateTaskStateIfCurrent: async (_id: string, _state: unknown, _next: string, data: { historyMetadata: { phase: string } }) =>
                        phases.push(data.historyMetadata.phase) } },
            octokit: { graphql, request: async () => ({ data: [], headers: {} }) },
            currentIssueData: { data: { ...issue, body: 'Unauthorized live snapshot' } },
            repoValidation: { isValid: true }, githubToken: { token: 'test' },
        } as never);
        assert.equal(calls.length, 3);
        assert.equal(calls[0].currentIssueData.data.body, issue.body);
        assert.match(calls[0].issueUpdatePrompt ?? '', /While queued/);
        assert.match(calls[1].issueUpdatePrompt ?? '', /During planning/);
        assert.match(calls[2].issueUpdatePrompt ?? '', /During implementation/);
        assert.deepEqual(phases, ['initial_prompt', 'continuation', 'continuation']);
        assert.equal(direct.mock.callCount(), 1);
        assert.equal((direct.mock.calls[0].arguments as unknown as Parameters<typeof core.directIssueUpdateToPullRequest>)[2].update.text, 'At publication');
        assert.equal(queued.length, 0);
    });
}

test('WebSocket worker publishes before a switch to polling; only new issue comments are redirected', async t => {
    const originalMode = process.env.GITHUB_EVENT_INTAKE_MODE;
    t.after(() => {
        if (originalMode === undefined) delete process.env.GITHUB_EVENT_INTAKE_MODE;
        else process.env.GITHUB_EVENT_INTAKE_MODE = originalMode;
    });
    process.env.GITHUB_EVENT_INTAKE_MODE = 'routing_websocket';
    await redis.flushall();
    calls.length = 0;
    const issueRef = { repoOwner: 'example', repoName: 'widgets', number: issue.number, issueUpdatesSince: trigger,
        pollingOnly: false, issueBodySnapshot: { body: issue.body } };
    const existing = { id: 33, user, body: 'In the initial prompt', created_at: issue.updated_at };
    let reads = 0;
    const graphql = async () => {
        reads++;
        const comments = [existing, { id: 34, user, body: 'After the switch', created_at: '2026-01-01T10:13:00Z' }];
        return { repository: { issue: { body: issue.body, state: 'OPEN',
            timelineItems: { pageInfo: { hasNextPage: false, endCursor: null },
                nodes: comments.map(c => ({ fullDatabaseId: String(c.id), author: { __typename: 'User', login: user.login },
                    createdAt: c.created_at, body: c.body, lastEditedAt: null })) },
        } } };
    };
    postProcess.mock.mockImplementationOnce(async ({ finishIssueUpdates }) => {
        await finishIssueUpdates?.(65);
        return { postProcessingResult: { pr: { number: 65 } } };
    });
    await executeWorktreeOperations({
        job: { updateProgress: noOp, timestamp: trigger },
        context: { issueRef, taskId: 'task-42', correlatedLogger: core.logger, correlationId: 'test', stateManager: { getTaskState: noOp } },
        octokit: { graphql, request: async () => ({ data: [existing], headers: {} }) },
        currentIssueData: { data: issue }, repoValidation: { isValid: true }, githubToken: { token: 'test' },
    } as never);
    assert.equal(reads, 0);
    assert.deepEqual(calls[0].issueComments.map(c => c.id), [33]);
    process.env.GITHUB_EVENT_INTAKE_MODE = 'polling';
    await core.pollPublishedIssueUpdates({ owner: 'example', repo: 'widgets' }, 65, {
        github: { graphql: graphql as never }, redis, correlationId: 'test', report: assert.fail,
        authorization: { ignored: async () => [], authorAllowed: () => true, mayWrite: async () => true },
    });
    assert.equal(reads, 1);
    const notices: string[] = [];
    await core.settleIssueUpdateRedirects(redis, { route: async (_target, pr, update) => { notices.push(pr + ':' + update.text); return true; } });
    assert.deepEqual(notices, ['65:After the switch']);
    assert.equal(calls.length, 1);
    assert.equal(queued.length, 0);
});
