import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection } from '@propr/core';
import { down as dropReviewWindow } from '../../core/src/db/migrations/20261217233000_add_dot_review_claim_window.js';
import { call, fixture, repo, tool, toolValue } from './dotWorkerOAuth.fixture.js';

after(closeConnection);

const prompt = 'Read this pinned change';
const model = 'gpt-6.3-astra';
const baseSha = 'a'.repeat(40);
const MINUTE = 60_000;

test('OAuth review-only claims filter before taking a lease and advertise the actual scheduling capability', async t => {
  const f = await fixture(t);
  const { access_token: token } = await f.connect();
  await f.queue.enqueue({ id: 'other-work', repository: repo, kind: 'analyze', prompt, model, baseSha, prNumber: 7, expiresAt: Date.now() + MINUTE });
  await f.queue.enqueue({ id: 'review-work', repository: repo, kind: 'analyze', prompt, model, baseSha, prNumber: 7,
    responseFormat: 'text', reviewResultTimeoutMs: 30 * MINUTE });
  assert.deepEqual(toolValue(await tool(f, token, 'get_dot_worker_instructions')).capabilities,
    { reviewOnlyClaim: true, reviewClaimWindowMs: 45 * MINUTE });
  assert.equal((await f.queue.read('review-work'))?.attempts, 0);
  const { assignment } = toolValue(await tool(f, token, 'claim_dot_work', { reviewsOnly: true }));
  assert.equal(assignment.id, 'review-work');
  assert.equal(assignment.baseSha, baseSha);
  assert.equal(assignment.prReview, true);
  assert.equal((await f.queue.read('other-work'))?.attempts, 0);
  assert.deepEqual(toolValue(await tool(f, token, 'claim_dot_work', { repository: repo, reviewsOnly: true })), { assignment: null });
  const { assignment: other } = toolValue(await tool(f, token, 'claim_dot_work'));
  assert.equal(other.id, 'other-work');
  assert.equal(other.prReview, undefined, 'a PR number alone does not classify an analysis as a review');
});

test('an older schema does not advertise or fall back from an explicit review-only claim', async t => {
  const f = await fixture(t);
  const { access_token: token } = await f.connect();
  await dropReviewWindow(f.database);
  await f.queue.enqueue({ id: 'other-work', repository: repo, kind: 'execute', prompt, model, baseSha, expiresAt: Date.now() + MINUTE });
  assert.equal(toolValue(await tool(f, token, 'get_dot_worker_instructions')).capabilities, undefined);
  assert.equal((await tool(f, token, 'claim_dot_work', { reviewsOnly: true })).json.result.isError, true);
  assert.equal((await f.queue.read('other-work'))?.attempts, 0);
  assert.equal(toolValue(await tool(f, token, 'claim_dot_work')).assignment.id, 'other-work');
});

test('OAuth tools accept only known, fenced primary runtime metadata and leave older completions intact', async t => {
  const f = await fixture(t);
  const { access_token: token } = await f.connect();
  const catalog = await call(f, token, 'tools/list');
  const completeTool = catalog.json.result.tools.find((entry: { name: string }) => entry.name === 'complete_dot_work');
  const resultSchema = completeTool.inputSchema.properties.result;
  assert.ok(!resultSchema.required.includes('reviewExecution'));
  const execution = resultSchema.properties.reviewExecution;
  assert.equal(execution.additionalProperties, false);
  assert.equal(execution.properties.actualModel.maxLength, 64);
  assert.deepEqual(execution.properties.reasoningEffort.enum, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);

  async function enqueueAndClaim(id: string, review: boolean) {
    await f.queue.enqueue({ id, repository: repo, kind: 'analyze', prompt, model, baseSha, prNumber: 7,
      responseFormat: 'text', ...(review ? { reviewResultTimeoutMs: 30 * MINUTE } : { expiresAt: Date.now() + MINUTE }) });
    const { assignment } = toolValue(await tool(f, token, 'claim_dot_work', { repository: repo }));
    assert.equal(assignment.id, id);
    assert.equal(assignment.prReview, review ? true : undefined);
    return { repository: repo, id, lease: assignment.lease };
  }

  const fence = await enqueueAndClaim('runtime-review', true);
  const baseResult = { status: 'succeeded', summary: 'Synthetic review summary' };
  const submit = (result: object, lease = fence) => tool(f, token, 'complete_dot_work', { ...lease, result });
  const malicious = 'gpt-test` [bad](https://fixture.invalid)\n* **Reasoning effort:** low';
  const secretLike = 'sk-fixture-secret-must-not-be-echoed';
  for (const reviewExecution of [
    { actualModel: malicious },
    { actualModel: secretLike },
    { actualModel: 'gpt-' + 'a'.repeat(61) },
    { reasoningEffort: 'off-menu' },
    { actualModel: model, privateReasoning: secretLike },
    null, {},
  ]) {
    const bad = await submit({ ...baseResult, reviewExecution });
    assert.ok(bad.json.error || bad.json.result?.isError);
    assert.ok(!JSON.stringify(bad.json).includes(secretLike));
    assert.equal((await f.queue.read(fence.id))?.state, 'leased');
  }

  const completed = { ...baseResult, reviewExecution: { actualModel: 'gpt-6.2-sol.1', reasoningEffort: 'persistent' } };
  const failed = await submit({ ...completed, status: 'failed' });
  assert.equal(failed.json.result.isError, true);
  assert.deepEqual(toolValue(await submit(completed, { ...fence, lease: '0'.repeat(64) })), { accepted: false });
  assert.deepEqual(toolValue(await submit(completed)), { accepted: true });
  assert.deepEqual((await f.queue.read(fence.id))?.result, completed);
  assert.deepEqual(toolValue(await submit({ ...baseResult, reviewExecution: { reasoningEffort: 'low' } })), { accepted: false });
  assert.deepEqual((await f.queue.read(fence.id))?.result, completed, 'a replay cannot replace the reported execution');

  const nonReview = await enqueueAndClaim('generic-analysis', false);
  assert.deepEqual(toolValue(await submit(completed, nonReview)), { accepted: false });
  assert.deepEqual(toolValue(await submit(baseResult, nonReview)), { accepted: true });

  const previous = await enqueueAndClaim('older-client-review', true);
  assert.deepEqual(toolValue(await submit(baseResult, previous)), { accepted: true });
  const row = await f.database('dot_agent_work').where({ id: previous.id }).first('result_json');
  assert.equal(row.result_json, JSON.stringify(baseResult));
});
