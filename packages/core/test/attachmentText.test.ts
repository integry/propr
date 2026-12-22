import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeUploadedText, isPartialTextUpload } from '../src/services/attachmentText.js';

const marker = (removed: number) => `\n\n... [TRUNCATED BY PROPR: REMOVED ${removed} CHARS] ...\n\n`;

for (const headCrosses of [false, true]) {
  for (const tailCrosses of [false, true]) {
    test(`truncated upload retains complete ends and the real removed length (head split: ${headCrosses}, tail split: ${tailCrosses})`, () => {
      const head = headCrosses ? 'a'.repeat(4_999) : 'a'.repeat(4_998) + '🙂';
      const tail = tailCrosses ? 'z'.repeat(19_999) : '🙂' + 'z'.repeat(19_998);
      const removed = (headCrosses ? '🙂' : '') + 'x'.repeat(80_000) + (tailCrosses ? '🙂' : '');
      const output = decodeUploadedText(Buffer.from(head + removed + tail), {});
      assert.ok(output === head + marker(removed.length) + tail);
      assert.equal(isPartialTextUpload(output), true);
    });
  }
}

test('unchanged ASCII upload format and partial-file detection do not misclassify marker prose', () => {
  const head = 'a'.repeat(5_000);
  const tail = 'z'.repeat(20_000);
  const ascii = head + 'x'.repeat(75_001) + tail;
  assert.ok(decodeUploadedText(Buffer.from(ascii), {}) === head + marker(75_001) + tail);
  assert.equal(isPartialTextUpload(head + marker(75_001) + tail), true);
  assert.equal(isPartialTextUpload(head.slice(2) + marker(75_001) + tail), false);
  assert.equal(isPartialTextUpload(head + marker(75_001) + tail.slice(2)), false);
  assert.equal(isPartialTextUpload(head.slice(1) + marker(75_001) + tail), false, 'source must actually exceed 100,000 units');
  assert.equal(isPartialTextUpload(head + marker(75_003).replace('75003', '075003') + tail.slice(1)), false);
  assert.equal(isPartialTextUpload('documentation:' + marker(75_001)), false);
  assert.throws(() => decodeUploadedText(Buffer.from(ascii), { fullTextRequired: true }), /plan generation/);
  assert.throws(() => decodeUploadedText(Buffer.from(ascii), { planImport: true }), /plan import/);
});
