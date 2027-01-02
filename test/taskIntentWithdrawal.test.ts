import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import { DURABLE_ISSUE_JOB } from '../packages/core/src/queue/issueDispatchDelivery.js';
import { isBookkeepingCancellation } from '../packages/core/src/utils/workerStateManager.types.js';

const states = new Map<string, any>();
const conversations = new Map<string, any[]>();
const redisValues = new Map<string, string>();
const redisSets = new Map<string, Set<string>>();
const jobs: any[] = [];
const requests: Array<{ endpoint: string; params: any }> = [];
const containers: string[] = [];
let stopContainerWait: Promise<void> | undefined;
let onContainerStop: (() => void) | undefined;
let tracker: any = { state: 'open', labels: [{ name: 'AI' }] };
let trackerError: Error | undefined;
let closingPR: any;
let onClosingPR: (() => void) | undefined;
let onRequest: ((endpoint: string) => void) | undefined;
const timeline: any[] = [];
// Every timeline change bumps the polled issue's updated_at, as on GitHub.
let timelineRevision = 0;
function recordLabeled(...names: string[]) {
    timeline.push(...names.map((name, i) => ({ id: timeline.length + i + 1, event: 'labeled', label: { name }, actor: { id: 1, login: 'propr-dev[bot]' } })));
    timelineRevision++;
}
const redis = {
    get: async (key: string) => key.startsWith('worker:state:')
        ? (states.has(key.slice(13)) ? JSON.stringify(states.get(key.slice(13))) : null)
        : redisValues.get(key) ?? null,
    set: async (key: string, value: string) => { redisValues.set(key, value); return 'OK'; },
    rpush: async (key: string, value: string) => {
        const messages = conversations.get(key) ?? [];
        messages.push(JSON.parse(value));
        conversations.set(key, messages);
        return messages.length;
    },
    del: async (key: string) => { redisValues.delete(key); return 1; },
    sadd: async (key: string, member: string) => { const set = redisSets.get(key) ?? new Set(); redisSets.set(key, set.add(member)); return 1; },
    srem: async (key: string, member: string) => Number(redisSets.get(key)?.delete(member) ?? 0),
    smembers: async (key: string) => [...redisSets.get(key) ?? []],
};
const manager = {
    getTaskState: async (id: string) => states.get(id) ?? null,
    scanNonTerminalTasks: async () => ({ tasks: [...states.values()].filter(t => !['completed', 'failed', 'cancelled'].includes(t.state)), nextCursor: '0' }),
    createTaskStateIfAbsent: async (id: string, ref: any) => {
        if (!states.has(id)) states.set(id, { taskId: id, state: 'pending', issueRef: ref, history: [{ state: 'pending' }] });
        return states.get(id);
    },
    markTaskCancelled: async (id: string, by: string, metadata: any) => {
        const state = states.get(id);
        if (!state) throw new Error('missing state');
        if (state.state === 'failed' && !metadata.withdrawnQueuedRetry) return state;
        state.state = 'cancelled';
        state.terminalReason = metadata.terminalReason ?? metadata.historyMetadata.cancellationReason;
        state.history.push({ state: 'cancelled', metadata });
        return state;
    },
};
const queue = {
    getJobs: async (statuses: string[]) => jobs.filter(j => statuses.includes(j.status)),
    getJob: async (id: string) => jobs.find(j => j.id === id),
    getActive: async () => jobs.filter(j => j.status === 'active'),
    getWaiting: async () => jobs.filter(j => j.status === 'waiting'),
    add: async (name: string, data: any, options: { jobId: string }) => jobs.find(j => j.id === options.jobId)
        ?? addJob(options.jobId, data, 'delayed', name),
};
const reconciliationWarn = mock.fn();
await mock.module('@propr/core', { namedExports: {
    DURABLE_ISSUE_JOB, isBookkeepingCancellation,
    issueQueue: queue,
    reconcileTaskIntents: (...args: Parameters<typeof reconcileTaskIntents>) => reconcileTaskIntents(...args),
    logger: { warn: reconciliationWarn },
    safeRemoveLabel: async () => {}, safeAddLabel: async () => {},
    formatRetryTime: () => 'later', hoursUntil: () => 1, recordLLMMetrics: async () => {},
    updateWithdrawnIssueLabels: (...args: Parameters<typeof updateWithdrawnIssueLabels>) => updateWithdrawnIssueLabels(...args),
} });
const { schedulePRCommentUsageLimitRetry } = await import('../src/jobs/prCommentUsageLimitRecovery.js');
const clearedLoops: number[] = [];
await mock.module('../packages/core/src/utils/workerStateManager.js', { namedExports: { getStateManager: () => manager } });
await mock.module('../packages/core/src/queue/taskQueue.js', { namedExports: { getIssueQueue: async () => queue } });
await mock.module('../packages/core/src/auth/githubAuth.js', { namedExports: { getAuthenticatedOctokit: async () => ({ graphql: async () => {
    onClosingPR?.();
    return { repository: { issue: { state: tracker.state.toUpperCase(), timelineItems: { nodes: [{ closer: closingPR }] } } } };
}, request: async (endpoint: string, params: any) => {
    requests.push({ endpoint, params });
    onRequest?.(endpoint);
    if (trackerError) throw trackerError;
    if (endpoint.endsWith('/timeline')) return { headers: {}, data: [...timeline] };
    if (endpoint.startsWith('DELETE ')) tracker = { ...tracker, labels: (tracker.labels ?? []).filter((label: any) => (typeof label === 'string' ? label : label.name) !== params.name) };
    if (endpoint.startsWith('POST ')) {
        tracker = { ...tracker, labels: [...(tracker.labels ?? []), ...params.labels] };
        recordLabeled(...params.labels);
    }
    return { data: tracker };
} }) } });
await mock.module('../packages/core/src/config/configManager.js', { namedExports: {
    loadPrimaryProcessingLabels: async () => ['AI', 'build'], loadFollowupIgnoreKeywords: async () => [],
    hasValidTriggerLabel: async (labels: Array<string | { name: string }> | null | undefined) =>
        !!labels?.some(label => ['AI', 'build', 'propr'].includes(typeof label === 'string' ? label : label.name)),
} });
const normalizeFixtureRepository = (repository: string) => repository.trim().toLowerCase();
await mock.module('../packages/core/src/daemon/configLoader.js', { namedExports: {
    normalizeMonitoredRepositoryName: normalizeFixtureRepository,
    isMonitoredRepository: (repository: string) => normalizeFixtureRepository(repository) === 'acme/widgets',
    getBotUsername: () => undefined,
    getFollowupKeywords: () => [],
    getUserWhitelist: () => [],
    getPrimaryProcessingLabels: () => ['AI', 'build'],
    loadPrimaryProcessingLabelsFromConfig: async () => {},
} });
const { default: withRetry, ...retryHandler } = await import('../packages/core/src/utils/retryHandler.js');
await mock.module('../packages/core/src/utils/retryHandler.js', {
    defaultExport: withRetry,
    namedExports: {
        ...retryHandler,
        // Keep the real retry decisions and yield between attempts without waiting seconds on fake GitHub.
        retryConfigs: {
            ...retryHandler.retryConfigs,
            githubApi: { ...retryHandler.retryConfigs.githubApi, baseDelay: 1, jitter: false },
        },
    },
});
// Completed task history rows returned to sibling-PR lookups.
const completedTaskRows: Array<{ initial_job_data: string; metadata: string }> = [];
await mock.module('../packages/core/src/db/connection.js', { namedExports: { db: (table: string) => {
    const query: any = {
        join: () => query, whereRaw: () => query, where: () => query, select: () => query,
        first: async () => table === 'issue_dispatch_mode' ? { mode: 'legacy' } : undefined,
        then: (resolve: (rows: unknown) => unknown, reject: (error: unknown) => unknown) => Promise.resolve([...completedTaskRows]).then(resolve, reject),
    };
    return query;
} } });
await mock.module('../packages/core/src/claude/docker/dockerExecutor.js', { namedExports: { stopDockerContainer: async (id: string) => { containers.push(id); onContainerStop?.(); await stopContainerWait; return { success: true }; } } });
await mock.module('../packages/core/src/webhook/checkRunHelpers.js', { namedExports: { getUltrafixStateRedis: () => redis, clearUltrafixLoopState: async (_owner: string, _repo: string, number: number) => { clearedLoops.push(number); }, clearUltrafixLoopStateForLabelRemoval: async (_owner: string, _repo: string, number: number) => { clearedLoops.push(number); return 'cleared' as const; } } });
const { cancelWithdrawnIntent, reconcileTaskIntents, preventWithdrawnJob, withdrawnIntentReason, updateWithdrawnIssueLabels, taskIntentTarget, intentJobTaskId, restoreIssueTrigger } = await import('../packages/core/src/services/taskIntent.js');
await mock.module('../packages/core/src/webhook/planIssueTracking.js', { namedExports: {
    handlePlanIssueStatusUpdate: async () => {}, handlePlanPRUpdate: async () => {}, handlePlanPRCommentTracking: async () => {}, handlePlanPRCommentActivity: async () => {},
} });
await mock.module('../packages/core/src/webhook/checkRunHandler.js', { namedExports: {
    handleCheckRunEvent: async () => {}, handleCheckSuiteEvent: async () => {}, handleStatusEvent: async () => {}, reevaluatePRAutoMerge: async () => {},
} });
await mock.module('../packages/core/src/webhook/epicPRHandler.js', { namedExports: {
    handleEpicPRCreationOnMerge: async () => {}, handleEpicPRLabelCleanup: async () => {}, settleEpicMergeHandoffOnClose: async () => {},
} });
await mock.module('../packages/core/src/webhook/closedPullRequestCi.js', { namedExports: {
    getClosedPullRequestCiRedis: () => redis, recordClosedPullRequestForCiCancellation: async () => {},
} });
await mock.module('../packages/core/src/webhook/mergeConflictDetector.js', { namedExports: {
    handlePullRequestConflictDetection: async () => {}, handlePushConflictDetection: async () => {},
} });
await mock.module('../packages/core/src/services/autoMergeGate.js', { namedExports: { handleAutoMergePolicyPullRequestEvent: async () => {} } });
const cleanupClosedPullRequestBranch = mock.fn(async (..._args: unknown[]) => {});
await mock.module('../packages/core/src/git/repoManager.js', { namedExports: { cleanupClosedPullRequestBranch } });
const { initializeWebhookHandler, processWebhookEvent } = await import('../packages/core/src/webhook/webhookHandler.js');
const discovered: any[] = [];
await initializeWebhookHandler({
    issueProcessor: async issue => { discovered.push(issue); }, commentProcessor: async () => {},
    commentDeletedHandler: async () => {}, commentEditedHandler: async () => {}, redisClient: redis as never,
});
async function removeTrigger(label: string, labels: string[]) {
    await processWebhookEvent({
        repository: { full_name: 'acme/widgets' }, action: 'unlabeled', label: { name: label },
        issue: { number: 42, state: 'open', labels: labels.map(name => ({ name })) },
    }, 'issues', 'trigger-removal');
}
const target = { repoOwner: 'acme', repoName: 'widgets', number: 42, kind: 'issue' as const, type: 'issue', triggeringLabel: 'AI' };

beforeEach(() => { completedTaskRows.length = 0; stopContainerWait = undefined; onContainerStop = undefined; discovered.length = 0; states.clear(); redisValues.clear(); redisSets.clear(); conversations.clear(); jobs.length = 0; requests.length = 0; containers.length = 0; clearedLoops.length = 0; tracker = { state: 'open', labels: [{ name: 'AI' }] }; trackerError = undefined; onRequest = undefined; closingPR = undefined; onClosingPR = undefined; timeline.length = 0; recordLabeled('AI'); });
function addJob(id: string, data: any, status = 'waiting', name = 'processGitHubIssue') {
    const job = { id, data, status, name, getState: async () => job.status, remove: async () => { jobs.splice(jobs.indexOf(job), 1); } };
    jobs.push(job);
    return job;
}
function addRunning(id: string, ref = target, state = 'claude_execution') {
    states.set(id, { taskId: id, issueRef: ref, state, history: [{ state, metadata: { containerId: `container-${id}` } }] });
}

for (const reason of ['cancelled_by_user', 'timed_out', 'cancelled_pr_closed', 'pr_merged', undefined] as const) {
    test(`label cleanup ignores non-issue-withdrawal reason ${reason ?? '(missing)'}`, async () => {
        tracker = { state: 'open', labels: ['AI', 'AI-done', 'AI-processing', 'AI-waiting'] };
        await updateWithdrawnIssueLabels(target, ['AI', 'build'], reason);
        assert.deepEqual(requests, [], 'stopping one attempt must not alter sibling status or discovery labels');
    });
}

test('issue closure cancels active and all queued matrix jobs without touching its PR or other repositories', async () => {
    addRunning('implementation');
    addRunning('followup', { ...target, kind: 'pr', type: 'pr-comment', pullRequestNumber: 87 } as any);
    addJob('queued-a', target);
    addJob('queued-b', target, 'prioritized');
    addJob('queued-c', target, 'delayed');
    addJob('unrelated', { ...target, repoOwner: 'other' });
    tracker = { state: 'closed', labels: tracker.labels };
    await cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never);
    for (const id of ['implementation', 'queued-a', 'queued-b', 'queued-c']) assert.equal(states.get(id).terminalReason, 'cancelled_issue_closed');
    assert.equal(states.get('followup').state, 'claude_execution');
    assert.deepEqual(jobs.map(j => j.id), ['unrelated']);
    assert.deepEqual(containers, ['container-implementation']);
    assert.ok(requests.some(r => r.params.name === 'AI-processing'));
    assert.ok(requests.some(r => r.params.name === 'AI-waiting'));
    assert.ok(requests.some(r => r.params.labels?.includes('AI-cancelled')));
});

test('queue pickup before worker state exists uses the canonical child task ID and leaves an abort marker', async () => {
    const job = addJob('issue-acme-widgets-42-codex-model-main', { ...target, isChildJob: true, agentAlias: 'codex', modelName: 'model', correlationId: 'attempt-one' }, 'active');
    const taskId = intentJobTaskId(job);
    tracker = { state: 'open', labels: [] };
    await cancelWithdrawnIntent(target, 'cancelled_label_removed', redis as never);
    assert.equal(states.get(taskId).terminalReason, 'cancelled_label_removed');
    assert.equal(JSON.parse(redisValues.get(`worker:abort:${taskId}`)!).reason, 'cancelled_label_removed');
    tracker = { state: 'open', labels: ['AI'] };
    assert.equal(await preventWithdrawnJob(job), 'cancelled_label_removed', 'a redelivery cannot revive a cancelled attempt');
});

test('pending worker state is cancellable during initialization', async () => {
    addRunning('initializing', target, 'pending');
    tracker = { state: 'closed', labels: tracker.labels };
    await cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never);
    assert.equal(states.get('initializing').state, 'cancelled');
});

test('PR closure cancels follow-up, review, and Ultrafix and clears the loop', async () => {
    for (const mode of ['default', 'review', 'ultrafix']) addJob(mode, { repoOwner: 'acme', repoName: 'widgets', pullRequestNumber: 87, commandMode: mode }, 'active', 'processPullRequestComment');
    tracker = { state: 'closed', merged: false };
    await cancelWithdrawnIntent({ ...target, number: 87, kind: 'pr' }, 'cancelled_pr_closed', redis as never);
    for (const mode of ['default', 'review', 'ultrafix']) assert.equal(states.get(mode).terminalReason, 'cancelled_pr_closed');
    assert.deepEqual(clearedLoops, [87]);
    assert.equal(requests.filter(r => !r.endpoint.startsWith('GET ')).length, 0, 'PR cancellation does not change issue labels');
});

test('polling finds running and delayed work even when discovery no longer lists the issue', async () => {
    addRunning('implementation');
    addJob('rate-limit-retry', target, 'delayed');
    tracker = { state: 'open', labels: [{ name: 'llm-codex-astra' }] };
    await reconcileTaskIntents(redis as never, ['acme/widgets']);
    assert.equal(states.get('implementation').terminalReason, 'cancelled_label_removed');
    assert.equal(states.get('rate-limit-retry').terminalReason, 'cancelled_label_removed');
});

test('fresh pre-start checks ignore saved issue snapshots and never dispatch withdrawn work', async () => {
    for (const [current, reason] of [[{ state: 'closed', labels: ['AI'] }, 'cancelled_issue_closed'], [{ state: 'open', labels: [] }, 'cancelled_label_removed']] as const) {
        tracker = current;
        const job = addJob(reason, { ...target, issuePayload: { state: 'open', labels: ['AI'] } }, 'active');
        assert.equal(await preventWithdrawnJob(job), reason);
        assert.equal(states.get(reason).terminalReason, reason);
    }
});

test('worker preflight must still own its claim before cancelling or cleaning up a withdrawal', async () => {
    const job = addJob('withdrawn-child', { ...target, isChildJob: true }, 'active');
    const fence = mock.fn(async (taskId: string) => {
        assert.equal(taskId, job.id);
        throw new Error('lost claim');
    });
    assert.equal(await preventWithdrawnJob(job, fence), null);
    assert.equal(fence.mock.callCount(), 0, 'reading an active intent must not begin effects');
    tracker = { state: 'open', labels: [] };
    await assert.rejects(preventWithdrawnJob(job, fence), /lost claim/);
    assert.equal(states.size, 0, 'no task creation or cancellation after revocation');
    assert.equal(redisValues.size, 0);
    assert.equal(redisSets.size, 0);
    assert.ok(requests.every(({ endpoint }) => endpoint.startsWith('GET ')));

    states.set(job.id, { state: 'cancelled', terminalReason: 'cancelled_label_removed' });
    requests.length = 0;
    await assert.rejects(preventWithdrawnJob(job, fence), /lost claim/);
    assert.equal(fence.mock.callCount(), 2);
    assert.deepEqual(requests, [], 'an existing cancellation cannot trigger cleanup after revocation');
    assert.equal(redisValues.size, 0);
    assert.equal(redisSets.size, 0);
});

test('removing only model labels preserves intent; the configured trigger is the authority', () => {
    assert.equal(withdrawnIntentReason(target, { state: 'open', labels: ['AI'] }, ['AI']), null);
    assert.equal(withdrawnIntentReason(target, { state: 'open', labels: ['AI-done'] }, ['AI']), null);
    assert.equal(withdrawnIntentReason(target, { state: 'open', labels: ['build-done'] }, ['AI', 'build']), 'cancelled_label_removed');
    assert.equal(withdrawnIntentReason(target, { state: 'open', labels: ['build'] }, ['AI', 'build']), 'cancelled_label_removed');
    assert.equal(withdrawnIntentReason({ ...target, kind: 'pr' }, { state: 'closed', merged: true }, ['AI']), null);
    assert.equal(taskIntentTarget({ ...target, type: 'goal' }, 'goal'), null);
});

test('a late single-child pickup sees the other worker’s marker before any work or cleanup', async () => {
    const data = { ...target, isChildJob: true, hasDispatchSibling: false, initialProcessingMarkers: ['AI-processing', 'build-processing'] };
    const first = addJob('first', data);
    const second = addJob('second', data);
    assert.equal(await preventWithdrawnJob(first), null, 'the first instance can start');
    const fence = mock.fn(async () => {});
    for (const [state, labels] of [
        ['open', ['AI', { name: 'BUILD-Processing' }]],
        ['open', ['AI-processing']], // removal normally triggers label cleanup
        ['closed', ['AI', 'AI-processing']],
    ]) {
        tracker = { state, labels };
        requests.length = 0;
        assert.equal(await preventWithdrawnJob(second, fence), 'issue_already_processing');
        assert.deepEqual(requests.map(r => r.endpoint), ['GET /repos/{owner}/{repo}/issues/{issue_number}']);
        assert.deepEqual(tracker.labels, labels);
    }
    assert.equal(fence.mock.callCount(), 0, 'no withdrawal began');
    assert.equal(states.size, 0);
    assert.equal(redisSets.size, 0);
});

test('worker pickup distinguishes an unrelated marker, local recovery, siblings and explicit retries', async () => {
    const data = { ...target, isChildJob: true, hasDispatchSibling: false, initialProcessingMarkers: ['AI-processing'] };
    const job = addJob('single', data);
    tracker = { state: 'open', labels: ['AI', 'other-processing'] };
    assert.equal(await preventWithdrawnJob(job), null);
    tracker.labels.push('AI-processing');
    for (const extra of [{ hasDispatchSibling: true }, { isRetryFromRateLimit: true }, { replacesTaskId: 'original' }, { initialProcessingMarkers: undefined }]) {
        assert.equal(await preventWithdrawnJob({ ...job, data: { ...data, ...extra } }), null);
    }
    addRunning(job.id);
    assert.equal(await preventWithdrawnJob(job), null, 'an existing task may be resuming behind its own marker');
});

test('tracker failure cannot start a job or fabricate a cancellation', async () => {
    trackerError = new Error('GitHub unavailable');
    await assert.rejects(preventWithdrawnJob(addJob('prestart', target)), /GitHub unavailable/);
    assert.equal(states.size, 0);
});

test('worker admission returns cancellation without invoking an implementation or review processor', async () => {
    const { createMainJobProcessor } = await import('../src/workerFactory.js');
    const process = mock.fn(async () => ({ status: 'complete' }));
    const processor = createMainJobProcessor({
        processGitHubIssueJob: process, processPullRequestCommentJob: process,
        processMergeConflictJob: process, processTaskImportJob: process,
        processGoalJob: process, processSystemTaskJob: process,
        processAgentRunJob: process, processAgentActionJob: process,
    }, async job => {
        const reason = await preventWithdrawnJob(job);
        return reason ? { status: 'cancelled', reason } : null;
    });
    tracker = { state: 'closed', merged: false, labels: ['AI'] };
    assert.deepEqual(await processor(addJob('closed-issue', target) as never), { status: 'cancelled', reason: 'cancelled_issue_closed' });
    assert.deepEqual(await processor(addJob('closed-pr', { ...target, pullRequestNumber: 87 }, 'active', 'processPullRequestComment') as never), { status: 'cancelled', reason: 'cancelled_pr_closed' });
    assert.equal(process.mock.callCount(), 0);
});

for (const [reason, explanation, kind] of [
    ['cancelled_issue_closed', 'Cancelled because the issue was closed.', 'issue'],
    ['cancelled_label_removed', 'Cancelled because the processing trigger label was removed.', 'issue'],
    ['cancelled_pr_closed', 'Cancelled because the pull request was closed without merging.', 'pr'],
] as const) {
    for (const phase of ['running', 'active-without-state', 'queued', 'admission'] as const) {
        test(`${reason} persists readable history and conversation text for ${phase}`, async () => {
            const ref = { ...target, kind, type: kind === 'pr' ? 'pr-comment' : 'issue', ...(kind === 'pr' ? { pullRequestNumber: target.number } : {}) };
            const name = kind === 'pr' ? 'processPullRequestComment' : 'processGitHubIssue';
            if (phase === 'running') addRunning('task', ref);
            else addJob('task', ref, phase === 'queued' ? 'waiting' : 'active', name);
            if (phase === 'admission') {
                tracker = reason === 'cancelled_label_removed' ? { state: 'open', labels: [] } : { state: 'closed', merged: false };
                assert.equal(await preventWithdrawnJob(jobs[0]), reason);
            } else {
                tracker = reason === 'cancelled_label_removed' ? { state: 'open', labels: [] } : { state: 'closed', merged: false };
                await cancelWithdrawnIntent(ref, reason, redis as never);
            }
            const state = states.get('task');
            assert.equal(state.terminalReason, reason);
            assert.equal(state.history.at(-1).metadata.reason, explanation);
            const messages = conversations.get('conversation:task') ?? [];
            if (phase === 'running' || phase === 'active-without-state') {
                assert.equal(messages.find(message => message.level === 'warning')?.content, explanation);
                assert.equal(JSON.parse(redisValues.get('worker:abort:task')!).reason, reason);
            }
            assert.ok(messages.every(message => !message.content.includes(reason)));
        });
    }
}

test('cancelling a dispatcher does not block a new request under its reused queue ID', async () => {
    const old = addJob('issue-acme-widgets-42', { ...target, correlationId: 'old-request' }, 'delayed');
    tracker = { state: 'closed', labels: tracker.labels };
    await cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never);
    const oldTaskId = intentJobTaskId(old);
    assert.equal(states.get(oldTaskId).state, 'cancelled');
    assert.equal(await preventWithdrawnJob(old), 'cancelled_issue_closed');
    tracker = { state: 'open', labels: ['AI'] };
    const fresh = addJob(old.id, { ...target, correlationId: 'new-request' });
    assert.equal(await preventWithdrawnJob(fresh), null);
    assert.ok(requests.some(r => r.endpoint === 'GET /repos/{owner}/{repo}/issues/{issue_number}'));
    tracker = { state: 'open', labels: [] };
    assert.equal(await preventWithdrawnJob(fresh), 'cancelled_label_removed');
    assert.equal(states.get(oldTaskId).terminalReason, 'cancelled_issue_closed');
});

for (const phase of ['delayed', 'active', 'running']) {
    test(`a new PR usage-limit retry survives cancellation of an earlier ${phase} request`, async () => {
        const pr = { ...target, kind: 'pr' as const };
        const data = { repoOwner: 'acme', repoName: 'widgets', pullRequestNumber: 42, correlationId: 'old-request', comments: [{ id: 1, body: 'First request', author: 'alice', type: 'issue' }] };
        const source = { id: 'source', name: 'processPullRequestComment', data };
        const oldId = await schedulePRCommentUsageLimitRetry(source as never, data.comments as never, 'ratelimit-retry', 1000);
        const old = jobs.find(job => job.id === oldId);
        if (phase !== 'delayed') old.status = 'active';
        if (phase === 'running') addRunning(oldId, { ...pr, pullRequestNumber: 42, type: 'pr-comment' } as any);
        tracker = { state: 'closed', merged: false };
        await cancelWithdrawnIntent(pr, 'cancelled_pr_closed', redis as never);
        assert.equal(states.get(oldId).terminalReason, 'cancelled_pr_closed');
        assert.equal(await preventWithdrawnJob(old), 'cancelled_pr_closed');
        const freshData = { ...data, correlationId: 'new-request', comments: [{ ...data.comments[0], id: 2, body: 'New request' }] };
        const newId = await schedulePRCommentUsageLimitRetry({ ...source, data: freshData } as never, freshData.comments as never, 'ratelimit-retry', 1000);
        assert.notEqual(newId, oldId);
        tracker = { state: 'open', labels: ['AI'] };
        const fresh = jobs.find(job => job.id === newId);
        assert.equal(await preventWithdrawnJob(fresh), null);
        assert.deepEqual(fresh.data.comments, freshData.comments);
        assert.ok(requests.some(r => r.endpoint === 'GET /repos/{owner}/{repo}/pulls/{pull_number}'));
        tracker = { state: 'closed', merged: false };
        assert.equal(await preventWithdrawnJob(fresh), 'cancelled_pr_closed');
    });
}


test('unlabel webhook preserves running and queued AI work when only build is removed', async () => {
    addRunning('implementation');
    addJob('matrix-waiting', target);
    addJob('matrix-active', target, 'active');
    await removeTrigger('build', ['AI']);
    assert.equal(states.get('implementation').state, 'claude_execution');
    assert.equal(states.size, 1);
    assert.equal(jobs.length, 2);
    assert.equal(redisValues.size, 0);
    assert.deepEqual(containers, []);
    assert.ok(requests.every(r => r.endpoint.startsWith('GET ')));
});

for (const path of ['webhook', 'polling', 'admission'] as const) {
    test(`${path} cancels only build work and preserves AI status and discovery eligibility`, async () => {
        const build = { ...target, triggeringLabel: 'build' };
        addRunning('ai-running');
        addRunning('build-running', build);
        addJob('ai-matrix', target, 'delayed');
        const withdrawn = addJob('build-matrix', build, 'prioritized');
        tracker = { state: 'open', labels: ['AI', 'AI-processing', 'AI-waiting', 'AI-done', 'build-processing'] };
        if (path === 'webhook') await removeTrigger('build', tracker.labels);
        else if (path === 'polling') await reconcileTaskIntents(redis as never, ['acme/widgets']);
        else assert.equal(await preventWithdrawnJob(withdrawn), 'cancelled_label_removed');
        assert.equal(states.get('ai-running').state, 'claude_execution');
        assert.ok(jobs.some(job => job.id === 'ai-matrix'));
        assert.equal(states.has('ai-matrix'), false);
        assert.equal(states.get('build-matrix').terminalReason, 'cancelled_label_removed');
        if (path !== 'admission') assert.equal(states.get('build-running').terminalReason, 'cancelled_label_removed');
        assert.ok(requests.some(r => r.params.name === 'build-processing'));
        assert.ok(requests.every(r => !r.params.name?.startsWith('AI-')));
        assert.ok(requests.every(r => !r.params.labels?.some((label: string) => label.endsWith('-cancelled'))));
    });
}

test('legacy work without a recorded trigger survives until the last configured trigger is removed', async () => {
    const legacy = { ...target, triggeringLabel: undefined };
    addRunning('legacy-running', legacy as any);
    addJob('legacy-queued', legacy);
    await removeTrigger('build', ['AI']);
    assert.equal(states.get('legacy-running').state, 'claude_execution');
    assert.equal(jobs.length, 1);
    tracker = { state: 'open', labels: [] };
    await removeTrigger('AI', []);
    assert.equal(states.get('legacy-running').terminalReason, 'cancelled_label_removed');
    assert.equal(states.get('legacy-queued').terminalReason, 'cancelled_label_removed');
    assert.ok(requests.some(r => r.params.labels?.includes('AI-cancelled')));
});

test('polling legacy work does not cancel a sibling with its own surviving trigger', async () => {
    addRunning('legacy', { ...target, triggeringLabel: undefined } as any);
    addRunning('custom', { ...target, triggeringLabel: 'custom' });
    tracker = { state: 'open', labels: ['custom'] };
    await reconcileTaskIntents(redis as never, ['acme/widgets']);
    assert.equal(states.get('legacy').terminalReason, 'cancelled_label_removed');
    assert.equal(states.get('custom').state, 'claude_execution');
});

test('closure still cancels work from both triggers', async () => {
    addRunning('ai');
    addRunning('build', { ...target, triggeringLabel: 'build' });
    tracker = { state: 'closed', labels: tracker.labels };
    await cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never);
    assert.equal(states.get('ai').terminalReason, 'cancelled_issue_closed');
    assert.equal(states.get('build').terminalReason, 'cancelled_issue_closed');
});

test('label cleanup refreshes intent after an awaited stop', async () => {
    addRunning('build', { ...target, triggeringLabel: 'build' });
    tracker = { state: 'open', labels: [] };
    const cancel = manager.markTaskCancelled;
    const stub = mock.method(manager, 'markTaskCancelled', async (...args: Parameters<typeof cancel>) => {
        const result = await cancel(...args);
        tracker = { state: 'open', labels: ['AI', 'AI-processing'] };
        return result;
    });
    try {
        await cancelWithdrawnIntent({ ...target, triggeringLabel: 'build' }, 'cancelled_label_removed', redis as never);
    } finally {
        stub.mock.restore();
    }
    assert.ok(requests.some(r => r.endpoint.startsWith('GET ')));
    assert.ok(requests.every(r => r.params.name !== 'AI-processing' && !r.params.labels));
});


test('a trigger restored during label cleanup prevents a discovery-blocking cancellation label', async () => {
    addRunning('build', { ...target, triggeringLabel: 'build' });
    tracker = { state: 'open', labels: ['build-processing'] };
    let posts = 0;
    onRequest = endpoint => {
        if (endpoint.startsWith('POST ') && posts++ === 0) {
            tracker = { state: 'open', labels: ['AI', 'build-processing'] };
            throw Object.assign(new Error('temporary'), { status: 503 });
        }
    };
    await cancelWithdrawnIntent({ ...target, triggeringLabel: 'build' }, 'cancelled_label_removed', redis as never);
    assert.equal(posts, 1);
    assert.ok(requests.some(r => r.params.name === 'build-processing'));
    assert.deepEqual(tracker.labels, ['AI']);
});

test('unlabel webhook respects a task trigger still present in the payload', async () => {
    addRunning('implementation');
    addJob('matrix', target);
    await removeTrigger('AI', ['AI', 'build']);
    assert.equal(states.get('implementation').state, 'claude_execution');
    assert.equal(jobs.length, 1);
    assert.equal(requests.filter(r => !r.endpoint.startsWith('GET ')).length, 0);
});

for (const labels of [['AI-done'], ['build-done']]) {
    test(`closure preserves successful sibling status (${labels[0]})`, async () => {
        addRunning('remaining');
        tracker = { state: 'closed', labels: [...labels, 'AI-processing', 'build-waiting'] };
        tracker = { state: 'closed', labels: tracker.labels };
    await cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never);
        assert.equal(states.get('remaining').terminalReason, 'cancelled_issue_closed');
        assert.ok(requests.some(r => r.params.name === 'AI-processing'));
        assert.ok(requests.every(r => !r.params.name?.endsWith('-done') && !r.params.labels));
    });
}

test('closure checks for completion after awaited label cleanup', async () => {
    tracker = { state: 'closed', labels: [] };
    let posts = 0;
    onRequest = endpoint => {
        if (endpoint.startsWith('POST ') && posts++ === 0) {
            tracker = { state: 'closed', labels: ['AI-done'] };
            throw Object.assign(new Error('temporary'), { status: 503 });
        }
    };
    await updateWithdrawnIssueLabels(target, ['AI'], 'cancelled_issue_closed');
    assert.equal(posts, 1);
    assert.ok(!tracker.labels.includes('AI-cancelled'));
    assert.ok(requests.every(r => r.params.name !== 'AI-done'));
});

for (const phase of ['none', 'running', 'waiting', 'delayed', 'active', 'prioritized', 'other-trigger', 'other-repo', 'terminal'] as const) {
    test(`user stop processing cleanup respects ${phase} siblings`, async () => {
        addRunning('stopped', target, 'cancelled');
        states.get('stopped').terminalReason = 'cancelled_by_user';
        addJob('stopped', target, 'active');
        if (phase === 'running') addRunning('sibling');
        else if (phase === 'other-trigger') addRunning('sibling', { ...target, triggeringLabel: 'build' });
        else if (phase === 'other-repo') addRunning('sibling', { ...target, repoName: 'elsewhere' });
        else if (phase === 'terminal') {
            addRunning('sibling', target, 'completed');
            addJob('sibling', target, 'active');
        } else if (phase !== 'none') addJob('sibling', target, phase);
        await updateWithdrawnIssueLabels(target, ['AI', 'build'], 'cancelled_by_user', 'stopped');
        const shouldClean = ['none', 'other-trigger', 'other-repo', 'terminal'].includes(phase);
        assert.deepEqual(requests.map(r => r.params.name), shouldClean ? ['AI-processing'] : []);
    });
}

test('user stop sees a sibling started during the queue lookup', async () => {
    const getJobs = mock.method(queue, 'getJobs', async () => {
        addRunning('new-sibling');
        return [];
    });
    try {
        await updateWithdrawnIssueLabels(target, ['AI'], 'cancelled_by_user', 'stopped');
        assert.ok(requests.every(r => r.endpoint.startsWith('GET ')));
    } finally { getJobs.mock.restore(); }
});

test('admission cleans up an already user-cancelled issue attempt', async () => {
    addRunning('stopped', target, 'cancelled');
    states.get('stopped').terminalReason = 'cancelled_by_user';
    assert.equal(await preventWithdrawnJob(addJob('stopped', target)), 'cancelled_by_user');
    assert.deepEqual(requests.map(r => r.params.name), ['AI-processing']);
});

test('untyped and system task refs are ineligible even with a resource number', async () => {
    for (const ref of [{ ...target, type: undefined }, { ...target, type: 'system' }, { ...target, type: undefined, pullRequestNumber: 42 }]) {
        assert.equal(taskIntentTarget(ref), null);
        addRunning(JSON.stringify(ref), ref);
    }
    tracker = { state: 'closed', labels: [] };
    await reconcileTaskIntents(redis as never, ['acme/widgets']);
    tracker = { state: 'closed', labels: tracker.labels };
    await cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never);
    assert.ok([...states.values()].every(state => state.state === 'claude_execution'));
    assert.ok(requests.every(r => r.endpoint.startsWith('GET ')));
});

test('known queue jobs without type metadata still reconcile issues and PRs', async () => {
    const issue = addJob('issue', { ...target, type: undefined });
    const pr = addJob('pr', { ...target, type: undefined, pullRequestNumber: 43 }, 'waiting', 'processPullRequestComment');
    tracker = { state: 'closed', merged: false, labels: [] };
    await reconcileTaskIntents(redis as never, ['acme/widgets']);
    assert.equal(states.get(issue.id).terminalReason, 'cancelled_issue_closed');
    assert.equal(states.get(pr.id).terminalReason, 'cancelled_pr_closed');
});

const { reconcileTaskIntentsSafely } = await import('../src/daemon/taskIntentReconciliation.js');
for (const boundary of ['scanNonTerminalTasks', 'getJobs'] as const) {
    test(`daemon reconciliation isolates ${boundary} failures and retries on the next cycle`, async () => {
        reconciliationWarn.mock.resetCalls();
        const stub = boundary === 'getJobs'
            ? mock.method(queue, boundary, async () => { throw new Error('Queue unavailable'); })
            : mock.method(manager, boundary, async () => { throw new Error('Scan unavailable'); });
        try {
            await reconcileTaskIntentsSafely(redis as never, ['acme/widgets']);
            assert.equal(reconciliationWarn.mock.callCount(), 1);
            assert.match(reconciliationWarn.mock.calls[0].arguments[1] as string, /continuing discovery/);
        } finally { stub.mock.restore(); }
        addRunning('next-cycle');
        tracker = { state: 'closed', labels: [] };
        await reconcileTaskIntentsSafely(redis as never, ['acme/widgets']);
        assert.equal(states.get('next-cycle').terminalReason, 'cancelled_issue_closed');
        assert.equal(reconciliationWarn.mock.callCount(), 1);
    });
}

const { handleUsageLimitError } = await import('../src/jobs/errorHandlers.js');
test('issue usage-limit retry passes admission after its source is reconciled as cancelled', async () => {
    const data = { ...target, isChildJob: true, agentAlias: 'codex', modelName: 'model', correlationId: 'original-request' };
    const source = addJob('source', data, 'active');
    const taskId = intentJobTaskId(source);
    addRunning(taskId, data);
    await handleUsageLimitError(new Error('Usage limit'), source as never, data, {
        taskId, octokit: null, correlatedLogger: { warn() {}, info() {} },
        stateManager: { ...manager, updateTaskState: async () => {} },
    } as never);
    const retry = jobs.find(job => job.status === 'delayed')!;
    states.get(taskId).state = 'cancelled'; // completedJobTransition for the requeued source
    states.get(taskId).history.push({ state: 'cancelled', reason: 'Task job requeued: rate_limit', metadata: { jobResultStatus: 'requeued' } });
    assert.equal(intentJobTaskId(retry), taskId);
    assert.equal(await preventWithdrawnJob(retry), null);
    assert.equal(retry.data.correlationId, data.correlationId);
    tracker = { state: 'closed', labels: [] };
    assert.equal(await preventWithdrawnJob(retry), 'cancelled_issue_closed');
});

test('closed PR delivery cancels active work while branch cleanup is pending', { timeout: 5000 }, async () => {
    const cleanup = Promise.withResolvers<void>();
    cleanupClosedPullRequestBranch.mock.mockImplementationOnce(() => cleanup.promise);
    const repository = { full_name: 'acme/widgets' };
    const sha = 'a'.repeat(40);
    const closedAt = '2026-12-17T00:00:00Z';
    tracker = { state: 'closed', merged: false };
    addJob('review', { ...target, pullRequestNumber: 42 }, 'active', 'processPullRequestComment');
    try {
        await processWebhookEvent({ repository, action: 'closed', pull_request: {
            number: 42, state: 'closed', merged: false, closed_at: closedAt, head: { repo: repository, ref: 'topic', sha },
        } }, 'pull_request', 'closed');
        assert.deepEqual(cleanupClosedPullRequestBranch.mock.calls.at(-1)?.arguments, [{ owner: 'acme', repoName: 'widgets', ref: 'topic', sha, number: 42, closedAt }]);
        assert.equal(states.get('review').terminalReason, 'cancelled_pr_closed');
    } finally {
        cleanup.resolve();
    }
});

for (const [kind, reason, action] of [
    ['issue', 'cancelled_issue_closed', 'closed'],
    ['issue', 'cancelled_label_removed', 'unlabeled'],
    ['pr', 'cancelled_pr_closed', 'closed'],
] as const) {
    test(`delayed ${reason} webhook cannot cancel a newly admitted request`, async () => {
        const ref = { ...target, kind, type: kind === 'pr' ? 'pr-comment' : 'issue', ...(kind === 'pr' ? { pullRequestNumber: 42 } : {}) };
        const job = addJob('fresh', ref, 'active', kind === 'pr' ? 'processPullRequestComment' : 'processGitHubIssue');
        assert.equal(await preventWithdrawnJob(job), null);
        addRunning('fresh', ref as any);
        await processWebhookEvent({ repository: { full_name: 'acme/widgets' }, action,
            label: { name: 'AI' },
            ...(kind === 'pr' ? { pull_request: { number: 42, state: 'closed', merged: false } }
                : { issue: { number: 42, state: action === 'closed' ? 'closed' : 'open', labels: [] } }),
        }, kind === 'pr' ? 'pull_request' : 'issues', 'stale');
        assert.equal(states.get('fresh').state, 'claude_execution');
        assert.equal(redisValues.size, 0);
        assert.equal(jobs.length, 1);
        assert.deepEqual(containers, []);
        assert.deepEqual(clearedLoops, []);
        assert.ok(requests.every(r => r.endpoint.startsWith('GET ')));
    });
}

test('withdrawal refresh happens after awaited resource scans', async () => {
    addRunning('fresh');
    tracker = { state: 'closed', labels: [] };
    const stub = mock.method(queue, 'getJobs', async () => { tracker = { state: 'open', labels: ['AI'] }; return []; });
    try { await cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never); }
    finally { stub.mock.restore(); }
    assert.equal(states.get('fresh').state, 'claude_execution');
});

test('reopening during cleanup prevents publishing a cancelled marker', async () => {
    tracker = { state: 'closed', labels: ['AI-processing'] };
    let posts = 0;
    onRequest = endpoint => {
        if (endpoint.startsWith('POST ') && posts++ === 0) {
            tracker = { state: 'open', labels: ['AI', 'AI-processing'] };
            throw Object.assign(new Error('temporary'), { status: 503 });
        }
    };
    await updateWithdrawnIssueLabels(target, ['AI'], 'cancelled_issue_closed');
    assert.equal(posts, 1);
    // The renewed request owns the processing label now.
    assert.ok(requests.every(r => !r.endpoint.startsWith('DELETE ')));
    assert.deepEqual(tracker.labels, ['AI', 'AI-processing']);
});

for (const [label, reason, withdrawn] of [
    ['AI-processing', 'cancelled_issue_closed', { state: 'closed', labels: ['AI', 'AI-processing', 'AI-waiting'] }],
    ['AI-waiting', 'cancelled_issue_closed', { state: 'closed', labels: ['AI', 'AI-processing', 'AI-waiting'] }],
] as const) {
    test(`${reason} cleanup stops retrying ${label} removal once intent is restored`, async () => {
        tracker = { ...withdrawn, labels: [...withdrawn.labels] };
        let failed = false;
        onRequest = endpoint => {
            if (!endpoint.startsWith('DELETE ') || requests.at(-1)?.params.name !== label || failed) return;
            failed = true;
            // Restoration admits renewed work during the retry backoff.
            tracker = { state: 'open', labels: ['AI', 'AI-processing'] };
            throw Object.assign(new Error('temporary'), { status: 503 });
        };
        await updateWithdrawnIssueLabels(target, ['AI'], reason);
        assert.ok(failed);
        assert.equal(requests.filter(r => r.endpoint.startsWith('DELETE ') && r.params.name === label).length, 1);
        assert.equal(requests.filter(r => r.endpoint.startsWith('DELETE ')).at(-1)?.params.name, label);
        assert.deepEqual(tracker.labels, ['AI', 'AI-processing']);
    });
}

test('merged PR state revokes an earlier unmerged closure event', async () => {
    const pr = { ...target, kind: 'pr' as const };
    addJob('review', { ...pr, pullRequestNumber: 42 }, 'active', 'processPullRequestComment');
    tracker = { state: 'closed', merged: true };
    await cancelWithdrawnIntent(pr, 'cancelled_pr_closed', redis as never);
    assert.equal(states.size, 0);
    assert.equal(jobs.length, 1);
    assert.deepEqual(clearedLoops, []);
});

async function reapplyTrigger(label = 'AI') {
    recordLabeled(label);
    return processWebhookEvent({ repository: { full_name: 'acme/widgets' }, action: 'labeled', label: { name: label },
        issue: { number: 42, state: 'open', labels: ['AI', 'AI-processing', 'AI-cancelled', 'build-processing'].map(name => ({ name })) },
    }, 'issues', 'restore');
}

test('trigger reapplication repairs failed cleanup after the task and queue are terminal', async () => {
    addRunning('old');
    tracker = { state: 'open', labels: ['AI-processing'] };
    onRequest = endpoint => { if (endpoint.startsWith('DELETE ')) throw new Error('cleanup unavailable'); };
    await assert.rejects(cancelWithdrawnIntent(target, 'cancelled_label_removed', redis as never), /cleanup unavailable/);
    assert.equal(states.get('old').terminalReason, 'cancelled_label_removed');
    assert.equal(jobs.length, 0);
    onRequest = undefined;
    tracker = { state: 'open', labels: ['AI', 'AI-processing', 'AI-cancelled', 'build-processing'] };
    recordLabeled('AI-processing', 'AI-cancelled', 'build-processing');
    requests.length = 0;
    await reapplyTrigger();
    assert.deepEqual(requests.filter(r => r.endpoint.startsWith('DELETE ')).map(r => r.params.name), ['AI-processing', 'AI-cancelled']);
    assert.deepEqual(discovered.at(-1).labels, ['AI', 'build-processing']);
    assert.equal(states.get('old').terminalReason, 'cancelled_label_removed');
});

for (const endpointPrefix of ['GET ', 'DELETE ', 'POST ']) {
    test(`cleanup retries transient ${endpointPrefix.trim()} errors`, async () => {
        tracker = { state: 'closed', labels: [] };
        let attempts = 0;
        onRequest = endpoint => {
            if (endpoint.startsWith(endpointPrefix) && attempts++ === 0) throw Object.assign(new Error('temporary'), { status: 503 });
        };
        await updateWithdrawnIssueLabels(target, ['AI'], 'cancelled_issue_closed');
        assert.ok(attempts >= 2);
        assert.ok(requests.some(r => r.params.labels?.includes('AI-cancelled')));
    });
}

test('admission retries a transient tracker read and stores a compact reference', async () => {
    tracker = { state: 'closed', merged: false };
    let attempts = 0;
    onRequest = () => { if (attempts++ === 0) throw Object.assign(new Error('temporary'), { status: 503 }); };
    const job = addJob('compact', { ...target, pullRequestNumber: 42, agentAlias: 'codex', correlationId: 'goal-id',
        issuePayload: { body: 'large' }, repoPayload: { description: 'large' }, prProcessingLockToken: 'secret',
    }, 'active', 'processPullRequestComment');
    assert.equal(await preventWithdrawnJob(job), 'cancelled_pr_closed');
    assert.equal(attempts, 2);
    assert.deepEqual(states.get('compact').issueRef, { repoOwner: 'acme', repoName: 'widgets', number: 42,
        type: 'pr-comment', pullRequestNumber: 42, triggeringLabel: 'AI', agentAlias: 'codex', correlationId: 'goal-id' });
});

test('already cancelled admission retries previously failed withdrawal cleanup', async () => {
    addRunning('stopped', target, 'cancelled');
    states.get('stopped').terminalReason = 'cancelled_label_removed';
    tracker = { state: 'open', labels: ['AI-processing'] };
    assert.equal(await preventWithdrawnJob(addJob('stopped', target)), 'cancelled_label_removed');
    assert.ok(requests.some(r => r.params.name === 'AI-processing'));
});

for (const path of ['webhook', 'polling', 'admission'] as const) {
    for (const protection of ['prResult', 'prCreated', 'own PR', 'failed result with own PR', 'unrelated PR'] as const) {
        test(`${path} issue closure respects ${protection}`, async () => {
            addRunning('publishing', target, 'post_processing');
            states.get('publishing').worktreeInfo = { branchName: 'work-42' };
            if (protection === 'prResult') states.get('publishing').prResult = { prNumber: 87 };
            if (protection === 'prCreated') states.get('publishing').prResult = { prCreated: true };
            if (protection === 'failed result with own PR') states.get('publishing').prResult = { status: 'failed', prCreated: false };
            closingPR = { headRefName: protection.includes('own PR') ? 'work-42' : 'other-work', headRepository: { nameWithOwner: 'acme/widgets' } };
            const job = addJob('publishing', target, 'active');
            tracker = { state: 'closed', labels: ['AI'] };
            if (path === 'admission') await preventWithdrawnJob(job);
            else if (path === 'polling') await reconcileTaskIntents(redis as never, ['acme/widgets']);
            else await processWebhookEvent({ repository: { full_name: 'acme/widgets' }, action: 'closed', issue: { number: 42, state: 'closed' } }, 'issues', 'closure');
            if (protection === 'unrelated PR') assert.equal(states.get('publishing').terminalReason, 'cancelled_issue_closed');
            else {
                assert.equal(states.get('publishing').state, 'post_processing');
                assert.equal(redisValues.size, 0);
                assert.deepEqual(containers, []);
                assert.ok(requests.every(r => r.endpoint.startsWith('GET ')));
            }
        });
    }
}

test('a PR result published during the closing-PR lookup prevents a stop', async () => {
    addRunning('publishing', target, 'post_processing');
    states.get('publishing').worktreeInfo = { branchName: 'work-42' };
    tracker = { state: 'closed', labels: ['AI'] };
    onClosingPR = () => { states.get('publishing').prResult = { prNumber: 87 }; };
    await cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never);
    assert.equal(states.get('publishing').state, 'post_processing');
    assert.equal(redisValues.size, 0);
    assert.deepEqual(containers, []);
});

test('cancelled-label publish retries revalidate closure after backoff', async () => {
    tracker = { state: 'closed', labels: ['AI-processing'] };
    let publishes = 0;
    onRequest = endpoint => {
        if (endpoint.startsWith('POST ')) {
            publishes++;
            tracker = { state: 'open', labels: ['AI'] };
            throw Object.assign(new Error('temporary'), { status: 503 });
        }
    };
    await updateWithdrawnIssueLabels(target, ['AI'], 'cancelled_issue_closed');
    assert.equal(publishes, 1, 'the retry must not publish to the reopened issue');
    assert.equal(requests.at(-1)?.endpoint, 'GET /repos/{owner}/{repo}/issues/{issue_number}');
});

test('trigger reapplication retries cleanup and model labels do not clear status', async () => {
    tracker = { state: 'open', labels: ['AI', 'AI-processing', 'AI-cancelled'] };
    recordLabeled('AI-processing', 'AI-cancelled');
    let deletes = 0;
    onRequest = endpoint => {
        if (endpoint.startsWith('DELETE ') && deletes++ === 0) throw Object.assign(new Error('temporary'), { status: 503 });
    };
    await reapplyTrigger();
    assert.equal(deletes, 3);
    assert.deepEqual(discovered.at(-1).labels, ['AI']);
    requests.length = 0;
    tracker = { state: 'open', labels: ['AI', 'AI-cancelled'] };
    await reapplyTrigger('llm-codex-astra');
    // Model labels only read current status; they never clear it.
    assert.deepEqual(requests.map(r => r.endpoint), ['GET /repos/{owner}/{repo}/issues/{issue_number}']);
    assert.deepEqual(discovered.at(-1).labels, ['AI', 'AI-cancelled']);
});

test('user-stop cleanup preserves a sibling that starts during retry backoff', async () => {
    let deletes = 0;
    onRequest = endpoint => {
        if (endpoint.startsWith('DELETE ')) {
            deletes++;
            addRunning('new-sibling');
            throw Object.assign(new Error('temporary'), { status: 503 });
        }
    };
    await updateWithdrawnIssueLabels(target, ['AI'], 'cancelled_by_user', 'stopped');
    assert.equal(deletes, 1);
});


const { fetchIssuesForRepo, processDetectedIssue: admitDetectedIssue } = await import('../packages/core/src/daemon/issueDetection.js');
const pollingOctokit = {
    paginate: async (_endpoint: string, params: any) => tracker.state === 'open' && tracker.labels.includes(params.labels) ? [{
        id: 42, number: 42, title: 'Restored request', html_url: 'https://github.com/acme/widgets/issues/42',
        labels: tracker.labels, created_at: '2026-10-01T00:00:00Z', updated_at: `2026-10-02T00:00:00.${timelineRevision}Z`,
    }] : [],
    request: async (_endpoint: string, params: any) => pollingTimelinePages
        ? { headers: { link: `<https://api.github.com/x?page=${pollingTimelinePages.length}>; rel="last"` }, data: pollingTimelinePages[params.page - 1] }
        : { headers: {}, data: [...timeline] },
};
// Multi-page timeline for polling; when set, it replaces `timeline`.
let pollingTimelinePages: any[][] | undefined;
async function pollRestoredIssues(eventIntake = false) {
    const issues = await fetchIssuesForRepo(pollingOctokit as never, 'acme/widgets', 'poll-restore', eventIntake ? {
        issueNumbers: new Set([42]), includeOtherIssues: false, eventIntake, onNoLongerEligible: async () => {},
    } : undefined);
    const results = [];
    for (const issue of issues) results.push(await admitDetectedIssue(issue, 'poll-restore', redis as never));
    return results;
}

test('polling does not renew a failed attempt when its processing marker is removed', async () => {
    tracker = { state: 'open', labels: ['AI'] };
    assert.equal((await pollRestoredIssues())[0]?.status, 'accepted');
    jobs.length = 0;
    redisValues.clear(); // No surviving queue entry or short-lived delivery lock.
    recordLabeled('AI-processing');
    timeline.push({ event: 'unlabeled', label: { name: 'AI-processing' } });
    recordLabeled('llm-model-b');
    assert.deepEqual(await pollRestoredIssues(), []);
    assert.equal(jobs.length, 0);
    timeline.push({ event: 'unlabeled', label: { name: 'AI' } });
    recordLabeled('AI');
    assert.equal((await pollRestoredIssues())[0]?.status, 'accepted');
    assert.equal(jobs.length, 1);
});

function scanTest(name: string, run: (scan: () => ReturnType<typeof pollRestoredIssues>) => Promise<void>) {
    for (const eventIntake of [false, true]) {
        const mode = eventIntake ? 'webhook recovery' : 'polling';
        test(`${mode}: ${name}`, () => run(() => pollRestoredIssues(eventIntake)));
    }
}

scanTest('the same scan receipt cannot dispatch twice while marker history lags; a new application can', async scan => {
    const { claimLegacyPoll } = await import('../packages/core/src/daemon/pollingTriggerEvidence.js');
    tracker = { state: 'open', labels: ['AI'] };
    timeline[0].id = 701;
    assert.equal((await scan())[0]?.status, 'accepted');
    const parent = jobs.pop().data;
    assert.equal(parent.legacyPollEventId, '701');
    await claimLegacyPoll(redis as never, parent);
    redisValues.delete('issue:dedup:acme:widgets:42');
    assert.deepEqual(await scan(), [{ status: 'ignored', reason: 'duplicate_delivery' }]);
    assert.deepEqual(jobs, []);
    recordLabeled('AI');
    timeline.at(-1).id = 702;
    assert.equal((await scan())[0]?.status, 'accepted');
    assert.equal(jobs[0].data.legacyPollEventId, '702');
});

scanTest('waits for the delayed child, even if publishing the waiting marker failed', async scan => {
    tracker = { state: 'open', labels: ['AI', 'AI-waiting'] };
    const child = addJob('retry', { ...target, isChildJob: true, isRetryFromRateLimit: true }, 'delayed');
    assert.deepEqual(await scan(), [], 'current waiting marker is sufficient even with a lagging timeline');
    tracker.labels = ['AI'];
    assert.deepEqual(await scan(), [{ status: 'ignored', reason: 'job_already_queued' }]);
    assert.deepEqual(jobs, [child]);
    child.data = { ...child.data, repoName: 'different' };
    assert.equal((await scan())[0]?.status, 'accepted', 'different repository is independent');
});

scanTest('waits for a verified application even without a whitelist', async scan => {
    tracker = { state: 'open', labels: ['AI'] };
    timeline.length = 0;
    timelineRevision++;
    assert.equal((await scan())[0]?.status, 'ignored');
    assert.equal(jobs.length, 0, 'a lagging timeline cannot start an unreceipted parent');
    redisValues.clear();
    recordLabeled('AI');
    timeline.at(-1).id = 721;
    assert.equal((await scan())[0]?.status, 'accepted');
    assert.equal(jobs[0].data.legacyPollEventId, '721');
    assert.deepEqual(jobs[0].data.legacyProcessingMarkers, ['AI-processing', 'build-processing']);
});

scanTest('a newer trigger can supersede another waiting marker, but never its live retry', async scan => {
    tracker = { state: 'open', labels: ['AI', 'build-waiting'] };
    recordLabeled('build-waiting', 'AI');
    const child = addJob('retry', { ...target, triggeringLabel: 'build', isChildJob: true, isRetryFromRateLimit: true }, 'delayed');
    assert.deepEqual(await scan(), [{ status: 'ignored', reason: 'job_already_queued' }]);
    assert.deepEqual(tracker.labels, ['AI', 'build-waiting']);
    await child.remove();
    redisValues.clear();
    assert.equal((await scan())[0]?.status, 'accepted');
    assert.equal(jobs[0].data.triggeringLabel, 'AI');
    assert.deepEqual(tracker.labels, ['AI', 'build-waiting'], 'the new trigger does not own the other trigger’s label');
});

scanTest('a stale waiting marker is restorable only after an explicit renewal and after the retry is gone', async scan => {
    tracker = { state: 'open', labels: ['AI', 'AI-waiting'] };
    recordLabeled('AI-waiting', 'AI');
    const child = addJob('retry', { ...target, isChildJob: true, isRetryFromRateLimit: true }, 'delayed');
    assert.equal((await scan())[0]?.status, 'ignored');
    assert.deepEqual(tracker.labels, ['AI', 'AI-waiting']);
    await child.remove();
    assert.equal((await scan())[0]?.status, 'accepted');
    assert.deepEqual(tracker.labels, ['AI']);
});

for (const [cancelledTrigger, restoredTrigger] of [['build', 'AI'], ['AI', 'build']]) {
    test(`webhook restores ${restoredTrigger} after ${cancelledTrigger} cancellation and reaches admission`, async () => {
        addRunning('old', { ...target, triggeringLabel: cancelledTrigger });
        tracker = { state: 'open', labels: [] };
        await cancelWithdrawnIntent({ ...target, triggeringLabel: cancelledTrigger }, 'cancelled_label_removed', redis as never);
        assert.ok(tracker.labels.includes(`${cancelledTrigger}-cancelled`));
        tracker.labels.push(restoredTrigger);
        await reapplyTrigger(restoredTrigger);
        assert.deepEqual(discovered.at(-1).labels, [restoredTrigger]);
        const result = await admitDetectedIssue({ ...discovered.at(-1), triggeredBy: 'propr-dev[bot]' }, 'restore', redis as never);
        assert.equal(result.status, 'accepted');
        assert.equal(jobs.at(-1).data.triggeringLabel, restoredTrigger);
        assert.deepEqual(jobs.at(-1).data.legacyProcessingMarkers, ['AI-processing', 'build-processing']);
        assert.equal(states.get('old').terminalReason, 'cancelled_label_removed');
    });
}

for (const reason of ['cancelled_issue_closed', 'cancelled_label_removed'] as const) {
    for (const restoredTrigger of ['AI', 'build']) {
        test(`polling restores ${restoredTrigger} after ${reason} without a task, queue job or webhook`, async () => {
            addRunning('old');
            addJob('old-queued', target);
            tracker = { state: reason === 'cancelled_issue_closed' ? 'closed' : 'open', labels: [] };
            await reconcileTaskIntents(redis as never, ['acme/widgets']);
            assert.equal(jobs.length, 0);
            assert.ok(tracker.labels.includes('AI-cancelled'));
            const oldStates = JSON.stringify([...states]);
            tracker = { state: 'open', labels: [restoredTrigger, ...tracker.labels, `${restoredTrigger}-processing`] };
            recordLabeled(`${restoredTrigger}-processing`, restoredTrigger);
            await reconcileTaskIntents(redis as never, ['acme/widgets']);
            assert.equal((await pollRestoredIssues())[0]?.status, 'accepted');
            assert.deepEqual(tracker.labels, [restoredTrigger]);
            assert.equal(jobs.length, 1);
            assert.equal(jobs[0].data.triggeringLabel, restoredTrigger);
            assert.equal(JSON.stringify([...states]), oldStates, 'the old cancellation stays terminal');
        });
    }
}

for (const trigger of ['AI', 'build']) {
    test(`polling does not restart a closed ${trigger} issue that is reopened without reapplying the trigger`, async () => {
        addRunning('old', { ...target, triggeringLabel: trigger });
        tracker = { state: 'closed', labels: [trigger, `${trigger}-processing`] };
        recordLabeled(trigger);
        await reconcileTaskIntents(redis as never, ['acme/widgets']);
        assert.equal(states.get('old').terminalReason, 'cancelled_issue_closed');
        assert.ok(tracker.labels.includes(`${trigger}-cancelled`));
        tracker = { ...tracker, state: 'open' };
        assert.deepEqual(await pollRestoredIssues(), []);
        assert.ok(tracker.labels.includes(`${trigger}-cancelled`));
        assert.equal(jobs.length, 0);

        tracker = { ...tracker, labels: tracker.labels.filter((label: string) => label !== trigger) };
        tracker = { ...tracker, labels: [...tracker.labels, trigger] };
        recordLabeled(trigger);
        assert.equal((await pollRestoredIssues())[0]?.status, 'accepted');
        assert.equal(jobs.length, 1);
        assert.ok(!tracker.labels.includes(`${trigger}-cancelled`));
    });
}

test('polling skips a cancelled issue when the timeline cannot show trigger reapplication', async () => {
    tracker = { state: 'open', labels: ['AI', 'AI-cancelled'] };
    timeline.length = 0;
    timelineRevision++;
    assert.deepEqual(await pollRestoredIssues(), []);
    assert.deepEqual(tracker.labels, ['AI', 'AI-cancelled']);
});

test('polling skips a cancelled issue whose applied cancellation marker is not yet in the timeline', async () => {
    // The timeline shows only the original application; the issue already has
    // AI-cancelled, so its ordering against the trigger is unknown.
    tracker = { state: 'open', labels: ['AI', 'AI-cancelled'] };
    assert.deepEqual(await pollRestoredIssues(), []);
    assert.deepEqual(tracker.labels, ['AI', 'AI-cancelled']);
    assert.equal(jobs.length, 0);
    assert.deepEqual(requests.filter(r => !r.endpoint.startsWith('GET ')), []);
});

test('polling skips a cancelled issue whose timeline last shows the applied marker removed', async () => {
    tracker = { state: 'open', labels: ['AI', 'AI-cancelled'] };
    recordLabeled('AI-cancelled', 'AI');
    timeline.push({ event: 'unlabeled', label: { name: 'AI-cancelled' }, actor: { id: 1, login: 'propr-dev[bot]' } });
    timelineRevision++;
    assert.deepEqual(await pollRestoredIssues(), []);
    assert.deepEqual(tracker.labels, ['AI', 'AI-cancelled']);
    assert.equal(jobs.length, 0);
});

test('polling skips a cancelled issue whose trigger is found only across an unscanned timeline gap', async () => {
    const bot = { id: 1, login: 'propr-dev[bot]' };
    tracker = { state: 'open', labels: ['AI', 'AI-cancelled'] };
    pollingTimelinePages = Array.from({ length: 8 }, () => [{ event: 'commented' }]);
    pollingTimelinePages[0] = [{ event: 'labeled', label: { name: 'AI' }, actor: bot }];
    pollingTimelinePages[1] = [{ event: 'labeled', label: { name: 'AI-cancelled' }, actor: bot }];
    timelineRevision++;
    try {
        assert.deepEqual(await pollRestoredIssues(), []);
        assert.deepEqual(tracker.labels, ['AI', 'AI-cancelled']);
        assert.equal(jobs.length, 0);
    } finally {
        pollingTimelinePages = undefined;
    }
});

for (const phase of ['running', 'waiting', 'delayed', 'active', 'prioritized'] as const) {
    test(`restoration preserves ${phase} sibling work and its processing label`, async () => {
        tracker = { state: 'open', labels: ['AI', 'AI-processing', 'build-cancelled'] };
        recordLabeled('AI-processing', 'build-cancelled', 'AI');
        if (phase === 'running') addRunning('sibling');
        else addJob('sibling', target, phase);
        assert.equal(await restoreIssueTrigger(target), null);
        assert.equal((await pollRestoredIssues())[0]?.status, 'ignored');
        assert.ok(requests.every(r => r.endpoint.startsWith('GET ')));
        assert.ok(tracker.labels.includes('AI-processing'));
    });
}

test('polling retains completion exclusions on cancelled issues', async () => {
    tracker = { state: 'open', labels: ['AI', 'AI-done', 'build-cancelled'] };
    assert.deepEqual(await pollRestoredIssues(), []);
    assert.deepEqual(requests, []);
});

for (const change of ['closure', 'unlabel', 'sibling'] as const) {
    test(`restoration rechecks ${change} after retry backoff`, async () => {
        tracker = { state: 'open', labels: ['AI', 'AI-processing', 'build-cancelled'] };
        let deletes = 0;
        onRequest = endpoint => {
            if (!endpoint.startsWith('DELETE ')) return;
            deletes++;
            if (change === 'closure') tracker.state = 'closed';
            else if (change === 'unlabel') tracker.labels = ['AI-processing', 'build-cancelled'];
            else addRunning('sibling');
            throw Object.assign(new Error('temporary'), { status: 503 });
        };
        assert.equal(await restoreIssueTrigger(target), null);
        assert.equal(deletes, 1);
        assert.ok(tracker.labels.includes('build-cancelled'));
    });
}

test('restoration reads intent after awaited sibling scans', async () => {
    tracker = { state: 'open', labels: ['AI', 'build-cancelled'] };
    const stub = mock.method(queue, 'getJobs', async () => { tracker.state = 'closed'; return []; });
    try { assert.equal(await restoreIssueTrigger(target), null); }
    finally { stub.mock.restore(); }
    assert.ok(requests.every(r => r.endpoint.startsWith('GET ')));
});

test('restoration does not admit completion published during cleanup', async () => {
    tracker = { state: 'open', labels: ['AI', 'build-cancelled'] };
    recordLabeled('build-cancelled', 'AI');
    onRequest = endpoint => { if (endpoint.startsWith('DELETE ')) tracker.labels.push('AI-done'); };
    assert.equal((await pollRestoredIssues())[0]?.status, 'ignored');
    assert.equal(jobs.length, 0);
});

for (const path of ['admission', 'webhook', 'polling'] as const) {
    test(`${path} cancels a retry with a failure result and no PR`, async () => {
        const data = { ...target, isChildJob: true, agentAlias: 'codex', modelName: 'model', correlationId: 'original-request' };
        const job = addJob('retry', data, 'active');
        const id = intentJobTaskId(job);
        addRunning(id, data, path === 'admission' ? 'failed' : 'claude_execution');
        states.get(id).prResult = { status: 'failed', prCreated: false };
        states.get(id).worktreeInfo = { branchName: 'work-42' };
        tracker = { state: 'closed', labels: ['AI'] };
        if (path === 'admission') assert.equal(await preventWithdrawnJob(job), 'cancelled_issue_closed');
        else if (path === 'polling') await reconcileTaskIntents(redis as never, ['acme/widgets']);
        else await cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never);
        // The live retry's withdrawal is recorded on every path.
        assert.equal(states.get(id).terminalReason, 'cancelled_issue_closed');
    });
}

test('a failed retry is denied even when the terminal state guard preserves the old failure', async () => {
    addRunning('failed', target, 'failed');
    states.get('failed').prResult = { status: 'failed', prCreated: false };
    tracker = { state: 'closed', labels: ['AI'] };
    const stub = mock.method(manager, 'markTaskCancelled', async (id: string) => states.get(id));
    try { assert.equal(await preventWithdrawnJob(addJob('failed', target)), 'cancelled_issue_closed'); }
    finally { stub.mock.restore(); }
    assert.equal(states.get('failed').state, 'failed');
});

test('restoration preserves a sibling started during queue lookup', async () => {
    tracker = { state: 'open', labels: ['AI', 'AI-processing', 'build-cancelled'] };
    const stub = mock.method(queue, 'getJobs', async () => { addRunning('new-sibling'); return []; });
    try { assert.equal(await restoreIssueTrigger(target), null); }
    finally { stub.mock.restore(); }
    assert.ok(requests.every(r => r.endpoint.startsWith('GET ')));
});

test('restoration stops when intent is withdrawn between label deletions', async () => {
    tracker = { state: 'open', labels: ['AI', 'AI-processing', 'build-cancelled'] };
    onRequest = endpoint => { if (endpoint.startsWith('DELETE ')) tracker.state = 'closed'; };
    assert.equal(await restoreIssueTrigger(target), null);
    assert.deepEqual(requests.filter(r => r.endpoint.startsWith('DELETE ')).map(r => r.params.name), ['AI-processing']);
    assert.ok(tracker.labels.includes('build-cancelled'));
});

for (const kind of ['issue', 'pr'] as const) {
    test(`empty ${kind} cancellation skips GitHub reads and follow-up scans`, async t => {
        const scan = t.mock.method(manager, 'scanNonTerminalTasks');
        const scanQueue = t.mock.method(queue, 'getJobs');
        await cancelWithdrawnIntent({ ...target, kind }, kind === 'issue' ? 'cancelled_issue_closed' : 'cancelled_pr_closed', redis as never);
        assert.deepEqual(requests, []);
        assert.deepEqual(clearedLoops, []);
        assert.equal(scan.mock.callCount(), 1, 'only candidate discovery scans state');
        assert.equal(scanQueue.mock.callCount(), 1, 'only candidate discovery scans the queue');
    });
}

for (const reason of ['cancelled_issue_closed', 'cancelled_label_removed', 'cancelled_pr_closed'] as const) {
    test(`${reason} records durable cancellation before a slow container stop`, async () => {
        const ref = reason === 'cancelled_pr_closed' ? { ...target, kind: 'pr' as const, type: 'pr-comment', pullRequestNumber: 42 } : target;
        addRunning('slow-container', ref);
        tracker = { state: reason === 'cancelled_label_removed' ? 'open' : 'closed', labels: [], merged: false };
        let release!: () => void;
        stopContainerWait = new Promise<void>(resolve => { release = resolve; });
        const stopping = new Promise<void>(resolve => { onContainerStop = resolve; });
        const cancellation = cancelWithdrawnIntent(ref, reason, redis as never);
        await stopping;
        try {
            assert.equal(states.get('slow-container').terminalReason, reason);
            assert.equal(JSON.parse(redisValues.get('worker:abort:slow-container')!).reason, reason);
            // Restoration during Docker stop revokes label mutation authority.
            tracker = { state: 'open', labels: ['AI'], merged: false };
        } finally { release(); }
        await cancellation;
        assert.ok(requests.every(request => request.endpoint.startsWith('GET ')));
    });
}

for (const label of ['bug', 'llm-codex-astra']) {
    test(`webhook ${label} label on a reopened cancelled issue does not restart work`, async () => {
        addRunning('old');
        tracker = { state: 'closed', labels: ['AI', 'AI-processing'] };
        await cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never);
        assert.ok(tracker.labels.includes('AI-cancelled'));
        tracker = { ...tracker, state: 'open', labels: [...tracker.labels, label] };
        requests.length = 0;
        const deliver = (applied: string) => processWebhookEvent({
            repository: { full_name: 'acme/widgets' }, action: 'labeled', label: { name: applied },
            sender: { login: 'propr-dev[bot]', id: 1 },
            issue: { number: 42, state: 'open', labels: tracker.labels.map((name: string) => ({ name })) },
        }, 'issues', `labeled-${applied}`);
        await initializeWebhookHandler({
            issueProcessor: (issue, correlationId) => admitDetectedIssue(issue, correlationId, redis as never), commentProcessor: async () => {},
            commentDeletedHandler: async () => {}, commentEditedHandler: async () => {}, redisClient: redis as never,
        });
        try {
            const result = await deliver(label);
            assert.equal(result.status, 'ignored');
            assert.ok(requests.every(r => !r.endpoint.startsWith('DELETE ')));
            assert.ok(tracker.labels.includes('AI-cancelled'));
            assert.equal(jobs.length, 0);
            // Reapplying the trigger is renewed intent and still restarts work.
            tracker = { ...tracker, labels: tracker.labels.filter((name: string) => name !== 'AI') };
            tracker = { ...tracker, labels: [...tracker.labels, 'AI'] };
            recordLabeled('AI');
            assert.equal((await deliver('AI')).status, 'accepted');
            assert.ok(!tracker.labels.includes('AI-cancelled'));
            assert.equal(jobs.length, 1);
        } finally {
            await initializeWebhookHandler({
                issueProcessor: async issue => { discovered.push(issue); }, commentProcessor: async () => {},
                commentDeletedHandler: async () => {}, commentEditedHandler: async () => {}, redisClient: redis as never,
            });
        }
    });
}

test('a requeued retry is live sibling work for user-stop cleanup and restoration', async () => {
    addRunning('stopped', target, 'cancelled');
    states.get('stopped').terminalReason = 'cancelled_by_user';
    addRunning('retry', target, 'cancelled');
    states.get('retry').history.push({ state: 'cancelled', metadata: { jobResultStatus: 'requeued' } });
    addJob('retry', target, 'delayed');
    await updateWithdrawnIssueLabels(target, ['AI', 'build'], 'cancelled_by_user', 'stopped');
    assert.deepEqual(requests, []);
    tracker = { state: 'open', labels: ['AI', 'build-cancelled'] };
    assert.equal(await restoreIssueTrigger(target), null);
    assert.ok(requests.every(r => r.endpoint.startsWith('GET ')));
    assert.ok(tracker.labels.includes('build-cancelled'));
});

for (const sibling of ['same-trigger PR', 'other-trigger PR', 'no PR'] as const) {
    test(`completion trigger cleanup with a ${sibling} sibling preserves work and the completion marker`, async () => {
        addRunning('model-b');
        tracker = { state: 'open', labels: ['AI-processing', 'AI-done'] };
        if (sibling !== 'no PR') completedTaskRows.push({
            initial_job_data: JSON.stringify({ triggeringLabel: sibling === 'same-trigger PR' ? 'AI' : 'build' }),
            metadata: JSON.stringify({ pr: { number: 7, url: 'https://github.com/acme/widgets/pull/7' } }),
        });
        await cancelWithdrawnIntent(target, 'cancelled_label_removed', redis as never);
        assert.equal(states.get('model-b').terminalReason, undefined);
        assert.ok(tracker.labels.includes('AI-processing'));
        assert.ok(tracker.labels.includes('AI-done'));
        assert.ok(!tracker.labels.includes('AI-cancelled'));
        assert.ok(requests.every(request => request.endpoint.startsWith('GET ')));
    });
}

test('polling ignores a newer, since-removed application of another trigger on a reopened cancelled issue', async () => {
    addRunning('old');
    tracker = { state: 'closed', labels: ['AI', 'AI-processing'] };
    await reconcileTaskIntents(redis as never, ['acme/widgets']);
    assert.ok(tracker.labels.includes('AI-cancelled'));
    tracker = { ...tracker, state: 'open' };
    // `build` is applied and removed before the poll; AI was never reapplied.
    recordLabeled('build');
    timelineRevision++;
    requests.length = 0;
    assert.deepEqual(await pollRestoredIssues(), []);
    assert.ok(tracker.labels.includes('AI-cancelled'));
    assert.ok(requests.every(r => !r.endpoint.startsWith('DELETE ')));
    assert.equal(jobs.length, 0);
});

test('a failed cancellation marker keeps the exclusion labels so reopening cannot restart work', async () => {
    addRunning('old');
    recordLabeled('AI-processing');
    tracker = { state: 'closed', labels: ['AI', 'AI-processing', 'AI-waiting'] };
    onRequest = endpoint => {
        if (endpoint.startsWith('POST ')) throw Object.assign(new Error('Resource not accessible by integration'), { status: 403 });
    };
    await assert.rejects(cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never), /not accessible/);
    assert.equal(states.get('old').terminalReason, 'cancelled_issue_closed');
    assert.ok(requests.every(r => !r.endpoint.startsWith('DELETE ')));
    assert.deepEqual(tracker.labels, ['AI', 'AI-processing', 'AI-waiting']);
    // Reopened with its original trigger and no reapplication: discovery stays idle.
    onRequest = undefined;
    requests.length = 0;
    tracker = { ...tracker, state: 'open' };
    assert.deepEqual(await pollRestoredIssues(), []);
    assert.equal(jobs.length, 0);
});

test('polling keeps a processing-only issue idle without a newer trigger application', async () => {
    recordLabeled('AI-processing');
    tracker = { state: 'open', labels: ['AI', 'AI-processing'] };
    assert.deepEqual(await pollRestoredIssues(), []);
    assert.ok(requests.every(r => !r.endpoint.startsWith('DELETE ')));
    assert.equal(jobs.length, 0);
});

test('polling restores a processing-only issue whose cleanup failed once the trigger is reapplied', async () => {
    addRunning('old');
    recordLabeled('AI-processing');
    tracker = { state: 'open', labels: ['AI-processing'] };
    onRequest = endpoint => { if (endpoint.startsWith('POST ')) throw new Error('cleanup unavailable'); };
    await assert.rejects(cancelWithdrawnIntent(target, 'cancelled_label_removed', redis as never), /cleanup unavailable/);
    onRequest = undefined;
    assert.ok(!tracker.labels.includes('AI-cancelled'));
    assert.deepEqual(tracker.labels, ['AI-processing']);
    assert.equal(jobs.length, 0);
    // The reapplication webhook is missed; polling supplies recovery.
    tracker = { ...tracker, labels: ['AI', 'AI-processing'] };
    recordLabeled('AI');
    assert.equal((await pollRestoredIssues())[0]?.status, 'accepted');
    assert.deepEqual(tracker.labels, ['AI']);
    assert.equal(jobs.length, 1);
    assert.equal(states.get('old').terminalReason, 'cancelled_label_removed');
});

test('polling processing-only restoration preserves live sibling work', async () => {
    addRunning('sibling');
    recordLabeled('AI-processing', 'AI');
    tracker = { state: 'open', labels: ['AI', 'AI-processing'] };
    assert.equal((await pollRestoredIssues())[0]?.status, 'ignored');
    assert.ok(requests.every(r => !r.endpoint.startsWith('DELETE ')));
    assert.ok(tracker.labels.includes('AI-processing'));
});

for (const reason of ['cancelled_issue_closed', 'cancelled_label_removed'] as const) {
    test(`${reason} records withdrawal of a failed attempt's delayed retry and cleans its labels`, async () => {
        const data = { ...target, isChildJob: true, agentAlias: 'codex', modelName: 'model', correlationId: 'original-request' };
        const id = intentJobTaskId(addJob('retry', data, 'delayed'));
        addRunning(id, data, 'failed');
        tracker = { state: reason === 'cancelled_issue_closed' ? 'closed' : 'open', labels: ['AI-processing', 'AI-waiting'] };
        await cancelWithdrawnIntent(target, reason, redis as never);
        assert.equal(jobs.length, 0);
        assert.equal(states.get(id).state, 'cancelled');
        assert.equal(states.get(id).terminalReason, reason);
        assert.deepEqual(tracker.labels, ['AI-cancelled']);
    });
}

for (const phase of ['waiting', 'delayed', 'active', 'prioritized'] as const) {
    test(`a failed attempt's ${phase} retry is live sibling work for restoration and user-stop cleanup`, async () => {
        const data = { ...target, isChildJob: true, agentAlias: 'codex', modelName: 'model', correlationId: 'original-request' };
        const id = intentJobTaskId(addJob('retry', data, phase));
        addRunning(id, data, 'failed');
        tracker = { state: 'open', labels: ['AI', 'AI-processing'] };
        recordLabeled('AI');
        assert.equal(await restoreIssueTrigger(target), null);
        assert.equal((await pollRestoredIssues())[0]?.status ?? 'ignored', 'ignored');
        assert.deepEqual(jobs.map(job => job.id), ['retry']);
        assert.ok(requests.every(r => r.endpoint.startsWith('GET ')));
        addRunning('stopped', target, 'cancelled');
        states.get('stopped').terminalReason = 'cancelled_by_user';
        await updateWithdrawnIssueLabels(target, ['AI', 'build'], 'cancelled_by_user', 'stopped');
        assert.ok(requests.every(r => r.endpoint.startsWith('GET ')));
        assert.ok(tracker.labels.includes('AI-processing'));
    });
}

test('closure cleanup stops when a reopen swaps triggers between deletions', async () => {
    tracker = { state: 'closed', labels: ['AI', 'AI-processing', 'AI-waiting'] };
    onRequest = endpoint => {
        // The user reopens, removes AI and applies build, which is admitted.
        if (endpoint.startsWith('DELETE ') && tracker.state === 'closed') tracker = { state: 'open', labels: ['build', 'build-processing'] };
    };
    await updateWithdrawnIssueLabels(target, ['AI', 'build'], 'cancelled_issue_closed');
    assert.deepEqual(requests.filter(r => r.endpoint.startsWith('DELETE ')).map(r => r.params.name), ['AI-processing']);
    assert.deepEqual(tracker.labels, ['build', 'build-processing']);
});

// A queued request has no `-processing` label, so a failed `-cancelled` publish
// leaves nothing on GitHub to keep a reopened issue out of discovery.
const retainedCleanups = () => [...redisSets.get('intent:withdrawal-cleanup') ?? []];
async function closeQueuedIssueWithFailedMarker(status = 403) {
    addJob('queued', target);
    tracker = { state: 'closed', labels: ['AI'] };
    timeline.push({ event: 'closed' });
    timelineRevision++;
    let publishes = 0;
    onRequest = endpoint => {
        if (endpoint.startsWith('POST ')) {
            publishes++;
            throw Object.assign(new Error('Service Unavailable'), { status });
        }
    };
    await assert.rejects(cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never), /Service Unavailable/);
    onRequest = undefined;
    assert.equal(jobs.length, 0);
    assert.equal(states.get('queued').terminalReason, 'cancelled_issue_closed');
    assert.deepEqual(tracker.labels, ['AI'], 'no exclusion marker reached GitHub');
    assert.equal(retainedCleanups().length, 1);
    return publishes;
}
function reopen() {
    tracker = { ...tracker, state: 'open' };
    timeline.push({ event: 'reopened' });
    timelineRevision++;
}

test('a queued closure whose marker exhausts retries is not restarted by reopening without reapplying the trigger', async () => {
    assert.equal(await closeQueuedIssueWithFailedMarker(503), 3, 'every publish retry failed');
    reopen();
    assert.deepEqual(await pollRestoredIssues(), [{ status: 'ignored', reason: 'intent_not_current' }]);
    assert.equal(jobs.length, 0);
    assert.ok(tracker.labels.includes('AI-cancelled'), 'discovery publishes the retained exclusion');
    assert.deepEqual(retainedCleanups(), []);
    assert.deepEqual(await pollRestoredIssues(), []);
    // Reapplying the trigger is still renewed intent.
    tracker = { ...tracker, labels: [...tracker.labels.filter((label: string) => label !== 'AI'), 'AI'] };
    recordLabeled('AI');
    assert.equal((await pollRestoredIssues())[0]?.status, 'accepted');
    assert.equal(jobs.length, 1);
    assert.equal(states.get('queued').terminalReason, 'cancelled_issue_closed');
});

test('reconciliation retries a retained closure exclusion after the request left every scan', async () => {
    await closeQueuedIssueWithFailedMarker();
    await reconcileTaskIntents(redis as never, ['other/repo']);
    assert.equal(retainedCleanups().length, 1, 'only monitored repositories are settled');
    await reconcileTaskIntents(redis as never, ['acme/widgets']);
    assert.ok(tracker.labels.includes('AI-cancelled'));
    assert.deepEqual(retainedCleanups(), []);
    reopen();
    assert.deepEqual(await pollRestoredIssues(), []);
    assert.equal(jobs.length, 0);
});

test('a trigger reapplied after the closure releases a retained exclusion without a marker', async () => {
    await closeQueuedIssueWithFailedMarker();
    reopen();
    tracker = { ...tracker, labels: [] };
    tracker = { ...tracker, labels: ['AI'] };
    recordLabeled('AI');
    assert.equal((await pollRestoredIssues())[0]?.status, 'accepted');
    assert.ok(!tracker.labels.includes('AI-cancelled'));
    assert.deepEqual(retainedCleanups(), []);
});

test('discovery fails closed while a retained exclusion cannot be settled', async () => {
    await closeQueuedIssueWithFailedMarker();
    reopen();
    trackerError = Object.assign(new Error('Bad credentials'), { status: 401 });
    assert.deepEqual(await pollRestoredIssues(), [{ status: 'ignored', reason: 'intent_not_current' }]);
    assert.equal(jobs.length, 0);
    assert.equal(retainedCleanups().length, 1);
});

test('queue pickup of a closed issue retains its exclusion when the marker fails', async () => {
    const job = addJob('pickup', target, 'active');
    tracker = { state: 'closed', labels: ['AI'] };
    timeline.push({ event: 'closed' });
    onRequest = endpoint => {
        if (endpoint.startsWith('POST ')) throw Object.assign(new Error('Service Unavailable'), { status: 403 });
    };
    await assert.rejects(preventWithdrawnJob(job), /Service Unavailable/);
    onRequest = undefined;
    assert.equal(states.get('pickup').terminalReason, 'cancelled_issue_closed');
    jobs.length = 0;
    reopen();
    assert.deepEqual(await pollRestoredIssues(), [{ status: 'ignored', reason: 'intent_not_current' }]);
    assert.ok(tracker.labels.includes('AI-cancelled'));
    assert.equal(jobs.length, 0);
});

test('already cancelled admission of a late worker closure retains its exclusion when the marker fails', async () => {
    // The worker recorded the closure; its own cleanup failed and left no obligation.
    addRunning('late', target, 'cancelled');
    states.get('late').terminalReason = 'cancelled_issue_closed';
    const job = addJob('late', target, 'active');
    tracker = { state: 'closed', labels: ['AI'] };
    timeline.push({ event: 'closed' });
    onRequest = endpoint => {
        if (endpoint.startsWith('POST ')) throw Object.assign(new Error('Service Unavailable'), { status: 403 });
    };
    await assert.rejects(preventWithdrawnJob(job), /Service Unavailable/);
    onRequest = undefined;
    assert.equal(retainedCleanups().length, 1, 'the retry keeps an obligation after the request leaves every scan');
    jobs.length = 0;
    reopen();
    assert.deepEqual(await pollRestoredIssues(), [{ status: 'ignored', reason: 'intent_not_current' }]);
    assert.ok(tracker.labels.includes('AI-cancelled'));
    assert.deepEqual(retainedCleanups(), []);
    assert.equal(jobs.length, 0);
});

test('already cancelled admission releases its obligation once the exclusion stands', async () => {
    addRunning('late', target, 'cancelled');
    states.get('late').terminalReason = 'cancelled_issue_closed';
    tracker = { state: 'closed', labels: ['AI'] };
    assert.equal(await preventWithdrawnJob(addJob('late', target, 'active')), 'cancelled_issue_closed');
    assert.ok(tracker.labels.includes('AI-cancelled'));
    assert.deepEqual(retainedCleanups(), []);
});

test('a closure that stops nothing releases its retained exclusion', async () => {
    tracker = { state: 'closed', labels: ['AI'] };
    addJob('protected', target);
    closingPR = undefined;
    states.set('protected', { taskId: 'protected', issueRef: target, state: 'pending', prResult: { prNumber: 9 }, history: [] });
    await cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never);
    assert.equal(states.get('protected').state, 'pending');
    assert.deepEqual(retainedCleanups(), []);
});

for (const publish of ['succeeds', 'fails'] as const) {
    test(`a removed queued job whose cancellation is not recorded keeps its closure exclusion when the marker ${publish}`, async () => {
        addJob('queued', target);
        tracker = { state: 'closed', labels: ['AI'] };
        timeline.push({ event: 'closed' });
        timelineRevision++;
        const markTaskCancelled = manager.markTaskCancelled;
        manager.markTaskCancelled = async () => { throw new Error('Redis unavailable'); };
        onRequest = endpoint => {
            if (publish === 'fails' && endpoint.startsWith('POST ')) throw Object.assign(new Error('Service Unavailable'), { status: 403 });
        };
        try {
            await assert.rejects(cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never));
        } finally {
            manager.markTaskCancelled = markTaskCancelled;
            onRequest = undefined;
        }
        assert.equal(jobs.length, 0, 'the queued job was removed');
        assert.notEqual(states.get('queued')?.state, 'cancelled', 'the cancellation was not recorded');
        if (publish === 'succeeds') assert.ok(tracker.labels.includes('AI-cancelled'));
        else assert.equal(retainedCleanups().length, 1);
        reopen();
        assert.ok(!(await pollRestoredIssues()).some(result => result.status === 'accepted'));
        assert.equal(jobs.length, 0, 'reopening alone does not restart work');
        assert.ok(tracker.labels.includes('AI-cancelled'));
    });
}

test('a processing marker superseded by a pre-closure trigger reapplication does not release a closure exclusion', async () => {
    addRunning('old');
    tracker = { state: 'open', labels: ['AI', 'AI-processing'] };
    recordLabeled('AI-processing');
    // The user removes and reapplies the trigger while the task still owns `-processing`.
    timeline.push({ event: 'unlabeled', label: { name: 'AI' } });
    recordLabeled('AI');
    tracker = { state: 'closed', labels: ['AI', 'AI-processing'] };
    timeline.push({ event: 'closed' });
    timelineRevision++;
    onRequest = endpoint => {
        if (endpoint.startsWith('POST ')) throw Object.assign(new Error('Service Unavailable'), { status: 403 });
    };
    await assert.rejects(cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never), /Service Unavailable/);
    onRequest = undefined;
    assert.equal(states.get('old').terminalReason, 'cancelled_issue_closed');
    assert.deepEqual(tracker.labels, ['AI', 'AI-processing']);
    assert.equal(retainedCleanups().length, 1);
    reopen();
    await reconcileTaskIntents(redis as never, ['acme/widgets']);
    assert.ok(tracker.labels.includes('AI-cancelled'), 'settlement publishes an exclusion ordered after the trigger');
    assert.deepEqual(retainedCleanups(), []);
    assert.ok(!(await pollRestoredIssues()).some(result => result.status === 'accepted'));
    assert.equal(jobs.length, 0, 'reopening alone does not restart work');
});

test('a stale cancelled marker is republished so it is ordered after the trigger', async () => {
    tracker = { state: 'open', labels: ['AI', 'AI-cancelled'] };
    recordLabeled('AI-cancelled', 'AI');
    timeline.push({ event: 'closed' }, { event: 'reopened' });
    timelineRevision++;
    redisSets.set('intent:withdrawal-cleanup', new Set([JSON.stringify({ repoOwner: 'acme', repoName: 'widgets', number: 42, triggeringLabel: 'AI', id: 'x' })]));
    await reconcileTaskIntents(redis as never, ['acme/widgets']);
    assert.deepEqual(requests.filter(r => /^(POST|DELETE) /.test(r.endpoint)).map(r => [r.endpoint.split(' ')[0], r.params.name ?? r.params.labels[0]]),
        [['DELETE', 'AI-cancelled'], ['POST', 'AI-cancelled']]);
    assert.deepEqual(retainedCleanups(), []);
    assert.ok(!(await pollRestoredIssues()).some(result => result.status === 'accepted'));
    assert.equal(jobs.length, 0);
});

test('a cancelled marker applied after the trigger releases a retained exclusion without republishing', async () => {
    tracker = { state: 'open', labels: ['AI', 'AI-cancelled'] };
    recordLabeled('AI-cancelled');
    timeline.push({ event: 'closed' }, { event: 'reopened' });
    timelineRevision++;
    redisSets.set('intent:withdrawal-cleanup', new Set([JSON.stringify({ repoOwner: 'acme', repoName: 'widgets', number: 42, triggeringLabel: 'AI', id: 'x' })]));
    await reconcileTaskIntents(redis as never, ['acme/widgets']);
    assert.deepEqual(requests.filter(r => /^(POST|DELETE) /.test(r.endpoint)), []);
    assert.deepEqual(retainedCleanups(), []);
});

for (const failing of ['POST', 'DELETE']) {
    test(`a trigger reapplied during settlement ${failing} retry backoff retires the cleanup without a cancellation marker`, async () => {
        if (failing === 'POST') {
            await closeQueuedIssueWithFailedMarker(503);
            reopen();
        } else {
            // A stale marker precedes the trigger, so settlement removes it before republishing.
            tracker = { state: 'open', labels: ['AI', 'AI-cancelled'] };
            recordLabeled('AI-cancelled', 'AI');
            timeline.push({ event: 'closed' }, { event: 'reopened' });
            timelineRevision++;
            redisSets.set('intent:withdrawal-cleanup', new Set([JSON.stringify({ repoOwner: 'acme', repoName: 'widgets', number: 42, triggeringLabel: 'AI', id: 'x' })]));
        }
        requests.length = 0;
        let failures = 0;
        onRequest = endpoint => {
            if (!endpoint.startsWith(`${failing} `) || failures++ > 0) return;
            // The user removes and reapplies the trigger while the retry backs off.
            timeline.push({ event: 'unlabeled', label: { name: 'AI' } });
            recordLabeled('AI');
            throw Object.assign(new Error('temporary'), { status: 503 });
        };
        await reconcileTaskIntents(redis as never, ['acme/widgets']);
        onRequest = undefined;
        assert.equal(failures, 1, 'the failed request is not repeated once intent is renewed');
        assert.equal(requests.filter(r => r.endpoint.startsWith('POST ')).length, failing === 'POST' ? 1 : 0);
        assert.deepEqual(retainedCleanups(), []);
        assert.equal(timeline.at(-1).label.name, 'AI', 'no cancellation marker is ordered after the renewed trigger');
        assert.equal((await pollRestoredIssues())[0]?.status, 'accepted');
        assert.equal(jobs.length, 1);
        assert.ok(!tracker.labels.includes('AI-cancelled'));
    });
}

test('discovery admits a trigger reapplied while a settlement publication retries', async () => {
    await closeQueuedIssueWithFailedMarker(503);
    reopen();
    let failures = 0;
    onRequest = endpoint => {
        if (!endpoint.startsWith('POST ') || failures++ > 0) return;
        timeline.push({ event: 'unlabeled', label: { name: 'AI' } });
        recordLabeled('AI');
        throw Object.assign(new Error('temporary'), { status: 503 });
    };
    assert.deepEqual(await pollRestoredIssues(), [{ status: 'accepted', billing: { seatConsumed: false } }]);
    assert.ok(!tracker.labels.includes('AI-cancelled'));
    assert.deepEqual(retainedCleanups(), []);
    assert.equal(jobs.length, 1);
});

test('settlement that finds the issue closed again after retry backoff resumes the closure cleanup', async () => {
    await closeQueuedIssueWithFailedMarker(503);
    reopen();
    let failures = 0;
    onRequest = endpoint => {
        if (!endpoint.startsWith('POST ') || failures++ > 0) return;
        tracker = { ...tracker, state: 'closed' };
        timeline.push({ event: 'closed' });
        throw Object.assign(new Error('temporary'), { status: 503 });
    };
    await reconcileTaskIntents(redis as never, ['acme/widgets']);
    assert.ok(tracker.labels.includes('AI-cancelled'));
    assert.deepEqual(retainedCleanups(), []);
});

// F32: the job records the trigger whose application requested it, so
// removing that trigger cancels the work even while another trigger remains.
async function withAdmittingWebhook(run: (deliver: (applied: string) => Promise<any>) => Promise<void>) {
    const deliver = (applied: string) => processWebhookEvent({
        repository: { full_name: 'acme/widgets' }, action: 'labeled', label: { name: applied },
        sender: { login: 'propr-dev[bot]', id: 1 },
        issue: { id: 42, number: 42, state: 'open', labels: tracker.labels.map((name: string) => ({ name })) },
    }, 'issues', `labeled-${applied}`);
    await initializeWebhookHandler({
        issueProcessor: (issue, correlationId) => admitDetectedIssue(issue, correlationId, redis as never), commentProcessor: async () => {},
        commentDeletedHandler: async () => {}, commentEditedHandler: async () => {}, redisClient: redis as never,
    });
    try {
        await run(deliver);
    } finally {
        await initializeWebhookHandler({
            issueProcessor: async issue => { discovered.push(issue); }, commentProcessor: async () => {},
            commentDeletedHandler: async () => {}, commentEditedHandler: async () => {}, redisClient: redis as never,
        });
    }
}
async function closeAndReopenRetainingAI() {
    addRunning('old');
    tracker = { state: 'closed', labels: ['AI', 'AI-processing'] };
    timeline.push({ event: 'closed' });
    await cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never);
    assert.deepEqual(tracker.labels, ['AI', 'AI-cancelled']);
    reopen();
}
async function assertBuildRemovalCancels() {
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].data.triggeringLabel, 'build', 'the job records the trigger that renewed intent');
    tracker = { ...tracker, labels: tracker.labels.filter((name: string) => name !== 'build') };
    await removeTrigger('build', tracker.labels);
    assert.equal(jobs.length, 0, 'removing the renewing trigger cancels its work');
    assert.equal([...states.values()].at(-1).terminalReason, 'cancelled_label_removed');
}

test('webhook: a second trigger applied to a reopened cancelled issue owns the new job, and removing it cancels', async () => {
    await closeAndReopenRetainingAI();
    tracker = { ...tracker, labels: [...tracker.labels, 'build'] };
    recordLabeled('build');
    await withAdmittingWebhook(async deliver => {
        assert.equal((await deliver('build')).status, 'accepted');
        assert.deepEqual(tracker.labels, ['AI', 'build']);
    });
    await assertBuildRemovalCancels();
});

test('polling: a second trigger applied to a reopened cancelled issue owns the new job, and removing it cancels', async () => {
    await closeAndReopenRetainingAI();
    assert.deepEqual(await pollRestoredIssues(), [], 'reopening alone stays idle');
    tracker = { ...tracker, labels: [...tracker.labels, 'build'] };
    recordLabeled('build');
    assert.equal((await pollRestoredIssues())[0]?.status, 'accepted');
    assert.deepEqual(tracker.labels, ['AI', 'build']);
    await assertBuildRemovalCancels();
});

test('webhook: a second trigger that releases a retained closure exclusion owns the new job', async () => {
    await closeQueuedIssueWithFailedMarker();
    reopen();
    tracker = { ...tracker, labels: [...tracker.labels, 'build'] };
    recordLabeled('build');
    await withAdmittingWebhook(async deliver => {
        assert.equal((await deliver('build')).status, 'accepted');
    });
    assert.deepEqual(retainedCleanups(), []);
    await assertBuildRemovalCancels();
});

// F34: settlement releases the obligation without a marker, so polling finds
// no stale label; the trigger applied after the closure must still own the job.
async function reopenRetainedClosureApplyingBuild() {
    await closeQueuedIssueWithFailedMarker();
    reopen();
    tracker = { ...tracker, labels: [...tracker.labels, 'build'] };
    recordLabeled('build');
}
for (const settledBy of ['reconciliation', 'admission']) {
    test(`polling: a second trigger whose retained closure exclusion ${settledBy} releases owns the new job`, async () => {
        await reopenRetainedClosureApplyingBuild();
        if (settledBy === 'reconciliation') {
            await reconcileTaskIntents(redis as never, ['acme/widgets']);
            assert.deepEqual(retainedCleanups(), [], 'the trigger applied after the closure releases the obligation');
        }
        assert.equal((await pollRestoredIssues())[0]?.status, 'accepted');
        assert.deepEqual(tracker.labels, ['AI', 'build'], 'no marker was published');
        assert.deepEqual(retainedCleanups(), []);
        await assertBuildRemovalCancels();
    });
}

test('admission records the trigger settlement found applied after the closure when the producer named none', async () => {
    await reopenRetainedClosureApplyingBuild();
    const issue = { id: 42, number: 42, title: 't', url: 'u', repoOwner: 'acme', repoName: 'widgets', createdAt: '', updatedAt: '', triggeredBy: 'propr-dev[bot]' };
    assert.equal((await admitDetectedIssue({ ...issue, labels: ['AI', 'build'] }, 'lagging', redis as never)).status, 'accepted');
    assert.deepEqual(retainedCleanups(), []);
    await assertBuildRemovalCancels();
});

test('polling: the latest application among several present triggers owns the job', async () => {
    tracker = { state: 'open', labels: ['AI', 'build'] };
    recordLabeled('build');
    timeline.push({ event: 'unlabeled', label: { name: 'AI' } });
    recordLabeled('AI');
    assert.equal((await pollRestoredIssues())[0]?.status, 'accepted');
    assert.equal(jobs[0].data.triggeringLabel, 'AI');
    jobs.length = 0;
    redisValues.clear();
    timeline.push({ event: 'unlabeled', label: { name: 'build' } });
    recordLabeled('build');
    assert.equal((await pollRestoredIssues())[0]?.status, 'accepted');
    assert.equal(jobs[0].data.triggeringLabel, 'build');
});

test('admission ignores a renewed trigger that is no longer present or configured', async () => {
    const issue = { id: 42, number: 42, title: 't', url: 'u', repoOwner: 'acme', repoName: 'widgets', createdAt: '', updatedAt: '', triggeredBy: 'propr-dev[bot]' };
    assert.equal((await admitDetectedIssue({ ...issue, labels: ['AI'], renewedTrigger: 'build' }, 'c1', redis as never)).status, 'accepted');
    assert.equal(jobs.at(-1).data.triggeringLabel, 'AI');
    jobs.length = 0;
    redisValues.clear();
    assert.equal((await admitDetectedIssue({ ...issue, labels: ['AI', 'bug'], renewedTrigger: 'bug' }, 'c2', redis as never)).status, 'accepted');
    assert.equal(jobs.at(-1).data.triggeringLabel, 'AI');
});

test('pre-claim task persisted across a delay is not ownership; a confirmed local run still resumes', async () => {
    const job = addJob('delayed-claim', { ...target, isChildJob: true, hasDispatchSibling: false, initialProcessingMarkers: ['AI-processing'] });
    tracker = { state: 'open', labels: ['AI', 'AI-processing'] };
    const state = await manager.createTaskStateIfAbsent(job.id, { ...target, processingLabelPending: true });
    const fence = mock.fn(async () => {});
    await updateWithdrawnIssueLabels(target, ['AI'], 'cancelled_by_user', job.id);
    assert.deepEqual(requests, []);
    assert.equal(await preventWithdrawnJob(job, fence), 'issue_already_processing');
    assert.equal(fence.mock.callCount(), 1);
    assert.equal(state.terminalReason, 'skipped_issue_processing');
    assert.deepEqual(requests.map(r => r.endpoint), ['GET /repos/{owner}/{repo}/issues/{issue_number}']);
    states.set(job.id, { ...state, state: 'processing', issueRef: { ...target, processingLabelPending: false } });
    assert.equal(await preventWithdrawnJob(job), null);
});

for (const reason of ['cancelled_label_removed', 'cancelled_issue_closed'] as const) {
    for (const stage of ['queued', 'delayed', 'task only']) {
        test(`withdrawal leaves foreign processing labels intact (${reason}, ${stage})`, async () => {
            const id = 'pending3892';
            if (stage !== 'task only') addJob(id, { ...target, isChildJob: true, hasDispatchSibling: false, initialProcessingMarkers: ['AI-processing'] }, 'delayed');
            if (stage !== 'queued') await manager.createTaskStateIfAbsent(id, { ...target, processingLabelPending: true });
            tracker = { state: reason === 'cancelled_label_removed' ? 'open' : 'closed', labels: ['AI-processing', 'AI-waiting'] };
            await cancelWithdrawnIntent(target, reason, redis as never);
            assert.ok(tracker.labels.includes('AI-processing'));
            assert.ok(tracker.labels.includes('AI-cancelled'));
            assert.ok(!tracker.labels.includes('AI-waiting'));
            assert.equal(states.get(id)?.state, 'cancelled');
        });
    }
}
test('deferred closure exclusion remembers that the stopped task never claimed its label', async () => {
    addJob('queuedOnly', { ...target, isChildJob: true, hasDispatchSibling: false, initialProcessingMarkers: ['AI-processing'] });
    tracker = { state: 'closed', labels: ['AI', 'AI-processing'] };
    await cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never, { deferGitHubCleanup: true });
    assert.equal(requests.filter(r => r.endpoint.startsWith('DELETE')).length, 0);
    states.clear();
    await reconcileTaskIntents(redis as never, ['acme/widgets']);
    assert.ok(tracker.labels.includes('AI-processing'));
    assert.ok(tracker.labels.includes('AI-cancelled'));
});

for (const child of ['none', 'pending', 'confirmed']) {
    test(`an ordinary dispatcher cannot authorize label cleanup (child: ${child})`, async () => {
        addJob('dispatch', { ...target, legacyProcessingMarkers: ['AI-processing'], correlationId: 'parent' }, 'active');
        if (child !== 'none') addJob('child', { ...target, isChildJob: true, hasDispatchSibling: false, initialProcessingMarkers: ['AI-processing'] });
        if (child === 'confirmed') await manager.createTaskStateIfAbsent('child', { ...target, processingLabelPending: false });
        tracker = { state: 'open', labels: ['AI-processing'] };
        await cancelWithdrawnIntent(target, 'cancelled_label_removed', redis as never);
        assert.equal(tracker.labels.includes('AI-processing'), child !== 'confirmed');
    });
}

for (const path of ['direct', 'pickup', 'immediate', 'retained'] as const) {
    test(`closure limits confirmed processing cleanup to the local trigger (${path})`, async () => {
        tracker = { state: 'closed', labels: ['AI-processing', 'build-processing', 'AI-waiting'] };
        if (path === 'direct') {
            await updateWithdrawnIssueLabels(target, ['AI', 'build'], 'cancelled_issue_closed');
        } else {
            const job = addJob('confirmed', { ...target, isChildJob: true, hasDispatchSibling: false, initialProcessingMarkers: ['AI-processing', 'build-processing'] }, 'active');
            await manager.createTaskStateIfAbsent(job.id, { ...target, processingLabelPending: false });
            if (path === 'pickup') {
                assert.equal(await preventWithdrawnJob(job), 'cancelled_issue_closed');
            } else {
                await cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never, { deferGitHubCleanup: path === 'retained' });
                if (path === 'retained') {
                    states.clear();
                    jobs.length = 0;
                    await reconcileTaskIntents(redis as never, ['acme/widgets']);
                }
            }
        }
        assert.ok(!tracker.labels.includes('AI-processing'));
        assert.ok(!tracker.labels.includes('AI-waiting'));
        assert.ok(tracker.labels.includes('AI-cancelled'));
        assert.ok(tracker.labels.includes('build-processing'));
        assert.ok(requests.every(r => r.params.name !== 'build-processing'));
    });
}

test('closure releases both locally confirmed processing labels even when the event names only one', async () => {
    tracker = { state: 'closed', labels: ['AI-processing', 'build-processing'] };
    for (const triggeringLabel of ['AI', 'build']) {
        await manager.createTaskStateIfAbsent(triggeringLabel, { ...target, triggeringLabel, processingLabelPending: false });
    }
    await cancelWithdrawnIntent(target, 'cancelled_issue_closed', redis as never);
    assert.ok(!tracker.labels.includes('AI-processing'));
    assert.ok(!tracker.labels.includes('build-processing'));
});
