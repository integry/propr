import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.SUMMARIZATION_FALLBACK_PROMOTE_THRESHOLD = '3';

const {
  db,
  runMigrations,
  closeConnection,
  loadSummarizationRuntimeState
} = await import('../packages/core/src/index.js');
const { processSingleBatch } = await import('../packages/core/src/services/relevance/summaryMinerBatch.js');
const { processDirectoryBatch } = await import('../packages/core/src/services/relevance/summaryMinerDirectoryBatch.js');
const { analyzeWithProviderCost, createProviderCostTracker, trackedProviderCost } = await import('../packages/core/src/services/relevance/summaryMinerMetrics.js');
const { extractKeywordsWithLLM, invalidateSettingsCache } = await import('../packages/core/src/services/relevance/keywordExtractor.js');
const { scoreSemanticRelevance } = await import('../packages/core/src/services/relevance/semanticScorer.js');
const { SyntheticRoutingService } = await import('../packages/core/src/services/syntheticRoutingService.js');

function createAgent(alias: string, defaultModel: string, analyze: (prompt: string, options?: { model?: string; suppressLlmLog?: boolean }) => Promise<unknown>) {
  return {
    config: {
      id: alias,
      type: 'codex',
      alias,
      enabled: true,
      dockerImage: '',
      configPath: '',
      supportedModels: [defaultModel],
      defaultModel
    },
    analyze,
    executeTask: async () => ({ success: true, logs: '' }),
    healthCheck: async () => true
  };
}

const log = {
  info: () => undefined,
  debug: () => undefined,
  warn: () => undefined,
  error: () => undefined
};

function createSyntheticSession(options: {
  syntheticId: string;
  alias: string;
  members: Array<{
    id: string;
    agent: ReturnType<typeof createAgent>;
    model: string;
    priority: number;
  }>;
}) {
  const agents = new Map(options.members.map(member => [member.agent.config.alias, member.agent]));
  const router = new SyntheticRoutingService({
    database: db,
    loadSyntheticConfigs: async () => [{
      id: options.syntheticId,
      alias: options.alias,
      enabled: true,
      defaultModel: 'smart',
      models: [{
        id: 'smart',
        enabled: true,
        strategy: 'round_robin',
        members: options.members.map(member => ({
          id: member.id,
          directAgentAlias: member.agent.config.alias,
          model: member.model,
          enabled: true,
          priority: member.priority
        }))
      }]
    }],
    getDirectAgent: alias => agents.get(alias) as never,
    usageSnapshotProvider: { getSnapshot: async () => null }
  });
  return router.begin({ requestedAgentAlias: options.alias, requestedModel: 'smart' });
}

describe('summary miner batch fallback', () => {
  before(async () => {
    await runMigrations();
  });

  beforeEach(async () => {
    await db('file_summaries').delete();
    await db('llm_logs').delete();
    await db('system_configs').whereIn('key', ['settings', 'summarization_runtime_state']).delete();
    invalidateSettingsCache();
  });

  after(async () => {
    await closeConnection();
  });

  test('file and directory budgets retain legacy Antigravity synthetic member routes', async t => {
    const { Redis } = await import('ioredis');
    t.mock.method(Redis.prototype, 'get', async () => null);
    const { SyntheticAgent } = await import('../packages/core/src/agents/SyntheticAgent.js');
    const { AgentRegistry } = await import('../packages/core/src/agents/AgentRegistry.js');
    const { processBatches } = await import('../packages/core/src/services/relevance/summaryMinerHelpers.js');
    const { aggregateDirectories } = await import('../packages/core/src/services/relevance/summaryMinerDirectories.js');
    const base = 'antigravity-gemini-3.8-flash';
    const route = `${base}-high`;
    const direct = createAgent('agy-budget', base, async () => ({ success: false, response: '', modelUsed: base, executionTimeMs: 1, error: 'test provider' }));
    direct.config.type = 'antigravity';
    const pool = {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', alias: 'agy-budget-pool', enabled: true, defaultModel: 'smart',
      models: [{ id: 'smart', enabled: true, strategy: 'round_robin' as const,
        members: [{ id: '33333333-3333-4333-8333-333333333333', directAgentAlias: direct.config.alias, model: route, enabled: true, priority: 100 }] }],
    };
    const router = new SyntheticRoutingService({ database: db, loadSyntheticConfigs: async () => [pool],
      getDirectAgent: alias => alias === direct.config.alias ? direct as never : undefined,
      usageSnapshotProvider: { getSnapshot: async () => null } });
    const virtual = new SyntheticAgent(pool, router);
    const registry = AgentRegistry.getInstance();
    t.mock.method(registry, 'beginRoutingSession', options => router.begin(options));
    t.mock.method(registry, 'getAgentByAlias', alias => alias === direct.config.alias ? direct as never : undefined);
    const budgetModels: string[] = [];
    const budgetLog = { ...log, info: (fields: { model?: string }, message?: string) => {
      if (message?.includes('budget') && fields.model) budgetModels.push(fields.model);
      if (message === 'Calculated directory batch budget') throw new Error('budget captured');
    } };
    await processBatches({ repoPath: '/tmp', fullName: 'integry/propr', files: [], agent: virtual, log: budgetLog as never });
    await db('file_summaries').insert({ path: 'integry/propr/src/a.ts', branch: 'main', summary: 'A helper', commit_hash: 'agy-budget', model_used: base });
    await assert.rejects(aggregateDirectories({ fullName: 'integry/propr', agent: virtual, log: budgetLog as never, branch: 'main' }), /budget captured/);
    assert.deepEqual(budgetModels, [`${direct.config.alias}:${route}`, `${direct.config.alias}:${route}`]);
  });

  test('tries primary once, saves successful fallback summaries with fallback model', async () => {
    let primaryCalls = 0;
    let fallbackCalls = 0;
    const primaryAgent = createAgent('primary', 'primary-model', async (_prompt, options) => {
      primaryCalls++;
      assert.equal(options?.model, 'primary-model');
      return {
        success: false,
        response: '',
        modelUsed: 'primary-model',
        executionTimeMs: 1,
        error: 'insufficient quota. Try again after upgrading.'
      };
    });
    const fallbackAgent = createAgent('fallback', 'fallback-model', async (_prompt, options) => {
      fallbackCalls++;
      assert.equal(options?.model, 'fallback-model');
      return {
        success: true,
        response: JSON.stringify({
          summaries: [{ path: 'src/a.ts', summary: 'Exports the A helper and supports the feature.' }]
        }),
        modelUsed: 'fallback-model',
        executionTimeMs: 1
      };
    });

    const result = await processSingleBatch({
      fullName: 'integry/propr',
      batch: [{ path: 'src/a.ts', content: 'export const a = 1;', blobHash: 'abc123' }],
      agent: primaryAgent as never,
      log: log as never,
      modelUsed: 'primary-model',
      primaryAgentAliasSetting: 'primary',
      fallbackAgent: fallbackAgent as never,
      fallbackModelOverride: 'fallback-model',
      fallbackModelUsed: 'fallback-model',
      fallbackAgentAliasSetting: 'fallback',
      branch: 'main'
    });

    assert.equal(result.success, true);
    assert.equal(result.fallbackUsed, true);
    assert.equal(result.stopProcessing, false);
    assert.equal(result.primaryAgentAlias, 'primary');
    assert.equal(result.fallbackAgentAlias, 'fallback');
    assert.equal(primaryCalls, 1);
    assert.equal(fallbackCalls, 1);

    const saved = await db('file_summaries')
      .where({ path: 'integry/propr/src/a.ts', branch: 'main' })
      .first();
    assert.equal(saved.summary, 'Exports the A helper and supports the feature.');
    assert.equal(saved.model_used, 'fallback-model');

    const state = await loadSummarizationRuntimeState();
    assert.notEqual(state.warning?.mode, 'cooldown');
  });

  test('retries only files omitted from an otherwise valid batch response', async () => {
    const prompts: string[] = [];
    const primaryAgent = createAgent('primary', 'primary-model', async (prompt) => {
      prompts.push(prompt);
      return {
        success: true,
        response: JSON.stringify({
          summaries: prompts.length === 1
            ? [{ path: 'src/a.ts', summary: 'Exports the A helper used by the application.' }]
            : [{ path: 'config.xml', summary: 'Configures the application metadata and runtime preferences.' }]
        }),
        modelUsed: 'primary-model',
        executionTimeMs: 1
      };
    });

    const result = await processSingleBatch({
      fullName: 'integry/forex',
      batch: [
        { path: 'src/a.ts', content: 'export const a = 1;', blobHash: 'abc123' },
        { path: 'config.xml', content: '<widget id="forex" />', blobHash: 'def456' }
      ],
      agent: primaryAgent as never,
      log: log as never,
      modelUsed: 'primary-model',
      primaryAgentAliasSetting: 'primary',
      branch: 'main'
    });

    assert.equal(result.success, true);
    assert.equal(result.stopProcessing, false);
    assert.equal(prompts.length, 2);
    assert.match(prompts[0], /--- START src\/a\.ts ---/);
    assert.match(prompts[0], /--- START config\.xml ---/);
    assert.doesNotMatch(prompts[1], /--- START src\/a\.ts ---/);
    assert.match(prompts[1], /--- START config\.xml ---/);

    const saved = await db('file_summaries')
      .where({ branch: 'main' })
      .whereIn('path', ['integry/forex/src/a.ts', 'integry/forex/config.xml'])
      .orderBy('path');
    assert.equal(saved.length, 2);
    assert.deepEqual(saved.map(row => row.path), [
      'integry/forex/config.xml',
      'integry/forex/src/a.ts'
    ]);
    assert.ok(saved.every(row => row.model_used === 'primary-model'));

    const state = await loadSummarizationRuntimeState();
    assert.equal(Object.keys(state.cooldowns).length, 0);
  });

  test('uses fallback when the primary returns unusable output', async () => {
    let primaryCalls = 0;
    let fallbackCalls = 0;
    const primaryAgent = createAgent('primary', 'primary-model', async () => {
      primaryCalls++;
      return {
        success: true,
        response: '',
        modelUsed: 'primary-model',
        executionTimeMs: 1
      };
    });
    const fallbackAgent = createAgent('fallback', 'fallback-model', async () => {
      fallbackCalls++;
      return {
        success: true,
        response: JSON.stringify({
          summaries: [{ path: 'src/a.ts', summary: 'Exports the A helper after fallback parsing succeeds.' }]
        }),
        modelUsed: 'fallback-model',
        executionTimeMs: 1
      };
    });

    const result = await processSingleBatch({
      fullName: 'integry/propr',
      batch: [{ path: 'src/a.ts', content: 'export const a = 1;', blobHash: 'abc123' }],
      agent: primaryAgent as never,
      log: log as never,
      modelUsed: 'primary-model',
      primaryAgentAliasSetting: 'primary',
      fallbackAgent: fallbackAgent as never,
      fallbackModelUsed: 'fallback-model',
      fallbackAgentAliasSetting: 'fallback',
      branch: 'main'
    });

    assert.equal(result.success, true);
    assert.equal(result.fallbackUsed, true);
    assert.equal(result.stopProcessing, false);
    assert.equal(primaryCalls, 3);
    assert.equal(fallbackCalls, 1);

    const saved = await db('file_summaries')
      .where({ path: 'integry/propr/src/a.ts', branch: 'main' })
      .first();
    assert.equal(saved.summary, 'Exports the A helper after fallback parsing succeeds.');
    assert.equal(saved.model_used, 'fallback-model');

    const state = await loadSummarizationRuntimeState();
    assert.equal(Object.keys(state.cooldowns).length, 0);
    assert.equal(state.primary_quota_failures, 0);
    assert.equal(state.warning?.mode, 'fallback_degraded');
  });

  test('records cooldown after unusable file output when no fallback is configured', async () => {
    let primaryCalls = 0;
    const primaryAgent = createAgent('primary', 'primary-model', async () => {
      primaryCalls++;
      return {
        success: true,
        response: '',
        modelUsed: 'primary-model',
        executionTimeMs: 1
      };
    });

    const result = await processSingleBatch({
      fullName: 'integry/propr',
      batch: [{ path: 'src/a.ts', content: 'export const a = 1;', blobHash: 'abc123' }],
      agent: primaryAgent as never,
      log: log as never,
      modelUsed: 'primary-model',
      primaryAgentAliasSetting: 'primary',
      branch: 'main'
    });

    assert.equal(result.success, false);
    assert.equal(result.stopProcessing, true);
    assert.equal(primaryCalls, 3);

    const state = await loadSummarizationRuntimeState();
    assert.equal(Object.keys(state.cooldowns).length, 1);
    assert.equal(state.warning?.mode, 'cooldown');
    assert.match(state.warning?.message || '', /unusable output/);
  });

  test('logs the last physical route when all synthetic summarization members fail', async () => {
    const firstAgent = createAgent('route-large', 'claude-opus-4-6', async (_prompt, options) => {
      assert.equal(options?.model, 'claude-opus-4-6');
      assert.equal(options?.suppressLlmLog, true);
      return {
        success: false,
        response: '',
        modelUsed: 'claude-opus-4-6',
        executionTimeMs: 1,
        error: 'primary provider unavailable'
      };
    });
    const secondAgent = createAgent('route-small', 'gpt-5-mini', async (_prompt, options) => {
      assert.equal(options?.model, 'gpt-5-mini');
      assert.equal(options?.suppressLlmLog, true);
      return {
        success: false,
        response: '',
        modelUsed: 'gpt-5-mini',
        executionTimeMs: 1,
        error: 'secondary provider unavailable'
      };
    });
    const agents = new Map([
      [firstAgent.config.alias, firstAgent],
      [secondAgent.config.alias, secondAgent]
    ]);
    const router = new SyntheticRoutingService({
      database: db,
      loadSyntheticConfigs: async () => [{
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        alias: 'summary-pool',
        enabled: true,
        defaultModel: 'smart',
        models: [{
          id: 'smart',
          enabled: true,
          strategy: 'round_robin',
          members: [
            { id: '33333333-3333-4333-8333-333333333333', directAgentAlias: 'route-large', model: 'claude-opus-4-6', enabled: true, priority: 100 },
            { id: '44444444-4444-4444-8444-444444444444', directAgentAlias: 'route-small', model: 'gpt-5-mini', enabled: true, priority: 0 }
          ]
        }]
      }],
      getDirectAgent: alias => agents.get(alias) as never,
      usageSnapshotProvider: { getSnapshot: async () => null }
    });
    const virtualAgent = createAgent('summary-pool', 'smart', async () => {
      throw new Error('synthetic facade should not be invoked directly');
    });

    const result = await processSingleBatch({
      fullName: 'integry/propr',
      batch: [{ path: 'src/a.ts', content: 'export const a = 1;', blobHash: 'abc123' }],
      agent: virtualAgent as never,
      log: log as never,
      modelUsed: 'smart',
      primaryAgentAliasSetting: 'summary-pool',
      branch: 'main',
      routingSession: router.begin({ requestedAgentAlias: 'summary-pool', requestedModel: 'smart' })
    });

    assert.equal(result.success, false);
    const llmLog = await db('llm_logs').orderBy('log_id', 'desc').first();
    assert.equal(llmLog.agent_alias, 'route-small');
    assert.equal(llmLog.model_name, 'gpt-5-mini');
    const metadata = JSON.parse(llmLog.metadata);
    assert.equal(metadata.syntheticRouting.virtualAgentAlias, 'summary-pool');
    assert.equal(metadata.syntheticRouting.virtualModel, 'smart');
    assert.equal(metadata.syntheticRouting.physicalAgentAlias, 'route-small');
    assert.equal(metadata.syntheticRouting.physicalModel, 'gpt-5-mini');
    assert.equal(metadata.syntheticRouting.attemptNumber, 2);
  });

  test('logs the last physical route when all synthetic directory summarization members fail', async () => {
    const firstAgent = createAgent('directory-route-large', 'claude-opus-4-6', async (_prompt, options) => {
      assert.equal(options?.model, 'claude-opus-4-6');
      assert.equal(options?.suppressLlmLog, true);
      return {
        success: false,
        response: '',
        modelUsed: 'claude-opus-4-6',
        executionTimeMs: 1,
        error: 'primary directory provider unavailable'
      };
    });
    const secondAgent = createAgent('directory-route-small', 'gpt-5-mini', async (_prompt, options) => {
      assert.equal(options?.model, 'gpt-5-mini');
      assert.equal(options?.suppressLlmLog, true);
      return {
        success: false,
        response: '',
        modelUsed: 'gpt-5-mini',
        executionTimeMs: 1,
        error: 'secondary directory provider unavailable'
      };
    });
    const agents = new Map([
      [firstAgent.config.alias, firstAgent],
      [secondAgent.config.alias, secondAgent]
    ]);
    const router = new SyntheticRoutingService({
      database: db,
      loadSyntheticConfigs: async () => [{
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        alias: 'directory-summary-pool',
        enabled: true,
        defaultModel: 'smart',
        models: [{
          id: 'smart',
          enabled: true,
          strategy: 'round_robin',
          members: [
            { id: '55555555-5555-4555-8555-555555555555', directAgentAlias: 'directory-route-large', model: 'claude-opus-4-6', enabled: true, priority: 100 },
            { id: '66666666-6666-4666-8666-666666666666', directAgentAlias: 'directory-route-small', model: 'gpt-5-mini', enabled: true, priority: 0 }
          ]
        }]
      }],
      getDirectAgent: alias => agents.get(alias) as never,
      usageSnapshotProvider: { getSnapshot: async () => null }
    });
    const virtualAgent = createAgent('directory-summary-pool', 'smart', async () => {
      throw new Error('synthetic facade should not be invoked directly');
    });

    const result = await processDirectoryBatch({
      directories: [{
        dirPath: 'integry/propr/src',
        childFiles: [{ path: 'integry/propr/src/a.ts', summary: 'Exports A.' }],
        childDirs: [],
        newHash: 'hash-a'
      }],
      agent: virtualAgent as never,
      log: log as never,
      modelUsed: 'smart',
      primaryAgentAliasSetting: 'directory-summary-pool',
      fullName: 'integry/propr',
      branch: 'main',
      routingSession: router.begin({ requestedAgentAlias: 'directory-summary-pool', requestedModel: 'smart' })
    });

    assert.equal(result[0].summary, null);
    assert.equal(result.fallbackUsed, false);
    const llmLog = await db('llm_logs').orderBy('log_id', 'desc').first();
    assert.equal(llmLog.agent_alias, 'directory-route-small');
    assert.equal(llmLog.model_name, 'gpt-5-mini');
    const metadata = JSON.parse(llmLog.metadata);
    assert.equal(metadata.syntheticRouting.virtualAgentAlias, 'directory-summary-pool');
    assert.equal(metadata.syntheticRouting.virtualModel, 'smart');
    assert.equal(metadata.syntheticRouting.physicalAgentAlias, 'directory-route-small');
    assert.equal(metadata.syntheticRouting.physicalModel, 'gpt-5-mini');
    assert.equal(metadata.syntheticRouting.attemptNumber, 2);
  });

  test('keyword extraction logs the last physical model after complete synthetic exhaustion', async () => {
    await db('system_configs').insert({
      key: 'settings',
      value: JSON.stringify({ planner_context_model: 'keyword-pool:smart' })
    });
    invalidateSettingsCache();

    const firstAgent = createAgent('keyword-route-large', 'claude-opus-4-6', async (_prompt, options) => {
      assert.equal(options?.model, 'claude-opus-4-6');
      assert.equal(options?.suppressLlmLog, true);
      return {
        success: false,
        response: '',
        modelUsed: 'claude-opus-4-6',
        executionTimeMs: 1,
        error: 'primary keyword provider unavailable'
      };
    });
    const secondAgent = createAgent('keyword-route-small', 'gpt-5-mini', async (_prompt, options) => {
      assert.equal(options?.model, 'gpt-5-mini');
      assert.equal(options?.suppressLlmLog, true);
      return {
        success: false,
        response: '',
        modelUsed: 'gpt-5-mini',
        executionTimeMs: 1,
        error: 'secondary keyword provider unavailable'
      };
    });
    const agents = new Map([
      [firstAgent.config.alias, firstAgent],
      [secondAgent.config.alias, secondAgent]
    ]);
    const router = new SyntheticRoutingService({
      database: db,
      loadSyntheticConfigs: async () => [{
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        alias: 'keyword-pool',
        enabled: true,
        defaultModel: 'smart',
        models: [{
          id: 'smart',
          enabled: true,
          strategy: 'round_robin',
          members: [
            { id: '77777777-7777-4777-8777-777777777777', directAgentAlias: 'keyword-route-large', model: 'claude-opus-4-6', enabled: true, priority: 100 },
            { id: '88888888-8888-4888-8888-888888888888', directAgentAlias: 'keyword-route-small', model: 'gpt-5-mini', enabled: true, priority: 0 }
          ]
        }]
      }],
      getDirectAgent: alias => agents.get(alias) as never,
      usageSnapshotProvider: { getSnapshot: async () => null }
    });
    const virtualAgent = createAgent('keyword-pool', 'smart', async () => {
      throw new Error('synthetic facade should not be invoked directly');
    });

    const result = await extractKeywordsWithLLM('Fix the authentication failure', {
      agent: virtualAgent as never,
      routingSession: router.begin({ requestedAgentAlias: 'keyword-pool', requestedModel: 'smart' })
    });

    assert.deepEqual(result, { primary: [], alternatives: [], all: [] });
    const llmLog = await db('llm_logs').orderBy('log_id', 'desc').first();
    assert.equal(llmLog.success, 0);
    assert.equal(llmLog.agent_alias, 'keyword-route-small');
    assert.equal(llmLog.model_name, 'gpt-5-mini');
    const metadata = JSON.parse(llmLog.metadata);
    assert.equal(metadata.syntheticRouting.virtualAgentAlias, 'keyword-pool');
    assert.equal(metadata.syntheticRouting.virtualModel, 'smart');
    assert.equal(metadata.syntheticRouting.physicalAgentAlias, 'keyword-route-small');
    assert.equal(metadata.syntheticRouting.physicalModel, 'gpt-5-mini');
    assert.equal(metadata.syntheticRouting.attemptNumber, 2);
  });

  test('semantic scoring logs the last physical model after complete synthetic exhaustion', async () => {
    await db('file_summaries').insert({
      path: 'integry/propr/src/a.ts',
      branch: 'main',
      summary: 'Exports the A helper.',
      commit_hash: 'semantic-hash',
      model_used: 'index-model'
    });
    const firstAgent = createAgent('semantic-route-large', 'claude-opus-4-6', async () => ({
      success: false,
      response: '',
      modelUsed: 'claude-opus-4-6',
      executionTimeMs: 1,
      error: 'primary semantic provider unavailable'
    }));
    const secondAgent = createAgent('semantic-route-small', 'gpt-5-mini', async () => ({
      success: false,
      response: '',
      modelUsed: 'gpt-5-mini',
      executionTimeMs: 1,
      error: 'secondary semantic provider unavailable'
    }));
    const routingSession = createSyntheticSession({
      syntheticId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      alias: 'semantic-pool',
      members: [
        { id: '99999999-9999-4999-8999-999999999999', agent: firstAgent, model: 'claude-opus-4-6', priority: 100 },
        { id: 'aaaaaaaa-9999-4999-8999-999999999999', agent: secondAgent, model: 'gpt-5-mini', priority: 0 }
      ]
    });
    const virtualAgent = createAgent('semantic-pool', 'smart', async () => {
      throw new Error('synthetic facade should not be invoked directly');
    });

    const result = await scoreSemanticRelevance('Update the A helper', {
      agent: virtualAgent as never,
      modelId: 'semantic-pool:smart',
      repoName: 'integry/propr',
      branch: 'main',
      routingSession
    });

    assert.deepEqual(result, []);
    const llmLog = await db('llm_logs').orderBy('log_id', 'desc').first();
    assert.equal(llmLog.success, 0);
    assert.equal(llmLog.agent_alias, 'semantic-route-small');
    assert.equal(llmLog.model_name, 'gpt-5-mini');
    const metadata = JSON.parse(llmLog.metadata);
    assert.equal(metadata.syntheticRouting.physicalAgentAlias, 'semantic-route-small');
    assert.equal(metadata.syntheticRouting.physicalModel, 'gpt-5-mini');
    assert.equal(metadata.syntheticRouting.attemptNumber, 2);
  });

  test('attributes a failed direct file fallback after synthetic exhaustion to the fallback', async () => {
    const primaryAgent = createAgent('file-primary-route', 'primary-physical-model', async () => ({
      success: false,
      response: '',
      modelUsed: 'primary-physical-model',
      executionTimeMs: 1,
      error: 'primary route unavailable'
    }));
    const fallbackAgent = createAgent('file-direct-fallback', 'fallback-direct-model', async () => ({
      success: false,
      response: '',
      modelUsed: 'fallback-direct-model',
      executionTimeMs: 1,
      error: 'direct fallback failed'
    }));
    const routingSession = createSyntheticSession({
      syntheticId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      alias: 'file-primary-pool',
      members: [{
        id: 'bbbbbbbb-9999-4999-8999-999999999999',
        agent: primaryAgent,
        model: 'primary-physical-model',
        priority: 100
      }]
    });
    const virtualAgent = createAgent('file-primary-pool', 'smart', async () => {
      throw new Error('synthetic facade should not be invoked directly');
    });

    const result = await processSingleBatch({
      fullName: 'integry/propr',
      batch: [{ path: 'src/a.ts', content: 'export const a = 1;', blobHash: 'abc123' }],
      agent: virtualAgent as never,
      log: log as never,
      modelUsed: 'smart',
      primaryAgentAliasSetting: 'file-primary-pool',
      fallbackAgent: fallbackAgent as never,
      fallbackModelUsed: 'fallback-direct-model',
      fallbackAgentAliasSetting: 'file-direct-fallback',
      branch: 'main',
      routingSession
    });

    assert.equal(result.success, false);
    const llmLog = await db('llm_logs').orderBy('log_id', 'desc').first();
    assert.equal(llmLog.success, 0);
    assert.equal(llmLog.agent_alias, 'file-direct-fallback');
    assert.equal(llmLog.model_name, 'fallback-direct-model');
    const metadata = JSON.parse(llmLog.metadata);
    assert.equal(metadata.syntheticRouting, undefined);
  });

  test('attributes a failed direct directory fallback after synthetic exhaustion to the fallback', async () => {
    const primaryAgent = createAgent('directory-primary-route', 'primary-directory-model', async () => ({
      success: false,
      response: '',
      modelUsed: 'primary-directory-model',
      executionTimeMs: 1,
      error: 'primary directory route unavailable'
    }));
    const fallbackAgent = createAgent('directory-direct-fallback', 'fallback-directory-model', async () => ({
      success: false,
      response: '',
      modelUsed: 'fallback-directory-model',
      executionTimeMs: 1,
      error: 'direct directory fallback failed'
    }));
    const routingSession = createSyntheticSession({
      syntheticId: '12121212-1212-4121-8121-121212121212',
      alias: 'directory-primary-pool',
      members: [{
        id: '34343434-3434-4343-8343-343434343434',
        agent: primaryAgent,
        model: 'primary-directory-model',
        priority: 100
      }]
    });
    const virtualAgent = createAgent('directory-primary-pool', 'smart', async () => {
      throw new Error('synthetic facade should not be invoked directly');
    });

    const result = await processDirectoryBatch({
      directories: [{
        dirPath: 'integry/propr/src',
        childFiles: [{ path: 'integry/propr/src/a.ts', summary: 'Exports A.' }],
        childDirs: [],
        newHash: 'hash-a'
      }],
      agent: virtualAgent as never,
      log: log as never,
      modelUsed: 'smart',
      primaryAgentAliasSetting: 'directory-primary-pool',
      fallbackAgent: fallbackAgent as never,
      fallbackModelUsed: 'fallback-directory-model',
      fallbackAgentAliasSetting: 'directory-direct-fallback',
      fullName: 'integry/propr',
      branch: 'main',
      routingSession
    });

    assert.equal(result[0].summary, null);
    const llmLog = await db('llm_logs').orderBy('log_id', 'desc').first();
    assert.equal(llmLog.success, 0);
    assert.equal(llmLog.agent_alias, 'directory-direct-fallback');
    assert.equal(llmLog.model_name, 'fallback-directory-model');
    const metadata = JSON.parse(llmLog.metadata);
    assert.equal(metadata.syntheticRouting, undefined);
  });

  test('caps the fallback model to a single attempt on transient failure', async () => {
    let fallbackCalls = 0;
    const primaryAgent = createAgent('primary', 'primary-model', async () => ({
      success: false,
      response: '',
      modelUsed: 'primary-model',
      executionTimeMs: 1,
      error: 'insufficient quota'
    }));
    // A transient (retryable) failure would loop multiple times under the
    // default retry config; the fallback must be tried exactly once.
    const fallbackAgent = createAgent('fallback', 'fallback-model', async () => {
      fallbackCalls++;
      return {
        success: false,
        response: '',
        modelUsed: 'fallback-model',
        executionTimeMs: 1,
        error: 'service temporarily unavailable, try again'
      };
    });

    const result = await processSingleBatch({
      fullName: 'integry/propr',
      batch: [{ path: 'src/a.ts', content: 'export const a = 1;', blobHash: 'abc123' }],
      agent: primaryAgent as never,
      log: log as never,
      modelUsed: 'primary-model',
      primaryAgentAliasSetting: 'primary',
      fallbackAgent: fallbackAgent as never,
      fallbackModelUsed: 'fallback-model',
      fallbackAgentAliasSetting: 'fallback',
      branch: 'main'
    });

    assert.equal(result.success, false);
    assert.equal(result.stopProcessing, true);
    assert.equal(fallbackCalls, 1);
  });

  test('directory batch caps the fallback model to a single attempt on transient failure', async () => {
    let fallbackCalls = 0;
    const primaryAgent = createAgent('primary', 'primary-model', async () => ({
      success: false,
      response: '',
      modelUsed: 'primary-model',
      executionTimeMs: 1,
      error: 'insufficient quota'
    }));
    const fallbackAgent = createAgent('fallback', 'fallback-model', async () => {
      fallbackCalls++;
      return {
        success: false,
        response: '',
        modelUsed: 'fallback-model',
        executionTimeMs: 1,
        error: 'service temporarily unavailable, try again'
      };
    });

    const result = await processDirectoryBatch({
      directories: [{
        dirPath: 'integry/propr/src',
        childFiles: [{ path: 'integry/propr/src/a.ts', summary: 'Exports A.' }],
        childDirs: [],
        newHash: 'hash-a'
      }],
      agent: primaryAgent as never,
      log: log as never,
      modelUsed: 'primary-model',
      primaryAgentAliasSetting: 'primary',
      fallbackAgent: fallbackAgent as never,
      fallbackModelUsed: 'fallback-model',
      fallbackAgentAliasSetting: 'fallback',
      fullName: 'integry/propr',
      branch: 'main'
    });

    assert.equal(result.stopProcessing, true);
    assert.equal(fallbackCalls, 1);
  });

  test('directory batch uses fallback when the primary returns unusable output', async () => {
    let primaryCalls = 0;
    let fallbackCalls = 0;
    const primaryAgent = createAgent('primary', 'primary-model', async () => {
      primaryCalls++;
      return {
        success: true,
        response: '',
        modelUsed: 'primary-model',
        executionTimeMs: 1
      };
    });
    const fallbackAgent = createAgent('fallback', 'fallback-model', async () => {
      fallbackCalls++;
      return {
        success: true,
        response: JSON.stringify({
          summaries: [{ path: 'integry/propr/src', summary: 'Contains source modules and shared helpers.' }]
        }),
        modelUsed: 'fallback-model',
        executionTimeMs: 1
      };
    });

    const result = await processDirectoryBatch({
      directories: [{
        dirPath: 'integry/propr/src',
        childFiles: [{ path: 'integry/propr/src/a.ts', summary: 'Exports A.' }],
        childDirs: [],
        newHash: 'hash-a'
      }],
      agent: primaryAgent as never,
      log: log as never,
      modelUsed: 'primary-model',
      primaryAgentAliasSetting: 'primary',
      fallbackAgent: fallbackAgent as never,
      fallbackModelUsed: 'fallback-model',
      fallbackAgentAliasSetting: 'fallback',
      fullName: 'integry/propr',
      branch: 'main'
    });

    assert.equal(result.fallbackUsed, true);
    assert.equal(result.stopProcessing, false);
    assert.equal(result[0].summary, 'Contains source modules and shared helpers.');
    assert.equal(primaryCalls, 3);
    assert.equal(fallbackCalls, 1);

    const state = await loadSummarizationRuntimeState();
    assert.equal(Object.keys(state.cooldowns).length, 0);
    assert.equal(state.primary_quota_failures, 0);
    assert.equal(state.warning?.mode, 'fallback_degraded');
  });

  test('directory batch retries only directories omitted from a valid response', async () => {
    const prompts: string[] = [];
    const primaryAgent = createAgent('primary', 'primary-model', async (prompt) => {
      prompts.push(prompt);
      return {
        success: true,
        response: JSON.stringify({
          summaries: prompts.length === 1
            ? [{ path: 'integry/propr/src', summary: 'Contains the application source modules.' }]
            : [{ path: 'integry/propr/test', summary: 'Contains automated tests for the application.' }]
        }),
        modelUsed: 'primary-model',
        executionTimeMs: 1
      };
    });

    const result = await processDirectoryBatch({
      directories: [
        {
          dirPath: 'integry/propr/src',
          childFiles: [{ path: 'integry/propr/src/a.ts', summary: 'Exports A.' }],
          childDirs: [],
          newHash: 'hash-src'
        },
        {
          dirPath: 'integry/propr/test',
          childFiles: [{ path: 'integry/propr/test/a.test.ts', summary: 'Tests A.' }],
          childDirs: [],
          newHash: 'hash-test'
        }
      ],
      agent: primaryAgent as never,
      log: log as never,
      modelUsed: 'primary-model',
      primaryAgentAliasSetting: 'primary',
      fullName: 'integry/propr',
      branch: 'main'
    });

    assert.equal(result.stopProcessing, false);
    assert.equal(prompts.length, 2);
    assert.match(prompts[0], /--- DIRECTORY: integry\/propr\/src ---/);
    assert.match(prompts[0], /--- DIRECTORY: integry\/propr\/test ---/);
    assert.doesNotMatch(prompts[1], /--- DIRECTORY: integry\/propr\/src ---/);
    assert.match(prompts[1], /--- DIRECTORY: integry\/propr\/test ---/);
    assert.deepEqual(result.map(({ dirPath, summary }) => ({ dirPath, summary })), [
      { dirPath: 'integry/propr/src', summary: 'Contains the application source modules.' },
      { dirPath: 'integry/propr/test', summary: 'Contains automated tests for the application.' }
    ]);

    const state = await loadSummarizationRuntimeState();
    assert.equal(Object.keys(state.cooldowns).length, 0);
  });

  test('records cooldown after unusable directory output when no fallback is configured', async () => {
    let primaryCalls = 0;
    const primaryAgent = createAgent('primary', 'primary-model', async () => {
      primaryCalls++;
      return {
        success: true,
        response: '',
        modelUsed: 'primary-model',
        executionTimeMs: 1
      };
    });

    const result = await processDirectoryBatch({
      directories: [{
        dirPath: 'integry/propr/src',
        childFiles: [{ path: 'integry/propr/src/a.ts', summary: 'Exports A.' }],
        childDirs: [],
        newHash: 'hash-a'
      }],
      agent: primaryAgent as never,
      log: log as never,
      modelUsed: 'primary-model',
      primaryAgentAliasSetting: 'primary',
      fullName: 'integry/propr',
      branch: 'main'
    });

    assert.equal(result.fallbackUsed, false);
    assert.equal(result.stopProcessing, true);
    assert.equal(primaryCalls, 3);

    const state = await loadSummarizationRuntimeState();
    assert.equal(Object.keys(state.cooldowns).length, 1);
    assert.equal(state.warning?.mode, 'cooldown');
    assert.match(state.warning?.message || '', /unusable output/);
  });

  test('passes custom prompt into file batch prompt', async () => {
    let receivedPrompt = '';
    const customPrompt = 'Use security-focused summaries for every file.';
    const primaryAgent = createAgent('primary', 'primary-model', async (prompt, options) => {
      receivedPrompt = prompt;
      assert.equal(options?.model, 'primary-model');
      return {
        success: true,
        response: JSON.stringify({
          summaries: [{ path: 'src/a.ts', summary: 'Exports a security-sensitive helper.' }]
        }),
        modelUsed: 'primary-model',
        executionTimeMs: 1
      };
    });

    const result = await processSingleBatch({
      fullName: 'integry/propr',
      batch: [{ path: 'src/a.ts', content: 'export const a = 1;', blobHash: 'abc123' }],
      agent: primaryAgent as never,
      log: log as never,
      modelUsed: 'primary-model',
      customPrompt,
      primaryAgentAliasSetting: 'primary',
      branch: 'main'
    });

    assert.equal(result.success, true);
    assert.match(receivedPrompt, new RegExp(customPrompt));
    assert.doesNotMatch(receivedPrompt, /Your task is to create concise/);
  });

  test('preserves custom prompt when retrying omitted files', async () => {
    const prompts: string[] = [];
    const customPrompt = 'Use security-focused summaries for every file.';
    const primaryAgent = createAgent('primary', 'primary-model', async (prompt) => {
      prompts.push(prompt);
      return {
        success: true,
        response: JSON.stringify({
          summaries: prompts.length === 1
            ? [{ path: 'src/a.ts', summary: 'Exports a security-sensitive helper.' }]
            : [{ path: 'config.xml', summary: 'Configures the application metadata and runtime preferences.' }]
        }),
        modelUsed: 'primary-model',
        executionTimeMs: 1
      };
    });

    const result = await processSingleBatch({
      fullName: 'integry/forex',
      batch: [
        { path: 'src/a.ts', content: 'export const a = 1;', blobHash: 'abc123' },
        { path: 'config.xml', content: '<widget id="forex" />', blobHash: 'def456' }
      ],
      agent: primaryAgent as never,
      log: log as never,
      modelUsed: 'primary-model',
      customPrompt,
      primaryAgentAliasSetting: 'primary',
      branch: 'main'
    });

    assert.equal(result.success, true);
    assert.equal(prompts.length, 2);
    assert.doesNotMatch(prompts[1], /--- START src\/a\.ts ---/);
    assert.match(prompts[1], /--- START config\.xml ---/);
    for (const prompt of prompts) {
      assert.match(prompt, new RegExp(customPrompt));
      assert.doesNotMatch(prompt, /Your task is to create concise/);
    }
  });

  test('records cooldown and stops after non-quota fallback failure', async () => {
    const primaryAgent = createAgent('primary', 'primary-model', async () => ({
      success: false,
      response: '',
      modelUsed: 'primary-model',
      executionTimeMs: 1,
      error: 'insufficient quota'
    }));
    const fallbackAgent = createAgent('fallback', 'fallback-model', async () => ({
      success: true,
      response: 'not json',
      modelUsed: 'fallback-model',
      executionTimeMs: 1
    }));

    const result = await processSingleBatch({
      fullName: 'integry/propr',
      batch: [{ path: 'src/a.ts', content: 'export const a = 1;', blobHash: 'abc123' }],
      agent: primaryAgent as never,
      log: log as never,
      modelUsed: 'primary-model',
      primaryAgentAliasSetting: 'primary',
      fallbackAgent: fallbackAgent as never,
      fallbackModelUsed: 'fallback-model',
      fallbackAgentAliasSetting: 'fallback',
      branch: 'main'
    });

    assert.equal(result.success, false);
    assert.equal(result.stopProcessing, true);

    const state = await loadSummarizationRuntimeState();
    assert.equal(state.primary_quota_failures, 1);
    assert.equal(state.primary_quota_failures_by_alias.primary, 1);
    assert.equal(Object.keys(state.cooldowns).length, 1);
    assert.equal(state.warning?.mode, 'cooldown');
    assert.match(state.warning?.message || '', /fallback summarization failed/);
  });

  test('records cooldown and stops after fallback quota failure', async () => {
    const primaryAgent = createAgent('primary', 'primary-model', async () => ({
      success: false,
      response: '',
      modelUsed: 'primary-model',
      executionTimeMs: 1,
      error: 'insufficient quota'
    }));
    const fallbackAgent = createAgent('fallback', 'fallback-model', async () => ({
      success: false,
      response: '',
      modelUsed: 'fallback-model',
      executionTimeMs: 1,
      error: 'fallback quota exceeded'
    }));

    const result = await processSingleBatch({
      fullName: 'integry/propr',
      batch: [{ path: 'src/a.ts', content: 'export const a = 1;', blobHash: 'abc123' }],
      agent: primaryAgent as never,
      log: log as never,
      modelUsed: 'primary-model',
      primaryAgentAliasSetting: 'primary',
      fallbackAgent: fallbackAgent as never,
      fallbackModelUsed: 'fallback-model',
      fallbackAgentAliasSetting: 'fallback',
      branch: 'main'
    });

    assert.equal(result.success, false);
    assert.equal(result.stopProcessing, true);

    const state = await loadSummarizationRuntimeState();
    assert.equal(state.warning?.mode, 'cooldown');
    assert.equal(Object.keys(state.cooldowns).length, 1);
  });

  test('directory batch fallback tracks model-specific primary and fallback aliases', async () => {
    let primaryCalls = 0;
    let fallbackCalls = 0;
    const primaryAgent = createAgent('primary', 'primary-default', async (_prompt, options) => {
      primaryCalls++;
      assert.equal(options?.model, 'gpt-expensive');
      return {
        success: false,
        response: '',
        modelUsed: 'gpt-expensive',
        executionTimeMs: 1,
        error: 'insufficient quota'
      };
    });
    const fallbackAgent = createAgent('fallback', 'fallback-default', async (_prompt, options) => {
      fallbackCalls++;
      assert.equal(options?.model, 'gpt-cheap');
      return {
        success: true,
        response: JSON.stringify({
          summaries: [{ path: 'integry/propr/src', summary: 'Contains source modules and shared helpers.' }]
        }),
        modelUsed: 'gpt-cheap',
        executionTimeMs: 1
      };
    });

    const result = await processDirectoryBatch({
      directories: [{
        dirPath: 'integry/propr/src',
        childFiles: [{ path: 'integry/propr/src/a.ts', summary: 'Exports A.' }],
        childDirs: [],
        newHash: 'hash-a'
      }],
      agent: primaryAgent as never,
      log: log as never,
      modelUsed: 'gpt-expensive',
      primaryAgentAliasSetting: 'primary:gpt-expensive',
      fallbackAgent: fallbackAgent as never,
      fallbackModelUsed: 'gpt-cheap',
      fallbackAgentAliasSetting: 'fallback:gpt-cheap',
      fullName: 'integry/propr',
      branch: 'main'
    });

    assert.equal(result.fallbackUsed, true);
    assert.equal(result.stopProcessing, false);
    assert.equal(result.primaryAgentAlias, 'primary:gpt-expensive');
    assert.equal(result.fallbackAgentAlias, 'fallback:gpt-cheap');
    assert.equal(result[0].summary, 'Contains source modules and shared helpers.');
    assert.equal(primaryCalls, 1);
    assert.equal(fallbackCalls, 1);

    const state = await loadSummarizationRuntimeState();
    assert.equal(state.primary_quota_failures_by_alias['primary:gpt-expensive'], 1);
  });

  test('directory batch records cooldown and stops after fallback quota failure', async () => {
    const primaryAgent = createAgent('primary', 'primary-model', async () => ({
      success: false,
      response: '',
      modelUsed: 'primary-model',
      executionTimeMs: 1,
      error: 'primary quota exceeded'
    }));
    const fallbackAgent = createAgent('fallback', 'fallback-model', async () => ({
      success: false,
      response: '',
      modelUsed: 'fallback-model',
      executionTimeMs: 1,
      error: 'fallback quota exceeded'
    }));

    const result = await processDirectoryBatch({
      directories: [{
        dirPath: 'integry/propr/src',
        childFiles: [{ path: 'integry/propr/src/a.ts', summary: 'Exports A.' }],
        childDirs: [],
        newHash: 'hash-a'
      }],
      agent: primaryAgent as never,
      log: log as never,
      modelUsed: 'primary-model',
      primaryAgentAliasSetting: 'primary:model-a',
      fallbackAgent: fallbackAgent as never,
      fallbackModelUsed: 'fallback-model',
      fallbackAgentAliasSetting: 'fallback:model-b',
      fullName: 'integry/propr',
      branch: 'main'
    });

    assert.equal(result.fallbackUsed, false);
    assert.equal(result.stopProcessing, true);

    const state = await loadSummarizationRuntimeState();
    assert.equal(state.warning?.mode, 'cooldown');
    assert.equal(state.warning?.primary_agent_alias, 'primary:model-a');
    assert.equal(state.warning?.fallback_agent_alias, 'fallback:model-b');
    assert.equal(Object.keys(state.cooldowns).length, 1);
  });

  describe('provider-reported cost in llm_logs', () => {
    const file = { path: 'src/a.ts', content: 'export const a = 1;', blobHash: 'cost-hash' };
    const directory = {
      dirPath: 'integry/propr/src',
      childFiles: [{ path: 'integry/propr/src/a.ts', summary: 'Exports A.' }],
      childDirs: [],
      newHash: 'hash-cost'
    };
    const fileSummary = JSON.stringify({ summaries: [{ path: 'src/a.ts', summary: 'Exports the A helper used by the app.' }] });
    const directorySummary = JSON.stringify({ summaries: [{ path: directory.dirPath, summary: 'Contains source modules.' }] });
    const unlistedModel = 'opencode-litellm/custom-model';
    const latestLog = () => db('llm_logs').orderBy('log_id', 'desc').first();

    function beginCostRoute(members: Array<ReturnType<typeof createAgent>>) {
      return createSyntheticSession({
        syntheticId: 'bbbbbbbb-aaaa-4bbb-8bbb-bbbbbbbbbbbb',
        alias: 'cost-pool',
        members: members.map((agent, index) => ({
          id: index === 0 ? '33333333-3333-4333-8333-333333333333' : '44444444-4444-8444-8444-444444444444',
          agent,
          model: agent.config.defaultModel,
          priority: index === 0 ? 100 : 0
        }))
      });
    }

    for (const [caller, response] of [
      ['file batch', fileSummary],
      ['directory batch', directorySummary],
      ['keyword extraction', JSON.stringify({ primary: ['helper'], alternatives: [] })],
      ['semantic scoring', JSON.stringify({ files: [{ path: 'src/a.ts', score: 0.9 }] })]
    ]) {
      test(`${caller} logs the total across physical failover attempts`, async () => {
        const failed = createAgent('cost-first', unlistedModel, async () => ({
          success: false, response: '', modelUsed: unlistedModel, executionTimeMs: 1,
          error: 'provider unavailable', providerCostUsd: 0.25
        }));
        const succeeded = createAgent('cost-second', unlistedModel, async () => ({
          success: true, response, modelUsed: unlistedModel, executionTimeMs: 1, providerCostUsd: 0.5
        }));
        const routingSession = beginCostRoute([failed, succeeded]);
        const virtual = createAgent('cost-pool', 'smart', async () => {
          throw new Error('synthetic facade should not be invoked directly');
        });
        const routeOptions = { agent: virtual as never, routingSession };
        const batchOptions = {
          ...routeOptions, log: log as never, fullName: 'integry/propr', branch: 'main',
          modelUsed: 'smart', primaryAgentAliasSetting: 'cost-pool'
        };

        switch (caller) {
          case 'file batch':
            await processSingleBatch({ ...batchOptions, batch: [file] });
            break;
          case 'directory batch':
            await processDirectoryBatch({ ...batchOptions, directories: [directory] });
            break;
          case 'keyword extraction':
            await extractKeywordsWithLLM('Update the A helper', routeOptions);
            break;
          case 'semantic scoring':
            await db('file_summaries').insert({
              path: 'integry/propr/src/a.ts', branch: 'main', summary: 'Exports A.',
              commit_hash: 'cost-hash', model_used: 'index-model'
            });
            await scoreSemanticRelevance('Update the A helper', {
              ...routeOptions, repoName: 'integry/propr', branch: 'main', modelId: 'cost-pool:smart'
            });
            break;
        }

        const llmLog = await latestLog();
        assert.equal(llmLog.success, 1);
        assert.equal(llmLog.agent_alias, 'cost-second');
        assert.equal(llmLog.cost_usd, 0.75);
      });
    }

    for (const firstAttempt of ['zero', 'missing', 'rejected']) {
      test(`routed cost coverage handles a ${firstAttempt} first attempt and resets on the next analyze call`, async () => {
        const failed = createAgent('cost-first', unlistedModel, async () => {
          if (firstAttempt === 'rejected') throw new Error('provider unavailable');
          return {
            success: false, response: '', modelUsed: unlistedModel, executionTimeMs: 1,
            error: 'provider unavailable', ...(firstAttempt === 'zero' && { providerCostUsd: 0 })
          };
        });
        const succeeded = createAgent('cost-second', unlistedModel, async () => ({
          success: true, response: fileSummary, modelUsed: unlistedModel, executionTimeMs: 1, providerCostUsd: 0
        }));
        const route = beginCostRoute([failed, succeeded]);

        const firstResult = await route.analyze('Generate a summary');
        assert.equal(firstResult.success, true);
        assert.equal(firstResult.providerCostUsd, firstAttempt === 'zero' ? 0 : undefined);
        const nextResult = await route.analyze('Generate another summary');
        assert.equal(nextResult.providerCostUsd, 0);
      });
    }

    function pricedFailure(alias: string, providerCostUsd: number, error = 'provider unavailable') {
      return createAgent(alias, unlistedModel, async () => ({
        success: false, response: '', modelUsed: unlistedModel, executionTimeMs: 1, error, providerCostUsd
      }));
    }
    const virtualCostAgent = () => createAgent('cost-pool', 'smart', async () => {
      throw new Error('synthetic facade should not be invoked directly');
    });

    for (const caller of ['file batch', 'directory batch', 'keyword extraction', 'semantic scoring']) {
      test(`${caller} logs the known total when every routed member fails with a reported cost`, async () => {
        const routingSession = beginCostRoute([pricedFailure('cost-first', 0.25), pricedFailure('cost-second', 0.5)]);
        const routeOptions = { agent: virtualCostAgent() as never, routingSession };
        const batchOptions = {
          ...routeOptions, log: log as never, fullName: 'integry/propr', branch: 'main',
          modelUsed: 'smart', primaryAgentAliasSetting: 'cost-pool'
        };

        switch (caller) {
          case 'file batch':
            assert.equal((await processSingleBatch({ ...batchOptions, batch: [file] })).success, false);
            break;
          case 'directory batch':
            await processDirectoryBatch({ ...batchOptions, directories: [directory] });
            break;
          case 'keyword extraction':
            await extractKeywordsWithLLM('Update the A helper', routeOptions);
            break;
          case 'semantic scoring':
            await db('file_summaries').insert({
              path: 'integry/propr/src/a.ts', branch: 'main', summary: 'Exports A.',
              commit_hash: 'cost-hash', model_used: 'index-model'
            });
            await scoreSemanticRelevance('Update the A helper', {
              ...routeOptions, repoName: 'integry/propr', branch: 'main', modelId: 'cost-pool:smart'
            });
            break;
        }

        const llmLog = await latestLog();
        assert.equal(llmLog.success, 0);
        assert.equal(llmLog.agent_alias, 'cost-second');
        assert.equal(llmLog.cost_usd, 0.75);
      });

      if (!caller.endsWith('batch')) continue;
      test(`${caller} adds a priced fallback to the cost of an exhausted route`, async () => {
        // A retryable-looking failure reason must not turn the spent route into an unknown total.
        const routingSession = beginCostRoute([
          pricedFailure('cost-first', 0.25, 'provider timeout'), pricedFailure('cost-second', 0.5, 'provider timeout')
        ]);
        const fallback = createAgent('fallback', unlistedModel, async () => ({
          success: true, response: caller === 'file batch' ? fileSummary : directorySummary,
          modelUsed: unlistedModel, executionTimeMs: 1, providerCostUsd: 0.125
        }));
        const batchOptions = {
          agent: virtualCostAgent() as never, routingSession, log: log as never, fullName: 'integry/propr', branch: 'main',
          modelUsed: 'smart', primaryAgentAliasSetting: 'cost-pool',
          fallbackAgent: fallback as never, fallbackModelUsed: unlistedModel, fallbackAgentAliasSetting: 'fallback'
        };

        const result = caller === 'file batch'
          ? await processSingleBatch({ ...batchOptions, batch: [file] })
          : await processDirectoryBatch({ ...batchOptions, directories: [directory] });

        assert.equal(result.fallbackUsed, true);
        const llmLog = await latestLog();
        assert.equal(llmLog.success, 1);
        assert.equal(llmLog.agent_alias, 'fallback');
        assert.equal(llmLog.cost_usd, 0.875);
      });
    }

    for (const unpriced of ['missing', 'rejected']) {
      test(`route exhaustion carries no cost when an attempt's cost is ${unpriced}`, async () => {
        const unknown = createAgent('cost-second', unlistedModel, async () => {
          if (unpriced === 'rejected') throw new Error('provider unavailable');
          return { success: false, response: '', modelUsed: unlistedModel, executionTimeMs: 1, error: 'provider unavailable' };
        });
        const route = beginCostRoute([pricedFailure('cost-first', 0.25), unknown]);

        await assert.rejects(route.analyze('Generate a summary'), (error: { name?: string; providerCostUsd?: number }) => {
          assert.equal(error.name, 'SyntheticPoolExhaustedError');
          assert.equal(error.providerCostUsd, undefined);
          return true;
        });
        // No attempt runs on an already exhausted route, so no spend is reported.
        await assert.rejects(route.analyze('Generate another summary'), (error: { providerCostUsd?: number; analysisAttempts?: number }) => {
          assert.equal(error.providerCostUsd, undefined);
          assert.equal(error.analysisAttempts, 0);
          return true;
        });
      });
    }

    test('route exhaustion carries the total of fully priced attempts, including zero', async () => {
      const route = beginCostRoute([pricedFailure('cost-first', 0), pricedFailure('cost-second', 0)]);
      await assert.rejects(route.analyze('Generate a summary'), (error: { providerCostUsd?: number }) => {
        assert.equal(error.providerCostUsd, 0);
        return true;
      });
    });

    function capacityWait() {
      return Object.assign(new Error("Timed out waiting for agent capacity: 'cost-second' stayed at its ceiling"), { name: 'AgentCapacityWaitTimeoutError' });
    }

    for (const waitAt of ['selection', 'admission']) {
      test(`a capacity wait at ${waitAt} carries the cost of the priced attempts before it`, async () => {
        const waiting = createAgent('cost-second', unlistedModel, async () => { throw capacityWait(); });
        const route = beginCostRoute([pricedFailure('cost-first', 0.25), waiting]);
        const raised = capacityWait();
        if (waitAt === 'selection') {
          const select = route.select.bind(route);
          let selections = 0;
          route.select = async () => {
            if (++selections > 1) throw raised;
            return select();
          };
        }

        await assert.rejects(route.analyze('Generate a summary'), (error: Error & { providerCostUsd?: number; analysisAttempts?: number }) => {
          if (waitAt === 'selection') assert.equal(error, raised);
          assert.equal(error.name, 'AgentCapacityWaitTimeoutError');
          assert.equal(error.analysisAttempts, 1);
          assert.equal(error.providerCostUsd, 0.25);
          return true;
        });
      });
    }

    test('a capacity wait before the first attempt carries no spend', async () => {
      const waiting = createAgent('cost-first', unlistedModel, async () => { throw capacityWait(); });
      await assert.rejects(beginCostRoute([waiting]).analyze('Generate a summary'), (error: Error & { providerCostUsd?: number; analysisAttempts?: number }) => {
        assert.equal(error.name, 'AgentCapacityWaitTimeoutError');
        assert.equal(error.analysisAttempts, 0);
        assert.equal(error.providerCostUsd, undefined);
        return true;
      });
    });

    test('a capacity wait returned as a failed result keeps the cost of the priced attempts before it', async () => {
      const waiting = createAgent('cost-second', unlistedModel, async () => ({
        success: false, response: '', modelUsed: unlistedModel, executionTimeMs: 1, error: "Waiting for agent capacity: 'cost-second' at its ceiling"
      }));
      const result = await beginCostRoute([pricedFailure('cost-first', 0.25), waiting]).analyze('Generate a summary');
      assert.equal(result.success, false);
      assert.equal(result.providerCostUsd, 0.25);
    });

    for (const caller of ['file batch', 'directory batch']) {
      for (const waitAfter of ['a priced attempt', 'no attempt']) {
        test(`${caller} keeps the known total when a capacity wait follows ${waitAfter}`, async () => {
          let calls = 0;
          const second = createAgent('cost-second', unlistedModel, async () => {
            if (++calls === 1) throw capacityWait();
            return {
              success: true, response: caller === 'file batch' ? fileSummary : directorySummary,
              modelUsed: unlistedModel, executionTimeMs: 1, providerCostUsd: 0.5
            };
          });
          const members = waitAfter === 'a priced attempt' ? [pricedFailure('cost-first', 0.25), second] : [second];
          const batchOptions = {
            agent: virtualCostAgent() as never, routingSession: beginCostRoute(members), log: log as never,
            fullName: 'integry/propr', branch: 'main', modelUsed: 'smart', primaryAgentAliasSetting: 'cost-pool'
          };

          const result = caller === 'file batch'
            ? await processSingleBatch({ ...batchOptions, batch: [file] })
            : await processDirectoryBatch({ ...batchOptions, directories: [directory] });

          assert.equal(result.fallbackUsed, false);
          assert.equal(calls, 2);
          const llmLog = await latestLog();
          assert.equal(llmLog.success, 1);
          assert.equal(llmLog.cost_usd, waitAfter === 'a priced attempt' ? 0.75 : 0.5);
        });
      }
    }

    for (const caller of ['file batch', 'directory batch']) {
      test(`${caller} ignores a capacity wait raised by a direct agent before its first attempt`, async () => {
        let calls = 0;
        const primary = createAgent('primary', unlistedModel, async () => {
          if (++calls === 1) throw capacityWait();
          return {
            success: true, response: caller === 'file batch' ? fileSummary : directorySummary,
            modelUsed: unlistedModel, executionTimeMs: 1, providerCostUsd: 0.5
          };
        });
        const batchOptions = {
          fullName: 'integry/propr', agent: primary as never, log: log as never,
          modelUsed: unlistedModel, primaryAgentAliasSetting: 'primary', branch: 'main'
        };

        const result = caller === 'file batch'
          ? await processSingleBatch({ ...batchOptions, batch: [file] })
          : await processDirectoryBatch({ ...batchOptions, directories: [directory] });

        assert.equal(result.fallbackUsed, false);
        assert.equal(calls, 2);
        assert.equal((await latestLog()).cost_usd, 0.5);
      });

      // OpenCodeAgent.analyze catches the admission error and returns it as a failed
      // result. The batch does not retry that message, so the wait ends the batch;
      // the priced attempt before it must still be logged.
      test(`${caller} keeps the cost of a priced attempt when a direct agent then returns a capacity wait`, async () => {
        let calls = 0;
        const primary = createAgent('primary', unlistedModel, async () => (++calls === 1
          ? { success: true, response: '', modelUsed: unlistedModel, executionTimeMs: 1, providerCostUsd: 0.25 }
          : { success: false, response: '', modelUsed: unlistedModel, executionTimeMs: 1, error: capacityWait().message }));
        const batchOptions = {
          fullName: 'integry/propr', agent: primary as never, log: log as never,
          modelUsed: unlistedModel, primaryAgentAliasSetting: 'primary', branch: 'main'
        };

        if (caller === 'file batch') await processSingleBatch({ ...batchOptions, batch: [file] });
        else await processDirectoryBatch({ ...batchOptions, directories: [directory] });

        assert.equal(calls, 2);
        const llmLog = await latestLog();
        assert.equal(llmLog.success, 0);
        assert.equal(llmLog.cost_usd, 0.25);
      });
    }

    test('a capacity wait returned by a direct agent does not invalidate the priced retry after it', async () => {
      const tracker = createProviderCostTracker();
      await analyzeWithProviderCost(tracker, async () => ({ success: false, response: '', modelUsed: unlistedModel, executionTimeMs: 1, error: capacityWait().message }));
      assert.equal(trackedProviderCost(tracker), undefined);
      await analyzeWithProviderCost(tracker, async () => ({ success: true, response: '', modelUsed: unlistedModel, executionTimeMs: 1, providerCostUsd: 0.5 }));
      assert.equal(trackedProviderCost(tracker), 0.5);
    });

    test('a direct failed result that is not a capacity wait still leaves the total unknown', async () => {
      const tracker = createProviderCostTracker();
      await analyzeWithProviderCost(tracker, async () => ({ success: false, response: '', modelUsed: unlistedModel, executionTimeMs: 1, error: 'provider returned 500' }));
      await analyzeWithProviderCost(tracker, async () => ({ success: true, response: '', modelUsed: unlistedModel, executionTimeMs: 1, providerCostUsd: 0.5 }));
      assert.equal(trackedProviderCost(tracker), undefined);
    });

    test('a routed capacity result without a total stays unknown: an unpriced attempt ran before it', async () => {
      const tracker = createProviderCostTracker();
      await analyzeWithProviderCost(tracker, async () => ({ success: false, response: '', modelUsed: unlistedModel, executionTimeMs: 1, error: capacityWait().message }), true);
      await analyzeWithProviderCost(tracker, async () => ({ success: true, response: '', modelUsed: unlistedModel, executionTimeMs: 1, providerCostUsd: 0.5 }), true);
      assert.equal(trackedProviderCost(tracker), undefined);
    });

    test('file batch sums the cost of every retry and the fallback', async () => {
      const primaryAgent = createAgent('primary', 'opencode-litellm/custom-model', async () => ({
        success: true, response: '', modelUsed: 'opencode-litellm/custom-model', executionTimeMs: 1, providerCostUsd: 0.01
      }));
      const fallbackAgent = createAgent('fallback', 'fallback-model', async () => ({
        success: true, response: fileSummary, modelUsed: 'fallback-model', executionTimeMs: 1, providerCostUsd: 0.02
      }));

      const result = await processSingleBatch({
        fullName: 'integry/propr', batch: [file], agent: primaryAgent as never, log: log as never,
        modelUsed: 'opencode-litellm/custom-model', primaryAgentAliasSetting: 'primary',
        fallbackAgent: fallbackAgent as never, fallbackModelUsed: 'fallback-model', fallbackAgentAliasSetting: 'fallback',
        branch: 'main'
      });

      assert.equal(result.fallbackUsed, true);
      const llmLog = await latestLog();
      assert.equal(llmLog.cost_usd, 0.05);
    });

    test('file batch does not store a partial sum when one call reports no cost', async () => {
      let calls = 0;
      const primaryAgent = createAgent('primary', 'opencode-litellm/custom-model', async () => ({
        success: true,
        response: calls++ === 0 ? '' : fileSummary,
        modelUsed: 'opencode-litellm/custom-model',
        executionTimeMs: 1,
        ...(calls === 1 && { providerCostUsd: 0.01 })
      }));

      const result = await processSingleBatch({
        fullName: 'integry/propr', batch: [file], agent: primaryAgent as never, log: log as never,
        modelUsed: 'opencode-litellm/custom-model', primaryAgentAliasSetting: 'primary', branch: 'main'
      });

      assert.equal(result.success, true);
      assert.equal(calls, 2);
      const llmLog = await latestLog();
      assert.notEqual(llmLog.cost_usd, 0.01);
    });

    test('file batch leaves provider cost unknown when a rejected analysis is retried', async () => {
      let calls = 0;
      const primary = createAgent('primary', unlistedModel, async () => {
        if (++calls === 1) throw Object.assign(new Error('provider timed out'), { code: 'ETIMEDOUT' });
        return { success: true, response: fileSummary, modelUsed: unlistedModel, executionTimeMs: 1, providerCostUsd: 0.5 };
      });

      const result = await processSingleBatch({
        fullName: 'integry/propr', batch: [file], agent: primary as never, log: log as never,
        modelUsed: unlistedModel, primaryAgentAliasSetting: 'primary', branch: 'main'
      });

      assert.equal(result.success, true);
      assert.equal(calls, 2);
      assert.equal((await latestLog()).cost_usd, null);
    });

    test('directory batch leaves provider cost unknown when a routed analysis rejects before fallback', async () => {
      const primary = createAgent('cost-first', unlistedModel, async () => {
        throw new Error('provider unavailable');
      });
      const fallback = createAgent('fallback', unlistedModel, async () => ({
        success: true, response: directorySummary, modelUsed: unlistedModel, executionTimeMs: 1, providerCostUsd: 0.5
      }));

      const result = await processDirectoryBatch({
        directories: [directory], agent: primary as never, log: log as never,
        modelUsed: 'smart', primaryAgentAliasSetting: 'cost-pool', routingSession: beginCostRoute([primary]),
        fallbackAgent: fallback as never, fallbackModelUsed: unlistedModel, fallbackAgentAliasSetting: 'fallback',
        fullName: 'integry/propr', branch: 'main'
      });

      assert.equal(result.fallbackUsed, true);
      assert.ok(result[0].summary);
      assert.equal((await latestLog()).cost_usd, null);
    });

    test('directory batch persists an explicit zero cost', async () => {
      const agent = createAgent('primary', 'opencode-litellm/custom-model', async () => ({
        success: true,
        response: JSON.stringify({ summaries: [{ path: 'integry/propr/src', summary: 'Contains source modules.' }] }),
        modelUsed: 'opencode-litellm/custom-model',
        executionTimeMs: 1,
        providerCostUsd: 0
      }));

      await processDirectoryBatch({
        directories: [directory], agent: agent as never, log: log as never,
        modelUsed: 'opencode-litellm/custom-model', primaryAgentAliasSetting: 'primary',
        fullName: 'integry/propr', branch: 'main'
      });

      const llmLog = await latestLog();
      assert.equal(llmLog.cost_usd, 0);
    });

    test('keyword extraction persists the provider cost of a failed call', async () => {
      const agent = createAgent('keyword-agent', 'opencode-litellm/custom-model', async (_prompt, options) => {
        assert.equal(options?.suppressLlmLog, true);
        return {
          success: false, response: '', modelUsed: 'opencode-litellm/custom-model', executionTimeMs: 1,
          error: 'provider unavailable', providerCostUsd: 1.25
        };
      });

      await extractKeywordsWithLLM('Fix the authentication failure', { agent: agent as never });

      const llmLog = await latestLog();
      assert.equal(llmLog.success, 0);
      assert.equal(llmLog.cost_usd, 1.25);
    });
  });
});
