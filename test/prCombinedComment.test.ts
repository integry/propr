import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import type { UnprocessedComment } from '@propr/core';
import { closeConnection } from '../packages/core/src/db/connection.js';
import { buildCombinedComment } from '../src/jobs/prCommentJobUtils.js';

after(async () => { await closeConnection(); });

const comment = (id: number, author: string, body: string, body_html?: string): UnprocessedComment => ({ id, author, body, body_html, type: 'issue' });

test('single follow-up preserves its exact body and HTML, without a batch heading', () => {
    for (const html of ['<p>image context</p>', '', undefined]) {
        assert.deepEqual(buildCombinedComment([comment(1, 'alice', 'Please fix\nthis.', html)]), {
            combinedCommentBody: 'Please fix\nthis.', combinedBodyHtml: html, commentAuthors: ['alice'],
        });
    }
});

test('batch preserves request order, actor formatting, signed HTML and unique author order', () => {
    assert.deepEqual(buildCombinedComment([
        comment(1, 'alice', 'First', '<p>First</p>'),
        comment(2, 'reviewer[bot]', 'Second'),
        comment(3, 'plugin:slack', 'Third', ''),
        comment(4, 'alice', 'Fourth', '<p>Fourth</p>'),
    ]), {
        combinedCommentBody: [
            '**Comment 1** (by @alice):\nFirst',
            '**Comment 2** (by [reviewer](https://github.com/apps/reviewer)):\nSecond',
            '**Comment 3** (by plugin:slack):\nThird',
            '**Comment 4** (by @alice):\nFourth',
        ].join('\n\n---\n\n'),
        combinedBodyHtml: '<p>First</p>\n<p>Fourth</p>',
        commentAuthors: ['alice', 'reviewer[bot]', 'plugin:slack'],
    });
});

test('empty requests and batches without HTML retain undefined HTML', () => {
    assert.deepEqual(buildCombinedComment([]), {
        combinedCommentBody: '', combinedBodyHtml: undefined, commentAuthors: [],
    });
    assert.equal(buildCombinedComment([comment(1, 'alice', 'First'), comment(2, 'bob', 'Second', '')]).combinedBodyHtml, undefined);
});
