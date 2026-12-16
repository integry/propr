import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import express from 'express';
import knex from 'knex';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { closeConnection as closeApiDatabase, DotAgentQueue } from '@propr/core';
import { closeConnection as closeAgentDatabase } from '../../core/src/db/connection.js';
import { ExecutionAbortedError } from '../../core/src/claude/docker/dockerExecutionOwnership.js';
import { DotAgent } from '../../core/src/agents/impl/DotAgent.js';
import { up } from '../../core/src/db/migrations/20261216000000_create_dot_agent_work.js';
import { buildDotWorkerServer } from '../mcp/dotWorker.js';

test('ProPR agent and MCP worker hand off a patch and a read-only review using the real queue', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'propr-dot-handoff-'));
  const storage = () => knex({ client: 'better-sqlite3', connection: { filename: join(temp, 'db.sqlite') }, useNullAsDefault: true });
  const a = storage();
  const b = storage();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: temp, encoding: 'utf8' });
  await up(a);
  git('init', '-q'); git('config', 'user.name', 'Dot test'); git('config', 'user.email', 'dot@example.invalid');
  writeFileSync(join(temp, 'notes.txt'), 'Before\n');
  git('add', 'notes.txt'); git('commit', '-qm', 'Fixture');
  git('config', 'core.excludesFile', '/dev/null');
  writeFileSync(join(temp, '.git', 'info', 'exclude'), 'db.sqlite*\n');
  const head = git('rev-parse', 'HEAD').trim();
  const queue = new DotAgentQueue(a);
  const repository = 'owner/notes';
  const model = 'dot-gpt-6.3-astra';
  let stopped = false;
  const agent = new DotAgent({ id: 'dot-id', type: 'dot', alias: 'dot', enabled: true, configPath: '', dockerImage: '',
    supportedModels: [model], defaultModel: model },
  { queue, workerConfigured: repo => repo === repository, now: Date.now, wait: signal => sleep(10, undefined, { signal }),
    stopCheck: () => ({ check: async () => { if (stopped) throw new ExecutionAbortedError(); }, close: async () => undefined }) });
  const app = express();
  app.post('/api/mcp', express.json(), async (req, res) => {
    const handler = createMcpHandler(() => buildDotWorkerServer(
      { id: 'worker-1', tokenSha256: '0'.repeat(64), repositories: [repository] },
      new DotAgentQueue(b), async repo => repo === repository), { legacy: 'stateless' });
    try { await toNodeHandler(handler)(req, res, req.body); }
    finally { await handler.close(); }
  });
  const server = createServer(app);
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all([a.destroy(), b.destroy(), closeApiDatabase(), closeAgentDatabase()]);
    rmSync(temp, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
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
  const claim = async () => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const { assignment } = await call('claim_dot_work', { repository });
      if (assignment) return assignment;
      await sleep(10);
    }
    throw new Error('No assignment arrived');
  };
  const patch = ['diff --git a/notes.txt b/notes.txt', '--- a/notes.txt', '+++ b/notes.txt', '@@ -1 +1 @@', '-Before', '+After', ''].join('\n');
  const running = agent.executeTask({ worktreePath: temp, issueRef: { repoOwner: 'Owner', repoName: 'Notes', number: 42 },
    prompt: 'Update the first line.', githubToken: 'test-never-forwarded', taskId: 'task-22' });
  const work = await claim();
  assert.equal(work.baseSha, head);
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
  assert.equal(git('rev-parse', 'HEAD').trim(), head);
  assert.equal(git('diff', '--cached'), '');
  assert.equal((await call('complete_dot_work', { ...lease, result: { status: 'succeeded', summary: 'Retry.' } })).accepted, false);
  const analyzing = agent.analyze('Review the PR diff.', { repository, taskId: 'task-23', prNumber: 15, executionType: 'pr-review', repositoryRevision: head, timeoutMs: 3000 });
  const readOnly = await claim();
  assert.equal(readOnly.kind, 'analyze');
  assert.equal(readOnly.prNumber, 15);
  assert.equal(readOnly.baseSha, head);
  const readLease = { repository, id: readOnly.id, lease: readOnly.lease };
  assert.equal((await call('complete_dot_work', { ...readLease, result: { status: 'succeeded', summary: 'Not allowed.', patch } })).accepted, false);
  assert.equal((await call('complete_dot_work', { ...readLease, result: { status: 'succeeded', summary: 'No blockers.' } })).accepted, true);
  assert.equal((await analyzing).response, 'No blockers.');
  git('restore', '--', 'notes.txt');
  const pending = agent.executeTask({ worktreePath: temp, issueRef: { repoOwner: 'Owner', repoName: 'Notes', number: 42 },
    prompt: 'Check the first line.', githubToken: 'test-never-forwarded', taskId: 'task-24' });
  const rejected = assert.rejects(pending, ExecutionAbortedError);
  const cancellable = await claim();
  stopped = true;
  await rejected;
  const cancelledLease = { repository, id: cancellable.id, lease: cancellable.lease };
  assert.equal((await call('complete_dot_work', { ...cancelledLease, result: { status: 'succeeded', summary: 'Too late.', patch } })).accepted, false);
  assert.equal(readFileSync(join(temp, 'notes.txt'), 'utf8'), 'Before\n');
  assert.equal(git('rev-parse', 'HEAD').trim(), head);
});
