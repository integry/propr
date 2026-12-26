import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collapseAndTruncate } from '../src/jobs/epicReviewText.js';

test('collapseAndTruncate preserves collapsed spacing and caps without splitting an emoji', () => {
    const prefix = '修正結果';
    assert.equal(collapseAndTruncate(`  ${prefix}🙂詳細  `, 5), `${prefix}…`);
    assert.equal(collapseAndTruncate(`${prefix}🙂詳細`, 6), `${prefix}🙂…`);
    assert.equal(collapseAndTruncate(`  ${prefix}🙂  `, 6), `${prefix}🙂`);
    assert.equal(collapseAndTruncate('  one\n\t two   three  ', 7), 'one two…');
    assert.equal(collapseAndTruncate('  one\n\t two   ', 7), 'one two');
});
