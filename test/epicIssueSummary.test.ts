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

    test('past the plan size the floor allows, the total budget still holds', () => {
        const sixty = allocateEpicIssueSummaryAllowances(new Array(60).fill(10_000));
        assert.ok(sixty.reduce((a, b) => a + b, 0) <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS);
        assert.ok(sixty.every(allowance => allowance === EPIC_ISSUE_SUMMARIES_TOTAL_CHARS / 60));
        const many = allocateEpicIssueSummaryAllowances(new Array(1_001).fill(10_000));
        assert.ok(many.reduce((a, b) => a + b, 0) <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS);
    });
});

describe('cutAtBoundary', () => {
    test('ends at a sentence end or a list item, never mid-sentence', () => {
        assert.equal(cutAtBoundary('First sentence. Second sentence goes on.', 30), 'First sentence.');
        assert.equal(cutAtBoundary('Intro:\n- item one\n- item two is long', 30), 'Intro:\n- item one');
        assert.equal(cutAtBoundary('no boundary at all here', 10), '');
        assert.equal(cutAtBoundary('fits', 10), 'fits');
    });

    test('a list item ends where all of its lines end', () => {
        const text = '- The provider must\n  get a plugin when it has an API\n- Next item';
        assert.equal(cutAtBoundary(text, 25), '');
        assert.equal(cutAtBoundary(text, 55), '- The provider must\n  get a plugin when it has an API');
        assert.equal(cutAtBoundary('- The provider must\nlazily continue here\n- Next', 30), '');
    });

    test('the period of an ordered-list marker is not a sentence end', () => {
        assert.equal(cutAtBoundary(`1. ${'word '.repeat(50)}`, 100), '');
        assert.equal(cutAtBoundary('  12. item text goes on and on', 20), '');
        assert.equal(cutAtBoundary('> 1. quoted item goes on and on', 20), '');
        assert.equal(cutAtBoundary('- 1. nested item goes on and on', 20), '');
        assert.equal(cutAtBoundary('Intro.\n1. First item ends.\n2. Second item goes on', 30), 'Intro.\n1. First item ends.');
        assert.equal(cutAtBoundary('Version 2. The rest goes on and on', 15), 'Version 2.');
    });
});

describe('summarizeEpicIssueBody', () => {
    test('a body shorter than its allowance is unchanged and unmarked', () => {
        const body = issueBody(2);
        const crlf = `\r\n${body.replace(/\n/g, '\r\n')}\r\n`;
        assert.equal(summarizeEpicIssueBody(crlf, crlf.length), crlf);
        assert.equal(summarizeEpicIssueBody(body, body.length), body);
        assert.deepEqual(summarizeEpicIssueBodies([crlf]), [crlf]);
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
        const summary = summarizeEpicIssueBody(body, 700);
        assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length <= 700, `${summary.length}`);
        assert.match(summary, /\n- Criterion number \d+ must be satisfied by the change\.\n\n\[Summary shortened/);
        // At the floor the summary is filled exactly, continuing the cut criteria list, marked as cut.
        const atFloor = summarizeEpicIssueBody(body, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.equal(atFloor.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.match(atFloor, /\n- Criterion number 0 must be satisfied by the change\.\n- Criterion number 1[^\n]*…\n\n\[Summary shortened/);
    });

    test('fitting criteria keep their room when the opening is long', () => {
        const body = `${'Opening sentence. '.repeat(100).trim()}\n\n## Acceptance criteria\n\n- Preserve compatibility.`;
        const summary = summarizeEpicIssueBody(body, 700);
        assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length <= 700, `${summary.length}`);
        assert.ok(summary.startsWith('Opening sentence. Opening sentence.'));
        assert.ok(summary.endsWith(`Opening sentence.\n\nAcceptance criteria:\n- Preserve compatibility.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
        // Filled to the floor, the opening is continued and the criteria still end the summary.
        const atFloor = summarizeEpicIssueBody(body, 600);
        assert.equal(atFloor.length, 600);
        assert.ok(atFloor.endsWith(`…\n\nAcceptance criteria:\n- Preserve compatibility.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
    });

    test('criteria beyond the extractor\'s reporting limits are kept when they fit', () => {
        const items = Array.from({ length: 21 }, (_, i) => `Criterion ${i + 1} holds.`);
        const longCriterion = `The long criterion ${'stays whole and readable '.repeat(16).trim()}.`;
        assert.ok(longCriterion.length > 300);
        const body = [
            'Short opening.', '', '## Details', '', 'Detail sentence. '.repeat(300).trim(), '',
            '## Acceptance criteria', '', ...items.map(item => `- [ ] ${item}`), `- [ ] ${longCriterion}`,
        ].join('\n');
        const summary = summarizeEpicIssueBody(body, EPIC_ISSUE_SUMMARY_MAX_CHARS);
        assert.ok(summary.length <= EPIC_ISSUE_SUMMARY_MAX_CHARS, `${summary.length}`);
        assert.ok(summary.includes(`Acceptance criteria:\n${[...items, longCriterion].map(item => `- ${item}`).join('\n')}`));
    });

    test('an opening list item whose lines do not all fit is left out, not cut', () => {
        const body = `- The provider must\n  ${'get a plugin when it has a public API and users ask for it '.repeat(12).trim()}.\n\nThe rest follows. ${'More detail here. '.repeat(40)}`;
        const summary = summarizeEpicIssueBody(body, 600);
        assert.ok(summary.length <= 600);
        assert.ok(!summary.includes('The provider must'), summary);
        assert.ok(summary.startsWith('The rest follows.'));
        assert.match(summary, /\.\n\n\[Summary shortened/);
    });

    test('a prose acceptance section keeps its room when the opening is long', () => {
        const body = `${'Opening sentence. '.repeat(100).trim()}\n\n## Acceptance criteria\n\nExisting URLs remain valid.\n\n## Notes\n\nNothing else.`;
        for (const allowance of [600, 700]) {
            const summary = summarizeEpicIssueBody(body, allowance);
            assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && summary.length <= allowance, `${summary.length}`);
            assert.ok(summary.startsWith('Opening sentence. Opening sentence.'));
            assert.ok(summary.endsWith(`\n\nAcceptance criteria:\nExisting URLs remain valid.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`), summary);
            assert.ok(!summary.includes('## Acceptance criteria'));
        }
        // A prose section is carried once, after the rest of the body.
        const short = `Goal sentence.\n\n## Acceptance criteria\n\nExisting URLs remain valid.\n\n## Notes\n\n${'Note sentence. '.repeat(100)}`;
        const summary = summarizeEpicIssueBody(short, 700);
        assert.ok(summary.startsWith('Goal sentence.\n\n## Notes\n\nNote sentence.'), summary);
        assert.ok(summary.endsWith(`Note sentence.\n\nAcceptance criteria:\nExisting URLs remain valid.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`), summary);
    });

    test('an opening ordered-list marker is not cut as a sentence', () => {
        const summary = summarizeEpicIssueBody(`1. ${'word '.repeat(500)}`, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.ok(!summary.startsWith(`1.\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
        assert.equal(summary.length, EPIC_ISSUE_SUMMARY_MIN_CHARS);
        assert.match(summary, /^1\. word word /);
        const items = `1. First item is complete.\n2. ${'Second item goes on and on '.repeat(40)}`;
        const listed = summarizeEpicIssueBody(items, 1_000);
        assert.ok(listed.startsWith('1. First item is complete.\n2. Second item'), listed);
        assert.ok(!/^1\.\n/.test(listed));
    });

    test('with no complete sentence or list item in reach, the summary is filled to the floor up to a word', () => {
        const summary = summarizeEpicIssueBody('word '.repeat(500), 600);
        assert.equal(summary.length, 600);
        assert.ok(summary.startsWith('word word '));
        assert.ok(summary.endsWith(`…\n\n${EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER}`));
        // Above the floor only the floor is guaranteed; a roomier allowance is not filled.
        const roomy = summarizeEpicIssueBody('word '.repeat(500), 1_000);
        assert.ok(roomy.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS && roomy.length <= 1_000, `${roomy.length}`);
        // Below the floor (a plan past 50 issues) the allowance is the floor.
        assert.equal(summarizeEpicIssueBody('word '.repeat(500), 400).length, 400);
        assert.equal(summarizeEpicIssueBody('word '.repeat(500), EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER.length - 1), '');
    });

    test('a summary cut at boundaries above the floor is not filled', () => {
        const body = issueBody(60);
        const summary = summarizeEpicIssueBody(body, 1_200);
        assert.ok(!summary.includes('…'));
    });
});

describe('summarizeEpicIssueBodies', () => {
    test('keeps the order of the bodies and treats a missing body as empty', () => {
        assert.deepEqual(summarizeEpicIssueBodies(['b', null, 'a']), ['b', '', 'a']);
    });

    test('more than 50 long bodies stay within the total budget', () => {
        const summaries = summarizeEpicIssueBodies(new Array(60).fill('Requirement. '.repeat(500)));
        const total = summaries.reduce((sum, summary) => sum + summary.length, 0);
        assert.ok(total <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS, `total ${total}`);
        assert.ok(summaries.every(summary => summary.length === EPIC_ISSUE_SUMMARIES_TOTAL_CHARS / 60 && summary.endsWith(EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER)));
    });

    test('50 long bodies with no boundary in reach each get at least the floor within the total', () => {
        for (const body of ['word '.repeat(500), `1. ${'word '.repeat(500)}`]) {
            const summaries = summarizeEpicIssueBodies(new Array(50).fill(body));
            const total = summaries.reduce((sum, summary) => sum + summary.length, 0);
            assert.ok(total <= EPIC_ISSUE_SUMMARIES_TOTAL_CHARS, `total ${total}`);
            for (const summary of summaries) {
                assert.ok(summary.length >= EPIC_ISSUE_SUMMARY_MIN_CHARS, `${summary.length}`);
                assert.ok(summary.endsWith(EPIC_ISSUE_SUMMARY_TRUNCATION_MARKER));
            }
        }
    });
});
