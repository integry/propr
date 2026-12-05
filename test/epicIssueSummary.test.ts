/**
 * Issue body summaries in the objective of an epic review (issue #4025): the
 * shared budget, the choice of what a shortened summary keeps and its cut.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

const {
    allocateEpicIssueSummaryAllowances, cutAtBoundary, summarizeEpicIssueBody, summarizeEpicIssueBodies,
    EPIC_ISSUE_SUMMARIES_TOTAL_CHARS, EPIC_ISSUE_SUMMARY_MAX_CHARS, EPIC_ISSUE_SUMMARY_MIN_CHARS, EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER,
} = await import('../src/jobs/epicIssueSummary.js');

function issueBody(filler: number): string {
    return [
        '## Problem',
        '',
        'The plan objective cuts issue summaries mid-sentence. Reviewers cannot see the requirements.',
        '',
        '## Details',
        '',
        `${'The provider-selection rules explain when a provider gets no plugin. '.repeat(filler)}`.trim(),
        '',
        '- Netlify has no plugin because it is deployment only.',
        '- Figma has no plugin because it is design only.',
        '',
        '## Acceptance criteria',
        '',
        '- [ ] Every merged issue summary appears in full for a small epic.',
        '- [ ] Summaries stay within the total budget.',
        '- [ ] A shortened summary ends at a boundary.',
        '',
        '## Notes',
        '',
        'Constants are enough.',
    ].join('\n');
}

describe('allocateEpicIssueSummaryAllowances', () => {
    test('few issues get the ceiling, many get the floor, and the total holds', () => {
        assert.deepEqual(allocateEpicIssueSummaryAllowances([10_000, 10_000]), [EPIC_ISSUE_SUMMARY_MAX_CHARS, EPIC_ISSUE_SUMMARY_MAX_CHARS]);
        const fifty = allocateEpicIssueSummaryAllowances(new Array(50).fill(10_000));
        assert.ok(fifty.every(allowance => allowance === EPIC_ISSUE_SUMMARY_MIN_CHARS));
        assert.ok(fifty.reduce((a, b) => a + b, 0) <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS);
        const twenty = allocateEpicIssueSummaryAllowances(new Array(20).fill(10_000));
        assert.ok(twenty.every(allowance => allowance === EPIC_ISSUE_SUMMARIES_TOTAL_CHARS / 20));
    });

    test('short issues leave their unused share to long ones', () => {
        const lengths = [...new Array(10).fill(100), ...new Array(10).fill(10_000)];
        const allowances = allocateEpicIssueSummaryAllowances(lengths);
        assert.deepEqual(allowances.slice(0, 10), new Array(10).fill(100));
        assert.deepEqual(allowances.slice(10), new Array(10).fill(2_900));
    });
});

describe('cutAtBoundary', () => {
    test('ends at a sentence end or a list item, never mid-sentence', () => {
        assert.equal(cutAtBoundary('First sentence. Second sentence goes on.', 30), 'First sentence.');
        assert.equal(cutAtBoundary('Intro:\n- item one\n- item two is long', 30), 'Intro:\n- item one');
        assert.equal(cutAtBoundary('no boundary at all here', 10), '');
        assert.equal(cutAtBoundary('fits', 10), 'fits');
    });
});

describe('summarizeEpicIssueBody', () => {
    test('a body shorter than its allowance is unchanged and unmarked', () => {
        const body = issueBody(2);
        assert.equal(summarizeEpicIssueBody(`\r\n${body.replace(/\n/g, '\r\n')}\r\n`, body.length + 10), body);
        assert.equal(summarizeEpicIssueBody(body, body.length), body);
    });

    test('a shortened summary keeps the opening and the acceptance criteria and ends with the marker', () => {
        const body = issueBody(60);
        const summary = summarizeEpicIssueBody(body, 1_200);
        assert.ok(summary.length <= 1_200, `${summary.length}`);
        assert.ok(summary.startsWith('## Problem\n\nThe plan objective cuts issue summaries mid-sentence. Reviewers cannot see the requirements.'));
        assert.ok(summary.includes('Acceptance criteria:\n- Every merged issue summary appears in full for a small epic.\n- Summaries stay within the total budget.\n- A shortened summary ends at a boundary.'));
        assert.ok(summary.endsWith(`\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
        const kept = summary.slice(0, -EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER.length).trimEnd();
        assert.match(kept, /(?:[.!?]|\n- [^\n]+)$/, 'ends at a sentence or list-item boundary');
        // The rest of the body from the top fills the room between, cut at a sentence.
        assert.ok(summary.includes('## Details\n\nThe provider-selection rules explain when a provider gets no plugin.'));
        assert.ok(!summary.includes('## Acceptance criteria'), 'the raw criteria section is not repeated');
    });

    test('criteria that do not fit whole are kept up to a list item', () => {
        const body = `${'Opening sentence is here. '.repeat(15).trim()}\n\n## Acceptance criteria\n\n${Array.from({ length: 20 }, (_, i) => `- [ ] Criterion number ${i} must be satisfied by the change.`).join('\n')}`;
        const summary = summarizeEpicIssueBody(body, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.ok(summary.length <= EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.match(summary, /\n- Criterion number \d+ must be satisfied by the change\.\n\n\[Summary shortened/);
    });

    test('an opening without any boundary is cut at a word with an ellipsis', () => {
        const summary = summarizeEpicIssueBody('word '.repeat(500), 600);
        assert.ok(summary.length <= 600);
        assert.match(summary, /word…\n\n\[Summary shortened/);
    });
});

describe('summarizeEpicIssueBodies', () => {
    test('keeps the order of the bodies and treats a missing body as empty', () => {
        assert.deepEqual(summarizeEpicIssueBodies(['b', null, 'a']), ['b', '', 'a']);
    });
});
