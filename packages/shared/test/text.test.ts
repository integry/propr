import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cappedText, truncateAtWord } from '../src/text.js';

test('truncateAtWord leaves text within the limit untouched', () => {
  assert.equal(truncateAtWord('Short title', 100), 'Short title');
  assert.equal(truncateAtWord('x'.repeat(100), 100), 'x'.repeat(100));
});

test('truncateAtWord cuts at the last word boundary and marks the cut', () => {
  const title = 'Expose task changes and logs through the MCP server so an MCP client can actually inspect a running task';
  const shortened = truncateAtWord(title, 100);
  assert.ok(shortened.length <= 100);
  assert.equal(shortened, 'Expose task changes and logs through the MCP server so an MCP client can actually inspect a running…');
  assert.equal(truncateAtWord('Fix the seed test, then rerun everything again', 20), 'Fix the seed test…');
});

test('truncateAtWord drops trailing punctuation before the ellipsis', () => {
  assert.equal(truncateAtWord('Add retries: then backoff and jitter', 15), 'Add retries…');
  assert.equal(truncateAtWord('One, two, three, four', 11), 'One, two…');
});

test('truncateAtWord never returns more than max characters', () => {
  for (const max of [1, 2, 5, 10, 37, 100]) {
    assert.ok(truncateAtWord('a'.repeat(250), max).length <= max);
    assert.ok(truncateAtWord('word '.repeat(60), max).length <= max);
  }
  assert.equal(truncateAtWord('Unbroken-identifier-that-is-long', 10), 'Unbroken…');
});

test('truncateAtWord keeps the UTF-16 cap without splitting a supplementary character', () => {
  const prefix = '修正修正';
  const text = `${prefix}🙂内容`;
  assert.equal(truncateAtWord(text, 5), `${prefix}…`);
  assert.equal(truncateAtWord(text, 6), `${prefix}…`);
  assert.equal(truncateAtWord(text, 7), `${prefix}🙂…`);
  assert.equal(truncateAtWord('🙂more', 2), '…');
  assert.equal(truncateAtWord('🙂more', 3), '🙂…');
  assert.equal(truncateAtWord('作業 🙂 続き', 4), '作業…');
  assert.equal(truncateAtWord('作業🙂', 4), '作業🙂');
});


test('cappedText counts UTF-16 units from either end and keeps whole supplementary characters', () => {
  const text = 'a🙂b';
  assert.equal(cappedText(text, 0), '');
  assert.equal(cappedText(text, 2), 'a');
  assert.equal(cappedText(text, 3), 'a🙂');
  assert.equal(cappedText(text, 2, 'tail'), 'b');
  assert.equal(cappedText(text, 3, 'tail'), '🙂b');
  assert.equal(cappedText(text, 4), text);
  assert.equal(cappedText(text, 4, 'tail'), text);
});
