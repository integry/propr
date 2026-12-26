import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { inertQuote } from '../_shared/trackerIssue.js';
import { slackPlainText } from '../slack/mentions.js';

// A modest padded row, well inside the normal text limits. Do not rely on
// timing thresholds to check which whitespace normalization is used.
const paddedRow = `Name${' '.repeat(320)}Status`;
const nextRow = '  Alpha\tReady';

test('ticket quotes preserve padded table columns while trimming line endings', () => {
  assert.equal(inertQuote(`${paddedRow} \t\u00a0\r\n${nextRow}\t `), `> ${paddedRow}\n> ${nextRow}`);
});

test('Slack mention text preserves padded table columns while trimming line endings', () => {
  assert.equal(slackPlainText(`<@U0BOT> ${paddedRow} \t\u00a0\r\n${nextRow}\t `, 'U0BOT'), `${paddedRow}\n${nextRow}`);
});

test('both plugin normalization paths use native per-line trimEnd', () => {
  // Output equivalence alone cannot detect a change back to a trailing regex.
  const perLineTrim = /\.split\(['"]\\n['"]\)\s*\.map\(\s*(\w+)\s*=>\s*\1\.trimEnd\(\)\s*\)\s*\.join\(['"]\\n['"]\)/;
  for (const file of ['../_shared/trackerIssue.ts', '../slack/mentions.ts']) {
    assert.match(readFileSync(new URL(file, import.meta.url), 'utf8'), perLineTrim, file);
  }
});
