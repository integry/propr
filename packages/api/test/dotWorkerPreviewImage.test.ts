import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection } from '@propr/core';
import { DOT_PREVIEW_PNG_MAX_BYTES } from '@propr/shared';
import { up as allowPreviewImage } from '../../core/src/db/migrations/20261218020000_add_dot_preview_image_allowed.js';
import { dotPngFixture } from '../../core/test/dotPngFixture.js';
import { fixture, repo, tool, toolValue } from './dotWorkerOAuth.fixture.js';

after(closeConnection);
const prompt = 'Update the fixture heading.';
const model = 'gpt-6.3-astra';
const baseSha = '1'.repeat(40);
const initial = { status: 'succeeded', summary: 'Synthetic implementation', patch: 'fixture patch' } as const;
const previewImage = { pngBase64: dotPngFixture({ marker: 'secret-fixture-should-not-be-stored' }).toString('base64') };

test('only an authorized exact execute lease can complete with sanitized preview bytes', async t => {
  const f = await fixture(t);
  const { access_token: token } = await f.connect();
  const getCapabilities = async () => toolValue(await tool(f, token, 'get_dot_worker_instructions')).capabilities;
  assert.equal((await getCapabilities()).previewImage, undefined);
  await allowPreviewImage(f.database);
  assert.equal((await getCapabilities()).previewImage, true);
  assert.equal((await getCapabilities()).previewPngMaxBytes, DOT_PREVIEW_PNG_MAX_BYTES);
  async function enqueue(id: string, allow = false) {
    await f.queue.enqueue({
      id, repository: repo, kind: 'execute', prompt, model, baseSha, expiresAt: Date.now() + 60_000,
      ...(allow && { previewImageAllowed: true }),
    });
    return toolValue(await tool(f, token, 'claim_dot_work', { repository: repo })).assignment;
  }
  const complete = (fence: { id: string; lease: string }, result: object) =>
    tool(f, token, 'complete_dot_work', { repository: repo, id: fence.id, lease: fence.lease, result });
  const allowed = await enqueue('image-allowed', true);
  assert.equal(allowed.previewImageAllowed, true);
  assert.deepEqual(toolValue(await complete({ ...allowed, lease: '0'.repeat(64) }, { ...initial, previewImage })), { accepted: false });
  const bad = await complete(allowed, { ...initial, previewImage: { pngBase64: 'aGVsbG8=' } });
  assert.ok(bad.json.error || bad.json.result?.isError);
  const mixed = await complete(allowed, { ...initial, previewImage, planRefinementResult: 'fixture refinement' });
  assert.ok(mixed.json.error || mixed.json.result?.isError);
  const noPatch = await complete(allowed, { status: 'succeeded', summary: 'Text', previewImage });
  assert.ok(noPatch.json.error || noPatch.json.result?.isError);
  assert.equal((await f.queue.read(allowed.id))?.state, 'leased');
  assert.deepEqual(toolValue(await complete(allowed, { ...initial, previewImage })), { accepted: true });
  assert.deepEqual((await f.queue.read(allowed.id))?.result?.previewImage, { pngBase64: dotPngFixture().toString('base64') });
  assert.deepEqual(toolValue(await complete(allowed, { ...initial, previewImage })), { accepted: false });
  const disabled = await enqueue('image-disabled');
  assert.equal(disabled.previewImageAllowed, undefined);
  assert.deepEqual(toolValue(await complete(disabled, { ...initial, previewImage })), { accepted: false });
  assert.deepEqual(toolValue(await complete(disabled, initial)), { accepted: true });
  const cancelled = await enqueue('cancelled-image', true);
  assert.equal(await f.queue.cancel(cancelled.id), true);
  assert.deepEqual(toolValue(await complete(cancelled, { ...initial, previewImage })), { accepted: false });
});
