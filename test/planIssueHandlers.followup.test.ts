import { describe, test, mock } from 'node:test';
import assert from 'node:assert';

const mockGetPlanIssue = mock.fn(async () => null);
const mockGetPlanIssuesByDraft = mock.fn(async () => []);
const mockUpdatePlanIssue = mock.fn(async () => null);
const mockLoadPrimaryProcessingLabels = mock.fn(async () => ['AI']);
const mockGetAuthenticatedOctokit = mock.fn(async () => ({ request: mock.fn() }));
const mockSafeUpdateLabels = mock.fn(async () => {});
const mockLoggerWithCorrelation = mock.fn(() => ({
  info: mock.fn(),
  warn: mock.fn(),
  error: mock.fn(),
  debug: mock.fn(),
}));
const mockHandleSingleAgentImplementation = mock.fn();
// No plan spend ceiling applies to these fixtures unless a test sets one.
const mockReadPlanSpendCeilingStatus = mock.fn(async (): Promise<unknown> => null);
const mockStoreIssuePlanBudget = mock.fn(async (_repository: string, _issueNumber: number, _remainingUsd: number | null) => undefined);

// The plan's base branch: read from its context_config; the repository default branch is main.
class MockPlanBaseBranchError extends Error {
  readonly code = 'PLAN_BASE_BRANCH_UNAVAILABLE';
  constructor(readonly baseBranch: string, message: string) { super(message); }
}
const mockEnsurePlanBaseBranch = mock.fn(async (_octokit: unknown, { baseBranch }: { baseBranch: string }) => ({ baseBranch, created: false }));
const mockPlanBaseBranchFromConfig = (contextConfig: unknown) => {
  const parsed = typeof contextConfig === 'string' ? JSON.parse(contextConfig || '{}') : contextConfig;
  return typeof parsed?.baseBranch === 'string' ? parsed.baseBranch : null;
};

await mock.module('@propr/core', {
  namedExports: {
    PlanBaseBranchError: MockPlanBaseBranchError,
    ensurePlanBaseBranch: mockEnsurePlanBaseBranch,
    planBaseBranchFromConfig: mockPlanBaseBranchFromConfig,
    readRepositoryDefaultBranch: async () => 'main',
    readVerifiedRepositoryDefaultBranch: async () => 'main',
    PlanIssueStatus: {
      PENDING: 'pending',
      UNDER_REVIEW: 'under_review',
      MERGED: 'merged',
    },
    getPlanIssue: mockGetPlanIssue,
    getPlanIssuesByDraft: mockGetPlanIssuesByDraft,
    getPlanIssuesByDraftPaginated: mock.fn(async () => ({ issues: [], total: 0 })),
    updatePlanIssue: mockUpdatePlanIssue,
    reconcileDraftPlanIssueRefinement: async () => {},
    loadPrimaryProcessingLabels: mockLoadPrimaryProcessingLabels,
    readIssueDispatchMode: async () => 'legacy',
    getAuthenticatedOctokit: mockGetAuthenticatedOctokit,
    getEpicExecutionQueue: async () => null,
    summarizeEpicQueue: () => null,
    // No prerequisite plans: every start goes ahead.
    gateWaitingPlanStart: async () => ({ waiting: false }),
    storeIssueCostCapOverride: async () => undefined,
    // Unattended starts run the plan preflight; these fixtures pass it.
    evaluatePlanPreflight: async () => ({ ok: true, errors: [], warnings: [], assumes: { issues: [], executionMode: 'sequential' } }),
    recordPlanPreflightAcknowledged: async () => ({ status: 'appended', seq: 1 }),
    readPlanSpendCeilingStatus: mockReadPlanSpendCeilingStatus,
    storeIssuePlanBudget: mockStoreIssuePlanBudget,
    parseContextConfigRecord: () => ({}),
    parsePlanPauseDetails: () => null,
    planSpendCeilingMessage: () => '',
    PLAN_PAUSE_REASON_SPEND_CEILING: 'spend_ceiling',
    PLAN_SPEND_CEILING_REACHED: 'PLAN_SPEND_CEILING_REACHED',
    MAX_RUN_COST_CAP_USD: 100000,
    safeUpdateLabels: mockSafeUpdateLabels,
    logger: {
      withCorrelation: mockLoggerWithCorrelation,
      error: mock.fn(),
    },
    db: {},
  },
});

// These follow-up issues have no external prerequisites.
await mock.module('../packages/api/routes/planExternalIssueAccess.js', {
  namedExports: {
    selectionHasExternalPrerequisites: async () => false,
    planDependencyReadRequest: () => assert.fail('Unexpected dependency lookup'),
  },
});

await mock.module('../packages/api/routes/planIssueHelpers.js', {
  namedExports: {
    getLlmLabel: mock.fn(async (modelName: string | null) => modelName ? `llm:${modelName}` : null),
    getAttachedLlmLabels: mock.fn(async (modelName: string | null) => modelName ? [`llm:${modelName}`] : []),
    handleMultiAgentImplementation: mock.fn(),
    handleSingleAgentImplementation: mockHandleSingleAgentImplementation,
    getOrCreateEpicLabel: mock.fn(async () => null),
  },
});

const {
  createImplementIssueHandler,
  createUpdateIssueHandler
} = await import('../packages/api/routes/planIssueHandlers.ts');

function resetMocks(): void {
  mockGetPlanIssue.mock.resetCalls();
  mockGetPlanIssuesByDraft.mock.resetCalls();
  mockUpdatePlanIssue.mock.resetCalls();
  mockLoadPrimaryProcessingLabels.mock.resetCalls();
  mockGetAuthenticatedOctokit.mock.resetCalls();
  mockSafeUpdateLabels.mock.resetCalls();
  mockLoggerWithCorrelation.mock.resetCalls();
  mockHandleSingleAgentImplementation.mock.resetCalls();
  mockReadPlanSpendCeilingStatus.mock.resetCalls();
  mockStoreIssuePlanBudget.mock.resetCalls();
  mockReadPlanSpendCeilingStatus.mock.mockImplementation(async () => null);
  mockGetPlanIssue.mock.mockImplementation(async () => null);
  mockGetPlanIssuesByDraft.mock.mockImplementation(async () => []);
  mockUpdatePlanIssue.mock.mockImplementation(async () => null);
  mockLoadPrimaryProcessingLabels.mock.mockImplementation(async () => ['AI']);
  mockGetAuthenticatedOctokit.mock.mockImplementation(async () => ({ request: mock.fn() }));
  mockSafeUpdateLabels.mock.mockImplementation(async () => {});
}

function createResponse() {
  return {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    }
  };
}

test('planIssueHandlers follow-up fixes', async (t) => {
  await t.test('updateIssueHandler rolls back DB config when model label sync fails', async () => {
    resetMocks();
    const handler = createUpdateIssueHandler({
      verifyOwnership: async () => ({
        authorized: true,
        draft: {
          repository: 'owner/repo',
        },
      }),
    });

    mockGetPlanIssue.mock.mockImplementation(async () => ({
      issue_number: 12,
      agent_alias: 'codex',
      model_name: 'gpt-5.4',
    }));
    mockSafeUpdateLabels.mock.mockImplementationOnce(async () => {
      throw new Error('GitHub label update failed');
    });

    const req = {
      params: { id: 'draft-1', issueNumber: '12' },
      user: { id: 'user-1' },
      body: { agent_alias: 'codex-next', model_name: 'gpt-5.5' },
    };
    const res = createResponse();

    await handler(req as never, res as never);

    assert.strictEqual(res.statusCode, 500);
    assert.deepStrictEqual(mockUpdatePlanIssue.mock.calls, []);
  });

  await t.test('updateIssueHandler returns a reconciliation payload when rollback fails', async () => {
    resetMocks();
    const handler = createUpdateIssueHandler({
      verifyOwnership: async () => ({
        authorized: true,
        draft: {
          repository: 'owner/repo',
        },
      }),
    });

    mockGetPlanIssue.mock.mockImplementation(async () => ({
      issue_number: 16,
      agent_alias: 'codex',
      model_name: 'gpt-5.4',
    }));
    mockUpdatePlanIssue.mock.mockImplementation(async () => {
      throw new Error('db write failed');
    });
    let labelSyncCall = 0;
    mockSafeUpdateLabels.mock.mockImplementation(async () => {
      const isRollback = labelSyncCall === 1;
      labelSyncCall += 1;
      if (isRollback) throw new Error('rollback label sync failed');
    });

    const req = {
      params: { id: 'draft-rollback', issueNumber: '16' },
      user: { id: 'user-1' },
      body: { model_name: 'gpt-5.5' },
    };
    const res = createResponse();

    await handler(req as never, res as never);

    assert.strictEqual(res.statusCode, 409);
    assert.deepStrictEqual(res.body, {
      error: 'Failed to persist issue config after GitHub labels changed; manual reconciliation required',
      code: 'ISSUE_CONFIG_SYNC_RECONCILIATION_REQUIRED',
      details: {
        draftId: 'draft-rollback',
        issueNumber: 16,
        repository: 'owner/repo',
        persistedModelName: 'gpt-5.4',
        githubLabelModelName: 'gpt-5.5',
        updateError: 'db write failed',
        rollbackError: 'rollback label sync failed',
      },
    });
  });

  await t.test('updateIssueHandler surfaces non-reconciliation rollback failures to the caller', async () => {
    resetMocks();
    const handler = createUpdateIssueHandler({
      verifyOwnership: async () => ({
        authorized: true,
        draft: {
          repository: 'owner/repo',
        },
      }),
    });

    mockGetPlanIssue.mock.mockImplementation(async () => ({
      issue_number: 18,
      agent_alias: 'codex',
      model_name: 'gpt-5.4',
    }));
    let updateCall = 0;
    mockUpdatePlanIssue.mock.mockImplementation(async () => {
      const callNumber = updateCall;
      updateCall += 1;
      if (callNumber === 0) {
        return {
          issue_number: 18,
          agent_alias: 'codex-next',
          model_name: 'gpt-5.5',
        };
      }
      if (callNumber === 1) throw new Error('db write failed');
      throw new Error('rollback db write failed');
    });
    mockSafeUpdateLabels.mock.mockImplementationOnce(async () => {});

    const req = {
      params: { id: 'draft-rollback-db', issueNumber: '18' },
      user: { id: 'user-1' },
      body: { model_name: 'gpt-5.5', status: 'under_review' },
    };
    const res = createResponse();

    await handler(req as never, res as never);

    assert.strictEqual(res.statusCode, 500);
    assert.deepStrictEqual(res.body, {
      error: 'Failed to update issue and failed to roll back synchronized config changes',
      code: 'ISSUE_CONFIG_ROLLBACK_FAILED',
      details: {
        draftId: 'draft-rollback-db',
        issueNumber: 18,
        repository: 'owner/repo',
        originalError: 'db write failed',
        rollbackError: 'rollback db write failed',
      },
    });
  });

  await t.test('implementIssue persists effective ultrafix settings before implementation starts', async () => {
    resetMocks();
    const handler = createImplementIssueHandler({
      verifyOwnership: async () => ({
        authorized: true,
        draft: {
          repository: 'owner/repo',
          name: 'Plan',
          context_config: JSON.stringify({
            runUltrafix: true,
            ultrafixGoal: 7,
            ultrafixMaxCycles: 2,
          }),
        },
      }),
    });

    mockGetPlanIssue.mock.mockImplementationOnce(async () => ({
      issue_number: 17,
      status: 'pending',
      agent_alias: 'codex',
      model_name: 'gpt-5.4',
      run_ultrafix: null,
      ultrafix_goal: null,
      ultrafix_max_cycles: null,
    }));
    mockUpdatePlanIssue.mock.mockImplementationOnce(async (_draftId, issueNumber, updates) => ({
      issue_number: issueNumber as number,
      status: 'pending',
      agent_alias: 'codex',
      model_name: 'gpt-5.4',
      ...updates,
    }));
    mockHandleSingleAgentImplementation.mock.mockImplementationOnce(async (params) => ({
      success: true,
      planIssue: params.planIssue,
    }));

    const req = {
      params: { id: 'draft-implement', issueNumber: '17' },
      user: { id: 'user-1' },
      body: {},
    };
    const res = createResponse();

    await handler(req as never, res as never);

    assert.deepStrictEqual(mockUpdatePlanIssue.mock.calls[0]?.arguments, [
      'draft-implement',
      17,
      { run_ultrafix: true, ultrafix_goal: 7, ultrafix_max_cycles: 2 },
    ]);
    assert.deepStrictEqual(mockHandleSingleAgentImplementation.mock.calls[0]?.arguments[0].planIssue, {
      issue_number: 17,
      status: 'pending',
      agent_alias: 'codex',
      model_name: 'gpt-5.4',
      run_ultrafix: true,
      ultrafix_goal: 7,
      ultrafix_max_cycles: 2,
    });
    assert.strictEqual(res.statusCode, 200);
  });

  await t.test('implementIssue starts on the plan base branch and names it in the response', async () => {
    resetMocks();
    mockEnsurePlanBaseBranch.mock.resetCalls();
    const handler = createImplementIssueHandler({
      verifyOwnership: async () => ({
        authorized: true,
        draft: { repository: 'owner/repo', name: 'Plan', context_config: JSON.stringify({ baseBranch: 'release-x' }) },
      }),
    }, { enqueueEpics: false });
    mockGetPlanIssue.mock.mockImplementationOnce(async () => ({ issue_number: 18, status: 'pending', agent_alias: 'codex', model_name: 'gpt-5.4' }));
    mockUpdatePlanIssue.mock.mockImplementation(async (_draftId, issueNumber, updates) => ({ issue_number: issueNumber as number, status: 'pending', ...updates }));
    mockHandleSingleAgentImplementation.mock.mockImplementationOnce(async () => ({ success: true }));
    const res = createResponse();
    await handler({ params: { id: 'draft-base', issueNumber: '18' }, user: { id: 'user-1' }, body: {} } as never, res as never);
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.strictEqual(mockEnsurePlanBaseBranch.mock.calls[0]?.arguments[1].baseBranch, 'release-x');
    assert.strictEqual((res.body as Record<string, unknown>).baseBranch, 'release-x');
  });

  await t.test('implementIssue refuses the start when the plan base branch cannot be created, dispatching nothing', async () => {
    resetMocks();
    const handler = createImplementIssueHandler({
      verifyOwnership: async () => ({
        authorized: true,
        draft: { repository: 'owner/repo', name: 'Plan', context_config: JSON.stringify({ baseBranch: 'release-x' }) },
      }),
    }, { enqueueEpics: false });
    mockGetPlanIssue.mock.mockImplementationOnce(async () => ({ issue_number: 19, status: 'pending', agent_alias: 'codex', model_name: 'gpt-5.4' }));
    mockEnsurePlanBaseBranch.mock.mockImplementationOnce(async () => { throw new MockPlanBaseBranchError('release-x', 'cannot create release-x'); });
    const res = createResponse();
    await handler({ params: { id: 'draft-base', issueNumber: '19' }, user: { id: 'user-1' }, body: {} } as never, res as never);
    assert.strictEqual(res.statusCode, 409);
    assert.deepStrictEqual(res.body, { error: 'cannot create release-x', code: 'PLAN_BASE_BRANCH_UNAVAILABLE', baseBranch: 'release-x' });
    assert.strictEqual(mockHandleSingleAgentImplementation.mock.callCount(), 0);
    assert.strictEqual(mockUpdatePlanIssue.mock.callCount(), 0);
  });

  await t.test('implementIssue clears a stored plan budget when an issue is restarted after its ceiling is cleared', async () => {
    resetMocks();
    const handler = createImplementIssueHandler({
      verifyOwnership: async () => ({ authorized: true, draft: { repository: 'owner/repo', name: 'Plan', context_config: '{}' } }),
    });
    const issue = { issue_number: 17, status: 'pending', agent_alias: 'codex', model_name: 'gpt-5.4' };
    mockGetPlanIssue.mock.mockImplementation(async () => issue);
    mockUpdatePlanIssue.mock.mockImplementation(async () => issue);
    mockHandleSingleAgentImplementation.mock.mockImplementation(async (params) => ({ success: true, planIssue: params.planIssue }));
    const start = async () => {
      const res = createResponse();
      await handler({ params: { id: 'draft-budget', issueNumber: '17' }, user: { id: 'user-1' }, body: {} } as never, res as never);
      assert.strictEqual(res.statusCode, 200);
    };

    // Under a ceiling with 3 USD left, the run is capped at 3 USD.
    mockReadPlanSpendCeilingStatus.mock.mockImplementation(async () => ({ ceilingUsd: 10, source: 'plan', spentUsd: 7, remainingUsd: 3, reached: false }));
    await start();
    // The owner clears the ceiling (no instance default) and starts the issue again: the stale budget is cleared.
    mockReadPlanSpendCeilingStatus.mock.mockImplementation(async () => null);
    await start();

    assert.deepStrictEqual(mockStoreIssuePlanBudget.mock.calls.map(call => call.arguments), [['owner/repo', 17, 3], ['owner/repo', 17, null]]);
    assert.strictEqual(mockHandleSingleAgentImplementation.mock.callCount(), 2);
  });

  await t.test('implementIssue rejects a repository assertion that does not match the draft', async () => {
    resetMocks();
    const handler = createImplementIssueHandler({
      verifyOwnership: async () => ({
        authorized: true,
        draft: {
          repository: 'owner/repo',
          name: 'Plan',
          context_config: null,
        },
      }),
    });

    const req = {
      params: { id: 'draft-mismatch', issueNumber: '5' },
      user: { id: 'user-1' },
      body: { repository: 'other/repo' },
    };
    const res = createResponse();

    await handler(req as never, res as never);

    assert.strictEqual(res.statusCode, 400);
    assert.deepStrictEqual(res.body, { error: 'Issue belongs to owner/repo, not other/repo' });
  });

  await t.test('implementIssue rejects malformed models entries with 400', async () => {
    resetMocks();
    const handler = createImplementIssueHandler({
      verifyOwnership: async () => ({
        authorized: true,
        draft: {
          repository: 'owner/repo',
          name: 'Plan',
          context_config: null,
        },
      }),
    });

    const req = {
      params: { id: 'draft-models', issueNumber: '5' },
      user: { id: 'user-1' },
      body: { models: [{ agent_alias: 'codex' }] },
    };
    const res = createResponse();

    await handler(req as never, res as never);

    assert.strictEqual(res.statusCode, 400);
    assert.deepStrictEqual(res.body, { error: 'models must be an array of { agent_alias, model_name } objects' });
  });

  await t.test('implementIssue returns 404 when the issue is missing from the plan', async () => {
    resetMocks();
    const handler = createImplementIssueHandler({
      verifyOwnership: async () => ({
        authorized: true,
        draft: {
          repository: 'owner/repo',
          name: 'Plan',
          context_config: null,
        },
      }),
    });
    mockGetPlanIssue.mock.mockImplementationOnce(async () => null);

    const req = {
      params: { id: 'draft-missing', issueNumber: '99' },
      user: { id: 'user-1' },
      body: {},
    };
    const res = createResponse();

    await handler(req as never, res as never);

    assert.strictEqual(res.statusCode, 404);
    assert.deepStrictEqual(res.body, { error: 'Issue not found in this plan' });
  });

  for (const [label, stored, expected] of [
    ['stored prerequisite JSON', { plan_item_id: 'api', depends_on_issues: '[42]' }, { plan_item_id: 'api', depends_on_issues: [42] }],
    ['a row published before dependencies existed', { plan_item_id: null, depends_on_issues: null }, { plan_item_id: null, depends_on_issues: [] }],
  ] as const) {
    await t.test(`updateIssueHandler returns depends_on_issues as issue numbers for ${label}`, async () => {
      resetMocks();
      const handler = createUpdateIssueHandler({
        verifyOwnership: async () => ({ authorized: true, draft: { repository: 'owner/repo' } }),
      });
      const row = { issue_number: 43, agent_alias: 'codex', model_name: 'gpt-5.4', status: 'pending', ...stored };
      mockGetPlanIssue.mock.mockImplementationOnce(async () => row);
      mockUpdatePlanIssue.mock.mockImplementationOnce(async (_draftId, _issueNumber, updates) => ({ ...row, ...updates }));
      const res = createResponse();

      await handler({ params: { id: 'draft-deps', issueNumber: '43' }, user: { id: 'user-1' }, body: { status: 'under_review' } } as never, res as never);

      assert.strictEqual(res.statusCode, 200);
      const body = res.body as Record<string, unknown>;
      assert.strictEqual(body.status, 'under_review');
      assert.deepStrictEqual({ plan_item_id: body.plan_item_id, depends_on_issues: body.depends_on_issues }, expected);
    });
  }

  await t.test('updateIssueHandler preserves stored ultrafix disablement for partial PATCH updates', async () => {
    resetMocks();
    const handler = createUpdateIssueHandler({
      verifyOwnership: async () => ({
        authorized: true,
        draft: {
          repository: 'owner/repo',
        },
      }),
    });

    mockGetPlanIssue.mock.mockImplementationOnce(async () => ({
      issue_number: 14,
      agent_alias: 'codex',
      model_name: 'gpt-5.4',
      run_ultrafix: false,
      ultrafix_goal: null,
      ultrafix_max_cycles: null,
    }));
    mockUpdatePlanIssue.mock.mockImplementationOnce(async (_draftId, issueNumber, updates) => ({
      issue_number: issueNumber as number,
      agent_alias: 'codex',
      model_name: 'gpt-5.4',
      ...updates,
    }));

    const req = {
      params: { id: 'draft-3', issueNumber: '14' },
      user: { id: 'user-1' },
      body: { ultrafix_goal: null },
    };
    const res = createResponse();

    await handler(req as never, res as never);

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(mockUpdatePlanIssue.mock.calls[0]?.arguments, [
      'draft-3',
      14,
      {
        status: undefined,
        run_ultrafix: false,
        ultrafix_goal: null,
        ultrafix_max_cycles: null,
      },
    ]);
  });
});
