import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import knex from 'knex';
import { closeConnection as closeApiDatabase, DotAgentQueue } from '@propr/core';
import { closeConnection as closeAgentDatabase } from '../../core/src/db/connection.js';
import { ExecutionAbortedError } from '../../core/src/claude/docker/dockerExecutionOwnership.js';
import { assertSupportedDotPolicy, DotAgent } from '../../core/src/agents/impl/DotAgent.js';
import type { RepositoryWorkflow } from '../../core/src/workflow/repositoryWorkflow.js';
import { up } from '../../core/src/db/migrations/20261216000000_create_dot_agent_work.js';
import { up as addPlanWorkspace } from '../../core/src/db/migrations/20261216010000_add_dot_plan_workspace.js';
import { up as addMergeSnapshot } from '../../core/src/db/migrations/20261216020000_add_dot_merge_snapshot.js';
import { up as addSubagentDefaults } from '../../core/src/db/migrations/20261216030000_add_dot_subagent_defaults.js';
import { up as addReviewWindow } from '../../core/src/db/migrations/20261217233000_add_dot_review_claim_window.js';
import { up as addPlanRefinement } from '../../core/src/db/migrations/20261218000500_add_dot_plan_refinement.js';
import { up as addPreviewImage } from '../../core/src/db/migrations/20261218020000_add_dot_preview_image_allowed.js';

/** A real Dot queue and agent, a temporary Git repository, and a separate fake MCP worker process. */
export async function startDotHandoff(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), 'propr-dot-handoff-'));
  const storage = () => knex({ client: 'better-sqlite3', connection: { filename: join(temp, 'db.sqlite') }, useNullAsDefault: true });
  const a = storage();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: temp, encoding: 'utf8' });
  await up(a);
  await addPlanWorkspace(a);
  await addMergeSnapshot(a);
  await addSubagentDefaults(a);
  await addReviewWindow(a);
  await addPlanRefinement(a);
  await addPreviewImage(a);
  git('init', '-q'); git('config', 'user.name', 'Dot test'); git('config', 'user.email', 'dot@example.invalid');
  writeFileSync(join(temp, 'notes.txt'), 'Before\n');
  mkdirSync(join(temp, '.propr'));
  const setupPath = join(temp, '.propr', 'setup.sh');
  const setupMarker = join(temp, '.propr', 'setup-ran');
  const setup = '#!/bin/sh\nprintf ran > "$(dirname "$0")/setup-ran"\n';
  writeFileSync(setupPath, setup, { mode: 0o755 });
  git('add', 'notes.txt', '.propr/setup.sh'); git('commit', '-qm', 'Fixture');
  git('config', 'core.excludesFile', '/dev/null');
  writeFileSync(join(temp, '.git', 'info', 'exclude'), 'db.sqlite*\n');
  const head = git('rev-parse', 'HEAD').trim();
  const queue = new DotAgentQueue(a);
  const repository = 'owner/notes';
  const model = 'dot-gpt-6.3-astra';
  const dotSubagentDefaults = { model: 'gpt-6.2-sol', reasoningEffort: 'ultra' } as const;
  const controls: { stopped: boolean; restrictPlanner: boolean | 'unknown' } = { stopped: false, restrictPlanner: false };
  const assertPolicy = () => assertSupportedDotPolicy(async () => {
    if (controls.restrictPlanner === 'unknown') throw new Error('Instance network policy unavailable.');
    return { mode: controls.restrictPlanner ? 'restricted' : 'open', enforced: controls.restrictPlanner, allow: [], ignoreRepositoryAllow: false };
  });
  const agent = new DotAgent({ id: 'dot-id', type: 'dot', alias: 'dot', enabled: true, configPath: '', dockerImage: '',
    supportedModels: [model], defaultModel: model, dotSubagentDefaults },
  { queue, workerConfigured: repo => repo === repository, now: Date.now, wait: signal => sleep(10, undefined, { signal }),
    assertPolicy,
    stopCheck: () => ({ check: async () => { if (controls.stopped) throw new ExecutionAbortedError(); }, close: async () => undefined }) });
  // The fake Dot worker owns a separate process, MCP server and SQLite connection.
  const worker = fork(new URL('./dotWorkerMcp.fixture.ts', import.meta.url), [join(temp, 'db.sqlite'), repository], {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const workerExit = once(worker, 'exit');
  t.after(async () => {
    if (worker.connected) worker.disconnect();
    await workerExit.catch(() => undefined);
    await Promise.all([a.destroy(), closeApiDatabase(), closeAgentDatabase()]);
    rmSync(temp, { recursive: true, force: true });
  });
  const [{ port }] = await Promise.race([
    once(worker, 'message', { signal: AbortSignal.timeout(60_000) }),
    workerExit.then(() => { throw new Error('Fake Dot worker stopped before startup'); }),
  ]);
  const call = async (name: string, args: object) => {
    const http = await fetch(`http://127.0.0.1:${port}/api/mcp`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const data = await http.text();
    const json = JSON.parse(http.headers.get('content-type')?.includes('text/event-stream')
      ? data.split('\n').find(line => line.startsWith('data:'))!.slice(5) : data);
    assert.ok(!json.error && !json.result.isError, data);
    return JSON.parse(json.result.content[0].text);
  };
  const claimWith = async (options: object) => {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const { assignment } = await call('claim_dot_work', { repository, ...options });
      if (assignment) return assignment;
      await sleep(10);
    }
    throw new Error('No assignment arrived');
  };
  const claim = (includePlanning = false, includeMergeConflicts = false, includeSubagentDefaults = true, reviewsOnly = false) =>
    claimWith({ includePlanning, includeMergeConflicts, ...(reviewsOnly && { reviewsOnly }), ...(includeSubagentDefaults && { includeSubagentDefaults }) });
  const patch = ['diff --git a/notes.txt b/notes.txt', '--- a/notes.txt', '+++ b/notes.txt', '@@ -1 +1 @@', '-Before', '+After', ''].join('\n');
  const workflow = (config: RepositoryWorkflow) => ({
    revision: head, fileRevision: head, baseBranch: 'main', config, timeoutMs: 600_000, maxParallelTasks: 1,
  });
  return {
    temp, a, git, setupPath, setupMarker, setup, head, queue, repository, model, dotSubagentDefaults,
    controls, assertPolicy, agent, call, claim, claimWith, patch, workflow,
  };
}
