import assert from 'node:assert/strict';
import { after, afterEach, describe, test } from 'node:test';
import knex, { type Knex } from 'knex';
import { DOT_AUTOMATION_REFUSAL, type SyntheticAgentConfig } from '@propr/shared';
import {
  SyntheticPoolExhaustedError,
  SyntheticRoutingService,
  type SyntheticUsageSnapshotProvider,
} from '../src/services/syntheticRoutingService.js';
import type {
  Agent,
  AgentConfig,
  AgentExecutionResult,
  AgentTaskOptions,
  AnalysisResult,
  AnalyzeOptions,
} from '../src/agents/types.js';
import { db as globalDatabase } from '../src/db/connection.js';
import { ExecutionAbortedError } from '../src/claude/docker/dockerExecutionOwnership.js';
import { isNonRetryableSyntheticFailure } from '../src/services/syntheticRoutingTypes.js';
import { physicalUsageLimit } from '../src/services/syntheticUsageLimit.js';
import { up as createSyntheticRoutingCursors } from '../src/db/migrations/20260830000000_create_synthetic_routing_cursors.js';

import { AliasSpecificAgentTankSnapshotProvider } from '../src/services/syntheticUsageSnapshotProvider.js';
import { evaluateProviderCapacity } from '../src/services/agents/agentRunCostGate.js';
import { parseAgentTankStatus, type AgentStatusResponse } from '../src/services/agentTankTypes.js';

const MEMBER_A = '11111111-1111-4111-8111-111111111111';
const MEMBER_B = '22222222-2222-4222-8222-222222222222';

class FakeAgent implements Agent {
  readonly goalCapable = false;
  analyzeCalls: AnalyzeOptions[] = [];
  taskCalls: AgentTaskOptions[] = [];
  analysisResults: Array<AnalysisResult | Error> = [];
  taskResults: Array<AgentExecutionResult | Error> = [];

  constructor(readonly config: AgentConfig) {}

  async analyze(_prompt: string, options: AnalyzeOptions = {}): Promise<AnalysisResult> {
    this.analyzeCalls.push(options);
    const next = this.analysisResults.shift();
    if (next instanceof Error) throw next;
    return next ?? { response: this.config.alias, modelUsed: options.model || '', executionTimeMs: 1, success: true };
  }

  async executeTask(options: AgentTaskOptions): Promise<AgentExecutionResult> {
    this.taskCalls.push(options);
    await options.onContainerId?.(`${this.config.alias}-container-${this.taskCalls.length}`, `${this.config.alias}-run-${this.taskCalls.length}`);
    const next = this.taskResults.shift();
    if (next instanceof Error) throw next;
    return next ?? { success: true, logs: '', modifiedFiles: [], modelUsed: options.model || '', executionTimeMs: 1 };
  }

  async healthCheck(): Promise<boolean> { return true; }
}

function direct(alias: string, model: string): FakeAgent {
  return new FakeAgent({
    id: alias, alias, type: model.startsWith('gpt') ? 'codex' : 'claude', enabled: true,
    dockerImage: 'test', configPath: 'test', supportedModels: [model], defaultModel: model,
  });
}

function config(options: {
  strategy?: 'round_robin' | 'usage_based';
  priorityA?: number;
  priorityB?: number;
  usageA?: { sessionMaxPercent?: number; weeklyMaxPercent?: number };
  usageB?: { sessionMaxPercent?: number; weeklyMaxPercent?: number };
} = {}): SyntheticAgentConfig {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', alias: 'pool', enabled: true, defaultModel: 'smart',
    models: [{
      id: 'smart', enabled: true, strategy: options.strategy ?? 'round_robin',
      members: [
        { id: MEMBER_A, directAgentAlias: 'large', model: 'claude-opus-4-6', enabled: true, priority: options.priorityA ?? 100, usageLimits: options.usageA },
        { id: MEMBER_B, directAgentAlias: 'small', model: 'gpt-5-mini', enabled: true, priority: options.priorityB ?? 0, usageLimits: options.usageB },
      ],
    }],
  };
}

let databases: Knex[] = [];

async function database(): Promise<Knex> {
  const value = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await createSyntheticRoutingCursors(value);
  await value.schema.createTable('tasks', table => table.string('task_id').primary());
  await value.schema.createTable('task_history', table => {
    table.increments('history_id').primary();
    table.string('task_id').notNullable();
    table.string('state').notNullable();
    table.timestamp('timestamp');
    table.text('reason');
    table.json('metadata');
  });
  databases.push(value);
  return value;
}

function service(
  database: Knex,
  synthetic: SyntheticAgentConfig,
  agents: FakeAgent[],
  usageSnapshotProvider?: SyntheticUsageSnapshotProvider,
): SyntheticRoutingService {
  const byAlias = new Map(agents.map(agent => [agent.config.alias, agent]));
  return new SyntheticRoutingService({
    database,
    loadSyntheticConfigs: async () => [synthetic],
    getDirectAgent: alias => byAlias.get(alias),
    usageSnapshotProvider: usageSnapshotProvider ?? { getSnapshot: async () => null },
  });
}

afterEach(async () => {
  await Promise.all(databases.map(value => value.destroy()));
  databases = [];
});

after(async () => {
  await globalDatabase.destroy();
});

describe('synthetic failure classification', () => {
  test('ordinary logs are not failure evidence', () => {
    const benignLogs = [
      'PASS task was cancelled: persists the final state',
      'PASS operation aborted by user: removes the temporary directory',
      'PASS security policy: rejects the prohibited input',
      'PASS invalid configuration: renders the form error',
      'PASS prompt is too long: displays the context warning',
      'PASS context token limit: formats the help message',
      'PASS nested agent execution refused: records the guard',
    ];
    for (const logs of benignLogs) {
      assert.equal(isNonRetryableSyntheticFailure({ error: 'Provider usage quota exceeded', logs }), false, logs);
      assert.equal(isNonRetryableSyntheticFailure({ message: 'Provider connection failed', logs }), false, logs);
      assert.equal(isNonRetryableSyntheticFailure({ logs }), false, logs);
    }
    assert.equal(isNonRetryableSyntheticFailure({ toString: () => benignLogs[0] }), false, 'arbitrary object stringification is not an error report');
  });

  test('analysis adapter wrappers do not make quoted, contradictory or terminated failures quota evidence', () => {
    const line = 'Analysis failed: Error: Usage limit reached';
    for (const failure of [
      { error: 'Analysis failed: the provider mentioned Usage limit reached' },
      { error: 'Analysis failed: Analysis failed: Usage limit reached' },
      { error: 'Analysis failed: Error: Usage limit reached: authentication failed' },
      { error: 'Analysis failed: Error: Usage limit reached\nProvider logs follow' },
      { error: line, terminationReason: 'user_cancelled' },
      { error: line, status: 403 },
      { error: 'Provider request failed', logs: line },
    ]) assert.equal(physicalUsageLimit(failure, 'codex'), undefined, JSON.stringify(failure));
  });

  test('explicit terminal names, codes, reasons and error text still stop failover', () => {
    const terminal: unknown[] = [
      new ExecutionAbortedError(),
      { name: 'IndexingCancelledError' }, { errorName: 'AgentAdmissionNestingError' },
      { name: 'SecurityException' }, { errorName: 'ContextTokenLimitError' },
      { name: 'AgentCapacityError' }, { errorName: 'AgentCapacityWaitTimeoutError' },
      { code: 'SECURITY_POLICY_VIOLATION' }, { errorCode: 'INVALID_CONFIGURATION' }, { errorCode: 'PROMPT_TOO_LARGE' },
      { terminationReason: 'USER_CANCELLED' }, { terminationReason: 'user_canceled' },
      { message: 'Operation cancelled by operator' }, { error: 'Task was aborted' },
      { error: 'Invalid configuration' }, { message: 'Security policy refused the requested operation' },
      { error: 'Prompt is too long' }, { error: 'Context token limit exceeded' },
      { message: 'Waiting for agent capacity' }, 'Execution aborted by user request',
    ];
    for (const failure of terminal) {
      assert.equal(isNonRetryableSyntheticFailure(failure), true, JSON.stringify(failure));
    }
    for (const failure of [
      { name: 'AbortError', message: 'Connection closed' },
      { code: 'ABORT_ERR', message: 'Provider timeout' },
      { errorCode: 'ERR_CANCELED', error: 'Upstream stream interrupted' },
      { error: 'Provider quota exceeded' }, undefined,
    ]) assert.equal(isNonRetryableSyntheticFailure(failure), false, JSON.stringify(failure));
  });
});

describe('SyntheticRoutingService', () => {
  test('policy rechecks live pool membership both before the first selection and on fallback', async () => {
    const db = await database();
    const pool = config();
    const large = direct('large', 'claude-opus-4-6');
    const small = direct('small', 'gpt-5-mini');
    const dotModel = 'dot-gpt-6.3-astra';
    const dot = new FakeAgent({ ...direct('dot-worker', dotModel).config, type: 'dot' });
    const router = service(db, pool, [large, small, dot]);
    const addDot = () => pool.models[0].members.push({
      id: '33333333-3333-4333-8333-333333333333', directAgentAlias: 'dot-worker', model: dotModel, enabled: true, priority: 0,
    });

    await router.assertDotInvocationSupported('pool', 'smart', 'automation');
    const restricted = () => router.begin({ requestedAgentAlias: 'pool', requestedModel: 'smart', rejectDotFor: 'automation' });
    addDot();
    await assert.rejects(restricted().assertSubscriptionUsageAvailable(), { message: DOT_AUTOMATION_REFUSAL });
    await assert.rejects(restricted().select(), { message: DOT_AUTOMATION_REFUSAL });
    await assert.rejects(router.assertDotInvocationSupported('pool', 'smart', 'automation'), { message: DOT_AUTOMATION_REFUSAL });
    assert.equal((await db('synthetic_routing_cursors')).length, 0, 'no selection or charge for a live mixed pool');
    pool.models[0].members.pop();
    const firstAttempt = large.executeTask.bind(large);
    large.executeTask = async options => {
      addDot();
      large.taskResults.push(new Error('mock provider failure after pool edit'));
      return firstAttempt(options);
    };
    await assert.rejects(restricted().executeTask({
      prompt: 'offline fixture', taskId: 'policy-run', worktreePath: '/tmp/mock', githubToken: '',
      issueRef: { repoOwner: 'test', repoName: 'repo', number: 1 },
    }), { message: DOT_AUTOMATION_REFUSAL });
    assert.equal(large.taskCalls.length, 1);
    assert.equal(small.taskCalls.length, 0, 'do not silently send the request to another provider');
    assert.equal(dot.taskCalls.length, 0);
  });

  test('subscription preflight waits for transient telemetry without choosing a member or spending', async () => {
    const db = await database();
    const pool = config({ usageA: { sessionMaxPercent: 80 }, usageB: { weeklyMaxPercent: 80 } });
    const large = direct('large', 'claude-opus-4-6');
    const small = direct('small', 'gpt-5-mini');
    let fresh = false;
    const provider: SyntheticUsageSnapshotProvider = {
      getSnapshot: async () => null,
      getReading: async alias => fresh
        ? { state: 'fresh', snapshot: { directAgentAlias: alias, capturedAt: new Date(), sessionPercent: 40, weeklyPercent: 50 } }
        : { state: 'stale', snapshot: null },
    };
    const route = () => service(db, pool, [large, small], provider).begin({ requestedAgentAlias: 'pool' });
    await assert.rejects(route().assertSubscriptionUsageAvailable(), { name: 'SubscriptionUsageWaitError' });
    assert.equal((await db('synthetic_routing_cursors')).length, 0);
    assert.deepEqual(large.taskCalls, []);
    fresh = true;
    const session = route();
    await session.assertSubscriptionUsageAvailable();
    assert.equal((await db('synthetic_routing_cursors')).length, 0);
    assert.equal((await session.select()).physicalAgentAlias, 'large');
    assert.equal((await db('synthetic_routing_cursors')).length, 1);
  });

  test('preflight defers a missing required window, but not a measured cap refusal or eligible fallback', async () => {
    const db = await database();
    const pool = config({ usageA: { sessionMaxPercent: 80, weeklyMaxPercent: 80 } });
    const large = direct('large', 'claude-opus-4-6');
    const small = direct('small', 'gpt-5-mini');
    let weeklyPercent: number | undefined = 30;
    let sessionPercent: number | undefined;
    const provider: SyntheticUsageSnapshotProvider = {
      getSnapshot: async alias => ({ directAgentAlias: alias, capturedAt: new Date(), sessionPercent, weeklyPercent }),
    };
    const route = () => service(db, pool, [large, small], provider).begin({ requestedAgentAlias: 'pool' });
    await route().assertSubscriptionUsageAvailable();
    assert.equal((await route().select()).physicalAgentAlias, 'small');
    pool.models[0].members[1].enabled = false;
    await assert.rejects(route().assertSubscriptionUsageAvailable(), { name: 'SubscriptionUsageWaitError' });
    weeklyPercent = 80;
    await route().assertSubscriptionUsageAvailable();
    await assert.rejects(route().select(), /weekly usage cap reached/);
    sessionPercent = 12;
    weeklyPercent = undefined;
    await assert.rejects(route().assertSubscriptionUsageAvailable(), { name: 'SubscriptionUsageWaitError' });
    weeklyPercent = 60;
    await route().assertSubscriptionUsageAvailable();
    assert.equal((await route().select()).physicalAgentAlias, 'large');
  });

  test('a valid uncapped fallback proceeds; wrong-account data never authorizes or masquerades as a transient wait', async () => {
    const db = await database();
    const large = direct('large', 'claude-opus-4-6');
    const small = direct('small', 'gpt-5-mini');
    const pool = config({ usageA: { sessionMaxPercent: 80 } });
    const route = () => service(db, pool, [large, small], {
      getSnapshot: async () => ({ directAgentAlias: 'some-other-account', capturedAt: new Date(), sessionPercent: 5 }),
    }).begin({ requestedAgentAlias: 'pool' });
    await route().assertSubscriptionUsageAvailable();
    assert.equal((await route().select()).physicalAgentAlias, 'small');
    pool.models[0].members[1].enabled = false;
    await route().assertSubscriptionUsageAvailable();
    await assert.rejects(route().select(), /usage data belongs to another account/);
  });

  test('real account windows drive pool caps and the unattended cost gate', async () => {
    const db = await database();
    const now = new Date('2026-12-10T12:00:00Z');
    const codex = direct('codex-primary', 'gpt-5-mini');
    const captured = { name: codex.config.alias, lastUpdated: now.toISOString() };
    let status: AgentStatusResponse = { ...captured, usage: { fiveHour: { percentUsed: 5, resetsInSeconds: 3600 }, weekly: { percentUsed: 10 } } };
    const provider = new AliasSpecificAgentTankSnapshotProvider(() => now, 300_000, async () => status, async () => ({ enabled: true }));
    async function select(limits: { sessionMaxPercent?: number; weeklyMaxPercent?: number }) {
      const pool = config();
      pool.models[0].members = [{ ...pool.models[0].members[1], directAgentAlias: codex.config.alias, usageLimits: limits }];
      return service(db, pool, [codex], provider).begin({ requestedAgentAlias: 'pool' }).select();
    }
    for (const limits of [{ sessionMaxPercent: 80 }, { weeklyMaxPercent: 80 }, { sessionMaxPercent: 80, weeklyMaxPercent: 80 }]) {
      assert.equal((await select(limits)).physicalAgent, codex);
    }
    await assert.rejects(select({ sessionMaxPercent: 5 }), /session usage cap reached/);
    await assert.rejects(select({ weeklyMaxPercent: 10 }), /weekly usage cap reached/);
    const capacity = await evaluateProviderCapacity(codex.config.alias, 5, {
      now: () => now.getTime(), snapshotProvider: provider, loadAgents: async () => [codex.config],
    });
    assert.deepEqual(capacity, { status: 'near_limit', provider: 'codex', sessionPercent: 5, weeklyPercent: 10, resetsInMs: 3600_000 });

    status = { ...captured, usage: { session: { percent: 0, resetsInSeconds: 90 }, weeklyAll: { percent: 12 } } };
    assert.deepEqual(await provider.getSnapshot(codex.config.alias), {
      directAgentAlias: codex.config.alias, capturedAt: now, sessionPercent: 0, weeklyPercent: 12, sessionResetsAt: new Date(+now + 90_000),
    });

    status = parseAgentTankStatus({ id: codex.config.alias, provider: 'codex', last_updated: now.toISOString(), windows: [
      { type: 'five_hour', model: 'gpt-only', used_percent: 100 },
      { type: 'five_hour', model: null, used_percent: 0, resets_at: '2026-12-10T13:00:00Z' },
      { type: 'weekly', model: null, remaining_percent: 90 },
    ] })!;
    assert.equal((await select({ sessionMaxPercent: 1, weeklyMaxPercent: 11 })).physicalAgent, codex);
    assert.equal((await provider.getSnapshot(codex.config.alias))?.sessionResetsAt?.getTime(), +now + 3600_000);
    status = { ...captured, usage: { weekly: { percentUsed: 80, resetsInSeconds: 86400 } } };
    assert.equal((await provider.getSnapshot(codex.config.alias))?.weeklyResetsAt?.getTime(), +now + 86_400_000);
    status = parseAgentTankStatus({ id: codex.config.alias, provider: 'codex', last_updated: now.toISOString(), windows: [
      { type: 'five_hour', model: 'gpt-only', used_percent: 100 },
    ] })!;
    await assert.rejects(select({ sessionMaxPercent: 80 }), /session usage is unavailable/);
    status = { ...captured, usage: { weekly: { percentUsed: 0 }, fiveHour: { percentUsed: -1 } } };
    assert.equal((await select({ weeklyMaxPercent: 1 })).physicalAgent, codex);
    await assert.rejects(select({ sessionMaxPercent: 80 }), /session usage is unavailable/);
    for (const override of [{ name: 'other' }, { lastUpdated: new Date(+now - 300_001).toISOString() }, { isRefreshing: true }, { error: 'failed' }]) {
      status = { ...captured, usage: { fiveHour: { percentUsed: 0 } }, ...override };
      await assert.rejects(select({ sessionMaxPercent: 1 }), /fresh alias-specific usage data unavailable/);
    }
  });

  test('legacy Codex percentLeft supplies validated usage and same-window resets to both gates', async () => {
    const db = await database();
    const now = new Date('2026-12-10T12:00:00Z');
    const codex = direct('small', 'gpt-5-mini');
    const pool = config({ usageB: { sessionMaxPercent: 23 } });
    const fiveHour: Record<string, unknown> = { percentLeft: 78, resetsInSeconds: 120 };
    const status = { name: 'small', lastUpdated: now.toISOString(), usage: { fiveHour, weekly: { percentLeft: 90 } } };
    const provider = new AliasSpecificAgentTankSnapshotProvider(() => now, 300_000, async () => status, async () => ({ enabled: true }));
    const route = () => service(db, pool, [codex], provider).begin({ requestedAgentAlias: 'pool' }).select();
    assert.equal((await route()).physicalAgent, codex);
    assert.deepEqual(await evaluateProviderCapacity('small', 22, {
      now: () => now.getTime(), snapshotProvider: provider, loadAgents: async () => [codex.config],
    }), { status: 'near_limit', provider: 'codex', sessionPercent: 22, weeklyPercent: 10, resetsInMs: 120_000 });
    for (const invalid of [-1, 101, NaN, Infinity, '78', null]) {
      fiveHour.percentLeft = invalid;
      await assert.rejects(route(), /session usage is unavailable/);
    }
    fiveHour.percentLeft = 0;
    await assert.rejects(route(), /session usage cap reached/);
    fiveHour.percentLeft = 100;
    assert.equal((await provider.getSnapshot('small'))?.sessionPercent, 0);
    fiveHour.percentUsed = 87;
    await assert.rejects(route(), /session usage cap reached/);
  });

  test('retained Antigravity member routes use base-model eligibility and context capacity', async () => {
    const db = await database();
    const base = 'antigravity-gemini-4-carbon';
    const legacy = `${base}-high`;
    const agy = direct('large', base);
    agy.config.type = 'antigravity';
    const pool = config();
    pool.models[0].members = [{ id: MEMBER_A, directAgentAlias: 'large', model: legacy, enabled: true, priority: 100 }];
    const router = service(db, pool, [agy]);
    const session = router.begin({ requestedAgentAlias: 'pool', requestedModel: 'smart', requiredTokens: 300000 });
    const selected = await session.select();
    assert.equal(selected.physicalAgent, agy);
    await session.analyze('test');
    assert.equal(agy.analyzeCalls[0].model, legacy);
  });

  test('passes direct-agent requests through unchanged', async () => {
    const db = await database();
    const large = direct('large', 'claude-opus-4-6');
    const router = service(db, config(), [large]);
    const session = router.begin({ requestedAgentAlias: 'large', requestedModel: 'claude-opus-4-6' });
    const selection = await session.select();
    assert.equal(selection.synthetic, false);
    assert.equal(selection.physicalAgent, large);
    const result = await session.analyze('hello');
    assert.equal(result.response, 'large');
    assert.equal(large.analyzeCalls[0].metadata?.syntheticRouting, undefined);
  });

  test('uses only the highest eligible priority and falls back when it is context-ineligible', async () => {
    const db = await database();
    const large = direct('large', 'claude-opus-4-6');
    const small = direct('small', 'gpt-5-mini');
    const router = service(db, config(), [large, small]);

    const preferred = await router.begin({ requestedAgentAlias: 'pool', requestedModel: 'smart', requiredTokens: 100_000 }).select();
    assert.equal(preferred.memberId, MEMBER_A);

    const fallbackConfig = config({ priorityA: 0, priorityB: 100 });
    const fallbackRouter = service(db, fallbackConfig, [large, small]);
    const fallback = await fallbackRouter.begin({ requestedAgentAlias: 'pool', requestedModel: 'smart', requiredTokens: 300_000 }).select();
    assert.equal(fallback.memberId, MEMBER_A);
    assert.match(fallback.diagnostics.find(item => item.memberId === MEMBER_B)?.reason || '', /context window/);
  });

  test('round robin cursor persists across service instances', async () => {
    const db = await database();
    const agents = [direct('large', 'claude-opus-4-6'), direct('small', 'gpt-5-mini')];
    const pool = config({ priorityB: 100 });

    const first = await service(db, pool, agents).begin({ requestedAgentAlias: 'pool', requestedModel: 'smart' }).select();
    const second = await service(db, pool, agents).begin({ requestedAgentAlias: 'pool', requestedModel: 'smart' }).select();
    const third = await service(db, pool, agents).begin({ requestedAgentAlias: 'pool', requestedModel: 'smart' }).select();

    assert.deepEqual([first.memberId, second.memberId, third.memberId], [MEMBER_A, MEMBER_B, MEMBER_A]);
  });

  test('usage based selection rejects unknown capped aliases and picks greatest normalized headroom', async () => {
    const db = await database();
    const agents = [direct('large', 'claude-opus-4-6'), direct('small', 'gpt-5-mini')];
    const pool = config({ strategy: 'usage_based', priorityB: 100, usageA: { weeklyMaxPercent: 80 }, usageB: { weeklyMaxPercent: 80 } });
    const usage: SyntheticUsageSnapshotProvider = {
      getSnapshot: async alias => alias === 'large'
        ? { directAgentAlias: alias, capturedAt: new Date(), weeklyPercent: 70 }
        : { directAgentAlias: alias, capturedAt: new Date(), weeklyPercent: 20 },
    };
    const chosen = await service(db, pool, agents, usage).begin({ requestedAgentAlias: 'pool', requestedModel: 'smart' }).select();
    assert.equal(chosen.memberId, MEMBER_B);

    const unknown = service(db, pool, agents, { getSnapshot: async () => null });
    await assert.rejects(
      () => unknown.begin({ requestedAgentAlias: 'pool', requestedModel: 'smart' }).select(),
      (error: unknown) => error instanceof SyntheticPoolExhaustedError && /alias-specific usage data unavailable/.test(error.message),
    );
  });

  test('failed analysis member is attempted once and routing metadata is attached to each attempt', async () => {
    const db = await database();
    const large = direct('large', 'claude-opus-4-6');
    const small = direct('small', 'gpt-5-mini');
    large.analysisResults.push({ response: '', modelUsed: 'claude-opus-4-6', executionTimeMs: 1, success: false, error: 'provider unavailable' });
    const router = service(db, config({ priorityB: 100 }), [large, small]);

    const session = router.begin({ requestedAgentAlias: 'pool', requestedModel: 'smart' });
    const result = await session.analyze('hello');
    assert.equal(result.response, 'small');
    assert.equal(large.analyzeCalls.length, 1);
    assert.equal(small.analyzeCalls.length, 1);
    const firstMetadata = large.analyzeCalls[0].metadata?.syntheticRouting as Record<string, unknown>;
    const secondMetadata = small.analyzeCalls[0].metadata?.syntheticRouting as Record<string, unknown>;
    assert.equal(firstMetadata.virtualAgentAlias, 'pool');
    assert.equal(firstMetadata.attemptNumber, 1);
    assert.equal(secondMetadata.attemptNumber, 2);
    assert.equal(firstMetadata.callId, secondMetadata.callId);
    assert.deepEqual(session.routingMetadata, secondMetadata);
  });

  test('routed PR review analysis keeps routing metadata out of task lifecycle history', async () => {
    const db = await database();
    await db('tasks').insert({ task_id: 'review-task' });
    const large = direct('large', 'claude-opus-4-6');
    const small = direct('small', 'gpt-5-mini');

    const result = await service(db, config({ priorityB: 100 }), [large, small])
      .begin({ requestedAgentAlias: 'pool', requestedModel: 'smart' })
      .analyze('review this pull request', {
        taskId: 'review-task',
        prNumber: 1995,
        executionType: 'pr-review',
      });

    assert.equal(result.success, true);
    assert.equal(large.analyzeCalls[0].executionType, 'pr-review');
    assert.equal(
      (large.analyzeCalls[0].metadata?.syntheticRouting as Record<string, unknown>).physicalAgentAlias,
      'large',
    );
    assert.deepEqual(await db('task_history').where({ task_id: 'review-task' }), []);
  });

  test('applies call-scoped physical eligibility to initial selection and every retry', async () => {
    const db = await database();
    const large = direct('large', 'claude-opus-4-6');
    const small = direct('small', 'gpt-5-mini');
    large.analysisResults.push({ response: '', modelUsed: 'claude-opus-4-6', executionTimeMs: 1, success: false, error: 'provider unavailable' });
    const router = service(db, config({ priorityB: 100 }), [large, small]);
    const session = router.begin({
      requestedAgentAlias: 'pool',
      requestedModel: 'smart',
      physicalAgentEligibility: agent => agent.config.alias === 'large',
    });

    const first = await session.select();
    assert.equal(first.physicalAgentAlias, 'large');
    await assert.rejects(
      () => session.analyze('hello'),
      (error: unknown) => error instanceof SyntheticPoolExhaustedError
        && /physical agent is ineligible for this routing session/.test(error.message),
    );
    assert.equal(large.analyzeCalls.length, 1);
    assert.equal(small.analyzeCalls.length, 0);
  });

  test('explicit cancellation is not retried', async () => {
    const db = await database();
    const large = direct('large', 'claude-opus-4-6');
    const small = direct('small', 'gpt-5-mini');
    large.analysisResults.push({ response: '', modelUsed: 'claude-opus-4-6', executionTimeMs: 1, success: false, error: 'Execution aborted by user request' });
    const result = await service(db, config({ priorityB: 100 }), [large, small])
      .begin({ requestedAgentAlias: 'pool', requestedModel: 'smart' }).analyze('hello');
    assert.equal(result.success, false);
    assert.equal(small.analyzeCalls.length, 0);
  });

  test('transport abort fails over to the next eligible member', async () => {
    const db = await database();
    const large = direct('large', 'claude-opus-4-6');
    const small = direct('small', 'gpt-5-mini');
    large.analysisResults.push({ response: '', modelUsed: 'claude-opus-4-6', executionTimeMs: 1, success: false, error: 'upstream stream aborted; connection canceled while reading response' });

    const result = await service(db, config({ priorityB: 100 }), [large, small])
      .begin({ requestedAgentAlias: 'pool', requestedModel: 'smart' }).analyze('hello');

    assert.equal(result.success, true);
    assert.equal(result.response, 'small');
    assert.equal(large.analyzeCalls.length, 1);
    assert.equal(small.analyzeCalls.length, 1);
  });

  test('thrown transport AbortError fails over to the next eligible member', async () => {
    const db = await database();
    const large = direct('large', 'claude-opus-4-6');
    const small = direct('small', 'gpt-5-mini');
    const transportAbort = new Error('socket closed while reading response');
    transportAbort.name = 'AbortError';
    large.analysisResults.push(transportAbort);

    const session = service(db, config({ priorityB: 100 }), [large, small])
      .begin({ requestedAgentAlias: 'pool', requestedModel: 'smart' });
    await session.select();
    assert.deepEqual(session.successfulModels, [], 'initial selection is not an author');
    const result = await session.analyze('hello');

    assert.equal(result.success, true);
    assert.equal(result.response, 'small');
    assert.deepEqual(session.successfulModels, ['small:gpt-5-mini']);
    assert.equal(large.analyzeCalls.length, 1);
    assert.equal(small.analyzeCalls.length, 1);
  });

  test('explicit task cancellation error is not retried when error text is absent', async () => {
    const db = await database();
    const large = direct('large', 'claude-opus-4-6');
    const small = direct('small', 'gpt-5-mini');
    const taskCancellation = new Error();
    taskCancellation.name = 'ExecutionAbortedError';
    large.taskResults.push(taskCancellation);

    await assert.rejects(
      () => service(db, config({ priorityB: 100 }), [large, small])
        .begin({ requestedAgentAlias: 'pool', requestedModel: 'smart' })
        .executeTask({
          worktreePath: '/tmp/worktree',
          issueRef: { number: 1, repoOwner: 'integry', repoName: 'propr' },
          prompt: 'implement it',
          model: 'smart',
          githubToken: 'test-token',
        }),
      (error: unknown) => error === taskCancellation,
    );
    assert.equal(large.taskCalls.length, 1);
    assert.equal(small.taskCalls.length, 0);
  });

  test('provider quota failure with an incidental test log falls back to another eligible account', async () => {
    const db = await database();
    const pool = config({ priorityB: 100 });
    pool.models[0].members[1].model = 'claude-opus-4-6';
    const large = direct('large', 'claude-opus-4-6');
    const small = direct('small', 'claude-opus-4-6');
    const quota = 'Provider subscription usage limit reached';
    large.taskResults.push({
      success: false, error: quota,
      logs: 'PASS Task was cancelled: previously persisted the draft\nPASS invalid configuration: shows the warning',
      modifiedFiles: [], modelUsed: 'claude-opus-4-6', executionTimeMs: 1,
    });
    const router = service(db, pool, [large, small]);
    const result = await router.begin({ requestedAgentAlias: 'pool' }).executeTask({
      worktreePath: '/tmp/worktree', issueRef: { number: 1, repoOwner: 'fixture', repoName: 'repository' },
      prompt: 'offline synthetic task fixture', githubToken: 'test-token', model: 'smart',
    });

    assert.equal(result.success, true);
    assert.equal(large.taskCalls.length, 1);
    assert.equal(small.taskCalls.length, 1, 'the second eligible account actually receives the task');
    assert.equal(small.taskCalls[0].isRetry, true);
    assert.equal(small.taskCalls[0].retryReason, quota, 'fallback reasons use the reported failure, not incidental logs');
  });

  test('analysis quota failure with an incidental log also falls back', async () => {
    const db = await database();
    const large = direct('large', 'claude-opus-4-6');
    const small = direct('small', 'gpt-5-mini');
    const failure = {
      response: '', modelUsed: 'claude-opus-4-6', executionTimeMs: 1, success: false,
      error: 'Provider usage quota exceeded', logs: 'PASS prompt is too long: help text is shown',
    };
    large.analysisResults.push(failure);
    const result = await service(db, config({ priorityB: 100 }), [large, small])
      .begin({ requestedAgentAlias: 'pool' }).analyze('offline synthetic analysis fixture');
    assert.equal(result.success, true);
    assert.equal(result.response, 'small');
    assert.equal(large.analyzeCalls.length, 1);
    assert.equal(small.analyzeCalls.length, 1);
  });

  test('analysis exhaustion retains quota evidence and the earliest reset from physical adapter failure lines', async () => {
    const db = await database();
    const large = direct('large', 'claude-opus-4-6');
    const small = direct('small', 'gpt-5-mini');
    const sooner = Math.floor(Date.now() / 1000) + 3600;
    const later = sooner + 3600;
    large.analysisResults.push({ response: '', modelUsed: large.config.defaultModel, executionTimeMs: 1, success: false,
      error: `Analysis failed: You've hit your usage limit. Resets at timestamp ${later}.` });
    small.analysisResults.push({ response: '', modelUsed: small.config.defaultModel, executionTimeMs: 1, success: false,
      error: `Analysis failed: Error: You've hit your usage limit. Resets at timestamp ${sooner}.` });
    const routing = service(db, config({ priorityB: 100 }), [large, small]);
    await assert.rejects(routing.begin({ requestedAgentAlias: 'pool' }).analyze('offline synthetic quota fixture'), error => {
      assert.ok(error instanceof SyntheticPoolExhaustedError);
      assert.deepEqual(error.diagnostics.map(item => item.usageLimit), [
        { provider: 'claude', resetTimestamp: later, minimumRetryDelayMs: undefined },
        { provider: 'codex', resetTimestamp: sooner, minimumRetryDelayMs: undefined },
      ]);
      assert.equal(error.usageLimitRetry?.pool, true);
      assert.equal(error.usageLimitRetry?.resetTimestamp, sooner);
      assert.deepEqual(error.usageLimitRetry?.providers, ['claude', 'codex']);
      return true;
    });
    assert.equal(large.analyzeCalls.length, 1);
    assert.equal(small.analyzeCalls.length, 1);
  });

  test('returned cancellation, security, configuration and context failures still stop the actual task scheduler', async () => {
    const terminalErrors = [
      { result: { error: 'Execution aborted by user request' }, label: 'cancellation' },
      { result: { error: 'Run refused', errorCode: 'SECURITY_POLICY_VIOLATION' }, label: 'security' },
      { result: { error: 'Invalid configuration' }, label: 'configuration' },
      { result: { error: 'Prompt is too long' }, label: 'context' },
    ];
    for (const { result: fields, label } of terminalErrors) {
      const db = await database();
      const large = direct('large', 'claude-opus-4-6');
      const small = direct('small', 'gpt-5-mini');
      const terminal: AgentExecutionResult = {
        success: false, logs: 'Earlier attempt encountered a provider usage quota', modifiedFiles: [],
        modelUsed: 'claude-opus-4-6', executionTimeMs: 1, ...fields,
      };
      large.taskResults.push(terminal);
      const result = await service(db, config({ priorityB: 100 }), [large, small])
        .begin({ requestedAgentAlias: 'pool' }).executeTask({
          worktreePath: '/tmp/worktree', issueRef: { number: 1, repoOwner: 'fixture', repoName: 'repository' },
          prompt: 'offline synthetic terminal fixture', githubToken: 'test-token', model: 'smart',
        });
      assert.equal(result, terminal, label);
      assert.equal(large.taskCalls.length, 1, label);
      assert.equal(small.taskCalls.length, 0, label);
    }
  });

  test('implementation failover preserves virtual task identity and records each physical container', async () => {
    const db = await database();
    await db('tasks').insert({ task_id: 'task-1' });
    const large = direct('large', 'claude-opus-4-6');
    const small = direct('small', 'gpt-5-mini');
    large.taskResults.push({ success: false, error: 'runtime failed', logs: '', modifiedFiles: [], modelUsed: 'claude-opus-4-6', executionTimeMs: 1 });
    const router = service(db, config({ priorityB: 100 }), [large, small]);

    const result = await router.begin({ requestedAgentAlias: 'pool', requestedModel: 'smart' }).executeTask({
      worktreePath: '/tmp/worktree',
      issueRef: { number: 1, repoOwner: 'integry', repoName: 'propr' },
      prompt: 'implement it',
      model: 'smart',
      githubToken: 'test-token',
      branchName: 'virtual-branch',
      taskId: 'task-1',
    });

    assert.equal(result.success, true);
    assert.equal(large.taskCalls.length, 1);
    assert.equal(small.taskCalls.length, 1);
    assert.equal(large.taskCalls[0].branchName, 'virtual-branch');
    assert.equal(small.taskCalls[0].branchName, 'virtual-branch');
    const history = await db('task_history').where({ task_id: 'task-1' }).orderBy('history_id');
    assert.equal(history.length, 2);
    const first = JSON.parse(history[0].metadata);
    const second = JSON.parse(history[1].metadata);
    assert.equal(first.syntheticRouting.physicalAgentAlias, 'large');
    assert.equal(first.containerId, 'large-container-1');
    assert.equal(second.syntheticRouting.physicalAgentAlias, 'small');
    assert.equal(second.containerId, 'small-container-1');
    assert.equal(first.syntheticRouting.callId, second.syntheticRouting.callId);
  });
});
