import { after, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Job } from 'bullmq';
import type { IssueJobData } from '@propr/core';

process.env.PROPR_DEMO_MODE = 'true';

const { handleDispatchWithDeps } = await import('../src/jobs/issueJobDispatcher.ts');
const { closeConnection } = await import('../packages/core/src/db/connection.ts');

after(async () => {
  await closeConnection();
});

function dispatcherFixture() {
    const queuedJobs: Array<{
      jobName: string;
      jobData: IssueJobData;
      options: { jobId: string; removeOnComplete: boolean; removeOnFail: boolean };
    }> = [];
    const order: string[] = [];
    const mockOctokit = {
      request: mock.fn(async () => ({
        data: {
          labels: [
            { name: 'AI' },
            { name: 'level-low' },
            { name: 'level-max' },
            { name: 'base-develop' },
            { name: 'llm-codex-gpt55' },
          ],
        },
      })),
    };
    const deps = {
        resolveSubmissionRetry: async () => null,
      findSubmission: async () => undefined,
        recordDispatch: async () => undefined,
        recordDispatchFailure: async () => undefined,
      getAuthenticatedOctokit: mock.fn(async () => mockOctokit),
      withRetry: mock.fn(async (fn: () => Promise<unknown>) => fn()),
      retryConfigs: {
        githubApi: {},
      },
      validateRepositoryInfo: mock.fn(async () => ({
        isValid: true,
        repoData: {
          defaultBranch: 'main',
        },
      })),
      issueQueue: {
        add: mock.fn(async (
          jobName: string,
          jobData: IssueJobData,
          options: { jobId: string; removeOnComplete: boolean; removeOnFail: boolean }
        ) => {
          queuedJobs.push({ jobName, jobData, options });
          order.push(`enqueue:${jobData.correlationId}`);
        }),
      },
      getDefaultModel: mock.fn(() => 'fallback-model'),
      resolveLlmLabel: mock.fn(async () => ({
        agentAlias: 'codex',
        model: 'codex:gpt-5.5',
      })),
      resolveCustomLabel: mock.fn(async () => null),
      getAllCustomLabels: mock.fn(async () => []),
      resolveDefaultAgentForDispatcher: mock.fn(async () => ({
        agentAlias: 'default',
        modelToUse: 'fallback-model',
      })),
      registerRequest: mock.fn(async (issue: IssueJobData) => { order.push(`register:${issue.correlationId}`); }),
    } as unknown as Parameters<typeof handleDispatchWithDeps>[1];
    return { queuedJobs, order, deps };
}

function parentJob(data: Partial<IssueJobData> = {}): Job<IssueJobData> {
    return {
      id: 'parent-job',
      name: 'processGitHubIssue',
      data: {
        repoOwner: 'integry',
        repoName: 'propr',
        number: 1701,
        correlationId: 'test-correlation',
        ...data,
      },
      updateData: async () => undefined,
    } as unknown as Job<IssueJobData>;
}

describe('issueJobDispatcher handleDispatch', () => {
  const markers = ['AI-processing', 'build-processing'];

  for (const [source, payload, marker] of [
    ['webhook', { legacyProcessingMarkers: markers }, 'AI-processing'],
    ['poll', { legacyProcessingMarkers: markers, legacyPollEventId: '37' }, 'BUILD-Processing'],
    ['durable label', { durableTriggerEventId: '37', durableTriggerExclusions: [...markers, 'AI-done'] }, 'build-processing'],
  ] as const) {
    test(`a queued ${source} parent backs off when another instance has started before dispatch`, async () => {
      const { deps, queuedJobs, order } = dispatcherFixture();
      const calls: string[] = [];
      const labels = ['AI', marker];
      deps.getAuthenticatedOctokit = (async () => ({ request: async (route: string) => {
        calls.push(route);
        return { data: { labels: source === 'poll' ? labels : labels.map(name => ({ name })) } };
      } })) as never;
      deps.claimPoll = async () => true;
      if (source === 'durable label') deps.persistMatrix = async () => { order.push('persist'); };
      deps.saveDispatchData = async () => { order.push('snapshot'); };
      const result = await handleDispatchWithDeps(parentJob({ triggeringLabel: 'AI', ...payload }), deps);
      assert.deepEqual(result, { status: 'skipped', reason: 'issue_already_processing', issueNumber: 1701 });
      assert.deepEqual(calls, ['GET /repos/{owner}/{repo}/issues/{issue_number}'], 'no comment or label cleanup');
      assert.deepEqual(order, [], 'no snapshot, registration, or persisted child');
      assert.equal(queuedJobs.length, 0);
    });
  }

  test('only ordinary single-child deliveries carry a pickup fence through queue serialization', async () => {
    for (const payload of [
      { legacyProcessingMarkers: markers },
      { durableTriggerEventId: '37', durableTriggerExclusions: [...markers, 'AI-done', 'AI-cancelled'] },
    ]) {
      const { deps, queuedJobs } = dispatcherFixture();
      const saved: IssueJobData[] = [];
      if (payload.durableTriggerEventId) deps.persistMatrix = async children => { saved.push(...children.map(c => c.data)); };
      await handleDispatchWithDeps(parentJob(payload), deps);
      const child = JSON.parse(JSON.stringify(saved[0] ?? queuedJobs[0].jobData));
      assert.deepEqual(child.initialProcessingMarkers, markers);
    }
  });

  test('pickup fences distinguish durable route collisions from true duplicates', async () => {
    const { commitMatrix } = await import('../src/jobs/issueDispatchFailure.ts');
    for (const [durable, duplicate] of [[true, false], [true, true], [false, false]]) {
      const { deps } = dispatcherFixture();
      const issueRef = parentJob().data;
      const first = ['build', 'pro-large'];
      const children = [first, duplicate ? first : ['build-pro', 'large']].map(([agentAlias, modelName]) => ({
        name: 'processGitHubIssue',
        data: { ...issueRef, isChildJob: true, agentAlias, modelName, baseBranch: 'main' },
        opts: { jobId: `issue-integry-propr-1701-${agentAlias}-${modelName}-main` },
      }));
      assert.equal(children[0].opts.jobId, children[1].opts.jobId);
      const published: IssueJobData[] = [];
      if (durable) deps.persistMatrix = async batch => { published.push(...batch.map(child => child.data)); };
      await commitMatrix({ issueRef, request: null, submission: undefined, receiptEventId: undefined, children, markers }, deps, async () => {
        published.push(...children.map(child => child.data));
        return true;
      });
      assert.equal(published.length, 2);
      for (const child of published) {
        assert.equal(child.hasDispatchSibling, durable && !duplicate);
        assert.deepEqual(child.initialProcessingMarkers, durable && !duplicate ? undefined : markers);
      }
    }
  });

  test('a partially dispatched matrix can resume behind its own child’s processing marker', async () => {
    const { deps, queuedJobs } = dispatcherFixture();
    const labels = ['AI', 'team-processing', 'base-main', 'base-next'];
    deps.getAuthenticatedOctokit = (async () => ({ request: async () => ({ data: { labels: labels.map(name => ({ name })) } }) })) as never;
    const job = parentJob({ triggeringLabel: 'AI', legacyProcessingMarkers: markers });
    deps.saveDispatchData = async (_job, data) => { job.data = data; };
    const add = deps.issueQueue.add;
    let interrupted = false;
    deps.issueQueue.add = (async (...args: Parameters<typeof add>) => {
      if (queuedJobs.length === 1 && !interrupted) {
        interrupted = true;
        throw new Error('partial publication');
      }
      return add(...args);
    }) as typeof add;
    await assert.rejects(handleDispatchWithDeps(job, deps), /partial publication/);
    assert.equal(queuedJobs.length, 1, 'an unrelated processing suffix did not block the first child');
    assert.equal(queuedJobs[0].jobData.initialProcessingMarkers, undefined, 'the first sibling must not fence another');
    labels.push('AI-processing');
    assert.equal((await handleDispatchWithDeps(job, deps)).status, 'dispatched');
    assert.equal(queuedJobs.at(-1)?.jobData.baseBranch, 'next');
    assert.ok(!queuedJobs.at(-1)?.jobData.dispatchIssueLabels?.includes('AI-processing'));
  });

  test('a polled event survives dispatcher retries but cannot start another parent after terminal failure', async () => {
    const { claimLegacyPoll } = await import('../packages/core/src/daemon/pollingTriggerEvidence.js');
    const { queuedJobs, deps } = dispatcherFixture();
    const receipts = new Map<string, string>();
    const store = {
      set: async (key: string, value: string, _mode: string, _ttl: number, when: string) => {
        assert.equal(when, 'NX');
        if (receipts.has(key)) return null;
        receipts.set(key, value);
        return 'OK';
      },
      get: async (key: string) => receipts.get(key) ?? null,
    };
    deps.claimPoll = issue => claimLegacyPoll(store as never, issue);
    const dispatch = (event: string, id: string) => handleDispatchWithDeps(parentJob({ legacyPollEventId: event, correlationId: id }), deps);
    const authenticate = deps.getAuthenticatedOctokit;
    deps.getAuthenticatedOctokit = async () => { throw new Error('terminal failure before marker'); };
    await assert.rejects(dispatch('701', 'original'), /terminal failure/);
    await assert.rejects(dispatch('701', 'original'), /terminal failure/);
    deps.getAuthenticatedOctokit = authenticate;
    assert.equal((await dispatch('701', 'fresh-parent')).status, 'skipped');
    assert.equal(queuedJobs.length, 0);
    assert.equal((await dispatch('702', 'new-request')).status, 'dispatched');
    assert.equal(queuedJobs.length, 1);
  });

  test('reads GitHub label objects and stamps the parsed reasoning level onto queued child jobs', async () => {
    const { queuedJobs, order, deps } = dispatcherFixture();
    const result = await handleDispatchWithDeps(parentJob(), deps);

    assert.deepEqual(result, {
      status: 'dispatched',
      jobsEnqueued: 1,
      issueNumber: 1701,
    });
    assert.equal(queuedJobs.length, 1);
    assert.equal(queuedJobs[0].jobName, 'processGitHubIssue');
    assert.equal(queuedJobs[0].jobData.reasoningLevel, 'max');
    assert.equal(queuedJobs[0].jobData.baseBranch, 'develop');
    assert.equal(queuedJobs[0].jobData.agentAlias, 'codex');
    assert.equal(queuedJobs[0].jobData.modelName, 'codex:gpt-5.5');
    assert.equal(queuedJobs[0].options.jobId, 'issue-integry-propr-1701-codex-codex:gpt-5.5-develop');
    // Children of one dispatch share its ID, so a sibling's done label does not skip the others.
    assert.equal(queuedJobs[0].jobData.dispatchId, 'parent-job');
    // The request is ordered before any child exists, so a child that runs late is still known to be older.
    assert.deepEqual(order, ['register:test-correlation', 'enqueue:test-correlation']);
  });

  test('an issue of a non-epic plan targets the plan base branch; an epic child keeps its base- label', async () => {
    const withoutBaseLabel = { request: mock.fn(async () => ({ data: { labels: [{ name: 'AI' }, { name: 'llm-codex-gpt55' }] } })) };
    const lookups: Array<[string, number]> = [];
    const planBaseBranch = async (repository: string, issueNumber: number) => { lookups.push([repository, issueNumber]); return 'release-x'; };

    const planIssue = dispatcherFixture();
    planIssue.deps.getAuthenticatedOctokit = (async () => withoutBaseLabel) as never;
    planIssue.deps.planBaseBranch = planBaseBranch;
    assert.equal((await handleDispatchWithDeps(parentJob(), planIssue.deps)).status, 'dispatched');
    assert.deepEqual(lookups, [['integry/propr', 1701]]);
    assert.equal(planIssue.queuedJobs[0].jobData.baseBranch, 'release-x');
    assert.equal(planIssue.queuedJobs[0].jobData.baseLabel, null);
    assert.equal(planIssue.queuedJobs[0].options.jobId, 'issue-integry-propr-1701-codex-codex:gpt-5.5-release-x');

    // Not a plan issue, or a plan without a base branch: the repository default branch, as before.
    const ordinary = dispatcherFixture();
    ordinary.deps.getAuthenticatedOctokit = (async () => withoutBaseLabel) as never;
    ordinary.deps.planBaseBranch = async () => null;
    await handleDispatchWithDeps(parentJob(), ordinary.deps);
    assert.equal(ordinary.queuedJobs[0].jobData.baseBranch, 'main');

    // An epic child's base- label decides; the plan is not consulted.
    lookups.length = 0;
    const epicChild = dispatcherFixture();
    epicChild.deps.planBaseBranch = planBaseBranch;
    await handleDispatchWithDeps(parentJob(), epicChild.deps);
    assert.equal(epicChild.queuedJobs[0].jobData.baseBranch, 'develop');
    assert.deepEqual(lookups, []);
  });

  const pluginCommand = { pluginId: 'example-pack', command: 'example-notes', instruction: 'Write notes', extensions: { servers: [], skills: [] } };

  test('settles the plugin command intent the job names before any child carries the command', async () => {
    const { queuedJobs, order, deps } = dispatcherFixture();
    const settled: IssueJobData[] = [];
    deps.getAuthenticatedOctokit = (async () => ({ request: async () => ({ data: { labels: [{ name: 'AI' }, { name: 'AI-processing' }] } }) })) as never;
    deps.settleIssueCommand = async issue => { settled.push(issue); order.push(`settle:${issue.pluginCommandIntent}`); return 'carried'; };
    const result = await handleDispatchWithDeps(parentJob({ legacyProcessingMarkers: markers, pluginCommand, pluginCommandIntent: 'intent-token' } as Partial<IssueJobData>), deps);
    assert.equal(result.status, 'dispatched');
    assert.equal(settled.length, 1);
    assert.equal(settled[0].pluginCommandIntent, 'intent-token');
    assert.deepEqual(order, ['settle:intent-token', 'register:test-correlation', 'enqueue:test-correlation']);
    assert.deepEqual(queuedJobs[0].jobData.pluginCommand, pluginCommand);
    assert.equal(queuedJobs[0].jobData.initialProcessingMarkers, undefined, 'explicit commands settle their own receipt');
  });

  test('an intent that cannot be settled fails the attempt before any child is queued; a job without one settles nothing', async () => {
    const failing = dispatcherFixture();
    failing.deps.settleIssueCommand = async () => { throw new Error('redis unavailable'); };
    await assert.rejects(handleDispatchWithDeps(parentJob({ pluginCommand, pluginCommandIntent: 'intent-token' } as Partial<IssueJobData>), failing.deps), /redis unavailable/);
    assert.equal(failing.queuedJobs.length, 0, 'no child carries the command while its intent is pending');

    const ordinary = dispatcherFixture();
    const settle = mock.fn(async () => 'carried' as const);
    ordinary.deps.settleIssueCommand = settle;
    assert.equal((await handleDispatchWithDeps(parentJob(), ordinary.deps)).status, 'dispatched');
    assert.equal(settle.mock.callCount(), 0);
  });

  test('a command reported as not started after its job was queued is dropped: no child and no saved retry data carries it', async () => {
    const { queuedJobs, deps } = dispatcherFixture();
    deps.settleIssueCommand = async () => 'retired';
    const saved: IssueJobData[] = [];
    deps.saveDispatchData = async (_job, data) => { saved.push(data); };
    const result = await handleDispatchWithDeps(parentJob({ pluginCommand, pluginCommandIntent: 'intent-token', userId: '42' } as Partial<IssueJobData>), deps);
    assert.equal(result.status, 'dispatched');
    assert.equal(queuedJobs.length, 1);
    assert.equal(queuedJobs[0].jobData.pluginCommand, undefined, 'the child runs the issue without the refused command');
    assert.equal(queuedJobs[0].jobData.pluginCommandIntent, undefined);
    assert.equal(queuedJobs[0].jobData.userId, '42');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].pluginCommand, undefined, 'a retry of the dispatch does not bring the command back');
    assert.equal(saved[0].pluginCommandIntent, undefined);
  });
});
