import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createHash } from 'node:crypto';
import { closeConnection } from '@propr/core';
import { up as addStartAck } from '../../core/src/db/migrations/20261219000000_add_dot_implementation_start_ack.js';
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

test('a pinned OAuth claim can require both actual start and validation, even after requeue', async t => {
  const f = await fixture(t);
  await addStartAck(f.database);
  const { access_token: token } = await f.connect();
  const id = 'start-and-validate';
  await f.queue.enqueue({ ...input, id });
  const invoke = async (name: string, args: object) => toolValue(await tool(f, token, name, args));
  const take = () => invoke('claim_dot_work', { repository: repo, ackImplementationStart: true, includeImplementationValidation: true });
  const first = (await take()).assignment;
  assert.equal(first.startRequired, true);
  assert.deepEqual(first.implementationValidation, { version: 1, attempt: 1 });
  const storedFence = async () => (await f.database('dot_agent_work').where({ id }).first('lease_hash')).lease_hash;
  assert.match(await storedFence(), /^start-impl-v1:[a-zA-Z0-9_-]{43}$/);
  const useLease = (lease: string) => {
    const fence = { repository: repo, id, lease };
    return {
      heartbeat: () => invoke('heartbeat_dot_work', fence),
      progress: (stage: string) => invoke('report_dot_work_progress', { ...fence, progress: { stage, message: 'Fixture progress.' } }),
      submit: (result: object) => invoke('complete_dot_work', { ...fence, result }),
    };
  };
  const old = useLease(first.lease);
  const result = (attempt: number) => ({
    ...baseResult, implementationValidation: {
      version: 1, attempt, assignmentId: id, baseSha, patchSha256, checks: 'passed', selfReview: 'clear',
    },
  });
  assert.equal((await old.heartbeat()).leaseExpiresAt, null);
  assert.equal((await old.progress('editing')).accepted, false);
  assert.equal((await old.submit(result(1))).accepted, false);
  // Expire only the short reservation so the test need not wait for the real lease clock.
  await f.database('dot_agent_work').where({ id }).update({ lease_expires_at: Date.now() - 1 });
  assert.equal((await f.queue.read(id))?.state, 'pending');
  const second = (await take()).assignment;
  assert.notEqual(second.lease, first.lease);
  assert.equal(second.expiresAt, first.expiresAt);
  assert.equal(second.startRequired, true);
  assert.deepEqual(second.implementationValidation, { version: 1, attempt: 2 });
  const active = useLease(second.lease);
  assert.equal((await old.progress('inspecting')).accepted, false);
  assert.equal((await active.submit(result(2))).accepted, false);
  assert.equal((await active.progress('inspecting')).accepted, true);
  const activatedDigest = createHash('sha256').update(second.lease).digest('base64url');
  assert.equal(await storedFence(), 'impl-v1:' + activatedDigest);
  assert.ok((await active.heartbeat()).leaseExpiresAt > second.leaseExpiresAt);
  const startedRow = () => f.database('dot_agent_work').where({ id }).first('lease_expires_at', 'progress_json');
  const opened = await startedRow();
  assert.equal((await active.progress('inspecting')).accepted, true, 'retrying an acknowledgment keeps it accepted');
  assert.deepEqual(await startedRow(), opened);
  assert.equal((await active.progress('testing')).accepted, true);
  const tested = await startedRow();
  assert.equal((await active.progress('inspecting')).accepted, true, 'a late acknowledgment cannot replace newer progress');
  assert.deepEqual(await startedRow(), tested);
  assert.equal((await active.submit(baseResult)).accepted, false);
  assert.equal((await active.submit(result(1))).accepted, false);
  assert.equal((await active.submit(result(2))).accepted, true);
  assert.deepEqual((await f.queue.read(id))?.progress.map(entry => entry.stage), ['inspecting', 'testing']);
  assert.deepEqual((await f.queue.read(id))?.result, result(2));
});
