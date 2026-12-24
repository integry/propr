import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ticketIssueTitle } from '../_shared/trackerIssue.js';
import { adfToMarkdown } from '../jira/adf.js';
import { issueTitle, quotedRequest } from '../slack/mentions.js';

for (const [name, cap, render, prefix] of [
  ['Slack title', 99, issueTitle, ''],
  ['tracker title (Jira/Linear)', 199, (s: string) => ticketIssueTitle('ABC-123', s), 'ABC-123: '],
  ['Slack quote', 4_000, quotedRequest, '> '],
  ['Jira description', 60_000, (s: string) => adfToMarkdown({ type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text: s }] },
  ] }), ''],
] as const) {
  test(`${name} truncates within its UTF-16 budget without splitting an astral character`, () => {
    for (const [end, expected] of [['ab', 'a'], ['🙂', ''], ['a🙂', 'a']]) {
      const stem = 'x'.repeat(cap - 1);
      const output = render(stem + end + 'xyz');
      assert.ok(output === prefix + stem + expected + '…', end);
    }
    const intact = 'x'.repeat(cap - 2) + '🙂';
    assert.ok(render(intact + 'xyz') === prefix + intact + '…');
    assert.ok(render(intact) === prefix + intact);
  });
}

test('Slack quote still escapes HTML and neutralizes mentions when its last code point does not fit', () => {
  const request = '<b>@user&'.padEnd(3_999, 'x');
  assert.ok(quotedRequest(request + '🙂xyz') === '> &lt;b&gt;@\u2060user&amp;' + 'x'.repeat(3_999 - 9) + '…');
});
