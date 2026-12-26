import { after, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Redis } from 'ioredis';

// Keep metrics and progress entirely local: no live Redis, model or Git remote.
const actualMetrics = await import('../packages/core/src/services/relevance/summaryMinerMetrics.js');
mock.module('../packages/core/src/services/relevance/summaryMinerMetrics.js', {
  namedExports: { ...actualMetrics, logSummarizationCall: async () => undefined },
});
const { db, closeConnection, runMigrations } = await import('../packages/core/src/db/connection.js');
const { AgentRegistry } = await import('../packages/core/src/agents/AgentRegistry.js');
const { saveSummarizationSettings, recordPrimarySummarizationQuotaFailure } = await import('../packages/core/src/config/configManager.js');
const { indexRepo } = await import('../packages/core/src/services/relevance/summaryMiner.js');
const { requestIndexingCancellation, isIndexingCancelled, getIndexingProgress } = await import('../packages/core/src/services/relevance/indexingCancellation.js');
const { finishRepositoryIndexing, updateRepositoryStatus, getDirectorySummary } = await import('../packages/core/src/services/relevance/summaryMinerQueries.js');
const { getEventPublisher } = await import('../packages/core/src/utils/eventPublisher.js');

const repository = 'fixture/indexing';
const branch = 'main';
const flags = new Map<string, string>();
const phases: string[] = [];

before(async () => { await runMigrations(); });
after(async () => { await closeConnection(); mock.restoreAll(); });
beforeEach(async t => {
  flags.clear();
  phases.length = 0;
  t.mock.method(Redis.prototype, 'get', async (key: string) => flags.get(key) ?? null);
  t.mock.method(Redis.prototype, 'set', async (key: string, value: string) => { flags.set(key, String(value)); return 'OK'; });
  t.mock.method(Redis.prototype, 'del', async (key: string) => Number(flags.delete(key)));
  t.mock.method(getEventPublisher(), 'publishIndexingUpdate', async (event: { phase: string }) => { phases.push(event.phase); });
  await db('file_summaries').delete();
  await db('directory_summaries').delete();
  await db('repositories').delete();
  await db('system_configs').where({ key: 'summarization_runtime_state' }).delete();
  await saveSummarizationSettings({ enabled: true, agent_alias: 'fixture', fallback_agent_alias: '', custom_prompt: '' });
});

function localRepository(t: import('node:test').TestContext, files: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'propr-summary-cancel-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), `contents of ${file}`);
  }
  const commit = () => {
    git('add', '-A'); git('commit', '-qm', 'Fixture commit');
    git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'));
  };
  commit();
  return { root, commit };
}

type Phase = 'batch_summarization' | 'directory_aggregation';
function installFakeAgent(t: import('node:test').TestContext, onCall?: (phase: Phase, call: number) => Promise<boolean | void>) {
  const calls: Phase[] = [];
  const registry = AgentRegistry.getInstance();
  const agent = {
    config: { id: 'fixture', alias: 'fixture', type: 'codex', enabled: true, defaultModel: 'fixture-model', supportedModels: ['fixture-model'] },
    analyze: async (prompt: string, options: { metadata: { phase: Phase } }) => {
      const phase = options.metadata.phase;
      calls.push(phase);
      if (await onCall?.(phase, calls.length) === false) return { success: false, response: '', error: 'insufficient quota', executionTimeMs: 1, providerCostUsd: 0 };
      const summaries = phase === 'batch_summarization'
        ? [...prompt.matchAll(/^--- START (.+) ---$/gm)].map(match => ({ path: match[1], summary: `file ${match[1]}` }))
        : [...prompt.matchAll(/^--- DIRECTORY: (.+) ---\n([\s\S]*?)^--- END DIRECTORY ---$/gm)].map(match => ({ path: match[1], summary: `directory ${match[1]} ${match[2].trim()}` }));
      assert.ok(summaries.length > 0);
      return { success: true, response: JSON.stringify({ summaries }), executionTimeMs: 1, providerCostUsd: 0 };
    },
  };
  t.mock.method(registry, 'ensureInitialized', async () => undefined);
  t.mock.method(registry, 'getAgentByAlias', (alias: string) => {
    assert.ok(['fixture', 'fallback'].includes(alias));
    return alias === 'fixture' ? agent : { ...agent, config: { ...agent.config, alias: 'fallback', id: 'fallback' } };
  });
  return calls;
}

async function run(root: string) { await indexRepo(root, { fullName: repository, branch, ignoreCooldown: true }); }
async function stop() {
  await requestIndexingCancellation(repository, branch);
  await updateRepositoryStatus(repository, 'idle', branch);
}
async function assertStopped() {
  const row = await db('repositories').where({ full_name: repository, branch }).first();
  assert.equal(row.indexing_status, 'idle');
  assert.equal(await isIndexingCancelled(repository, branch), false);
  assert.equal(await getIndexingProgress(repository, branch), null);
  assert.equal(phases.at(-1), 'idle');
  assert.equal(phases.includes('completed'), false);
}

test('parent summary and hash exclude deleted directories immediately; no repair pass needed', async t => {
  const { root, commit } = localRepository(t, ['parent/keep/a.ts', 'parent/removed/b.ts']);
  const calls = installFakeAgent(t);
  await run(root);
  assert.match((await getDirectorySummary(`${repository}/parent`, branch))!.summary, /removed/);
  rmSync(join(root, 'parent/removed'), { recursive: true }); commit();
  await run(root);
  const incremental = await getDirectorySummary(`${repository}/parent`, branch);
  assert.ok(incremental);
  assert.doesNotMatch(incremental.summary, /removed/);
  assert.equal(await getDirectorySummary(`${repository}/parent/removed`, branch), null);
  calls.length = 0;
  await run(root);
  assert.deepEqual(calls, [], 'unchanged re-index must issue no extra model calls');
  await db('file_summaries').where({ branch }).delete();
  await db('directory_summaries').where({ branch }).delete();
  await run(root);
  const fresh = await getDirectorySummary(`${repository}/parent`, branch);
  assert.equal(fresh?.hash, incremental.hash);
  assert.equal(fresh?.summary, incremental.summary);
  // Removing the final tracked file also invalidates the previously stored root.
  rmSync(join(root, 'parent/keep'), { recursive: true }); commit();
  calls.length = 0;
  await run(root);
  assert.deepEqual(calls, []);
  assert.equal((await db('directory_summaries').where({ branch })).length, 0);
});

test('stop during directory model call preserves prior file summaries and makes no further calls', async t => {
  const { root } = localRepository(t, ['one/a.ts', 'two/b.ts']);
  let stopped = false;
  const calls = installFakeAgent(t, async phase => {
    assert.equal(stopped, false, 'no model calls after cancellation');
    if (phase === 'directory_aggregation') { stopped = true; await stop(); }
  });
  await run(root);
  assert.deepEqual(calls, ['batch_summarization', 'directory_aggregation']);
  assert.equal((await db('file_summaries').where({ branch })).length, 2);
  await assertStopped();
});

test('stop during final file model call never begins directory aggregation or publishes completed', async t => {
  const { root } = localRepository(t, ['one/a.ts']);
  const calls = installFakeAgent(t, async () => { await stop(); });
  await run(root);
  assert.deepEqual(calls, ['batch_summarization']);
  assert.equal((await db('directory_summaries').where({ branch })).length, 0);
  await assertStopped();
});

test('stop concurrent with failed model response never starts a fallback or retry', async t => {
  await saveSummarizationSettings({ enabled: true, agent_alias: 'fixture', fallback_agent_alias: 'fallback', custom_prompt: '' });
  const { root } = localRepository(t, ['one/a.ts', 'two/b.ts']);
  const calls = installFakeAgent(t, async phase => {
    if (phase === 'directory_aggregation') { await stop(); return false; }
  });
  await run(root);
  assert.deepEqual(calls, ['batch_summarization', 'directory_aggregation']);
  await assertStopped();
});

test('directory-only indexing also honours stop with all previous file summaries retained', async t => {
  const { root } = localRepository(t, ['one/a.ts', 'two/b.ts']);
  let cancelDirectories = false;
  const calls = installFakeAgent(t, async phase => {
    if (cancelDirectories && phase === 'directory_aggregation') await stop();
  });
  await run(root);
  await db('directory_summaries').where({ path: `${repository}/one`, branch }).delete();
  calls.length = 0;
  phases.length = 0;
  cancelDirectories = true;
  await run(root);
  assert.deepEqual(calls, ['directory_aggregation']);
  assert.equal((await db('file_summaries').where({ branch })).length, 2);
  await assertStopped();
});

test('stop while agent setup is awaited does not delete previous file summaries', async t => {
  const { root, commit } = localRepository(t, ['one/a.ts', 'two/b.ts']);
  const calls = installFakeAgent(t);
  await run(root);
  const previousFiles = await db('file_summaries').where({ branch }).orderBy('path');
  rmSync(join(root, 'two'), { recursive: true }); commit();
  calls.length = 0;
  phases.length = 0;
  t.mock.method(AgentRegistry.getInstance(), 'ensureInitialized', async () => { await stop(); });
  await run(root);
  assert.deepEqual(calls, []);
  assert.deepEqual(await db('file_summaries').where({ branch }).orderBy('path'), previousFiles);
  await assertStopped();
});

test('stop at post-model quota bookkeeping does not save another file summary', async t => {
  const { root } = localRepository(t, ['one/a.ts']);
  await recordPrimarySummarizationQuotaFailure({ primaryAgentAlias: 'fixture' });
  let modelReturned = false;
  let stopPromise: Promise<void> | undefined;
  const calls = installFakeAgent(t, async phase => { if (phase === 'batch_summarization') modelReturned = true; });
  const hook = (query: { bindings?: unknown[] }) => {
    if (modelReturned && !stopPromise && query.bindings?.includes('summarization_runtime_state')) stopPromise = stop();
  };
  db.on('query', hook);
  try { await run(root); } finally { db.removeListener('query', hook); }
  assert.ok(stopPromise, 'fixture must reach quota bookkeeping after the model');
  await stopPromise;
  assert.deepEqual(calls, ['batch_summarization']);
  assert.equal((await db('file_summaries').where({ branch })).length, 0);
  await assertStopped();
});

test('stop arriving during error teardown settles idle rather than a failed queue job', async t => {
  const { root } = localRepository(t, ['one/a.ts']);
  const calls = installFakeAgent(t);
  t.mock.method(AgentRegistry.getInstance(), 'ensureInitialized', async () => { throw new Error('ordinary fixture setup failure'); });
  let requested = false;
  t.mock.method(Redis.prototype, 'del', async (key: string) => {
    if (!requested && key.startsWith('indexing:progress:')) { requested = true; await stop(); }
    return Number(flags.delete(key));
  });
  await run(root);
  assert.equal(requested, true);
  assert.deepEqual(calls, []);
  await assertStopped();
});

test('terminal write cannot replace an idle stop or change another branch', async () => {
  await updateRepositoryStatus(repository, 'indexing', branch);
  await updateRepositoryStatus(repository, 'idle', branch);
  await updateRepositoryStatus(repository, 'indexing', 'other');
  assert.equal(await finishRepositoryIndexing(repository, 'completed', branch, { hash: 'fixture-hash' }), false);
  assert.equal(await finishRepositoryIndexing(repository, 'failed', branch), false);
  const stopped = await db('repositories').where({ full_name: repository, branch }).first();
  assert.equal(stopped.indexing_status, 'idle');
  assert.equal(stopped.last_indexed_hash, null);
  assert.equal((await db('repositories').where({ full_name: repository, branch: 'other' }).first()).indexing_status, 'indexing');
});
