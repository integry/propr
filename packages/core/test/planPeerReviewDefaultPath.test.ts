import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { AgentRegistry } from '../src/agents/AgentRegistry.js';
import { DotAgent } from '../src/agents/impl/DotAgent.js';
import type { Agent, AgentConfig } from '../src/agents/types.js';
import type { DotAgentWorkState, DotAgentWorkSubmission } from '../src/agents/dot/DotAgentQueue.js';
import { db, closeConnection } from '../src/db/connection.js';
import { reviewPlanPanel } from '../src/services/taskPlanning/planPeerReview.js';

after(closeConnection);

const dotAlias = 'remote-review-worker';
const dotModel = 'dot-gpt-6.3-astra';
const codexModel = 'gpt-6.3-astra';
const claudeModel = 'claude-opus-5-6';
const answer = JSON.stringify({ score: 100, verdict: 'approve', findings: [] });
const config = (alias: string, type: AgentConfig['type'], model: string) => ({
  id: alias, alias, type, enabled: true, supportedModels: [model], defaultModel: model,
} as AgentConfig);

test('default panel rejects opaque Dot routes and authors, but accepts known distinct models and rejects changed identity', async t => {
  if (!await db.schema.hasTable('system_configs')) await db.schema.createTable('system_configs', table => {
    table.string('key').primary();
    table.text('value');
  });
  const dispatched: DotAgentWorkSubmission[] = [];
  const calls: string[] = [];
  let reported = claudeModel;
  const dot = new DotAgent(config(dotAlias, 'dot', dotModel), {
    queue: {
      enqueue: async work => { dispatched.push(work); },
      read: async id => ({
        ...dispatched.find(work => work.id === id), result: { status: 'succeeded', summary: answer },
      } as DotAgentWorkState),
      cancel: async () => true,
    },
    workerConfigured: () => true,
    now: Date.now,
    stopCheck: () => ({ check: async () => {}, close: async () => {} }),
    assertPolicy: async () => {},
    wait: async () => {},
  });
  const native = (alias: string, type: AgentConfig['type'], model: string) => ({
    config: config(alias, type, model),
    analyze: async () => {
      calls.push(alias);
      return { response: answer, success: true, modelUsed: alias === 'codex' ? codexModel : reported, executionTimeMs: 1 };
    },
  } as Agent);
  const agents = new Map<string, Agent>([[dotAlias, dot], ['codex', native('codex', 'codex', codexModel)], ['claude', native('claude', 'claude', claudeModel)]]);
  const registry = { ensureInitialized: async () => {}, getAgentByAlias: (alias: string) => agents.get(alias) } as AgentRegistry;
  t.mock.method(AgentRegistry, 'getInstance', () => registry);
  const input = {
    draftId: 'default-panel-fixture', repository: 'acme/repo', worktreePath: '', githubToken: '',
    brief: 'test', context: '', generationModel: `codex:${codexModel}`,
    authorModels: [`codex:${codexModel}`],
    plan: [{ id: 'one', title: 'One', body: 'Test', implementation: 'Write test' }],
  };

  const forward = await reviewPlanPanel({ ...input, settings: { planner_peer_review_models: [`${dotAlias}:${dotModel}`] } });
  assert.equal(dispatched.length, 0, 'must not dispatch the logical Dot model when its provider identity is unobservable');
  assert.match(JSON.stringify(forward.cycles), /No distinct reviewer/);
  // Other Dot analysis is deliberately unchanged and still dispatches the worker route.
  const ordinary = await dot.analyze('ordinary analysis', { repository: 'acme/repo', model: dotModel });
  assert.equal(ordinary.success, true);
  assert.equal(dispatched[0].model, codexModel);
  assert.equal(ordinary.modelUsed, dotModel);
  const reverse = await reviewPlanPanel({ ...input, authorModels: [`${dotAlias}:${ordinary.modelUsed}`],
    settings: { planner_peer_review_models: [`codex:${codexModel}`] } });
  assert.deepEqual(calls, [], 'cannot spend on a panel when authorship is opaque');
  assert.match(JSON.stringify(reverse.cycles), /authorship unavailable/);

  const mixed = { ...input, settings: { planner_peer_review_models: [`${dotAlias}:${dotModel}`, `claude:${claudeModel}`], planner_peer_review_panel_size: 1 } };
  const accepted = await reviewPlanPanel(mixed);
  assert.deepEqual(calls, ['claude']);
  assert.match(JSON.stringify(accepted.cycles), /"score":100/);
  assert.equal(dispatched.length, 1);
  reported = codexModel;
  const rerouted = await reviewPlanPanel(mixed);
  assert.match(JSON.stringify(rerouted.cycles), /Reviewer physical identity/);
  assert.doesNotMatch(JSON.stringify(rerouted.cycles), /"score":100/);
});
