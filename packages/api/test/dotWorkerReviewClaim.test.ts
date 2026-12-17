import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection } from '@propr/core';
import { down as dropReviewWindow } from '../../core/src/db/migrations/20261217233000_add_dot_review_claim_window.js';
import { fixture, repo, tool, toolValue } from './dotWorkerOAuth.fixture.js';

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
  assert.equal((await f.queue.read('other-work'))?.attempts, 0);
  assert.deepEqual(toolValue(await tool(f, token, 'claim_dot_work', { repository: repo, reviewsOnly: true })), { assignment: null });
  assert.equal(toolValue(await tool(f, token, 'claim_dot_work')).assignment.id, 'other-work');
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
