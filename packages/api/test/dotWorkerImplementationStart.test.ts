import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection } from '@propr/core';
import { up as addStartAck } from '../../core/src/db/migrations/20261219000000_add_dot_implementation_start_ack.js';
import { call, fixture, repo, tool, toolValue } from './dotWorkerOAuth.fixture.js';

after(closeConnection);

test('OAuth can reserve one implementation, recover an unstarted claim, and confirm actual start', async t => {
  const f = await fixture(t);
  const { access_token: token } = await f.connect();
  const work = { repository: repo, kind: 'execute' as const, model: 'gpt-test',
    prompt: 'Update the widget label', baseSha: 'a'.repeat(40), expiresAt: Date.now() + 10 * 60_000 };
  await f.queue.enqueue({ ...work, id: 'implementation' });
  const callTool = async (name: string, args = {}) => toolValue(await tool(f, token, name, args));
  assert.equal((await callTool('get_dot_worker_instructions')).capabilities.implementationStartAck, undefined);
  const claimArgs = { repository: repo, includePlanning: false, includeMergeConflicts: false, ackImplementationStart: true };
  assert.equal((await tool(f, token, 'claim_dot_work', claimArgs)).json.result.isError, true);
  assert.equal((await f.queue.read('implementation'))?.attempts, 0);

  await addStartAck(f.database);
  const listed = await call(f, token, 'tools/list');
  const claimTool = listed.json.result.tools.find((entry: { name: string }) => entry.name === 'claim_dot_work');
  assert.equal(claimTool.inputSchema.properties.ackImplementationStart.type, 'boolean');
  const { capabilities } = await callTool('get_dot_worker_instructions');
  assert.equal(capabilities.implementationStartAck, true);
  assert.equal(capabilities.implementationStartAckMs, 60_000);

  assert.deepEqual(await callTool('claim_dot_work', { ...claimArgs, reviewsOnly: true }), { assignment: null });
  const { assignment: first } = await callTool('claim_dot_work', claimArgs);
  assert.equal(first.id, 'implementation');
  assert.equal(first.startRequired, true);
  const original = { repository: repo, id: first.id, lease: first.lease };
  assert.deepEqual(await callTool('heartbeat_dot_work', original), { leaseExpiresAt: null });

  // Simulate the client disappearing after the claim; do not sleep in the test.
  await f.database('dot_agent_work').where({ id: first.id }).update({ lease_expires_at: Date.now() - 1 });
  const { assignment: retry } = await callTool('claim_dot_work', claimArgs);
  assert.equal(retry.id, first.id);
  assert.notEqual(retry.lease, first.lease);
  const progress = { stage: 'inspecting', message: 'Started inspecting the assigned change.' };
  const submit = (fence: typeof original) => callTool('complete_dot_work', {
    ...fence, result: { status: 'succeeded', summary: 'Updated the label' },
  });
  const active = { ...original, lease: retry.lease };
  assert.deepEqual(await callTool('report_dot_work_progress', { ...original, progress }), { accepted: false });
  assert.deepEqual(await submit(active), { accepted: false });
  assert.deepEqual(await callTool('report_dot_work_progress', { ...active, progress }), { accepted: true });
  assert.ok((await callTool('heartbeat_dot_work', active)).leaseExpiresAt > retry.leaseExpiresAt);
  assert.deepEqual(await submit(original), { accepted: false });
  assert.deepEqual(await submit(active), { accepted: true });
  assert.deepEqual(await callTool('claim_dot_work', claimArgs), { assignment: null });
});
