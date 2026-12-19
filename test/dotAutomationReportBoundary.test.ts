import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import knex from 'knex';
import { DOT_AUTOMATION_REFUSAL } from '@propr/shared';
import type { AgentConfig } from '../packages/core/src/config/configManagerAgents.js';
import type { RepoToMonitor } from '../packages/core/src/config/configManager.js';
import { closeConnection } from '../packages/core/src/db/connection.js';
import { createAgentDefinition, updateAgentDefinition } from '../packages/core/src/services/agents/agentDefinitionStore.js';
import { storeUnclassifiedAgentRunReport } from '../packages/core/src/services/agents/agentRunReports.js';
import { claimAgentRunAction, createAgentRun, getAgentRunById, listAgentRuns, transitionAgentRun } from '../packages/core/src/services/agents/agentRunStore.js';
import { triggerAgentRun } from '../packages/core/src/services/agents/agentRunTrigger.js';
import { advanceAfterReport } from '../src/jobs/agentRuns/autonomy.js';

after(closeConnection);

const migrations = fileURLToPath(new URL('../packages/core/src/db/migrations/', import.meta.url));
const repository = 'fixture/widgets';
const ownerId = 'fixture-owner';
const model = 'dot-gpt-6.3-astra';
const dot: AgentConfig = {
  id: 'dot-fixture', type: 'dot', alias: 'dot', enabled: true, configPath: '', dockerImage: '',
  supportedModels: [model], defaultModel: model,
};

async function dryRunFixture(t: TestContext) {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => database.destroy());
  await database.raw('PRAGMA foreign_keys = ON');
  await database.migrate.latest({ directory: migrations });
  const deps = { database, now: () => Date.UTC(2026, 11, 18, 12) };
  const definition = await createAgentDefinition({
    ownerId, name: 'Widget report', prompt: 'Summarize the synthetic widget status.',
    repositories: [repository], autonomyMode: 'dry_run', agentAlias: dot.alias, modelName: model,
    capabilities: [], includePreviousReports: false,
  }, deps);
  return { ...deps, definition };
}

test('even a text-only manual Dot Dry Run is refused before a run receipt or Dot assignment', async t => {
  const { database, now, definition } = await dryRunFixture(t);
  assert.deepEqual(definition.capabilities, []);
  assert.deepEqual(definition.attachments, []);
  assert.equal(definition.includePreviousReports, false);
  await assert.rejects(triggerAgentRun({
    definition, trigger: 'manual', triggerSource: ownerId,
    gate: () => assert.fail('refusal must precede the cost gate'),
    admit: () => assert.fail('refusal must precede reserving a run'),
  }, {
    database, now, enqueue: () => assert.fail('refused runs must not be queued'),
    loadRepos: async () => ([{ id: 'fixture-repo', name: repository, enabled: true }] as RepoToMonitor[]),
    loadAgents: async () => [dot],
    loadSyntheticAgents: async () => [],
  }), { code: 'AGENT_INVALID', status: 400, message: DOT_AUTOMATION_REFUSAL });
  assert.equal((await listAgentRuns(definition.id, ownerId, {}, { database })).total, 0);
  assert.deepEqual(await database('dot_agent_work').select('id'), []);
});

test('stored Dry Run report stays report-only after the definition changes to Auto', async t => {
  const { definition, ...deps } = await dryRunFixture(t);
  // Exercise the real report receipt and lifecycle without dispatching Dot.
  const { run } = await createAgentRun({ definition, trigger: 'manual', triggerSource: ownerId }, deps);
  const running = await transitionAgentRun(run.id, ['queued'], 'running', {}, deps);
  assert.ok(running);
  const edited = await updateAgentDefinition(definition.id, ownerId, { autonomyMode: 'auto' }, deps);
  assert.equal(edited?.autonomyMode, 'auto');

  const text = 'Synthetic widget is ready.';
  const report = await storeUnclassifiedAgentRunReport(running, text, deps);
  assert.ok(report);
  assert.equal(report.autonomyMode, 'dry_run');
  assert.equal(report.definitionSnapshot?.autonomyMode, 'dry_run');
  assert.equal(await storeUnclassifiedAgentRunReport(running, 'Duplicate report.', deps), null);

  const completed = await advanceAfterReport(report, {
    transitionRun: (id, from, to, patch) => transitionAgentRun(id, from, to, patch, deps),
    startActing: async () => assert.fail('dry runs must not enqueue an action'),
    notifyAwaitingApproval: async () => assert.fail('dry runs must not request approval'),
    gate: async () => assert.fail('dry runs must not check action admission'),
  });
  assert.equal(completed?.state, 'completed');
  assert.equal(completed.report, text);
  assert.equal(completed.actionTaskId, null);
  assert.equal(await claimAgentRunAction(run.id, 'unexpected-action', deps), null);
  assert.equal(await storeUnclassifiedAgentRunReport(running, 'Late report.', deps), null);
});

test('a Dry Run cancellation wins over a late text report', async t => {
  const { definition, ...deps } = await dryRunFixture(t);
  const { run } = await createAgentRun({ definition, trigger: 'manual', triggerSource: ownerId }, deps);
  const running = await transitionAgentRun(run.id, ['queued'], 'running', {}, deps);
  assert.ok(running);
  assert.equal((await transitionAgentRun(run.id, ['running'], 'cancelled', {}, deps))?.state, 'cancelled');

  assert.equal(await storeUnclassifiedAgentRunReport(running, 'Late report.', deps), null);
  const stored = await getAgentRunById(run.id, deps);
  assert.equal(stored?.state, 'cancelled');
  assert.equal(stored.report, null);
  assert.equal(stored.reportedAt, null);
  assert.equal(stored.actionTaskId, null);
});
