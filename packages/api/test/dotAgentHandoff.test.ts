import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import knex from 'knex';
import { closeConnection as closeApiDatabase, DotAgentQueue } from '@propr/core';
import { closeConnection as closeAgentDatabase } from '../../core/src/db/connection.js';
import { ExecutionAbortedError } from '../../core/src/claude/docker/dockerExecutionOwnership.js';
import { assertSupportedDotPolicy, DotAgent } from '../../core/src/agents/impl/DotAgent.js';
import { RunCostGuard, runWithRunCostGuard } from '../../core/src/budget/runCostGuard.js';
import { executeWithNetworkPolicy } from '../../core/src/network/egressExecution.js';
import type { RepositoryWorkflow } from '../../core/src/workflow/repositoryWorkflow.js';
import { executeWithRepositoryWorkflow, repositoryWorkflowExecution } from '../../core/src/workflow/workflowExecution.js';
import { up } from '../../core/src/db/migrations/20261216000000_create_dot_agent_work.js';
import { up as addPlanWorkspace } from '../../core/src/db/migrations/20261216010000_add_dot_plan_workspace.js';
import { up as addMergeSnapshot } from '../../core/src/db/migrations/20261216020000_add_dot_merge_snapshot.js';
import { up as addSubagentDefaults } from '../../core/src/db/migrations/20261216030000_add_dot_subagent_defaults.js';
import { up as addReviewWindow } from '../../core/src/db/migrations/20261217233000_add_dot_review_claim_window.js';
import { performConflictResolution } from '../../core/src/git/conflictResolution.js';
import { captureDotMergeSnapshot, bindDotMergeCarrier } from '../../core/src/agents/dot/dotMergeSnapshot.js';

test('ProPR agent and MCP worker hand off a patch, review, plan and merge resolution using the real queue', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'propr-dot-handoff-'));
  const storage = () => knex({ client: 'better-sqlite3', connection: { filename: join(temp, 'db.sqlite') }, useNullAsDefault: true });
  const a = storage();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: temp, encoding: 'utf8' });
  await up(a);
  await addPlanWorkspace(a);
  await addMergeSnapshot(a);
  await addSubagentDefaults(a);
  await addReviewWindow(a);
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
  let stopped = false;
  let restrictPlanner: boolean | 'unknown' = false;
  const assertPolicy = () => assertSupportedDotPolicy(async () => {
    if (restrictPlanner === 'unknown') throw new Error('Instance network policy unavailable.');
    return { mode: restrictPlanner ? 'restricted' : 'open', enforced: restrictPlanner, allow: [], ignoreRepositoryAllow: false };
  });
  const agent = new DotAgent({ id: 'dot-id', type: 'dot', alias: 'dot', enabled: true, configPath: '', dockerImage: '',
    supportedModels: [model], defaultModel: model, dotSubagentDefaults },
  { queue, workerConfigured: repo => repo === repository, now: Date.now, wait: signal => sleep(10, undefined, { signal }),
    assertPolicy,
    stopCheck: () => ({ check: async () => { if (stopped) throw new ExecutionAbortedError(); }, close: async () => undefined }) });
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
  const claim = async (includePlanning = false, includeMergeConflicts = false, includeSubagentDefaults = true, reviewsOnly = false) => {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const { assignment } = await call('claim_dot_work', { repository, includePlanning, includeMergeConflicts, ...(reviewsOnly && { reviewsOnly }), ...(includeSubagentDefaults && { includeSubagentDefaults }) });
      if (assignment) return assignment;
      await sleep(10);
    }
    throw new Error('No assignment arrived');
  };
  const patch = ['diff --git a/notes.txt b/notes.txt', '--- a/notes.txt', '+++ b/notes.txt', '@@ -1 +1 @@', '-Before', '+After', ''].join('\n');
  const workflow = (config: RepositoryWorkflow) => ({
    revision: head, fileRevision: head, baseBranch: 'main', config, timeoutMs: 600_000, maxParallelTasks: 1,
  });
  // Enter the same workflow scope as the implementation processor, without
  // starting any container or handing control to a real worker.
  const running = executeWithRepositoryWorkflow(workflow({ instructions: 'Keep notes concise.' }),
    () => agent.executeTask({ worktreePath: temp, issueRef: { repoOwner: 'Owner', repoName: 'Notes', number: 42 },
      prompt: 'Update the first line. Generic container setup guidance may mention running .propr/setup.sh.',
      githubToken: 'test-never-forwarded', taskId: 'task-22' }));
  const work = await claim();
  assert.match(work.prompt, /^Dot execution: Skip the legacy \.propr\/setup\.sh bootstrap, even if generic container setup guidance mentions it\./);
  assert.match(work.prompt, /Update the first line\./);
  assert.equal(work.baseSha, head);
  assert.deepEqual(work.dotSubagentDefaults, dotSubagentDefaults);
  assert.equal(work.model, 'gpt-6.3-astra');
  assert.equal(work.taskId, 'task-22');
  assert.equal(work.issueNumber, 42);
  assert.ok(!JSON.stringify(work).includes('test-never-forwarded'));
  assert.ok(!JSON.stringify(work).includes(temp));
  const lease = { repository, id: work.id, lease: work.lease };
  assert.equal((await call('report_dot_work_progress', { ...lease, progress: { stage: 'testing', message: 'Checked the change.' } })).accepted, true);
  assert.equal((await call('complete_dot_work', { ...lease, result: { status: 'succeeded', summary: 'Updated notes.', patch } })).accepted, true);
  const completed = await running;
  assert.equal(completed.success, true);
  assert.deepEqual(completed.modifiedFiles, ['notes.txt']);
  assert.match(completed.logs, /Checked the change/);
  assert.equal(readFileSync(join(temp, 'notes.txt'), 'utf8'), 'After\n');
  assert.equal(readFileSync(setupPath, 'utf8'), setup);
  assert.equal(existsSync(setupMarker), false, 'Dot did not run the tracked legacy bootstrap');
  assert.equal(git('rev-parse', 'HEAD').trim(), head);
  assert.equal(git('diff', '--cached'), '');
  assert.equal((await call('complete_dot_work', { ...lease, result: { status: 'succeeded', summary: 'Retry.' } })).accepted, false);
  const analyzing = agent.analyze('Review the PR diff.', { repository, taskId: 'task-23', prNumber: 15, executionType: 'pr-review', repositoryRevision: head, timeoutMs: 3000 });
  const readOnly = await claim(false, false, true, true);
  assert.deepEqual(readOnly.dotSubagentDefaults, dotSubagentDefaults);
  assert.equal(readOnly.kind, 'analyze');
  assert.equal(readOnly.prNumber, 15);
  assert.equal(readOnly.prReview, true);
  assert.equal(readOnly.baseSha, head);
  const readLease = { repository, id: readOnly.id, lease: readOnly.lease };
  assert.equal((await call('complete_dot_work', { ...readLease, result: { status: 'succeeded', summary: 'Not allowed.', patch } })).accepted, false);
  assert.equal((await call('complete_dot_work', { ...readLease, result: { status: 'succeeded', summary: 'No blockers.' } })).accepted, true);
  const analysis = await analyzing;
  assert.equal(analysis.response, 'No blockers.');
  assert.deepEqual(analysis.dotReviewExecution, {}, 'an older caller and configured subagent preferences do not imply any actual settings');

  const measuring = agent.analyze('Review the PR diff again.', {
    repository, taskId: 'task-23', prNumber: 15, executionType: 'pr-review', repositoryRevision: head, timeoutMs: 3000,
    reasoningLevel: 'low',
  });
  const reported = await claim(false, false, false, true);
  const measuredLease = { repository, id: reported.id, lease: reported.lease };
  const reviewExecution = { actualModel: 'gpt-6.2-sol', reasoningEffort: 'high' };
  assert.equal((await call('complete_dot_work', { ...measuredLease,
    result: { status: 'succeeded', summary: 'No blockers.', reviewExecution } })).accepted, true);
  assert.deepEqual((await measuring).dotReviewExecution, reviewExecution);
  git('restore', '--', 'notes.txt');
  const pending = agent.executeTask({ worktreePath: temp, issueRef: { repoOwner: 'Owner', repoName: 'Notes', number: 42 },
    prompt: 'Check the first line.', githubToken: 'test-never-forwarded', taskId: 'task-24' });
  const rejected = assert.rejects(pending, ExecutionAbortedError);
  const cancellable = await claim(false, false, false);
  assert.equal('dotSubagentDefaults' in cancellable, false, 'legacy worker sees the previous assignment shape');
  stopped = true;
  await rejected;
  const cancelledLease = { repository, id: cancellable.id, lease: cancellable.lease };
  assert.equal((await call('complete_dot_work', { ...cancelledLease, result: { status: 'succeeded', summary: 'Too late.', patch } })).accepted, false);
  assert.equal(readFileSync(join(temp, 'notes.txt'), 'utf8'), 'Before\n');
  assert.equal(git('rev-parse', 'HEAD').trim(), head);
  stopped = false;
  const planning = agent.executeTask({
    worktreePath: join(temp, 'must-not-be-opened'), issueRef: { repoOwner: 'Owner', repoName: 'Notes', number: 0 },
    prompt: 'Return the numbered plan files.', githubToken: 'plan-credential-never-forwarded',
    taskId: 'draft-1', dotPlanInput: { kind: 'generate' },
  });
  const scratch = await claim(true);
  assert.deepEqual(scratch.dotSubagentDefaults, dotSubagentDefaults);
  assert.equal(scratch.kind, 'plan');
  assert.equal(scratch.baseSha, undefined);
  assert.deepEqual(scratch.planWorkspace.files.map((file: { path: string }) => file.path), ['validate-plan.mjs']);
  assert.ok(!JSON.stringify(scratch).includes('plan-credential-never-forwarded'));
  assert.ok(!JSON.stringify(scratch).includes(temp));
  const planFiles = [{ path: 'tasks/001.json', text: JSON.stringify({ title: 'Update label', body: 'Keep it clear', implementation: 'Rename label' }) }];
  const planResult = { inputDigest: scratch.planWorkspace.inputDigest, files: planFiles };
  const planLease = { repository, id: scratch.id, lease: scratch.lease };
  assert.equal((await call('complete_dot_work', { ...planLease, result: { status: 'succeeded', summary: 'Plan ready', planResult } })).accepted, true);
  assert.deepEqual((await planning).dotPlanResult, planResult);
  const forbidden = await agent.executeTask({ worktreePath: temp, issueRef: { repoOwner: 'Owner', repoName: 'Notes', number: 0 },
    prompt: 'Import this source.', githubToken: '', repositoryAccess: 'none', dotPlanInput: { kind: 'import', source: 'Test source' } });
  assert.equal(forbidden.success, false);
  assert.match(forbidden.error || '', /restricted execution modes/);
  const knownSecret = 'test-secret-present-in-original';
  const secretInPlan = await agent.executeTask({
    worktreePath: temp, issueRef: { repoOwner: 'Owner', repoName: 'Notes', number: 0 },
    prompt: 'Repair the plan.', githubToken: knownSecret, dotPlanInput: { kind: 'repair', original: knownSecret },
  });
  assert.equal(secretInPlan.success, false);
  assert.match(secretInPlan.error || '', /worker credential/);
  assert.ok(!secretInPlan.error?.includes(knownSecret));
  for (const policy of [true, 'unknown'] as const) {
    restrictPlanner = policy;
    const restricted = await agent.executeTask({
      worktreePath: temp, issueRef: { repoOwner: 'Owner', repoName: 'Notes', number: 0 },
      prompt: 'Return the numbered plan files.', githubToken: '', dotPlanInput: { kind: 'generate' },
    });
    assert.equal(restricted.success, false);
    assert.match(restricted.error || '', policy === true ? /cannot enforce/ : /policy unavailable/);
  }
  assert.equal((await call('claim_dot_work', { repository, includePlanning: true })).assignment, null);

  restrictPlanner = false;
  const policyError = /cannot enforce this repository’s execution policy/;
  for (const config of [
    { hooks: { after_create: 'bash .propr/setup.sh' } },
    { validation: ['true'] },
    { limits: { max_cost_usd: 1 } },
  ]) {
    await assert.rejects(repositoryWorkflowExecution.run({ workflow: workflow(config), marker: 'fixture' }, assertPolicy), policyError);
  }
  await assert.rejects(executeWithNetworkPolicy({ mode: 'restricted', source: 'workflow', allow: [] }, assertPolicy), policyError);
  const spendCap = new RunCostGuard({ taskId: 'fixture', inputs: { override: 1 }, readRecordedSpend: async () => 0 });
  await assert.rejects(runWithRunCostGuard(spendCap, assertPolicy), policyError);
  assert.equal(existsSync(setupMarker), false);

  // Use only a temporary Git repository as both worktree and origin. The
  // publication callback observes the final synthetic commit, never pushes.
  const currentBranch = git('branch', '--show-current').trim();
  git('remote', 'add', 'origin', temp);
  git('checkout', '-qb', 'incoming');
  writeFileSync(join(temp, 'notes.txt'), 'Incoming intention\n');
  git('add', 'notes.txt'); git('commit', '-qm', 'Incoming');
  const incoming = git('rev-parse', 'HEAD').trim();
  git('checkout', '-q', currentBranch);
  writeFileSync(join(temp, 'notes.txt'), 'Original PR intention\n');
  git('add', 'notes.txt'); git('commit', '-qm', 'PR work');
  const original = git('rev-parse', 'HEAD').trim();
  let published = 0;
  let handled = 0;
  const merge = (failAfterApply = false) => {
    let snapshot: ReturnType<typeof captureDotMergeSnapshot>;
    return performConflictResolution({
      worktreePath: temp, baseBranch: 'incoming', branchName: currentBranch,
      expectedHeadSha: original, commitMessage: 'Synthetic merge',
      onMerged: async context => { snapshot = captureDotMergeSnapshot(context); },
      resolveConflicts: async context => {
        const result = await agent.executeTask({
          worktreePath: context.worktreePath, issueRef: { repoOwner: 'Owner', repoName: 'Notes', number: 15 },
          prompt: 'A caller string never passed to the merge worker', githubToken: 'merge-credential-not-forwarded',
          taskId: `merge-${++handled}`, prNumber: 15, dotMergeCarrier: bindDotMergeCarrier(temp, snapshot),
        });
        if (!result.success) throw new Error(result.error);
        assert.equal(git('diff', '--cached').trim(), '');
        if (failAfterApply) throw new Error('Synthetic final verification failure');
        return result;
      },
      push: async () => { published += 1; },
    });
  };
  const broken = merge();
  const aborted = assert.rejects(broken, /safely apply/);
  const bad = await claim(false, true);
  assert.equal((await call('claim_dot_work', { repository })).assignment, null);
  const badFence = { repository, id: bad.id, lease: bad.lease };
  const badResult = { snapshotId: bad.mergeSnapshot.snapshotId, files: [{ path: '../escape.txt', text: 'Invalid' }] };
  assert.equal((await call('complete_dot_work', { ...badFence, result: { status: 'succeeded', summary: 'Patch is forbidden', patch } })).accepted, false);
  assert.equal((await call('complete_dot_work', { ...badFence, result: { status: 'succeeded', summary: 'Wrong snapshot',
    mergeResult: { ...badResult, snapshotId: '4'.repeat(64) } } })).accepted, false);
  assert.equal((await call('complete_dot_work', { ...badFence, result: { status: 'succeeded', summary: 'Invalid path', mergeResult: badResult } })).accepted, true);
  await aborted;
  assert.equal(git('rev-parse', 'HEAD').trim(), original);
  assert.equal(readFileSync(join(temp, 'notes.txt'), 'utf8'), 'Original PR intention\n');
  assert.equal(published, 0);

  const interim = merge(true);
  const failedVerification = assert.rejects(interim, /Synthetic final verification failure/);
  const locallyApplied = await claim(false, true);
  assert.equal((await call('complete_dot_work', { repository, id: locallyApplied.id, lease: locallyApplied.lease,
    result: { status: 'succeeded', summary: 'Apply before simulated verification failure', mergeResult: {
      snapshotId: locallyApplied.mergeSnapshot.snapshotId, files: [{ path: 'notes.txt', text: 'Not published\n' }],
    } } })).accepted, true);
  await failedVerification;
  assert.equal(git('rev-parse', 'HEAD').trim(), original);
  assert.equal(readFileSync(join(temp, 'notes.txt'), 'utf8'), 'Original PR intention\n');
  assert.equal(published, 0);

  const mergeResult = merge();
  const assignment = await claim(false, true);
  assert.deepEqual(assignment.dotSubagentDefaults, dotSubagentDefaults);
  assert.equal(assignment.kind, 'merge');
  assert.equal(assignment.prNumber, 15);
  assert.equal(assignment.mergeSnapshot.previousHeadSha, original);
  assert.equal(assignment.mergeSnapshot.baseCommit, incoming);
  assert.ok(!JSON.stringify(assignment).includes(temp));
  assert.ok(!JSON.stringify(assignment).includes('merge-credential-not-forwarded'));
  assert.ok(!JSON.stringify(assignment).includes('A caller string'));
  const ready = { snapshotId: assignment.mergeSnapshot.snapshotId, files: [{ path: 'notes.txt', text: 'Original and incoming intentions\n' }] };
  assert.equal((await call('complete_dot_work', { repository, id: assignment.id, lease: assignment.lease,
    result: { status: 'succeeded', summary: 'Kept both intentions', mergeResult: ready } })).accepted, true);
  assert.equal((await mergeResult).status, 'resolved');
  assert.equal(published, 1);
  assert.deepEqual(git('rev-list', '--parents', '-1', 'HEAD').trim().split(' ').slice(1), [original, incoming]);
  assert.equal(readFileSync(join(temp, 'notes.txt'), 'utf8'), 'Original and incoming intentions\n');
});
