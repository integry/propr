/**
 * Issue body summaries in the objective of an epic review (issue #4025): the
 * shared budget, and the whole Markdown blocks a shortened summary keeps.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

const {
    allocateEpicIssueSummaryAllowances, summarizeEpicIssueBody, summarizeEpicIssueBodies,
    EPIC_ISSUE_SUMMARIES_TOTAL_CHARS, EPIC_ISSUE_SUMMARY_MAX_CHARS, EPIC_ISSUE_SUMMARY_MIN_CHARS, EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER,
} = await import('../src/jobs/epicIssueSummary.js');

const MARKER = EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER;

/** The kept text of a shortened summary, checking that it ends with the marker. */
function keptText(summary: string): string {
    assert.ok(summary.endsWith(MARKER), summary);
    return summary.slice(0, -MARKER.length).replace(/\n\n$/, '');
}

const OPENING = 'The plan objective cuts issue summaries mid-sentence. Reviewers cannot see the requirements.';
const CRITERIA = '## Acceptance criteria\n\n- [ ] Every merged issue summary appears in full for a small epic.\n- [ ] Summaries stay within the total budget.';

function issueBody(details: number): string {
    const paragraphs = Array.from({ length: details }, (_, index) => `Detail ${index}: ${'the provider-selection rules explain when a provider gets no plugin. '.repeat(3).trim()}`);
    return ['## Problem', OPENING, '## Details', ...paragraphs, CRITERIA, '## Notes', 'Constants are enough.'].join('\n\n');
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

    test('past the plan size the floor allows, the total budget still holds', () => {
        const sixty = allocateEpicIssueSummaryAllowances(new Array(60).fill(10_000));
        assert.ok(sixty.reduce((a, b) => a + b, 0) <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS);
        assert.ok(sixty.every(allowance => allowance === EPIC_ISSUE_SUMMARIES_TOTAL_CHARS / 60));
        const many = allocateEpicIssueSummaryAllowances(new Array(1_001).fill(10_000));
        assert.ok(many.reduce((a, b) => a + b, 0) <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS);
    });
});

describe('summarizeEpicIssueBody', () => {
    test('a body that fits is returned unchanged', () => {
        const body = `${issueBody(2)}\r\n`;
        assert.equal(summarizeEpicIssueBody(body, body.length), body);
        assert.equal(summarizeEpicIssueBody(` ${issueBody(2)}\r\n`, issueBody(2).length), issueBody(2));
        assert.equal(summarizeEpicIssueBody(null, 600), '');
    });

    test('keeps the opening paragraph and the whole criteria section when they fit, in their original order', () => {
        const summary = summarizeEpicIssueBody(issueBody(20).replace('Constants are enough.', 'Constants are enough. '.repeat(40)), EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.ok(summary.length <= EPIC_ISSUE_SUMMARY_MIN_CHARS, `${summary.length}`);
        const kept = keptText(summary);
        assert.ok(kept.startsWith(`## Problem\n\n${OPENING}\n\n`), kept);
        assert.ok(kept.includes(CRITERIA), 'the criteria section is kept as written');
        assert.ok(kept.indexOf(OPENING) < kept.indexOf(CRITERIA));
        assert.ok(!kept.includes('Constants are enough.'), 'the section ends at the next heading of its level');
    });

    test('cuts between whole blocks', () => {
        const body = issueBody(40);
        const summary = summarizeEpicIssueBody(body, 2_000);
        assert.ok(summary.length <= 2_000);
        const kept = keptText(summary);
        assert.ok(kept.includes('Detail 0:') && !kept.includes('Detail 39:'));
        const blocks = body.split('\n\n');
        for (const block of kept.split('\n\n')) assert.ok(blocks.includes(block), `a whole block: ${block}`);
    });

    test('leaves out a block that does not fit and goes on with the next that does', () => {
        const code = ['```ts', ...Array.from({ length: 20 }, (_, index) => `const value${index} = ${index};`), '```'].join('\n');
        const body = [OPENING, code, 'After the code.', `${'More text. '.repeat(30)}`].join('\n\n');
        const whole = keptText(summarizeEpicIssueBody(body, OPENING.length + code.length + MARKER.length + 10));
        assert.equal(whole, `${OPENING}\n\n${code}`);
        const dropped = keptText(summarizeEpicIssueBody(body, OPENING.length + code.length));
        assert.equal(dropped, `${OPENING}\n\nAfter the code.`);
    });

    test('gives priority to the block a nested criteria heading is in', () => {
        const list = `- Scope\n\n  ${CRITERIA.replace(/\n/g, '\n  ')}`;
        const notes = Array.from({ length: 30 }, (_, index) => `Note ${index}: a short remark.`);
        const body = [OPENING, `Details. ${'The provider-selection rules. '.repeat(30)}`, ...notes, list].join('\n\n');
        const kept = keptText(summarizeEpicIssueBody(body, EPIC_ISSUE_SUMMARY_MIN_CHARS));
        assert.ok(kept.startsWith(`${OPENING}\n\nNote 0:`), kept);
        assert.ok(kept.endsWith(`\n\n${list}`), 'the whole list holding the criteria is kept');
    });

    test('cuts only a paragraph larger than the allowance, at a line break', () => {
        const lines = Array.from({ length: 200 }, (_, index) => `line ${index}`).join('\n');
        const kept = keptText(summarizeEpicIssueBody(lines, 600));
        assert.match(kept, /^line 0\n[^]*\nline \d+$/);
        assert.ok(lines.startsWith(kept) && kept.length <= 600 - MARKER.length - 2);

        const line = 'word '.repeat(400).trim();
        const cut = keptText(summarizeEpicIssueBody(line, 600));
        assert.ok(line.startsWith(cut) && cut.length > 0 && cut.length <= 600 - MARKER.length - 2);

        const code = ['```', ...Array.from({ length: 200 }, (_, index) => `line ${index}`), '```'].join('\n');
        assert.equal(summarizeEpicIssueBody(code, 600), MARKER);
        assert.equal(summarizeEpicIssueBody(`- ${'item '.repeat(200)}`, 600), MARKER);
    });

    test('cuts an oversized opening paragraph even when a heading before it fits', () => {
        const body = `## Problem\n\n${'x'.repeat(2000)}`;
        const summary = summarizeEpicIssueBody(body, 600);
        assert.ok(summary.length <= 600, `${summary.length}`);
        const kept = keptText(summary);
        assert.ok(/^x+$/.test(kept) && kept.length === 600 - MARKER.length - 2, kept);

        const lines = Array.from({ length: 200 }, (_, index) => `line ${index}`).join('\n');
        const withHeading = keptText(summarizeEpicIssueBody(`## Problem\n\n${lines}\n\nShort note.`, 600));
        assert.ok(withHeading.includes('line 0\nline 1\n'), 'the opening paragraph is cut, not dropped');
        assert.ok(withHeading.length <= 600 - MARKER.length - 2);
    });

    test('drops an acceptance heading left without its section, even when a later pass keeps it', () => {
        const criteria = `## Acceptance criteria\n\n- [ ] ${'A long criterion. '.repeat(60).trim()}`;
        const body = [OPENING, criteria, '## Notes', 'Constants are enough.'].join('\n\n');
        const kept = keptText(summarizeEpicIssueBody(body, 600));
        assert.equal(kept, `${OPENING}\n\n## Notes\n\nConstants are enough.`);
    });

    test('is the marker alone when only it fits, and empty when not even the marker fits', () => {
        const body = 'word '.repeat(400);
        assert.equal(summarizeEpicIssueBody(body, MARKER.length), MARKER);
        assert.equal(summarizeEpicIssueBody(body, MARKER.length - 1), '');
    });
});

describe('summarizeEpicIssueBodies', () => {
    test('keeps the order of the bodies and treats a missing body as empty', () => {
        assert.deepEqual(summarizeEpicIssueBodies(['b', null, 'a']), ['b', '', 'a']);
    });

    test('more than 50 long bodies stay within the total budget', () => {
        const summaries = summarizeEpicIssueBodies(new Array(60).fill(issueBody(40)));
        const total = summaries.reduce((sum, summary) => sum + summary.length, 0);
        assert.ok(total <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS, `total ${total}`);
        for (const summary of summaries) assert.ok(summary.length <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS / 60 && summary.endsWith(MARKER));
    });
});
