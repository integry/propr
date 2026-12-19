import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createHash } from 'node:crypto';
import { closeConnection } from '@propr/core';
import { call, fixture, repo, tool, toolValue } from './dotWorkerOAuth.fixture.js';

after(closeConnection);
const baseSha = 'a'.repeat(64);
const input = { kind: 'execute' as const, repository: repo, baseSha, prompt: 'Edit example', model: 'dot', expiresAt: Date.now() + 600_000 };
const patch = 'diff --git a/a b/a\n@@ -1 +1 @@\n-eh\n+hé\r\n';
const baseResult = { status: 'succeeded', summary: 'Checked fixture', patch };
const patchSha256 = createHash('sha256').update(patch).digest('hex');

test('discovered validation contract is explicit at the OAuth user entry point; progress cannot substitute', async t => {
  const f = await fixture(t);
  const { access_token: token } = await f.connect();
  const catalog = (await call(f, token, 'tools/list')).json.result.tools as { name: string; inputSchema: { properties: Record<string, { type: string }> } }[];
  assert.equal(catalog.find(x => x.name === 'claim_dot_work')?.inputSchema.properties.includeImplementationValidation.type, 'boolean');
  const id = 'validated';
  await f.queue.enqueue({ ...input, id });
  const { assignment } = toolValue(await tool(f, token, 'claim_dot_work', { repository: repo, includeImplementationValidation: true }));
  assert.deepEqual(assignment.implementationValidation, { version: 1, attempt: 1 });
  const fence = { repository: repo, id, lease: assignment.lease };
  const submit = (result: object) => tool(f, token, 'complete_dot_work', { ...fence, result });
  const receipt = { ...assignment.implementationValidation, assignmentId: id, baseSha, patchSha256, checks: 'passed', selfReview: 'clear' };
  assert.equal(toolValue(await tool(f, token, 'report_dot_work_progress', { ...fence,
    progress: { stage: 'reporting', message: 'All passed; no findings.' } })).accepted, true);
  assert.ok(toolValue(await tool(f, token, 'heartbeat_dot_work', fence)).leaseExpiresAt);
  assert.equal(toolValue(await submit(baseResult)).accepted, false);
  for (const fields of [{ checks: 'failed' }, { selfReview: 'blocked' }, { log: 'raw-log-fixture' }, { patchSha256: '0'.repeat(64) }]) {
    const response = await submit({ ...baseResult, implementationValidation: { ...receipt, ...fields } });
    assert.ok(response.json.error || response.json.result?.isError);
    assert.ok(!JSON.stringify(response.json).includes('raw-log-fixture'));
  }
  for (const fields of [{ attempt: 2 }, { baseSha: 'b'.repeat(64) }, { assignmentId: 'other' }]) {
    assert.equal(toolValue(await submit({ ...baseResult, implementationValidation: { ...receipt, ...fields } })).accepted, false);
  }
  const bad = await submit({ ...baseResult, patch: patch.trimEnd(), implementationValidation: receipt });
  assert.ok(bad.json.error || bad.json.result?.isError);
  const failure = await submit({ ...baseResult, status: 'failed', implementationValidation: receipt });
  assert.ok(failure.json.error || failure.json.result?.isError);
  assert.equal((await f.queue.read(id))?.state, 'leased');
  const accepted = { ...baseResult, implementationValidation: receipt };
  assert.equal(toolValue(await submit(accepted)).accepted, true);
  assert.deepEqual((await f.queue.read(id))?.result, accepted);
  assert.equal(toolValue(await submit(accepted)).accepted, false);
});

test('legacy, no-patch failure, cancellation and non-execute lanes remain distinct', async t => {
  const f = await fixture(t);
  const { access_token: token } = await f.connect();
  async function take(id: string, optIn: boolean, kind: 'execute' | 'analyze' = 'execute') {
    await f.queue.enqueue({ ...input, id, kind });
    const { assignment } = toolValue(await tool(f, token, 'claim_dot_work', { repository: repo, includeImplementationValidation: optIn }));
    return { marker: assignment.implementationValidation,
      submit: (result: object) => tool(f, token, 'complete_dot_work', { repository: repo, id, lease: assignment.lease, result }) };
  }
  const receipt = { version: 1, attempt: 1, assignmentId: 'old', baseSha, patchSha256, checks: 'passed', selfReview: 'clear' };
  const full = { ...baseResult, implementationValidation: receipt };
  const old = await take('old', false);
  assert.equal(old.marker, undefined);
  assert.equal(toolValue(await old.submit(full)).accepted, false);
  assert.equal(toolValue(await old.submit(baseResult)).accepted, true);
  const analysis = await take('analysis', true, 'analyze');
  assert.equal(analysis.marker, undefined);
  assert.equal(toolValue(await analysis.submit({ ...full, implementationValidation: { ...receipt, assignmentId: 'analysis' } })).accepted, false);
  assert.equal(toolValue(await analysis.submit({ status: 'succeeded', summary: 'Done' })).accepted, true);
  const blocked = await take('blocked', true);
  assert.ok(blocked.marker);
  assert.equal(toolValue(await blocked.submit({ status: 'failed', summary: 'Required check unavailable.' })).accepted, true);
  const cancelled = await take('cancelled', true);
  assert.ok(await f.queue.cancel('cancelled'));
  assert.equal(toolValue(await cancelled.submit({ ...full, implementationValidation: { ...receipt, assignmentId: 'cancelled' } })).accepted, false);
});
