import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import type { Job } from 'bullmq';
import type { IssueJobData } from '@propr/core';
import { createNoChangeCompletionStoreDouble } from './fixtures/noChangeCompletionStoreDouble.js';

process.env.PROPR_DEMO_MODE = 'true';
const core = await import('@propr/core');
const log = { info() {}, debug() {}, warn() {}, error() {} };

interface StoredTask { state: string; terminalReason?: string; reason?: string }
const tasks = new Map<string, StoredTask>();
const redis = createNoChangeCompletionStoreDouble();
let liveLabels: string[] = [];
let beforeRead: (() => void) | undefined;
let labelWithdrawalDetected = true;
const ran: string[] = [];
const nestings: Array<ReturnType<typeof core.currentAgentAdmissionNesting>> = [];

const stateManager = {
  createTaskStateIfAbsent: async (taskId: string) => {
    if (!tasks.has(taskId)) tasks.set(taskId, { state: 'pending' });
    return { taskId, ...tasks.get(taskId)! };
  },
  getTaskState: async (taskId: string) => tasks.has(taskId) ? { taskId, ...tasks.get(taskId)! } : null,
  updateTaskState: async (taskId: string, state: string) => { tasks.set(taskId, { ...tasks.get(taskId), state }); },
  markTaskCancelled: async (taskId: string, _by: string, metadata: { reason?: string; terminalReason?: string }) => {
    tasks.set(taskId, { state: 'cancelled', reason: metadata.reason, terminalReason: metadata.terminalReason });
    return { taskId, ...tasks.get(taskId)! };
  },
  markTaskCompleted: async (taskId: string) => { tasks.set(taskId, { state: 'completed' }); },
  markTaskFailed: async (taskId: string) => { tasks.set(taskId, { state: 'failed' }); },
};

await mock.module('@propr/core', { namedExports: {
  ...core,
  db: () => ({ where: () => ({ update: async () => undefined }) }),
  withdrawnIntentReason: (...args: Parameters<typeof core.withdrawnIntentReason>) => labelWithdrawalDetected ? core.withdrawnIntentReason(...args) : null,
  associateSubmissionTask: async () => undefined,
  findIssueSubmission: async () => undefined,
  readIssueCostCapOverride: async () => undefined,
  logger: { ...log, withCorrelation: () => log },
  addModelSpecificDelay: async () => undefined,
  updatePlanIssueTaskId: async () => undefined,
  ensureRepoCloned: async () => '/tmp/repository',
  ensureGitRepository: async () => undefined,
  loadSettings: async () => ({ worker_concurrency: 1 }),
} });
const { handleDispatchWithDeps } = await import('../src/jobs/issueJobDispatcher.js');
await mock.module('../src/jobs/issueJobDispatcher.js', { namedExports: { handleDispatch: async () => ({ status: 'dispatched' }) } });
await mock.module('../src/jobs/issueJobHelpers.js', { namedExports: {
  handleUsageLimitError: async () => undefined,
  handleGenericError: async (error: Error) => { throw error; },
  updateTaskTitleInStorage: async () => undefined,
  buildFinalResult: () => ({ status: 'processed' }),
} });
await mock.module('../src/jobs/issueJobPostProcessing.js', { namedExports: { performFinalValidation: async () => undefined } });
const github = await import('../src/jobs/issueJob/github.js');
await mock.module('../src/jobs/issueJob/index.js', { namedExports: {
  initializeJobContext: async (job: Job<IssueJobData>) => ({
    jobId: job.id, issueRef: job.data, correlationId: 'submission', correlatedLogger: log, stateManager,
    agentAlias: 'claude', modelName: job.data.modelName, taskId: `task-${job.data.modelName}`,
    AI_PROCESSING_TAG: 'AI-processing', AI_DONE_TAG: 'AI-done', AI_WAITING_TAG: 'AI-waiting', AI_PRIMARY_TAG: 'AI', PR_LABEL: 'PR',
  }),
  getAuthenticatedClient: async () => ({
    auth: async () => ({ token: 'fixture' }),
    request: async () => {
      beforeRead?.();
      return { data: { state: 'open', title: 'Fix dates', body: 'Fix invoice dates', labels: liveLabels.map(name => ({ name })) } };
    },
  }),
  checkLabelConditions: github.checkLabelConditions,
  ensureProcessingLabel: async () => { if (!liveLabels.includes('AI-processing')) liveLabels.push('AI-processing'); },
  // Each model's post-processing swaps the processing label for the done label, as a finished run does.
  executeWorktreeOperations: async ({ job }: { job: Job<IssueJobData> }) => {
    ran.push(job.data.modelName!);
    nestings.push(core.currentAgentAdmissionNesting());
    liveLabels = [...liveLabels.filter(label => label !== 'AI' && label !== 'AI-processing' && label !== 'AI-done'), 'AI-done'];
    return { worktreeInfo: { worktreePath: '/tmp/worktree' }, claudeResult: { success: true }, postProcessingResult: { success: true, pr: { number: 1, url: 'https://github.com/o/r/pull/1' } }, commitResult: null };
  },
  markTaskComplete: async ({ taskId }: { taskId: string }) => { tasks.set(taskId, { state: 'completed' }); },
} });
const workflowJobs = await import('../src/jobs/repositoryWorkflow.js');
await mock.module('../src/jobs/repositoryWorkflow.js', { namedExports: { ...workflowJobs, prepareRepositoryWorkflow: async () => undefined } });
await mock.module('../src/jobs/issueJob/config.js', { namedExports: {
  redisClient: redis,
  DEFAULT_MODEL_NAME: 'model', getPrimaryProcessingLabels: async () => ['AI'], getPrLabel: async () => 'PR',
} });
const { processGitHubIssueJob } = await import('../src/jobs/processGitHubIssueJob.js');
after(core.closeConnection);

function childJob(modelName: string, extra: Partial<IssueJobData> = {}, dispatchLabels = ['AI']): Job<IssueJobData> {
  const job = {
    id: `issue-o-r-7-claude-${modelName}-main`, name: 'processGitHubIssue',
    data: {
      repoOwner: 'o', repoName: 'r', number: 7, isChildJob: true, agentAlias: 'claude', modelName, correlationId: 'submission',
      baseBranch: 'main', dispatchId: 'dispatch-job-1', dispatchIssueLabels: dispatchLabels, repoPayload: { defaultBranch: 'main' },
      issuePayload: { title: 'Fix dates', body: 'Fix invoice dates', labels: [...liveLabels].map(name => ({ name })) },
      ...extra,
    } as IssueJobData,
    updateData: async (data: IssueJobData) => { job.data = data; },
    updateProgress: async () => undefined,
  };
  return job as unknown as Job<IssueJobData>;
}

beforeEach(() => {
  beforeRead = undefined;
  redis.clear();
  tasks.clear(); ran.length = 0; nestings.length = 0; liveLabels = ['AI']; labelWithdrawalDetected = true;
});

test('a single-model rate-limit retry cannot use the sibling exception after done, including pre-upgrade jobs', async () => {
  liveLabels = ['AI-done'];
  for (const [model, extra] of [['legacy', {}], ['single', { hasDispatchSibling: false }]] as const) {
    const result = await processGitHubIssueJob(childJob(model, { isRetryFromRateLimit: true, ...extra }));
    assert.equal(result.status, 'skipped');
    assert.equal(tasks.get('task-' + model)?.terminalReason, 'skipped_issue_done');
  }
  assert.deepEqual(ran, []);
});

test('a delayed model may resume after completion by its own request but not by a later one', async () => {
  const first = childJob('model-a', { hasDispatchSibling: true, triggeringLabel: 'AI' });
  assert.equal((await processGitHubIssueJob(first)).status, 'processed');
  const retry = (name: string) => childJob(name, { hasDispatchSibling: true, triggeringLabel: 'AI', isRetryFromRateLimit: true });
  assert.equal((await processGitHubIssueJob(retry('model-b'))).status, 'processed');
  liveLabels = ['AI'];
  assert.equal((await processGitHubIssueJob(childJob('next', { correlationId: 'newer', triggeringLabel: 'AI' }))).status, 'processed');
  assert.equal((await processGitHubIssueJob(retry('model-c'))).status, 'skipped');
  assert.deepEqual(ran, ['model-a', 'model-b', 'next']);
});

test('with concurrency 1, models of one request still run after the first labels the issue done', async () => {
  const models = ['model-a', 'model-b', 'model-c'];
  // One worker slot: each sibling starts only after the previous one finished and labelled the issue.
  for (const model of models) {
    const result = await processGitHubIssueJob(childJob(model));
    assert.equal(result.status, 'processed', `${model} ran`);
  }
  assert.deepEqual(ran, models);
  assert.deepEqual(models.map(model => tasks.get(`task-${model}`)?.state), ['completed', 'completed', 'completed']);
  assert.deepEqual(liveLabels, ['AI-done'], 'the issue ends done with its trigger and processing labels removed');
});

test('a stale job on an already-done issue is skipped and its task ends instead of staying pending', async () => {
  liveLabels = ['AI', 'AI-done'];
  const stale = [
    childJob('legacy', { dispatchId: undefined }),
    // Dispatched after an earlier, separate request had already finished the issue.
    childJob('late', {}, ['AI', 'AI-done']),
  ];
  for (const job of stale) {
    const result = await processGitHubIssueJob(job);
    assert.deepEqual(result, { status: 'skipped', reason: 'Already done', issueNumber: 7 });
  }
  assert.deepEqual(ran, []);
  for (const model of ['legacy', 'late']) {
    const task = tasks.get(`task-${model}`);
    assert.equal(task?.state, 'cancelled');
    assert.equal(task?.terminalReason, 'skipped_issue_done');
    assert.equal(task?.reason, 'Skipped because the issue was already completed by another run.');
  }
});

test('a duplicate delivery of a sibling that already completed is skipped and keeps its completed task', async () => {
  await processGitHubIssueJob(childJob('model-a'));
  const result = await processGitHubIssueJob(childJob('model-a'));
  assert.equal(result.status, 'skipped');
  assert.deepEqual(ran, ['model-a']);
  assert.deepEqual(tasks.get('task-model-a'), { state: 'completed' });
});

test('the primary-tag-removed skip also ends its task', async () => {
  // The withdrawal check normally catches this first; the label gate must still not orphan the task.
  labelWithdrawalDetected = false;
  liveLabels = ['bug'];
  const result = await processGitHubIssueJob(childJob('model-a'));
  assert.deepEqual(result, { status: 'skipped', reason: 'Primary tag missing', issueNumber: 7 });
  assert.equal(tasks.get('task-model-a')?.state, 'cancelled');
  assert.equal(tasks.get('task-model-a')?.terminalReason, 'cancelled_label_removed');
});

test('a retried dispatch whose first child already finished the issue still runs its remaining models', async () => {
  liveLabels = ['AI', 'llm-model-a', 'llm-model-b', 'llm-model-c'];
  const queued = new Map<string, { name: string; data: IssueJobData }>();
  let failNextAdd = false;
  const deps = {
    findSubmission: async () => undefined,
    getAuthenticatedOctokit: async () => ({ request: async () => ({ data: { labels: liveLabels.map(name => ({ name })) } }) }),
    withRetry: async (fn: () => Promise<unknown>) => fn(),
    retryConfigs: { githubApi: {} },
    validateRepositoryInfo: async () => ({ isValid: true, repoData: { defaultBranch: 'main' } }),
    issueQueue: { add: async (name: string, data: IssueJobData, opts: { jobId: string }) => {
      if (failNextAdd && queued.size === 1) throw new Error('redis connection lost');
      if (!queued.has(opts.jobId)) queued.set(opts.jobId, { name, data });
    } },
    resolveLlmLabel: async (model: string) => ({ agentAlias: 'claude', model }),
    getAllCustomLabels: async () => [],
    saveDispatchData: (job: Job<IssueJobData>, data: IssueJobData) => job.updateData(data),
  } as unknown as Parameters<typeof handleDispatchWithDeps>[1];
  // BullMQ hands a retry the job data it stored, not the previous attempt's in-memory copy.
  let stored: IssueJobData = { repoOwner: 'o', repoName: 'r', number: 7, correlationId: 'submission' } as IssueJobData;
  const dispatcherAttempt = () => ({
    id: 'dispatch-job-1', name: 'processGitHubIssue', data: structuredClone(stored),
    updateData: async (data: IssueJobData) => { stored = structuredClone(data); },
  }) as unknown as Job<IssueJobData>;
  const runChild = (jobId: string) => processGitHubIssueJob({
    id: jobId, ...structuredClone(queued.get(jobId)!), updateData: async () => undefined, updateProgress: async () => undefined,
  } as unknown as Job<IssueJobData>);

  failNextAdd = true;
  await assert.rejects(handleDispatchWithDeps(dispatcherAttempt(), deps), /redis connection lost/);
  assert.deepEqual([...queued.keys()], ['issue-o-r-7-claude-model-a-main'], 'only the first child was accepted');
  assert.equal(queued.values().next().value?.data.hasDispatchSibling, true);
  // The accepted child finishes and labels the issue done before the dispatcher retries.
  assert.equal((await runChild('issue-o-r-7-claude-model-a-main')).status, 'processed');
  assert.ok(liveLabels.includes('AI-done'));

  failNextAdd = false;
  assert.equal((await handleDispatchWithDeps(dispatcherAttempt(), deps)).status, 'dispatched');
  for (const model of ['model-b', 'model-c']) {
    const result = await runChild(`issue-o-r-7-claude-${model}-main`);
    assert.equal(result.status, 'processed', `${model} ran after the retried dispatch`);
  }
  assert.deepEqual(ran, ['model-a', 'model-b', 'model-c']);
  assert.deepEqual(['model-a', 'model-b', 'model-c'].map(model => tasks.get(`task-${model}`)?.state), ['completed', 'completed', 'completed']);

  // A new dispatch that first sees the issue done still records it, so its children stay stale.
  stored = { repoOwner: 'o', repoName: 'r', number: 7, correlationId: 'submission' } as IssueJobData;
  queued.clear();
  await handleDispatchWithDeps(dispatcherAttempt(), deps);
  assert.ok(stored.dispatchIssueLabels?.includes('AI-done'));
  assert.deepEqual(await runChild('issue-o-r-7-claude-model-b-main'), { status: 'skipped', reason: 'Already done', issueNumber: 7 });
});

test('an issue created by an orchestrating goal carries its parent link from the body marker into the child job and its admission context', async () => {
  process.env.SYSTEM_TASK_SECRET = 'issue-goal-regression-key';
  const nonce = core.createGoalParentNonce('goal-under-test');
  const queued = new Map<string, IssueJobData>();
  const deps = {
    findSubmission: async () => undefined,
    getAuthenticatedOctokit: async () => ({ request: async () => ({ data: { body: `Implement parsing.\n\n${core.parentExecutionMarker(nonce, { repoOwner: 'o', repoName: 'r', number: 7 })}`, labels: liveLabels.map(name => ({ name })) } }) }),
    withRetry: async (fn: () => Promise<unknown>) => fn(),
    retryConfigs: { githubApi: {} },
    validateRepositoryInfo: async () => ({ isValid: true, repoData: { defaultBranch: 'main' } }),
    issueQueue: { add: async (_name: string, data: IssueJobData, opts: { jobId: string }) => { queued.set(opts.jobId, data); } },
    resolveLlmLabel: async (model: string) => ({ agentAlias: 'claude', model }),
    getAllCustomLabels: async () => [],
    saveDispatchData: async () => undefined,
  } as unknown as Parameters<typeof handleDispatchWithDeps>[1];
  liveLabels = ['AI', 'llm-model-a'];
  const dispatcher = { id: 'dispatch-goal', name: 'processGitHubIssue', data: { repoOwner: 'o', repoName: 'r', number: 7, correlationId: 'submission' }, updateData: async () => undefined } as unknown as Job<IssueJobData>;
  await handleDispatchWithDeps(dispatcher, deps);
  const [child] = [...queued.values()];
  assert.equal(child.hasDispatchSibling, false);
  assert.equal(child.agentAdmissionParent, core.goalParentScope(nonce));
  assert.equal((await processGitHubIssueJob({ id: 'child', data: child, updateData: async () => undefined, updateProgress: async () => undefined } as unknown as Job<IssueJobData>)).status, 'processed');
  assert.deepEqual(nestings, [{ parent: core.goalParentScope(nonce) }], 'the task runs on behalf of the goal session');
  queued.clear();
  await handleDispatchWithDeps({ ...dispatcher, data: { ...dispatcher.data, number: 8, agentAdmissionParent: core.goalParentScope(nonce) } } as Job<IssueJobData>, deps);
  assert.equal([...queued.values()][0].agentAdmissionParent, undefined, 'dispatch clears a copied marker and stale queue scope');
  await processGitHubIssueJob({ id: 'copied', data: { ...child, number: 8 }, updateData: async () => undefined, updateProgress: async () => undefined } as unknown as Job<IssueJobData>);
  assert.equal(nestings[1], undefined, 'a copied marker and persisted parent scope cannot authorize another issue');
  // An issue without the marker is ordinary top-level work.
  await processGitHubIssueJob(childJob('model-b'));
  assert.equal(nestings[2], undefined);
});

test('an unknown agent alias posts the configuration error before dispatching any children', async () => {
  const message = 'No agent with alias `claude` is configured; add one in Settings → Agents (or `create_agent_configuration`).';
  const issueQueueAdd = mock.fn();
  const posted: string[] = [];
  const deps = {
    findSubmission: async () => undefined,
    getAuthenticatedOctokit: async () => ({
      request: async (endpoint: string, options: { body?: string }) => {
        if (endpoint.startsWith('POST ')) posted.push(options.body!);
        if (endpoint.endsWith('/comments')) return { data: [] };
        return { data: { labels: [{ name: 'AI' }, { name: 'llm-claude' }] } };
      },
    }),
    withRetry: async (fn: () => Promise<unknown>) => fn(),
    retryConfigs: { githubApi: {} },
    validateRepositoryInfo: async () => ({ isValid: true, repoData: { defaultBranch: 'main' } }),
    issueQueue: { add: issueQueueAdd },
    resolveLlmLabel: async (label: string, options: { requireConfiguredAgent: boolean }) => {
      assert.deepEqual([label, options.requireConfiguredAgent], ['claude', true]);
      throw new core.UnknownAgentAliasError(label);
    },
  } as unknown as Parameters<typeof handleDispatchWithDeps>[1];
  const job = { id: 'missing-agent', name: 'processGitHubIssue', data: { repoOwner: 'o', repoName: 'r', number: 7 } } as Job<IssueJobData>;

  await assert.rejects(handleDispatchWithDeps(job, deps), { name: 'UnrecoverableError', message });
  assert.equal(issueQueueAdd.mock.callCount(), 0);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].split('\n')[0], message);
});

test('the versioned matrix takes the durable publication path, never legacy queue adds', async () => {
  liveLabels = ['AI', 'llm-model-a', 'llm-model-b'];
  const rows: IssueJobData[] = [];
  const deps = {
    findSubmission: async () => undefined,
    getAuthenticatedOctokit: async () => ({ request: async () => ({ data: { labels: liveLabels.map(name => ({ name })) } }) }),
    withRetry: async (fn: () => Promise<unknown>) => fn(),
    retryConfigs: { githubApi: {} },
    validateRepositoryInfo: async () => ({ isValid: true, repoData: { defaultBranch: 'main' } }),
    issueQueue: { add: async () => assert.fail('versioned dispatch must never add a legacy child') },
    resolveLlmLabel: async (model: string) => ({ agentAlias: 'claude', model }),
    getAllCustomLabels: async () => [],
    saveDispatchData: async () => undefined,
    persistMatrix: async (children: { data: IssueJobData }[]) => { rows.push(...children.map(child => child.data)); },
  } as unknown as Parameters<typeof handleDispatchWithDeps>[1];
  const dispatcher = { id: 'dispatch-durable', name: 'processGitHubIssue', data: { repoOwner: 'o', repoName: 'r', number: 7, correlationId: 'durable' } } as Job<IssueJobData>;
  assert.deepEqual(await handleDispatchWithDeps(dispatcher, deps), { status: 'dispatched', jobsEnqueued: 2, issueNumber: 7 });
  assert.deepEqual(rows.map(row => row.modelName).sort(), ['model-a', 'model-b']);
  assert.ok(rows.every(row => row.dispatchId === 'dispatch-durable'));
  assert.ok(rows.every(row => row.hasDispatchSibling));
});

for (const at of [1, 2]) {
  test(`a competing marker on issue read ${at} during admission prevents launch and cleanup`, async () => {
    let reads = 0;
    beforeRead = () => { if (++reads === at) liveLabels.push('Build-processing'); };
    const job = childJob('solo', { hasDispatchSibling: false, initialProcessingMarkers: ['AI-processing', 'build-processing'] });
    assert.deepEqual(await processGitHubIssueJob(job), { status: 'skipped', reason: 'issue_already_processing', issueNumber: 7 });
    assert.equal(tasks.get('task-solo')?.terminalReason, 'skipped_issue_processing');
    assert.deepEqual(ran, []);
    assert.deepEqual(liveLabels, ['AI', 'Build-processing']);
  });
}
