import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, test } from 'node:test';
import { closeConnection } from '@propr/core';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { validateGitHubToken } from '../authBearer.js';
import { authenticateDotWorker, buildDotWorkerServer } from '../mcp/dotWorker.js';

after(closeConnection);

const token = `propr_dot_${'1'.repeat(64)}`;
const worker = { id: 'dot-a', tokenSha256: createHash('sha256').update(token).digest('hex'),
  repositories: ['owner/allowed', 'owner/disabled'] };
const config = JSON.stringify([worker]);

test('Dot worker credentials are fail closed, purpose-bound and not sent to GitHub', async () => {
  assert.deepEqual(authenticateDotWorker(token, config), worker);
  assert.equal(authenticateDotWorker(token, 'not JSON'), undefined);
  assert.equal(authenticateDotWorker(token, '[]'), undefined);
  assert.equal(authenticateDotWorker(token, JSON.stringify([worker, worker])), undefined);
  assert.equal(authenticateDotWorker(`propr_dot_${'2'.repeat(64)}`, config), undefined);
  assert.equal(authenticateDotWorker(token.replace('propr_dot_', 'propr_mcp_'), config), undefined);
  assert.equal(await validateGitHubToken(token), null);
});

test('worker MCP wire exposes only fenced worker operations; scope and identity cannot be spoofed', async () => {
  const calls: unknown[][] = [];
  const recentPolls: string[] = [];
  let expired = false;
  let evidenceUnavailable = false;
  const queue = {
    claim: async (...args: unknown[]) => { calls.push(args); return null; },
    heartbeat: async (...args: unknown[]) => { calls.push(args); return expired ? null : Date.now() + 30_000; },
    progress: async (...args: unknown[]) => { calls.push(args); return true; },
    complete: async (...args: unknown[]) => { calls.push(args); return true; },
  };
  const app = express();
  app.post('/api/mcp', rateLimit({ windowMs: 60_000, limit: 100 }), express.json(), async (req, res) => {
    const authorization = /^Bearer (.+)$/.exec(req.get('Authorization') ?? '')?.[1];
    const allowed = authorization ? authenticateDotWorker(authorization, config) : undefined;
    if (!allowed) { res.status(401).json({ error: 'invalid_token' }); return; }
    const handler = createMcpHandler(() => buildDotWorkerServer(allowed, queue, async repo =>
      repo !== 'owner/disabled', async repo => {
        if (evidenceUnavailable) throw new Error('synthetic telemetry outage');
        recentPolls.push(repo);
      }), { legacy: 'stateless' });
    try { await toNodeHandler(handler)(req, res, req.body); }
    finally { await handler.close(); }
  });
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const rpc = async (method: string, params = {}, bearer = token) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/mcp`, { method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const body = await res.text();
    if (!res.headers.get('content-type')?.includes('text/event-stream')) return JSON.parse(body);
    const data = body.split('\n').find(line => line.startsWith('data:'));
    assert.ok(data, body);
    return JSON.parse(data.slice(5));
  };
  const call = (name: string, args: object) => rpc('tools/call', { name, arguments: args });
  try {
    const list = await rpc('tools/list');
    assert.deepEqual(list.result.tools.map((tool: { name: string }) => tool.name).sort(), [
      'claim_dot_work', 'complete_dot_work', 'heartbeat_dot_work', 'report_dot_work_progress',
    ]);
    const scope = { repository: 'Owner/Allowed' };
    assert.deepEqual(await rpc('tools/call', { name: 'claim_dot_work', arguments: scope }, `${token}wrong`), { error: 'invalid_token' });
    const fence = { ...scope, lease: 'a'.repeat(64), id: 'job-1' };
    for (const repository of ['owner/other', 'owner/disabled']) {
      const rejected = await call('claim_dot_work', { repository });
      assert.equal(rejected.result.isError, true);
    }
    const spoof = await call('claim_dot_work', { ...scope, holder: 'someone-else' });
    assert.ok(spoof.error || spoof.result?.isError);
    const ordinary = await call('create_task', scope);
    assert.ok(ordinary.error || ordinary.result?.isError);
    assert.deepEqual(calls, []);
    assert.deepEqual(recentPolls, [], 'catalog reads, wrong bearers, unauthorized and disabled repos are not evidence');
    const claimed = await call('claim_dot_work', scope);
    assert.deepEqual(JSON.parse(claimed.result.content[0].text), { assignment: null });
    assert.deepEqual(recentPolls, ['owner/allowed'], 'authorized empty claim is evidence');
    await call('claim_dot_work', { ...scope, includePlanning: true });
    await call('claim_dot_work', { ...scope, includeMergeConflicts: true });
    await call('heartbeat_dot_work', fence);
    assert.equal(recentPolls.length, 4, 'successful polls and current heartbeat count');
    const validate = { stage: 'testing', message: 'Unit check passed.' };
    await call('report_dot_work_progress', { ...fence, progress: validate });
    const outcome = { status: 'succeeded', summary: 'Complete.' };
    await call('complete_dot_work', { ...fence, result: outcome });
    const expectedFence = ['owner/allowed', 'dot-a', 'job-1', fence.lease];
    assert.deepEqual(calls, [['owner/allowed', 'dot-a', undefined, undefined], ['owner/allowed', 'dot-a', true, undefined], ['owner/allowed', 'dot-a', undefined, true], expectedFence, [...expectedFence, validate], [...expectedFence, outcome]]);
    expired = true;
    await call('heartbeat_dot_work', fence);
    assert.equal(recentPolls.length, 4, 'expired heartbeat never counts');
    evidenceUnavailable = true;
    const unrecorded = await call('claim_dot_work', scope);
    assert.deepEqual(JSON.parse(unrecorded.result.content[0].text), { assignment: null }, 'telemetry failure does not change normal worker responses');
    assert.equal(recentPolls.length, 4);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
