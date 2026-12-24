import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const events: string[] = [];
const groupRegistry = {
  ensureInitialized: async () => {},
  getAgentByAlias: mock.fn((_alias: string): { config: { enabled: boolean; supportedModels: string[]; defaultModel: string } } | undefined => undefined),
  getAllAgents: mock.fn(() => { throw new Error('must not enumerate substitute agents'); })
};
const updatePlanIssue = mock.fn(async () => null);
const safeRemoveLabel = mock.fn(async (_context, label: string) => {
  events.push(`remove:${label}`);
  return true;
});
const safeAddLabel = mock.fn(async (_context, label: string) => {
  events.push(`add:${label}`);
  return true;
});
const safeUpdateLabels = mock.fn(async (_context, labelsToRemove: string[], labelsToAdd: string[]) => {
  events.push(`labels:remove=${labelsToRemove.join(',')};add=${labelsToAdd.join(',')}`);
  return { success: true, removed: labelsToRemove, added: labelsToAdd, errors: [] };
});

await mock.module('@propr/core', {
  namedExports: {
    getAuthenticatedOctokit: mock.fn(),
    catalogModel: (id: string) => id === 'gpt-test' ? { githubLabel: 'llm-codex-gpt-test' } : undefined,
    safeRemoveLabel,
    safeAddLabel,
    safeUpdateLabels,
    logger: {
      withCorrelation: () => ({ info: mock.fn(), warn: mock.fn(), error: mock.fn(), debug: mock.fn() }),
      warn: mock.fn(),
    },
    ensureEpicPR: mock.fn(),
    ensureEpicTrackingIssue: mock.fn(async () => null),
    updatePlanIssue,
    PlanIssueStatus: { PROCESSING: 'processing' },
    AgentRegistry: { getInstance: () => groupRegistry },
    resolvePlanIssueDefaultSelection: mock.fn(),
    NoDefaultModelConfiguredError: class extends Error {},
    toProprOpenCodeModelId: (model: string) => model,
    buildDynamicLlmLabel: (alias: string, model: string) => `llm-${alias}~${model}`,
    buildAgentModelLlmLabel: mock.fn(),
    getIssueQueue: async () => ({
      add: async () => { events.push('enqueue'); },
    }),
    generateCorrelationId: () => 'correlation-id',
    withRetry: mock.fn(),
    retryConfigs: {},
    parseContextConfigRecord: (value: unknown) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
      if (typeof value !== 'string' || !value) return {};
      try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    },
  },
});

const { handleSingleAgentImplementation, handleMultiAgentImplementation, getAttachedLlmLabels } = await import('../packages/api/routes/planIssueHelpers.js');

test('planner publishes the trigger label only after model and epic selectors', async () => {
  events.length = 0;
  updatePlanIssue.mock.resetCalls();
  safeRemoveLabel.mock.resetCalls();
  safeAddLabel.mock.resetCalls();
  safeUpdateLabels.mock.resetCalls();
  safeRemoveLabel.mock.mockImplementation(async (_context, label: string) => {
    events.push(`remove:${label}`);
    return true;
  });
  safeAddLabel.mock.mockImplementation(async (_context, label: string) => {
    events.push(`add:${label}`);
    return true;
  });
  safeUpdateLabels.mock.mockImplementation(async (_context, labelsToRemove: string[], labelsToAdd: string[]) => {
    events.push(`labels:remove=${labelsToRemove.join(',')};add=${labelsToAdd.join(',')}`);
    return { success: true, removed: labelsToRemove, added: labelsToAdd, errors: [] };
  });

  await handleSingleAgentImplementation({
    octokit: {} as never,
    owner: 'integry',
    repo: 'propr-test',
    issueNumber: 888,
    implementLabel: 'AI',
    epicLabelName: 'base-888-epic-project-version-1v8',
    autoMerge: true,
    labelLogger: { info: mock.fn(), warn: mock.fn(), error: mock.fn(), debug: mock.fn() } as never,
    draftId: 'draft-id',
    planIssue: { agent_alias: null, model_name: 'gpt-test' },
  });

  assert.deepStrictEqual(events, [
    'remove:AI',
    'labels:remove=AI-processing,AI-done;add=llm-codex-gpt-test,base-888-epic-project-version-1v8,auto-merge',
    'add:AI',
    'enqueue',
  ]);
  assert.deepStrictEqual(updatePlanIssue.mock.calls[0]?.arguments, [
    'draft-id',
    888,
    { status: 'processing', model_name: 'gpt-test' },
  ]);
});

test('planner does not publish or enqueue a partial selector update', async () => {
  events.length = 0;
  updatePlanIssue.mock.resetCalls();
  safeRemoveLabel.mock.resetCalls();
  safeAddLabel.mock.resetCalls();
  safeUpdateLabels.mock.resetCalls();
  safeUpdateLabels.mock.mockImplementationOnce(async () => ({
    success: false,
    removed: [],
    added: [],
    errors: ['failed base label'],
  }));

  await assert.rejects(
    handleSingleAgentImplementation({
      octokit: {} as never,
      owner: 'integry',
      repo: 'propr-test',
      issueNumber: 888,
      implementLabel: 'AI',
      epicLabelName: 'base-888-epic-project-version-1v8',
      autoMerge: true,
      labelLogger: { info: mock.fn(), warn: mock.fn(), error: mock.fn(), debug: mock.fn() } as never,
      draftId: 'draft-id',
      planIssue: { agent_alias: null, model_name: 'gpt-test' },
    }),
    /Failed to update implementation labels: failed base label/
  );

  assert.deepStrictEqual(events, ['remove:AI']);
  assert.strictEqual(safeAddLabel.mock.callCount(), 0);
  assert.deepStrictEqual(updatePlanIssue.mock.calls, []);
});

test('planner preserves group pins and never publishes or queues stale selections', async () => {
  const agent_alias = 'accounts-codex';
  const params = {
    octokit: {} as never, owner: 'integry', repo: 'propr-test', issueNumber: 888,
    implementLabel: 'AI', epicLabelName: null, autoMerge: false, userId: 'owner',
    labelLogger: { warn: mock.fn() } as never, draftId: 'draft-id',
    planIssue: { agent_alias, model_name: 'gpt-test' }
  };
  for (const available of [undefined, { enabled: false, supportedModels: ['gpt-test'] }, { enabled: true, supportedModels: ['other'] }]) {
    groupRegistry.getAgentByAlias.mock.mockImplementation(() => available ? { config: { ...available, defaultModel: 'other' } } : undefined);
    events.length = 0;
    updatePlanIssue.mock.resetCalls();
    await assert.rejects(handleSingleAgentImplementation(params), /Account group selection is unavailable/);
    await assert.rejects(handleMultiAgentImplementation({ ...params, models: [
      { agent_alias: '', model_name: 'gpt-test' }, params.planIssue
    ] }), /Account group selection is unavailable/);
    assert.deepEqual(events, []);
    assert.equal(updatePlanIssue.mock.callCount(), 0);
  }
  assert.equal(groupRegistry.getAllAgents.mock.callCount(), 0);
  // A stale previous label can still be removed when the user explicitly reassigns it.
  assert.deepEqual(await getAttachedLlmLabels('gpt-test', agent_alias), ['llm-accounts-codex~gpt-test']);
  groupRegistry.getAgentByAlias.mock.mockImplementation(alias => alias === agent_alias
    ? { config: { enabled: true, supportedModels: ['other', 'gpt-test'], defaultModel: 'other' } } : undefined);
  for (const [model_name, expected] of [['gpt-test', 'gpt-test'], [null, 'other']] as const) {
    events.length = 0;
    await handleSingleAgentImplementation({ ...params, planIssue: { agent_alias, model_name } });
    assert.deepEqual(events, ['remove:AI', `labels:remove=AI-processing,AI-done;add=llm-accounts-codex~${expected}`, 'add:AI', 'enqueue']);
  }
});
