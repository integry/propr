import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DECLINE_MARKER,
  DECLINE_REASONS,
  extractDeclinedFindings,
  isDeclineReason,
  stripDeclinedFindingLines,
} from '../src/declinedFindings.js';
import { describeReviewFeedbackOutcome } from '../src/reviewFeedbackIds.js';

test('a valid decline line is parsed and removed from the prose', () => {
  const message = [
    'Fixed F1 and F2 with regression tests.',
    '',
    'PROPR_DECLINED: f3 | Not_Reproduced | Ran the retry test 50 times; the job always settled once.',
  ].join('\n');
  const { reports, prose } = extractDeclinedFindings(message);
  assert.deepEqual(reports, [{
    id: 'F3',
    reason: 'not_reproduced',
    explanation: 'Ran the retry test 50 times; the job always settled once.',
  }]);
  assert.equal(prose, 'Fixed F1 and F2 with regression tests.');
  assert.ok(!prose.includes(DECLINE_MARKER));
});

test('a multi-line explanation continues until a blank line or the next decline', () => {
  const message = [
    'Summary.',
    'PROPR_DECLINED: F2 | already_fixed | Commit abc123 already rejects',
    'the terminal transition | see src/worker.ts:128.',
    'PROPR_DECLINED: F4 | immaterial | Only reachable from a manual admin script.',
    '',
    'Trailing prose stays.',
  ].join('\n');
  const { reports, prose } = extractDeclinedFindings(message);
  assert.deepEqual(reports.map(report => report.id), ['F2', 'F4']);
  assert.equal(reports[0].explanation, 'Commit abc123 already rejects the terminal transition | see src/worker.ts:128.');
  assert.equal(reports[1].reason, 'immaterial');
  assert.equal(prose, 'Summary.\n\nTrailing prose stays.');
});

test('an unknown reason or id is still extracted and stripped, for the host to reject', () => {
  const { reports, prose } = extractDeclinedFindings('Done.\nPROPR_DECLINED: F9 | too_hard | It is a big change.');
  assert.deepEqual(reports, [{ id: 'F9', reason: 'too_hard', explanation: 'It is a big change.' }]);
  assert.equal(isDeclineReason(reports[0].reason), false);
  assert.equal(prose, 'Done.');
});

test('quoted, fenced and listed markers are not declines and stay in the prose', () => {
  const message = [
    'The prompt says:',
    '```',
    'PROPR_DECLINED: F1 | immaterial | example',
    '```',
    '> PROPR_DECLINED: F2 | immaterial | quoted',
    '- PROPR_DECLINED: F3 | immaterial | listed',
    'Mentioning PROPR_DECLINED: in a sentence is fine.',
  ].join('\n');
  const { reports, prose } = extractDeclinedFindings(message);
  assert.deepEqual(reports, []);
  assert.equal(prose, message);
});

test('a message without decline lines is returned unchanged', () => {
  const message = 'Line one\n\n\n\nLine two\n';
  assert.equal(stripDeclinedFindingLines(message), message);
  assert.deepEqual(extractDeclinedFindings(null), { reports: [], prose: '' });
});

test('the four reasons are the whole policy', () => {
  assert.deepEqual([...DECLINE_REASONS], ['not_reproduced', 'already_fixed', 'contradicts_decision', 'immaterial']);
});

test('the outcome line names addressed, declined and suggestion records separately', () => {
  const selection = { findingIds: ['F1', 'F2', 'F3'], suggestionIds: ['S4'] };
  assert.equal(describeReviewFeedbackOutcome(selection, ['F3']), 'Addressed findings F1, F2 · declined F3 · suggestion S4');
  assert.equal(describeReviewFeedbackOutcome({ findingIds: ['F1', 'F2', 'F3'], suggestionIds: [] }, ['F3']), 'Addressed findings F1, F2 · declined F3');
  assert.equal(describeReviewFeedbackOutcome({ findingIds: ['F3'], suggestionIds: [] }, ['F3']), 'Declined F3');
  assert.equal(describeReviewFeedbackOutcome({ findingIds: ['F1'], suggestionIds: [] }, []), 'Addressed finding F1');
});

test('a blocker line right after a decline ends its explanation and stays in the prose', () => {
  const message = [
    'Fixed F3 and added a regression test.',
    'PROPR_DECLINED: F1 | already_fixed | Existing code handles F1.',
    'PROPR_BLOCKED: Missing credentials prevent fixing F2.',
  ].join('\n');
  const { reports, prose } = extractDeclinedFindings(message);
  assert.deepEqual(reports, [{ id: 'F1', reason: 'already_fixed', explanation: 'Existing code handles F1.' }]);
  assert.equal(prose, 'Fixed F3 and added a regression test.\nPROPR_BLOCKED: Missing credentials prevent fixing F2.');
  assert.equal(stripDeclinedFindingLines(message), prose);
});
