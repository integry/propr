import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { after, describe, mock, test } from 'node:test';
import fs from 'fs-extra';
import type { Job } from 'bullmq';
import { AUTOMATION_AUTONOMY_MODES, DOT_AUTOMATION_REFUSAL, MAX_AUTOMATION_PREVIOUS_REPORTS, type AutomationRunState } from '@propr/shared';
import type { AgentRunJobData, AgentTaskOptions, StoredAgentDefinition, StoredAgentRun } from '@propr/core';
import { UsageLimitError } from '../packages/core/src/claude/claudeHelpers.ts';
import { hashAgentReport } from '../packages/core/src/services/agents/agentRunNovelty.ts';

// The scratch workspace root is read from the environment at import time.
const SCRATCH_BASE = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-run-worktrees-'));
process.env.GIT_WORKTREES_BASE_PATH = SCRATCH_BASE;
// Workspace setup hands the checkout to UID 1000 through sudo, which CI runners
// allow; the runner could then no longer delete the workspace afterwards.
const SUDO_BIN = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-run-bin-'));
await fs.writeFile(path.join(SUDO_BIN, 'sudo'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.PATH = `${SUDO_BIN}${path.delimiter}${process.env.PATH}`;

const {
  AGENT_RUN_ABANDONED_REASON,
  AGENT_RUN_USAGE_LIMIT_REASON,
  AgentRunPersistenceError,
  AgentRunSettlementError,
  agentRunReportTaskId,
  createAgentRunProcessor,
} = await import('../src/jobs/processAgentRunJob.ts');
const { advanceAfterReport } = await import('../src/jobs/agentRuns/autonomy.ts');
const { taskModelIdentity } = await import('../packages/api/routes/taskModelIdentity.ts');
const { AGENT_CONTEXT_DIR, AGENT_INPUTS_DIR, assertContextRepositoriesAllowed, cloneContextRepository, copyAgentInputFiles, prepareAgentRunWorkspace, prepareReservedDirectory } = await import('../src/jobs/agentRuns/workspace.ts');
type AgentRunProcessorDeps = import('../src/jobs/processAgentRunJob.ts').AgentRunProcessorDeps;
type AgentRunWorkspace = import('../src/jobs/agentRuns/workspace.ts').AgentRunWorkspace;

// Importing @propr/core opens the shared database connection.
after(async () => {
  try {
    await fs.remove(SCRATCH_BASE);
    await fs.remove(SUDO_BIN);
  } finally {
    const { closeConnection } = await import('../packages/core/src/db/connection.ts');
    await closeConnection();
  }
});

const NOW = Date.UTC(2026, 9, 6, 12, 0, 0);

function definition(overrides: Partial<StoredAgentDefinition> = {}): StoredAgentDefinition {
  return {
    id: 'def-1', ownerId: 'user-1', name: 'Dependency watch', description: null,
    repositories: ['acme/web', 'acme/api'], prompt: 'Review outdated dependencies.', attachments: [],
    agentAlias: 'claude', modelName: 'opus', capabilities: ['repository_read'],
    includePreviousReports: true, previousReportsLimit: 2,
    scheduleCron: null, scheduleTimezone: 'UTC', scheduleEnabled: false, nextRunAt: null,
    autonomyMode: 'dry_run', enabled: true, revision: 1, createdAt: NOW, updatedAt: NOW,
    ...overrides,
  };
}

function storedRun(overrides: Partial<StoredAgentRun> = {}): StoredAgentRun {
  return {
    id: 'run-1', definitionId: 'def-1', ownerId: 'user-1', trigger: 'manual', triggerSource: 'user:user-1',
    idempotencyKey: null, state: 'queued', autonomyMode: 'dry_run', definitionSnapshot: definition(),
    reportTaskId: null, actionTaskId: null, report: null, reportTruncated: false, actionSummary: null,
    skipReason: null, failureReason: null, approvedBy: null, operatorNote: null, deferredUntil: null, deferrals: 0,
    createdAt: NOW, startedAt: null, reportedAt: null, finishedAt: null, updatedAt: NOW,
    ...overrides,
  };
}

const job = { id: 'agent-run-run-1-report', data: { runId: 'run-1', definitionId: 'def-1', ownerId: 'user-1', phase: 'report', correlationId: 'corr-1' } } as Job<AgentRunJobData>;

interface Harness {
  deps: Partial<AgentRunProcessorDeps>;
  run: () => StoredAgentRun;
  transitions: Array<{ from: readonly AutomationRunState[]; to: AutomationRunState; patch: Record<string, unknown> }>;
  stateCalls: Array<[string, ...unknown[]]>;
  taskState: () => string | null;
  executeTask: ReturnType<typeof mock.fn>;
  listPreviousReports: ReturnType<typeof mock.fn>;
  listLatestReports: ReturnType<typeof mock.fn>;
  buildPrompt: ReturnType<typeof mock.fn>;
  prepareWorkspace: ReturnType<typeof mock.fn>;
  cleanup: ReturnType<typeof mock.fn>;
  /** Runs whose action phase was enqueued, and owners told about a preview report. */
  enqueuedActions: string[];
  notified: string[];
  /** Runs the unproductive-streak check was given. */
  evaluated: StoredAgentRun[];
}

/** In-memory run store honouring the compare-and-set semantics of `transitionAgentRun`. */
function harness(options: {
  run?: StoredAgentRun;
  invalid?: string | null;
  execute?: (options: AgentTaskOptions) => Promise<unknown>;
  extensionsApply?: AgentRunProcessorDeps['extensionsApply'];
  prepare?: () => Promise<AgentRunWorkspace>;
  onRunning?: (current: StoredAgentRun) => StoredAgentRun;
  /** Stored state of the report task before the delivery; null when it does not exist. */
  task?: string | null;
} = {}): Harness {
  let current = options.run ?? storedRun();
  const transitions: Harness['transitions'] = [];
  const stateCalls: Harness['stateCalls'] = [];
  const cleanup = mock.fn(async () => undefined);
  let task: string | null = options.task ?? null;
  const taskStates: Record<string, string> = { create: 'pending', completed: 'completed', failed: 'failed', cancelled: 'cancelled' };
  const terminal = new Set(['completed', 'failed', 'cancelled']);
  const record = (name: string) => async (...args: unknown[]) => {
    stateCalls.push([name, ...args]);
    const next = name === 'update' ? args[1] as string : taskStates[name];
    // Like WorkerStateManager: a terminal task keeps its state.
    if (name === 'create' ? task === null : task === null || !terminal.has(task)) task = next;
    return null;
  };

  const transitionRun = (async (_id: string, from: readonly AutomationRunState[], to: AutomationRunState, patch: Record<string, unknown> = {}) => {
    transitions.push({ from, to, patch });
    if (!from.includes(current.state)) return null;
    current = { ...current, ...patch, state: to } as StoredAgentRun;
    if (to === 'running' && options.onRunning) current = options.onRunning(current);
    return current;
  }) as AgentRunProcessorDeps['transitionRun'];

  const executeTask = mock.fn(options.execute ?? (async () => ({
    success: true, logs: '', modifiedFiles: [], modelUsed: 'opus', executionTimeMs: 10,
    summary: '## Summary\nTwo dependencies are outdated.',
  })));
  const listPreviousReports = mock.fn(async () => [{ runId: 'run-0', reportedAt: NOW - 1000, report: 'Old report' }]);
  const listLatestReports = mock.fn(async () => [{ runId: 'run-0', reportedAt: NOW - 1000, createdAt: NOW - 2000, report: 'Old report' }]);
  const buildPrompt = mock.fn(() => 'PROMPT');
  const prepareWorkspace = mock.fn(options.prepare ?? (async () => ({
    worktreePath: '/tmp/worktree', branchName: 'agent-run/run-1',
    promptWorkspace: { repositoriesReadable: true, primaryRepository: '.', contextRepositories: ['.propr/context/acme__api'] },
    attachments: [], cleanup,
  })));

  const enqueuedActions: string[] = [];
  const notified: string[] = [];
  const evaluated: StoredAgentRun[] = [];
  const startActing = async (acting: StoredAgentRun) => { enqueuedActions.push(acting.id); return acting; };

  return {
    run: () => current,
    taskState: () => task,
    transitions, stateCalls, executeTask, listPreviousReports, listLatestReports, buildPrompt, prepareWorkspace, cleanup, enqueuedActions, notified, evaluated,
    deps: {
      getRun: async () => current,
      transitionRun,
      // The real store also checks the predecessor under SQLite's write lock; see agentRunReportNoveltyPrevious.test.ts.
      storeReport: (async (run, { patch }) => {
        const stored = await transitionRun(run.id, ['running'], 'report_ready', patch);
        return stored ? { outcome: 'stored', run: stored } : { outcome: 'not_running' };
      }) as AgentRunProcessorDeps['storeReport'],
      storeUnclassifiedReport: (run, report) => transitionRun(run.id, ['running'], 'report_ready', { report }),
      validateDefinition: async () => options.invalid ?? null,
      listPreviousReports: listPreviousReports as unknown as AgentRunProcessorDeps['listPreviousReports'],
      listLatestReports: listLatestReports as unknown as AgentRunProcessorDeps['listLatestReports'],
      stateManager: () => ({
        createTaskStateIfAbsent: record('create'),
        getTaskState: async () => (task === null ? null : { state: task }),
        updateTaskState: record('update'),
        markTaskCompleted: record('completed'),
        markTaskFailed: record('failed'),
        markTaskCancelled: record('cancelled'),
      }) as unknown as ReturnType<AgentRunProcessorDeps['stateManager']>,
      getGitHubAccess: async () => ({ token: 'ghs_token', octokit: {} }),
      prepareWorkspace: prepareWorkspace as unknown as AgentRunProcessorDeps['prepareWorkspace'],
      resolveAgent: async () => ({ agent: { executeTask } as never, alias: 'claude', model: 'opus' }),
      buildPrompt: buildPrompt as unknown as AgentRunProcessorDeps['buildPrompt'],
      withCostCap: async (_target, operation) => operation(),
      extensionsApply: options.extensionsApply ?? (async () => false),
      advanceAfterReport: run => advanceAfterReport(run, {
        transitionRun,
        startActing,
        notifyAwaitingApproval: async waiting => { notified.push(waiting.ownerId); },
      }),
      resumeActing: startActing,
      evaluateStreak: async run => { if (run) evaluated.push(run); },
    },
  };
}

/** What the cancel endpoint stores: running → cancelled. */
async function cancelRun(h: Harness): Promise<void> {
  await h.deps.transitionRun!('run-1', ['queued', 'running'], 'cancelled');
}

/** Makes one task-state call fail once, as a Redis outage would. */
function failTaskCallOnce(h: Harness, name: 'markTaskFailed' | 'markTaskCancelled'): void {
  const stateManager = h.deps.stateManager!;
  let failed = false;
  h.deps.stateManager = () => {
    const manager = stateManager();
    return {
      ...manager,
      [name]: async (...args: unknown[]) => {
        if (!failed) { failed = true; throw new Error('redis unavailable'); }
        return (manager[name] as (...callArgs: unknown[]) => Promise<unknown>)(...args);
      },
    } as typeof manager;
  };
}

describe('processAgentRunJob', () => {
  test('a queued dry_run produces a stored report and completes with a visible task', async () => {
    const h = harness();
    const result = await createAgentRunProcessor(h.deps)(job);

    assert.equal(result.status, 'complete');
    assert.equal(h.run().state, 'completed');
    assert.equal(h.run().report, '## Summary\nTwo dependencies are outdated.');
    assert.equal(h.run().reportTaskId, agentRunReportTaskId('run-1'));
    assert.deepEqual(h.transitions.map(t => t.to), ['running', 'report_ready', 'completed']);

    const [create] = h.stateCalls;
    assert.equal(create[0], 'create');
    assert.equal(create[1], 'agent-run-run-1-report');
    assert.deepEqual(create[2], {
      number: 0, repoOwner: 'acme', repoName: 'web', type: 'agent-run', title: 'Dependency watch', subtitle: 'Report run',
    });
    const completed = h.stateCalls.find(call => call[0] === 'completed');
    assert.ok(completed);
    assert.equal((completed[2] as { notificationRecap?: string }).notificationRecap, 'Two dependencies are outdated.');

    const options = h.executeTask.mock.calls[0].arguments[0] as AgentTaskOptions;
    assert.equal(options.prompt, 'PROMPT');
    assert.equal(options.taskId, 'agent-run-run-1-report');
    assert.equal(options.model, 'opus');
    assert.equal(options.worktreePath, '/tmp/worktree');
    assert.deepEqual(options.toolPolicy, { allowWeb: false });
    assert.equal(h.cleanup.mock.callCount(), 1);
    assert.equal(h.cleanup.mock.calls[0].arguments[0], true);
  });

  test('previous reports are loaded for the definition and passed to the prompt builder', async () => {
    const h = harness();
    await createAgentRunProcessor(h.deps)(job);

    assert.deepEqual(h.listPreviousReports.mock.calls[0].arguments, ['def-1', { limit: 2, beforeCreatedAt: NOW, excludeRunId: 'run-1' }]);
    const promptInput = h.buildPrompt.mock.calls[0].arguments[0] as { previousReports: unknown; workspace: unknown; run: { id: string } };
    assert.deepEqual(promptInput.previousReports, [{ runId: 'run-0', reportedAt: NOW - 1000, report: 'Old report' }]);
    assert.deepEqual(promptInput.workspace, { repositoriesReadable: true, primaryRepository: '.', contextRepositories: ['.propr/context/acme__api'] });
    assert.equal(promptInput.run.id, 'run-1');
  });

  test('previous reports are not given to the prompt when the definition does not include them', async () => {
    const h = harness({ run: storedRun({ definitionSnapshot: definition({ includePreviousReports: false }) }) });
    await createAgentRunProcessor(h.deps)(job);
    const promptInput = h.buildPrompt.mock.calls[0].arguments[0] as { previousReports: unknown };
    assert.deepEqual(promptInput.previousReports, []);
    // Only the novelty check reads previous reports: the latest to compare with, and the
    // run ids either report's prompt could have listed.
    // The previous reported run's own prompt history too: its report may quote runs from it.
    assert.deepEqual(h.listPreviousReports.mock.calls.map(call => call.arguments), [
      ['def-1', { limit: MAX_AUTOMATION_PREVIOUS_REPORTS + 1, beforeCreatedAt: NOW, excludeRunId: 'run-1' }],
      ['def-1', { limit: MAX_AUTOMATION_PREVIOUS_REPORTS + 1, beforeCreatedAt: NOW - 2000, excludeRunId: 'run-0' }],
    ]);
    // The report to compare with is the one stored last, with no creation-time boundary.
    assert.deepEqual(h.listLatestReports.mock.calls.map(call => call.arguments), [['def-1', { limit: MAX_AUTOMATION_PREVIOUS_REPORTS + 1, excludeRunId: 'run-1' }]]);
  });

  for (const state of ['cancelled', 'skipped', 'deferred'] as const) {
    test(`a ${state} run does nothing: no task, no workspace, no container`, async () => {
      const h = harness({ run: storedRun({ state }) });
      const result = await createAgentRunProcessor(h.deps)(job);
      assert.equal(result.status, 'skipped');
      assert.equal(h.stateCalls.length, 0);
      assert.equal(h.transitions.length, 0);
      assert.equal(h.prepareWorkspace.mock.callCount(), 0);
      assert.equal(h.executeTask.mock.callCount(), 0);
    });
  }

  test('a definition that no longer validates fails the run without a task', async () => {
    const h = harness({ invalid: 'Repositories are not enabled: acme/web' });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'failed');
    assert.equal(h.run().state, 'failed');
    assert.equal(h.run().failureReason, 'Repositories are not enabled: acme/web');
    assert.equal(h.stateCalls.length, 0);
    assert.equal(h.executeTask.mock.callCount(), 0);
  });

  test('a definition invalidated after a failed claim fails the task the earlier delivery created', async () => {
    const h = harness();
    const transitionRun = h.deps.transitionRun!;
    let outage = true;
    h.deps.transitionRun = (async (...args: Parameters<typeof transitionRun>) => {
      if (outage && args[2] === 'running') throw new Error('database unavailable');
      return transitionRun(...args);
    }) as AgentRunProcessorDeps['transitionRun'];
    let invalid: string | null = null;
    h.deps.validateDefinition = async () => invalid;
    const processor = createAgentRunProcessor(h.deps);

    await assert.rejects(processor(job), /database unavailable/);
    assert.equal(h.run().state, 'queued');
    assert.equal(h.taskState(), 'pending');

    // An administrator disables a repository before the retry.
    outage = false;
    invalid = 'Repositories are not enabled: acme/web';
    const retried = await processor(job);
    assert.equal(retried.status, 'failed');
    assert.equal(h.run().state, 'failed');
    assert.equal(h.taskState(), 'failed');
    assert.deepEqual(h.stateCalls.map(call => call[0]), ['create', 'failed']);
    assert.equal(h.executeTask.mock.callCount(), 0);
  });

  test('a validation failure whose existing task cannot be ended rejects the delivery and the retry ends it', async () => {
    const h = harness({ invalid: 'Repositories are not enabled: acme/web', task: 'pending' });
    failTaskCallOnce(h, 'markTaskFailed');
    const processor = createAgentRunProcessor(h.deps);
    await assert.rejects(processor(job), AgentRunSettlementError);
    assert.equal(h.run().state, 'failed');
    assert.equal(h.taskState(), 'pending');

    const retried = await processor(job);
    assert.equal(retried.status, 'failed');
    assert.equal(h.taskState(), 'failed');
    assert.ok(!h.stateCalls.some(call => call[0] === 'create'));
  });

  test('a run cancelled between pickup and start cancels its task and never starts a container', async () => {
    const h = harness();
    // Cancel lands after the task exists but before queued → running.
    const createTask = h.deps.stateManager!;
    h.deps.stateManager = () => {
      const manager = createTask();
      return {
        ...manager,
        createTaskStateIfAbsent: async (...args: Parameters<typeof manager.createTaskStateIfAbsent>) => {
          const created = await manager.createTaskStateIfAbsent(...args);
          await cancelRun(h);
          return created;
        },
      } as typeof manager;
    };
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'cancelled');
    assert.deepEqual(h.stateCalls.map(call => call[0]), ['create', 'cancelled']);
    assert.equal(h.prepareWorkspace.mock.callCount(), 0);
    assert.equal(h.executeTask.mock.callCount(), 0);
  });

  test('a run failed between pickup and start fails its task', async () => {
    const h = harness();
    h.deps.validateDefinition = async () => {
      await h.deps.transitionRun!('run-1', ['queued'], 'failed', { failureReason: 'Recovered elsewhere' });
      return null;
    };
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'failed');
    assert.equal(h.taskState(), 'failed');
    assert.equal(h.executeTask.mock.callCount(), 0);
  });

  test('a stale delivery that loses the claim to a stalled-job redelivery leaves the claimant\'s task alone', async () => {
    const h = harness();
    let release!: () => void;
    let started!: () => void;
    const executing = new Promise<void>(resolve => { started = resolve; });
    // Delivery B, in another worker process, claims the run and executes.
    h.deps.resolveAgent = async () => ({
      agent: {
        executeTask: async () => {
          started();
          await new Promise<void>(resolve => { release = resolve; });
          return { success: true, summary: 'Report', logs: '', modifiedFiles: [], modelUsed: 'opus', executionTimeMs: 1 };
        },
      } as never,
      alias: 'claude', model: 'opus',
    });
    const workerB = createAgentRunProcessor(h.deps);
    let second: Promise<unknown> | undefined;
    // Delivery A read the queued run and is interrupted before claiming it.
    const workerA = createAgentRunProcessor({
      ...h.deps,
      validateDefinition: async () => {
        second = workerB(job);
        await executing;
        return null;
      },
    });
    const stale = await workerA(job);
    assert.equal(stale.status, 'skipped');
    assert.equal(h.run().state, 'running');
    assert.equal(h.taskState(), 'claude_execution');
    assert.ok(!h.stateCalls.some(call => call[0] === 'cancelled' || call[0] === 'failed'));

    release();
    assert.equal(((await second) as { status: string }).status, 'complete');
    assert.equal(h.run().state, 'completed');
    assert.equal(h.taskState(), 'completed');
  });

  test('a failed execution fails the run and task and still cleans up the workspace', async () => {
    const h = harness({
      execute: async () => ({ success: false, error: 'container exited', logs: '', modifiedFiles: [], modelUsed: 'opus', executionTimeMs: 1 }),
    });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'failed');
    assert.equal(h.run().state, 'failed');
    assert.equal(h.run().failureReason, 'Agent execution failed: container exited');
    assert.ok(h.stateCalls.some(call => call[0] === 'failed'));
    assert.equal(h.cleanup.mock.callCount(), 1);
    assert.equal(h.cleanup.mock.calls[0].arguments[0], false);
  });

  test('an empty report fails the run', async () => {
    const h = harness({
      execute: async () => ({ success: true, summary: '   ', logs: '', modifiedFiles: [], modelUsed: 'opus', executionTimeMs: 1 }),
    });
    await createAgentRunProcessor(h.deps)(job);
    assert.equal(h.run().state, 'failed');
    assert.equal(h.run().failureReason, 'The agent finished without a report');
    assert.equal(h.cleanup.mock.callCount(), 1);
  });

  for (const terminationReason of ['max_turns', 'timeout'] as const) {
    test(`a successful report that stopped on ${terminationReason} fails the run instead of completing it`, async () => {
      const h = harness({
        execute: async () => ({ success: true, summary: 'Partial findings', terminationReason, logs: '', modifiedFiles: [], modelUsed: 'opus', executionTimeMs: 1 }),
      });
      const result = await createAgentRunProcessor(h.deps)(job);
      assert.equal(result.status, 'failed');
      assert.equal(h.run().state, 'failed');
      assert.equal(h.run().report ?? null, null);
      assert.match(h.run().failureReason ?? '', /^Agent execution stopped before completion: /);
      assert.ok(h.stateCalls.some(call => call[0] === 'failed'));
      assert.equal(h.cleanup.mock.callCount(), 1);
    });
  }

  test('a provider usage limit fails the run with a retry hint and is not requeued', async () => {
    const h = harness({ execute: async () => { throw new UsageLimitError('limit', NOW + 1000); } });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'failed');
    assert.equal(h.run().state, 'failed');
    assert.equal(h.run().failureReason, AGENT_RUN_USAGE_LIMIT_REASON);
    assert.equal(h.cleanup.mock.callCount(), 1);
  });

  test('a cancel during execution is not overwritten by the late result and cancels the task', async () => {
    // The cancel endpoint could not stop the task, so the agent still returns a report.
    const h: Harness = harness({
      execute: async () => {
        await cancelRun(h);
        return { success: true, summary: 'Report', logs: '', modifiedFiles: [], modelUsed: 'opus', executionTimeMs: 1 };
      },
    });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'cancelled');
    assert.equal(h.run().state, 'cancelled');
    assert.equal(h.run().report, null);
    assert.equal(h.stateCalls.at(-1)?.[0], 'cancelled');
    assert.ok(!h.stateCalls.some(call => call[0] === 'completed' || call[0] === 'failed'));
    assert.equal(h.cleanup.mock.callCount(), 1);
  });

  test('a cancel during execution followed by an agent failure cancels the task instead of failing it', async () => {
    const h: Harness = harness({
      execute: async () => {
        await cancelRun(h);
        return { success: false, error: 'container killed', logs: '', modifiedFiles: [], modelUsed: 'opus', executionTimeMs: 1 };
      },
    });
    await createAgentRunProcessor(h.deps)(job);
    assert.equal(h.executeTask.mock.callCount(), 1);
    assert.equal(h.run().state, 'cancelled');
    assert.equal(h.stateCalls.at(-1)?.[0], 'cancelled');
    assert.ok(!h.stateCalls.some(call => call[0] === 'failed'));
    assert.equal(h.cleanup.mock.callCount(), 1);
  });

  test('a task stopped directly during execution discards a late report and cancels the run', async () => {
    const h: Harness = harness({
      execute: async () => {
        await h.deps.stateManager!().markTaskCancelled(agentRunReportTaskId('run-1'), 'user');
        return { success: true, summary: 'Report', logs: '', modifiedFiles: [], modelUsed: 'opus', executionTimeMs: 1 };
      },
    });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'cancelled');
    assert.equal(h.run().state, 'cancelled');
    assert.equal(h.run().report, null);
    assert.ok(!h.transitions.some(t => t.to === 'report_ready' || t.to === 'completed'));
    assert.equal(h.taskState(), 'cancelled');
    assert.equal(h.cleanup.mock.callCount(), 1);
  });

  test('a task stopped during the post-processing update cancels the run and publishes no report', async () => {
    const h = harness();
    const stateManager = h.deps.stateManager!;
    h.deps.stateManager = () => {
      const manager = stateManager();
      return {
        ...manager,
        updateTaskState: async (taskId: string, state: string, ...rest: unknown[]) => {
          // The Tasks UI stop lands while the post-processing update is awaited.
          if (state === 'post_processing') await manager.markTaskCancelled(taskId, 'user');
          return (manager.updateTaskState as (...args: unknown[]) => Promise<unknown>)(taskId, state, ...rest);
        },
      } as typeof manager;
    };
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'cancelled');
    assert.equal(h.run().state, 'cancelled');
    assert.equal(h.run().report, null);
    assert.ok(!h.transitions.some(t => t.to === 'report_ready' || t.to === 'completed'));
    assert.equal(h.taskState(), 'cancelled');
    assert.ok(!h.stateCalls.some(([name]) => name === 'completed'));
    assert.equal(h.cleanup.mock.callCount(), 1);
  });

  test('a task stopped directly during execution followed by an agent failure cancels the run instead of failing it', async () => {
    const h: Harness = harness({
      execute: async () => {
        await h.deps.stateManager!().markTaskCancelled(agentRunReportTaskId('run-1'), 'user');
        return { success: false, error: 'container killed', logs: '', modifiedFiles: [], modelUsed: 'opus', executionTimeMs: 1 };
      },
    });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'cancelled');
    assert.equal(h.run().state, 'cancelled');
    assert.equal(h.run().failureReason, null);
    assert.ok(!h.transitions.some(t => t.to === 'failed'));
    assert.equal(h.taskState(), 'cancelled');
  });

  test('a task stopped directly during execution followed by a thrown agent error cancels the run', async () => {
    const h: Harness = harness({
      execute: async () => {
        await h.deps.stateManager!().markTaskCancelled(agentRunReportTaskId('run-1'), 'user');
        throw new Error('container stopped');
      },
    });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'cancelled');
    assert.equal(h.run().state, 'cancelled');
    assert.ok(!h.transitions.some(t => t.to === 'failed'));
  });

  test('a failure whose task cannot be read is still recorded on the run', async () => {
    const h = harness({
      execute: async () => ({ success: false, error: 'container exited', logs: '', modifiedFiles: [], modelUsed: 'opus', executionTimeMs: 1 }),
    });
    const stateManager = h.deps.stateManager!;
    let reads = 0;
    h.deps.stateManager = () => ({
      ...stateManager(),
      // The launch check reads the task; later reads fail as a Redis outage would.
      getTaskState: async (id: string) => {
        if (reads++ > 0) throw new Error('redis unavailable');
        return stateManager().getTaskState(id);
      },
    }) as ReturnType<AgentRunProcessorDeps['stateManager']>;
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'failed');
    assert.equal(h.run().state, 'failed');
    assert.equal(h.taskState(), 'failed');
  });

  test('a redelivered abandoned run whose task was stopped directly is cancelled, not failed', async () => {
    const taskId = agentRunReportTaskId('run-1');
    const h = harness({ run: storedRun({ state: 'running', reportTaskId: taskId, startedAt: NOW }), task: 'cancelled' });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'cancelled');
    assert.equal(h.run().state, 'cancelled');
    assert.ok(!h.transitions.some(t => t.to === 'failed'));
    assert.equal(h.taskState(), 'cancelled');
  });

  test('a redelivery after the claiming worker was interrupted fails the abandoned run and task', async () => {
    const taskId = agentRunReportTaskId('run-1');
    const h = harness({ run: storedRun({ state: 'running', reportTaskId: taskId, startedAt: NOW }) });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'failed');
    assert.equal(h.run().state, 'failed');
    assert.equal(h.run().failureReason, AGENT_RUN_ABANDONED_REASON);
    assert.deepEqual(h.transitions.map(t => [t.from, t.to]), [[['running'], 'failed']]);
    assert.deepEqual(h.stateCalls.map(call => [call[0], call[1]]), [['failed', taskId]]);
    assert.equal(h.prepareWorkspace.mock.callCount(), 0);
    assert.equal(h.executeTask.mock.callCount(), 0);
  });

  test('a redelivered abandoned run that was cancelled meanwhile cancels its task', async () => {
    const taskId = agentRunReportTaskId('run-1');
    const h = harness({ run: storedRun({ state: 'running', reportTaskId: taskId }) });
    let reads = 0;
    const getRun = h.deps.getRun!;
    // The cancel lands between the redelivery's read and its fail transition.
    h.deps.getRun = async id => (reads++ === 0 ? getRun(id) : { ...h.run(), state: 'cancelled' });
    h.deps.transitionRun = (async () => null) as unknown as AgentRunProcessorDeps['transitionRun'];
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'cancelled');
    assert.deepEqual(h.stateCalls.map(call => call[0]), ['cancelled']);
  });

  test('a delivery competing with an attempt still executing in this worker is skipped', async () => {
    let release!: () => void;
    let started!: () => void;
    const executing = new Promise<void>(resolve => { started = resolve; });
    const h = harness({
      execute: async () => {
        started();
        await new Promise<void>(resolve => { release = resolve; });
        return { success: true, summary: 'Report', logs: '', modifiedFiles: [], modelUsed: 'opus', executionTimeMs: 1 };
      },
    });
    const processor = createAgentRunProcessor(h.deps);
    const first = processor(job);
    await executing;
    const duplicate = await processor(job);
    assert.equal(duplicate.status, 'skipped');
    assert.equal(h.run().state, 'running');
    release();
    assert.equal((await first).status, 'complete');
    assert.equal(h.run().state, 'completed');
    assert.equal(h.executeTask.mock.callCount(), 1);
  });

  test('a preview run waits for approval with its report, its owner is notified and its report task completes', async () => {
    const h = harness({ run: storedRun({ autonomyMode: 'preview' }) });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'complete');
    assert.equal(h.run().state, 'awaiting_approval');
    assert.ok(h.run().report);
    assert.deepEqual(h.notified, ['user-1']);
    assert.deepEqual(h.enqueuedActions, []);
    assert.equal(h.taskState(), 'completed');
  });

  test('an auto run moves straight to acting and enqueues its action phase', async () => {
    const h = harness({ run: storedRun({ autonomyMode: 'auto' }) });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'complete');
    assert.equal(h.run().state, 'acting');
    assert.deepEqual(h.enqueuedActions, ['run-1']);
    assert.deepEqual(h.notified, []);
    assert.equal(h.taskState(), 'completed');
  });

  test('a redelivered report job of an acting run whose action was never claimed enqueues the action again', async () => {
    const taskId = agentRunReportTaskId('run-1');
    const h = harness({
      run: storedRun({ state: 'acting', autonomyMode: 'auto', reportTaskId: taskId, report: 'Report' }),
      task: 'post_processing',
    });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'complete');
    assert.deepEqual(h.enqueuedActions, ['run-1']);
    assert.equal(h.transitions.length, 0);
    assert.equal(h.taskState(), 'completed');
  });

  test('a redelivery after the worker stopped once the report was stored completes the dry run and its task', async () => {
    const taskId = agentRunReportTaskId('run-1');
    const h = harness({
      run: storedRun({ state: 'report_ready', reportTaskId: taskId, report: '## Summary\nStored report.' }),
      task: 'post_processing',
    });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'complete');
    assert.equal(h.run().state, 'completed');
    assert.equal(h.run().report, '## Summary\nStored report.');
    assert.deepEqual(h.transitions.map(t => [t.from, t.to]), [[['report_ready'], 'completed']]);
    assert.deepEqual(h.stateCalls.map(call => [call[0], call[1]]), [['completed', taskId]]);
    assert.equal((h.stateCalls[0][2] as { notificationRecap?: string }).notificationRecap, 'Stored report.');
    assert.equal(h.taskState(), 'completed');
    assert.equal(h.prepareWorkspace.mock.callCount(), 0);
    assert.equal(h.executeTask.mock.callCount(), 0);
  });

  test('a redelivery after the run completed but before its task did completes the task', async () => {
    const taskId = agentRunReportTaskId('run-1');
    const h = harness({ run: storedRun({ state: 'completed', reportTaskId: taskId, report: 'Report' }), task: 'post_processing' });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'complete');
    assert.equal(h.transitions.length, 0);
    assert.deepEqual(h.stateCalls.map(call => [call[0], call[1]]), [['completed', taskId]]);
    assert.equal(h.executeTask.mock.callCount(), 0);
  });

  test('a duplicate delivery of a finished run leaves its completed task alone', async () => {
    const taskId = agentRunReportTaskId('run-1');
    const h = harness({ run: storedRun({ state: 'completed', reportTaskId: taskId, report: 'Report' }), task: 'completed' });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'complete');
    assert.equal(h.transitions.length, 0);
    assert.equal(h.stateCalls.length, 0);
    assert.equal(h.executeTask.mock.callCount(), 0);
  });

  test('a redelivered preview run that already awaits approval only completes its task', async () => {
    const taskId = agentRunReportTaskId('run-1');
    const h = harness({
      run: storedRun({ state: 'awaiting_approval', autonomyMode: 'preview', reportTaskId: taskId, report: 'Report' }),
      task: 'post_processing',
    });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'complete');
    assert.equal(h.run().state, 'awaiting_approval');
    assert.equal(h.transitions.length, 0);
    assert.deepEqual(h.notified, []);
    assert.deepEqual(h.stateCalls.map(call => [call[0], call[1]]), [['completed', taskId]]);
  });

  test('a run that fails right after its report is stored is evaluated for the streak with its report flags (F14)', async () => {
    const h = harness();
    const transitionRun = h.deps.transitionRun!;
    // Like enqueueAgentRunActionOrFail when the action phase cannot be queued.
    h.deps.advanceAfterReport = async run => transitionRun(run.id, ['report_ready'], 'failed', { failureReason: 'queue unavailable' });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'failed');
    assert.equal(h.run().state, 'failed');
    assert.equal(h.taskState(), 'failed');
    assert.deepEqual(h.evaluated.map(run => [run.state, run.reportNovelty]), [['failed', 'new']]);
  });

  test('a run that fails right after its report is stored and loses its task write is evaluated by the retry (F21)', async () => {
    const h = harness();
    const transitionRun = h.deps.transitionRun!;
    h.deps.advanceAfterReport = async run => transitionRun(run.id, ['report_ready'], 'failed', { failureReason: 'queue unavailable' });
    failTaskCallOnce(h, 'markTaskFailed');
    const order: string[] = [];
    h.deps.evaluateStreak = async run => {
      if (!run) return;
      order.push(`evaluate:${run.state}:${h.taskState()}`);
      h.evaluated.push(run);
    };
    const processor = createAgentRunProcessor(h.deps);
    await assert.rejects(processor(job), AgentRunSettlementError, 'the delivery fails so BullMQ retries it');
    assert.equal(h.run().state, 'failed');
    assert.deepEqual(order, [], 'the check comes after the task write, so it has not run');

    // The retry only has the task left to end, but the run's report flags are final, so it is evaluated.
    assert.equal((await processor(job)).status, 'failed');
    assert.equal(h.taskState(), 'failed');
    assert.deepEqual(h.evaluated.map(run => [run.state, run.reportNovelty]), [['failed', 'new']]);
    assert.deepEqual(order, ['evaluate:failed:failed'], 'evaluated once the task follows the run');
    assert.equal(h.executeTask.mock.callCount(), 1, 'the agent is not run again');
  });

  test('a finalization error after the report is stored keeps the report and is retried by the next delivery', async () => {
    const h = harness();
    const advance = h.deps.advanceAfterReport!;
    let attempts = 0;
    h.deps.advanceAfterReport = async run => {
      if (attempts++ === 0) throw new Error('connection reset');
      return advance(run);
    };
    const processor = createAgentRunProcessor(h.deps);
    await assert.rejects(processor(job), /connection reset/);
    assert.equal(h.run().state, 'report_ready');
    assert.ok(h.run().report);
    assert.ok(!h.stateCalls.some(call => call[0] === 'failed' || call[0] === 'completed'));
    assert.equal(h.cleanup.mock.callCount(), 1);

    const retried = await processor(job);
    assert.equal(retried.status, 'complete');
    assert.equal(h.run().state, 'completed');
    assert.equal(h.taskState(), 'completed');
    assert.equal(h.executeTask.mock.callCount(), 1);
  });

  test('a failure transition that cannot be stored rejects the delivery; the retry fails the abandoned run', async () => {
    const h = harness({
      execute: async () => ({ success: false, error: 'container exited', logs: '', modifiedFiles: [], modelUsed: 'opus', executionTimeMs: 1 }),
    });
    const transitionRun = h.deps.transitionRun!;
    let outage = true;
    h.deps.transitionRun = (async (...args: Parameters<typeof transitionRun>) => {
      if (outage && args[2] === 'failed') throw new Error('database unavailable');
      return transitionRun(...args);
    }) as typeof transitionRun;
    const processor = createAgentRunProcessor(h.deps);
    await assert.rejects(processor(job), AgentRunPersistenceError);
    assert.equal(h.run().state, 'running');
    assert.ok(!h.stateCalls.some(call => call[0] === 'failed'));
    assert.equal(h.cleanup.mock.callCount(), 1);

    outage = false;
    const retried = await processor(job);
    assert.equal(retried.status, 'failed');
    assert.equal(h.run().state, 'failed');
    assert.equal(h.run().failureReason, AGENT_RUN_ABANDONED_REASON);
    assert.equal(h.taskState(), 'failed');
    assert.equal(h.executeTask.mock.callCount(), 1);
  });

  test('a validation failure that cannot be stored rejects the delivery', async () => {
    const h = harness({ invalid: 'Repositories are not enabled: acme/web' });
    h.deps.transitionRun = (async () => { throw new Error('database unavailable'); }) as unknown as AgentRunProcessorDeps['transitionRun'];
    await assert.rejects(createAgentRunProcessor(h.deps)(job), AgentRunPersistenceError);
    assert.equal(h.run().state, 'queued');
  });

  test('an abandoned run whose failure cannot be stored rejects the delivery and leaves the task running', async () => {
    const h = harness({ run: storedRun({ state: 'running', reportTaskId: agentRunReportTaskId('run-1') }), task: 'claude_execution' });
    h.deps.transitionRun = (async () => { throw new Error('database unavailable'); }) as unknown as AgentRunProcessorDeps['transitionRun'];
    await assert.rejects(createAgentRunProcessor(h.deps)(job), AgentRunPersistenceError);
    assert.equal(h.run().state, 'running');
    assert.equal(h.stateCalls.length, 0);
  });

  test('with propr_mcp a report-phase grant is mounted for the agent and revoked when the run ends', async () => {
    const h = harness({ run: storedRun({ definitionSnapshot: definition({ capabilities: ['repository_read', 'propr_mcp'] }) }) });
    const grant = { grantId: 'grant-1', phase: 'report' as const, url: 'http://api:4000/api/mcp', token: 'propr_mcp_fixture', expiresAt: NOW + 7_200_000 };
    const requestMcpGrant = mock.fn(async () => grant);
    const revokeMcpGrant = mock.fn(async () => undefined);
    const result = await createAgentRunProcessor({ ...h.deps, mcpGrants: { request: requestMcpGrant, revoke: revokeMcpGrant } })(job);
    assert.equal(result.status, 'complete');
    assert.deepEqual(requestMcpGrant.mock.calls[0].arguments, ['run-1', 'report']);
    const options = h.executeTask.mock.calls[0].arguments[0] as AgentTaskOptions;
    assert.deepEqual(options.toolPolicy?.mcpServers?.map(server => [server.url, server.bearerToken]), [[grant.url, grant.token]]);
    assert.deepEqual(revokeMcpGrant.mock.calls.map(call => call.arguments), [['run-1', grant]]);
  });

  test('the report grant is planned for the agent\'s runner list and its configuration, so it skips a runner placement refuses for them', async () => {
    const h = harness({ run: storedRun({ definitionSnapshot: definition({ capabilities: ['repository_read', 'propr_mcp'] }) }) });
    const agentConfig = { type: 'claude' as const, alias: 'claude', cliVersionType: 'specific' as const, cliVersion: '0.0.1-not-pinned' };
    h.deps.resolveAgent = async () => ({ agent: { executeTask: h.executeTask } as never, alias: 'claude', model: 'opus', runtime: 'sprites,docker', agentConfig });
    const grant = { grantId: 'grant-1', phase: 'report' as const, url: 'http://api:4000/api/mcp', token: 'propr_mcp_fixture', expiresAt: NOW + 7_200_000 };
    const requestMcpGrant = mock.fn(async () => grant);
    await createAgentRunProcessor({ ...h.deps, mcpGrants: { request: requestMcpGrant, revoke: async () => undefined } })(job);
    assert.deepEqual(requestMcpGrant.mock.calls[0].arguments, ['run-1', 'report', { runtime: 'sprites,docker', agentConfig }]);
    // An agent without its own runtime (the instance default list) still has its configuration planned for.
    const plain = harness({ run: storedRun({ definitionSnapshot: definition({ capabilities: ['repository_read', 'propr_mcp'] }) }) });
    plain.deps.resolveAgent = async () => ({ agent: { executeTask: plain.executeTask } as never, alias: 'claude', model: 'opus', agentConfig });
    const viaDefault = mock.fn(async () => grant);
    await createAgentRunProcessor({ ...plain.deps, mcpGrants: { request: viaDefault, revoke: async () => undefined } })(job);
    assert.deepEqual(viaDefault.mock.calls[0].arguments, ['run-1', 'report', { agentConfig }]);
  });

  test('the report grant is planned for the library items the definition adds explicitly, so it skips a runner that cannot apply them', async () => {
    const h = harness({ run: storedRun({ definitionSnapshot: definition({ capabilities: ['repository_read', 'propr_mcp'], extensions: { servers: ['operator-tool'], skills: ['bundle-1'] } }) }) });
    const agentConfig = { type: 'claude' as const, alias: 'claude', cliVersionType: 'default' as const };
    h.deps.resolveAgent = async () => ({ agent: { executeTask: h.executeTask } as never, alias: 'claude', model: 'opus', runtime: 'sprites,docker', agentConfig });
    const grant = { grantId: 'grant-1', phase: 'report' as const, url: 'http://api:4000/api/mcp', token: 'propr_mcp_fixture', expiresAt: NOW + 7_200_000 };
    const requestMcpGrant = mock.fn(async () => grant);
    await createAgentRunProcessor({ ...h.deps, mcpGrants: { request: requestMcpGrant, revoke: async () => undefined } })(job);
    assert.deepEqual(requestMcpGrant.mock.calls[0].arguments, ['run-1', 'report', {
      runtime: 'sprites,docker', agentConfig, extensions: { servers: ['operator-tool'], skills: ['bundle-1'], repositories: ['acme/web', 'acme/api'], allowWrite: false },
    }]);
  });

  test('with a grant the report agent is the admission parent of the analyses its MCP calls launch (#3480)', async () => {
    // The module instance the processor uses, so the async context is shared.
    const core = await import('@propr/core');
    const seen: Array<ReturnType<typeof core.currentAgentAdmissionNesting>> = [];
    const h = harness({
      run: storedRun({ definitionSnapshot: definition({ capabilities: ['repository_read', 'propr_mcp'] }) }),
      execute: async () => { seen.push(core.currentAgentAdmissionNesting()); return { success: true, summary: 'Report', modelUsed: 'opus', executionTimeMs: 1, logs: '', modifiedFiles: [] }; },
    });
    const grant = { grantId: 'grant-parent', phase: 'report' as const, url: 'http://api:4000/api/mcp', token: 'propr_mcp_fixture', expiresAt: NOW + 7_200_000 };
    await createAgentRunProcessor({ ...h.deps, mcpGrants: { request: async () => grant, revoke: async () => undefined } })(job);
    assert.deepEqual(seen, [{ register: core.agentRunGrantParentScope('grant-parent') }]);
    // Without a grant nothing can call back, so nothing registers.
    const plain = harness({ execute: async () => { seen.push(core.currentAgentAdmissionNesting()); return { success: true, summary: 'Report', modelUsed: 'opus', executionTimeMs: 1, logs: '', modifiedFiles: [] }; } });
    await createAgentRunProcessor({ ...plain.deps, mcpGrants: { request: async () => { throw new Error('must not be called'); }, revoke: async () => undefined } })(job);
    assert.equal(seen[1], undefined);
  });

  test('a failed run still revokes its grant, and a failed revoke does not change the outcome', async () => {
    const h = harness({
      run: storedRun({ definitionSnapshot: definition({ capabilities: ['propr_mcp'] }) }),
      execute: async () => { throw new Error('container crashed'); },
    });
    const grant = { grantId: 'grant-1', phase: 'report' as const, url: 'http://api:4000/api/mcp', token: 'propr_mcp_fixture', expiresAt: NOW };
    const revokeMcpGrant = mock.fn(async () => { throw new Error('api down'); });
    const result = await createAgentRunProcessor({ ...h.deps, mcpGrants: { request: async () => grant, revoke: revokeMcpGrant } })(job);
    assert.equal(result.status, 'failed');
    assert.equal(h.run().state, 'failed');
    assert.equal(revokeMcpGrant.mock.callCount(), 1);
    assert.equal(h.cleanup.mock.callCount(), 1);
  });

  test('without propr_mcp no grant is requested and no MCP server is mounted', async () => {
    const h = harness();
    const requestMcpGrant = mock.fn(async () => { throw new Error('must not be called'); });
    await createAgentRunProcessor({ ...h.deps, mcpGrants: { request: requestMcpGrant, revoke: async () => undefined } })(job);
    assert.equal(requestMcpGrant.mock.callCount(), 0);
    const options = h.executeTask.mock.calls[0].arguments[0] as AgentTaskOptions;
    assert.equal(options.toolPolicy?.mcpServers, undefined);
  });

  test('a grant that cannot be issued fails the run before its agent starts', async () => {
    const h = harness({ run: storedRun({ definitionSnapshot: definition({ capabilities: ['propr_mcp'] }) }) });
    const result = await createAgentRunProcessor({ ...h.deps, mcpGrants: { request: async () => { throw new Error('MCP_DISABLED'); }, revoke: async () => undefined } })(job);
    assert.equal(result.status, 'failed');
    assert.equal(h.executeTask.mock.callCount(), 0);
    assert.equal(h.run().state, 'failed');
  });

  test('without repository_read the agent launches with no repository mounts or credentials', async () => {
    const h = harness({ run: storedRun({ definitionSnapshot: definition({ capabilities: [] }) }) });
    await createAgentRunProcessor(h.deps)(job);
    const options = h.executeTask.mock.calls[0].arguments[0] as AgentTaskOptions;
    assert.equal(options.repositoryAccess, 'none');
    assert.equal(options.githubToken, '');
  });

  test('a repository-free run completes without GitHub access even when obtaining it would fail', async () => {
    for (const snapshot of [definition({ capabilities: [], repositories: [] }), definition({ capabilities: [] }), definition({ repositories: [] })]) {
      const h = harness({ run: storedRun({ definitionSnapshot: snapshot }) });
      const getGitHubAccess = mock.fn(async () => { throw new Error('installation authentication unavailable'); });
      h.deps.getGitHubAccess = getGitHubAccess;
      const result = await createAgentRunProcessor(h.deps)(job);
      assert.equal(result.status, 'complete');
      assert.equal(h.run().state, 'completed');
      assert.equal(getGitHubAccess.mock.callCount(), 0);
      const input = h.prepareWorkspace.mock.calls[0].arguments[0] as { githubToken: string; octokit?: unknown };
      assert.equal(input.githubToken, '');
      assert.equal(input.octokit, undefined);
      const options = h.executeTask.mock.calls[0].arguments[0] as AgentTaskOptions;
      assert.equal(options.repositoryAccess, 'none');
      assert.equal(options.githubToken, '');
    }
  });

  test('a run reading repositories still fails when GitHub access cannot be obtained', async () => {
    const h = harness();
    h.deps.getGitHubAccess = async () => { throw new Error('installation authentication unavailable'); };
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'failed');
    assert.equal(h.run().state, 'failed');
    assert.equal(h.prepareWorkspace.mock.callCount(), 0);
  });

  test('repository_read without a readable workspace still launches without repository access', async () => {
    const h = harness({
      prepare: async () => ({
        worktreePath: '/tmp/scratch', branchName: 'agent-run/run-1',
        promptWorkspace: { repositoriesReadable: false, primaryRepository: '.', contextRepositories: [] },
        attachments: [], cleanup: async () => undefined,
      }),
    });
    await createAgentRunProcessor(h.deps)(job);
    const options = h.executeTask.mock.calls[0].arguments[0] as AgentTaskOptions;
    assert.equal(options.repositoryAccess, 'none');
    assert.equal(options.githubToken, '');
  });

  test('with repository_read the agent gets the worker credential for the adapter to scope', async () => {
    const h = harness();
    await createAgentRunProcessor(h.deps)(job);
    const options = h.executeTask.mock.calls[0].arguments[0] as AgentTaskOptions;
    assert.equal(options.repositoryAccess, undefined);
    assert.equal(options.githubToken, 'ghs_token');
  });

  test('a run cancelled while its workspace is prepared never starts the agent', async () => {
    const h: Harness = harness({
      prepare: async () => {
        await cancelRun(h);
        return {
          worktreePath: '/tmp/worktree', branchName: 'agent-run/run-1',
          promptWorkspace: { repositoriesReadable: true, primaryRepository: '.', contextRepositories: [] },
          attachments: [], cleanup: h.cleanup,
        };
      },
    });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'cancelled');
    assert.equal(h.executeTask.mock.callCount(), 0);
    assert.equal(h.run().state, 'cancelled');
    assert.equal(h.taskState(), 'cancelled');
    assert.equal(h.cleanup.mock.callCount(), 1);
  });

  test('a task stopped while its workspace is prepared cancels the run and never starts the agent', async () => {
    const h: Harness = harness({
      prepare: async () => {
        await h.deps.stateManager!().markTaskCancelled(agentRunReportTaskId('run-1'), 'user');
        return {
          worktreePath: '/tmp/worktree', branchName: 'agent-run/run-1',
          promptWorkspace: { repositoriesReadable: true, primaryRepository: '.', contextRepositories: [] },
          attachments: [], cleanup: h.cleanup,
        };
      },
    });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'cancelled');
    assert.equal(h.executeTask.mock.callCount(), 0);
    assert.equal(h.run().state, 'cancelled');
    assert.equal(h.taskState(), 'cancelled');
    assert.equal(h.cleanup.mock.callCount(), 1);
  });

  test('a task that could not be failed rejects the delivery; the retry fails the task of the failed run', async () => {
    const h = harness({
      execute: async () => ({ success: false, error: 'container exited', logs: '', modifiedFiles: [], modelUsed: 'opus', executionTimeMs: 1 }),
    });
    failTaskCallOnce(h, 'markTaskFailed');
    const processor = createAgentRunProcessor(h.deps);
    await assert.rejects(processor(job), AgentRunSettlementError);
    assert.equal(h.run().state, 'failed');
    assert.equal(h.taskState(), 'claude_execution');

    const retried = await processor(job);
    assert.equal(retried.status, 'failed');
    assert.equal(h.taskState(), 'failed');
    assert.equal(h.executeTask.mock.callCount(), 1);
  });

  test('a redelivered failed run whose worker stopped before the task followed fails the task', async () => {
    const taskId = agentRunReportTaskId('run-1');
    const h = harness({
      run: storedRun({ state: 'failed', reportTaskId: taskId, failureReason: 'Agent execution failed: container exited' }),
      task: 'claude_execution',
    });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'failed');
    assert.deepEqual(h.stateCalls.map(call => [call[0], call[1]]), [['failed', taskId]]);
    assert.equal((h.stateCalls[0][2] as Error).message, 'Agent execution failed: container exited');
    assert.equal(h.transitions.length, 0);
    assert.equal(h.executeTask.mock.callCount(), 0);
  });

  test('a redelivered cancelled run whose task was never stopped cancels the task', async () => {
    const h = harness({ run: storedRun({ state: 'cancelled' }), task: 'pending' });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'cancelled');
    assert.equal(h.taskState(), 'cancelled');
    assert.equal(h.prepareWorkspace.mock.callCount(), 0);
  });

  test('a redelivered failed run whose task already ended is left alone', async () => {
    const h = harness({ run: storedRun({ state: 'failed', reportTaskId: agentRunReportTaskId('run-1') }), task: 'failed' });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'skipped');
    assert.equal(h.stateCalls.length, 0);
  });

  test('an abandoned run whose task could not be failed rejects the delivery; the retry fails the task', async () => {
    const h = harness({ run: storedRun({ state: 'running', reportTaskId: agentRunReportTaskId('run-1') }), task: 'claude_execution' });
    failTaskCallOnce(h, 'markTaskFailed');
    const processor = createAgentRunProcessor(h.deps);
    await assert.rejects(processor(job), AgentRunSettlementError);
    assert.equal(h.run().state, 'failed');
    assert.equal(h.taskState(), 'claude_execution');

    const retried = await processor(job);
    assert.equal(retried.status, 'failed');
    assert.equal(h.taskState(), 'failed');
  });

  test('a cancelled run whose task could not be cancelled rejects the delivery; the retry cancels the task', async () => {
    const h: Harness = harness({
      execute: async () => {
        await cancelRun(h);
        return { success: true, summary: 'Report', logs: '', modifiedFiles: [], modelUsed: 'opus', executionTimeMs: 1 };
      },
    });
    failTaskCallOnce(h, 'markTaskCancelled');
    const processor = createAgentRunProcessor(h.deps);
    await assert.rejects(processor(job), AgentRunSettlementError);
    assert.equal(h.run().state, 'cancelled');
    assert.equal(h.taskState(), 'post_processing');
    assert.equal(h.cleanup.mock.callCount(), 1);

    const retried = await processor(job);
    assert.equal(retried.status, 'cancelled');
    assert.equal(h.taskState(), 'cancelled');
    assert.equal(h.executeTask.mock.callCount(), 1);
  });

  test('the executor never calls a commit or push helper', async () => {
    const source = await fs.readFile(new URL('../src/jobs/processAgentRunJob.ts', import.meta.url), 'utf8')
      + await fs.readFile(new URL('../src/jobs/agentRuns/workspace.ts', import.meta.url), 'utf8');
    for (const helper of ['pushBranch', 'ensureBranchAndPush', 'commitChanges', "'push'"]) {
      assert.ok(!source.includes(helper), `${helper} must not be used`);
    }
  });
});

describe('agent run workspace', () => {
  test('without repository_read the workspace is an empty git directory with only the input files', async () => {
    const inputs = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-inputs-'));
    try {
      const storedPath = path.join(inputs, 'def-1', 'abc-notes.txt');
      await fs.outputFile(storedPath, 'notes');
      const workspace = await prepareAgentRunWorkspace({
        runId: 'run-scratch',
        definition: definition({ capabilities: ['web'] }),
        githubToken: 'unused',
      });
      try {
        assert.equal(workspace.promptWorkspace.repositoriesReadable, false);
        assert.ok(workspace.worktreePath.startsWith(SCRATCH_BASE));
        assert.deepEqual((await fs.readdir(workspace.worktreePath)).sort(), ['.git']);
        assert.ok(await fs.pathExists(path.join(workspace.worktreePath, '.git', 'HEAD')));

        const copied = await copyAgentInputFiles(workspace.worktreePath, 'def-1', [{
          id: 'a1', originalName: '../notes.txt', storedPath, mimeType: 'text/plain', size: 5, tokenEstimate: 1, type: 'text',
        }], { inputRoot: inputs });
        assert.deepEqual(copied, [{ originalName: '../notes.txt', workspacePath: path.join(AGENT_INPUTS_DIR, 'notes.txt') }]);
        assert.equal(await fs.readFile(path.join(workspace.worktreePath, AGENT_INPUTS_DIR, 'notes.txt'), 'utf8'), 'notes');
      } finally {
        await workspace.cleanup();
      }
      assert.equal(await fs.pathExists(workspace.worktreePath), true);
      assert.equal(await fs.readFile(path.join(workspace.worktreePath, AGENT_INPUTS_DIR, 'notes.txt'), 'utf8'), 'notes');
      const retry = await prepareAgentRunWorkspace({
        runId: 'run-scratch', definition: definition({ capabilities: ['web'] }), githubToken: 'unused',
      });
      assert.notEqual(retry.worktreePath, workspace.worktreePath);
      await retry.cleanup();
      assert.equal(await fs.readFile(path.join(workspace.worktreePath, AGENT_INPUTS_DIR, 'notes.txt'), 'utf8'), 'notes');
    } finally {
      await fs.remove(inputs);
    }
  });

  test('additional repositories excluded by the primary repository context policy are never checked out', async () => {
    const resolveContextPolicy = mock.fn(async () => ['acme/web']);
    const prepared = prepareAgentRunWorkspace({
      runId: 'run-restricted', definition: definition(), githubToken: 'worker-token', resolveContextPolicy,
    });
    // Rejected before any clone: a clone attempt would fail with a different error.
    await assert.rejects(prepared, /contextRepositories setting of acme\/web does not allow reading acme\/api/);
    assert.deepEqual(resolveContextPolicy.mock.calls.map(call => call.arguments), [['acme/web']]);
  });

  test('context clones authenticate per command and never put the token in the clone URL or config', async () => {
    const bin = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-fake-git-'));
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-context-'));
    const originalPath = process.env.PATH;
    try {
      // Records each invocation; a clone writes its remote URL to the destination's config, as git does.
      await fs.writeFile(path.join(bin, 'git'), [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> "${bin}/calls"`,
        `printf '%s\\n' "$GIT_CONFIG_KEY_1=$GIT_CONFIG_VALUE_1" >> "${bin}/env"`,
        'for last; do :; done',
        'while [ "$1" = -c ]; do shift 2; done',
        'if [ "$1" = clone ]; then',
        '  mkdir -p "$last/.git"',
        '  for arg; do case "$arg" in https://*) printf \'[remote "origin"]\\n\\turl = %s\\n\' "$arg" > "$last/.git/config";; esac; done',
        'fi',
        '',
      ].join('\n'), { mode: 0o755 });
      process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
      const destination = path.join(root, 'acme__api');
      await cloneContextRepository('acme/api', destination, 'ghs_worker_secret');

      const calls = await fs.readFile(path.join(bin, 'calls'), 'utf8');
      assert.ok(!calls.includes('ghs_worker_secret'));
      assert.match(calls, /^-c core\.hooksPath=\/dev\/null (?:-c \S+ )*clone .* https:\/\/github\.com\/acme\/api\.git /);
      assert.equal(await fs.readFile(path.join(destination, '.git', 'config'), 'utf8'), '[remote "origin"]\n\turl = https://github.com/acme/api.git\n');
      const header = `http.https://github.com/.extraheader=AUTHORIZATION: basic ${Buffer.from('x-access-token:ghs_worker_secret').toString('base64')}`;
      assert.deepEqual((await fs.readFile(path.join(bin, 'env'), 'utf8')).trim().split('\n'), [header]);
    } finally {
      process.env.PATH = originalPath;
      await fs.remove(bin);
      await fs.remove(root);
    }
  });

  test('context policy checks follow the adapter semantics', () => {
    // `all` (or no setting) allows every repository.
    assertContextRepositoriesAllowed('acme/web', ['acme/api'], undefined);
    // Policies are lowercased; definition names may not be.
    assertContextRepositoriesAllowed('acme/web', ['Acme/API'], ['acme/api', 'acme/web']);
    // `none` resolves to the primary repository alone.
    assert.throws(() => assertContextRepositoriesAllowed('acme/web', ['acme/api'], ['acme/web']), /does not allow reading acme\/api/);
    assert.throws(() => assertContextRepositoriesAllowed('acme/web', ['acme/api', 'acme/docs'], ['acme/api', 'acme/web']), /does not allow reading acme\/docs\./);
  });

  test('input files are not written through a checked-out symlink to a directory outside the workspace', async () => {
    const inputs = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-inputs-'));
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-workspace-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-outside-'));
    try {
      const storedPath = path.join(inputs, 'def-1', 'abc-notes.txt');
      await fs.outputFile(storedPath, 'notes');
      await fs.outputFile(path.join(outside, 'notes.txt'), 'original');
      await fs.ensureDir(path.join(workspace, '.propr'));
      await fs.symlink(outside, path.join(workspace, AGENT_INPUTS_DIR));

      const copied = await copyAgentInputFiles(workspace, 'def-1', [{
        id: 'a1', originalName: 'notes.txt', storedPath, mimeType: 'text/plain', size: 5, tokenEstimate: 1, type: 'text',
      }], { inputRoot: inputs });

      assert.deepEqual(copied, [{ originalName: 'notes.txt', workspacePath: path.join(AGENT_INPUTS_DIR, 'notes.txt') }]);
      assert.equal(await fs.readFile(path.join(outside, 'notes.txt'), 'utf8'), 'original');
      assert.ok(!(await fs.lstat(path.join(workspace, AGENT_INPUTS_DIR))).isSymbolicLink());
      assert.equal(await fs.readFile(path.join(workspace, AGENT_INPUTS_DIR, 'notes.txt'), 'utf8'), 'notes');
    } finally {
      await fs.remove(inputs);
      await fs.remove(workspace);
      await fs.remove(outside);
    }
  });

  test('reserved directories replace symlinks anywhere on their path and anything already inside them', async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-workspace-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-outside-'));
    try {
      await fs.outputFile(path.join(outside, 'context', 'keep.txt'), 'outside');
      // `.propr` itself points outside the workspace.
      await fs.symlink(outside, path.join(workspace, '.propr'));
      const contextDir = await prepareReservedDirectory(workspace, AGENT_CONTEXT_DIR);
      assert.equal(contextDir, path.join(await fs.realpath(workspace), AGENT_CONTEXT_DIR));
      assert.ok(!(await fs.lstat(path.join(workspace, '.propr'))).isSymbolicLink());
      assert.deepEqual(await fs.readdir(contextDir), []);
      assert.equal(await fs.readFile(path.join(outside, 'context', 'keep.txt'), 'utf8'), 'outside');

      // A tracked file symlink inside a real reserved directory is removed, not followed.
      await fs.outputFile(path.join(outside, 'notes.txt'), 'original');
      await fs.ensureDir(path.join(workspace, AGENT_INPUTS_DIR));
      await fs.symlink(path.join(outside, 'notes.txt'), path.join(workspace, AGENT_INPUTS_DIR, 'notes.txt'));
      const inputsDir = await prepareReservedDirectory(workspace, AGENT_INPUTS_DIR);
      assert.deepEqual(await fs.readdir(inputsDir), []);
      assert.equal(await fs.readFile(path.join(outside, 'notes.txt'), 'utf8'), 'original');
    } finally {
      await fs.remove(workspace);
      await fs.remove(outside);
    }
  });

  test('input files outside the definition folder are skipped', async () => {
    const inputs = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-inputs-'));
    const target = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-target-'));
    try {
      const outside = path.join(inputs, 'def-2', 'secret.txt');
      await fs.outputFile(outside, 'secret');
      const warn = mock.fn();
      const copied = await copyAgentInputFiles(target, 'def-1', [{
        id: 'a1', originalName: 'secret.txt', storedPath: outside, mimeType: 'text/plain', size: 6, tokenEstimate: 1, type: 'text',
      }], { log: { warn } as never, inputRoot: inputs });
      assert.deepEqual(copied, []);
      assert.equal(warn.mock.callCount(), 1);
    } finally {
      await fs.remove(inputs);
      await fs.remove(target);
    }
  });
});


test('an item enabled after the processor chose its scope still launches under the instance restriction', async t => {
  const { extensionLaunchIntegrationFixture } = await import('./fixtures/extensionLaunchIntegration.js');
  const fixture = await extensionLaunchIntegrationFixture(); t.after(fixture.cleanup);
  // Nothing applies when the processor decides: the only item is disabled and the automation adds none.
  const { enable } = await fixture.lateEnabledAutoApply();
  const execute = async (options: AgentTaskOptions) => { await enable(); return fixture.execute(options); };
  const h = harness({ run: storedRun({ ownerId: '1', definitionSnapshot: definition({ ownerId: '1' }) }) });
  // The real predicate, with an agent whose runtime resolves library items.
  h.deps.extensionsApply = undefined;
  h.deps.resolveAgent = async () => ({ agent: { config: { type: 'claude', alias: 'claude' }, executeTask: execute } as never, alias: 'claude', model: 'opus' });
  const result = await createAgentRunProcessor(h.deps)(job);
  assert.equal(result.status, 'complete');
  // The fixture asserts the grant carries the restricted instance policy.
  assert.equal(fixture.captures(), 1);
});

test('extension automation captures instance restriction before agent.executeTask', async t => {
  const { extensionLaunchIntegrationFixture } = await import('./fixtures/extensionLaunchIntegration.js');
  const fixture = await extensionLaunchIntegrationFixture(); t.after(fixture.cleanup);
  const h = harness({ run: storedRun({ ownerId: '1', definitionSnapshot: definition({ ownerId: '1', capabilities: ['repository_read', 'propr_mcp'], extensions: fixture.extensions }) }), execute: fixture.execute, extensionsApply: async () => true });
  const { currentAgentNetworkPolicy } = await import('@propr/core');
  let grantMode: string | undefined;
  h.deps.mcpGrants = {
    request: async (_runId, phase) => {
      grantMode = currentAgentNetworkPolicy()?.mode;
      return { grantId: 'g', phase, url: 'https://mcp.example.com', token: 'test', expiresAt: NOW + 60_000, scopes: ['read'] };
    },
    revoke: async () => ({ revoked: true, grantId: 'g', calls: 0, mutatingOperations: 0 }),
  };
  const result = await createAgentRunProcessor(h.deps)(job);
  assert.equal(result.status, 'complete');
  assert.equal(grantMode, 'restricted', 'grant planning sees the same scope as launch');
  assert.equal(fixture.captures(), 1);
});

describe('report task model identity', () => {
  /** The identity the task API derives from what the producer recorded for the report task. */
  function reportTaskIdentity(h: Harness, run: StoredAgentRun) {
    const history = h.stateCalls
      .filter(call => call[0] === 'update')
      .map(call => ({ metadata: (call[3] as { historyMetadata?: unknown } | undefined)?.historyMetadata ?? {} }));
    const created = h.stateCalls.find(call => call[0] === 'create')![2] as { type: string; modelName?: string };
    const task = { task_id: 'agent-run-run-1-report', task_type: created.type, model_name: created.modelName ?? null, initial_job_data: created };
    return taskModelIdentity(task, history, [], { definition_snapshot: JSON.stringify(run.definitionSnapshot) });
  }

  test('the resolved default model, not the unset configured one, names the report task', async () => {
    const run = storedRun({ definitionSnapshot: definition({ agentAlias: null, modelName: null }) });
    const h = harness({ run });
    h.deps.resolveAgent = async () => ({ agent: { executeTask: h.executeTask } as never, alias: 'codex', model: 'gpt-6-astra' });
    await createAgentRunProcessor(h.deps)(job);

    const execution = h.stateCalls.find(call => call[0] === 'update' && call[2] === 'claude_execution')!;
    assert.deepEqual(execution[3], { reason: 'Running agent codex', historyMetadata: { model: 'gpt-6-astra', executionRouting: { model: 'gpt-6-astra', agentAlias: 'codex' } } });
    assert.deepEqual(reportTaskIdentity(h, run), { modelName: 'gpt-6-astra', agentAlias: 'codex' });
  });

  test('a resolved model replacing the configured one is the one recorded', async () => {
    const run = storedRun({ definitionSnapshot: definition({ agentAlias: 'claude', modelName: 'opus' }) });
    const h = harness({ run });
    h.deps.resolveAgent = async () => ({ agent: { executeTask: h.executeTask } as never, alias: 'codex', model: 'gpt-6-astra' });
    await createAgentRunProcessor(h.deps)(job);
    assert.deepEqual(reportTaskIdentity(h, run), { modelName: 'gpt-6-astra', agentAlias: 'codex' });
  });

  test('a report without repositories records its model too', async () => {
    const run = storedRun({ definitionSnapshot: definition({ capabilities: [], repositories: [] }) });
    const h = harness({ run });
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'complete');
    assert.equal((h.stateCalls[0][2] as { repoOwner: string }).repoOwner, '');
    assert.deepEqual(reportTaskIdentity(h, run), { modelName: 'opus', agentAlias: 'claude' });
  });

  test('a model the agent did not resolve is left unknown rather than guessed', async () => {
    const run = storedRun({ definitionSnapshot: definition({ agentAlias: 'codex', modelName: null }) });
    const h = harness({ run });
    h.deps.resolveAgent = async () => ({ agent: { executeTask: h.executeTask } as never, alias: 'codex', model: undefined });
    await createAgentRunProcessor(h.deps)(job);

    const execution = h.stateCalls.find(call => call[0] === 'update' && call[2] === 'claude_execution')!;
    assert.deepEqual(execution[3], { reason: 'Running agent codex' });
    assert.deepEqual(reportTaskIdentity(h, run), { modelName: null, agentAlias: null });
  });
});

describe('per-agent capacity', () => {
  /** A queue job that records the deferral calls BullMQ would receive. */
  function deferrableJob() {
    const calls: { delayedUntil?: number; data: Array<Record<string, unknown>> } = { data: [] };
    const deferrable = {
      ...job, data: { ...job.data }, queueName: 'issues', token: 'lock-token',
      updateData: async (data: Record<string, unknown>) => { calls.data.push(data); deferrable.data = data as never; },
      moveToDelayed: async (until: number) => { calls.delayedUntil = until; },
    };
    return { job: deferrable as unknown as Job<AgentRunJobData> & { data: AgentRunJobData }, calls };
  }

  test('a saturated agent defers the report run before its claim; the run stays queued and nothing executes', async () => {
    const { DelayedError } = await import('bullmq');
    const { AgentCapacityError } = await import('../packages/core/src/agents/agentCapacity.ts');
    const h = harness();
    const checked: Array<{ alias: string; model?: string }> = [];
    const deferrable = deferrableJob();
    await assert.rejects(createAgentRunProcessor({
      ...h.deps, checkAgentCapacity: async (_job, agent) => { checked.push(agent); throw new AgentCapacityError(['claude'], { claude: 1 }); },
    })(deferrable.job), DelayedError);
    assert.deepEqual(checked.map(({ alias, model }) => ({ alias, model })), [{ alias: 'claude', model: 'opus' }], 'the resolved direct agent is checked');
    assert.equal(h.run().state, 'queued', 'the run is not claimed');
    assert.ok(!h.transitions.some(transition => transition.to === 'running'));
    assert.equal(h.executeTask.mock.callCount(), 0);
    assert.equal(h.prepareWorkspace.mock.callCount(), 0);
    assert.equal(deferrable.calls.data.at(-1)?.agentCapacityDeferrals, 1);
    assert.ok(deferrable.calls.delayedUntil! > Date.now() - 1_000);
    // The next delivery finds capacity, claims and runs with the job's capacity context.
    const ran = await createAgentRunProcessor({ ...h.deps, checkAgentCapacity: async () => ({ pins: new Map() }) })(deferrable.job);
    assert.equal(ran.status, 'complete');
    assert.equal(h.executeTask.mock.callCount(), 1);
  });

  for (const autonomyMode of AUTOMATION_AUTONOMY_MODES) {
    for (const route of ['explicit', 'default', 'reconfigured'] as const) {
      test(`Dot refuses an automation ${autonomyMode} on the ${route} route without fallback or side effects`, async () => {
        const { AgentRegistry } = await import('@propr/core');
        const h = harness({ run: storedRun({
          autonomyMode, definitionSnapshot: definition({
            autonomyMode,
            agentAlias: route === 'explicit' ? 'dot' : route === 'reconfigured' ? 'claude' : null,
            modelName: route === 'explicit' ? 'dot-gpt-6.3-astra' : route === 'reconfigured' ? 'opus' : null,
          }),
        }) });
        const getAccess = mock.fn(h.deps.getGitHubAccess!);
        const capacity = mock.fn(async () => undefined);
        const dot = { config: { type: 'dot', alias: 'dot', defaultModel: 'dot-gpt-6.3-astra' }, executeTask: h.executeTask };
        const local = { config: { type: 'claude', alias: 'claude', defaultModel: 'opus' }, executeTask: h.executeTask };
        const stub = mock.method(AgentRegistry, 'getInstance', () => ({
          ensureInitialized: async () => {},
          getDefaultAgent: () => dot,
          getAgentByAlias: (alias: string) => alias === 'dot' || (route === 'reconfigured' && alias === 'claude') ? dot : local,
        } as unknown as ReturnType<typeof AgentRegistry.getInstance>));
        try {
          const { resolveAgent: _unused, ...deps } = h.deps; // Keep the real worker resolver.
          const outcome = await createAgentRunProcessor({ ...deps, getGitHubAccess: getAccess, checkAgentCapacity: capacity })(job);
          assert.equal(outcome.status, 'failed');
          assert.equal(h.run().failureReason, DOT_AUTOMATION_REFUSAL);
          assert.deepEqual(h.transitions.map(item => item.to), ['failed']);
          assert.deepEqual(h.stateCalls, []);
          assert.deepEqual(h.enqueuedActions, []);
          assert.equal(getAccess.mock.callCount(), 0);
          assert.equal(capacity.mock.callCount(), 0);
          assert.equal(h.prepareWorkspace.mock.callCount(), 0);
          assert.equal(h.executeTask.mock.callCount(), 0);
        } finally { stub.mock.restore(); }
      });
    }
  }

  test('a pool edited after resolver preflight is refused by real capacity routing before any receipt', async () => {
    const { AgentRegistry, SyntheticAgent, SyntheticRoutingService } = await import('@propr/core');
    const { checkAgentRunCapacity } = await import('../src/jobs/agentRuns/capacity.ts');
    const h = harness({ run: storedRun({ definitionSnapshot: definition({ agentAlias: 'pool', modelName: 'smart' }) }) });
    const policyEnv = { PROPR_AGENT_RUN_ALIAS_LIMITS: 'dot-worker=1', PROPR_AGENT_RUN_LIMIT: '2', PROPR_INSTANCE_ID: 'offline-policy-test' };
    const originalPolicyEnv = Object.fromEntries(Object.keys(policyEnv).map(key => [key, process.env[key]]));
    Object.assign(process.env, policyEnv);
    const getAccess = mock.fn(h.deps.getGitHubAccess!);
    const capacityProbe = mock.fn(async () => assert.fail('a Dot route must not check or pin any physical capacity'));
    const model = 'dot-gpt-6.3-astra';
    const dot = { config: { alias: 'dot-worker', enabled: true, type: 'dot', supportedModels: [model] }, executeTask: h.executeTask };
    const config = { id: 'pool-id', alias: 'pool', enabled: true, defaultModel: 'smart',
      models: [{ id: 'smart', enabled: true, strategy: 'round_robin' as const, members: [
        { id: 'dot-member', directAgentAlias: 'dot-worker', model, enabled: false, priority: 0 },
      ] }],
    };
    const routing = new SyntheticRoutingService({
      loadSyntheticConfigs: async () => [config],
      getDirectAgent: alias => alias === 'dot-worker'
        ? dot as ReturnType<ConstructorParameters<typeof SyntheticRoutingService>[0]['getDirectAgent']> : undefined,
      aliasCapacity: capacityProbe,
    });
    const pool = new SyntheticAgent(config, routing);
    const stub = mock.method(AgentRegistry, 'getInstance', () => ({
      ensureInitialized: async () => {},
      getAgentByAlias: (alias: string) => alias === 'pool' ? pool : undefined,
      beginRoutingSession: routing.begin.bind(routing),
    } as unknown as ReturnType<typeof AgentRegistry.getInstance>));
    try {
      const { resolveAgent: _unused, ...deps } = h.deps;
      const outcome = await createAgentRunProcessor({
        ...deps, getGitHubAccess: getAccess,
        checkAgentCapacity: (job, agent) => {
          config.models[0].members[0].enabled = true;
          return checkAgentRunCapacity(job, agent);
        },
      })(job);
      assert.equal(outcome.status, 'failed');
      assert.equal(h.run().failureReason, DOT_AUTOMATION_REFUSAL);
      assert.deepEqual(h.transitions.map(item => item.to), ['failed']);
      assert.deepEqual(h.stateCalls, []);
      assert.equal(getAccess.mock.callCount(), 0);
      assert.equal(h.prepareWorkspace.mock.callCount(), 0);
      assert.equal(capacityProbe.mock.callCount(), 0);
      assert.equal(h.executeTask.mock.callCount(), 0);
    } finally {
      for (const [key, value] of Object.entries(originalPolicyEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      stub.mock.restore();
    }
  });

  test('transient resolution is retried after claim and successful preflight is not resolved twice', async () => {
    for (const initiallyUnavailable of [false, true]) {
      const h = harness();
      const resolve = h.deps.resolveAgent!;
      let calls = 0;
      h.deps.resolveAgent = async (definition, log) => {
        if (++calls === 1 && initiallyUnavailable) throw new Error('Configuration temporarily unavailable');
        return resolve(definition, log);
      };
      assert.equal((await createAgentRunProcessor(h.deps)(job)).status, 'complete');
      assert.equal(calls, initiallyUnavailable ? 2 : 1);
    }
  });

  test('an unresolvable agent is not deferred: the post-claim path fails the run as before', async () => {
    const h = harness();
    let checks = 0;
    const result = await createAgentRunProcessor({
      ...h.deps, resolveAgent: async () => { throw new Error('Agent not found: claude'); }, checkAgentCapacity: async () => { checks++; return undefined; },
    })(job);
    assert.equal(checks, 0);
    assert.equal(result.status, 'failed');
    assert.equal(h.run().state, 'failed');
  });
});

describe('report novelty', () => {
  const reportWith = (summary: string) => async () => ({ success: true, logs: '', modifiedFiles: [], modelUsed: 'opus', executionTimeMs: 10, summary });
  const BODY = '## Summary\nTwo dependencies are outdated: lodash and react, both in acme/web.';

  test('the report is stored with its normalised hash and novelty, then the streak is checked', async () => {
    const h = harness({ execute: reportWith(`${BODY}\nChecked 2026-11-11.`) });
    h.listLatestReports.mock.mockImplementation(async () => [{ runId: 'run-0', reportedAt: NOW - 1000, report: 'Something else entirely, said at length.' }]);
    await createAgentRunProcessor(h.deps)(job);
    const reported = h.transitions.find(t => t.to === 'report_ready');
    assert.equal(reported?.patch.reportNovelty, 'new');
    assert.equal(reported?.patch.reportHash, hashAgentReport(`${BODY}\nChecked 2026-11-12.`));
    assert.equal(h.run().state, 'completed', 'the state machine is unchanged');
    assert.deepEqual(h.evaluated.map(run => [run.state, run.reportNovelty]), [['completed', 'new']]);
  });

  test('the same report as the previous run, apart from its date and run id, is unchanged', async () => {
    const h = harness({ execute: reportWith(`${BODY}\nRun run-1 on 2026-11-11.`) });
    h.listLatestReports.mock.mockImplementation(async () => [{ runId: 'run-0', reportedAt: NOW - 1000, report: `${BODY}\n\nRun run-0 on 2026-11-10.` }]);
    await createAgentRunProcessor(h.deps)(job);
    assert.equal(h.run().reportNovelty, 'unchanged');
    assert.equal(h.run().state, 'completed');
  });

  test('the comparison uses the report stored last, not the prompt history (F8)', async () => {
    // The prompt history holds an older report A; the report stored last, by a run whose
    // acting step then failed or one created after this run, already said B.
    const h = harness({ execute: reportWith(`${BODY}\nRun run-1.`) });
    h.listPreviousReports.mock.mockImplementation(async () => [{ runId: 'run-0', reportedAt: NOW - 2000, report: 'Report A, about something else entirely.' }]);
    h.listLatestReports.mock.mockImplementation(async () => [{ runId: 'run-2', reportedAt: NOW - 1000, report: `${BODY}\nRun run-2.` }]);
    await createAgentRunProcessor(h.deps)(job);
    assert.equal(h.run().reportNovelty, 'unchanged');
  });

  test('run ids quoted from earlier reports count as volatile; other ids, such as an incident, do not', async () => {
    const INCIDENT_A = '3d934921-c7ae-4cb4-add8-b82d109ed330';
    const INCIDENT_B = '1f731cb6-c2ad-4aa4-b8c4-ad5fcbf92f1c';
    const incident = (id: string, since: string) => `Unresolved incident ${id} requires investigation and escalation to the owner. Compared with run ${since}.`;
    const earlier = [
      { runId: 'run-0', reportedAt: NOW - 1000, report: incident(INCIDENT_A, 'run-00') },
      { runId: 'run-00', reportedAt: NOW - 2000, report: incident(INCIDENT_A, 'run-000') },
    ];
    // Each report quotes the run before it; the previous report's predecessor is still known.
    const listEarlier = async (_definitionId: string, { limit }: { limit: number }) => earlier.slice(0, limit);
    const same = harness({ execute: reportWith(incident(INCIDENT_A, 'run-0')) });
    same.listPreviousReports.mock.mockImplementation(listEarlier);
    same.listLatestReports.mock.mockImplementation(listEarlier);
    await createAgentRunProcessor(same.deps)(job);
    assert.equal(same.run().reportNovelty, 'unchanged');

    const otherIncident = harness({ execute: reportWith(incident(INCIDENT_B, 'run-0')) });
    otherIncident.listPreviousReports.mock.mockImplementation(listEarlier);
    otherIncident.listLatestReports.mock.mockImplementation(listEarlier);
    await createAgentRunProcessor(otherIncident.deps)(job);
    assert.equal(otherIncident.run().reportNovelty, 'new');
  });

  test('a report another run stored between comparing and storing is compared with again (F11)', async () => {
    const h = harness({ execute: reportWith(`${BODY}\nRun run-1.`) });
    h.listLatestReports.mock.mockImplementation(async () => [{ runId: 'run-0', reportedAt: NOW - 1000, report: 'Something else entirely, said at length.' }]);
    const stores: Array<string | null> = [];
    const storeReport = h.deps.storeReport!;
    h.deps.storeReport = async (run, input) => {
      stores.push(input.previousRunId);
      if (stores.length > 1) return storeReport(run, input);
      // run-2 stored the same report while this one was being compared.
      h.listLatestReports.mock.mockImplementation(async () => [{ runId: 'run-2', reportedAt: NOW, report: `${BODY}\nRun run-2.` }]);
      return { outcome: 'previous_changed' };
    };
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'complete');
    assert.deepEqual(stores, ['run-0', 'run-2']);
    assert.equal(h.run().reportNovelty, 'unchanged');
    assert.deepEqual(h.evaluated.map(run => run.reportNovelty), ['unchanged']);
  });

  test('a run that left running while its report was compared discards the report (F11)', async () => {
    const h = harness();
    h.deps.storeReport = async () => {
      await h.deps.transitionRun!('run-1', ['running'], 'cancelled');
      return { outcome: 'not_running' };
    };
    const result = await createAgentRunProcessor(h.deps)(job);
    assert.equal(result.status, 'cancelled');
    assert.equal(h.run().state, 'cancelled');
    assert.equal(h.run().report, null, 'nothing was stored');
    assert.equal(h.transitions.some(t => t.to === 'report_ready'), false);
    assert.deepEqual(h.evaluated, []);
  });

  test('a report below the minimum length is empty', async () => {
    const h = harness({ execute: reportWith('Nothing new.') });
    await createAgentRunProcessor(h.deps)(job);
    assert.equal(h.run().reportNovelty, 'empty');
    assert.equal(h.run().state, 'completed');
  });

  test('without a previous report the report is new; an unreadable previous report leaves the flags null', async () => {
    const first = harness({ execute: reportWith(BODY) });
    first.listLatestReports.mock.mockImplementation(async () => []);
    await createAgentRunProcessor(first.deps)(job);
    assert.equal(first.run().reportNovelty, 'new');

    const unreadable = harness({ execute: reportWith(BODY), run: storedRun({ definitionSnapshot: definition({ includePreviousReports: false }) }) });
    unreadable.listLatestReports.mock.mockImplementation(async () => { throw new Error('database unavailable'); });
    const result = await createAgentRunProcessor(unreadable.deps)(job);
    assert.equal(result.status, 'complete');
    assert.equal(unreadable.run().state, 'completed');
    assert.equal(unreadable.run().reportNovelty, undefined);
    assert.equal(unreadable.run().reportHash, undefined);
  });
});
